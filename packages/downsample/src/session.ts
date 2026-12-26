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
  const blockSize = positiveInteger(index.blockSize ?? DEFAULT_INDEX_BLOCK_SIZE, "index.blockSize");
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
 * Indexed viewports keep one work array per call. For `columns` columns there
 * are `columns + 1` edges: edge `j` is where column `j` starts and column
 * `j - 1` ends. The array holds five numbers per edge and six per column, in
 * the order of the offsets below, and after them the notes one pass leaves for
 * the next about the chunk of edges in hand.
 *
 * Logical position `p` of the ring lives in slot `start + p` while
 * `p < headLength`, and in slot `p - headLength` after the wrap.
 */

/** Edges or columns handled per pass before the next pass takes over. */
const COLUMN_CHUNK = 32;

/** Per edge, in blocks of `columns + 1`: the position of the first point at or after it. */
const EDGE_POSITION = 0;
/** ... the x and the y of that point, when it is visible. */
const EDGE_X = 1;
const EDGE_Y = 3;
/** ... and the x and the y of the visible point just before it, when there is one. */
const EDGE_X_BEFORE = 2;
const EDGE_Y_BEFORE = 4;
const EDGE_FIELDS = 5;
/** Per column of three points or more: positions of its first minimum and first maximum, their y, their x. */
const COLUMN_FIELDS = 6;
/** Per edge of the chunk in hand: the slots left to search, what to add to a slot to get a position, and a first guess. */
const CHUNK_FIELDS = 4;

function workLength(columns: number): number {
  return (columns + 1) * EDGE_FIELDS + columns * COLUMN_FIELDS + COLUMN_CHUNK * CHUNK_FIELDS;
}

/** Note the position of an edge and the x and y of the visible points on both sides of it. */
function noteEdge(
  x: Float64Array,
  y: Float64Array,
  start: number,
  headLength: number,
  visibleStart: number,
  visibleEnd: number,
  work: Float64Array,
  edge: number,
  position: number,
): void {
  const at = edge * EDGE_FIELDS;
  work[at + EDGE_POSITION] = position;
  if (position < visibleEnd) {
    const slot = position < headLength ? start + position : position - headLength;
    work[at + EDGE_X] = x[slot];
    work[at + EDGE_Y] = y[slot];
  }
  if (position > visibleStart) {
    const before = position - 1;
    const slot = before < headLength ? start + before : before - headLength;
    work[at + EDGE_X_BEFORE] = x[slot];
    work[at + EDGE_Y_BEFORE] = y[slot];
  }
}

/**
 * Find where every column starts and what its extremes are. Edge `j`, for `j`
 * in `[1, columns)`, is the first visible position whose x is not below
 * `xMin + j * ((xMax - xMin) / columns)`; the caller has set the position of
 * edge 0 and of edge `columns`.
 *
 * The work goes a chunk of edges at a time, in passes. A pass first guesses
 * where each edge is, then reads what the later passes will want at each
 * guess (x, y and the index's record for the block), then settles each edge
 * against the points on both sides of it. Nothing the middle pass reads waits
 * on anything else it reads, so the memory for a whole chunk arrives together.
 * The last pass finds the extremes of the columns the chunk has closed.
 *
 * The guesses come from the cheapest source that works. While x rises evenly
 * across the viewport, an edge is where its share of the x range puts it,
 * give or take a point. Once that fails, each edge is narrowed to one block
 * on `firstX`, the index's copy of every block's first x, and guessed from
 * the x on both sides of that block. Where x is too uneven for that as well,
 * the edges of a chunk are halved in step, which keeps their reads together
 * too.
 */
