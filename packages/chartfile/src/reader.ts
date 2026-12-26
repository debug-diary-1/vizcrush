import { BlockCache, type Cost } from "./cache.js";
import {
  DTYPES,
  MAGIC,
  MAX_HEADER_BYTES,
  PREFIX_BYTES,
  parseHeader,
  typedView,
  type ChartFileHeader,
  type ChartFileLevel,
  type Dtype,
  type ExplicitHeader,
  type UniformHeader,
  type YArrayConstructor,
} from "./header.js";
import type { ByteSource } from "./source.js";

/**
 * `width` pixel columns over the `x` interval `[xMin, xMax)`. With `aligned`
 * the columns are whole buckets of one level and `xMin`/`xMax` are ignored.
 */
export interface Viewport {
  xMin: number;
  xMax: number;
  width: number;
  aligned?: { level: number; firstBucket: number; bucketsPerColumn: number };
}

/** The answer to one viewport. */
export interface ChartView {
  /** Polyline to draw: one point for a column with one point, four otherwise. */
  x: Float64Array;
  y: Float64Array;
  /** Per-column reduction, each of length `width`. `count` 0 marks an empty column, whose other fields are NaN. */
  columns: {
    first: Float64Array;
    last: Float64Array;
    min: Float64Array;
    max: Float64Array;
    xFirst: Float64Array;
    xLast: Float64Array;
    count: Float64Array;
  };
  mode: "aligned" | "raw" | "approximate";
  /** True when the columns are the exact M4 reduction of the raw points. */
  exact: boolean;
  /** Index into `header.levels`, or null when the raw columns were read. */
  level: number | null;
  /** Points represented by the columns (the sum of `columns.count`). */
  visiblePoints: number;
  /** Range requests this call started (cache misses only). */
  requests: number;
  /** Bytes those requests returned. */
  bytesFetched: number;
}

export interface ChartFileOptions {
  /** Size of the cache blocks and so of the smallest range request. Default 16 KiB. */
  blockBytes?: number;
  /** Bytes of blocks kept, least recently used evicted first. Default 64 MiB. */
  cacheBytes?: number;
}

export interface ViewOptions {
  signal?: AbortSignal;
  /**
   * The threshold for reading raw: a viewport that holds at most this many
   * points is read from the raw columns and reduced exactly. Default
   * `64 * width`. It is not a cap: a viewport with more points is normally
   * answered from a level, but when a bucket of that level would reach more
   * than one column past the one it starts in, the viewport is read raw all
   * the same (spec 3.3). Such a read is fetched and reduced in chunks, so
   * memory stays bounded; the bytes fetched are whatever the points take.
   */
  rawLimit?: number;
}

type Columns = ChartView["columns"];

interface Io {
  cost: Cost;
  signal: AbortSignal | undefined;
}

/** Explicit-mode records `[from, …)` in `data`; `[r0, r1)` are the ones wanted. */
interface Run {
  data: DataView;
  from: number;
  r0: number;
  r1: number;
}

const READ: Record<Dtype, (data: DataView, offset: number) => number> = {
  i16: (d, o) => d.getInt16(o, true),
  i32: (d, o) => d.getInt32(o, true),
  f32: (d, o) => d.getFloat32(o, true),
  f64: (d, o) => d.getFloat64(o, true),
};

/** Raw `x` values fetched in one piece at the end of a binary search. */
const SEARCH_CHUNK = 4096;
/** Raw points fetched and reduced at a time, unless `rawLimit` allows more in one read. */
const RAW_CHUNK_POINTS = 65536;
/** Bytes `open` asks for: the header and the coarse levels, in one request. */
const OPEN_BYTES = 65536;
/** Explicit mode: every level's directory is fetched together when they all fit in this. */
const DIR_BATCH_BYTES = 65536;

const clamp = (value: number, max: number): number => Math.min(Math.max(value, 0), max);

