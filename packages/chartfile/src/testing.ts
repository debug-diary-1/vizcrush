/**
 * Test support only: a brute-force reference written from the format
 * specification without sharing code with the reader, and a `ByteSource` that
 * counts. Not exported from the package.
 */
import type { ChartView } from "./reader.js";
import type { ByteSource } from "./source.js";

/** A series as plain doubles, whatever the file stores. */
export interface Series {
  x: Float64Array;
  y: Float64Array;
}

export type Columns = ChartView["columns"];

/** A level as the specification defines it: which bucket each point is in. */
export interface BruteLevel {
  /** Bucket index of point `i` (uniform: `floor(i / S)`; explicit: `floor((x - origin) / D)`). */
  bucketOf: (i: number) => number;
  /** The value a bucket is placed by in approximate mode (uniform: `k * S`; explicit: its `xFirst`). */
  anchorOf: (i: number) => number;
  /** Whether the bucket of point `i` reaches the left edge `lo` of a viewport (uniform: `(k+1) * S > lo`; explicit: `xLast >= lo`). */
  reaches: (i: number, lo: number) => boolean;
  /** Where the bucket of point `i` ends (uniform: its last sample index; explicit: its `xLast`). */
  lastOf: (i: number) => number;
}

export function uniformX(count: number, start: number, step: number): Float64Array {
  const x = new Float64Array(count);
  for (let i = 0; i < count; i++) x[i] = start + i * step;
  return x;
}

/** M4 of the points grouped by `columnOf` (-1: outside the viewport). */
export function reduce(series: Series, width: number, columnOf: (i: number) => number): Columns {
  const make = (): Float64Array => new Float64Array(width).fill(NaN);
  const c: Columns = {
    first: make(),
    last: make(),
    min: make(),
    max: make(),
    xFirst: make(),
    xLast: make(),
    count: new Float64Array(width),
  };
  for (let i = 0; i < series.y.length; i++) {
    const j = columnOf(i);
    if (j < 0 || j >= width) continue;
    const v = series.y[i];
    if (c.count[j] === 0) {
      c.first[j] = v;
      c.xFirst[j] = series.x[i];
      c.min[j] = v;
      c.max[j] = v;
    }
    c.min[j] = Math.min(c.min[j], v);
    c.max[j] = Math.max(c.max[j], v);
    c.last[j] = v;
    c.xLast[j] = series.x[i];
    c.count[j] += 1;
  }
  return c;
}

/** The column `j` with `edges[j] <= value < edges[j + 1]`, or -1. */
export function columnByEdges(edges: number[], value: number): number {
  for (let j = 0; j + 1 < edges.length; j++) {
    if (edges[j] <= value && value < edges[j + 1]) return j;
  }
  return -1;
}

/** Spec 3.1: column `j` is buckets `[k0 + j*m, k0 + (j+1)*m)`. */
export function bruteAligned(
  series: Series,
  level: BruteLevel,
  width: number,
  k0: number,
  m: number,
): Columns {
  return reduce(series, width, (i) => Math.floor((level.bucketOf(i) - k0) / m));
}

/** Spec 3.2 edges in uniform mode: first sample index of each column. */
export function uniformEdges(
  start: number,
  step: number,
  xMin: number,
  xMax: number,
  width: number,
): number[] {
  const s = (xMin - start) / step;
  const spc = (xMax - xMin) / step / width;
  return Array.from({ length: width + 1 }, (_, j) => Math.ceil(s + j * spc));
}

/** Spec 3.2 edges in explicit mode: left `x` of each column. */
export function explicitEdges(xMin: number, xMax: number, width: number): number[] {
  const w = (xMax - xMin) / width;
  return Array.from({ length: width + 1 }, (_, j) => xMin + j * w);
}

/** Spec 3.2: `key(i)` is the sample index (uniform) or `x` (explicit). */
export function bruteRaw(series: Series, edges: number[], key: (i: number) => number): Columns {
  return reduce(series, edges.length - 1, (i) => columnByEdges(edges, key(i)));
}

/**
 * Spec 3.3: the buckets that overlap the viewport are drawn whole. A point
 * goes to the column where its bucket starts, and to column 0 when the
 * bucket starts before the viewport.
 */
export function bruteApproximate(series: Series, level: BruteLevel, edges: number[]): Columns {
  const lo = edges[0];
  const hi = edges[edges.length - 1];
  return reduce(series, edges.length - 1, (i) => {
    const anchor = level.anchorOf(i);
    if (!(anchor < hi) || !level.reaches(i, lo)) return -1;
    return anchor < lo ? 0 : columnByEdges(edges, anchor);
  });
}

