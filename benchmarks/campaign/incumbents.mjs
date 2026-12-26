// Incumbent arms of the campaign: the vizcrush kernels beside the npm packages
// a reader would otherwise reach for, measured with the campaign's protocol
// (protocol.mjs) instead of a one-shot stopwatch.
//
// Four rules keep the comparison honest, and each is enforced here rather than
// asserted in prose:
//
//   Same work.       An equivalence gate runs before any timing. The incumbent's
//                    output must match the vizcrush JS core — exactly where the
//                    algorithms are deterministic, within a stated relative
//                    tolerance where summation order legitimately differs. A
//                    violation throws, so no number is produced.
//   Preferred input. Each library is timed on the input shape it is designed
//                    for (typed arrays for vizcrush and kdbush, arrays of
//                    objects or numbers for the rest), built OUTSIDE the timed
//                    region. The cost of building that shape from typed arrays
//                    is measured separately as a conversion, never folded in.
//   Consumed output. Every timed callback returns a scalar derived from its
//                    result, which the protocol folds into the benchmark sink.
//   The real code.   The vizcrush arms call the shipped cores, not an inline
//                    re-implementation of them.
//
// This module is Node-only (it imports the incumbents); the browser harness
// never loads it.

import { bin as d3Bin } from "d3-array";
import downsample from "downsample";
import KDBush from "kdbush";
import RBush from "rbush";
import {
  max as ssMax,
  mean as ssMean,
  min as ssMin,
  sampleStandardDeviation as ssSampleStdDev,
} from "simple-statistics";
import {
  REPS,
  SEED,
  THRESHOLD,
  WARMUPS,
  assertParity,
  checksumInterleaved,
  checksumSplit,
  makeSeries,
  measure,
  mulberry32,
  timeBlock,
} from "./protocol.mjs";

/** Input sizes measured for every operation. */
export const INCUMBENT_SIZES = [100_000, 1_000_000];

/** Histogram bin count and domain; uniform data is drawn from the same domain. */
export const HISTOGRAM_BINS = 50;
export const DOMAIN = [0, 1000];

/** Range-query viewport: the central 1% of the scatter domain's area. */
export const VIEWPORT = { xMin: 450, xMax: 550, yMin: 450, yMax: 550 };

/** Relative tolerance for the floating-point statistics gate. */
export const STATS_RELATIVE_TOLERANCE = 1e-9;

/** The arm every incumbent is gated against and compared with. */
export const REFERENCE_ARM = "vizcrush_js";

/**
 * Calls-per-block candidates. The arms differ in speed by orders of magnitude,
 * so one hand-picked count per size cannot keep every block long enough to
 * time. Each arm takes the smallest rung whose block reaches the target, and
 * the count used is recorded with its samples.
 */
export const CALL_LADDER = [
  1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000, 20_000, 50_000, 100_000,
];

/** Block duration the calibration aims for. */
export const MIN_BLOCK_MS = 100;

/** Seeded uniform values in `DOMAIN`. */
export function makeUniform(n, seed) {
  const random = mulberry32(seed);
  const data = new Float64Array(n);
  const [lo, hi] = DOMAIN;
  for (let i = 0; i < n; i += 1) data[i] = lo + random() * (hi - lo);
  return data;
}

/** Seeded uniform scatter over `DOMAIN` x `DOMAIN`. */
export function makeScatter(n, seed) {
  const random = mulberry32(seed);
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  const [lo, hi] = DOMAIN;
  for (let i = 0; i < n; i += 1) {
    x[i] = lo + random() * (hi - lo);
    y[i] = lo + random() * (hi - lo);
  }
  return { x, y };
}

/**
 * Exact-equality gate over two numeric sequences. Throws on a length or
 * element mismatch or a non-finite value; returns the recorded maxAbsDiff (0).
 */
export function assertExactSequence(reference, candidate, context) {
  if (reference.length !== candidate.length) {
    throw new Error(
      `equivalence gate (${context}): lengths differ: ${reference.length} vs ${candidate.length}`,
    );
  }
  let maxAbsDiff = 0;
  for (let i = 0; i < reference.length; i += 1) {
    maxAbsDiff = Math.max(maxAbsDiff, Math.abs(reference[i] - candidate[i]));
  }
  if (!Number.isFinite(maxAbsDiff)) {
    throw new Error(`equivalence gate (${context}): non-finite difference`);
  }
  if (maxAbsDiff !== 0) {
    throw new Error(`equivalence gate (${context}): outputs differ (maxAbsDiff=${maxAbsDiff})`);
  }
  return maxAbsDiff;
}

/**
 * Relative-tolerance gate over named scalar fields. Throws when any field
 * differs by more than `tolerance` relative to the reference; returns the
 * largest relative difference observed.
 */