/** Number of leading indices in `[0, n)` for which `before` holds (it must be monotone). */
function partition(n: number, before: (index: number) => boolean): number {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (before(mid)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function checkWidth(width: number): void {
  if (!Number.isSafeInteger(width) || width < 1) {
    throw new RangeError(`vzc: width must be a positive integer, got ${width}`);
  }
}

function checkInterval(xMin: number, xMax: number): void {
  if (!Number.isFinite(xMin) || !Number.isFinite(xMax) || !(xMax > xMin)) {
    throw new RangeError(`vzc: need finite xMin < xMax, got [${xMin}, ${xMax})`);
  }
}

function emptyColumns(width: number): Columns {
  const nan = (): Float64Array => new Float64Array(width).fill(NaN);
  return {
    first: nan(),
    last: nan(),
    min: nan(),
    max: nan(),
    xFirst: nan(),
    xLast: nan(),
    count: new Float64Array(width),
  };
}

/** Build the canonical polyline (spec 3.4) and the result object. */
function finish(
  columns: Columns,
  mode: ChartView["mode"],
  level: number | null,
  cost: Cost,
): ChartView {
  const { count, first, last, min, max, xFirst, xLast } = columns;
  let points = 0;
  let visiblePoints = 0;
  for (const c of count) {
    visiblePoints += c;
    points += c > 1 ? 4 : c;
  }
  const x = new Float64Array(points);
  const y = new Float64Array(points);
  let at = 0;
  for (let j = 0; j < count.length; j++) {
    const c = count[j];
    if (c === 0) continue;
    x[at] = xFirst[j];
    y[at++] = first[j];
    if (c === 1) continue;
    const mid = xFirst[j] + (xLast[j] - xFirst[j]) / 2;
    x[at] = mid;
    y[at++] = min[j];
    x[at] = mid;
    y[at++] = max[j];
    x[at] = xLast[j];
    y[at++] = last[j];
  }
  return {
    x,
    y,
    columns,
    mode,
    exact: mode !== "approximate",
    level,
    visiblePoints,
    requests: cost.requests,
    bytesFetched: cost.bytesFetched,
  };
}

/** A `.vzc` chart file opened for reading. */
export class ChartFile {
  /** The parsed JSON header. */
  readonly header: ChartFileHeader;
  /** Number of points in the series. */
  readonly count: number;
  /** `x` of the first and last point; NaN for an empty series. */
  readonly xMin: number;
  readonly xMax: number;
  /** Global extremes of `y`; NaN for an empty series. */
  readonly yMin: number;
  readonly yMax: number;
  /**
   * Since `open`, across all calls: the reader's `requests` to the source
   * and the `bytesFetched` they returned; `bytesDownloaded`, the bytes that
   * really came over the network (the same, unless the source says
   * otherwise); and `wholeFile`, true once an `httpSource` host has answered
   * a range request with 200 and the whole file, which is then in memory.
   */
  readonly stats: {
    requests: number;
    bytesFetched: number;
    wholeFile: boolean;
    bytesDownloaded: number;
  };

  private readonly cache: BlockCache;
  private readonly ctor: YArrayConstructor;
  /** `start` and `step` in uniform mode; `origin` and 1 in explicit mode. */
  private readonly x0: number;
  private readonly unit: number;
  /** Explicit mode: the directory of each level, once fetched. */
  private readonly dirs: Float64Array[] = [];

  private constructor(header: ChartFileHeader, cache: BlockCache) {
    this.header = header;
    this.cache = cache;
    this.stats = cache.stats;
    this.ctor = DTYPES[header.y.dtype];
    const n = (this.count = header.count);
    if (header.mode === "uniform") {
      this.x0 = header.x.start;
      this.unit = header.x.step;
      this.xMin = n ? this.x0 : NaN;
      this.xMax = n ? this.x0 + (n - 1) * this.unit : NaN;
    } else {
      this.x0 = header.origin;
      this.unit = 1;
      this.xMin = n ? header.x.min : NaN;
      this.xMax = n ? header.x.max : NaN;
    }
    this.yMin = n ? header.y.min : NaN;
    this.yMax = n ? header.y.max : NaN;
  }

  /**
   * Open a file. Normally one request, for the first 64 KiB: the header and
   * the coarse levels.
   */
  static async open(source: ByteSource, options: ChartFileOptions = {}): Promise<ChartFile> {
    const blockBytes = options.blockBytes ?? 16384;
    const cacheBytes = options.cacheBytes ?? 64 * 1024 * 1024;
    if (!Number.isSafeInteger(blockBytes) || blockBytes < 1) {
      throw new RangeError(`vzc: blockBytes must be a positive integer, got ${blockBytes}`);
    }
    const size = await source.size();
    if (size < PREFIX_BYTES) {
      throw new Error(`vzc: file is ${size} bytes, too short to be a chart file (truncated?)`);
    }
    const cache = new BlockCache(source, size, blockBytes, cacheBytes);
    const cost: Cost = { requests: 0, bytesFetched: 0 };
    let head = await cache.read(0, Math.min(size, OPEN_BYTES), cost);
    if (MAGIC.some((byte, i) => head[i] !== byte)) {
      throw new Error("vzc: not a chart file (bad magic bytes)");
    }
    const prefix = new DataView(head.buffer, head.byteOffset, PREFIX_BYTES);
    const version = prefix.getUint32(8, true);
    if (version !== 1) throw new Error(`vzc: unsupported format version ${version}`);
    const headerBytes = prefix.getUint32(12, true);
    if (headerBytes > MAX_HEADER_BYTES) {
      throw new Error(`vzc: header of ${headerBytes} bytes is over the 64 MiB limit`);
    }
    const end = PREFIX_BYTES + headerBytes;
    if (end > size) {
      throw new Error(`vzc: header ends at byte ${end} but the file has ${size} (truncated?)`);
    }
    if (end > head.length) head = await cache.read(0, end, cost);
    let json: string;
    try {
      json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        head.subarray(PREFIX_BYTES, end),
      );
    } catch {
      throw new Error("vzc: header is not valid UTF-8");
    }
    return new ChartFile(parseHeader(json, end, size), cache);
  }

  /**
   * The aligned viewport closest to an arbitrary one (spec 3.1): one bucket
   * per column on the level whose bucket is nearest the requested column
   * width, starting at the bucket nearest the requested left edge.
   */
  snap(viewport: { xMin: number; xMax: number; width: number }): Required<Viewport> {
    const { xMin, xMax, width } = viewport;
    checkWidth(width);
    checkInterval(xMin, xMax);
    const { levels } = this.header;
    const columnWidth = (xMax - xMin) / this.unit / width;
    let level = -1;
    let best = Infinity;
    levels.forEach(({ bucket }, i) => {
      const distance = bucket >= columnWidth ? bucket / columnWidth : columnWidth / bucket;
      if (level < 0 || distance < best) {
        best = distance;
        level = i;
      }
    });
    if (level < 0) {
      throw new Error("vzc: this file has no levels, so it has no aligned viewport");
    }
    // `+ 0` turns the -0 that Math.round gives for (-0.5, -0] into 0.
    const firstBucket = Math.round((xMin - this.x0) / this.unit / levels[level].bucket) + 0;
    const aligned = { level, firstBucket, bucketsPerColumn: 1 };
    return { ...this.alignedInterval(aligned, width), width, aligned };
  }

  /**
   * Answer a viewport. With `aligned` the answer is exact and read from one
   * level. Otherwise it is read from the raw columns when the viewport holds
   * at most `rawLimit` points, or a bucket of the level would reach more than
   * one column past the one it starts in (exact), and from whole buckets of
   * one level otherwise (`approximate`).
   */
  async view(viewport: Viewport, options: ViewOptions = {}): Promise<ChartView> {
    const { width, aligned } = viewport;
    checkWidth(width);
    options.signal?.throwIfAborted();
    const io: Io = { cost: { requests: 0, bytesFetched: 0 }, signal: options.signal };
    const columns = emptyColumns(width);
    const h = this.header;
    const n = this.count;

    if (aligned) {
      this.alignedInterval(aligned, width);
      const { level, firstBucket: k0, bucketsPerColumn: m } = aligned;
      if (h.mode === "uniform") {
        const { records } = h.levels[level];
        const edges = new Float64Array(width + 1);
        for (let j = 0; j <= width; j++) edges[j] = clamp(k0 + j * m, records);
        await this.uniformLevel(columns, h, level, edges, io);
      } else {
        const { bucket } = h.levels[level];
        const index = (x: number): number => Math.floor((x - h.origin) / bucket);
        const run = await this.records(
          level,
          k0,
          k0 + width * m - 1,
          (x) => index(x) < k0,
          (x) => index(x) < k0 + width * m,
          io,
        );
        this.explicitLevel(columns, level, run, (x) => Math.floor((index(x) - k0) / m));
      }
      return finish(columns, "aligned", level, io.cost);
    }

    const { xMin, xMax } = viewport;
    checkInterval(xMin, xMax);
    const rawLimit = options.rawLimit ?? 64 * width;
    if (typeof rawLimit !== "number" || Number.isNaN(rawLimit)) {
      throw new RangeError(`vzc: rawLimit must be a number, got ${String(rawLimit)}`);
    }
    // A viewport within rawLimit is one read; one forced raw beyond it (spec
    // 3.3) is read in pieces of this many points.
    const chunk = Math.max(Math.floor(rawLimit), RAW_CHUNK_POINTS);
    const columnWidth = (xMax - xMin) / this.unit / width;
    const left = (xMin - this.x0) / this.unit;
    if (!Number.isFinite(columnWidth) || !Number.isFinite(left)) {
      throw new RangeError(`vzc: viewport [${xMin}, ${xMax}) is too large to compute`);
    }
    // Spec 3.3: the coarsest level with at least four buckets per column,
    // else the finest. -1 when the file has no levels.
    let level = h.levels.findIndex(({ bucket }) => bucket <= columnWidth / 4);
    if (level < 0) level = h.levels.length - 1;
    const edges = new Float64Array(width + 1);

    if (h.mode === "uniform") {
      // edges: first sample index of each column, spec 3.2.
      for (let j = 0; j <= width; j++) edges[j] = Math.ceil(left + j * columnWidth);
      // A bucket goes to the column where it starts; the one that straddles
      // the left edge of the viewport goes to column 0.
      let buckets = edges;
      let raw = level < 0 || clamp(edges[width], n) - clamp(edges[0], n) <= rawLimit;
      if (!raw) {
        const { bucket, records } = h.levels[level];
        buckets = edges.map((b, j) =>
          clamp(j ? Math.ceil(b / bucket) : Math.floor(b / bucket), records),
        );
        // No drawn bucket may reach past the column after the one it starts in.
        let first = 0;
        let last = 0;
        for (let k = buckets[0]; k < buckets[width] && !raw; k++) {
          const end = Math.min((k + 1) * bucket, n) - 1;
          while (first + 1 < width && edges[first + 1] <= k * bucket) first++;
          while (last + 1 < width && edges[last + 1] <= end) last++;
          raw = last - first > 1;
        }
      }
      if (raw) {
        await this.uniformRaw(
          columns,
          h,
          edges.map((b) => clamp(b, n)),
          chunk,
          io,
        );
        return finish(columns, "raw", null, io.cost);
      }
      await this.uniformLevel(columns, h, level, buckets, io);
      return finish(columns, "approximate", level, io.cost);
    }

    // edges: left x of each column, spec 3.2.
    for (let j = 0; j <= width; j++) edges[j] = xMin + j * columnWidth;
    const lo = edges[0];
    const hi = edges[width];
    // i0 and i1: the number of points with x < lo and with x < hi.
    let i0: number;
    let i1: number;
    let run: Run | undefined;
    if (level < 0) {
      i0 = await this.searchX(h, 0, n, lo, io);
      i1 = await this.searchX(h, i0, n, hi, io);
    } else {
      const { bucket, records } = h.levels[level];
      const index = (x: number): number => Math.floor((x - h.origin) / bucket);
      run = await this.records(
        level,
        index(lo),
        index(hi),
        (x) => x < lo,
        (x) => x < hi,
        io,
      );
      const { data, from, r0, r1 } = run;
      const start = (r: number): number =>
        r >= records ? n : r === 0 ? 0 : data.getFloat64((r - from) * h.recordBytes + 16, true);
      const xLast = (r: number): number => data.getFloat64((r - from) * h.recordBytes + 8, true);
      // The records bracket both counts: only the bucket that starts before
      // an edge and ends at or after it leaves its points undecided.
      const loMax = start(r0);
      const loMin = r0 > 0 && xLast(r0 - 1) >= lo ? start(r0 - 1) : loMax;
      const hiMax = start(r1);
      const hiMin = r1 > 0 && xLast(r1 - 1) >= hi ? start(r1 - 1) : hiMax;
      i0 = loMin;
      i1 = hiMax;
      let raw = hiMax - loMin <= rawLimit;
      if (!raw && hiMin - loMax <= rawLimit) {
        // Too close to call from the level: count exactly in the raw x column.
        i0 = await this.searchX(h, loMin, loMax, lo, io);
        i1 = await this.searchX(h, hiMin, hiMax, hi, io);
        raw = i1 - i0 <= rawLimit;
      }
      if (!raw) {
        // Approximate: the bucket that straddles the left edge is drawn too,
        // and no drawn bucket may reach past the column after the one it
        // starts in (the column of x is the last j with edges[j] <= x).
        if (loMin < loMax) run = { ...run, r0: r0 - 1 };
        let first = 0;
        let last = 0;
        for (let r = run.r0; r < r1 && !raw; r++) {
          const xFirst = data.getFloat64((r - from) * h.recordBytes, true);
          while (first + 1 < width && edges[first + 1] <= xFirst) first++;
          while (last + 1 < width && edges[last + 1] <= xLast(r)) last++;
          raw = last - first > 1;
        }
      }
      if (raw) {
        // Read from the start of the undecided buckets (points outside
        // [lo, hi) are skipped while reducing), unless one of them is large
        // enough to be worth searching.
        run = undefined;
        if (i0 === loMin && loMax - loMin > SEARCH_CHUNK) {
          i0 = await this.searchX(h, loMin, loMax, lo, io);
        }
        if (i1 === hiMax && hiMax - hiMin > SEARCH_CHUNK) {
          i1 = await this.searchX(h, hiMin, hiMax, hi, io);
        }
      }
    }
    if (!run) {
      await this.explicitRaw(columns, h, edges, i0, i1, chunk, io);
      return finish(columns, "raw", null, io.cost);
    }
    // A bucket goes to the column where it starts, or to column 0 when it
    // starts before the viewport.
    let j = 0;
    this.explicitLevel(columns, level, run, (x) => {
      while (x >= edges[j + 1]) j++;
      return j;
    });
    return finish(columns, "approximate", level, io.cost);
  }

  /** Fetch what `view` would fetch for this viewport, so a later `view` is served from the cache. */
  async prefetch(viewport: Viewport, options: { signal?: AbortSignal } = {}): Promise<void> {
    await this.view(viewport, options);
  }

  /** Validate an aligned viewport and return its `x` interval (spec 3.1). */
  private alignedInterval(
    aligned: NonNullable<Viewport["aligned"]>,
    width: number,
  ): { xMin: number; xMax: number } {
    const { level, firstBucket: k0, bucketsPerColumn: m } = aligned;
    const bucket = this.header.levels[level]?.bucket;
    if (!Number.isInteger(level) || bucket === undefined) {
      throw new RangeError(`vzc: no level ${level} (the file has ${this.header.levels.length})`);
    }
    const k1 = k0 + width * m;
    if (
      !Number.isSafeInteger(k0) ||
      !Number.isSafeInteger(m) ||
      m < 1 ||
      !Number.isSafeInteger(k1)
    ) {
      throw new RangeError(
        `vzc: aligned viewport needs integer firstBucket and bucketsPerColumn >= 1, got ${k0} and ${m}`,
      );
    }
    return {
      xMin: this.x0 + k0 * bucket * this.unit,
      xMax: this.x0 + k1 * bucket * this.unit,
    };
  }

  private bytes(offset: number, length: number, io: Io): Promise<Uint8Array> {
    return this.cache.read(offset, length, io.cost, io.signal);
  }

  /** Uniform mode: column `j` is the stored buckets `[edges[j], edges[j+1])` of one level. */
  private async uniformLevel(
    columns: Columns,
    h: UniformHeader,
    levelIndex: number,
    edges: Float64Array,
    io: Io,
  ): Promise<void> {
    const { bucket, offset } = h.levels[levelIndex];
    const { start, step } = h.x;
    const width = columns.count.length;
    const k0 = edges[0];
    const rec = typedView(
      await this.bytes(offset + k0 * h.recordBytes, (edges[width] - k0) * h.recordBytes, io),
      this.ctor,
    );
    // A writer takes finite samples only, so every record of a sound file has
    // y.min <= min <= first, last <= max <= y.max. NaN fails every comparison.
    const { min: yMin, max: yMax } = h.y;
    for (let r = 0; r < rec.length; r += 4) {
      const lo = rec[r + 2];
      const hi = rec[r + 3];
      if (
        !(yMin <= lo && lo <= rec[r] && rec[r] <= hi && lo <= rec[r + 1] && rec[r + 1] <= hi) ||
        !(hi <= yMax)
      ) {
        throw new Error(
          `vzc: corrupt file: levels[${levelIndex}] record ${k0 + r / 4} has first ${rec[r]}, last ${rec[r + 1]}, min ${lo}, max ${hi} (y is ${yMin} to ${yMax})`,
        );
      }
    }
    for (let j = 0; j < width; j++) {
      const a = edges[j];
      const b = edges[j + 1];
      if (b <= a) continue;
      let r = (a - k0) * 4;
      columns.first[j] = rec[r];
      let min = rec[r + 2];
      let max = rec[r + 3];
      for (let k = a + 1; k < b; k++) {
        r += 4;
        if (rec[r + 2] < min) min = rec[r + 2];
        if (rec[r + 3] > max) max = rec[r + 3];
      }
      const end = Math.min(this.count, b * bucket);
      columns.last[j] = rec[r + 1];
      columns.min[j] = min;
      columns.max[j] = max;
      columns.xFirst[j] = start + a * bucket * step;
      columns.xLast[j] = start + (end - 1) * step;
      columns.count[j] = end - a * bucket;
    }
  }

  /**
   * Uniform mode: column `j` is the raw samples `[edges[j], edges[j+1])`,
   * fetched and reduced `chunk` samples at a time.
   */
  private async uniformRaw(
    columns: Columns,
    h: UniformHeader,
    edges: Float64Array,
    chunk: number,
    io: Io,
  ): Promise<void> {
    const size = this.ctor.BYTES_PER_ELEMENT;
    const { start, step } = h.x;
    const width = columns.count.length;
    const { first, last, min, max, xFirst, xLast, count } = columns;
    let j = 0;
    for (let at = edges[0]; at < edges[width]; at += chunk) {
      const end = Math.min(at + chunk, edges[width]);
      const y = typedView(
        await this.bytes(h.y.offset + at * size, (end - at) * size, io),
        this.ctor,
      );
      while (edges[j + 1] <= at) j++;
      // Columns j, j+1, … that have samples in [at, end); the last of them
      // may continue in the next chunk.
      for (let c = j; c < width && edges[c] < end; c++) {
        const a = Math.max(edges[c], at);
        const b = Math.min(edges[c + 1], end);
        if (b <= a) continue;
        let lo = y[a - at];
        let hi = lo;
        if (count[c] === 0) {
          first[c] = lo;
          xFirst[c] = start + a * step;
        } else {
          lo = min[c];
          hi = max[c];
        }
        // A stored value that is not finite is damage (spec 2.3). NaN is
        // the one value that is neither below lo nor at least lo, so it is
        // caught on the branch a sample in range never takes; an infinity
        // ends up in lo or hi.
        let nan = false;
        for (let i = a - at; i < b - at; i++) {
          const v = y[i];
          if (!(v >= lo)) {
            if (v < lo) lo = v;
            else nan = true;
          } else if (v > hi) hi = v;
        }
        if (nan || lo === -Infinity || hi === Infinity) {
          let i = a - at;
          while (i < b - at - 1 && Number.isFinite(y[i])) i++;
          throw new Error(`vzc: corrupt file: y[${at + i}] is ${y[i]}`);
        }
        min[c] = lo;
        max[c] = hi;
        last[c] = y[b - 1 - at];
        xLast[c] = start + (b - 1) * step;
        count[c] += b - a;
      }
    }
  }

  /**
   * Explicit mode: the directory of a level, fetched once. The directories
   * sit next to each other and are small, so when all of them fit in
   * `DIR_BATCH_BYTES` the first request brings every level's.
   */
  private async dir(levelIndex: number, io: Io): Promise<Float64Array> {
    if (!this.dirs[levelIndex]) {
      const all = this.header.levels.map((level) => level.dir!);
      const begin = Math.min(...all.map((d) => d.offset));
      const end = Math.max(...all.map((d) => d.offset + d.byteLength));
      const together = end - begin <= DIR_BATCH_BYTES;
      const { offset, byteLength } = together
        ? { offset: begin, byteLength: end - begin }
        : all[levelIndex];
      const bytes = await this.bytes(offset, byteLength, io);
      all.forEach((d, i) => {
        if (together || i === levelIndex) {
          const at = d.offset - offset;
          const dir = typedView(bytes.subarray(at, at + d.byteLength), Float64Array);
          // xFirst of every 512th record: finite and increasing, or the
          // binary search over it means nothing. Record 0 starts at the
          // first point, so entry 0 is known without reading a record.
          let before = this.xMin;
          for (let e = 0; e < dir.length; e++) {
            if (!Number.isFinite(dir[e]) || !(e > 0 ? dir[e] > before : dir[e] === before)) {
              throw new Error(
                `vzc: corrupt file: levels[${i}] directory entry ${e} is ${dir[e]}` +
                  (e > 0 ? ` after ${before}` : `, and the first x is ${before}`),
              );
            }
            before = dir[e];
          }
          this.dirs[i] = dir;
        }
      });
    }
    return this.dirs[levelIndex];
  }

  /**
   * Explicit mode: one contiguous run of a level's records. It holds every
   * record with a bucket index in `[kLo, kHi]`, plus the record before and
   * the record after when they exist. `r0` and `r1` count the records whose
   * `xFirst` is `beforeLo` and `beforeHi`; both predicates must be monotone,
   * true for every bucket index below `kLo` and false for every one above
   * `kHi`.
   *
   * A directory entry pins the bucket index of one record in 512. Bucket
   * indices grow by at least one per record, so the distance in bucket
   * indices bounds the distance in records, and where every bucket is
   * occupied the run is exact.
   */
  private async records(
    levelIndex: number,
    kLo: number,
    kHi: number,
    beforeLo: (xFirst: number) => boolean,
    beforeHi: (xFirst: number) => boolean,
    io: Io,
  ): Promise<Run> {
    const level = this.header.levels[levelIndex];
    const { stride } = level.dir!;
    const size = this.header.recordBytes;
    const origin = this.x0;
    const index = (x: number): number => Math.floor((x - origin) / level.bucket);
    const dir = await this.dir(levelIndex, io);
    // Directory entries below the range, and entries not past it.
    const below = partition(dir.length, (i) => index(dir[i]) < kLo);
    const upTo = partition(dir.length, (i) => index(dir[i]) <= kHi);
    // Record 0 is already past the range: so is every record.
    if (upTo === 0) return { data: new DataView(new ArrayBuffer(0)), from: 0, r0: 0, r1: 0 };
    let from = below > 0 ? (below - 1) * stride : 0;
    if (below < dir.length) {
      from = Math.max(from, below * stride - (index(dir[below]) - kLo) - 1);
    }
    const to = Math.max(
      from,
      Math.min(
        (upTo - 1) * stride + (kHi - index(dir[upTo - 1])) + 2,
        upTo * stride + 1,
        level.records,
      ),
    );
    const bytes = await this.bytes(level.offset + from * size, (to - from) * size, io);
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const xFirst = (i: number): number => data.getFloat64(i * size, true);
    // The directory chose this run; the records must agree that it holds the
    // range: it starts before bucket kLo or at record 0, and ends past bucket
    // kHi or at the last record.
    if (
      to > from &&
      ((from > 0 && !(index(xFirst(0)) < kLo)) ||
        (to < level.records && !(index(xFirst(to - from - 1)) > kHi)))
    ) {
      throw new Error(
        `vzc: corrupt file: levels[${levelIndex}] directory does not match records ${from} to ${to - 1}`,
      );
    }
    // Every answer rests on these fields: x in order, a start index that is
    // an integer inside the series and grows from record to record, the
    // directory entry that led here naming the record it stands for, and
    // y.min <= min <= first, last <= max <= y.max (NaN fails every comparison).
    const read = READ[this.header.y.dtype];
    const width = this.ctor.BYTES_PER_ELEMENT;
    const { min: yMin, max: yMax } = this.header.y;
    let endX = -Infinity;
    let startBefore = -1;
    for (let i = 0; i < to - from; i++) {
      const x0 = xFirst(i);
      const x1 = data.getFloat64(i * size + 8, true);
      const start = data.getFloat64(i * size + 16, true);
      const bad =
        !Number.isFinite(x0) || !Number.isFinite(x1) || !(x0 <= x1) || !(x0 > endX)
          ? `xFirst ${x0}, xLast ${x1} after ${endX}`
          : !Number.isInteger(start) ||
              !(start > startBefore) ||
              !(start < this.count) ||
              (from + i === 0 && start !== 0)
            ? `start index ${start} after ${startBefore} (the series has ${this.count} points)`
            : (from + i) % stride === 0 && x0 !== dir[(from + i) / stride]
              ? `xFirst ${x0} where the directory says ${dir[(from + i) / stride]}`
              : "";
      const at = i * size + 24;
      const first = read(data, at);
      const last = read(data, at + width);
      const lo = read(data, at + 2 * width);
      const hi = read(data, at + 3 * width);
      if (
        !bad &&
        (!(yMin <= lo && lo <= first && first <= hi) || !(lo <= last && last <= hi && hi <= yMax))
      ) {
        throw new Error(
          `vzc: corrupt file: levels[${levelIndex}] record ${from + i} has first ${first}, last ${last}, min ${lo}, max ${hi} (y is ${yMin} to ${yMax})`,
        );
      }
      if (bad) {
        throw new Error(`vzc: corrupt file: levels[${levelIndex}] record ${from + i} has ${bad}`);
      }
      endX = x1;
      startBefore = start;
    }
    return {
      data,
      from,
      r0: from + partition(to - from, (i) => beforeLo(xFirst(i))),
      r1: from + partition(to - from, (i) => beforeHi(xFirst(i))),
    };
  }

  /** Explicit mode: add the records `[r0, r1)` of a run to the columns `column(xFirst)` names. */
  private explicitLevel(
    columns: Columns,
    levelIndex: number,
    run: Run,
    column: (xFirst: number) => number,
  ): void {
    const { records } = this.header.levels[levelIndex];
    const size = this.header.recordBytes;
    const width = this.ctor.BYTES_PER_ELEMENT;
    const read = READ[this.header.y.dtype];
    const { data, from, r0, r1 } = run;
    for (let r = r0; r < r1; r++) {
      const at = (r - from) * size;
      const xFirst = data.getFloat64(at, true);
      const next = r + 1 < records ? data.getFloat64(at + size + 16, true) : this.count;
      const j = column(xFirst);
      const min = read(data, at + 24 + 2 * width);
      const max = read(data, at + 24 + 3 * width);
      if (columns.count[j] === 0) {
        columns.xFirst[j] = xFirst;
        columns.first[j] = read(data, at + 24);
        columns.min[j] = min;
        columns.max[j] = max;
      } else {
        if (min < columns.min[j]) columns.min[j] = min;
        if (max > columns.max[j]) columns.max[j] = max;
      }
      columns.xLast[j] = data.getFloat64(at + 8, true);
      columns.last[j] = read(data, at + 24 + width);
      columns.count[j] += next - data.getFloat64(at + 16, true);
    }
  }

  /**
   * Explicit mode: the number of points with `x < target`, known to lie in
   * `[lo, hi]`, by binary search in the raw `x` column.
   */
  private async searchX(
    h: ExplicitHeader,
    lo: number,
    hi: number,
    target: number,
    io: Io,
  ): Promise<number> {
    // A value that is not finite is damage (spec 2.3), and NaN is on neither
    // side of the target: every x the search looks at is checked, so that one
    // at the edge cannot be left out of an answer called exact.
    const sound = (value: number, index: number, before: number): void => {
      if (!Number.isFinite(value) || value < before) {
        throw new Error(
          `vzc: corrupt file: x[${index}] is ${value}` +
            (before > -Infinity ? ` after ${before}` : ""),
        );
      }
    };
    while (hi - lo > SEARCH_CHUNK) {
      const mid = Math.floor((lo + hi) / 2);
      const probe = await this.bytes(h.x.offset + mid * 8, 8, io);
      const value = new DataView(probe.buffer, probe.byteOffset, 8).getFloat64(0, true);
      sound(value, mid, -Infinity);
      if (value < target) lo = mid + 1;
      else hi = mid;
    }
    const x = typedView(await this.bytes(h.x.offset + lo * 8, (hi - lo) * 8, io), Float64Array);
    for (let i = 0, before = -Infinity; i < x.length; before = x[i++]) sound(x[i], lo + i, before);
    return lo + partition(x.length, (i) => x[i] < target);
  }

  /**
   * Explicit mode: column `j` is the raw points with `edges[j] <= x < edges[j+1]`.
   * `[i0, i1)` holds all of them and may hold a few more at either end.
   */
  private async explicitRaw(
    columns: Columns,
    h: ExplicitHeader,
    edges: Float64Array,
    i0: number,
    i1: number,
    chunk: number,
    io: Io,
  ): Promise<void> {
    const size = this.ctor.BYTES_PER_ELEMENT;
    const lo = edges[0];
    const hi = edges[edges.length - 1];
    let j = 0;
    let previous = -Infinity;
    for (let at = i0; at < i1; at += chunk) {
      const points = Math.min(chunk, i1 - at);
      const [xBytes, yBytes] = await Promise.all([
        this.bytes(h.x.offset + at * 8, points * 8, io),
        this.bytes(h.y.offset + at * size, points * size, io),
      ]);
      const x = typedView(xBytes, Float64Array);
      const y = typedView(yBytes, this.ctor);
      for (let i = 0; i < points; i++) {
        const xi = x[i];
        const yi = y[i];
        if (!(xi >= previous) || !Number.isFinite(xi)) {
          throw new Error(`vzc: corrupt file: x[${at + i}] is ${xi} after ${previous}`);
        }
        if (yi - yi !== 0) throw new Error(`vzc: corrupt file: y[${at + i}] is ${yi}`);
        previous = xi;
        // Points past the viewport (a few, at the end of the range) are
        // still checked for order: one x out of place must not pass for an edge.
        if (xi < lo || xi >= hi) continue;
        while (xi >= edges[j + 1]) j++;
        if (columns.count[j] === 0) {
          columns.xFirst[j] = xi;
          columns.first[j] = columns.min[j] = columns.max[j] = yi;
        } else if (yi < columns.min[j]) columns.min[j] = yi;
        else if (yi > columns.max[j]) columns.max[j] = yi;
        columns.xLast[j] = xi;
        columns.last[j] = yi;
        columns.count[j]++;
      }
    }
  }
}

export type { ChartFileLevel };
