import { describe, expect, test } from "vite-plus/test";
import * as fc from "fast-check";
import { buildChartFile, bufferSource, ChartFile, type ChartView } from "./index.js";
import { mulberry32 } from "./fixture.js";
import {
  approximateLevel,
  bruteAligned,
  bruteApproximate,
  bruteRaw,
  polyline,
  sameColumns,
  uniformEdges,
  uniformLevel,
  uniformX,
  type Columns,
  type Series,
} from "./testing.js";

const LADDER_EDGES = [0, 1, 2, 63, 64, 65, 95, 96, 97, 127, 128, 129, 192, 193, 1000, 100003];

type YArray = Int16Array | Int32Array | Float32Array | Float64Array;

const DTYPES = {
  i16: Int16Array,
  i32: Int32Array,
  f32: Float32Array,
  f64: Float64Array,
} as const;

/** A wandering series with spikes and runs of equal values, in the given type. */
function makeY(dtype: keyof typeof DTYPES, count: number, seed: number): YArray {
  const next = mulberry32(seed);
  const y = new DTYPES[dtype](count);
  let walk = 0;
  for (let i = 0; i < count; i++) {
    const r = next();
    walk += (r % 2001) - 1000;
    if (r % 97 === 0) walk = 0;
    let v = r % 211 === 0 ? 30000 : walk / (dtype.startsWith("f") ? 7 : 1);
    if (dtype === "i16") v = Math.max(-32768, Math.min(32767, Math.trunc(v)));
    y[i] = v;
  }
  return y;
}

function expectView(view: ChartView, expected: Columns, label: string): void {
  expect(sameColumns(view.columns, expected), label).toBeNull();
  const line = polyline(expected);
  expect(Array.from(view.x), label).toEqual(line.x);
  expect(Array.from(view.y), label).toEqual(line.y);
  expect(view.visiblePoints, label).toBe(expected.count.reduce((a, b) => a + b, 0));
}

async function openUniform(
  y: YArray,
  start: number,
  step: number,
): Promise<{ file: ChartFile; series: Series }> {
  const bytes = buildChartFile({ y, xStart: start, xStep: step });
  const file = await ChartFile.open(bufferSource(bytes));
  return { file, series: { x: uniformX(y.length, start, step), y: Float64Array.from(y) } };
}

