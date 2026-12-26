// Damaged files, lying servers and inputs outside the format: each is refused
// with a reason rather than answered.
import { afterEach, describe, expect, test, vi } from "vitest";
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
    await expect(view()).rejects.toThrow(/a body of 70000 bytes where 65536 were due/);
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
