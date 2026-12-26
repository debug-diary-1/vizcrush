import type {
  DownsampleResult,
  KernelBackend,
  KernelBackendReason,
  KernelCallOptions,
} from "@vizcrush/core";
import { downsampleKernels } from "./index.js";
import { DEFAULT_INDEX_BLOCK_SIZE, RingMinMaxIndex } from "./session-index.js";

export interface TimeSeriesIndexOptions {
  /**
   * Retained points summarised by one entry of the index's finest level,
   * rounded up to a power of two. Default: 64. Halving it doubles the index
   * and halves the raw points read at the two ends of a pixel column.
   */
  blockSize?: number;
}

export interface TimeSeriesSessionOptions {
  /** Maximum number of source points retained by the session. */
  capacity: number;
  /** Hard upper bound for every viewport result. */
  maxOutputPoints: number;
  /** Maximum number of points accepted by one append. Defaults to capacity. */
  maxIngestionBatchPoints?: number;
  /** Target points per physical pixel. Default: 1. */
  pointsPerPixel?: number;
  /**
   * Keep a min/max index over the retained points. A viewport that holds more
   * points than its budget is then answered with the exact M4 reduction (first,
   * minimum, maximum and last point of each of `floor((budget - edge
   * neighbours) / 4)` equal-width columns) in time proportional to the column
   * count instead of the visible point count. Default: off.
   */
  index?: boolean | TimeSeriesIndexOptions;
}

export interface TimeSeriesBufferAccounting {
  /** Bytes currently occupied by retained x/y values. */
  retainedSourceBytes: number;
  /** Bytes reserved by the fixed-capacity x/y source buffers. */
  sourceCapacityBytes: number;
  /**
   * Bytes reserved by reusable x/y linearization scratch buffers. An indexed
   * session reserves them only once a viewport needs the unindexed path.
   */
  scratchCapacityBytes: number;
  /** Bytes reserved by the min/max index. Present only on an indexed session. */
  indexCapacityBytes?: number;
  /** Maximum bytes in one unacknowledged x/y append batch. */
  pendingAppendCapacityBytes: number;
  /** Maximum bytes in caller-owned x/y viewport result buffers. */
  outputCapacityBytes: number;
  /** Sum of the separately accounted capacity bounds above, excluding retainedSourceBytes. */
  totalAccountedCapacityBytes: number;
}

export interface ViewportRequest {
  /** Inclusive viewport domain. */
  xMin: number;
  xMax: number;
  /** Viewport width in CSS pixels. Zero returns an empty result. */
  widthCssPixels: number;
  /** Physical pixels per CSS pixel. Default: 1. */
  devicePixelRatio?: number;
}

export interface TimeSeriesSessionState {
  capacity: number;
  maxOutputPoints: number;
  maxIngestionBatchPoints: number;
  pointsPerPixel: number;
  retainedPoints: number;
  oldestX: number | null;
  newestX: number | null;
  sourceRevision: number;
  bufferBytes: TimeSeriesBufferAccounting;
}

/**
 * Why a viewport was produced the way it was: a kernel dispatch reason,
 * `"no-kernel"` when the selected points were returned without reduction, or
 * `"index"` when an indexed session returned the exact M4 reduction.
 */
export type ViewportDecisionReason = KernelBackendReason | "no-kernel" | "index";

