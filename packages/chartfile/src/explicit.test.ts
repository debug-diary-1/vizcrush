import { describe, expect, test } from "vite-plus/test";
import * as fc from "fast-check";
import { buildChartFile, ChartFile, type ChartView } from "./index.js";
import { mulberry32 } from "./fixture.js";
import {
  approximateLevel,
  bruteAligned,
  bruteApproximate,
  bruteRaw,
  CountingSource,
  explicitEdges,
  explicitLevel,
  polyline,
  sameColumns,
  type Columns,
  type Series,
} from "./testing.js";

type YArray = Int16Array | Int32Array | Float32Array | Float64Array;

const DTYPES = {
  i16: Int16Array,
  i32: Int32Array,
  f32: Float32Array,
  f64: Float64Array,
} as const;

/** Irregular timestamps: runs of duplicate x, long gaps, and dense bursts. */
function makeSeries(
  dtype: keyof typeof DTYPES,
  count: number,
  seed: number,
): { x: Float64Array; y: YArray } {
  const next = mulberry32(seed);
  const u = (): number => next() / 2 ** 32;
  const x = new Float64Array(count);
  const y = new DTYPES[dtype](count);
  let at = 1.7e9;
  let burst = 0;
  let walk = 0;
  for (let i = 0; i < count; i++) {
    const r = u();
    if (burst > 0) {
      burst--;
      at += 1e-4 * u();
    } else if (r < 0.1) {
      // duplicate x
    } else if (r < 0.12) {
      at += 500 * u();
    } else if (r < 0.14) {
      burst = 1 + (next() % 300);
    } else {
      at += u();
    }
    walk += (next() % 201) - 100;
    x[i] = at;
    y[i] = next() % 131 === 0 ? 20000 : dtype.startsWith("f") ? walk / 3 : walk;
  }
  return { x, y };
}

function expectView(view: ChartView, expected: Columns, label: string): void {
  expect(sameColumns(view.columns, expected), label).toBeNull();
  const line = polyline(expected);
  expect(Array.from(view.x), label).toEqual(line.x);
  expect(Array.from(view.y), label).toEqual(line.y);
  expect(view.visiblePoints, label).toBe(expected.count.reduce((a, b) => a + b, 0));
}

async function openExplicit(
  x: Float64Array,
  y: YArray,
  options?: { blockBytes?: number },
): Promise<{ file: ChartFile; series: Series; source: CountingSource }> {
  const source = new CountingSource(buildChartFile({ x, y }));
  const file = await ChartFile.open(source, options);
  return { file, series: { x, y: Float64Array.from(y) }, source };
}

/** Points with `lo <= x < hi`. */
function held(x: Float64Array, lo: number, hi: number): number {
  let count = 0;
  for (const v of x) if (lo <= v && v < hi) count++;
  return count;
}