function findColumns(
  index: RingMinMaxIndex,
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
  work: Float64Array,
): void {
  const firstX = index.firstX;
  const blockSize = index.blockSize;
  const columnWidth = (xMax - xMin) / columns;
  const notes = (columns + 1) * EDGE_FIELDS + columns * COLUMN_FIELDS;
  const blocksPerSlot = 1 / blockSize;
  const pointsPerColumn = (visibleEnd - visibleStart) / columns;
  // The visible positions in the ring's first run of slots, and in its second.
  const firstEnd = visibleEnd < headLength ? visibleEnd : headLength;
  const secondStart = visibleStart > headLength ? visibleStart : headLength;
  const inFirst = visibleStart < firstEnd;
  const inSecond = secondStart < visibleEnd;
  const firstLastX = inFirst ? x[start + firstEnd - 1] : -Infinity;
  // Per run: the slots to search, the blocks whose first slot is among them,
  // and the block the last edge came to, which no later edge comes before.
  const firstLow = start + visibleStart;
  const firstHigh = start + firstEnd;
  const firstBlockLow = Math.ceil(firstLow * blocksPerSlot);
  const firstBlockHigh = Math.ceil(firstHigh * blocksPerSlot);
  let firstBlock = firstBlockLow;
  const secondLow = secondStart - headLength;
  const secondHigh = visibleEnd - headLength;
  const secondBlockLow = Math.ceil(secondLow * blocksPerSlot);
  const secondBlockHigh = Math.ceil(secondHigh * blocksPerSlot);
  let secondBlock = secondBlockLow;
  let stride = 1;
  // Whether the last chunk's guesses mostly missed.
  let scattered = false;
  let woken = 0;
  // Positions per unit of x, while x has been seen to rise evenly.
  const firstVisibleX =
    x[visibleStart < headLength ? start + visibleStart : visibleStart - headLength];
  const lastVisibleX =
    x[visibleEnd - 1 < headLength ? start + visibleEnd - 1 : visibleEnd - 1 - headLength];
  let even = lastVisibleX > firstVisibleX;
  const positionsPerX = (visibleEnd - 1 - visibleStart) / (lastVisibleX - firstVisibleX);

  {
    const slot = visibleStart < headLength ? start + visibleStart : visibleStart - headLength;
    const last = visibleEnd - 1;
    const lastSlot = last < headLength ? start + last : last - headLength;
    work[EDGE_X] = x[slot];
    work[EDGE_Y] = y[slot];
    work[columns * EDGE_FIELDS + EDGE_X_BEFORE] = x[lastSlot];
    work[columns * EDGE_FIELDS + EDGE_Y_BEFORE] = y[lastSlot];
  }

  for (let from = 1; ; from += COLUMN_CHUNK) {
    const to = from + COLUMN_CHUNK < columns ? from + COLUMN_CHUNK : columns;

    if (even) {
      // Guess each edge from its place in the x range, read around the
      // guesses, then accept each guess, or the point next to it, if the
      // points on both sides agree. One edge that does not ends this for the
      // rest of the viewport.
      for (let edge = from; edge < to; edge += 1) {
        const target = xMin + edge * columnWidth;
        let guess = visibleStart + Math.ceil((target - firstVisibleX) * positionsPerX);
        if (!(guess >= visibleStart)) guess = visibleStart;
        if (guess > visibleEnd) guess = visibleEnd;
        work[notes + (edge - from) * CHUNK_FIELDS] = guess;
      }
      for (let edge = from; edge < to; edge += 1) {
        const guess = work[notes + (edge - from) * CHUNK_FIELDS];
        const position = guess < visibleEnd ? guess : visibleEnd - 1;
        const slot = position < headLength ? start + position : position - headLength;
        woken += x[slot] + y[slot] + index.touch(slot);
      }
      for (let edge = from; edge < to; edge += 1) {
        const target = xMin + edge * columnWidth;
        let position = work[notes + (edge - from) * CHUNK_FIELDS];
        if (
          position < visibleEnd &&
          x[position < headLength ? start + position : position - headLength] < target
        ) {
          position += 1;
        } else if (
          position > visibleStart &&
          x[position - 1 < headLength ? start + position - 1 : position - 1 - headLength] >= target
        ) {
          position -= 1;
        }
        if (
          (position < visibleEnd &&
            x[position < headLength ? start + position : position - headLength] < target) ||
          (position > visibleStart &&
            x[position - 1 < headLength ? start + position - 1 : position - 1 - headLength] >=
              target)
        ) {
          even = false;
          break;
        }
        noteEdge(x, y, start, headLength, visibleStart, visibleEnd, work, edge, position);
      }
    }
    if (even) {
      findColumnExtremes(
        index,
        x,
        y,
        start,
        capacity,
        headLength,
        columns,
        work,
        from - 1,
        to === columns ? columns : to - 1,
      );
      if (to === columns) break;
      continue;
    }

    // Where the chunk's edges would fall if x rose evenly: wake that part of
    // `firstX`, in case it has left the cache.
    for (let edge = from; edge < to; edge += 1) {
      const position = visibleStart + Math.floor(edge * pointsPerColumn);
      const slot = position < headLength ? start + position : position - headLength;
      woken += firstX[Math.floor(slot * blocksPerSlot)];
    }

    for (let edge = from; edge < to; edge += 1) {
      const target = xMin + edge * columnWidth;
      const note = notes + (edge - from) * CHUNK_FIELDS;
      const useFirst = inFirst && firstLastX >= target;
      if (!useFirst && !inSecond) {
        // Past every visible point.
        work[note] = visibleEnd;
        work[note + 1] = visibleEnd;
        work[note + 2] = 0;
        work[note + 3] = visibleEnd;
        continue;
      }
      const slotLow = useFirst ? firstLow : secondLow;
      const slotHigh = useFirst ? firstHigh : secondHigh;
      const blockLow = useFirst ? firstBlockLow : secondBlockLow;
      const blockHigh = useFirst ? firstBlockHigh : secondBlockHigh;
      // The first block in [low, high) whose first x is not below the target,
      // else `high`. Look one stride past the last answer, widen the steps
      // until the target is bracketed, then halve.
      let low = useFirst ? firstBlock : secondBlock;
      let high = blockHigh;
      const origin = low;
      if (low < high) {
        let probe = low + stride;
        if (probe >= high) probe = high - 1;
        let step = 1;
        if (firstX[probe] < target) {
          low = probe + 1;
          for (let next = probe + step; next < high; next = probe + step) {
            if (firstX[next] >= target) {
              high = next;
              break;
            }
            low = next + 1;
            step *= 2;
          }
        } else {
          high = probe;
          for (let next = probe - step; next >= low; next = probe - step) {
            if (firstX[next] < target) {
              low = next + 1;
              break;
            }
            high = next;
            step *= 2;
          }
        }
        while (low < high) {
          const middle = (low + high) >>> 1;
          if (firstX[middle] < target) low = middle + 1;
          else high = middle;
        }
      }
      stride = low - origin;
      if (useFirst) firstBlock = low;
      else secondBlock = low;
      // The answer is after the first slot of the block before, and at or
      // before the first slot of this one. Between two first slots, guess
      // that x rises evenly.
      const slotFrom = low > blockLow ? (low - 1) * blockSize + 1 : slotLow;
      const slotTo = low < blockHigh ? low * blockSize : slotHigh;
      let guess = slotFrom;
      if (low > blockLow && low < blockHigh) {
        const below = firstX[low - 1];
        guess = slotFrom - 1 + Math.ceil(((target - below) / (firstX[low] - below)) * blockSize);
        if (!(guess >= slotFrom)) guess = slotFrom;
      }
      work[note] = slotFrom;
      work[note + 1] = slotTo;
      work[note + 2] = useFirst ? -start : headLength;
      work[note + 3] = guess;
    }

    if (scattered) {
      // Halve every edge's slots in step, so that each round's reads go out
      // together: fewer than a block's worth of slots is settled in as many
      // rounds as a block has bits.
      for (let width = blockSize; width > 1; width /= 2) {
        for (let edge = from; edge < to; edge += 1) {
          const note = notes + (edge - from) * CHUNK_FIELDS;
          const low = work[note];
          const high = work[note + 1];
          if (low < high) {
            const middle = low + Math.floor((high - low) / 2);
            if (x[middle] < xMin + edge * columnWidth) work[note] = middle + 1;
            else work[note + 1] = middle;
          }
        }
      }
    }

    for (let edge = from; edge < to; edge += 1) {
      const note = notes + (edge - from) * CHUNK_FIELDS;
      const slotFrom = work[note];
      const slotTo = work[note + 1];
      const guess = work[note + 3];
      // Any slot next to the answer will do; one before a settled answer is
      // always a slot that exists.
      let slot = guess < slotTo ? guess : slotTo - 1;
      if (slotFrom >= slotTo) slot = slotFrom > 0 ? slotFrom - 1 : 0;
      woken += x[slot] + y[slot] + index.touch(slot);
    }

    let missed = 0;
    for (let edge = from; edge < to; edge += 1) {
      const target = xMin + edge * columnWidth;
      const note = notes + (edge - from) * CHUNK_FIELDS;
      let low = work[note];
      let high = work[note + 1];
      if (low < high) {
        const guess = work[note + 3];
        if (guess < high && x[guess] < target) {
          low = guess + 1;
        } else if (guess > low && x[guess - 1] >= target) {
          high = guess - 1;
        } else {
          low = guess;
          high = guess;
        }
        if (low < high) {
          missed += 1;
          do {
            const middle = low + Math.floor((high - low) / 2);
            if (x[middle] < target) low = middle + 1;
            else high = middle;
          } while (low < high);
        }
      }
      noteEdge(x, y, start, headLength, visibleStart, visibleEnd, work, edge, low + work[note + 2]);
    }
    scattered = missed * 4 > to - from;

    // The columns that now have both edges: up to the one before the last
    // edge found, or all the rest once every edge is known.
    findColumnExtremes(
      index,
      x,
      y,
      start,
      capacity,
      headLength,
      columns,
      work,
      from - 1,
      to === columns ? columns : to - 1,
    );
    if (to === columns) break;
  }
  // Keeps the second pass's reads from being dropped as unused.
  work[work.length - 1] = woken;
}

