// Damaged files, lying servers and inputs outside the format: each is refused
// with a reason rather than answered.
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { fixture } from "./fixture.js";
import type { ExplicitHeader } from "./header.js";
import { bufferSource, buildChartFile, ChartFile, httpSource } from "./index.js";
import {
  bruteRaw,
  CountingSource,
  explicitEdges,
  sameColumns,
  uniformEdges,
  uniformX,
} from "./testing.js";

const open = (bytes: Uint8Array): Promise<ChartFile> => ChartFile.open(bufferSource(bytes));

/**
 * Rewrite the JSON header in place. A shorter text is padded with spaces; a
 * longer one takes the difference out of a `"pad"` meta value.
 */
function withHeader(bytes: Uint8Array, edit: (text: string) => string): Uint8Array {
  const out = bytes.slice();
  const length = new DataView(out.buffer).getUint32(12, true);
  let text = edit(new TextDecoder().decode(out.subarray(16, 16 + length)));
  const extra = new TextEncoder().encode(text).length - length;
  if (extra > 0) text = text.replace(`"pad":"${"x".repeat(extra)}`, '"pad":"');
  const encoded = new TextEncoder().encode(text);
  expect(encoded.length, "the edit must not lengthen the header").toBeLessThanOrEqual(length);
  out.fill(0x20, 16, 16 + length);
  out.set(encoded, 16);
  return out;
}

describe("corrupt explicit files", () => {
  const series = fixture("explicit-f64", 150_000, 21);
  const good = buildChartFile(series);
  const header = JSON.parse(
    new TextDecoder().decode(good.subarray(16, 16 + new DataView(good.buffer).getUint32(12, true))),
  ) as ExplicitHeader;
  const finest = header.levels.length - 1;
  const level = header.levels[finest];

  /** The file with one f64 of the finest level's record `r` replaced. */
  const withRecord = (r: number, field: 0 | 8 | 16, value: number): Uint8Array => {
    const out = good.slice();
    new DataView(out.buffer).setFloat64(level.offset + r * header.recordBytes + field, value, true);
    return out;
  };
  const start = (r: number): number =>
    new DataView(good.buffer).getFloat64(level.offset + r * header.recordBytes + 16, true);

  /** Every way of asking that reads the finest level around record 1000. */
  async function ask(bytes: Uint8Array): Promise<unknown[]> {
    const file = await open(bytes);
    const firstBucket = Math.floor((series.x![start(1000)] - header.origin) / level.bucket) - 200;
    const xMin = series.x![start(900)];
    const xMax = series.x![start(1100)];
    return Promise.allSettled([
      file.view({
        xMin: 0,
        xMax: 1,
        width: 100,
        aligned: { level: finest, firstBucket, bucketsPerColumn: 4 },
      }),
      file.view({ xMin, xMax, width: 100 }, { rawLimit: 0 }),
      file.view({ xMin, xMax, width: 50 }, { rawLimit: 1e9 }),
    ]).then((results) => results.map((r) => (r.status === "rejected" ? r.reason : r.value.mode)));
  }

  test("the undamaged file answers all three ways", async () => {
    expect(level.records).toBeGreaterThan(1200);
    expect(await ask(good)).toEqual(["aligned", "approximate", "raw"]);
  });

  const damage: [string, Uint8Array, RegExp][] = [
    ["a NaN start", withRecord(1000, 16, NaN), /record 1000 has start index NaN/],
    ["a fractional start", withRecord(1000, 16, start(1000) + 0.5), /record 1000 has start index/],
    ["a start that goes back", withRecord(1000, 16, start(999)), /record 1000 has start index/],
    [
      "a start past the series",
      withRecord(1000, 16, 150_000),
      /record 1000 has start index 150000/,
    ],
    ["a negative start", withRecord(1000, 16, -1), /record 1000 has start index -1/],
    ["a NaN xFirst", withRecord(1000, 0, NaN), /record 1000 has xFirst NaN/],
    ["a NaN xLast", withRecord(1000, 8, NaN), /record 1000 has xFirst .* xLast NaN/],
    ["an xFirst after its xLast", withRecord(1000, 0, 1e300), /record 1000 has xFirst 1e\+300/],
    ["an xFirst that goes back", withRecord(1000, 0, -1e300), /record 1000 has xFirst -1e\+300/],
  ];
  test.each(damage)("%s is an error in every mode, never an answer", async (_, bytes, reason) => {
    const answers = await ask(bytes);
    for (const answer of answers) {
      expect(answer).toBeInstanceOf(Error);
      expect((answer as Error).message).toMatch(/^vzc: corrupt file: levels\[\d+\]/);
      expect((answer as Error).message).toMatch(reason);
    }
  });

  test("a first record that does not start at point 0 is an error", async () => {
    const file = await open(withRecord(0, 16, 1));
    await expect(
      file.view({ xMin: series.x![0] - 1, xMax: series.x![50], width: 4 }, { rawLimit: 0 }),
    ).rejects.toThrow(/record 0 has start index 1/);
  });

  test("a NaN or unordered directory entry is an error", async () => {
    expect(level.dir!.byteLength).toBeGreaterThanOrEqual(24);
    for (const [value, reason] of [
      [NaN, /directory entry 1 is NaN/],
      [-1e300, /directory entry 1 is -1e\+300 after/],
      [Infinity, /directory entry 1 is Infinity/],
    ] as const) {
      const bytes = good.slice();
      new DataView(bytes.buffer).setFloat64(level.dir!.offset + 8, value, true);
      const answers = await ask(bytes);
      for (const answer of answers) {
        expect(answer).toBeInstanceOf(Error);
        expect((answer as Error).message).toMatch(reason);
      }
    }
  });

  test("a directory entry that is in order but names no record is an error", async () => {
    const view = new DataView(good.buffer);
    const entry = view.getFloat64(level.dir!.offset + 8, true);
    expect(entry).toBe(view.getFloat64(level.offset + 512 * header.recordBytes, true));
    const bytes = good.slice();
    new DataView(bytes.buffer).setFloat64(level.dir!.offset + 8, entry + 1e-3, true);
    const file = await open(bytes);
    const viewport = { xMin: series.x![start(450)], xMax: series.x![start(600)], width: 75 };
    for (const rawLimit of [0, 1e9]) {
      await expect(file.view(viewport, { rawLimit })).rejects.toThrow(
        /record 512 has xFirst .* where the directory says/,
      );
    }
    // Where that record is not read, the answer is the undamaged file's.
    expect(await ask(bytes)).toEqual(["aligned", "approximate", "raw"]);
  });

  test("a directory that sends the reader to the wrong records is an error", async () => {
    const view = new DataView(good.buffer);
    const entries = level.dir!.byteLength / 8;
    const at = (r: number): number => series.x![start(r)];
    // Entry 0 is the first x of the series, whatever else the directory says.
    for (const value of [1e9, series.x![0] - 1, at(3)]) {
      const bytes = good.slice();
      new DataView(bytes.buffer).setFloat64(level.dir!.offset, value, true);
      for (const answer of await ask(bytes)) {
        expect((answer as Error).message).toMatch(/directory entry 0 is .*, and the first x is/);
      }
    }
    // Reversed: in a level with one entry that is entry 0 again; with more, the order.
    for (const l of header.levels) {
      const bytes = good.slice();
      const k = l.dir!.byteLength / 8;
      for (let i = 0; i < k; i++) {
        new DataView(bytes.buffer).setFloat64(l.dir!.offset + i * 8, 1e13 - i, true);
      }
      const file = await open(bytes);
      await expect(
        file.view({ xMin: at(10), xMax: at(1900), width: 20 }, { rawLimit: 0 }),
      ).rejects.toThrow(/corrupt file: levels\[\d+\] directory entry [01] is/);
    }
    // Finite and in order, but entry 1 claims record 512 starts where record
    // 300 or record 700 does: the run it selects does not hold the viewport.
    expect(entries).toBeGreaterThanOrEqual(3);
    for (const [claimed, lo, hi] of [
      [300, 400, 450],
      [700, 560, 600],
    ]) {
      const bytes = good.slice();
      new DataView(bytes.buffer).setFloat64(
        level.dir!.offset + 8,
        view.getFloat64(level.offset + claimed * header.recordBytes, true),
        true,
      );
      const file = await open(bytes);
      for (const rawLimit of [0, 1e9]) {
        await expect(
          file.view({ xMin: at(lo), xMax: at(hi), width: 25 }, { rawLimit }),
          `${claimed} ${rawLimit}`,
        ).rejects.toThrow(
          /corrupt file: levels\[\d+\] (directory does not match records|record 512)/,
        );
      }
    }
  });

  test("raw x out of order is an error, also past the end of the viewport", async () => {
    for (const [value, reason] of [
      [NaN, /corrupt file: x\[\d+\] is NaN/],
      [-Infinity, /corrupt file: x\[\d+\] is -Infinity/],
      [-1e300, /corrupt file: x\[\d+\] is -1e\+300 after/],
      // In order where it stands, and past the viewport: the next x gives it away.
      [1e300, /corrupt file: x\[\d+\] is [\d.]+ after 1e\+300/],
    ] as const) {
      const bytes = good.slice();
      new DataView(bytes.buffer).setFloat64(header.x.offset + 8 * start(1000), value, true);
      const file = await open(bytes);
      await expect(
        file.view(
          { xMin: series.x![start(900)], xMax: series.x![start(1100)], width: 50 },
          { rawLimit: 1e9 },
        ),
        String(value),
      ).rejects.toThrow(reason);
    }
  });
});

