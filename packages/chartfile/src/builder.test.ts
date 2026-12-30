import { createHash } from "node:crypto";
import { describe, expect, test } from "vite-plus/test";
import { bufferSource, buildChartFile, ChartFile, type ChartFileHeader } from "./index.js";
import { fixture, mulberry32 } from "./fixture.js";

const LADDER_EDGES = [0, 1, 2, 63, 64, 65, 95, 96, 97, 127, 128, 129, 192, 193, 1000, 100003];

type YArray = Int16Array | Int32Array | Float32Array | Float64Array;

const DTYPES = {
  i16: { ctor: Int16Array, size: 2, get: (d: DataView, o: number) => d.getInt16(o, true) },
  i32: { ctor: Int32Array, size: 4, get: (d: DataView, o: number) => d.getInt32(o, true) },
  f32: { ctor: Float32Array, size: 4, get: (d: DataView, o: number) => d.getFloat32(o, true) },
  f64: { ctor: Float64Array, size: 8, get: (d: DataView, o: number) => d.getFloat64(o, true) },
} as const;
type DtypeName = keyof typeof DTYPES;

const align8 = (v: number): number => Math.ceil(v / 8) * 8;

/** Parse a file by hand, sharing nothing with the reader. */
function parse(bytes: Uint8Array): { header: ChartFileHeader; text: string; view: DataView } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(Array.from(bytes.subarray(0, 8))).toEqual([
    0x89, 0x56, 0x5a, 0x43, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  expect(view.getUint32(8, true)).toBe(1);
  const length = view.getUint32(12, true);
  const text = new TextDecoder().decode(bytes.subarray(16, 16 + length));
  return { header: JSON.parse(text) as ChartFileHeader, text, view };
}

function makeY(dtype: DtypeName, count: number, seed: number): YArray {
  const next = mulberry32(seed);
  const y = new DTYPES[dtype].ctor(count);
  for (let i = 0; i < count; i++) {
    const r = next();
    y[i] = r % 53 === 0 ? 30000 : ((r % 20001) - 10000) / (dtype.startsWith("f") ? 7 : 1);
  }
  return y;
}

/** [first, last, min, max] of y[a, b). */
function m4(y: ArrayLike<number>, a: number, b: number): number[] {
  let min = Infinity;
  let max = -Infinity;
  for (let i = a; i < b; i++) {
    min = Math.min(min, y[i]);
    max = Math.max(max, y[i]);
  }
  return [y[a], y[b - 1], min, max];
}

/**
 * Check the layout rules: sections in file order, each at the next multiple
 * of 8 after the one before, zero-filled gaps, nothing after raw y.
 */
function expectLayout(bytes: Uint8Array, header: ChartFileHeader, headerLength: number): void {
  const sections: { offset: number; byteLength: number }[] = [...header.levels];
  for (const level of header.levels) if (level.dir) sections.push(level.dir);
  if (header.mode === "explicit") sections.push(header.x);
  sections.push(header.y);
  let end = 16 + headerLength;
  for (const { offset, byteLength } of sections) {
    expect(offset).toBe(align8(end));
    for (let i = end; i < offset; i++) expect(bytes[i]).toBe(0);
    end = offset + byteLength;
  }
  expect(bytes.length).toBe(end);
}

describe("buildChartFile, uniform", () => {
  test("the header is JSON.stringify of the documented object", () => {
    const y = Int32Array.from({ length: 200 }, (_, i) => (i * 37) % 101);
    const meta = {
      name: 'a "quoted" name',
      yUnit: "µV",
      xUnit: "s",
      source: "test\n",
      license: "CC0",
    };
    const bytes = buildChartFile({ y, xStart: 0, xStep: 0.01, meta });
    const { header, text, view } = parse(bytes);
    const headerLength = view.getUint32(12, true);
    const l0 = align8(16 + headerLength);
    const expected = {
      format: "vzc",
      version: 1,
      mode: "uniform",
      count: 200,
      x: { start: 0, step: 0.01 },
      y: { dtype: "i32", min: 0, max: 100, offset: l0 + 32 + 32 + 48 + 64, byteLength: 800 },
      recordBytes: 16,
      levels: [
        { bucket: 192, records: 2, offset: l0, byteLength: 32 },
        { bucket: 128, records: 2, offset: l0 + 32, byteLength: 32 },
        { bucket: 96, records: 3, offset: l0 + 64, byteLength: 48 },
        { bucket: 64, records: 4, offset: l0 + 112, byteLength: 64 },
      ],
      meta,
    };
    expect(text).toBe(JSON.stringify(expected));
    expect(new TextEncoder().encode(text).length).toBe(headerLength);
    expectLayout(bytes, header, headerLength);
  });

  test("header text, literally", () => {
    const bytes = buildChartFile({
      y: Int16Array.of(3, -5, 7),
      xStart: -0,
      xStep: 1e-7,
      meta: { name: 'a"b', yUnit: "µV" },
    });
    const { text } = parse(bytes);
    expect(text).toBe(
      '{"format":"vzc","version":1,"mode":"uniform","count":3,"x":{"start":0,"step":1e-7},' +
        '"y":{"dtype":"i16","min":-5,"max":7,"offset":232,"byteLength":6},"recordBytes":8,' +
        '"levels":[],"meta":{"name":"a\\"b","yUnit":"µV"}}',
    );
    expect(align8(16 + new TextEncoder().encode(text).length)).toBe(232);
    expect(bytes.length).toBe(238);
    expect(Array.from(new Int16Array(bytes.slice(232).buffer))).toEqual([3, -5, 7]);
  });

  test("meta is omitted when absent and kept when empty; numbers print as JavaScript prints them", () => {
    expect(parse(buildChartFile({ y: Float64Array.of(1) })).text).not.toContain("meta");
    expect(parse(buildChartFile({ y: Float64Array.of(1), meta: {} })).text).toContain('"meta":{}');
    const { text } = parse(
      buildChartFile({
        y: Float32Array.of(0.1, -1e30),
        xStart: 1e21,
        xStep: 123456789012345680000,
      }),
    );
    expect(text).toContain('"x":{"start":1e+21,"step":123456789012345680000}');
    expect(text).toContain('"min":-1.0000000150474662e+30,"max":0.10000000149011612');
  });

  for (const dtype of Object.keys(DTYPES) as DtypeName[]) {
    test(`${dtype}: ladder and records at every ladder edge`, () => {
      const { size, get } = DTYPES[dtype];
      for (const n of LADDER_EDGES) {
        const y = makeY(dtype, n, n + 1);
        const bytes = buildChartFile({ y, xStart: 5, xStep: 2 });
        const { header, view } = parse(bytes);
        expect(header.count).toBe(n);
        expect(header.recordBytes).toBe(4 * size);
        expect(header.y.dtype).toBe(dtype);
        expect(header.y.byteLength).toBe(n * size);
        expect(header.y.min).toBe(n ? Math.min(...y) : 0);
        expect(header.y.max).toBe(n ? Math.max(...y) : 0);

        // Sizes 64 * 2^j and 96 * 2^j with at least two buckets, coarsest first.
        const sizes: number[] = [];
        for (let j = 0; j < 40; j++) {
          for (const s of [64 * 2 ** j, 96 * 2 ** j]) if (Math.ceil(n / s) >= 2) sizes.push(s);
        }
        sizes.sort((a, b) => b - a);
        expect(header.levels.map((l) => l.bucket)).toEqual(sizes);
        expectLayout(bytes, header, view.getUint32(12, true));

        for (const level of header.levels) {
          expect(level.records).toBe(Math.ceil(n / level.bucket));
          expect(level.byteLength).toBe(level.records * 4 * size);
          for (let k = 0; k < level.records; k++) {
            const at = level.offset + k * 4 * size;
            const stored = [0, 1, 2, 3].map((f) => get(view, at + f * size));
            expect(stored).toEqual(m4(y, k * level.bucket, Math.min(n, (k + 1) * level.bucket)));
          }
        }
        for (let i = 0; i < n; i += Math.max(1, Math.floor(n / 500))) {
          expect(get(view, header.y.offset + i * size)).toBe(y[i]);
        }
      }
    });
  }

  test("level cost is about 21% of the raw column", () => {
    const bytes = buildChartFile({ y: makeY("i32", 100003, 1) });
    const { header } = parse(bytes);
    const levelBytes = header.levels.reduce((sum, l) => sum + l.byteLength, 0);
    expect(levelBytes / header.y.byteLength).toBeLessThan(0.25);
    expect(levelBytes / header.y.byteLength).toBeGreaterThan(0.19);
  });

  test("among equal values the earliest is stored: -0 and +0 keep their bytes", () => {
    const y = new Float64Array(130);
    y[0] = 0;
    y[1] = -0;
    y[64] = -0;
    y[65] = 0;
    const { header, view } = parse(buildChartFile({ y }));
    const finest = header.levels[header.levels.length - 1];
    expect(finest.bucket).toBe(64);
    const field = (k: number, f: number): number =>
      view.getFloat64(finest.offset + (k * 4 + f) * 8, true);
    expect(Object.is(field(0, 2), 0)).toBe(true);
    expect(Object.is(field(0, 3), 0)).toBe(true);
    expect(Object.is(field(1, 2), -0)).toBe(true);
    expect(Object.is(field(1, 3), -0)).toBe(true);
    // The 128 level is combined from the 64 level and must agree with a scan.
    const coarse = header.levels.find((l) => l.bucket === 128)!;
    expect(Object.is(view.getFloat64(coarse.offset + 2 * 8, true), 0)).toBe(true);
  });

  test("the header length is consistent with the offsets for every padding", () => {
    const y = makeY("i16", 300, 4);
    for (let pad = 0; pad < 120; pad++) {
      const bytes = buildChartFile({ y, meta: { pad: "x".repeat(pad * 9) } });
      const { header, view } = parse(bytes);
      expectLayout(bytes, header, view.getUint32(12, true));
    }
  });

  test("base changes the ladder", () => {
    const { header } = parse(buildChartFile({ y: makeY("i32", 100, 2), base: 8 }));
    expect(header.levels.map((l) => l.bucket)).toEqual([96, 64, 48, 32, 24, 16, 12, 8]);
  });

  test("rejects input the format cannot hold", () => {
    expect(() => buildChartFile({ y: Float64Array.of(1, NaN) })).toThrow(/y\[1\] is not finite/);
    expect(() => buildChartFile({ y: Float32Array.of(Infinity) })).toThrow(/not finite/);
    expect(() => buildChartFile({ y: Int32Array.of(1), xStep: 0 })).toThrow(RangeError);
    expect(() => buildChartFile({ y: Int32Array.of(1), xStep: -1 })).toThrow(RangeError);
    expect(() => buildChartFile({ y: Int32Array.of(1), xStart: NaN })).toThrow(RangeError);
    expect(() => buildChartFile({ y: Int32Array.of(1, 2), xStart: 1e308, xStep: 1e308 })).toThrow(
      RangeError,
    );
    expect(() => buildChartFile({ y: Int32Array.of(1), base: 3 })).toThrow(/even integer/);
    expect(() => buildChartFile({ y: Int32Array.of(1), base: 0 })).toThrow(/even integer/);
    expect(() => buildChartFile({ y: new Uint8Array(4) as unknown as Int16Array })).toThrow(
      TypeError,
    );
    expect(() =>
      buildChartFile({ y: Int32Array.of(1), meta: { a: 1 as unknown as string } }),
    ).toThrow(TypeError);
    expect(() => buildChartFile({ y: Int32Array.of(1, 2), x: Float64Array.of(1) })).toThrow(
      RangeError,
    );
    expect(() => buildChartFile({ y: Int32Array.of(1, 2), x: Float64Array.of(2, 1) })).toThrow(
      /x decreases at index 1/,
    );
    expect(() => buildChartFile({ y: Int32Array.of(1, 2), x: Float64Array.of(1, NaN) })).toThrow(
      /x\[1\] is not finite/,
    );
    expect(() =>
      buildChartFile({ y: Int32Array.of(1, 2), x: Float64Array.of(-1e308, 1e308) }),
    ).toThrow(RangeError);
  });

  test("meta keys that are array indices are rejected: JavaScript cannot keep their place", () => {
    for (const key of ["0", "12", "4294967294"]) {
      expect(() =>
        buildChartFile({ y: Int32Array.of(1), meta: { name: "a", [key]: "b" } }),
      ).toThrow(RangeError);
    }
    // Not canonical indices: these keep the order given.
    const meta = {
      z: "1",
      "01": "2",
      "4294967295": "3",
      "-1": "4",
      "1.5": "5",
      "1e3": "6",
      a: "7",
    };
    const { header, text } = parse(buildChartFile({ y: Int32Array.of(1), meta }));
    expect(Object.keys(header.meta!)).toEqual(Object.keys(meta));
    expect(text).toContain(
      '"meta":{"z":"1","01":"2","4294967295":"3","-1":"4","1.5":"5","1e3":"6","a":"7"}',
    );
  });

  test("a subarray input is read through its offset and left untouched", () => {
    const backing = Int32Array.from({ length: 300 }, (_, i) => i - 150);
    const y = backing.subarray(100, 250);
    const copy = y.slice();
    expect(buildChartFile({ y })).toEqual(buildChartFile({ y: copy }));
    expect(y).toEqual(copy);
  });
});

/** Irregular x with duplicates, gaps and bursts. */
function makeX(count: number, seed: number): Float64Array {
  const next = mulberry32(seed);
  const u = (): number => next() / 2 ** 32;
  const x = new Float64Array(count);
  let at = -250.5;
  for (let i = 0; i < count; i++) {
    const r = u();
    if (r < 0.1) at += 0;
    else if (r < 0.13) at += 400 * u();
    else if (r < 0.3) at += 1e-5 * u();
    else at += u();
    x[i] = at;
  }
  return x;
}

/** Non-empty buckets of width `d`, by the bucket formula. */
function buckets(
  x: Float64Array,
  origin: number,
  d: number,
): { k: number; a: number; b: number }[] {
  const out: { k: number; a: number; b: number }[] = [];
  for (let i = 0; i < x.length; i++) {
    const k = Math.floor((x[i] - origin) / d);
    const last = out[out.length - 1];
    if (last && last.k === k) last.b = i + 1;
    else out.push({ k, a: i, b: i + 1 });
  }
  return out;
}

/**
 * Spec 2.3, literally: `P` is the largest `p` in 1…52 such that every `c_q`,
 * `q <= p`, fits (the first `p` that does not fit, or whose width rounds to
 * zero, ends the search); `D0 = span / 2^p` for the smallest `p` with
 * `c_p = c_P`. No shortcut: every `p` is counted.
 */
function expectedD0(
  x: Float64Array,
  origin: number,
  span: number,
  limit: number,
): number | undefined {
  const counts: number[] = [];
  for (let p = 1; p <= 52 && span > 0; p++) {
    const d = span / 2 ** p;
    if (!(d > 0)) break;
    const c = buckets(x, origin, d).length;
    if (c > limit) break;
    counts.push(c);
  }
  if (counts.length === 0) return undefined;
  return span / 2 ** (counts.indexOf(counts[counts.length - 1]) + 1);
}

/** The default ladder for `D0`: every width with two non-empty buckets, each once, coarsest first. */
function expectedWidths(x: Float64Array, d0: number | undefined): number[] {
  const widths = new Set<number>();
  if (d0 !== undefined) {
    for (const finest of [d0, 1.5 * d0]) {
      for (let d = finest; buckets(x, x[0], d).length >= 2; d *= 2) widths.add(d);
    }
  }
  return [...widths].sort((a, b) => b - a);
}

describe("buildChartFile, explicit", () => {
  for (const dtype of Object.keys(DTYPES) as DtypeName[]) {
    test(`${dtype}: D0 rule, ladder, records and directories`, () => {
      const { size, get } = DTYPES[dtype];
      for (const n of [0, 1, 2, 64, 65, 129, 130, 700, 5000, 40000]) {
        const x = makeX(n, n + 17);
        const y = makeY(dtype, n, n + 2);
        const bytes = buildChartFile({ x, y });
        const { header, view, text } = parse(bytes);
        if (header.mode !== "explicit") throw new Error("expected explicit");
        const recordBytes = align8(24 + 4 * size);
        expect(header.recordBytes).toBe(recordBytes);
        expect(header.x).toEqual({
          dtype: "f64",
          min: n ? x[0] : 0,
          max: n ? x[n - 1] : 0,
          offset: header.x.offset,
          byteLength: 8 * n,
        });
        expect(header.origin).toBe(n ? x[0] : 0);
        expect(Object.keys(header)).toEqual([
          "format",
          "version",
          "mode",
          "count",
          "x",
          "origin",
          "y",
          "recordBytes",
          "levels",
        ]);
        expect(text.startsWith('{"format":"vzc","version":1,"mode":"explicit","count":')).toBe(
          true,
        );
        expectLayout(bytes, header, view.getUint32(12, true));

        // P is the largest p in 1…52 with c_p <= ceil(n / 64); D0 = span / 2^p
        // for the smallest p with c_p = c_P.
        const origin = n ? x[0] : 0;
        const span = n ? x[n - 1] - x[0] : 0;
        const d0 = expectedD0(x, origin, span, Math.ceil(n / 64));
        const widths = expectedWidths(x, d0);
        expect(header.levels.map((l) => l.bucket)).toEqual(widths);
        if (n >= 129) expect(widths.length).toBeGreaterThan(2);

        for (const level of header.levels) {
          const expected = buckets(x, origin, level.bucket);
          expect(level.records).toBe(expected.length);
          expect(level.byteLength).toBe(expected.length * recordBytes);
          expect(Object.keys(level)).toEqual(["bucket", "records", "offset", "byteLength", "dir"]);
          expect(level.dir).toEqual({
            offset: level.dir!.offset,
            byteLength: 8 * Math.ceil(expected.length / 512),
            stride: 512,
          });
          expected.forEach(({ a, b }, r) => {
            const at = level.offset + r * recordBytes;
            const stored = [
              view.getFloat64(at, true),
              view.getFloat64(at + 8, true),
              view.getFloat64(at + 16, true),
              ...[0, 1, 2, 3].map((f) => get(view, at + 24 + f * size)),
            ];
            expect(stored).toEqual([x[a], x[b - 1], a, ...m4(y, a, b)]);
            for (let i = at + 24 + 4 * size; i < at + recordBytes; i++) expect(bytes[i]).toBe(0);
            if (r % 512 === 0) {
              expect(view.getFloat64(level.dir!.offset + (r / 512) * 8, true)).toBe(x[a]);
            }
          });
        }
        for (let i = 0; i < n; i += Math.max(1, Math.floor(n / 300))) {
          expect(view.getFloat64(header.x.offset + i * 8, true)).toBe(x[i]);
          expect(get(view, header.y.offset + i * size)).toBe(y[i]);
        }
      }
    });
  }

  test("many points per x: the ladder stops where every x has its own bucket", () => {
    // 200 timestamps, 1,000 points each. Every p from 8 up gives 200 buckets,
    // far below ceil(n / 64); D0 is the first width that separates them.
    const n = 200_000;
    const x = Float64Array.from({ length: n }, (_, i) => 1.7e12 + Math.floor(i / 1000));
    const y = Int16Array.from({ length: n }, (_, i) => (i * 37) % 1000);
    const { header } = parse(buildChartFile({ x, y }));
    const finest = header.levels[header.levels.length - 1];
    expect(finest.bucket).toBe(199 / 256);
    expect(finest.records).toBe(200);
    expect(finest.bucket).toBe(expectedD0(x, x[0], 199, Math.ceil(n / 64)));
    // 199/256 * 2^j up to 199, and 1.5 times that up to 149.25: 9 + 8 widths.
    expect(header.levels.length).toBe(17);
    expect(header.levels[0].bucket).toBe(199);

    // Uneven spacing: the gaps between timestamps shrink towards the start.
    const uneven = Float64Array.from(
      { length: n },
      (_, i) => 1.7e12 + Math.floor(i / 100) ** 2 / 1024,
    );
    const second = parse(buildChartFile({ x: uneven, y })).header;
    const span = uneven[n - 1] - uneven[0];
    const d0 = second.levels[second.levels.length - 1].bucket;
    expect(d0).toBe(expectedD0(uneven, uneven[0], span, Math.ceil(n / 64)));
    expect(second.levels[second.levels.length - 1].records).toBe(2000);
    expect(buckets(uneven, uneven[0], d0 * 2).length).toBeLessThan(2000);
    expect(second.levels.length).toBeLessThan(60);
  });

  test("zero span: no levels", () => {
    const { header } = parse(
      buildChartFile({ x: new Float64Array(500).fill(3), y: new Int32Array(500) }),
    );
    expect(header.levels).toEqual([]);
    expect(header.count).toBe(500);
  });

  test("uniformly spaced explicit x gets about n / 64 finest buckets", () => {
    const n = 64 * 1024;
    const x = Float64Array.from({ length: n }, (_, i) => i);
    const { header } = parse(buildChartFile({ x, y: new Int16Array(n) }));
    const finest = header.levels[header.levels.length - 1];
    expect(finest.records).toBeLessThanOrEqual(1024);
    expect(finest.records).toBeGreaterThan(512);
  });
});

describe("explicit ladder where the doubles run out", () => {
  const M = Number.MIN_VALUE;
  const levelsOf = (x: Float64Array, base?: number): number[] => {
    const bytes = buildChartFile({ x, y: Float64Array.from(x, (_, i) => i % 7), base });
    const { header } = parse(bytes);
    for (let i = 1; i < header.levels.length; i++) {
      expect(header.levels[i].bucket).toBeLessThan(header.levels[i - 1].bucket);
    }
    return header.levels.map((l) => l.bucket / M);
  };

  test("two widths that round to the same double are one level", () => {
    // D0 = MIN_VALUE: 1.5 * D0 and 2 * D0 are both 2 * MIN_VALUE.
    const x = new Float64Array(128);
    x[127] = 2 * M;
    expect(1.5 * M).toBe(2 * M);
    expect(levelsOf(x)).toEqual([2, 1]);
    const { header } = parse(buildChartFile({ x, y: new Float64Array(128) }));
    expect(header.levels.map((l) => l.records)).toEqual([2, 2]);
  });

  test("the search ends at the first p that does not fit, even if a later one would", () => {
    // Widths 6, 3, 2 (1.5 rounded to even), 1 times MIN_VALUE hold 3, 5, 4, 6
    // buckets; the limit is 4. p = 2 fails, so P = 1 and D0 = 6 * MIN_VALUE,
    // not the 2 * MIN_VALUE of p = 3.
    const values = [0, 2, 3, 8, 9, 12];
    const x = Float64Array.from(
      { length: 256 },
      (_, i) => values[Math.min(5, Math.floor(i / 43))] * M,
    );
    const counts = [1, 2, 3, 4].map((p) => buckets(x, 0, (12 * M) / 2 ** p).length);
    expect(counts).toEqual([3, 5, 4, 6]);
    expect(expectedD0(x, 0, 12 * M, 4)).toBe(6 * M);
    expect(levelsOf(x)).toEqual([12, 9, 6]);
    // With room for five buckets p = 1, 2, 3 fit (3, 5, 4). c_P is 4, and the
    // smallest p that has it is 3 itself: D0 is 2 * MIN_VALUE, not the width
    // where the count was largest.
    expect(expectedD0(x, 0, 12 * M, 5)).toBe(2 * M);
    expect(levelsOf(x, 60)).toEqual(expectedWidths(x, 2 * M).map((d) => d / M));
    expect(levelsOf(x, 60).at(-1)).toBe(2);
  });

  test("a width that rounds to zero ends the search", () => {
    // span = MIN_VALUE: span / 2 is zero, so no p exists and there are no levels.
    const x = new Float64Array(200);
    x.fill(M, 100);
    expect(levelsOf(x)).toEqual([]);
  });

  test("random subnormal series: the ladder is the literal rule's, every p counted", () => {
    const next = mulberry32(77);
    let unusual = 0;
    for (let round = 0; round < 1500; round++) {
      const n = 2 + (next() % 300);
      const top = 1 + (next() % 40);
      const base = [2, 4, 16, 64][next() % 4];
      // A few distinct x, or many: sparse sets are where a rounded width
      // merges buckets that a wider one kept apart.
      const pool = Array.from(
        { length: 2 + (next() % (round % 2 ? 7 : 40)) },
        () => next() % (top + 1),
      );
      const raw = Array.from({ length: n }, () => pool[next() % pool.length]).sort((a, b) => a - b);
      const x = Float64Array.from(raw, (v) => v * M);
      const span = x[n - 1] - x[0];
      const d0 = expectedD0(x, x[0], span, Math.ceil(n / base));
      expect(levelsOf(x, base), `round ${round}`).toEqual(expectedWidths(x, d0).map((d) => d / M));
      // How often rounding makes c_p fall: the cases a shortcut would get wrong.
      const counts: number[] = [];
      for (let p = 1; span / 2 ** p > 0; p++) counts.push(buckets(x, x[0], span / 2 ** p).length);
      if (counts.some((c, i) => i > 0 && c < counts[i - 1])) unusual++;
    }
    expect(unusual).toBeGreaterThan(10);
  });

  test("a header over 64 MiB is refused; one of exactly 64 MiB is written and opens", async () => {
    const y = Int16Array.of(1, 2, 3);
    const limit = 64 * 1024 * 1024;
    // Refused from the lengths alone, before anything is built.
    expect(() => buildChartFile({ y, meta: { pad: "x".repeat(limit + 1) } })).toThrow(
      /header would be \d+ bytes or more, over the 64 MiB limit/,
    );
    expect(() =>
      buildChartFile({ y, meta: { a: "x".repeat(limit / 2), b: "y".repeat(limit / 2 + 1) } }),
    ).toThrow(RangeError);
    // The header is the small one plus the padding, and its one offset grows
    // from 3 digits to 8.
    const small = parse(buildChartFile({ y, meta: { pad: "" } }));
    expect(String(small.header.y.offset).length).toBe(3);
    const fit = limit - small.text.length - 5;
    const bytes = buildChartFile({ y, meta: { pad: "x".repeat(fit) } });
    expect(new DataView(bytes.buffer).getUint32(12, true)).toBe(limit);
    expect(bytes.length).toBe(16 + limit + 6);
    const file = await ChartFile.open(bufferSource(bytes));
    expect(file.header.meta?.pad.length).toBe(fit);
    expect((await file.view({ xMin: 0, xMax: 3, width: 3 })).columns.first).toEqual(
      Float64Array.of(1, 2, 3),
    );
    // One more character, with every part of meta under the limit by itself.
    expect(() => buildChartFile({ y, meta: { pad: "x".repeat(fit + 1) } })).toThrow(
      /header would be 67108865 bytes or more, over the 64 MiB limit/,
    );
  });
});

describe("bytes shared with the Rust builder", () => {
  // SHA-256 of files that `vzc build` reproduced byte for byte from the same
  // input when scripts/conformance.mjs was last run against it. A change here
  // is a change of the file format: rerun the conformance script.
  const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
  const quoted = { xUnit: "ms", source: 'a "quoted" µ' };
  const i16 = Int16Array.from(fixture("uniform-i32", 50000, 12).y, (v) =>
    Math.max(-32768, Math.min(32767, v * 3)),
  );
  const cases: [string, () => Uint8Array, number, string][] = [
    [
      "uniform i32, 100003 samples, fractional start and step",
      () => buildChartFile({ y: fixture("uniform-i32", 100003, 4).y, xStart: -12.5, xStep: 0.004 }),
      485084,
      "7cc5d7e00e85e0e69a49a16b69d0fd37a06b96bcf827fba2b1abdc69de452829",
    ],
    [
      "uniform f64, 97 samples",
      () => buildChartFile({ y: fixture("uniform-f64", 97, 6).y }),
      1240,
      "13dba90878da67dab9d376a5961fdc1202b08d6318f910b08278ebea6424ae0f",
    ],
    [
      "explicit f64, 300000 points, meta",
      () => buildChartFile({ ...fixture("explicit-f64", 300000, 11), meta: quoted }),
      5557008,
      "9c610c889adc3cbd5d969e1edf9109db2f9bad206105216592a0c8e6a7c32661",
    ],
    [
      "explicit f64, 65 points, no levels",
      () => buildChartFile(fixture("explicit-f64", 65, 8)),
      1376,
      "d00b82c48b7d4298c1f8d7debd6f6fcba64bc9ec03d82ba22a16ed0320597f5d",
    ],
    [
      "uniform i16, base 16",
      () => buildChartFile({ y: i16, base: 16 }),
      185088,
      "5010c9d5a87e3689ef40d8277a6a21390c306cc0604dbd26a5cb500a4a83707b",
    ],
  ];
  for (const [name, build, length, hash] of cases) {
    test(name, () => {
      const bytes = build();
      expect(bytes.length).toBe(length);
      expect(sha256(bytes)).toBe(hash);
    });
  }
});