/**
 * Find the first minimum and first maximum of each of columns `[from, to)`
 * that holds three or more points, then the x of each.
 */
function findColumnExtremes(
  index: RingMinMaxIndex,
  x: Float64Array,
  y: Float64Array,
  start: number,
  capacity: number,
  headLength: number,
  columns: number,
  work: Float64Array,
  from: number,
  to: number,
): void {
  const base = (columns + 1) * EDGE_FIELDS;
  for (let column = from; column < to; column += 1) {
    const columnStart = work[column * EDGE_FIELDS + EDGE_POSITION];
    const last = work[(column + 1) * EDGE_FIELDS + EDGE_POSITION] - 1;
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
    const entry = base + column * COLUMN_FIELDS;
    work[entry] = index.minSlot;
    work[entry + 1] = index.maxSlot;
    work[entry + 2] = index.minValue;
    work[entry + 3] = index.maxValue;
  }
  // The x of every extreme, read together, and its slot turned into a position.
  for (let column = from; column < to; column += 1) {
    if (
      work[(column + 1) * EDGE_FIELDS + EDGE_POSITION] -
        work[column * EDGE_FIELDS + EDGE_POSITION] <
      3
    ) {
      continue;
    }
    const entry = base + column * COLUMN_FIELDS;
    const minSlot = work[entry];
    const maxSlot = work[entry + 1];
    work[entry + 4] = x[minSlot];
    work[entry + 5] = x[maxSlot];
    work[entry] = minSlot >= start ? minSlot - start : minSlot + capacity - start;
    work[entry + 1] = maxSlot >= start ? maxSlot - start : maxSlot + capacity - start;
  }
}

