import { mkdtemp, open as openFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { blobSource, bufferSource, buildChartFile, ChartFile, httpSource } from "./index.js";
import { fixture } from "./fixture.js";
import { fileSource } from "./node.js";
import { CountingSource } from "./testing.js";

const KIB = 1024;

function i32File(count: number): Uint8Array {
  return buildChartFile({ y: fixture("uniform-i32", count, 1).y });
}

/** Rewrite the JSON header of a file in place (same length), for corruption tests. */
function withHeader(bytes: Uint8Array, edit: (text: string) => string): Uint8Array {
  const out = bytes.slice();
  const length = new DataView(out.buffer).getUint32(12, true);
  const text = edit(new TextDecoder().decode(out.subarray(16, 16 + length)));
  const encoded = new TextEncoder().encode(text);
  expect(encoded.length, "the edit must keep the header length").toBe(length);
  out.set(encoded, 16);
  return out;
}

const open = (bytes: Uint8Array): Promise<ChartFile> => ChartFile.open(bufferSource(bytes));

describe("open", () => {
  test("costs one request of one block; the header fields are exposed", async () => {
    const source = new CountingSource(i32File(1_000_000));
    const file = await ChartFile.open(source);
    expect(source.reads).toEqual([{ offset: 0, length: 64 * KIB }]);
    expect(file.stats).toEqual({
      requests: 1,
      bytesFetched: 64 * KIB,
      wholeFile: false,
      bytesDownloaded: 64 * KIB,
    });
    expect(file.count).toBe(1_000_000);
    expect(file.header.mode).toBe("uniform");
    expect(file.header.y.dtype).toBe("i32");
    expect([file.xMin, file.xMax]).toEqual([0, 999_999]);
    expect([file.yMin, file.yMax]).toEqual([file.header.y.min, file.header.y.max]);
  });

  test("a whole-series view needs nothing beyond the first block", async () => {
    const source = new CountingSource(i32File(1_000_000));
    const file = await ChartFile.open(source);
    const view = await file.view(file.snap({ xMin: 0, xMax: 1_000_000, width: 1000 }));
    expect(view.visiblePoints).toBe(1_000_000);
    expect(view.requests).toBe(0);
    expect(source.requests).toBe(1);
  });

  test("open asks for the first 64 KiB whatever the block size; a longer header costs one more request", async () => {
    const small = new CountingSource(buildChartFile({ y: Int16Array.of(1, 2, 3) }));
    await ChartFile.open(small, { blockBytes: 1024 });
    expect(small.reads).toEqual([{ offset: 0, length: small.bytes.length }]);

    const bytes = buildChartFile({ y: Int16Array.of(1, 2, 3), meta: { note: "n".repeat(70_000) } });
    const source = new CountingSource(bytes);
    const file = await ChartFile.open(source);
    expect(file.header.meta?.note.length).toBe(70_000);
    // The rest of the header's blocks, clipped to the end of the file.
    expect(source.reads).toEqual([
      { offset: 0, length: 64 * KIB },
      { offset: 64 * KIB, length: bytes.length - 64 * KIB },
    ]);
  });

  test("an empty series opens and answers every viewport with nothing", async () => {
    for (const bytes of [
      buildChartFile({ y: new Float32Array(0) }),
      buildChartFile({ y: new Float32Array(0), x: new Float64Array(0) }),
    ]) {
      const file = await open(bytes);
      expect(file.count).toBe(0);
      expect([file.xMin, file.xMax, file.yMin, file.yMax]).toEqual([NaN, NaN, NaN, NaN]);
      const view = await file.view({ xMin: -1, xMax: 1, width: 5 });
      expect(view.mode).toBe("raw");
      expect(view.x.length).toBe(0);
      expect(Array.from(view.columns.count)).toEqual([0, 0, 0, 0, 0]);
      expect(Array.from(view.columns.min)).toEqual([NaN, NaN, NaN, NaN, NaN]);
    }
  });

  test("every truncation of a file is rejected at open", async () => {
    for (const bytes of [
      buildChartFile({ y: fixture("uniform-i32", 300, 2).y }),
      buildChartFile(fixture("explicit-f64", 300, 2)),
    ]) {
      for (let length = 0; length < bytes.length; length += length < 600 ? 1 : 97) {
        await expect(open(bytes.subarray(0, length)), `${length} bytes`).rejects.toThrow(
          /truncated|too short/,
        );
      }
      await expect(open(bytes)).resolves.toBeInstanceOf(ChartFile);
    }
  });

  test("corrupt prefixes and headers are rejected with a reason", async () => {
    const good = i32File(300);
    const set = (index: number, value: number): Uint8Array => {
      const out = good.slice();
      out[index] = value;
      return out;
    };
    await expect(open(set(1, 0x57))).rejects.toThrow(/bad magic/);
    await expect(open(set(8, 2))).rejects.toThrow(/unsupported format version 2/);
    await expect(open(set(16, 0x5b))).rejects.toThrow(/not valid JSON/);
    await expect(open(set(20, 0xff))).rejects.toThrow(/not valid UTF-8/);
    const cases: [RegExp, (text: string) => string][] = [
      [/"format" is not "vzc"/, (t) => t.replace('"vzc"', '"vzd"')],
      [/unsupported header version 3/, (t) => t.replace('"version":1', '"version":3')],
      [/unknown mode/, (t) => t.replace('"uniform"', '"unifurm"')],
      [/unknown y dtype/, (t) => t.replace('"i32"', '"u32"')],
      [/"count"/, (t) => t.replace('"count":300', '"count":-30')],
      [/y: byteLength is 1200, expected 1196/, (t) => t.replace('"count":300', '"count":299')],
      [/recordBytes is 17, expected 16/, (t) => t.replace('"recordBytes":16', '"recordBytes":17')],
      [/x.step/, (t) => t.replace('"step":1', '"step":0')],
      [
        /levels\[1\]: buckets must strictly decrease/,
        (t) => t.replace('"bucket":192', '"bucket":256'),
      ],
      [
        /levels\[4\]: byteLength is 80, expected 64/,
        (t) => t.replace('"bucket":64,"records":5', '"bucket":64,"records":4'),
      ],
      [
        /levels\[4\]: 4 records, expected 5/,
        (t) => t.replace(/("bucket":64,"records":)5(,"offset":\d+,"byteLength":)80/, "$14$264"),
      ],
      [
        /not a multiple of 8/,
        (t) => t.replace(/"offset":(\d+)/, (_, d: string) => `"offset":${Number(d) + 1}`),
      ],
    ];
    for (const [reason, edit] of cases) {
      await expect(open(withHeader(good, edit)), String(reason)).rejects.toThrow(reason);
    }

    const explicit = buildChartFile(fixture("explicit-f64", 100_000, 3));
    await expect(
      open(withHeader(explicit, (t) => t.replaceAll('"stride":512', '"stride":256'))),
    ).rejects.toThrow(/dir: byteLength/);
    await expect(
      open(withHeader(explicit, (t) => t.replace('"stride":512', '"stride":0.5'))),
    ).rejects.toThrow(/dir.stride/);
    await expect(
      open(withHeader(explicit, (t) => t.replace('"dtype":"f64"', '"dtype":"f32"'))),
    ).rejects.toThrow(/explicit x dtype/);
  });

  test("unknown header keys are ignored", async () => {
    const bytes = buildChartFile({
      y: fixture("uniform-i32", 300, 2).y,
      meta: { k: "0123456789" },
    });
    const file = await open(withHeader(bytes, (t) => t.replace('"meta":{"k":', '"metb":{"k":')));
    expect(file.count).toBe(300);
  });

  test("a source that returns fewer bytes than asked is an error, not garbage", async () => {
    const bytes = i32File(300);
    await expect(
      ChartFile.open({
        size: () => Promise.resolve(bytes.length),
        read: (offset, length) => Promise.resolve(bytes.subarray(offset, offset + length - 1)),
      }),
    ).rejects.toThrow(/short read/);
  });
});

describe("request and byte accounting", () => {
  test("cold aligned 2,000-column viewport: at most 4 requests and 200 KB; warm: none", async () => {
    // [fixture, most bytes one viewport may cost]: 2,000 records of 16 or 32
    // bytes, rounded out to 16 KiB blocks at both ends.
    for (const [fixtureKind, budget] of [
      ["uniform-i32", 48 * KIB],
      ["uniform-f64", 80 * KIB],
    ] as const) {
      const source = new CountingSource(
        buildChartFile({ y: fixture(fixtureKind, 3_000_000, 4).y }),
      );
      const file = await ChartFile.open(source);
      const finest = file.header.levels.length - 1;
      for (const [level, firstBucket] of [
        [finest, 20_011],
        [finest - 1, 9_001],
        [finest - 3, 3_301],
      ]) {
        const viewport = {
          xMin: 0,
          xMax: 1,
          width: 2000,
          aligned: { level, firstBucket, bucketsPerColumn: 1 },
        };
        const before = source.requests;
        const cold = await file.view(viewport);
        expect(cold.visiblePoints).toBe(2000 * file.header.levels[level].bucket);
        expect(cold.requests).toBe(1);
        expect(cold.bytesFetched).toBeLessThanOrEqual(budget);
        expect(source.requests - before).toBe(cold.requests);
        const warm = await file.view(viewport);
        expect([warm.requests, warm.bytesFetched]).toEqual([0, 0]);
        expect(Array.from(warm.y)).toEqual(Array.from(cold.y));
      }
      expect(file.stats.requests).toBe(source.requests);
      expect(file.stats.bytesFetched).toBe(source.bytesRead);
    }
  });

  test("cold raw 2,000-column viewport: one request, at most 1 MB for 4-byte samples", async () => {
    const source = new CountingSource(i32File(3_000_000));
    const file = await ChartFile.open(source);
    const view = await file.view({ xMin: 1_000_000.5, xMax: 1_128_000.5, width: 2000 });
    expect(view.mode).toBe("raw");
    expect(view.visiblePoints).toBe(128_000);
    expect(view.requests).toBe(1);
    expect(view.bytesFetched).toBeLessThanOrEqual(512_000 + 32 * KIB);
    const last = source.reads[source.reads.length - 1];
    expect(last.offset % (16 * KIB)).toBe(0);
  });

  test("explicit f64, cold 2,000 columns: aligned within the bar; raw in at most 4 requests", async () => {
    const source = new CountingSource(buildChartFile(fixture("explicit-f64", 2_000_000, 4)));
    const file = await ChartFile.open(source);
    const header = file.header;
    if (header.mode !== "explicit") throw new Error("expected an explicit file");
    const finest = header.levels.length - 1;
    const aligned = (level: number, firstBucket: number) =>
      file.view({
        xMin: 0,
        xMax: 1,
        width: 2000,
        aligned: { level, firstBucket, bucketsPerColumn: 1 },
      });

    // The first explicit viewport also brings every level's directory, once.
    const first = await aligned(finest, 9_000);
    expect(first.requests).toBe(2);
    expect(first.bytesFetched).toBeLessThanOrEqual(200_000);
    for (const [level, firstBucket] of [
      [finest, 20_000],
      [finest - 1, 3_000],
      [finest - 4, 500],
    ]) {
      const cold = await aligned(level, firstBucket);
      expect(cold.requests).toBe(1);
      // 2,000 records of 56 bytes, less the empty buckets, plus block round-out.
      expect(cold.bytesFetched).toBeLessThanOrEqual(2002 * 56 + 32 * KIB);
      expect((await aligned(level, firstBucket)).requests).toBe(0);
    }

    // Raw, on a file opened afresh: the directories, one run of records to
    // place the edges, then x and y. Later raw viewports skip the directories.
    const fresh = await ChartFile.open(new CountingSource(source.bytes));
    const span = fresh.xMax - fresh.xMin;
    for (const [at, requests] of [
      [0.3, 4],
      [0.6, 3],
    ]) {
      const xMin = fresh.xMin + at * span;
      const raw = await fresh.view({ xMin, xMax: xMin + 400_000, width: 2000 });
      expect(raw.mode).toBe("raw");
      expect(raw.visiblePoints).toBeGreaterThan(30_000);
      expect(raw.visiblePoints).toBeLessThanOrEqual(128_000);
      expect(raw.requests).toBe(requests);
      // 16 bytes a point for x and y, the records of the window, and round-out.
      expect(raw.bytesFetched).toBeLessThanOrEqual(raw.visiblePoints * 16 + 250_000);
      const again = await file.view({ xMin, xMax: xMin + 400_000, width: 2000 });
      expect(Array.from(again.y)).toEqual(Array.from(raw.y));
    }
  });

  test("adjacent missing blocks are one request; cached blocks split a run", async () => {
    const source = new CountingSource(i32File(200_000));
    const file = await ChartFile.open(source, { blockBytes: 4 * KIB });
    const yOffset = file.header.y.offset;
    const block = (sample: number): number => Math.floor((yOffset + sample * 4) / (4 * KIB));
    const raw = (from: number, to: number) =>
      file.view({ xMin: from, xMax: to, width: 10 }, { rawLimit: Infinity });

    source.reads = [];
    await raw(50_000, 51_000);
    expect(source.reads).toEqual([
      {
        offset: block(50_000) * 4 * KIB,
        length: (block(50_999) - block(50_000) + 1) * 4 * KIB,
      },
    ]);
    // A wider window around it: one request on each side of the cached blocks.
    source.reads = [];
    const wide = await raw(40_000, 60_000);
    expect(wide.requests).toBe(2);
    expect(source.reads).toEqual([
      { offset: block(40_000) * 4 * KIB, length: (block(50_000) - block(40_000)) * 4 * KIB },
      { offset: (block(50_999) + 1) * 4 * KIB, length: (block(59_999) - block(50_999)) * 4 * KIB },
    ]);
    expect(wide.bytesFetched).toBe(source.bytesRead);
  });

  test("the last block of the file is requested at its real length", async () => {
    const bytes = i32File(10_000);
    const source = new CountingSource(bytes);
    const file = await ChartFile.open(source, { blockBytes: 4 * KIB });
    await file.view({ xMin: 9_000, xMax: 10_000, width: 10 }, { rawLimit: Infinity });
    const last = source.reads[source.reads.length - 1];
    expect(last.offset + last.length).toBe(bytes.length);
  });

  test("concurrent views of the same blocks share one request", async () => {
    const source = new CountingSource(i32File(500_000));
    const file = await ChartFile.open(source);
    let release = (): void => {};
    source.gate = new Promise((resolve) => (release = resolve));
    const viewport = { xMin: 300_000, xMax: 301_000, width: 100 };
    const pending = [file.view(viewport), file.view(viewport), file.view(viewport)];
    release();
    const views = await Promise.all(pending);
    expect(source.requests).toBe(2);
    // The request is charged to the call that started it.
    expect(views.map((v) => v.requests)).toEqual([1, 0, 0]);
    expect(Array.from(views[2].y)).toEqual(Array.from(views[0].y));
  });

  test("blocks are evicted least recently used once past cacheBytes", async () => {
    const source = new CountingSource(i32File(200_000));
    const file = await ChartFile.open(source, { blockBytes: 4 * KIB, cacheBytes: 8 * KIB });
    const one = (sample: number) => file.view({ xMin: sample, xMax: sample + 10, width: 2 });
    expect((await one(10_000)).requests).toBe(1);
    expect((await one(10_000)).requests).toBe(0);
    await one(50_000);
    expect((await one(10_000)).requests).toBe(0);
    // 90,000 pushes out 50,000 (least recently used), not 10,000.
    await one(90_000);
    expect((await one(10_000)).requests).toBe(0);
    expect((await one(50_000)).requests).toBe(1);
  });

  test("a cache smaller than one block still answers", async () => {
    const file = await ChartFile.open(new CountingSource(i32File(100_000)), { cacheBytes: 0 });
    const view = await file.view({ xMin: 100, xMax: 90_000, width: 50 }, { rawLimit: Infinity });
    expect(view.visiblePoints).toBe(89_900);
  });

  test("prefetch warms the cache for a later view", async () => {
    const source = new CountingSource(i32File(1_000_000));
    const file = await ChartFile.open(source);
    const viewport = { xMin: 700_000, xMax: 700_500, width: 100 };
    await file.prefetch(viewport);
    const after = source.requests;
    expect(after).toBe(2);
    const view = await file.view(viewport);
    expect(view.requests).toBe(0);
    expect(source.requests).toBe(after);
  });
});

describe("abort", () => {
  test("an aborted signal rejects before any request", async () => {
    const source = new CountingSource(i32File(500_000));
    const file = await ChartFile.open(source);
    const controller = new AbortController();
    controller.abort();
    await expect(
      file.view({ xMin: 300_000, xMax: 301_000, width: 10 }, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(source.requests).toBe(1);
  });

  test("aborting in flight cancels the request; the next view fetches again", async () => {
    const source = new CountingSource(i32File(500_000));
    const file = await ChartFile.open(source);
    source.gate = new Promise(() => {});
    const controller = new AbortController();
    const viewport = { xMin: 300_000, xMax: 301_000, width: 100 };
    const view = file.view(viewport, { signal: controller.signal });
    await Promise.resolve();
    controller.abort(new Error("panned away"));
    await expect(view).rejects.toThrow("panned away");
    source.gate = undefined;
    const again = await file.view(viewport);
    expect(again.requests).toBe(1);
    expect(again.visiblePoints).toBe(1000);
  });

  test("an abort does not cancel a request another view is still waiting for", async () => {
    const source = new CountingSource(i32File(500_000));
    const file = await ChartFile.open(source);
    let release = (): void => {};
    source.gate = new Promise((resolve) => (release = resolve));
    const controller = new AbortController();
    const viewport = { xMin: 300_000, xMax: 301_000, width: 100 };
    const first = file.view(viewport, { signal: controller.signal });
    const second = file.view(viewport);
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    release();
    expect((await second).visiblePoints).toBe(1000);
    expect(source.requests).toBe(2);
    await expect(file.prefetch(viewport, { signal: controller.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
  });
});

describe("httpSource", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** A static file server: honours Range unless `ignoreRange`. */
  function serve(
    bytes: Uint8Array,
    options: { ignoreRange?: boolean; exposeRange?: boolean } = {},
  ) {
    const calls: { range: string | null; method: string }[] = [];
    const mock = vi.fn((_url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const range = headers.get("Range");
      const method = init?.method ?? "GET";
      calls.push({ range, method });
      if (init?.signal?.aborted) return Promise.reject(init.signal.reason);
      if (method === "HEAD") {
        return Promise.resolve(
          new Response(null, { status: 200, headers: { "Content-Length": String(bytes.length) } }),
        );
      }
      const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
      if (!match || options.ignoreRange) {
        return Promise.resolve(new Response(bytes.slice(), { status: 200 }));
      }
      const from = Number(match[1]);
      const to = Math.min(Number(match[2]), bytes.length - 1);
      if (from >= bytes.length) {
        return Promise.resolve(
          new Response(null, {
            status: 416,
            headers: { "Content-Range": `bytes */${bytes.length}` },
          }),
        );
      }
      const responseHeaders: Record<string, string> =
        options.exposeRange === false
          ? {}
          : { "Content-Range": `bytes ${from}-${to}/${bytes.length}` };
      return Promise.resolve(
        new Response(bytes.slice(from, to + 1), { status: 206, headers: responseHeaders }),
      );
    });
    vi.stubGlobal("fetch", mock);
    return calls;
  }

  test("range requests: open is one request, each cold block run one more", async () => {
    const bytes = i32File(400_000);
    const calls = serve(bytes);
    const file = await ChartFile.open(
      httpSource("https://example.test/a.vzc", { headers: { "X-Test": "1" } }),
    );
    expect(calls).toEqual([{ range: "bytes=0-65535", method: "GET" }]);
    const view = await file.view({ xMin: 200_000, xMax: 201_000, width: 100 });
    expect(view.visiblePoints).toBe(1000);
    expect(calls.length).toBe(2);
    expect(calls[1].range).toMatch(/^bytes=\d+-\d+$/);
    const local = await (await open(bytes)).view({ xMin: 200_000, xMax: 201_000, width: 100 });
    expect(Array.from(view.y)).toEqual(Array.from(local.y));
    await file.view({ xMin: 200_000, xMax: 201_000, width: 100 });
    expect(calls.length).toBe(2);
    // Ranges honoured: what came over the network is what the reader read.
    expect(file.stats.wholeFile).toBe(false);
    expect(file.stats.bytesDownloaded).toBe(file.stats.bytesFetched);
    expect(file.stats.requests).toBe(2);
  });

  test("a server that answers 200 with the whole body: kept, and no further requests", async () => {
    const bytes = i32File(400_000);
    const calls = serve(bytes, { ignoreRange: true });
    const source = httpSource("https://example.test/a.vzc");
    const file = await ChartFile.open(source);
    expect(await source.size()).toBe(bytes.length);
    for (const xMin of [10, 100_000, 399_000]) {
      const view = await file.view({ xMin, xMax: xMin + 1000, width: 100 });
      const local = await (await open(bytes)).view({ xMin, xMax: xMin + 1000, width: 100 });
      expect(Array.from(view.y)).toEqual(Array.from(local.y));
    }
    expect(calls).toEqual([{ range: "bytes=0-65535", method: "GET" }]);
    // The stats say so: the reader's own reads stay small, the download does not.
    expect(file.stats.wholeFile).toBe(true);
    expect(file.stats.bytesDownloaded).toBe(bytes.length);
    expect(file.stats.requests).toBe(4);
    expect(file.stats.bytesFetched).toBeLessThan(bytes.length / 10);
    expect(source.transferred?.()).toEqual({ wholeFile: true, bytesDownloaded: bytes.length });
  });

  test("a hidden Content-Range falls back to HEAD for the size", async () => {
    const bytes = i32File(400_000);
    const calls = serve(bytes, { exposeRange: false });
    const file = await ChartFile.open(httpSource("https://example.test/a.vzc"));
    expect(file.count).toBe(400_000);
    expect(calls.map((c) => c.method)).toEqual(["GET", "HEAD"]);
  });

  test("a file smaller than the probe, an empty file, and an HTTP error", async () => {
    const small = i32File(100);
    serve(small);
    const file = await ChartFile.open(httpSource("https://example.test/small.vzc"));
    expect(file.count).toBe(100);

    serve(new Uint8Array(0));
    await expect(ChartFile.open(httpSource("https://example.test/empty.vzc"))).rejects.toThrow(
      /too short/,
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("no", { status: 404, statusText: "Not Found" }))),
    );
    await expect(ChartFile.open(httpSource("https://example.test/missing.vzc"))).rejects.toThrow(
      /HTTP 404 Not Found/,
    );
  });

  test("the abort signal reaches fetch", async () => {
    const calls = serve(i32File(400_000));
    const file = await ChartFile.open(httpSource("https://example.test/a.vzc"));
    const controller = new AbortController();
    const view = file.view(
      { xMin: 200_000, xMax: 201_000, width: 100 },
      { signal: controller.signal },
    );
    controller.abort();
    await expect(view).rejects.toMatchObject({ name: "AbortError" });
    expect(calls.length).toBe(2);
  });
});

describe("fileSource and a file that changes under it", () => {
  const a = buildChartFile({ y: fixture("uniform-i32", 400_000, 5).y });
  const b = buildChartFile({ y: fixture("uniform-i32", 400_000, 6).y });
  const near = { xMin: 300_000, xMax: 301_000, width: 100 };
  const far = { xMin: 100_000, xMax: 101_000, width: 100 };

  async function inDir(run: (path: string, dir: string) => Promise<void>): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "vzc-"));
    try {
      const path = join(dir, "a.vzc");
      await writeFile(path, a);
      await run(path, dir);
    } finally {
      await rm(dir, { recursive: true });
    }
  }

  test("an atomic rebuild (a new file renamed over the path) is refused", async () => {
    expect(b.length).toBe(a.length);
    await inDir(async (path, dir) => {
      const source = fileSource(path);
      const file = await ChartFile.open(source);
      const before = await file.view(near);
      await writeFile(join(dir, "new.vzc"), b);
      await rename(join(dir, "new.vzc"), path);
      await expect(file.view(far)).rejects.toThrow(
        /a\.vzc changed while it was open \(it was replaced by another file\); open it again/,
      );
      await expect(source.size()).rejects.toThrow(/changed while it was open/);
      // Blocks read before the change are still the old file's; nothing new is mixed in.
      const cached = await file.view(near);
      expect(cached.requests).toBe(0);
      expect(Array.from(cached.y)).toEqual(Array.from(before.y));
      // Opened again, it is the new file.
      const again = await ChartFile.open(fileSource(path));
      const local = await (await open(b)).view(far);
      expect(Array.from((await again.view(far)).y)).toEqual(Array.from(local.y));
    });
  });

  test("written in place: a later modification time is refused, also at the same size", async () => {
    await inDir(async (path) => {
      const file = await ChartFile.open(fileSource(path));
      await writeFile(path, b);
      // Not left to the clock: some file systems keep whole seconds.
      const later = new Date(Date.now() + 5000);
      await utimes(path, later, later);
      await expect(file.view(far)).rejects.toThrow(
        /changed while it was open \(it was written to at \d{4}-.*\); open it again/,
      );
    });
  });

  test("truncated or extended: the size gives it away", async () => {
    for (const grow of [false, true]) {
      await inDir(async (path) => {
        const file = await ChartFile.open(fileSource(path));
        const handle = await openFile(path, "r+");
        try {
          if (grow) await handle.write(new Uint8Array(8), 0, 8, a.length);
          else await handle.truncate(a.length - 8);
        } finally {
          await handle.close();
        }
        await expect(file.view(far)).rejects.toThrow(
          new RegExp(
            `changed while it was open \\(it had ${a.length} bytes, now ${a.length + (grow ? 8 : -8)}\\); open it again`,
          ),
        );
      });
    }
  });

  test("what it cannot see: the same size and the modification time put back", async () => {
    await inDir(async (path) => {
      const file = await ChartFile.open(fileSource(path));
      const { atime, mtime } = await stat(path);
      const handle = await openFile(path, "r+");
      try {
        await handle.write(b, 0, b.length, 0);
        await handle.utimes(atime, mtime);
      } finally {
        await handle.close();
      }
      const local = await (await open(b)).view(far);
      // Only when the file system gave the time back exactly (it keeps
      // nanoseconds, a Date milliseconds) is the rewrite invisible.
      const answer = await file.view(far).then(
        (view) => Array.from(view.y),
        (error: Error) => error.message,
      );
      if (typeof answer === "string") expect(answer).toMatch(/it was written to at/);
      else expect(answer).toEqual(Array.from(local.y));
    });
  });

  test("an untouched file is read any number of times", async () => {
    await inDir(async (path) => {
      const source = fileSource(path);
      const file = await ChartFile.open(source);
      for (const viewport of [near, far, near]) {
        expect((await file.view(viewport)).visiblePoints).toBe(1000);
      }
      expect(await source.size()).toBe(a.length);
      // Reading it changes its access time, not what it is.
      expect((await file.view({ xMin: 5000, xMax: 6000, width: 100 })).visiblePoints).toBe(1000);
    });
  });
});

