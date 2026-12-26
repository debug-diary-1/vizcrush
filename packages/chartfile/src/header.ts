/** Storage type of the `y` column. */
export type Dtype = "i16" | "i32" | "f32" | "f64";

/** One level of the ladder, as described in the header. */
export interface ChartFileLevel {
  /** Bucket size: samples in uniform mode, `x` units in explicit mode. */
  bucket: number;
  records: number;
  offset: number;
  byteLength: number;
  /** Explicit mode only: `xFirst` of every `stride`-th record. */
  dir?: { offset: number; byteLength: number; stride: number };
}

interface HeaderCommon {
  format: "vzc";
  version: 1;
  count: number;
  y: { dtype: Dtype; min: number; max: number; offset: number; byteLength: number };
  recordBytes: number;
  /** Coarsest first. */
  levels: ChartFileLevel[];
  meta?: Record<string, string>;
}

export interface UniformHeader extends HeaderCommon {
  mode: "uniform";
  x: { start: number; step: number };
}

export interface ExplicitHeader extends HeaderCommon {
  mode: "explicit";
  x: { dtype: "f64"; min: number; max: number; offset: number; byteLength: number };
  origin: number;
}

/** The JSON header of a `.vzc` file. */
export type ChartFileHeader = UniformHeader | ExplicitHeader;

export const MAGIC = [0x89, 0x56, 0x5a, 0x43, 0x0d, 0x0a, 0x1a, 0x0a];
export const PREFIX_BYTES = 16;
/** Longest header a reader accepts. */
export const MAX_HEADER_BYTES = 64 * 1024 * 1024;

export type YArray = Int16Array | Int32Array | Float32Array | Float64Array;
export type YArrayConstructor =
  | Int16ArrayConstructor
  | Int32ArrayConstructor
  | Float32ArrayConstructor
  | Float64ArrayConstructor;

export const DTYPES: Record<Dtype, YArrayConstructor> = {
  i16: Int16Array,
  i32: Int32Array,
  f32: Float32Array,
  f64: Float64Array,
};

/** Bytes of one level record for a dtype of `size` bytes. */
export function recordBytesFor(mode: "uniform" | "explicit", size: number): number {
  return mode === "uniform" ? 4 * size : Math.ceil((24 + 4 * size) / 8) * 8;
}

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/**
 * Reverse every `size`-byte element in place on a big-endian host; the file is
 * little-endian and typed arrays use the host order.
 */
export function toHostOrder(bytes: Uint8Array, size: number): Uint8Array {
  if (!LITTLE_ENDIAN && size > 1) {
    for (let i = 0; i + size <= bytes.length; i += size) bytes.subarray(i, i + size).reverse();
  }
  return bytes;
}