/**
 * Write the first, minimum, maximum and last point of each non-empty column,
 * in ring order and without repeats, starting at `count`, and return the new
 * count. Without `outX` and `outY`, only count.
 */
function writeColumnPoints(
  columns: number,
  work: Float64Array,
  outX: Float64Array | null,
  outY: Float64Array | null,
  count: number,
): number {
  const base = (columns + 1) * EDGE_FIELDS;
  for (let column = 0; column < columns; column += 1) {
    const edge = column * EDGE_FIELDS;
    const columnStart = work[edge + EDGE_POSITION];
    const last = work[edge + EDGE_FIELDS + EDGE_POSITION] - 1;
    if (last < columnStart) continue;
    if (outX !== null && outY !== null) {
      outX[count] = work[edge + EDGE_X];
      outY[count] = work[edge + EDGE_Y];
    }
    count += 1;
    if (last === columnStart) continue;
    if (last - columnStart >= 2) {
      const entry = base + column * COLUMN_FIELDS;
      const minPosition = work[entry];
      const maxPosition = work[entry + 1];
      const minFirst = minPosition <= maxPosition;
      const earlier = minFirst ? minPosition : maxPosition;
      const later = minFirst ? maxPosition : minPosition;
      if (earlier > columnStart && earlier < last) {
        if (outX !== null && outY !== null) {
          outX[count] = work[minFirst ? entry + 4 : entry + 5];
          outY[count] = work[minFirst ? entry + 2 : entry + 3];
        }
        count += 1;
      }
      if (later > earlier && later < last) {
        if (outX !== null && outY !== null) {
          outX[count] = work[minFirst ? entry + 5 : entry + 4];
          outY[count] = work[minFirst ? entry + 3 : entry + 2];
        }
        count += 1;
      }
    }
    if (outX !== null && outY !== null) {
      outX[count] = work[edge + EDGE_FIELDS + EDGE_X_BEFORE];
      outY[count] = work[edge + EDGE_FIELDS + EDGE_Y_BEFORE];
    }
    count += 1;
  }
  return count;
}

