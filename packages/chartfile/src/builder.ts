import {
  DTYPES,
  MAGIC,
  MAX_HEADER_BYTES,
  PREFIX_BYTES,
  recordBytesFor,
  toHostOrder,
  type ChartFileHeader,
  type ChartFileLevel,
  type Dtype,
  type YArray,
  type YArrayConstructor,
} from "./header.js";

/** Input of {@link buildChartFile}. */
export interface BuildInput {
  /** The series; its type is the type stored in the file. Every value must be finite. */
  y: YArray;
  /** Explicit `x`, finite and nondecreasing. When absent the file is uniform. */
  x?: Float64Array;
  /** Uniform mode: `x` of the first sample. Default 0. */
  xStart?: number;
  /** Uniform mode: distance between samples, positive. Default 1. */
  xStep?: number;
  /** Ladder base `B`, an even integer from 2 to 2^20. Default 64. */
  base?: number;
  /** Free-form string metadata, written in the order given. */
  meta?: Record<string, string>;
}

/** A level ready to be laid out: its records and directory as file bytes. */
interface BuiltLevel {
  bucket: number;
  records: number;
  data: Uint8Array;
  dir?: Uint8Array;
}

const DIR_STRIDE = 512;
/** Numbers per record while an explicit level is being built. */
const FIELDS = 7;

const align8 = (offset: number): number => Math.ceil(offset / 8) * 8;

/** The bytes of a typed array, little-endian. Swaps in place on a big-endian host. */
function fileBytes(values: YArray): Uint8Array {
  return toHostOrder(
    new Uint8Array(values.buffer, values.byteOffset, values.byteLength),
    values.BYTES_PER_ELEMENT,
  );
}

/**
 * Among equal values the earliest wins (`-0` and `+0` compare equal but have
 * different bytes), so a minimum is replaced only by a strictly smaller value.
 */
function uniformLevels(y: YArray, base: number): BuiltLevel[] {
  const n = y.length;
  const ctor = y.constructor as YArrayConstructor;
  const built: { bucket: number; rec: YArray }[] = [];
  for (const finest of [base, base * 1.5]) {
    let finer: YArray | undefined;
    for (let bucket = finest; Math.ceil(n / bucket) >= 2; bucket *= 2) {
      const records = Math.ceil(n / bucket);
      const rec = new ctor(records * 4);
      for (let k = 0, r = 0; k < records; k++, r += 4) {
        if (finer) {
          // Two buckets of the level below, or one at the end of the series.
          const a = 2 * r;
          const b = a + 4 < finer.length ? a + 4 : a;
          rec[r] = finer[a];
          rec[r + 1] = finer[b + 1];
          rec[r + 2] = finer[b + 2] < finer[a + 2] ? finer[b + 2] : finer[a + 2];
          rec[r + 3] = finer[b + 3] > finer[a + 3] ? finer[b + 3] : finer[a + 3];
        } else {
          const a = k * bucket;
          const b = Math.min(n, a + bucket);
          let min = y[a];
          let max = min;
          for (let i = a + 1; i < b; i++) {
            const v = y[i];
            if (v < min) min = v;
            else if (v > max) max = v;
          }
          rec[r] = y[a];
          rec[r + 1] = y[b - 1];
          rec[r + 2] = min;
          rec[r + 3] = max;
        }
      }
      built.push({ bucket, rec });
      finer = rec;
    }
  }
  return built
    .sort((a, b) => b.bucket - a.bucket)
    .map(({ bucket, rec }) => ({ bucket, records: rec.length / 4, data: fileBytes(rec) }));
}