function fail(message: string): never {
  throw new Error(`vzc: ${message}`);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** A section of the file as the header describes it. */
interface Section {
  name: string;
  offset: number;
  end: number;
}

/**
 * Check that a section is 8-aligned, has the length its contents need, and
 * lies between the end of the header and the end of the file.
 */
function section(
  name: string,
  s: unknown,
  expectedBytes: number,
  headerEnd: number,
  fileSize: number,
): Section {
  const { offset, byteLength } = (s ?? {}) as { offset?: unknown; byteLength?: unknown };
  if (!isCount(offset) || !isCount(byteLength))
    fail(`${name}: offset and byteLength must be integers`);
  if (offset % 8 !== 0) fail(`${name}: offset ${offset} is not a multiple of 8`);
  if (byteLength !== expectedBytes) {
    fail(`${name}: byteLength is ${byteLength}, expected ${expectedBytes}`);
  }
  if (offset < headerEnd) {
    fail(`${name}: starts at byte ${offset}, inside the header (which ends at ${headerEnd})`);
  }
  if (offset + byteLength > fileSize) {
    fail(
      `${name}: needs bytes up to ${offset + byteLength} but the file has ${fileSize} (truncated?)`,
    );
  }
  return { name, offset, end: offset + byteLength };
}

/**
 * Parse and validate the JSON header. Every offset is checked against
 * `fileSize`, so a truncated file is rejected here and not on a later read.
 */
export function parseHeader(json: string, headerEnd: number, fileSize: number): ChartFileHeader {
  const sections: Section[] = [];
  const add = (name: string, s: unknown, expectedBytes: number): void => {
    sections.push(section(name, s, expectedBytes, headerEnd, fileSize));
  };
  let h: ChartFileHeader;
  try {
    h = JSON.parse(json) as ChartFileHeader;
  } catch (error) {
    fail(`header is not valid JSON (${(error as Error).message})`);
  }
  if (h === null || typeof h !== "object" || h.format !== "vzc")
    fail('header "format" is not "vzc"');
  if (h.version !== 1) fail(`unsupported header version ${String(h.version)}`);
  const mode: unknown = h.mode;
  if (mode !== "uniform" && mode !== "explicit") fail(`unknown mode ${String(mode)}`);
  if (!isCount(h.count)) fail('"count" must be a non-negative integer below 2^53');
  const n = h.count;

  const dtype = h.y?.dtype;
  if (!Object.hasOwn(DTYPES, dtype)) fail(`unknown y dtype ${String(dtype)}`);
  const size = DTYPES[dtype].BYTES_PER_ELEMENT;
  add("y", h.y, n * size);
  if (!isFiniteNumber(h.y.min) || !isFiniteNumber(h.y.max)) fail("y.min and y.max must be finite");
  if (n > 0 && h.y.min > h.y.max) fail(`y.min ${h.y.min} is above y.max ${h.y.max}`);
  if (h.recordBytes !== recordBytesFor(h.mode, size)) {
    fail(`recordBytes is ${String(h.recordBytes)}, expected ${recordBytesFor(h.mode, size)}`);
  }

  if (h.mode === "uniform") {
    if (!isFiniteNumber(h.x?.start) || !isFiniteNumber(h.x.step) || !(h.x.step > 0)) {
      fail("x.start must be finite and x.step finite and positive");
    }
    // The last x, as every reader computes it: one multiplication, one addition.
    if (n > 0 && !Number.isFinite(h.x.start + (n - 1) * h.x.step)) {
      fail(`the last x, x.start + ${n - 1} * x.step, is not finite`);
    }
  } else {
    if (h.x?.dtype !== "f64") fail('explicit x dtype must be "f64"');
    add("x", h.x, n * 8);
    if (!isFiniteNumber(h.x.min) || !isFiniteNumber(h.x.max) || !isFiniteNumber(h.origin)) {
      fail("x.min, x.max and origin must be finite");
    }
    if (n > 0 && h.x.min > h.x.max) fail(`x.min ${h.x.min} is above x.max ${h.x.max}`);
  }

  if (!Array.isArray(h.levels)) fail('"levels" must be an array');
  let previous = Infinity;
  h.levels.forEach((level, i) => {
    const name = `levels[${i}]`;
    if (!isFiniteNumber(level?.bucket) || !(level.bucket > 0))
      fail(`${name}: bucket must be positive`);
    if (!(level.bucket < previous)) fail(`${name}: buckets must strictly decrease`);
    previous = level.bucket;
    if (!isCount(level.records)) fail(`${name}: records must be a non-negative integer`);
    add(name, level, level.records * h.recordBytes);
    if (h.mode === "uniform") {
      if (!Number.isInteger(level.bucket)) fail(`${name}: bucket must be an integer`);
      if (level.records !== Math.ceil(n / level.bucket)) {
        fail(`${name}: ${level.records} records, expected ${Math.ceil(n / level.bucket)}`);
      }
    } else {
      const stride = level.dir?.stride;
      if (!isCount(stride) || stride < 1) fail(`${name}: dir.stride must be a positive integer`);
      if (level.records < 1) fail(`${name}: an explicit level needs at least one record`);
      add(`${name}.dir`, level.dir, Math.ceil(level.records / stride) * 8);
    }
  });

  // No two sections may share a byte. Empty ones hold nothing to share.
  const filled = sections.filter((s) => s.end > s.offset).sort((a, b) => a.offset - b.offset);
  for (let i = 1; i < filled.length; i++) {
    if (filled[i].offset < filled[i - 1].end) {
      fail(`${filled[i].name} overlaps ${filled[i - 1].name} at byte ${filled[i].offset}`);
    }
  }
  return h;
}

/**
 * View little-endian file bytes as a typed array. Copies only when the bytes
 * are misaligned for the element size or the host is big-endian.
 */
export function typedView<C extends YArrayConstructor>(
  bytes: Uint8Array,
  ctor: C,
): InstanceType<C> {
  const size = ctor.BYTES_PER_ELEMENT;
  let aligned = bytes;
  if (!LITTLE_ENDIAN || bytes.byteOffset % size !== 0) aligned = toHostOrder(bytes.slice(), size);
  return new ctor(
    aligned.buffer as ArrayBuffer,
    aligned.byteOffset,
    aligned.length / size,
  ) as InstanceType<C>;
}