describe("level records whose values no writer could have written", () => {
  // first, last, min, max of a record, as the reader must refuse them.
  const damage: [string, (v: number[], yMin: number, yMax: number) => number[]][] = [
    ["min above max", ([f, l, lo, hi]) => [f, l, hi + 1, lo]],
    ["first below min", ([, l, lo, hi]) => [lo - 1, l, lo, hi]],
    ["first above max", ([, l, lo, hi]) => [hi + 1, l, lo, hi]],
    ["last below min", ([f, , lo, hi]) => [f, lo - 1, lo, hi]],
    ["last above max", ([f, , lo, hi]) => [f, hi + 1, lo, hi]],
    ["min below the series", ([f, l, , hi], yMin) => [f, l, yMin - 1, hi]],
    ["max above the series", ([f, l, lo], _, yMax) => [f, l, lo, yMax + 1]],
  ];
  const floats: [string, (v: number[]) => number[]][] = [
    ["NaN min and max", ([f, l]) => [f, l, NaN, NaN]],
    ["NaN first", ([, l, lo, hi]) => [NaN, l, lo, hi]],
    ["NaN last", ([f, , lo, hi]) => [f, NaN, lo, hi]],
    ["NaN max", ([f, l, lo]) => [f, l, lo, NaN]],
    ["infinite min and max", ([f, l]) => [f, l, -Infinity, Infinity]],
  ];
  const y64 = fixture("uniform-f64", 40_000, 41).y as Float64Array;
  const files: [string, Uint8Array, boolean][] = [
    ["uniform i16", buildChartFile({ y: Int16Array.from(y64, (v) => Math.round(v * 50)) }), false],
    ["uniform i32", buildChartFile({ y: fixture("uniform-i32", 40_000, 42).y }), false],
    ["uniform f32", buildChartFile({ y: Float32Array.from(y64) }), true],
    ["uniform f64", buildChartFile({ y: y64 }), true],
    [
      "explicit i32",
      buildChartFile({
        ...fixture("explicit-f64", 40_000, 43),
        y: Int32Array.from(y64, (v) => Math.round(v * 50)),
      }),
      false,
    ],
    [
      "explicit f32",
      buildChartFile({ ...fixture("explicit-f64", 40_000, 44), y: Float32Array.from(y64) }),
      true,
    ],
    ["explicit f64", buildChartFile(fixture("explicit-f64", 40_000, 45)), true],
  ];

  test.each(files)("%s: refused in aligned and approximate viewports", async (_, good, float) => {
    const sound = await open(good);
    const h = sound.header;
    const size = { i16: 2, i32: 4, f32: 4, f64: 8 }[h.y.dtype];
    const get = { i16: "getInt16", i32: "getInt32", f32: "getFloat32", f64: "getFloat64" }[
      h.y.dtype
    ] as "getFloat64";
    const set = get.replace("get", "set") as "setFloat64";
    const levelIndex = h.levels.length - 1;
    const level = h.levels[levelIndex];
    const r = Math.floor(level.records / 2);
    const at = level.offset + r * h.recordBytes + (h.mode === "explicit" ? 24 : 0);
    const values = [0, 1, 2, 3].map((i) => new DataView(good.buffer)[get](at + i * size, true));
    // The whole series from the finest level: bucket by bucket, and as an x
    // range with columns two buckets wide (no finer level, none too wide).
    const span = sound.xMax - sound.xMin;
    const buckets = h.mode === "uniform" ? level.records : Math.floor(span / level.bucket) + 1;
    const whole = { xMin: sound.xMin, xMax: sound.xMax, width: Math.floor(buckets / 2) };
    const ask = async (bytes: Uint8Array): Promise<unknown[]> => {
      const file = await open(bytes);
      return Promise.allSettled([
        file.view({
          xMin: 0,
          xMax: 1,
          width: buckets,
          aligned: { level: levelIndex, firstBucket: 0, bucketsPerColumn: 1 },
        }),
        file.view(whole, { rawLimit: 0 }),
      ]).then((all) => all.map((a) => (a.status === "rejected" ? a.reason : a.value.mode)));
    };
    expect(await ask(good)).toEqual(["aligned", "approximate"]);

    for (const [name, change] of [
      ...damage.map(([n, c]) => [n, (v: number[]) => c(v, h.y.min, h.y.max)] as const),
      ...(float ? floats : []),
    ]) {
      const bytes = good.slice();
      const data = new DataView(bytes.buffer);
      change(values).forEach((v, i) => data[set](at + i * size, v, true));
      for (const answer of await ask(bytes)) {
        expect(answer, name).toBeInstanceOf(Error);
        expect((answer as Error).message, name).toMatch(
          new RegExp(
            `^vzc: corrupt file: levels\\[${levelIndex}\\] record ${r} has first .*, last .*, min .*, max .* \\(y is`,
          ),
        );
      }
    }
  });
});