/** Records `[xFirst, xLast, start, first, last, min, max]` of the buckets of width `d` over the raw points. */
function bucketize(x: Float64Array, y: YArray, origin: number, d: number): number[] {
  const rec: number[] = [];
  let current = NaN;
  for (let i = 0; i < x.length; i++) {
    const k = Math.floor((x[i] - origin) / d);
    const v = y[i];
    if (k !== current) {
      current = k;
      rec.push(x[i], x[i], i, v, v, v, v);
    } else {
      const r = rec.length - FIELDS;
      rec[r + 1] = x[i];
      rec[r + 4] = v;
      if (v < rec[r + 5]) rec[r + 5] = v;
      else if (v > rec[r + 6]) rec[r + 6] = v;
    }
  }
  return rec;
}

/**
 * The same for width `d`, from the records of a level whose buckets nest
 * inside these (width `d / 2`): every point of a bucket has the bucket index
 * of the bucket's first point.
 */
function coarsen(finer: number[], origin: number, d: number): number[] {
  const rec: number[] = [];
  let current = NaN;
  for (let f = 0; f < finer.length; f += FIELDS) {
    const k = Math.floor((finer[f] - origin) / d);
    if (k !== current) {
      current = k;
      for (let i = 0; i < FIELDS; i++) rec.push(finer[f + i]);
    } else {
      const r = rec.length - FIELDS;
      rec[r + 1] = finer[f + 1];
      rec[r + 4] = finer[f + 4];
      if (finer[f + 5] < rec[r + 5]) rec[r + 5] = finer[f + 5];
      if (finer[f + 6] > rec[r + 6]) rec[r + 6] = finer[f + 6];
    }
  }
  return rec;
}

function explicitLevels(x: Float64Array, y: YArray, base: number, dtype: Dtype): BuiltLevel[] {
  const n = x.length;
  const origin = x[0];
  const span = x[n - 1] - origin;
  const limit = Math.ceil(n / base);
  // Spec 2.3: c_p is the number of non-empty buckets of width span / 2^p. P
  // is the largest p in 1…52 such that every c_q, q <= p, fits the limit:
  // the first p that does not fit, or whose width rounds to zero, ends the
  // search. D0 is span / 2^p for the smallest p with c_p = c_P.
  //
  // While the widths are exact (always, unless they are subnormal) halving
  // one never merges buckets, so c_p only grows and cannot pass the number
  // of distinct x: once it gets there, the rest of the search is known. A
  // width that had to be rounded can merge buckets again, so then every p is
  // counted.
  let distinct = 1;
  for (let i = 1; i < n; i++) if (x[i] !== x[i - 1]) distinct++;
  const exact = (span / 2 ** 52) * 2 ** 52 === span;
  const counts: number[] = [];
  for (let p = 1; p <= 52 && span > 0; p++) {
    const d = span / 2 ** p;
    if (!(d > 0)) break;
    let buckets = 0;
    let current = NaN;
    for (let i = 0; i < n && buckets <= limit; i++) {
      const k = Math.floor((x[i] - origin) / d);
      if (k !== current) {
        current = k;
        buckets++;
      }
    }
    if (buckets > limit) break;
    counts.push(buckets);
    if (exact && buckets === distinct) break;
  }
  if (counts.length === 0) return [];
  const d0 = span / 2 ** (counts.indexOf(counts[counts.length - 1]) + 1);

  const size = DTYPES[dtype].BYTES_PER_ELEMENT;
  const recordBytes = recordBytesFor("explicit", size);
  const levels: BuiltLevel[] = [];
  for (const finest of [d0, 1.5 * d0]) {
    let rec = bucketize(x, y, origin, finest);
    // Keep every width with at least two non-empty buckets.
    for (let d = finest; rec.length >= 2 * FIELDS; d *= 2, rec = coarsen(rec, origin, d)) {
      const records = rec.length / FIELDS;
      const data = new Uint8Array(records * recordBytes);
      const view = new DataView(data.buffer);
      const dir = new Float64Array(Math.ceil(records / DIR_STRIDE));
      for (let r = 0; r < records; r++) {
        const at = r * recordBytes;
        if (r % DIR_STRIDE === 0) dir[r / DIR_STRIDE] = rec[r * FIELDS];
        for (let i = 0; i < FIELDS; i++) {
          const value = rec[r * FIELDS + i];
          if (i < 3) view.setFloat64(at + 8 * i, value, true);
          else if (dtype === "i16") view.setInt16(at + 24 + (i - 3) * size, value, true);
          else if (dtype === "i32") view.setInt32(at + 24 + (i - 3) * size, value, true);
          else if (dtype === "f32") view.setFloat32(at + 24 + (i - 3) * size, value, true);
          else view.setFloat64(at + 24 + (i - 3) * size, value, true);
        }
      }
      levels.push({ bucket: d, records, data, dir: fileBytes(dir) });
    }
  }
  // Coarsest first. 1.5 * D0 can round to a width the other chain has too
  // (subnormal widths only): two widths that are one double are one level.
  return levels
    .sort((a, b) => b.bucket - a.bucket)
    .filter((level, i, all) => i === 0 || level.bucket !== all[i - 1].bucket);
}