describe("uniform files against a brute-force M4", () => {
  for (const dtype of Object.keys(DTYPES) as (keyof typeof DTYPES)[]) {
    for (const n of LADDER_EDGES) {
      // The largest size once is enough; the others run for every dtype.
      if (n > 1000 && dtype !== "i32") continue;
      test(`${dtype}, n = ${n}: aligned, raw and approximate`, async () => {
        const start = -3.25;
        const step = 0.125;
        const { file, series } = await openUniform(makeY(dtype, n, n + 7), start, step);
        const next = mulberry32(n * 31 + 5);
        const pick = (lo: number, hi: number): number => lo + (next() % (hi - lo + 1));
        expect(file.count).toBe(n);
        if (n > 0) {
          expect(file.xMin).toBe(series.x[0]);
          expect(file.xMax).toBe(series.x[n - 1]);
          expect(file.yMin).toBe(Math.min(...series.y));
          expect(file.yMax).toBe(Math.max(...series.y));
        }

        // Aligned: every level, including windows hanging off both ends.
        for (let level = 0; level < file.header.levels.length; level++) {
          const { bucket, records } = file.header.levels[level];
          const cases = [
            { k0: 0, m: 1, width: records },
            { k0: -3, m: 1, width: records + 7 },
            { k0: -5, m: 2, width: 4 },
            { k0: pick(-4, records), m: pick(1, 4), width: pick(1, 9) },
            { k0: records - 1, m: 3, width: 2 },
            { k0: records + 2, m: 1, width: 3 },
            { k0: -20, m: 7, width: 2 },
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
            expectView(view, bruteAligned(series, uniformLevel(bucket), width, k0, m), label);
          }
        }

        // Raw and approximate over arbitrary intervals.
        const span = Math.max(n, 4) * step;
        let approximateSeen = 0;
        for (let i = 0; i < 24; i++) {
          const a = start + ((next() / 2 ** 32) * 1.4 - 0.2) * span;
          const b = a + (next() / 2 ** 32) * (i % 3 === 0 ? 1.3 : 0.1) * span + step / 3;
          // Few columns over a long interval: wide enough for a level to qualify.
          const width = i % 2 ? pick(1, 40) : pick(1, 3);
          const edges = uniformEdges(start, step, a, b, width);
          const label = `[${a}, ${b}) width=${width}`;

          const raw = await file.view({ xMin: a, xMax: b, width }, { rawLimit: Infinity });
          expect(raw.mode, label).toBe("raw");
          expect(raw.exact, label).toBe(true);
          expect(raw.level, label).toBeNull();
          expectView(
            raw,
            bruteRaw(series, edges, (p) => p),
            `raw ${label}`,
          );

          // Never raw by count; raw all the same when a bucket is too wide for the columns.
          const approx = await file.view({ xMin: a, xMax: b, width }, { rawLimit: -1 });
          const levels = file.header.levels;
          const level = approximateLevel(levels, (b - a) / step / width, n, edges, (s) =>
            uniformLevel(s, n),
          );
          if (level < 0) {
            expect(approx.mode, label).toBe("raw");
            expectView(
              approx,
              bruteRaw(series, edges, (p) => p),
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
            bruteApproximate(series, uniformLevel(levels[level].bucket), edges),
            `approximate ${label}`,
          );
        }
        if (n >= 1000) expect(approximateSeen).toBeGreaterThan(3);
      });
    }
  }

  test("rawLimit decides between raw and approximate, default 64 * width", async () => {
    const { file } = await openUniform(makeY("i32", 20000, 3), 0, 1);
    const at = async (points: number, rawLimit?: number): Promise<string> =>
      (await file.view({ xMin: 100, xMax: 100 + points, width: 10 }, { rawLimit })).mode;
    expect(await at(640)).toBe("raw");
    expect(await at(641)).toBe("approximate");
    expect(await at(641, 641)).toBe("raw");
    expect(await at(640, 639)).toBe("approximate");
    // A bucket of the finest level (64 samples) may reach one column past the
    // one it starts in, not two: columns of 63.9 samples pass, columns of 20 do not.
    expect(await at(639, 0)).toBe("approximate");
    expect(await at(200, 0)).toBe("raw");
    expect(
      (await file.view({ xMin: 100, xMax: 300, width: 10 }, { rawLimit: 0 })).visiblePoints,
    ).toBe(200);
    // Points off the ends of the file do not count.
    expect((await file.view({ xMin: -5000, xMax: 600, width: 10 })).mode).toBe("raw");
  });

  test("an approximate extreme is never further than one column left of its true place", async () => {
    const y = new Int32Array(50000);
    const spikes = [1234, 20001, 33333, 49999];
    for (const i of spikes) y[i] = 1000;
    const { file } = await openUniform(y, 0, 1);
    const width = 173;
    const view = await file.view({ xMin: 0, xMax: 50000, width });
    expect(view.mode).toBe("approximate");
    const edges = uniformEdges(0, 1, 0, 50000, width);
    for (const i of spikes) {
      const truth = edges.findIndex((e, j) => e <= i && i < edges[j + 1]);
      const drawn = [truth - 1, truth].filter((j) => j >= 0 && view.columns.max[j] === 1000);
      expect(drawn.length, `spike at ${i}`).toBe(1);
    }
    expect(view.columns.max.filter((v) => v === 1000).length).toBe(spikes.length);
  });

  test("approximate: no point in the viewport is lost; each is drawn in its column or the one to its left", async () => {
    const n = 60000;
    const { file, series } = await openUniform(makeY("i32", n, 5), 0, 1);
    const next = mulberry32(12);
    let straddled = 0;
    for (let i = 0; i < 60; i++) {
      const width = 1 + (next() % 120);
      const xMin = (next() / 2 ** 32) * n * 0.8 - 100;
      const xMax = xMin + width * (70 + (next() / 2 ** 32) * 900);
      const view = await file.view({ xMin, xMax, width }, { rawLimit: 0 });
      expect(view.mode).toBe("approximate");
      const edges = uniformEdges(0, 1, xMin, xMax, width);
      const truth = bruteRaw(series, edges, (p) => p);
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
      // Whole buckets: at least the points of the viewport, at most one bucket more at each end.
      const held = truth.count.reduce((a, b) => a + b, 0);
      const bucket = file.header.levels[view.level!].bucket;
      expect(view.visiblePoints).toBeGreaterThanOrEqual(held);
      expect(view.visiblePoints).toBeLessThan(held + 2 * bucket);
      if (drawn.xFirst[0] < xMin) straddled++;
    }
    // The bucket that starts before the viewport is drawn in column 0.
    expect(straddled).toBeGreaterThan(20);
  });

  test("property: any viewport matches the brute force in the mode the reader reports", async () => {
    const n = 5000;
    const start = 1000;
    const step = 0.5;
    const { file, series } = await openUniform(makeY("f32", n, 99), start, step);
    await fc.assert(
      fc.asyncProperty(
        fc.double({ min: start - 500, max: start + n * step + 500, noNaN: true }),
        fc.double({ min: 1e-3, max: 4000, noNaN: true }),
        fc.integer({ min: 1, max: 300 }),
        fc.integer({ min: 0, max: 3000 }),
        async (xMin, length, width, rawLimit) => {
          const xMax = xMin + length;
          fc.pre(xMax > xMin);
          const view = await file.view({ xMin, xMax, width }, { rawLimit });
          const edges = uniformEdges(start, step, xMin, xMax, width);
          const clip = (v: number): number => Math.min(Math.max(v, 0), n);
          const held = clip(edges[width]) - clip(edges[0]);
          const level = approximateLevel(
            file.header.levels,
            (xMax - xMin) / step / width,
            n,
            edges,
            (s) => uniformLevel(s, n),
          );
          expect(view.mode).toBe(held <= rawLimit || level < 0 ? "raw" : "approximate");
          if (view.mode === "approximate") expect(view.level).toBe(level);
          const expected =
            view.mode === "raw"
              ? bruteRaw(series, edges, (i) => i)
              : bruteApproximate(
                  series,
                  uniformLevel(file.header.levels[view.level!].bucket),
                  edges,
                );
          expect(sameColumns(view.columns, expected)).toBeNull();
        },
      ),
      { numRuns: 150 },
    );
  });
});

describe("snap", () => {
  test("view(snap(v)) is aligned and exact, on the nearest level and bucket", async () => {
    const start = 10;
    const step = 0.25;
    const { file, series } = await openUniform(makeY("i16", 100003, 11), start, step);
    const next = mulberry32(77);
    for (let i = 0; i < 60; i++) {
      const width = 1 + (next() % 50);
      const xMin = start + ((next() / 2 ** 32) * 1.2 - 0.1) * 25000;
      const xMax = xMin + (next() / 2 ** 32) ** 3 * 30000 + 1e-6;
      const snapped = file.snap({ xMin, xMax, width });
      const { level, firstBucket, bucketsPerColumn } = snapped.aligned;
      const bucket = file.header.levels[level].bucket;

      // Nearest in log scale, by brute force over all levels.
      const spc = (xMax - xMin) / step / width;
      const distances = file.header.levels.map((l) => Math.abs(Math.log(l.bucket / spc)));
      expect(distances[level]).toBeCloseTo(Math.min(...distances), 9);
      expect(bucketsPerColumn).toBe(1);
      expect(Math.abs(firstBucket - (xMin - start) / step / bucket)).toBeLessThanOrEqual(0.5);
      expect(snapped.width).toBe(width);
      expect(snapped.xMin).toBe(start + firstBucket * bucket * step);
      expect(snapped.xMax).toBe(start + (firstBucket + width) * bucket * step);

      const view = await file.view(snapped);
      expect(view.mode).toBe("aligned");
      expect(view.exact).toBe(true);
      expect(view.level).toBe(level);
      expectView(view, bruteAligned(series, uniformLevel(bucket), width, firstBucket, 1), `${i}`);
      // Snapping an aligned viewport's own interval gives it back.
      expect(file.snap(snapped)).toEqual(snapped);
    }
  });

  test("rounds the left edge half toward +infinity, like Math.round", async () => {
    const { file } = await openUniform(makeY("i32", 1000, 1), 0, 1);
    // Columns of 64 samples: the 64-sample level, whose bucket k starts at 64 k.
    const at = (xMin: number): number =>
      file.snap({ xMin, xMax: xMin + 64 * 10, width: 10 }).aligned.firstBucket;
    expect(at(64 * 2.5)).toBe(3);
    expect(at(64 * -2.5)).toBe(-2);
    expect(at(64 * -0.5)).toBe(0);
    expect(Object.is(at(64 * -0.5), 0)).toBe(true);
    expect(at(64 * 0.49)).toBe(0);
    expect(at(64 * -0.51)).toBe(-1);
  });

  test("a file with no levels has no aligned viewport", async () => {
    const { file } = await openUniform(makeY("i32", 64, 1), 0, 1);
    expect(file.header.levels).toEqual([]);
    expect(() => file.snap({ xMin: 0, xMax: 10, width: 4 })).toThrow(/no levels/);
  });
});

describe("viewport validation", () => {
  test("rejects malformed viewports with a RangeError", async () => {
    const { file } = await openUniform(makeY("i32", 1000, 1), 0, 1);
    const aligned = { level: 0, firstBucket: 0, bucketsPerColumn: 1 };
    await expect(file.view({ xMin: 0, xMax: 1, width: 0 })).rejects.toThrow(RangeError);
    await expect(file.view({ xMin: 0, xMax: 1, width: 1.5 })).rejects.toThrow(RangeError);
    await expect(file.view({ xMin: 1, xMax: 1, width: 4 })).rejects.toThrow(RangeError);
    await expect(file.view({ xMin: 0, xMax: NaN, width: 4 })).rejects.toThrow(RangeError);
    await expect(file.view({ xMin: -1e308, xMax: 1e308, width: 4 })).rejects.toThrow(RangeError);
    for (const bad of [
      { ...aligned, level: 99 },
      { ...aligned, level: -1 },
      { ...aligned, level: 0.5 },
      { ...aligned, firstBucket: 0.5 },
      { ...aligned, bucketsPerColumn: 0 },
      { ...aligned, firstBucket: 2 ** 53 },
    ]) {
      await expect(file.view({ xMin: 0, xMax: 1, width: 4, aligned: bad })).rejects.toThrow(
        RangeError,
      );
    }
    expect(() => file.snap({ xMin: 2, xMax: 1, width: 4 })).toThrow(RangeError);
  });
});