describe("raw columns with a value no writer could have written", () => {
  const cases: [string, number][] = [
    ["NaN", NaN],
    ["Infinity", Infinity],
    ["-Infinity", -Infinity],
  ];
  const y64 = fixture("uniform-f64", 200_000, 51).y as Float64Array;
  const explicitSeries = fixture("explicit-f64", 200_000, 52);
  const files: [string, Uint8Array, Float64Array | undefined][] = [
    ["uniform f64", buildChartFile({ y: y64 }), undefined],
    ["uniform f32", buildChartFile({ y: Float32Array.from(y64) }), undefined],
    ["explicit f64", buildChartFile(explicitSeries), explicitSeries.x],
    [
      "explicit f32",
      buildChartFile({ x: explicitSeries.x, y: Float32Array.from(y64) }),
      explicitSeries.x,
    ],
  ];

  test("the bot's two-point file: NaN in raw y is an error, not an exact answer", async () => {
    for (const x of [undefined, Float64Array.of(0, 1)]) {
      const bytes = buildChartFile({ x, y: Float64Array.of(1, 2) });
      const good = await open(bytes);
      expect((await good.view({ xMin: 0, xMax: 2, width: 1 })).columns.first[0]).toBe(1);
      new DataView(bytes.buffer).setFloat64(good.header.y.offset, NaN, true);
      const file = await open(bytes);
      await expect(file.view({ xMin: 0, xMax: 2, width: 1 })).rejects.toThrow(
        /^vzc: corrupt file: y\[0\] is NaN$/,
      );
    }
  });

  test.each(files)("%s: any raw read that meets it throws", async (_, good, x) => {
    const h = (await open(good)).header;
    const float32 = h.y.dtype === "f32";
    const at = (i: number): number => (x ? x[i] : i);
    // First, middle and last sample of a column, and of a chunk of a forced-raw read.
    for (const index of [100_000, 100_063, 100_064, 100_127, 65_535, 65_536, 199_999, 0]) {
      for (const [name, value] of cases) {
        const bytes = good.slice();
        const data = new DataView(bytes.buffer);
        if (float32) data.setFloat32(h.y.offset + 4 * index, value, true);
        else data.setFloat64(h.y.offset + 8 * index, value, true);
        const file = await open(bytes);
        const reason = new RegExp(`^vzc: corrupt file: y\\[${index}\\] is ${name}$`);
        const lo = Math.max(0, index - 300);
        const hi = Math.min(199_999, index + 300);
        await expect(
          file.view({ xMin: at(lo), xMax: at(hi) + (x ? 1 : 0.5), width: 37 }),
          `${index} ${name} small`,
        ).rejects.toThrow(reason);
        // Where the sample is not read, the damage is not seen.
        if (index > 1000 && index < 190_000) {
          const far = await file.view({ xMin: at(195_000), xMax: at(196_000), width: 100 });
          expect(far.mode).toBe("raw");
        }
      }
    }
    // The whole series, raw, in chunks.
    const bytes = good.slice();
    const data = new DataView(bytes.buffer);
    if (float32) data.setFloat32(h.y.offset + 4 * 150_000, NaN, true);
    else data.setFloat64(h.y.offset + 8 * 150_000, NaN, true);
    const file = await open(bytes);
    await expect(
      file.view({ xMin: at(0), xMax: at(199_999) + 1, width: 500 }, { rawLimit: 1e9 }),
    ).rejects.toThrow(/^vzc: corrupt file: y\[150000\] is NaN$/);
  });
});

describe("raw x that the edge search looks at", () => {
  test("the bot's two-point file: a NaN at the edge is an error, not a shorter exact answer", async () => {
    const bytes = buildChartFile({ x: Float64Array.of(0, 1), y: Float64Array.of(1, 2) });
    const good = await open(bytes);
    expect((await good.view({ xMin: 0, xMax: 2, width: 1 })).visiblePoints).toBe(2);
    for (const value of [NaN, Infinity, -Infinity]) {
      const damaged = bytes.slice();
      new DataView(damaged.buffer).setFloat64(
        (good.header as ExplicitHeader).x.offset + 8,
        value,
        true,
      );
      const file = await open(damaged);
      await expect(file.view({ xMin: 0, xMax: 2, width: 1 }), String(value)).rejects.toThrow(
        new RegExp(`^vzc: corrupt file: x\\[1\\] is ${value}`),
      );
    }
  });

  test("single probes of a long search, and its last chunk", async () => {
    // One x for every point: no levels, so every viewport is a search in raw x.
    const n = 50_000;
    const bytes = buildChartFile({ x: new Float64Array(n).fill(7), y: new Float64Array(n) });
    const good = await open(bytes);
    expect(good.header.levels).toEqual([]);
    const viewport = { xMin: 6, xMax: 8, width: 4 };
    expect((await good.view(viewport, { rawLimit: 1e9 })).visiblePoints).toBe(n);
    const damage = (index: number, value: number): Promise<ChartFile> => {
      const damaged = bytes.slice();
      new DataView(damaged.buffer).setFloat64(
        (good.header as ExplicitHeader).x.offset + 8 * index,
        value,
        true,
      );
      return open(damaged);
    };
    // The first probe of a search over [0, n) is the middle; the search for
    // the left edge then ends in [0, 3125), the one for the right edge near n.
    for (const [index, value, reason] of [
      [25_000, NaN, /x\[25000\] is NaN/],
      [25_000, -Infinity, /x\[25000\] is -Infinity/],
      [12_500, Infinity, /x\[12500\] is Infinity/],
      [100, NaN, /x\[100\] is NaN after 7/],
      [100, 6.5, /x\[101\] is 7 after|x\[100\] is 6\.5 after 7/],
      [n - 1, NaN, /x\[49999\] is NaN after 7/],
    ] as const) {
      const file = await damage(index, value);
      await expect(file.view(viewport, { rawLimit: 1e9 }), `${index} ${value}`).rejects.toThrow(
        reason,
      );
    }
  });
});