export function assertWithinRelative(reference, candidate, keys, tolerance, context) {
  let maxRelDiff = 0;
  for (const key of keys) {
    const expected = reference[key];
    const actual = candidate[key];
    if (!Number.isFinite(expected) || !Number.isFinite(actual)) {
      throw new Error(`equivalence gate (${context}): ${key} is not finite`);
    }
    const scale = Math.abs(expected);
    const rel = scale === 0 ? Math.abs(actual) : Math.abs(actual - expected) / scale;
    maxRelDiff = Math.max(maxRelDiff, rel);
    if (rel > tolerance) {
      throw new Error(
        `equivalence gate (${context}): ${key} differs by ${rel} relative (tolerance ${tolerance})`,
      );
    }
  }
  return maxRelDiff;
}

const exact = (maxAbsDiff) => ({ kind: "exact", maxAbsDiff });
const relative = (maxRelDiff) => ({
  kind: "relative",
  maxRelDiff,
  tolerance: STATS_RELATIVE_TOLERANCE,
});

const ascending = (indices) => Array.from(indices).sort((a, b) => a - b);

function sumIndices(indices) {
  let sum = 0;
  for (let i = 0; i < indices.length; i += 1) sum += indices[i];
  return sum;
}

function lttbOperation({ cores, wasm }) {
  return {
    id: "lttb",
    title: `LTTB downsample to ${THRESHOLD} points`,
    prepare(n) {
      const { x, y } = makeSeries(n, SEED);
      const toPoints = () => Array.from({ length: n }, (_, i) => ({ x: x[i], y: y[i] }));
      const points = toPoints();
      const checksumPoints = (out) => {
        let checksum = 0;
        for (let i = 0; i < out.length; i += 1) checksum += out[i].x * 0.5 + out[i].y;
        return checksum;
      };
      const arms = [
        {
          id: REFERENCE_ARM,
          run: () => checksumSplit(cores.lttbCore(x, y, THRESHOLD)),
        },
        { id: "downsample", run: () => checksumPoints(downsample.LTTB(points, THRESHOLD)) },
      ];
      if (wasm) {
        arms.push({
          id: "vizcrush_wasm",
          run: () => checksumInterleaved(wasm.lttb(x, y, THRESHOLD)),
        });
      }
      return {
        arms,
        conversions: [
          {
            id: "downsample",
            run: () => {
              const built = toPoints();
              return built.length + built[n - 1].y;
            },
          },
        ],
        gate() {
          const reference = cores.lttbCore(x, y, THRESHOLD);
          const theirs = downsample.LTTB(points, THRESHOLD);
          const interleaved = new Float64Array(theirs.length * 2);
          for (let i = 0; i < theirs.length; i += 1) {
            interleaved[i * 2] = theirs[i].x;
            interleaved[i * 2 + 1] = theirs[i].y;
          }
          const comparisons = {
            downsample: exact(assertParity(interleaved, reference, `lttb downsample n=${n}`)),
          };
          if (wasm) {
            comparisons.vizcrush_wasm = exact(
              assertParity(wasm.lttb(x, y, THRESHOLD), reference, `lttb wasm n=${n}`),
            );
          }
          return { outputLength: reference.x.length, comparisons };
        },
      };
    },
  };
}

function histogramOperation({ cores, wasm }) {
  const [lo, hi] = DOMAIN;
  const width = (hi - lo) / HISTOGRAM_BINS;
  // Explicit interior edges: d3's `thresholds(count)` picks "nice" ticks and
  // would not produce the same bins, which the gate would (rightly) reject.
  const thresholds = Array.from({ length: HISTOGRAM_BINS - 1 }, (_, i) => lo + (i + 1) * width);
  const binner = d3Bin().domain(DOMAIN).thresholds(thresholds);
  const weighted = (count, i) => count * (i + 1);

  return {
    id: "histogram",
    title: `1D histogram, ${HISTOGRAM_BINS} bins`,
    prepare(n) {
      const data = makeUniform(n, SEED + 1);
      const array = Array.from(data);
      const arms = [
        {
          id: REFERENCE_ARM,
          run: () => {
            const { counts } = cores.bin1dCore(data, HISTOGRAM_BINS, DOMAIN);
            let checksum = 0;
            for (let i = 0; i < counts.length; i += 1) checksum += weighted(counts[i], i);
            return checksum;
          },
        },
        {
          id: "d3_array",
          run: () => {
            const bins = binner(array);
            let checksum = 0;
            for (let i = 0; i < bins.length; i += 1) checksum += weighted(bins[i].length, i);
            return checksum;
          },
        },
      ];
      if (wasm) {
        arms.push({
          id: "vizcrush_wasm",
          run: () => {
            const raw = wasm.histogram(data, HISTOGRAM_BINS, lo, hi);
            let checksum = 0;
            for (let i = 0; i < HISTOGRAM_BINS; i += 1) checksum += weighted(raw[i], i);
            return checksum;
          },
        });
      }
      return {
        arms,
        conversions: [
          {
            id: "d3_array",
            run: () => {
              const built = Array.from(data);
              return built.length + built[n - 1];
            },
          },
        ],
        gate() {
          const reference = cores.bin1dCore(data, HISTOGRAM_BINS, DOMAIN).counts;
          const comparisons = {
            d3_array: exact(
              assertExactSequence(
                reference,
                binner(array).map((bin) => bin.length),
                `histogram d3-array n=${n}`,
              ),
            ),
          };
          if (wasm) {
            comparisons.vizcrush_wasm = exact(
              assertExactSequence(
                reference,
                wasm.histogram(data, HISTOGRAM_BINS, lo, hi).slice(0, HISTOGRAM_BINS),
                `histogram wasm n=${n}`,
              ),
            );
          }
          return { outputLength: reference.length, comparisons };
        },
      };
    },
  };
}