/**
 * The same reduction as the passes above, by reading every visible point
 * once. Cheaper while columns hold few points, because nothing is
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
    this.#index?.update(this.#x, this.#y, 0, retained);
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
      this.#index?.update(this.#x, this.#y, 0, this.#capacity);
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
      this.#index?.update(this.#x, this.#y, writeStart, writeStart + firstLength);
      if (firstLength < x.length) {
        this.#x.set(x.subarray(firstLength), 0);
        this.#y.set(y.subarray(firstLength), 0);
        this.#index?.update(this.#x, this.#y, 0, x.length - firstLength);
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
    // Columns need a width: a span too wide for a double has none.
    if (columns < 1 || !Number.isFinite(xMax - xMin)) return null;

    const result = {
      ...metadata,
      requestedBackend,
      backend: "js" as const,
      reason: "index" as const,
    };
    const before = selectedStart < visibleStart ? 1 : 0;
    const after = selectedEnd > visibleEnd ? 1 : 0;
    let outX: Float64Array;
    let outY: Float64Array;
    let count: number;
    if (visiblePoints <= columns * index.blockSize) {
      // Columns shorter than an index block on average: the index has nothing
      // to skip, so read the points through.
      const scannedX = new Float64Array(edgeNeighborPoints + columns * 4);
      const scannedY = new Float64Array(scannedX.length);
      count =
        writeColumnsByScan(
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
          scannedX,
          scannedY,
          before,
        ) + after;
      outX = count === scannedX.length ? scannedX : scannedX.slice(0, count);
      outY = count === scannedY.length ? scannedY : scannedY.slice(0, count);
    } else {
      // Note where each column starts and what its extremes are, then count
      // the points and write them from the notes alone.
      const work = new Float64Array(workLength(columns));
      work[EDGE_POSITION] = visibleStart;
      work[columns * EDGE_FIELDS + EDGE_POSITION] = visibleEnd;
      findColumns(
        index,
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
        work,
      );
      count = writeColumnPoints(columns, work, null, null, before) + after;
      outX = new Float64Array(count);
      outY = new Float64Array(count);
      writeColumnPoints(columns, work, outX, outY, before);
    }
    if (before === 1) {
      const slot = selectedStart < headLength ? start + selectedStart : selectedStart - headLength;
      outX[0] = x[slot];
      outY[0] = y[slot];
    }
    if (after === 1) {
      const slot = visibleEnd < headLength ? start + visibleEnd : visibleEnd - headLength;
      outX[count - 1] = x[slot];
      outY[count - 1] = y[slot];
    }
    return {
      x: outX,
      y: outY,
      ...result,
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