describe("raw columns read in pieces: damage in a later piece", () => {
  // Buckets too wide for the columns: the viewport is read raw, 65,536 points at a time.
  const y = fixture("uniform-f64", 300_000, 61).y as Float64Array;
  const x = fixture("explicit-f64", 300_000, 62).x!;

  test.each([
    ["uniform", buildChartFile({ y, base: 2048 }), undefined],
    ["explicit", buildChartFile({ x, y, base: 4096 }), x],
  ] as const)("%s", async (_, good, xs) => {
    const h = (await open(good)).header;
    const at = (i: number): number => (xs ? xs[i] : i);
    const viewport = { xMin: at(1), xMax: at(299_999) + 0.5, width: 2000 };
    const sound = new CountingSource(good);
    const view = await (await ChartFile.open(sound)).view(viewport, { rawLimit: 1000 });
    expect(view.mode).toBe("raw");
    expect(sound.reads.length).toBeGreaterThanOrEqual(6);
    // The last sample of the second piece, the first of the third, and one inside the fourth.
    for (const index of [131_072, 131_073, 250_000]) {
      for (const value of [NaN, -Infinity]) {
        const bytes = good.slice();
        new DataView(bytes.buffer).setFloat64(h.y.offset + 8 * index, value, true);
        const file = await open(bytes);
        await expect(file.view(viewport, { rawLimit: 1000 }), `${index}`).rejects.toThrow(
          new RegExp(`^vzc: corrupt file: y\\[${index}\\] is ${value}$`),
        );
      }
    }
  });
});

