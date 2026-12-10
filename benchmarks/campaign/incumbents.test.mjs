import { describe, expect, it } from "vitest";
import { statsCore } from "../../packages/aggregate/src/cores.ts";
import { bin1dCore } from "../../packages/bin/src/cores.ts";
import { lttbCore } from "../../packages/downsample/src/cores.ts";
import { buildQuadtreeCore, queryRangeCore } from "../../packages/spatial/src/cores.ts";
import {
  CALL_LADDER,
  DOMAIN,
  INCUMBENT_SIZES,
  REFERENCE_ARM,
  assertExactSequence,
  assertWithinRelative,
  buildOperations,
  calibrateCalls,
  makeScatter,
  makeUniform,
  measureOperationCell,
  rotate,
} from "./incumbents.mjs";
import { SEED } from "./protocol.mjs";

const cores = { lttbCore, bin1dCore, statsCore, buildQuadtreeCore, queryRangeCore };
const SMALL_N = 5000;

describe("incumbent configuration", () => {
  it("pins the published sizes and reference arm", () => {
    expect(INCUMBENT_SIZES).toEqual([100_000, 1_000_000]);
    expect(REFERENCE_ARM).toBe("vizcrush_js");
  });
});

describe("seeded inputs", () => {
  it("makeUniform is deterministic and stays inside the domain", () => {
    const first = makeUniform(256, SEED);
    expect([...makeUniform(256, SEED)]).toEqual([...first]);
    for (const value of first) {
      expect(value).toBeGreaterThanOrEqual(DOMAIN[0]);
      expect(value).toBeLessThan(DOMAIN[1]);
    }
  });

  it("makeScatter is deterministic", () => {
    const first = makeScatter(128, SEED);
    const second = makeScatter(128, SEED);
    expect([...second.x]).toEqual([...first.x]);
    expect([...second.y]).toEqual([...first.y]);
  });
});

describe("equivalence gates", () => {
  it("assertExactSequence accepts identical sequences", () => {
    expect(assertExactSequence([1, 2, 3], Float64Array.of(1, 2, 3), "same")).toBe(0);
  });

  it("assertExactSequence throws on a length mismatch", () => {
    expect(() => assertExactSequence([1, 2], [1, 2, 3], "length")).toThrow(/lengths differ/);
  });

  it("assertExactSequence throws on any element difference", () => {
    expect(() => assertExactSequence([1, 2], [1, 2 + 1e-12], "element")).toThrow(/outputs differ/);
  });

  it("assertExactSequence throws on a non-finite value", () => {
    expect(() => assertExactSequence([1, Number.NaN], [1, 2], "nan")).toThrow(/non-finite/);
  });

  it("assertWithinRelative returns the largest relative difference inside tolerance", () => {
    const rel = assertWithinRelative({ mean: 100 }, { mean: 100.000001 }, ["mean"], 1e-6, "ok");
    expect(rel).toBeGreaterThan(0);
    expect(rel).toBeLessThanOrEqual(1e-6);
  });

  it("assertWithinRelative throws outside tolerance and on non-finite fields", () => {
    expect(() => assertWithinRelative({ mean: 100 }, { mean: 101 }, ["mean"], 1e-6, "far")).toThrow(
      /differs by/,
    );
    expect(() =>
      assertWithinRelative({ mean: 1 }, { mean: Number.NaN }, ["mean"], 1e-6, "nan"),
    ).toThrow(/not finite/);
  });
});

describe("arm scheduling", () => {
  it("rotate shifts left and wraps", () => {
    expect(rotate(["a", "b", "c"], 0)).toEqual(["a", "b", "c"]);
    expect(rotate(["a", "b", "c"], 1)).toEqual(["b", "c", "a"]);
    expect(rotate(["a", "b", "c"], 4)).toEqual(["b", "c", "a"]);
    expect(rotate([], 3)).toEqual([]);
  });

  it("calibrateCalls returns a rung of the ladder", () => {
    let sink = 0;
    const calls = calibrateCalls(
      () => {
        sink += 1;
        return sink;
      },
      { minBlockMs: 0 },
    );
    expect(CALL_LADDER).toContain(calls);
  });
});

describe("operations against the shipped JS cores", () => {
  const operations = buildOperations({ cores });

  it("covers the five published operations", () => {
    expect(operations.map((operation) => operation.id)).toEqual([
      "lttb",
      "histogram",
      "stats",
      "spatial_build",
      "spatial_range",
    ]);
  });

  it.each(operations.map((operation) => [operation.id, operation]))(
    "%s: every incumbent passes the equivalence gate and is measured",
    (_id, operation) => {
      const cell = measureOperationCell(operation, SMALL_N, {
        reps: 1,
        warmups: 0,
        minBlockMs: 0,
      });
      expect(cell.gate).toBeTruthy();
      expect(Object.keys(cell.arms)).toContain(REFERENCE_ARM);
      expect(Object.keys(cell.arms).length).toBeGreaterThan(1);
      for (const arm of Object.values(cell.arms)) {
        expect(arm.samples).toHaveLength(1);
        expect(Number.isFinite(arm.samples[0])).toBe(true);
      }
    },
  );
});