const STATS_KEYS = ["min", "max", "mean", "stdDev"];

function statsOperation({ cores, wasm }) {
  // simple-statistics has no single-pass summary; these four calls are how its
  // API answers the question. `sampleStandardDeviation` matches the n-1
  // denominator the vizcrush core uses.
  const theirs = (array) => ({
    min: ssMin(array),
    max: ssMax(array),
    mean: ssMean(array),
    stdDev: ssSampleStdDev(array),
  });
  const fromWasm = (raw) => ({ min: raw[1], max: raw[2], mean: raw[3], stdDev: raw[4] });
  const checksum = (stats) => stats.min + stats.max + stats.mean + stats.stdDev;

  return {
    id: "stats",
    title: "Summary statistics (min, max, mean, sample std dev)",
    prepare(n) {
      const data = makeUniform(n, SEED + 1);
      const array = Array.from(data);
      const arms = [
        { id: REFERENCE_ARM, run: () => checksum(cores.statsCore(data)) },
        { id: "simple_statistics", run: () => checksum(theirs(array)) },
      ];
      if (wasm) {
        arms.push({ id: "vizcrush_wasm", run: () => checksum(fromWasm(wasm.compute_stats(data))) });
      }
      return {
        arms,
        conversions: [
          {
            id: "simple_statistics",
            run: () => {
              const built = Array.from(data);
              return built.length + built[n - 1];
            },
          },
        ],
        gate() {
          const reference = cores.statsCore(data);
          const within = (candidate, label) =>
            relative(
              assertWithinRelative(
                reference,
                candidate,
                STATS_KEYS,
                STATS_RELATIVE_TOLERANCE,
                `stats ${label} n=${n}`,
              ),
            );
          const comparisons = { simple_statistics: within(theirs(array), "simple-statistics") };
          if (wasm) {
            comparisons.vizcrush_wasm = within(fromWasm(wasm.compute_stats(data)), "wasm");
          }
          return { outputLength: STATS_KEYS.length, comparisons };
        },
      };
    },
  };
}

/** Index builders shared by the two spatial operations. */
function spatialFixture(cores, n) {
  const { x, y } = makeScatter(n, SEED + 2);
  const toItems = () =>
    Array.from({ length: n }, (_, i) => ({ minX: x[i], minY: y[i], maxX: x[i], maxY: y[i], i }));
  const items = toItems();
  const buildQuadtree = () => cores.buildQuadtreeCore(x, y);
  const buildRbush = () => {
    const tree = new RBush();
    tree.load(items);
    return tree;
  };
  const buildKdbush = () => {
    const index = new KDBush(n, 64, Float64Array);
    for (let i = 0; i < n; i += 1) index.add(x[i], y[i]);
    index.finish();
    return index;
  };
  const { xMin, xMax, yMin, yMax } = VIEWPORT;
  const queryQuadtree = (tree) => cores.queryRangeCore(tree, VIEWPORT);
  const queryRbush = (tree) => tree.search({ minX: xMin, minY: yMin, maxX: xMax, maxY: yMax });
  const queryKdbush = (index) => index.range(xMin, yMin, xMax, yMax);

  /** Every index must return the same point set for the viewport. */
  const gate = () => {
    const reference = ascending(queryQuadtree(buildQuadtree()));
    return {
      outputLength: reference.length,
      comparisons: {
        rbush: exact(
          assertExactSequence(
            reference,
            ascending(queryRbush(buildRbush()).map((item) => item.i)),
            `range rbush n=${n}`,
          ),
        ),
        kdbush: exact(
          assertExactSequence(
            reference,
            ascending(queryKdbush(buildKdbush())),
            `range kdbush n=${n}`,
          ),
        ),
      },
    };
  };

  return {
    n,
    toItems,
    buildQuadtree,
    buildRbush,
    buildKdbush,
    queryQuadtree,
    queryRbush,
    queryKdbush,
    gate,
  };
}