describe("header limits", () => {
  const good = buildChartFile({ y: fixture("uniform-i32", 300, 2).y, meta: { pad: "xxxxxxxx" } });
  const explicit = buildChartFile(fixture("explicit-f64", 100_000, 3));

  test("a header longer than 64 MiB is refused before anything is read", async () => {
    const bytes = good.slice();
    new DataView(bytes.buffer).setUint32(12, 64 * 1024 * 1024 + 1, true);
    const source = new CountingSource(bytes);
    await expect(ChartFile.open(source)).rejects.toThrow(/over the 64 MiB limit/);
    expect(source.reads.length).toBe(1);
  });

  test("sections inside the header, past the file, or on top of each other", async () => {
    const cases: [RegExp, Uint8Array, (text: string) => string][] = [
      [
        /levels\[0\]: starts at byte 8, inside the header/,
        good,
        (t) => t.replace(/("levels":\[\{"bucket":\d+,"records":\d+,"offset":)\d+/, "$18"),
      ],
      [
        /y: starts at byte 0, inside the header/,
        good,
        (t) => t.replace(/("y":\{[^}]*"offset":)\d+/, "$10"),
      ],
      [
        /levels\[1\] overlaps levels\[0\] at byte \d+/,
        good,
        (t) => {
          const first = /"levels":\[\{"bucket":\d+,"records":\d+,"offset":(\d+)/.exec(t)![1];
          let seen = 0;
          return t.replace(/("bucket":\d+,"records":\d+,"offset":)\d+/g, (all, head: string) =>
            seen++ === 1 ? head + first : all,
          );
        },
      ],
      [
        /levels\[0\]\.dir overlaps|overlaps levels\[0\]\.dir/,
        explicit,
        (t) => {
          const x = /"x":\{[^}]*"offset":(\d+)/.exec(t)![1];
          return t.replace(/("dir":\{"offset":)\d+/, `$1${x}`);
        },
      ],
      [
        /truncated/,
        good,
        (t) =>
          t.replace(
            /("y":\{[^}]*"offset":)(\d+)/,
            (_, head: string, d: string) => head + String(Number(d) + 8),
          ),
      ],
    ];
    for (const [reason, bytes, edit] of cases) {
      const text = await open(withHeader(bytes, edit)).then(
        () => "opened",
        (error: Error) => error.message,
      );
      expect(text, String(reason)).toMatch(reason);
    }
  });

  test("a uniform series whose last x overflows is refused; the two-point one is kept", async () => {
    // The fields are finite each; -1e308 + 2 * 1e308 is not.
    const set = (t: string): string =>
      t.replace('"start":-1e+300,"step":1e+300', '"start":-1e308,"step":1e308');
    const three = buildChartFile({
      y: Float64Array.of(1, 2, 3),
      xStart: -1e300,
      xStep: 1e300,
      meta: { pad: "xxxxxxxx" },
    });
    expect((await open(three)).xMax).toBe(1e300);
    await expect(open(withHeader(three, set))).rejects.toThrow(
      /the last x, x\.start \+ 2 \* x\.step, is not finite/,
    );
    const two = buildChartFile({
      y: Float64Array.of(1, 2),
      xStart: -1e300,
      xStep: 1e300,
      meta: { pad: "xxxxxxxx" },
    });
    const file = await open(withHeader(two, set));
    expect([file.xMin, file.xMax]).toEqual([-1e308, 0]);
    expect((await file.view({ xMin: -1e308, xMax: 1e307, width: 2 })).visiblePoints).toBe(2);
    // An empty series has no last x to overflow.
    const none = buildChartFile({ y: new Float64Array(0), xStart: 0, xStep: 1 });
    const empty = await open(withHeader(none, (t) => t.replace('"step":1', '"step":9')));
    expect(empty.count).toBe(0);
    // Many points: the product alone overflows.
    await expect(
      open(withHeader(good, (t) => t.replace('"start":0,"step":1', '"start":0,"step":1e307'))),
    ).rejects.toThrow(/the last x, x\.start \+ 299 \* x\.step, is not finite/);
  });

  test("extremes the wrong way round are refused; equal ones are a constant series", async () => {
    const two = buildChartFile({ x: Float64Array.of(0, 1), y: Float64Array.of(1, 2) });
    await expect(
      open(withHeader(two, (t) => t.replace('"min":0,"max":1', '"min":1,"max":0'))),
    ).rejects.toThrow(/x\.min 1 is above x\.max 0/);
    await expect(
      open(withHeader(two, (t) => t.replace('"min":1,"max":2', '"min":2,"max":1'))),
    ).rejects.toThrow(/y\.min 2 is above y\.max 1/);
    const uniform = buildChartFile({ y: Float64Array.of(1, 2) });
    await expect(
      open(withHeader(uniform, (t) => t.replace('"min":1,"max":2', '"min":2,"max":1'))),
    ).rejects.toThrow(/y\.min 2 is above y\.max 1/);
    const flat = await open(buildChartFile({ x: Float64Array.of(5, 5), y: Float64Array.of(3, 3) }));
    expect([flat.xMin, flat.xMax, flat.yMin, flat.yMax]).toEqual([5, 5, 3, 3]);
  });

  test("buckets, counts and lengths that cannot be", async () => {
    const cases: [RegExp, (text: string) => string][] = [
      [/levels\[4\]: bucket must be positive/, (t) => t.replace('"bucket":64,', '"bucket":-4,')],
      [/levels\[4\]: bucket must be positive/, (t) => t.replace('"bucket":64,', '"bucket":0,')],
      [/levels\[4\]: bucket must be an integer/, (t) => t.replace('"bucket":64,', '"bucket":6.5,')],
      [/levels\[4\]: records must be/, (t) => t.replace('"records":5', '"records":-5')],
      [/"count"/, (t) => t.replace('"count":300', '"count":-30')],
      [/"count"/, (t) => t.replace('"count":300', '"count":3.5')],
      [
        /y: offset and byteLength must be integers/,
        (t) => t.replace('"byteLength":1200', '"byteLength":-120'),
      ],
      [/recordBytes is 12, expected 16/, (t) => t.replace('"recordBytes":16', '"recordBytes":12')],
      [
        /levels\[4\]: byteLength is 80, expected 64/,
        (t) => t.replace('"bucket":64,"records":5', '"bucket":64,"records":4'),
      ],
    ];
    for (const [reason, edit] of cases) {
      await expect(open(withHeader(good, edit)), String(reason)).rejects.toThrow(reason);
    }
    await expect(
      open(withHeader(explicit, (t) => t.replace(/"bucket":[^,]+/, '"bucket":-1'))),
    ).rejects.toThrow(/levels\[0\]: bucket must be positive/);
    // JSON has no Infinity, but a number too large to hold parses to one.
    await expect(
      open(withHeader(explicit, (t) => t.replace(/"bucket":[^,]+/, '"bucket":1e999'))),
    ).rejects.toThrow(/levels\[0\]: bucket must be positive/);
  });
});

describe("httpSource and a server that answers something else", () => {
  afterEach(() => vi.unstubAllGlobals());

  const bytes = buildChartFile({ y: fixture("uniform-i32", 400_000, 5).y });

  /** A range server; `lie` may replace the Content-Range or the body of a 206. */
  function serve(
    lie: (from: number, to: number) => { range?: string | null; body?: Uint8Array } | undefined,
  ): void {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "HEAD") {
          return Promise.resolve(
            new Response(null, { headers: { "Content-Length": String(bytes.length) } }),
          );
        }
        const match = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get("Range") ?? "")!;
        const from = Number(match[1]);
        const to = Math.min(Number(match[2]), bytes.length - 1);
        const changed = lie(from, to) ?? {};
        const range =
          changed.range === undefined ? `bytes ${from}-${to}/${bytes.length}` : changed.range;
        return Promise.resolve(
          new Response((changed.body ?? bytes.slice(from, to + 1)) as BodyInit, {
            status: 206,
            headers: range === null ? {} : { "Content-Range": range },
          }),
        );
      }),
    );
  }
  const view = async (): Promise<unknown> => {
    const file = await ChartFile.open(httpSource("https://example.test/a.vzc"));
    return file.view({ xMin: 300_000, xMax: 301_000, width: 100 });
  };

  test("an honest server is believed", async () => {
    serve(() => undefined);
    const local = await (await open(bytes)).view({ xMin: 300_000, xMax: 301_000, width: 100 });
    expect(await view()).toMatchObject({ mode: "raw", visiblePoints: local.visiblePoints });
  });

  test("a 206 for another range is refused", async () => {
    serve((from, to) =>
      from > 0 ? { range: `bytes ${from - 16384}-${to - 16384}/${bytes.length}` } : undefined,
    );
    await expect(view()).rejects.toThrow(
      /answered a request for bytes \d+-\d+ with Content-Range "bytes \d+-\d+\/\d+"/,
    );
  });

  test("a 206 that stops early is refused, with or without Content-Range", async () => {
    serve((from, to) =>
      from > 0 ? { range: `bytes ${from}-${to - 100}/${bytes.length}` } : undefined,
    );
    await expect(view()).rejects.toThrow(/with Content-Range/);

    serve((from, to) => (from > 0 ? { body: bytes.slice(from, to - 99) } : undefined));
    await expect(view()).rejects.toThrow(/a body of \d+ bytes where \d+ were due/);

    serve((from, to) => (from > 0 ? { range: null, body: bytes.slice(from, to - 99) } : undefined));
    await expect(view()).rejects.toThrow(/a body of \d+ bytes where \d+ were due/);

    // The very first answer, before the size is known: longer than asked.
    serve((from) => (from === 0 ? { range: null, body: bytes.slice(0, 70_000) } : undefined));
    await expect(view()).rejects.toThrow(/a body of more than 65536 bytes where 65536 were due/);
  });

  test("a total length that changes, or a Content-Range that cannot be read, is refused", async () => {
    serve((from, to) =>
      from > 0 ? { range: `bytes ${from}-${to}/${bytes.length + 8}` } : undefined,
    );
    await expect(view()).rejects.toThrow(/a file of \d+ bytes, which had \d+ before/);

    serve((from) => (from > 0 ? { range: "items 1-2/3" } : undefined));
    await expect(view()).rejects.toThrow(/an unreadable Content-Range "items 1-2\/3"/);
  });

  test("a range cut short by the end of the file is the right answer", async () => {
    serve(() => undefined);
    const source = httpSource("https://example.test/a.vzc");
    const size = await source.size();
    const tail = await source.read(size - 100, 5000);
    expect(tail).toEqual(bytes.subarray(size - 100));
  });
});