describe("explicit files against a brute-force M4", () => {
  const sizes = [0, 1, 2, 63, 64, 65, 129, 1000, 20011];
  for (const dtype of Object.keys(DTYPES) as (keyof typeof DTYPES)[]) {
    for (const n of sizes) {
      if (n > 1000 && dtype !== "f64" && dtype !== "i16") continue;
      test(`${dtype}, n = ${n}: aligned, raw and approximate`, async () => {
        const { x, y } = makeSeries(dtype, n, n * 13 + 1);
        // Small blocks so that a viewport crosses many cache blocks.
        const { file, series } = await openExplicit(x, y, { blockBytes: n > 1000 ? 4096 : 65536 });
        const header = file.header;
        if (header.mode !== "explicit") throw new Error("expected an explicit file");
        const origin = header.origin;
        const next = mulberry32(n + 3);
        const pick = (lo: number, hi: number): number => lo + (next() % (hi - lo + 1));
        expect(file.count).toBe(n);
        if (n > 0) {
          expect(origin).toBe(x[0]);
          expect(file.xMin).toBe(x[0]);
          expect(file.xMax).toBe(x[n - 1]);
        }
        // ceil(n / 64) buckets must hold the series at width span / 2, which
        // has up to three: certain from n = 129, impossible up to n = 64.
        if (n <= 64) expect(header.levels).toEqual([]);
        if (n >= 129) expect(header.levels.length).toBeGreaterThan(2);

        for (let level = 0; level < header.levels.length; level++) {
          const { bucket } = header.levels[level];
          const brute = explicitLevel(x, origin, bucket);
          const lastBucket = brute.bucketOf(n - 1);
          const cases = [
            { k0: 0, m: 1, width: Math.min(lastBucket + 1, 4000) },
            { k0: -3, m: 2, width: Math.min(lastBucket + 9, 3000) },
            { k0: pick(-4, lastBucket), m: pick(1, 5), width: pick(1, 60) },
            { k0: pick(0, lastBucket), m: 1, width: pick(1, 200) },
            { k0: lastBucket, m: 3, width: 2 },
            { k0: lastBucket + 1, m: 1, width: 3 },
            { k0: -50, m: 7, width: 5 },
          ];
          for (const { k0, m, width } of cases) {
            const view = await file.view({
              xMin: 0,
              xMax: 1,
              width,
              aligned: { level, firstBucket: k0, bucketsPerColumn: m },
            });
            const label = `aligned level ${level} k0=${k0} m=${m} width=${width}`;
            expect(view.mode, label).toBe("aligned");
            expect(view.exact, label).toBe(true);
            expect(view.level, label).toBe(level);
            expectView(view, bruteAligned(series, brute, width, k0, m), label);
          }
        }

        const lo = n ? x[0] : 0;
        const span = n ? Math.max(x[n - 1] - x[0], 1) : 1;
        let approximateSeen = 0;
        for (let i = 0; i < 28; i++) {
          const a = lo + ((next() / 2 ** 32) * 1.4 - 0.2) * span;
          const b = a + (next() / 2 ** 32) ** 2 * (i % 3 === 0 ? 1.3 : 0.05) * span + 1e-3;
          // Few columns over a long interval: wide enough for a level to qualify.
          const width = i % 2 ? pick(1, 50) : pick(1, 3);
          const edges = explicitEdges(a, b, width);
          const label = `[${a}, ${b}) width=${width}`;

          const raw = await file.view({ xMin: a, xMax: b, width }, { rawLimit: Infinity });
          expect(raw.mode, label).toBe("raw");
          expect(raw.exact, label).toBe(true);
          expect(raw.level, label).toBeNull();
          expectView(
            raw,
            bruteRaw(series, edges, (p) => x[p]),
            `raw ${label}`,
          );

          // Never raw by count; raw all the same when a bucket is too wide for the columns.
          const approx = await file.view({ xMin: a, xMax: b, width }, { rawLimit: -1 });
          const level = approximateLevel(header.levels, (b - a) / width, n, edges, (d) =>
            explicitLevel(x, origin, d),
          );
          if (level < 0) {
            expect(approx.mode, label).toBe("raw");
            expectView(
              approx,
              bruteRaw(series, edges, (p) => x[p]),
              `raw for want of a level ${label}`,
            );
            continue;
          }
          approximateSeen++;
          expect(approx.mode, label).toBe("approximate");
          expect(approx.exact, label).toBe(false);
          expect(approx.level, label).toBe(level);
          expectView(
            approx,
            bruteApproximate(series, explicitLevel(x, origin, header.levels[level].bucket), edges),
            `approximate ${label}`,
          );
        }
        if (n >= 1000) expect(approximateSeen).toBeGreaterThan(3);
      });
    }
  }

  test("rawLimit is compared with the exact number of points in the viewport", async () => {
    const { x, y } = makeSeries("f64", 30000, 5);
    const { file } = await openExplicit(x, y);
    const next = mulberry32(8);
    let rawSeen = 0;
    let approximateSeen = 0;
    for (let i = 0; i < 80; i++) {
      const width = 1 + (next() % 20);
      const a = x[next() % x.length] - 0.25;
      const b = a + (next() / 2 ** 32) ** 2 * 4000 + 0.01;
      const edges = explicitEdges(a, b, width);
      const points = held(x, edges[0], edges[width]);
      // Sit exactly on the boundary every other time.
      const rawLimit = i % 2 === 0 ? points : points - 1;
      const view = await file.view({ xMin: a, xMax: b, width }, { rawLimit });
      const fine =
        approximateLevel(file.header.levels, (b - a) / width, x.length, edges, (d) =>
          explicitLevel(x, x[0], d),
        ) >= 0;
      expect(view.mode, `${i}: ${points} points, limit ${rawLimit}`).toBe(
        points <= rawLimit || !fine ? "raw" : "approximate",
      );
      if (view.mode === "raw") rawSeen++;
      else approximateSeen++;
    }
    expect(rawSeen).toBeGreaterThan(10);
    expect(approximateSeen).toBeGreaterThan(10);
  });

  test("approximate: no point in the viewport is lost; each is drawn in its column or the one to its left", async () => {
    const { x, y } = makeSeries("f64", 40000, 17);
    const { file, series } = await openExplicit(x, y);
    const next = mulberry32(3);
    const span = x[x.length - 1] - x[0];
    let seen = 0;
    let straddled = 0;
    for (let i = 0; i < 80; i++) {
      const width = 1 + (next() % 150);
      const xMin = x[0] + ((next() / 2 ** 32) * 1.1 - 0.05) * span;
      const xMax = xMin + (0.01 + (next() / 2 ** 32) * 0.5) * span;
      const view = await file.view({ xMin, xMax, width }, { rawLimit: 0 });
      if (view.mode !== "approximate") continue;
      seen++;
      const edges = explicitEdges(xMin, xMax, width);
      const truth = bruteRaw(series, edges, (p) => x[p]);
      const drawn = view.columns;
      for (let j = 0; j < width; j++) {
        if (truth.count[j] === 0) continue;
        const left = Math.max(j - 1, 0);
        const max = Math.max(
          drawn.count[j] ? drawn.max[j] : -Infinity,
          drawn.count[left] ? drawn.max[left] : -Infinity,
        );
        const min = Math.min(
          drawn.count[j] ? drawn.min[j] : Infinity,
          drawn.count[left] ? drawn.min[left] : Infinity,
        );
        expect(max, `column ${j} of ${i}`).toBeGreaterThanOrEqual(truth.max[j]);
        expect(min, `column ${j} of ${i}`).toBeLessThanOrEqual(truth.min[j]);
      }
      expect(view.visiblePoints).toBeGreaterThanOrEqual(truth.count.reduce((a, b) => a + b, 0));
      if (drawn.count[0] > 0 && drawn.xFirst[0] < edges[0]) straddled++;
    }
    expect(seen).toBeGreaterThan(40);
    expect(straddled).toBeGreaterThan(5);
  });

  test("approximate: a wide bucket is allowed when its points share an x, and forces raw when they spread", async () => {
    // 200 timestamps with 1,000 points each: a bucket is one timestamp.
    const n = 200_000;
    const x = Float64Array.from({ length: n }, (_, i) => 1.7e12 + Math.floor(i / 1000));
    const y = Int16Array.from({ length: n }, (_, i) => ((i * 7919) % 2001) - 1000);
    const ticks = await openExplicit(x, y);
    const viewport = { xMin: 1.7e12 + 50.5, xMax: 1.7e12 + 60.5, width: 100 };
    const view = await ticks.file.view(viewport);
    expect(view.mode).toBe("approximate");
    expect(view.visiblePoints).toBe(10_000);
    // Columns are ten times narrower than the finest bucket, yet nothing is
    // misplaced: the answer equals the raw reduction, from ten records.
    const edges = explicitEdges(viewport.xMin, viewport.xMax, viewport.width);
    expect(
      sameColumns(
        view.columns,
        bruteRaw(ticks.series, edges, (p) => x[p]),
      ),
    ).toBeNull();
    expect(view.bytesFetched).toBeLessThan(40_000);

    // Evenly spread points: a bucket of the finest level covers many columns.
    const m = 20_000;
    const spread = Float64Array.from({ length: m }, (_, i) => i);
    const even = await openExplicit(spread, y.subarray(0, m));
    const zoomed = { xMin: 1000, xMax: 1100, width: 50 };
    const raw = await even.file.view(zoomed, { rawLimit: 0 });
    expect(raw.mode).toBe("raw");
    expect(raw.visiblePoints).toBe(100);
    expectView(
      raw,
      bruteRaw(even.series, explicitEdges(1000, 1100, 50), (p) => spread[p]),
      "spread",
    );
    // The same level is fine once a column is as wide as a bucket.
    const finest = even.file.header.levels[even.file.header.levels.length - 1].bucket;
    const wide = await even.file.view(
      { xMin: 1000, xMax: 1000 + 50 * finest, width: 50 },
      { rawLimit: 0 },
    );
    expect(wide.mode).toBe("approximate");
  });

  test("property: any viewport matches the brute force in the mode the reader reports", async () => {
    const { x, y } = makeSeries("i32", 6000, 21);
    const { file, series } = await openExplicit(x, y);
    const header = file.header;
    if (header.mode !== "explicit") throw new Error("expected an explicit file");
    const span = x[x.length - 1] - x[0];
    await fc.assert(
      fc.asyncProperty(
        fc.double({ min: -0.1, max: 1.1, noNaN: true }),
        fc.double({ min: 1e-7, max: 1.2, noNaN: true }),
        fc.integer({ min: 1, max: 200 }),
        fc.integer({ min: 0, max: 4000 }),
        async (at, length, width, rawLimit) => {
          const xMin = x[0] + at * span;
          const xMax = xMin + length * length * span;
          fc.pre(xMax > xMin);
          const view = await file.view({ xMin, xMax, width }, { rawLimit });
          const edges = explicitEdges(xMin, xMax, width);
          const level = approximateLevel(
            header.levels,
            (xMax - xMin) / width,
            x.length,
            edges,
            (d) => explicitLevel(x, header.origin, d),
          );
          if (view.mode === "approximate") expect(view.level).toBe(level);
          expect(view.mode).toBe(
            held(x, edges[0], edges[width]) <= rawLimit || level < 0 ? "raw" : "approximate",
          );
          const expected =
            view.mode === "raw"
              ? bruteRaw(series, edges, (i) => x[i])
              : bruteApproximate(
                  series,
                  explicitLevel(x, header.origin, header.levels[view.level!].bucket),
                  edges,
                );
          expect(sameColumns(view.columns, expected)).toBeNull();
        },
      ),
      { numRuns: 150 },
    );
  });

  test("every point at one x: no levels, raw answers through a binary search", async () => {
    const n = 40000;
    const x = new Float64Array(n).fill(5);
    const y = Int16Array.from({ length: n }, (_, i) => (i * 7) % 1000);
    const { file, series, source } = await openExplicit(x, y, { blockBytes: 4096 });
    expect(file.header.levels).toEqual([]);
    const view = await file.view({ xMin: 4, xMax: 6, width: 4 });
    expect(view.mode).toBe("raw");
    expectView(
      view,
      bruteRaw(series, explicitEdges(4, 6, 4), (i) => x[i]),
      "all",
    );
    const before = source.requests;
    const empty = await file.view({ xMin: 5.5, xMax: 6, width: 4 });
    expect(empty.visiblePoints).toBe(0);
    expect(empty.x.length).toBe(0);
    // The search for the edges probes the x column; it does not read all of it.
    expect(source.requests - before).toBeLessThan(30);
  });

  test("snap: view(snap(v)) is aligned and exact", async () => {
    const { x, y } = makeSeries("f32", 20000, 9);
    const { file, series } = await openExplicit(x, y);
    const header = file.header;
    if (header.mode !== "explicit") throw new Error("expected an explicit file");
    const span = x[x.length - 1] - x[0];
    const next = mulberry32(4);
    for (let i = 0; i < 40; i++) {
      const width = 1 + (next() % 80);
      const xMin = x[0] + ((next() / 2 ** 32) * 1.2 - 0.1) * span;
      const xMax = xMin + (next() / 2 ** 32) ** 3 * span + 1e-3;
      const snapped = file.snap({ xMin, xMax, width });
      const { level, firstBucket, bucketsPerColumn } = snapped.aligned;
      const d = header.levels[level].bucket;
      const columnWidth = (xMax - xMin) / width;
      const distances = header.levels.map((l) => Math.abs(Math.log(l.bucket / columnWidth)));
      expect(distances[level]).toBeCloseTo(Math.min(...distances), 9);
      expect(bucketsPerColumn).toBe(1);
      expect(Math.abs(firstBucket - (xMin - header.origin) / d)).toBeLessThanOrEqual(0.5);
      expect(snapped.xMin).toBe(header.origin + firstBucket * d);
      expect(snapped.xMax).toBe(header.origin + (firstBucket + width) * d);
      const view = await file.view(snapped);
      expect(view.mode).toBe("aligned");
      expect(view.exact).toBe(true);
      expectView(
        view,
        bruteAligned(series, explicitLevel(x, header.origin, d), width, firstBucket, 1),
        `${i}`,
      );
    }
  });

  test("many directory entries: dense stretches, gaps and bursts", async () => {
    // Long enough for several directory entries per level (one per 512 records).
    const n = 150_000;
    const next = mulberry32(31);
    const u = (): number => next() / 2 ** 32;
    const x = new Float64Array(n);
    const y = new Float64Array(n);
    let at = 0;
    for (let i = 0; i < n; i++) {
      const phase = Math.floor(i / 10_000) % 3;
      // Phase 0: perfectly regular (every bucket occupied). Phase 1: rare long
      // gaps (most bucket indices unused). Phase 2: bursts at one x.
      if (phase === 0) at += 1;
      else if (phase === 1) at += u() < 0.01 ? 5000 * u() : 0.5;
      else at += u() < 0.9 ? 0 : 20 * u();
      x[i] = at;
      y[i] = Math.sin(i / 300) * 100 + (next() % 997 === 0 ? 500 : 0);
    }
    const { file, series } = await openExplicit(x, y, { blockBytes: 4096 });
    const header = file.header;
    if (header.mode !== "explicit") throw new Error("expected an explicit file");
    const finest = header.levels.length - 1;
    expect(header.levels[finest].records).toBeGreaterThan(3 * 512);
    const pick = (lo: number, hi: number): number => lo + (next() % (hi - lo + 1));

    for (let i = 0; i < 40; i++) {
      const level = finest - (i % 5);
      const d = header.levels[level].bucket;
      const brute = explicitLevel(x, header.origin, d);
      const lastBucket = brute.bucketOf(n - 1);
      const width = pick(1, 400);
      const m = pick(1, 3);
      const k0 = pick(-20, lastBucket + 20);
      const view = await file.view({
        xMin: 0,
        xMax: 1,
        width,
        aligned: { level, firstBucket: k0, bucketsPerColumn: m },
      });
      expectView(
        view,
        bruteAligned(series, brute, width, k0, m),
        `aligned ${level} ${k0} ${m} ${width}`,
      );
    }

    for (let i = 0; i < 30; i++) {
      const a = x[pick(0, n - 1)] + (u() - 0.5) * 3;
      const b = a + u() ** 3 * (i % 2 ? 0.5 : 0.02) * at + 0.01;
      const width = pick(1, 60);
      const edges = explicitEdges(a, b, width);
      const points = held(x, edges[0], edges[width]);
      // Default limit, the exact boundary, one below it, and forced modes.
      for (const rawLimit of [64 * width, points, points - 1, Infinity, -1]) {
        const view = await file.view({ xMin: a, xMax: b, width }, { rawLimit });
        const label = `[${a}, ${b}) width=${width} rawLimit=${rawLimit} points=${points}`;
        const fine =
          approximateLevel(header.levels, (b - a) / width, n, edges, (d) =>
            explicitLevel(x, header.origin, d),
          ) >= 0;
        expect(view.mode, label).toBe(points <= rawLimit || !fine ? "raw" : "approximate");
        const expected =
          view.mode === "raw"
            ? bruteRaw(series, edges, (p) => x[p])
            : bruteApproximate(
                series,
                explicitLevel(x, header.origin, header.levels[view.level!].bucket),
                edges,
              );
        expectView(view, expected, label);
      }
    }
  });

  test("a level's directory is fetched once", async () => {
    const { x, y } = makeSeries("f64", 60000, 2);
    const { file, source } = await openExplicit(x, y, { blockBytes: 1024 });
    const header = file.header;
    if (header.mode !== "explicit") throw new Error("expected an explicit file");
    const level = header.levels.length - 1;
    const dir = header.levels[level].dir!;
    const touchesDir = (): number =>
      source.reads.filter(
        (r) => r.offset < dir.offset + dir.byteLength && r.offset + r.length > dir.offset,
      ).length;
    for (let k0 = 0; k0 < 600; k0 += 100) {
      await file.view({
        xMin: 0,
        xMax: 1,
        width: 20,
        aligned: { level, firstBucket: k0, bucketsPerColumn: 1 },
      });
    }
    expect(touchesDir()).toBe(1);
  });
});
