import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  coldAlignedViewport,
  coldRawViewport,
  dataLabel,
  frameClock,
  frameSummary,
  headerSummary,
  mulberry32,
  parseFlags,
  quantile,
  readExactly,
  summarize,
} from "./measure.mjs";

describe("quantile", () => {
  it("returns an observed value by nearest rank", () => {
    const values = [5, 1, 4, 2, 3];
    expect(quantile(values, 0.5)).toBe(3);
    expect(quantile(values, 0.95)).toBe(5);
    expect(quantile(values, 0)).toBe(1);
    expect(quantile(values, 1)).toBe(5);
    expect(quantile([7], 0.95)).toBe(7);
    expect(quantile([], 0.5)).toBeNull();
  });

  it("puts p95 of a hundred values on the ninety-fifth", () => {
    const values = Array.from({ length: 100 }, (_, index) => index + 1);
    expect(quantile(values, 0.95)).toBe(95);
    expect(quantile(values, 0.99)).toBe(99);
  });
});

describe("summarize", () => {
  it("summarises a sample and an empty one", () => {
    expect(summarize([1, 2, 3, 4])).toEqual({
      count: 4,
      min: 1,
      median: 2,
      p95: 4,
      p99: 4,
      max: 4,
      mean: 2.5,
    });
    expect(summarize([]).count).toBe(0);
    expect(summarize([]).median).toBeNull();
  });
});

describe("frameClock", () => {
  it("recognises a steady 60 Hz clock", () => {
    const idle = Array.from({ length: 30 }, (_, index) => 16.67 + (index % 3) * 0.01);
    expect(frameClock(idle)).toMatchObject({ hz: 60, steady: true });
  });

  it("flags a clock that wanders", () => {
    const idle = Array.from({ length: 30 }, (_, index) => (index % 2 ? 4 : 30));
    expect(frameClock(idle).steady).toBe(false);
  });

  it("copes with no frames", () => {
    expect(frameClock([])).toEqual({ periodMs: null, hz: null, steady: false });
  });
});

describe("frameSummary", () => {
  it("counts only frames with an interaction and the periods they skipped", () => {
    const frames = {
      interval: [16.7, 16.6, 33.4, 50.0, 16.7, 100],
      work: [2, 3, 20, 4, 1, 1],
      moving: [1, 1, 1, 1, 1, 0],
    };
    const { moving, all } = frameSummary(frames, 16.67);
    expect(moving.frames).toBe(5);
    expect(moving.missedFrames).toBe(3);
    expect(moving.over25ms).toBe(2);
    expect(moving.workOver16_7ms).toBe(1);
    expect(moving.intervalMs.max).toBe(50);
    expect(moving.workMs.median).toBe(3);
    // The frame without an interaction is the slowest one: it must not vanish.
    expect(all.frames).toBe(6);
    expect(all.missedFrames).toBe(8);
    expect(all.intervalMs.max).toBe(100);
  });

  it("does not guess missed frames without a clock", () => {
    const frames = { interval: [40], work: [1], moving: [1] };
    expect(frameSummary(frames, null).all.missedFrames).toBeNull();
  });
});

describe("headerSummary", () => {
  const header = {
    mode: "uniform",
    count: 1000,
    x: { start: 0, step: 1 },
    y: { dtype: "i32", min: -5, max: 9, offset: 512, byteLength: 4000 },
    levels: [
      { bucket: 96, records: 11, offset: 64, byteLength: 176 },
      { bucket: 64, records: 16, offset: 240, byteLength: 256 },
    ],
  };

  it("reports the index share and the ladder ends", () => {
    expect(headerSummary(header, 4512)).toMatchObject({
      count: 1000,
      levels: 2,
      coarsestBucket: 96,
      finestBucket: 64,
      indexBytes: 432,
      indexShareOfRawY: 0.108,
      fileBytes: 4512,
    });
  });

  it("labels recordings, generated data and files that do not say", () => {
    expect(headerSummary(header, 1).data).toBe("unknown (header.meta.kind is absent)");
    expect(headerSummary({ ...header, meta: { kind: "recording" } }, 1).data).toBe(
      "real recording",
    );
    expect(headerSummary({ ...header, meta: { kind: "generated" } }, 1).data).toBe("generated");
  });
});