describe("httpSource: one revision of the file, and bounded memory", () => {
  afterEach(() => vi.unstubAllGlobals());

  const bytes = buildChartFile({ y: fixture("uniform-i32", 400_000, 5).y });
  const other = buildChartFile({ y: fixture("uniform-i32", 400_000, 6).y });
  const url = "https://example.test/a.vzc";
  const viewport = { xMin: 300_000, xMax: 301_000, width: 100 };

  interface Call {
    range: string | null;
    ifRange: string | null;
    /** Body bytes the client pulled from this response. */
    pulled: number;
    cancelled: boolean;
  }
  type Reply = {
    status?: number;
    headers?: Record<string, string>;
    /** The body: bytes, or a number of zero bytes sent 64 KiB at a time. */
    body?: Uint8Array | number;
    cors?: boolean;
    /** The body breaks off (a connection reset) instead of arriving, once `until` settles. */
    broken?: boolean;
    /** The body waits for this before it arrives or breaks off. */
    until?: Promise<void>;
  };

  /**
   * A range server over `file()`. `reply(call index, from, to)` may replace
   * parts of the honest answer; `validator` headers go on every response.
   */
  function serve(
    file: () => Uint8Array,
    validator: () => Record<string, string>,
    reply: (index: number, from: number, to: number) => Reply | undefined = () => undefined,
  ): Call[] {
    const calls: Call[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string | URL | Request, init?: RequestInit) => {
        const sent = new Headers(init?.headers);
        const call: Call = {
          range: sent.get("Range"),
          ifRange: sent.get("If-Range"),
          pulled: 0,
          cancelled: false,
        };
        const index = calls.push(call) - 1;
        const all = file();
        const match = /^bytes=(\d+)-(\d+)$/.exec(call.range ?? "")!;
        const from = Number(match[1]);
        const to = Math.min(Number(match[2]), all.length - 1);
        const changed = reply(index, from, to) ?? {};
        const status = changed.status ?? 206;
        const whole = status === 200;
        const content = changed.body ?? (whole ? all : all.slice(from, to + 1));
        let left = typeof content === "number" ? content : content.length;
        const stream = new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              await changed.until;
              if (changed.broken) return controller.error(new Error("connection reset"));
              if (left === 0) return controller.close();
              const size = Math.min(left, 65536);
              const at = (typeof content === "number" ? content : content.length) - left;
              controller.enqueue(
                typeof content === "number" ? new Uint8Array(size) : content.slice(at, at + size),
              );
              left -= size;
              call.pulled += size;
            },
            cancel() {
              call.cancelled = true;
            },
          },
          // Nothing is produced until the client reads: `pulled` is what it asked for.
          { highWaterMark: 0 },
        );
        const response = new Response(stream, {
          status,
          headers: {
            ...(whole ? {} : { "Content-Range": `bytes ${from}-${to}/${all.length}` }),
            ...validator(),
            ...changed.headers,
          },
        });
        if (changed.cors) Object.defineProperty(response, "type", { value: "cors" });
        return Promise.resolve(response);
      }),
    );
    return calls;
  }

  test("a strong ETag is sent back as If-Range; a host that ignores it still works", async () => {
    const calls = serve(
      () => bytes,
      () => ({ ETag: '"rev-1"' }),
    );
    const file = await ChartFile.open(httpSource(url));
    const view = await file.view(viewport);
    expect(calls.map((c) => c.ifRange)).toEqual([null, '"rev-1"']);
    const local = await (await open(bytes)).view(viewport);
    expect(Array.from(view.y)).toEqual(Array.from(local.y));
  });

  test("Last-Modified serves when there is no ETag; a weak ETag is compared but not sent", async () => {
    const date = "Wed, 21 Oct 2015 07:28:00 GMT";
    let calls = serve(
      () => bytes,
      () => ({ "Last-Modified": date }),
    );
    await (await ChartFile.open(httpSource(url))).view(viewport);
    expect(calls.map((c) => c.ifRange)).toEqual([null, date]);

    let tag = 'W/"rev-1"';
    calls = serve(
      () => bytes,
      () => ({ ETag: tag, "Last-Modified": date }),
    );
    const file = await ChartFile.open(httpSource(url));
    await file.view(viewport);
    expect(calls.map((c) => c.ifRange)).toEqual([null, null]);
    // The same entity, whether the host calls the tag weak or strong.
    tag = '"rev-1"';
    await file.view({ xMin: 100_000, xMax: 101_000, width: 100 });
    tag = 'W/"rev-2"';
    await expect(file.view({ xMin: 200_000, xMax: 201_000, width: 100 })).rejects.toThrow(
      /changed while it was open \(ETag was W\/"rev-1", now W\/"rev-2"\); open it again/,
    );
  });

  test("cross-origin, If-Range is not sent (it would need a preflight), but revisions are compared", async () => {
    let tag = '"rev-1"';
    const calls = serve(
      () => bytes,
      () => ({ ETag: tag }),
      () => ({ cors: true }),
    );
    const file = await ChartFile.open(httpSource(url));
    await file.view(viewport);
    expect(calls.map((c) => c.ifRange)).toEqual([null, null]);
    tag = '"rev-2"';
    await expect(file.view({ xMin: 100_000, xMax: 101_000, width: 100 })).rejects.toThrow(
      /changed while it was open/,
    );
  });

  test("a file replaced by one of the same length is refused, not mixed with cached blocks", async () => {
    expect(other.length).toBe(bytes.length);
    let current = bytes;
    let tag = '"rev-1"';
    // A host that honours If-Range: the whole new file, status 200.
    const calls = serve(
      () => current,
      () => ({ ETag: tag }),
      (index) => (index > 0 && tag !== '"rev-1"' ? { status: 200 } : undefined),
    );
    const source = httpSource(url);
    const file = await ChartFile.open(source);
    await file.view(viewport);
    current = other;
    tag = '"rev-2"';
    const fresh = { xMin: 100_000, xMax: 101_000, width: 100 };
    await expect(file.view(fresh)).rejects.toThrow(
      /a\.vzc changed while it was open \(ETag was "rev-1", now "rev-2"\); open it again/,
    );
    // The new file was not downloaded to find that out, and is not kept.
    expect(calls[2]).toMatchObject({ ifRange: '"rev-1"', cancelled: true });
    expect(calls[2].pulled).toBeLessThanOrEqual(2 * 65536);
    expect(source.transferred!().wholeFile).toBe(false);
    // What was read before is still served; nothing new is, until it is reopened.
    expect((await file.view(viewport)).requests).toBe(0);
    await expect(file.view(fresh)).rejects.toThrow(/changed while it was open/);
    const again = await ChartFile.open(httpSource(url));
    const local = await (await open(other)).view(fresh);
    expect(Array.from((await again.view(fresh)).y)).toEqual(Array.from(local.y));
  });

  test("a host that ignores If-Range and serves the new revision as 206 is refused too", async () => {
    let tag = '"rev-1"';
    serve(
      () => bytes,
      () => ({ ETag: tag }),
    );
    const file = await ChartFile.open(httpSource(url));
    tag = '"rev-2"';
    await expect(file.view(viewport)).rejects.toThrow(/changed while it was open/);
  });

  test("a 200 in answer to If-Range that names no revision is a changed file", async () => {
    serve(
      () => bytes,
      () => ({}),
      (index): Reply =>
        index === 0 ? { headers: { ETag: '"rev-1"' } } : { status: 200, headers: {} },
    );
    const file = await ChartFile.open(httpSource(url));
    await expect(file.view(viewport)).rejects.toThrow(
      /ETag was "rev-1", now not sent, and the range request was answered with the whole file/,
    );
  });

  test("without a validator nothing is sent and nothing can be compared", async () => {
    let current = bytes;
    const calls = serve(
      () => current,
      () => ({}),
    );
    const file = await ChartFile.open(httpSource(url));
    await file.view(viewport);
    current = other;
    const view = await file.view({ xMin: 100_000, xMax: 101_000, width: 100 });
    expect(view.mode).toBe("raw");
    expect(calls.map((c) => c.ifRange)).toEqual([null, null, null]);
  });

  test("a later 200 of another size is refused; of the same size it becomes the whole file", async () => {
    // No validators: the size is all there is to go by.
    let current = bytes;
    serve(
      () => current,
      () => ({}),
      (index) => (index > 0 ? { status: 200 } : undefined),
    );
    let source = httpSource(url);
    let file = await ChartFile.open(source);
    current = buildChartFile({ y: fixture("uniform-i32", 400_100, 5).y });
    await expect(file.view(viewport)).rejects.toThrow(
      /answered a range request with a whole file of more than \d+ bytes, which had \d+ before \(did it change\?\)/,
    );
    expect(source.transferred!().wholeFile).toBe(false);

    // The size given up front: refused before a byte of the body is read.
    const calls = serve(
      () => current,
      () => ({}),
      (index) =>
        index > 0
          ? { status: 200, headers: { "Content-Length": String(current.length) } }
          : undefined,
    );
    current = bytes;
    source = httpSource(url);
    file = await ChartFile.open(source);
    current = buildChartFile({ y: fixture("uniform-i32", 399_000, 5).y });
    await expect(file.view(viewport)).rejects.toThrow(
      /whole file of \d+ bytes, which had \d+ before/,
    );
    expect(calls[1]).toMatchObject({ pulled: 0, cancelled: true });

    current = bytes;
    source = httpSource(url);
    file = await ChartFile.open(source);
    const view = await file.view(viewport);
    expect(source.transferred!().wholeFile).toBe(true);
    expect(view.visiblePoints).toBe(1000);
  });

  test("a range response is judged by its headers before its body is read", async () => {
    // Content-Length says more than was asked for: not read at all.
    let calls = serve(
      () => bytes,
      () => ({}),
      (index) =>
        index > 0 ? { headers: { "Content-Length": "50000000" }, body: 50_000_000 } : undefined,
    );
    let file = await ChartFile.open(httpSource(url));
    await expect(file.view(viewport)).rejects.toThrow(
      /a body of 50000000 bytes where \d+ were due/,
    );
    expect(calls[1]).toMatchObject({ pulled: 0, cancelled: true });

    // Another range named: not read either.
    calls = serve(
      () => bytes,
      () => ({}),
      (index, from, to) =>
        index > 0
          ? { headers: { "Content-Range": `bytes ${from + 8}-${to + 8}/${bytes.length}` } }
          : undefined,
    );
    file = await ChartFile.open(httpSource(url));
    await expect(file.view(viewport)).rejects.toThrow(/with Content-Range/);
    expect(calls[1]).toMatchObject({ pulled: 0, cancelled: true });

    // No Content-Length, and a body that never ends: cut off once it runs over.
    calls = serve(
      () => bytes,
      () => ({}),
      (index) => (index > 0 ? { body: 50_000_000 } : undefined),
    );
    file = await ChartFile.open(httpSource(url));
    await expect(file.view(viewport)).rejects.toThrow(
      /a body of more than \d+ bytes where \d+ were due/,
    );
    expect(calls[1].cancelled).toBe(true);
    expect(calls[1].pulled).toBeLessThanOrEqual(4 * 65536);
  });

  test("a first probe whose body fails pins nothing: the retry may meet a newer file", async () => {
    let tag = '"rev-1"';
    let current = bytes;
    const calls = serve(
      () => current,
      () => ({ ETag: tag }),
      (index) => (index === 0 ? { broken: true } : undefined),
    );
    const source = httpSource(url);
    await expect(ChartFile.open(source)).rejects.toThrow(/connection reset/);
    // No byte of rev-1 reached the reader. The file is rebuilt, larger, and opened again.
    tag = '"rev-2"';
    current = buildChartFile({ y: fixture("uniform-i32", 400_100, 6).y });
    const file = await ChartFile.open(source);
    expect(file.count).toBe(400_100);
    await file.view(viewport);
    // Nothing of the failed attempt was sent back, and rev-2 is what is pinned now.
    expect(calls.map((c) => c.ifRange)).toEqual([null, null, '"rev-2"']);
    tag = '"rev-3"';
    await expect(file.view({ xMin: 100_000, xMax: 101_000, width: 100 })).rejects.toThrow(
      /ETag was "rev-2", now "rev-3"/,
    );
  });

  test("a failed read does not unpin what a successful one pinned", async () => {
    // Two reads in flight before anything is pinned: the first one's body
    // breaks off after the second has been read to its end.
    let tag = '"rev-1"';
    let release!: () => void;
    const until = new Promise<void>((resolve) => (release = resolve));
    serve(
      () => bytes,
      () => ({ ETag: tag }),
      (index) => (index === 0 ? { broken: true, until } : undefined),
    );
    const source = httpSource(url);
    const failing = source.read(0, 1000);
    const failed = expect(failing).rejects.toThrow(/connection reset/);
    expect(await source.read(70_000, 1000)).toEqual(bytes.subarray(70_000, 71_000));
    release();
    await failed;
    expect(await source.size()).toBe(bytes.length);
    tag = '"rev-2"';
    await expect(source.read(90_000, 1000)).rejects.toThrow(/ETag was "rev-1", now "rev-2"/);

    // The other way round: the read that finishes second finds another
    // revision pinned, and is refused although its own body was complete.
    let slow!: () => void;
    const held = new Promise<void>((resolve) => (slow = resolve));
    tag = '"rev-1"';
    serve(
      () => bytes,
      () => ({}),
      (index) =>
        index === 0
          ? { headers: { ETag: '"rev-1"' }, until: held }
          : { headers: { ETag: '"rev-2"' } },
    );
    const second = httpSource(url);
    const early = second.read(0, 1000);
    const late = expect(early).rejects.toThrow(/ETag was "rev-2", now "rev-1"/);
    await second.read(70_000, 1000);
    slow();
    await late;
  });

  test("the whole-file fallback has a size limit", async () => {
    const big = 3 * 1024 * 1024;
    // Content-Length over the limit: refused unread, and the error says why.
    let calls = serve(
      () => bytes,
      () => ({}),
      () => ({ status: 200, headers: { "Content-Length": String(big) }, body: big }),
    );
    await expect(
      ChartFile.open(httpSource(url, undefined, { maxWholeFileBytes: 1024 * 1024 })),
    ).rejects.toThrow(
      /a\.vzc does not support range requests \(it answered with the whole file\) and the file is 3145728 bytes, over maxWholeFileBytes \(1048576\)/,
    );
    expect(calls[0]).toMatchObject({ pulled: 0, cancelled: true });

    // No Content-Length (or a false one): read as a stream and cut off at the limit.
    for (const headers of [{}, { "Content-Length": "1000" }] as Record<string, string>[]) {
      calls = serve(
        () => bytes,
        () => ({}),
        () => ({ status: 200, headers, body: big }),
      );
      await expect(
        ChartFile.open(httpSource(url, undefined, { maxWholeFileBytes: 1024 * 1024 })),
      ).rejects.toThrow(/the file is more than 1048576 bytes, over maxWholeFileBytes/);
      expect(calls[0].cancelled).toBe(true);
      expect(calls[0].pulled).toBeLessThanOrEqual(1024 * 1024 + 2 * 65536);
    }

    // Under the limit, at the default (1 GiB) and with no limit: the file is kept.
    for (const options of [
      { maxWholeFileBytes: bytes.length },
      {},
      { maxWholeFileBytes: Infinity },
    ]) {
      serve(
        () => bytes,
        () => ({}),
        () => ({ status: 200 }),
      );
      const source = httpSource(url, undefined, options);
      const file = await ChartFile.open(source);
      expect((await file.view(viewport)).visiblePoints).toBe(1000);
      expect(source.transferred!()).toEqual({ wholeFile: true, bytesDownloaded: bytes.length });
    }
    for (const bad of [NaN, -1, "big" as unknown as number]) {
      expect(() => httpSource(url, undefined, { maxWholeFileBytes: bad })).toThrow(
        /maxWholeFileBytes must be a number >= 0/,
      );
    }
  });
});