function spatialBuildOperation({ cores }) {
  return {
    id: "spatial_build",
    title: "Spatial index build (2D points)",
    prepare(n) {
      const fixture = spatialFixture(cores, n);
      return {
        // A built index is an escaping allocation graph, not a value that can
        // be checksummed without timing a traversal too. Each arm reads a token
        // that depends on the finished structure; the gate proves the index it
        // builds answers queries correctly.
        arms: [
          {
            id: REFERENCE_ARM,
            run: () => {
              const tree = fixture.buildQuadtree();
              return tree.pointCount + tree.bounds.xMin;
            },
          },
          { id: "rbush", run: () => fixture.buildRbush().toJSON().height },
          {
            id: "kdbush",
            run: () => {
              const index = fixture.buildKdbush();
              return index.ids[0] + index.coords[0];
            },
          },
        ],
        conversions: [
          {
            id: "rbush",
            run: () => {
              const built = fixture.toItems();
              return built.length + built[n - 1].minX;
            },
          },
        ],
        gate: fixture.gate,
      };
    },
  };
}

function spatialRangeOperation({ cores }) {
  return {
    id: "spatial_range",
    title: "Range query, 1% viewport, prebuilt index",
    prepare(n) {
      const fixture = spatialFixture(cores, n);
      const quadtree = fixture.buildQuadtree();
      const rbush = fixture.buildRbush();
      const kdbush = fixture.buildKdbush();
      return {
        arms: [
          { id: REFERENCE_ARM, run: () => sumIndices(fixture.queryQuadtree(quadtree)) },
          {
            id: "rbush",
            run: () => {
              const found = fixture.queryRbush(rbush);
              let sum = 0;
              for (let i = 0; i < found.length; i += 1) sum += found[i].i;
              return sum;
            },
          },
          { id: "kdbush", run: () => sumIndices(fixture.queryKdbush(kdbush)) },
        ],
        conversions: [],
        gate: fixture.gate,
      };
    },
  };
}

/**
 * The measured operations. `cores` are the vizcrush JS cores (injected so the
 * runner uses the built `dist/` and the tests use source). `wasm`, when given,
 * adds a `vizcrush_wasm` arm to the three flat kernels; the spatial WASM path
 * returns an opaque handle rather than a result and is not measured here.
 */
export function buildOperations({ cores, wasm = null }) {
  const libs = { cores, wasm };
  return [
    lttbOperation(libs),
    histogramOperation(libs),
    statsOperation(libs),
    spatialBuildOperation(libs),
    spatialRangeOperation(libs),
  ];
}

/** Smallest ladder rung whose single block lasts at least `minBlockMs`. */
export function calibrateCalls(fn, { minBlockMs = MIN_BLOCK_MS } = {}) {
  for (const calls of CALL_LADDER) {
    if (timeBlock(fn, calls) * calls >= minBlockMs) return calls;
  }
  return CALL_LADDER.at(-1);
}

/** `items` rotated left by `by`, so a different arm leads each session. */
export function rotate(items, by) {
  if (items.length === 0) return [];
  const shift = ((by % items.length) + items.length) % items.length;
  return [...items.slice(shift), ...items.slice(0, shift)];
}

function measureArms(arms, { reps, warmups, minBlockMs }) {
  const measured = {};
  for (const arm of arms) {
    const calls = calibrateCalls(arm.run, { minBlockMs });
    measured[arm.id] = { calls, samples: measure(arm.run, { calls, reps, warmups }) };
  }
  return measured;
}

/**
 * Gate, then measure, one (operation, size) cell. The gate runs first and
 * throws on any disagreement, so a cell either has verified-equivalent arms or
 * no numbers at all. `rotation` rotates arm order so that across sessions no
 * arm always runs first (or last) in a warm process.
 */
export function measureOperationCell(
  operation,
  n,
  { reps = REPS, warmups = WARMUPS, rotation = 0, minBlockMs = MIN_BLOCK_MS } = {},
) {
  const prepared = operation.prepare(n);
  const gate = prepared.gate();
  const order = rotate(prepared.arms, rotation);
  const options = { reps, warmups, minBlockMs };
  return {
    op: operation.id,
    n,
    gate,
    armOrder: order.map((arm) => arm.id),
    arms: measureArms(order, options),
    conversions: measureArms(prepared.conversions, options),
  };
}