describe("parseFlags", () => {
  const defaults = { file: "", mbps: 20, throttle: true, latencyMs: 40 };

  it("reads strings, numbers and booleans", () => {
    expect(
      parseFlags(
        ["--file", "a.vzc", "--mbps", "5", "--no-throttle", "--latency-ms", "0"],
        defaults,
      ),
    ).toEqual({ file: "a.vzc", mbps: 5, throttle: false, latencyMs: 0 });
  });

  it("rejects what it does not know", () => {
    expect(() => parseFlags(["--nope", "1"], defaults)).toThrow(/unknown flag/u);
    expect(() => parseFlags(["--mbps", "fast"], defaults)).toThrow(/needs a number/u);
    expect(() => parseFlags(["--file"], defaults)).toThrow(/needs a value/u);
    expect(() => parseFlags(["stray"], defaults)).toThrow(/unexpected argument/u);
  });
});

describe("cold viewports", () => {
  const levels = (count) =>
    [65536, 1024, 96, 64].map((bucket) => ({ bucket, records: Math.ceil(count / bucket) }));

  it("picks an aligned viewport whose columns all hold data", () => {
    const header = { levels: levels(1_000_000) };
    const random = mulberry32(7);
    for (let i = 0; i < 200; i++) {
      const { viewport, columnWidth } = coldAlignedViewport(header, 2000, random);
      const level = header.levels[viewport.aligned.level];
      expect(level.records).toBeGreaterThanOrEqual(2000);
      expect(viewport.aligned.firstBucket + 2000).toBeLessThanOrEqual(level.records);
      expect(viewport.aligned.firstBucket).toBeGreaterThanOrEqual(0);
      expect(columnWidth).toBe(level.bucket);
    }
  });

  it("skips the aligned viewport, with the reason, when no level is wide enough", () => {
    // 100,000 points: the finest level has 1,563 records, fewer than 2,000.
    const choice = coldAlignedViewport({ levels: levels(100_000) }, 2000, mulberry32(1));
    expect(choice.viewport).toBeUndefined();
    expect(choice.skipped).toMatch(/2000 records \(the largest has 1563\)/);
    expect(coldAlignedViewport({ levels: [] }, 2000, mulberry32(1)).skipped).toMatch(
      /largest has 0/,
    );
  });

  it("cuts a uniform raw viewport of 64 points a column, off the sample grid", () => {
    const header = { mode: "uniform", count: 1_000_000, x: { start: 100, step: 0.5 } };
    const random = mulberry32(3);
    for (let i = 0; i < 100; i++) {
      const { viewport, points } = coldRawViewport(header, 2000, random);
      expect(points).toBe(128_000);
      const first = (viewport.xMin - 100) / 0.5;
      expect(first % 1).toBe(0.5);
      expect((viewport.xMax - viewport.xMin) / 0.5).toBe(128_000);
      expect(first).toBeGreaterThan(0);
      expect(first + 128_000).toBeLessThan(1_000_000);
    }
  });

  it("skips the raw viewport of a file with fewer points than it reads", () => {
    const header = { mode: "uniform", count: 100_000, x: { start: 0, step: 1 } };
    expect(coldRawViewport(header, 2000, mulberry32(1)).skipped).toMatch(/100000 points/);
  });

  /** Points with x in [lo, hi), as the reader counts a viewport. */
  const held = (x, { xMin, xMax }) => x.filter((value) => value >= xMin && value < xMax).length;

  it("cuts an explicit raw viewport by sample count, not by a share of x", () => {
    // x[i] = i: half the range by share would hold 64,000 points, not 128,000.
    const x = Array.from({ length: 1_000_000 }, (_, i) => i);
    const header = { mode: "explicit", count: x.length };
    const random = mulberry32(5);
    for (let i = 0; i < 20; i++) {
      const { viewport, points } = coldRawViewport(header, 2000, random, (index) => x[index]);
      expect(points).toBe(128_000);
      expect(viewport.xMax - viewport.xMin).toBe(128_000);
    }
    // Irregular spacing: the count is still what was asked for.
    const uneven = x.map((i) => i ** 3);
    const { viewport, points } = coldRawViewport(header, 2000, mulberry32(9), (i) => uneven[i]);
    expect(points).toBe(128_000);
    expect(held(uneven, viewport)).toBe(128_000);
  });

  it("never holds more than 64 points a column where x values repeat", () => {
    // Runs of 1,000 equal x values.
    const x = Array.from({ length: 600_000 }, (_, i) => Math.floor(i / 1000));
    const header = { mode: "explicit", count: x.length };
    const random = mulberry32(11);
    for (let i = 0; i < 20; i++) {
      const { viewport, points } = coldRawViewport(header, 2000, random, (index) => x[index]);
      expect(held(x, viewport)).toBe(points);
      expect(points).toBeLessThanOrEqual(128_000);
      expect(points).toBeGreaterThanOrEqual(127_000);
    }
  });

  it("reports the documented count beside a window that repeated x made smaller", () => {
    // Runs of 48,000 equal x values: a window can only hold 96,000 points.
    const x = Array.from({ length: 960_000 }, (_, i) => Math.floor(i / 48_000));
    const header = { mode: "explicit", count: x.length };
    const choice = coldRawViewport(header, 2000, mulberry32(3), (index) => x[index]);
    expect(choice.points).toBe(96_000);
    expect(held(x, choice.viewport)).toBe(96_000);
    expect(choice.documented).toBe(128_000);
    // A full window says the same count twice.
    const uniform = { mode: "uniform", count: 1_000_000, x: { start: 0, step: 1 } };
    const full = coldRawViewport(uniform, 2000, mulberry32(3));
    expect(full.points).toBe(128_000);
    expect(full.documented).toBe(128_000);
  });

  it("skips an explicit file whose samples all share one x", () => {
    const header = { mode: "explicit", count: 500_000 };
    const choice = coldRawViewport(header, 2000, mulberry32(1), () => 42);
    expect(choice.skipped).toMatch(/share one x/);
  });
});