/** The header is at most 64 MiB (spec 2.3); only `meta` can make it longer. */
function headerTooLong(bytes: number): RangeError {
  return new RangeError(
    `vzc: the header would be ${bytes} bytes or more, over the 64 MiB limit of the format; shorten meta`,
  );
}

/** Largest ladder base `B` the format allows (spec 2.3). */
const MAX_BASE = 2 ** 20;

/** Whether a string is well-formed Unicode: every surrogate is half of a pair. */
function wellFormed(text: string): boolean {
  const native = (text as { isWellFormed?: () => boolean }).isWellFormed;
  if (native) return native.call(text);
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xdc00 && unit <= 0xdfff) return false;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    }
  }
  return true;
}

/**
 * Build a `.vzc` file in memory. The file is uniform (`x = xStart + i * xStep`)
 * unless `x` is given. The bytes are the same as the Rust builder's for the
 * same input.
 */
export function buildChartFile(input: BuildInput): Uint8Array {
  const { y, x, meta } = input;
  const base = input.base ?? 64;
  const start = input.xStart ?? 0;
  const step = input.xStep ?? 1;
  const dtype = (Object.keys(DTYPES) as Dtype[]).find((name) => y instanceof DTYPES[name]);
  if (!dtype)
    throw new TypeError("vzc: y must be an Int16Array, Int32Array, Float32Array or Float64Array");
  if (!Number.isInteger(base) || base < 2 || base > MAX_BASE || base % 2 !== 0) {
    throw new RangeError(`vzc: base must be an even integer from 2 to ${MAX_BASE}, got ${base}`);
  }
  // Characters are a lower bound on the header's bytes: refuse an oversized
  // meta before any level is built.
  let metaLength = 0;
  for (const [key, value] of Object.entries(meta ?? {})) {
    if (typeof value !== "string") throw new TypeError("vzc: meta values must be strings");
    metaLength += key.length + value.length;
    if (metaLength > MAX_HEADER_BYTES) throw headerTooLong(metaLength);
    // An unpaired surrogate has no UTF-8 form: the header could not say it.
    if (!wellFormed(key) || !wellFormed(value)) {
      throw new RangeError(
        `vzc: meta ${wellFormed(key) ? `value of "${key}"` : "key"} has an unpaired surrogate, which the format does not allow`,
      );
    }
    // A JavaScript object moves such keys to the front, so the order given
    // cannot be kept; the format rejects them in every writer.
    if (/^(0|[1-9]\d*)$/.test(key) && Number(key) <= 4294967294) {
      throw new RangeError(
        `vzc: meta key "${key}" is an array index, which the format does not allow`,
      );
    }
  }
  const n = y.length;
  const size = y.BYTES_PER_ELEMENT;

  let yMin = n ? y[0] : 0;
  let yMax = yMin;
  for (let i = 0; i < n; i++) {
    const v = y[i];
    if (!Number.isFinite(v)) throw new RangeError(`vzc: y[${i}] is not finite`);
    if (v < yMin) yMin = v;
    else if (v > yMax) yMax = v;
  }
  if (x) {
    if (!(x instanceof Float64Array) || x.length !== n) {
      throw new RangeError(`vzc: x must be a Float64Array of the length of y (${n})`);
    }
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(x[i])) throw new RangeError(`vzc: x[${i}] is not finite`);
      if (i > 0 && x[i] < x[i - 1]) throw new RangeError(`vzc: x decreases at index ${i}`);
    }
    if (n && !Number.isFinite(x[n - 1] - x[0])) {
      throw new RangeError("vzc: the x range is too large (x[n-1] - x[0] overflows)");
    }
  } else if (
    !Number.isFinite(start) ||
    !(step > 0) ||
    !Number.isFinite(start + Math.max(n - 1, 0) * step)
  ) {
    throw new RangeError(
      `vzc: need finite xStart, positive xStep and a finite last x, got ${start} and ${step}`,
    );
  }

  const levels = x ? (n ? explicitLevels(x, y, base, dtype) : []) : uniformLevels(y, base);
  const recordBytes = recordBytesFor(x ? "explicit" : "uniform", size);

  // The offsets depend on the header length and the header length on the
  // digits of the offsets. Start from an empty header and lay out again until
  // the length stops changing; it can only grow, so this is the shortest
  // header that is consistent with itself.
  let headerBytes = new Uint8Array(0);
  let header: ChartFileHeader;
  let total = 0;
  for (;;) {
    let at = PREFIX_BYTES + headerBytes.length;
    const place = (byteLength: number): { offset: number; byteLength: number } => {
      const offset = align8(at);
      at = offset + byteLength;
      return { offset, byteLength };
    };
    const levelHeaders: ChartFileLevel[] = levels.map(({ bucket, records, data }) => ({
      bucket,
      records,
      ...place(data.length),
    }));
    levels.forEach(({ dir }, i) => {
      if (dir) levelHeaders[i].dir = { ...place(dir.length), stride: DIR_STRIDE };
    });
    const xSection = x
      ? { dtype: "f64" as const, min: n ? x[0] : 0, max: n ? x[n - 1] : 0, ...place(8 * n) }
      : undefined;
    const ySection = { dtype, min: yMin, max: yMax, ...place(n * size) };
    total = at;
    // Key order is part of the format: JSON.stringify writes keys in insertion order.
    header = {
      format: "vzc",
      version: 1,
      ...(xSection
        ? { mode: "explicit", count: n, x: xSection, origin: xSection.min }
        : { mode: "uniform", count: n, x: { start, step } }),
      y: ySection,
      recordBytes,
      levels: levelHeaders,
      ...(meta ? { meta } : {}),
    };
    const encoded = new TextEncoder().encode(JSON.stringify(header));
    if (encoded.length > MAX_HEADER_BYTES) throw headerTooLong(encoded.length);
    const settled = encoded.length === headerBytes.length;
    headerBytes = encoded;
    if (settled) break;
  }

  const out = new Uint8Array(total);
  out.set(MAGIC);
  const prefix = new DataView(out.buffer);
  prefix.setUint32(8, 1, true);
  prefix.setUint32(12, headerBytes.length, true);
  out.set(headerBytes, PREFIX_BYTES);
  levels.forEach(({ data, dir }, i) => {
    out.set(data, header.levels[i].offset);
    if (dir) out.set(dir, header.levels[i].dir!.offset);
  });
  // The raw columns are copied first and swapped in the copy, so the caller's
  // arrays are never modified.
  const copy = (values: YArray, offset: number): void => {
    out.set(new Uint8Array(values.buffer, values.byteOffset, values.byteLength), offset);
    fileBytes(new (values.constructor as YArrayConstructor)(out.buffer, offset, values.length));
  };
  if (x && header.mode === "explicit") copy(x, header.x.offset);
  copy(y, header.y.offset);
  return out;
}
