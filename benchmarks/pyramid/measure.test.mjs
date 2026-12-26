import { describe, expect, it } from "vitest";
import {
  frameClock,
  frameSummary,
  headerSummary,
  parseFlags,
  quantile,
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