describe("dataLabel", () => {
  it("labels recordings, generated data and files that do not say", () => {
    expect(dataLabel({ kind: "recording" })).toBe("real recording");
    expect(dataLabel({ kind: "generated" })).toBe("generated");
    expect(dataLabel({})).toMatch(/^unknown/);
    expect(dataLabel(undefined)).toMatch(/^unknown/);
    expect(dataLabel(null)).toMatch(/^unknown/);
  });
});

describe("readExactly", () => {
  it("keeps reading when a read returns fewer bytes than asked for", async () => {
    const data = Uint8Array.from({ length: 40 }, (_, index) => index);
    const calls = [];
    // A handle that hands out at most seven bytes at a time.
    const handle = {
      async read(buffer, offset, length, position) {
        calls.push([offset, length, position]);
        const bytesRead = Math.min(7, length, data.length - position);
        buffer.set(data.subarray(position, position + bytesRead), offset);
        return { bytesRead };
      },
    };
    const buffer = new Uint8Array(32).fill(255);
    await readExactly(handle, buffer, 24, 8);
    expect([...buffer.subarray(0, 24)]).toEqual([...data.subarray(8, 32)]);
    expect([...buffer.subarray(24)]).toEqual(Array.from({ length: 8 }, () => 255));
    expect(calls).toEqual([
      [0, 24, 8],
      [7, 17, 15],
      [14, 10, 22],
      [21, 3, 29],
    ]);
  });

  it("fails on a file that ends before the bytes that were due", async () => {
    const folder = mkdtempSync(join(tmpdir(), "vzc-measure-"));
    const path = join(folder, "short.i32");
    writeFileSync(path, new Uint8Array(new Int32Array([100, 101]).buffer));
    const handle = await open(path, "r");
    try {
      const buffer = new Uint8Array(16);
      await expect(readExactly(handle, buffer, 16, 0)).rejects.toThrow(
        /ends at byte 8: 16 bytes were due from byte 0/,
      );
      // The same file read in full is fine.
      await readExactly(handle, buffer, 8, 0);
      expect([...new Int32Array(buffer.buffer, 0, 2)]).toEqual([100, 101]);
    } finally {
      await handle.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