describe("viewports forced raw are read in pieces", () => {
  // Buckets of 2,048 samples and more: any viewport with narrow columns must
  // be read raw (spec 3.3), whatever rawLimit says.
  const y = fixture("uniform-i32", 300_000, 31).y;
  const explicitSeries = fixture("explicit-f64", 300_000, 32);

  test("uniform: 299,999 points with rawLimit 1000, no read above 64 Ki points", async () => {
    const bytes = buildChartFile({ y, base: 2048 });
    const source = new CountingSource(bytes);
    const file = await ChartFile.open(source, { cacheBytes: 1 << 20 });
    const viewport = { xMin: 0.5, xMax: 299_999.5, width: 2000 };
    const before = source.reads.length;
    const view = await file.view(viewport, { rawLimit: 1000 });
    expect(view.mode).toBe("raw");
    expect(view.exact).toBe(true);
    expect(view.visiblePoints).toBe(299_999);
    const reads = source.reads.slice(before);
    expect(reads.length).toBeGreaterThanOrEqual(5);
    expect(Math.max(...reads.map((r) => r.length))).toBeLessThanOrEqual(65536 * 4 + 2 * 16384);
    expect(view.requests).toBe(reads.length);

    const series = { x: uniformX(y.length, 0, 1), y: Float64Array.from(y) };
    const brute = bruteRaw(series, uniformEdges(0, 1, 0.5, 299_999.5, 2000), (i) => i);
    expect(sameColumns(view.columns, brute)).toBeNull();
    // One read of everything gives the same columns.
    const whole = await (await open(bytes)).view(viewport, { rawLimit: 1e9 });
    expect(whole.requests).toBe(1);
    // A limit that is not a whole number still cuts the read at whole points.
    const odd = await (await open(bytes)).view(viewport, { rawLimit: 70000.5 });
    expect(odd.mode).toBe("raw");
    expect(odd.requests).toBe(5);
    expect(sameColumns(odd.columns, whole.columns)).toBeNull();
    expect(sameColumns(view.columns, whole.columns)).toBeNull();
  });

  test("explicit: the same, x and y fetched piece by piece", async () => {
    const bytes = buildChartFile({ ...explicitSeries, base: 4096 });
    const source = new CountingSource(bytes);
    const file = await ChartFile.open(source, { cacheBytes: 1 << 20 });
    const x = explicitSeries.x!;
    const viewport = { xMin: x[10], xMax: x[299_990], width: 1500 };
    const before = source.reads.length;
    const view = await file.view(viewport, { rawLimit: 1000 });
    expect(view.mode).toBe("raw");
    expect(view.visiblePoints).toBeGreaterThan(290_000);
    const reads = source.reads.slice(before);
    expect(Math.max(...reads.map((r) => r.length))).toBeLessThanOrEqual(65536 * 8 + 2 * 16384);
    const edges = explicitEdges(viewport.xMin, viewport.xMax, viewport.width);
    expect(
      sameColumns(
        view.columns,
        bruteRaw({ x, y: Float64Array.from(explicitSeries.y) }, edges, (i) => x[i]),
      ),
    ).toBeNull();
  });

  test("rawLimit must be a number", async () => {
    const file = await open(buildChartFile({ y }));
    await expect(file.view({ xMin: 0, xMax: 10, width: 2 }, { rawLimit: NaN })).rejects.toThrow(
      /rawLimit must be a number/,
    );
  });
});