/** The column of a point by the edges of 3.2: the last `j` with `edges[j] <= value`, kept inside the viewport. */
export function columnClamped(edges: number[], value: number): number {
  let lo = 0;
  let hi = edges.length - 1;
  // Invariant: edges[j] <= value for j < lo, edges[j] > value for j >= hi.
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (edges[mid] <= value) lo = mid + 1;
    else hi = mid;
  }
  return Math.min(Math.max(lo - 1, 0), edges.length - 2);
}

/**
 * Spec 3.3: the level an approximate answer uses for column width `c` (the
 * coarsest with `bucket <= c / 4`, else the finest), or -1 when the viewport
 * must be answered raw: the file has no levels, or a drawn bucket of that
 * level reaches more than one column past the one it starts in.
 */
export function approximateLevel(
  levels: { bucket: number }[],
  c: number,
  count: number,
  edges: number[],
  levelOf: (bucket: number) => BruteLevel,
): number {
  let index = levels.findIndex((l) => l.bucket <= c / 4);
  if (index < 0) index = levels.length - 1;
  if (index < 0) return -1;
  const level = levelOf(levels[index].bucket);
  const lo = edges[0];
  const hi = edges[edges.length - 1];
  for (let i = 0; i < count; i++) {
    const anchor = level.anchorOf(i);
    if (!(anchor < hi) || !level.reaches(i, lo)) continue;
    if (columnClamped(edges, level.lastOf(i)) - columnClamped(edges, anchor) > 1) return -1;
  }
  return index;
}

/** Spec 3.4. */
export function polyline(c: Columns): { x: number[]; y: number[] } {
  const x: number[] = [];
  const y: number[] = [];
  for (let j = 0; j < c.count.length; j++) {
    if (c.count[j] === 0) continue;
    x.push(c.xFirst[j]);
    y.push(c.first[j]);
    if (c.count[j] === 1) continue;
    const mid = c.xFirst[j] + (c.xLast[j] - c.xFirst[j]) / 2;
    x.push(mid, mid, c.xLast[j]);
    y.push(c.min[j], c.max[j], c.last[j]);
  }
  return { x, y };
}

/** Bucket functions of a uniform level of size `S` over `count` samples. */
export function uniformLevel(size: number, count = Infinity): BruteLevel {
  return {
    bucketOf: (i) => Math.floor(i / size),
    anchorOf: (i) => Math.floor(i / size) * size,
    reaches: (i, lo) => (Math.floor(i / size) + 1) * size > lo,
    lastOf: (i) => Math.min((Math.floor(i / size) + 1) * size, count) - 1,
  };
}

/** Bucket functions of an explicit level of width `d`. */
export function explicitLevel(x: Float64Array, origin: number, d: number): BruteLevel {
  const bucketOf = (i: number): number => Math.floor((x[i] - origin) / d);
  // xFirst of a bucket: x of the first point with the same bucket index.
  const anchor = new Float64Array(x.length);
  for (let i = 0; i < x.length; i++) {
    anchor[i] = i > 0 && bucketOf(i) === bucketOf(i - 1) ? anchor[i - 1] : x[i];
  }
  // xLast of a bucket: x of the last point with the same bucket index.
  const last = new Float64Array(x.length);
  for (let i = x.length - 1; i >= 0; i--) {
    last[i] = i + 1 < x.length && bucketOf(i) === bucketOf(i + 1) ? last[i + 1] : x[i];
  }
  return {
    bucketOf,
    anchorOf: (i) => anchor[i],
    reaches: (i, lo) => last[i] >= lo,
    lastOf: (i) => last[i],
  };
}

/** A `ByteSource` over memory that records every read. */
export class CountingSource implements ByteSource {
  reads: { offset: number; length: number }[] = [];
  /** When set, every read waits for this promise (and honours its signal). */
  gate: Promise<void> | undefined;

  constructor(readonly bytes: Uint8Array) {}

  get requests(): number {
    return this.reads.length;
  }

  get bytesRead(): number {
    return this.reads.reduce((sum, r) => sum + r.length, 0);
  }

  size(): Promise<number> {
    return Promise.resolve(this.bytes.length);
  }

  async read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array> {
    this.reads.push({ offset, length });
    if (this.gate) {
      await new Promise<void>((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        void this.gate!.then(resolve);
      });
    }
    signal?.throwIfAborted();
    return this.bytes.subarray(offset, offset + length);
  }
}

/** Assert two column sets are identical, NaN included. */
export function sameColumns(actual: Columns, expected: Columns): string | null {
  for (const key of ["count", "first", "last", "min", "max", "xFirst", "xLast"] as const) {
    const a = actual[key];
    const e = expected[key];
    if (a.length !== e.length) return `${key}: length ${a.length} != ${e.length}`;
    for (let j = 0; j < a.length; j++) {
      if (!Object.is(a[j], e[j]) && !(a[j] === 0 && e[j] === 0)) {
        return `${key}[${j}]: ${a[j]} != ${e[j]}`;
      }
    }
  }
  return null;
}