describe("blobSource and fileSource", () => {
  test("a Blob answers like the buffer it wraps", async () => {
    const bytes = buildChartFile(fixture("explicit-f64", 50_000, 6));
    const fromBlob = await ChartFile.open(blobSource(new Blob([bytes.slice()])));
    const fromBuffer = await open(bytes);
    const viewport = { xMin: 1.7e12 + 500, xMax: 1.7e12 + 900, width: 300 };
    const a = await fromBlob.view(viewport);
    const b = await fromBuffer.view(viewport);
    expect(a.mode).toBe(b.mode);
    expect(Array.from(a.y)).toEqual(Array.from(b.y));
    expect(Array.from(a.x)).toEqual(Array.from(b.x));
    const controller = new AbortController();
    controller.abort();
    await expect(
      blobSource(new Blob([bytes.slice()])).read(0, 8, controller.signal),
    ).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  test("bufferSource accepts an ArrayBuffer", async () => {
    const bytes = i32File(1000);
    const file = await ChartFile.open(bufferSource(bytes.slice().buffer));
    expect(file.count).toBe(1000);
  });

  test("a file on disk answers like the buffer it holds", async () => {
    const bytes = i32File(300_000);
    const dir = await mkdtemp(join(tmpdir(), "vzc-"));
    try {
      const path = join(dir, "a.vzc");
      await writeFile(path, bytes);
      const source = fileSource(path);
      expect(await source.size()).toBe(bytes.length);
      const file = await ChartFile.open(source);
      const viewport = { xMin: 123_456, xMax: 130_000, width: 500 };
      const a = await file.view(viewport);
      const b = await (await open(bytes)).view(viewport);
      expect(Array.from(a.y)).toEqual(Array.from(b.y));
      // A read past the end comes back short, which the cache reports.
      expect((await source.read(bytes.length - 4, 8)).length).toBe(4);
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