export interface ViewportResult extends DownsampleResult {
  sourceRevision: number;
  pointBudget: number;
  selectedPoints: number;
  visiblePoints: number;
  edgeNeighborPoints: number;
  requestedBackend: KernelBackend;
  backend: "wasm" | "js" | null;
  reason: ViewportDecisionReason;
  /** Bytes owned by this result's paired output buffers. */
  outputBytes: number;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function positiveFinite(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number`);
  }
  return value;
}

function validateSeries(x: Float64Array, y: Float64Array): void {
  if (!(x instanceof Float64Array) || !(y instanceof Float64Array)) {
    throw new TypeError("x and y must be Float64Array instances");
  }
  if (x.length !== y.length) {
    throw new RangeError("x and y must have equal lengths");
  }
  for (let index = 0; index < x.length; index += 1) {
    if (!Number.isFinite(x[index]) || !Number.isFinite(y[index])) {
      throw new RangeError(`x and y must contain only finite values (index ${index})`);
    }
    if (index > 0 && x[index] < x[index - 1]) {
      throw new RangeError(`x must be nondecreasing (index ${index})`);
    }
  }
}

function lowerBound(values: Float64Array, length: number, target: number): number {
  let low = 0;
  let high = length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (values[middle] < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

function upperBound(values: Float64Array, length: number, target: number): number {
  let low = 0;
  let high = length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (values[middle] <= target) low = middle + 1;
    else high = middle;
  }
  return low;
}

function indexBlockSize(index: TimeSeriesSessionOptions["index"]): number | null {
  if (index === undefined || index === false) return null;
  if (index === true) return DEFAULT_INDEX_BLOCK_SIZE;
  if (index === null || typeof index !== "object") {
    throw new TypeError("index must be a boolean or an index options object");
  }
  const blockSize = positiveInteger(
    index.blockSize ?? DEFAULT_INDEX_BLOCK_SIZE,
    "index.blockSize",
  );
  return 2 ** Math.ceil(Math.log2(blockSize));
}

/** First position in `[low, high)` whose value is not below `target`, else `high`. */
function lowerBoundIn(values: Float64Array, low: number, high: number, target: number): number {
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (values[middle] < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** First position in `[low, high)` whose value is above `target`, else `high`. */
function upperBoundIn(values: Float64Array, low: number, high: number, target: number): number {
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (values[middle] <= target) low = middle + 1;
    else high = middle;
  }
  return low;
}

/*
 * Indexed viewports keep one work array per call. For `columns` columns it
 * holds, in order: the `columns + 1` logical positions where columns start and
 * end, then for each column the logical position of its minimum, the position
 * of its maximum, the minimum y and the maximum y.
 *
 * Logical position `p` of the ring lives in slot `start + p` while
 * `p < headLength`, and in slot `p - headLength` after the wrap.
 */

/** Columns handled per pass before the next pass takes over. */
const COLUMN_CHUNK = 32;

/**
 * Find where columns `[from, to)` start; column `from - 1` must already have
 * its start, and the caller sets the start of column 0 and the end of the
 * last. The visible positions are `[visibleStart, visibleEnd)`. Column `j`
 * starts at the first visible point whose x is not below
 * `xMin + j * ((xMax - xMin) / columns)`.
 */
function findColumnBounds(
  x: Float64Array,
  start: number,
  headLength: number,
  visibleStart: number,
  visibleEnd: number,
  xMin: number,
  xMax: number,
  columns: number,
  work: Float64Array,
  from: number,
  to: number,
): void {
  const columnWidth = (xMax - xMin) / columns;
  const lastVisible = visibleEnd - 1;
  const lastVisibleX = x[lastVisible < headLength ? start + lastVisible : lastVisible - headLength];
  // Where to look first: one column further on than the last one was long, or
  // an even spread when there is none to go by. The guess depends on positions
  // only, never on a value just read, and is always confirmed against the
  // edge itself.
  let columnStart = work[from - 1];
  let stride = from >= 2 ? columnStart - work[from - 2] : 0;
  if (stride < 1) stride = Math.ceil((visibleEnd - visibleStart) / columns);
  for (let column = from; column < to; column += 1) {
    const edge = xMin + column * columnWidth;
    let columnEnd = columnStart;
    if (
      columnStart < visibleEnd &&
      x[columnStart < headLength ? start + columnStart : columnStart - headLength] < edge
    ) {
      if (lastVisibleX < edge) {
        columnEnd = visibleEnd;
      } else {
        // x at columnStart is below the edge and x at lastVisible is not, so
        // the column ends somewhere in (columnStart, lastVisible].
        let low = columnStart + 1;
        let high = lastVisible;
        if (low < high) {
          const guess = columnStart + stride;
          const probe = guess < high ? guess : high - 1;
          let step = 1;
          if (x[probe < headLength ? start + probe : probe - headLength] < edge) {
            low = probe + 1;
            for (let next = probe + step; next < high; next = probe + step) {
              if (x[next < headLength ? start + next : next - headLength] >= edge) {
                high = next;
                break;
              }
              low = next + 1;
              step *= 2;
            }
          } else {
            high = probe;
            for (let next = probe - step; next >= low; next = probe - step) {
              if (x[next < headLength ? start + next : next - headLength] < edge) {
                low = next + 1;
                break;
              }
              high = next;
              step *= 2;
            }
          }
          while (low < high) {
            const middle = low + Math.floor((high - low) / 2);
            if (x[middle < headLength ? start + middle : middle - headLength] <= edge) {
              low = middle + 1;
            } else {
              high = middle;
            }
          }
        }
        columnEnd = low;
        stride = columnEnd - columnStart;
      }
    }
    work[column] = columnEnd;
    columnStart = columnEnd;
  }
}

/**
 * Find the first minimum and first maximum of each of columns `[from, to)`
 * that holds three or more points.
 */
function findColumnExtremes(
  index: RingMinMaxIndex,
  y: Float64Array,
  start: number,
  capacity: number,
  headLength: number,
  columns: number,
  work: Float64Array,
  from: number,
  to: number,
): void {
  const base = columns + 1;
  for (let column = from; column < to; column += 1) {
    const columnStart = work[column];
    const last = work[column + 1] - 1;
    if (last - columnStart < 2) continue;
    const firstSlot = columnStart < headLength ? start + columnStart : columnStart - headLength;
    const lastSlot = last < headLength ? start + last : last - headLength;
    index.begin();
    if (firstSlot <= lastSlot) {
      index.scan(y, firstSlot, lastSlot + 1);
    } else {
      index.scan(y, firstSlot, capacity);
      index.scan(y, 0, lastSlot + 1);
    }
    const minSlot = index.minSlot;
    const maxSlot = index.maxSlot;
    const entry = base + column * 4;
    work[entry] = minSlot >= start ? minSlot - start : minSlot + capacity - start;
    work[entry + 1] = maxSlot >= start ? maxSlot - start : maxSlot + capacity - start;
    work[entry + 2] = index.minValue;
    work[entry + 3] = index.maxValue;
  }
}

/**
 * Write the first, minimum, maximum and last point of each non-empty column
 * in `[from, to)`, in ring order and without repeats, starting at `count`.
 * Returns the new count.
 */
function writeColumnPoints(
  x: Float64Array,
  y: Float64Array,
  start: number,
  headLength: number,
  columns: number,
  work: Float64Array,
  outX: Float64Array,
  outY: Float64Array,
  count: number,
  from: number,
  to: number,
): number {
  const base = columns + 1;
  for (let column = from; column < to; column += 1) {
    const columnStart = work[column];
    const last = work[column + 1] - 1;
    if (last < columnStart) continue;
    const firstSlot = columnStart < headLength ? start + columnStart : columnStart - headLength;
    outX[count] = x[firstSlot];
    outY[count] = y[firstSlot];
    count += 1;
    if (last === columnStart) continue;
    if (last - columnStart >= 2) {
      const entry = base + column * 4;
      const minPosition = work[entry];
      const maxPosition = work[entry + 1];
      const minFirst = minPosition <= maxPosition;
      const earlier = minFirst ? minPosition : maxPosition;
      const later = minFirst ? maxPosition : minPosition;
      if (earlier > columnStart && earlier < last) {
        outX[count] = x[earlier < headLength ? start + earlier : earlier - headLength];
        outY[count] = work[minFirst ? entry + 2 : entry + 3];
        count += 1;
      }
      if (later > earlier && later < last) {
        outX[count] = x[later < headLength ? start + later : later - headLength];
        outY[count] = work[minFirst ? entry + 3 : entry + 2];
        count += 1;
      }
    }
    const lastSlot = last < headLength ? start + last : last - headLength;
    outX[count] = x[lastSlot];
    outY[count] = y[lastSlot];
    count += 1;
  }
  return count;
}

/**
 * The same reduction as the three passes above, by reading every visible
 * point once. Cheaper while columns hold few points, because nothing is
 * searched for. Returns the new count.
 */
function writeColumnsByScan(
  x: Float64Array,
  y: Float64Array,
  start: number,
  capacity: number,
  headLength: number,
  visibleStart: number,
  visibleEnd: number,
  xMin: number,
  xMax: number,
  columns: number,
  outX: Float64Array,
  outY: Float64Array,
  count: number,
): number {
  const columnWidth = (xMax - xMin) / columns;
  let position = visibleStart;
  let slot = position < headLength ? start + position : position - headLength;
  for (let column = 0; column < columns && position < visibleEnd; column += 1) {
    // The last column has no right edge: it takes every point that is left.
    const edge = column < columns - 1 ? xMin + (column + 1) * columnWidth : Infinity;
    if (!(x[slot] < edge)) continue;
    const firstPosition = position;
    let minPosition = position;
    let maxPosition = position;
    let minSlot = slot;
    let maxSlot = slot;
    let minValue = y[slot];
    let maxValue = minValue;
    let lastSlot = slot;
    outX[count] = x[slot];
    outY[count] = minValue;
    count += 1;
    for (;;) {
      position += 1;
      slot += 1;
      if (slot === capacity) slot = 0;
      if (position >= visibleEnd || !(x[slot] < edge)) break;
      const value = y[slot];
      if (value < minValue) {
        minValue = value;
        minPosition = position;
        minSlot = slot;
      }
      if (value > maxValue) {
        maxValue = value;
        maxPosition = position;
        maxSlot = slot;
      }
      lastSlot = slot;
    }
    const last = position - 1;
    if (last === firstPosition) continue;
    const minFirst = minPosition <= maxPosition;
    const earlier = minFirst ? minPosition : maxPosition;
    const later = minFirst ? maxPosition : minPosition;
    if (earlier > firstPosition && earlier < last) {
      outX[count] = x[minFirst ? minSlot : maxSlot];
      outY[count] = minFirst ? minValue : maxValue;
      count += 1;
    }
    if (later > earlier && later < last) {
      outX[count] = x[minFirst ? maxSlot : minSlot];
      outY[count] = minFirst ? maxValue : minValue;
      count += 1;
    }
    outX[count] = x[lastSlot];
    outY[count] = y[lastSlot];
    count += 1;
  }
  return count;
}

function emptyResult(
  sourceRevision: number,
  pointBudget: number,
  requestedBackend: KernelBackend,
): ViewportResult {
  return {
    x: new Float64Array(),
    y: new Float64Array(),
    sourceRevision,
    pointBudget,
    selectedPoints: 0,
    visiblePoints: 0,
    edgeNeighborPoints: 0,
    requestedBackend,
    backend: null,
    reason: "no-kernel",
    outputBytes: 0,
  };
}

/**
 * Owns validated paired time-series history and reduces inclusive viewports to
 * a pixel-derived, hard-bounded result. Call it in a worker when main-thread
 * isolation is needed.
 */
export class TimeSeriesSession {
  readonly #capacity: number;
  readonly #maxOutputPoints: number;
  readonly #maxIngestionBatchPoints: number;
  readonly #pointsPerPixel: number;
  readonly #x: Float64Array;
  readonly #y: Float64Array;
  readonly #index: RingMinMaxIndex | null;
  #scratchX: Float64Array;
  #scratchY: Float64Array;
  #start = 0;
  #length = 0;
  #sourceRevision = 0;

  constructor(options: TimeSeriesSessionOptions) {
    if (options === null || typeof options !== "object") {
      throw new TypeError("options are required");
    }
    this.#capacity = positiveInteger(options.capacity, "capacity");
    this.#maxOutputPoints = positiveInteger(options.maxOutputPoints, "maxOutputPoints");
    this.#maxIngestionBatchPoints = positiveInteger(
      options.maxIngestionBatchPoints ?? options.capacity,
      "maxIngestionBatchPoints",
    );
    this.#pointsPerPixel = positiveFinite(options.pointsPerPixel ?? 1, "pointsPerPixel");
    const blockSize = indexBlockSize(options.index);
    this.#x = new Float64Array(this.#capacity);
    this.#y = new Float64Array(this.#capacity);
    this.#index = blockSize === null ? null : new RingMinMaxIndex(this.#capacity, blockSize);
    // An indexed session linearizes only for budgets too small for one column,
    // so it reserves the scratch pair on first use.
    this.#scratchX = new Float64Array(this.#index ? 0 : this.#capacity);
    this.#scratchY = new Float64Array(this.#index ? 0 : this.#capacity);
  }

  /** Current externally observable retention and configuration state. */
  get state(): TimeSeriesSessionState {
    const sourceCapacityBytes = this.#capacity * Float64Array.BYTES_PER_ELEMENT * 2;
    const scratchCapacityBytes = this.#scratchX.byteLength + this.#scratchY.byteLength;
    const indexCapacityBytes = this.#index?.byteLength ?? 0;
    const pendingAppendCapacityBytes =
      this.#maxIngestionBatchPoints * Float64Array.BYTES_PER_ELEMENT * 2;
    const outputCapacityBytes =
      Math.min(this.#capacity, this.#maxOutputPoints) * Float64Array.BYTES_PER_ELEMENT * 2;
    return {
      capacity: this.#capacity,
      maxOutputPoints: this.#maxOutputPoints,
      maxIngestionBatchPoints: this.#maxIngestionBatchPoints,
      pointsPerPixel: this.#pointsPerPixel,
      retainedPoints: this.#length,
      oldestX: this.#length === 0 ? null : this.#x[this.#start],
      newestX: this.#length === 0 ? null : this.#x[this.#physicalIndex(this.#length - 1)],
      sourceRevision: this.#sourceRevision,
      bufferBytes: {
        retainedSourceBytes: this.#length * Float64Array.BYTES_PER_ELEMENT * 2,
        sourceCapacityBytes,
        scratchCapacityBytes,
        ...(this.#index ? { indexCapacityBytes } : {}),
        pendingAppendCapacityBytes,
        outputCapacityBytes,
        totalAccountedCapacityBytes:
          sourceCapacityBytes +
          scratchCapacityBytes +
          indexCapacityBytes +
          pendingAppendCapacityBytes +
          outputCapacityBytes,
      },
    };
  }

  /** Replace history with a safe copy, retaining the newest capacity points. */
  load(x: Float64Array, y: Float64Array): TimeSeriesSessionState {
    validateSeries(x, y);
    const retained = Math.min(x.length, this.#capacity);
    const start = x.length - retained;
    this.#x.set(x.subarray(start), 0);
    this.#y.set(y.subarray(start), 0);
    this.#index?.update(this.#y, 0, retained);
    this.#start = 0;
    this.#length = retained;
    this.#sourceRevision += 1;
    return this.state;
  }

  /**
   * Append one validated nondecreasing batch and evict the oldest paired
   * points when fixed retention capacity is exceeded.
   */
  append(x: Float64Array, y: Float64Array): TimeSeriesSessionState {
    validateSeries(x, y);
    if (x.length > this.#maxIngestionBatchPoints) {
      throw new RangeError(
        `append batch length must not exceed maxIngestionBatchPoints (${this.#maxIngestionBatchPoints})`,
      );
    }
    if (x.length === 0) return this.state;
    const newestX = this.#length === 0 ? null : this.#x[this.#physicalIndex(this.#length - 1)];
    if (newestX !== null && x[0] < newestX) {
      throw new RangeError("appended x values must not precede the last retained timestamp");
    }

    if (x.length >= this.#capacity) {
      const inputStart = x.length - this.#capacity;
      this.#x.set(x.subarray(inputStart), 0);
      this.#y.set(y.subarray(inputStart), 0);
      this.#index?.update(this.#y, 0, this.#capacity);
      this.#start = 0;
      this.#length = this.#capacity;
    } else {
      const evicted = Math.max(0, this.#length + x.length - this.#capacity);
      if (evicted > 0) {
        this.#start = this.#physicalIndex(evicted);
        this.#length -= evicted;
      }
      const writeStart = this.#physicalIndex(this.#length);
      const firstLength = Math.min(x.length, this.#capacity - writeStart);
      this.#x.set(x.subarray(0, firstLength), writeStart);
      this.#y.set(y.subarray(0, firstLength), writeStart);
      this.#index?.update(this.#y, writeStart, writeStart + firstLength);
      if (firstLength < x.length) {
        this.#x.set(x.subarray(firstLength), 0);
        this.#y.set(y.subarray(firstLength), 0);
        this.#index?.update(this.#y, 0, x.length - firstLength);
      }
      this.#length += x.length;
    }
    this.#sourceRevision += 1;
    return this.state;
  }

  /** Select and reduce an inclusive viewport into independently owned buffers. */
  async view(request: ViewportRequest, options: KernelCallOptions = {}): Promise<ViewportResult> {
    if (request === null || typeof request !== "object") {
      throw new TypeError("viewport request is required");
    }
    const { xMin, xMax, widthCssPixels } = request;
    const devicePixelRatio = request.devicePixelRatio ?? 1;
    if (!Number.isFinite(xMin) || !Number.isFinite(xMax) || xMin > xMax) {
      throw new RangeError("viewport xMin and xMax must be finite with xMin <= xMax");
    }
    if (!Number.isFinite(widthCssPixels) || widthCssPixels < 0) {
      throw new RangeError("widthCssPixels must be a nonnegative finite number");
    }
    positiveFinite(devicePixelRatio, "devicePixelRatio");

    const requestedBackend = options.backend ?? "auto";
    const physicalTarget = Math.floor(widthCssPixels * devicePixelRatio * this.#pointsPerPixel);
    const pointBudget =
      widthCssPixels === 0 ? 0 : Math.min(this.#maxOutputPoints, Math.max(1, physicalTarget));
    if (pointBudget === 0 || this.#length === 0) {
      return emptyResult(this.#sourceRevision, pointBudget, requestedBackend);
    }

    if (this.#index) {
      const indexed = this.#viewIndexed(this.#index, xMin, xMax, pointBudget, requestedBackend);
      if (indexed) return indexed;
      if (this.#scratchX.length === 0) {
        this.#scratchX = new Float64Array(this.#capacity);
        this.#scratchY = new Float64Array(this.#capacity);
      }
    }

    this.#linearize();
    const visibleStart = lowerBound(this.#scratchX, this.#length, xMin);
    const visibleEnd = upperBound(this.#scratchX, this.#length, xMax);
    const selectedStart = visibleStart > 0 ? visibleStart - 1 : visibleStart;
    const selectedEnd = visibleEnd < this.#length ? visibleEnd + 1 : visibleEnd;
    const visiblePoints = visibleEnd - visibleStart;
    const edgeNeighborPoints =
      (selectedStart < visibleStart ? 1 : 0) + (selectedEnd > visibleEnd ? 1 : 0);
    const selectedPoints = selectedEnd - selectedStart;
    if (selectedPoints === 0) {
      return emptyResult(this.#sourceRevision, pointBudget, requestedBackend);
    }

    const selectedX = this.#scratchX.subarray(selectedStart, selectedEnd);
    const selectedY = this.#scratchY.subarray(selectedStart, selectedEnd);
    const metadata = {
      sourceRevision: this.#sourceRevision,
      pointBudget,
      selectedPoints,
      visiblePoints,
      edgeNeighborPoints,
    };
    if (selectedPoints <= pointBudget) {
      return {
        x: new Float64Array(selectedX),
        y: new Float64Array(selectedY),
        ...metadata,
        requestedBackend,
        backend: null,
        reason: "no-kernel",
        outputBytes: selectedPoints * Float64Array.BYTES_PER_ELEMENT * 2,
      };
    }

    if (pointBudget === 1) {
      const midpoint = xMin + (xMax - xMin) / 2;
      let chosen = 0;
      for (let index = 1; index < selectedPoints; index += 1) {
        if (Math.abs(selectedX[index] - midpoint) < Math.abs(selectedX[chosen] - midpoint)) {
          chosen = index;
        }
      }
      return {
        x: new Float64Array([selectedX[chosen]]),
        y: new Float64Array([selectedY[chosen]]),
        ...metadata,
        requestedBackend,
        backend: null,
        reason: "no-kernel",
        outputBytes: Float64Array.BYTES_PER_ELEMENT * 2,
      };
    }

    const execution = await downsampleKernels.lttb.withBackend(
      selectedX,
      selectedY,
      pointBudget,
      options,
    );
    const result = {
      ...execution.result,
      ...metadata,
      requestedBackend: execution.requestedBackend,
      backend: execution.backend,
      reason: execution.reason,
    };
    return {
      ...result,
      outputBytes: result.x.byteLength + result.y.byteLength,
    };
  }

  /**
   * Answer a viewport from the ring without linearizing it. Returns null when
   * the budget is too small for one M4 column, which leaves the viewport to
   * the unindexed path.
   */
  #viewIndexed(
    index: RingMinMaxIndex,
    xMin: number,
    xMax: number,
    pointBudget: number,
    requestedBackend: KernelBackend,
  ): ViewportResult | null {
    const x = this.#x;
    const y = this.#y;
    const capacity = this.#capacity;
    const start = this.#start;
    const length = this.#length;
    // Logical positions [0, headLength) sit in slots [start, capacity) and the
    // rest wrap to slot 0. Both runs are ordered, and the second follows the
    // first, so one comparison picks the run a search belongs to.
    const headLength = Math.min(length, capacity - start);
    const wrapped = length > headLength;

    const visibleStart =
      wrapped && x[0] < xMin
        ? headLength + lowerBoundIn(x, 0, length - headLength, xMin)
        : lowerBoundIn(x, start, start + headLength, xMin) - start;
    const visibleEnd =
      wrapped && x[0] <= xMax
        ? headLength + upperBoundIn(x, 0, length - headLength, xMax)
        : upperBoundIn(x, start, start + headLength, xMax) - start;
    const selectedStart = visibleStart > 0 ? visibleStart - 1 : visibleStart;
    const selectedEnd = visibleEnd < length ? visibleEnd + 1 : visibleEnd;
    const visiblePoints = visibleEnd - visibleStart;
    const edgeNeighborPoints =
      (selectedStart < visibleStart ? 1 : 0) + (selectedEnd > visibleEnd ? 1 : 0);
    const selectedPoints = selectedEnd - selectedStart;
    if (selectedPoints === 0) {
      return emptyResult(this.#sourceRevision, pointBudget, requestedBackend);
    }

    const metadata = {
      sourceRevision: this.#sourceRevision,
      pointBudget,
      selectedPoints,
      visiblePoints,
      edgeNeighborPoints,
    };
    if (selectedPoints <= pointBudget) {
      return {
        x: this.#copyLogicalRange(x, selectedStart, selectedEnd),
        y: this.#copyLogicalRange(y, selectedStart, selectedEnd),
        ...metadata,
        requestedBackend,
        backend: null,
        reason: "no-kernel",
        outputBytes: selectedPoints * Float64Array.BYTES_PER_ELEMENT * 2,
      };
    }

    const columns = Math.floor((pointBudget - edgeNeighborPoints) / 4);
    if (columns < 1) return null;

    const outX = new Float64Array(edgeNeighborPoints + columns * 4);
    const outY = new Float64Array(outX.length);
    let count = 0;
    if (selectedStart < visibleStart) {
      const slot = selectedStart < headLength ? start + selectedStart : selectedStart - headLength;
      outX[0] = x[slot];
      outY[0] = y[slot];
      count = 1;
    }

    if (visiblePoints <= columns * index.blockSize) {
      // Columns shorter than an index block on average: the index has nothing
      // to skip, so read the points through.
      count = writeColumnsByScan(
        x,
        y,
        start,
        capacity,
        headLength,
        visibleStart,
        visibleEnd,
        xMin,
        xMax,
        columns,
        outX,
        outY,
        count,
      );
    } else {
      // Three short passes over a chunk of columns at a time: where each
      // column starts, where its extremes are, then the points themselves.
      // The first and last pass are small loops whose memory reads do not
      // wait on one another, and a chunk is small enough to stay in the
      // nearest cache between passes.
      const work = new Float64Array(columns * 5 + 1);
      work[0] = visibleStart;
      work[columns] = visibleEnd;
      for (let from = 0; from < columns; from += COLUMN_CHUNK) {
        const to = Math.min(from + COLUMN_CHUNK, columns);
        findColumnBounds(
          x,
          start,
          headLength,
          visibleStart,
          visibleEnd,
          xMin,
          xMax,
          columns,
          work,
          from + 1,
          Math.min(to + 1, columns),
        );
        findColumnExtremes(index, y, start, capacity, headLength, columns, work, from, to);
        count = writeColumnPoints(
          x,
          y,
          start,
          headLength,
          columns,
          work,
          outX,
          outY,
          count,
          from,
          to,
        );
      }
    }
    if (selectedEnd > visibleEnd) {
      const slot = visibleEnd < headLength ? start + visibleEnd : visibleEnd - headLength;
      outX[count] = x[slot];
      outY[count] = y[slot];
      count += 1;
    }

    return {
      x: count === outX.length ? outX : outX.slice(0, count),
      y: count === outY.length ? outY : outY.slice(0, count),
      ...metadata,
      requestedBackend,
      backend: "js",
      reason: "index",
      outputBytes: count * Float64Array.BYTES_PER_ELEMENT * 2,
    };
  }

  /** Copy logical positions `[from, to)` of a ring column into a new array. */
  #copyLogicalRange(values: Float64Array, from: number, to: number): Float64Array {
    const out = new Float64Array(to - from);
    const headLength = this.#capacity - this.#start;
    if (to <= headLength) {
      out.set(values.subarray(this.#start + from, this.#start + to), 0);
    } else if (from >= headLength) {
      out.set(values.subarray(from - headLength, to - headLength), 0);
    } else {
      out.set(values.subarray(this.#start + from, this.#capacity), 0);
      out.set(values.subarray(0, to - headLength), headLength - from);
    }
    return out;
  }

  #physicalIndex(logicalIndex: number): number {
    return (this.#start + logicalIndex) % this.#capacity;
  }

  #linearize(): void {
    if (this.#length === 0) return;
    const firstLength = Math.min(this.#length, this.#capacity - this.#start);
    this.#scratchX.set(this.#x.subarray(this.#start, this.#start + firstLength), 0);
    this.#scratchY.set(this.#y.subarray(this.#start, this.#start + firstLength), 0);
    if (firstLength < this.#length) {
      const remaining = this.#length - firstLength;
      this.#scratchX.set(this.#x.subarray(0, remaining), firstLength);
      this.#scratchY.set(this.#y.subarray(0, remaining), firstLength);
    }
  }
}