describe("builder inputs outside the format", () => {
  const y = Int16Array.of(1, 2, 3, 4);
  const x = Float64Array.of(0, 1, 2, 3);

  test("the base is an even integer from 2 to 2^20, in both modes", () => {
    for (const base of [2 ** 20 + 2, 2 ** 21, 2 ** 40, 1, 0, 3, 65, 2.5, NaN, Infinity]) {
      expect(() => buildChartFile({ y, base }), `uniform ${base}`).toThrow(
        /base must be an even integer from 2 to 1048576/,
      );
      expect(() => buildChartFile({ y, x, base }), `explicit ${base}`).toThrow(
        /base must be an even integer from 2 to 1048576/,
      );
    }
    for (const base of [2, 2 ** 20]) {
      expect(buildChartFile({ y, base }).length).toBeGreaterThan(16);
      expect(buildChartFile({ y, x, base }).length).toBeGreaterThan(16);
    }
  });

  test("meta keys and values are well-formed Unicode", async () => {
    const lone = ["\ud800", "a\udc00b", "\ud83d", "\ude00\ud83d", "x\ud83dx"];
    for (const text of lone) {
      expect(() => buildChartFile({ y, meta: { [text]: "v" } })).toThrow(
        /meta key has an unpaired surrogate/,
      );
      expect(() => buildChartFile({ y, meta: { name: text } })).toThrow(
        /meta value of "name" has an unpaired surrogate/,
      );
    }
    const file = await open(buildChartFile({ y, meta: { "\ud83d\ude00": "µ \ud83d\ude00 ok" } }));
    expect(file.header.meta).toEqual({ "\ud83d\ude00": "µ \ud83d\ude00 ok" });
  });
});
