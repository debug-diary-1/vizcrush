// Times TimeSeriesSession.view with and without the opt-in min/max index.
//
//   pnpm --filter @vizcrush/core build && pnpm --filter @vizcrush/downsample build
//   node benchmarks/pyramid/session-index.bench.mjs [points]
//
// The data is generated (a seeded random walk on x = 0, 1, 2, ...), so the
// numbers describe scale, not any real recording. The baseline is asked for
// the JS backend so that the WASM boundary copy is not counted against it.
// Needs about 70 bytes of memory per point while loading.

import { cpus } from "node:os";
import { TimeSeriesSession } from "../../packages/downsample/dist/session.js";

const POINTS = Number(process.argv[2] ?? 20_000_000);
const WIDTH_CSS_PIXELS = 2_000;
const WARM_UPS = 3;
const SAMPLES = 15;
const APPEND_POINTS = 10_000;

if (!Number.isSafeInteger(POINTS) || POINTS < APPEND_POINTS) {
  throw new RangeError(`points must be an integer of at least ${APPEND_POINTS}`);
}

let seed = 7;
function random() {
  seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
  return seed / 4_294_967_296;
}

function randomWalk(length, startX, startY) {
  const x = new Float64Array(length);
  const y = new Float64Array(length);
  let value = startY;
  for (let index = 0; index < length; index += 1) {
    value += random() - 0.5;
    x[index] = startX + index;
    y[index] = value;
  }
  return { x, y };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

async function timeView(session, request, options) {
  let result;
  const samples = [];
  for (let run = 0; run < WARM_UPS + SAMPLES; run += 1) {
    const started = performance.now();
    result = await session.view(request, options);
    const elapsed = performance.now() - started;
    if (run >= WARM_UPS) samples.push(elapsed);
  }
  return { ms: median(samples), result };
}

const options = {
  capacity: POINTS,
  maxOutputPoints: 8_000,
  pointsPerPixel: 4,
  maxIngestionBatchPoints: APPEND_POINTS,
};
const indexed = new TimeSeriesSession({ ...options, index: true });
const plain = new TimeSeriesSession(options);
{
  const source = randomWalk(POINTS, 0, 0);
  indexed.load(source.x, source.y);
  plain.load(source.x, source.y);
}

const spans = [10_000, 100_000, 1_000_000, 10_000_000, POINTS].filter(
  (span, position, all) => span <= POINTS && all.indexOf(span) === position,
);
const views = [];
for (const span of spans) {
  const xMin = Math.floor((POINTS - span) / 2);
  const request = { xMin, xMax: xMin + span - 1, widthCssPixels: WIDTH_CSS_PIXELS };
  const withIndex = await timeView(indexed, request, {});
  const withoutIndex = await timeView(plain, request, { backend: "js" });
  if (withIndex.result.visiblePoints !== span || withoutIndex.result.visiblePoints !== span) {
    throw new Error(`expected ${span} visible points`);
  }
  views.push({
    visiblePoints: span,
    indexMs: withIndex.ms,
    baselineMs: withoutIndex.ms,
    speedup: withoutIndex.ms / withIndex.ms,
    indexOutputPoints: withIndex.result.x.length,
    baselineOutputPoints: withoutIndex.result.x.length,
    indexReason: withIndex.result.reason,
    baselineReason: withoutIndex.result.reason,
  });
}

// Appends run after the views and continue the series, so both rings wrap.
const appendSamples = { indexed: [], plain: [] };
let nextX = POINTS;
for (let run = 0; run < WARM_UPS + SAMPLES; run += 1) {
  const batch = randomWalk(APPEND_POINTS, nextX, 0);
  nextX += APPEND_POINTS;
  for (const [name, session] of [
    ["indexed", indexed],
    ["plain", plain],
  ]) {
    const started = performance.now();
    session.append(batch.x, batch.y);
    const elapsed = performance.now() - started;
    if (run >= WARM_UPS) appendSamples[name].push(elapsed);
  }
}
const append = {
  points: APPEND_POINTS,
  indexMs: median(appendSamples.indexed),
  baselineMs: median(appendSamples.plain),
};

const indexedBytes = indexed.state.bufferBytes;
const plainBytes = plain.state.bufferBytes;
const report = {
  benchmark: "session-index",
  data: "generated random walk, x = 0..points-1",
  points: POINTS,
  widthCssPixels: WIDTH_CSS_PIXELS,
  pointsPerPixel: options.pointsPerPixel,
  maxOutputPoints: options.maxOutputPoints,
  warmUps: WARM_UPS,
  samples: SAMPLES,
  statistic: "median",
  node: process.version,
  cpu: cpus()[0]?.model ?? "unknown",
  views,
  append,
  memory: {
    indexCapacityBytes: indexedBytes.indexCapacityBytes,
    indexShareOfOneColumn: indexedBytes.indexCapacityBytes / (POINTS * 8),
    indexedTotalAccountedCapacityBytes: indexedBytes.totalAccountedCapacityBytes,
    baselineTotalAccountedCapacityBytes: plainBytes.totalAccountedCapacityBytes,
  },
};

function row(cells, widths) {
  return cells.map((cell, position) => String(cell).padStart(widths[position])).join("  ");
}

const widths = [14, 13, 16, 9, 10, 13];
console.log(
  `TimeSeriesSession.view, ${POINTS.toLocaleString("en-US")} generated points, ` +
    `${WIDTH_CSS_PIXELS} px wide, median of ${SAMPLES} (${process.version})`,
);
console.log(
  row(
    ["visible points", "index ms", "no index ms", "speedup", "index out", "no index out"],
    widths,
  ),
);
for (const view of views) {
  console.log(
    row(
      [
        view.visiblePoints.toLocaleString("en-US"),
        view.indexMs.toFixed(3),
        view.baselineMs.toFixed(3),
        `${view.speedup.toFixed(0)}x`,
        view.indexOutputPoints,
        view.baselineOutputPoints,
      ],
      widths,
    ),
  );
}
console.log(
  `append of ${APPEND_POINTS.toLocaleString("en-US")} points: ` +
    `${append.indexMs.toFixed(3)} ms with index, ${append.baselineMs.toFixed(3)} ms without`,
);
console.log(
  `index memory: ${(indexedBytes.indexCapacityBytes / 1e6).toFixed(1)} MB, ` +
    `${(report.memory.indexShareOfOneColumn * 100).toFixed(1)}% of one 8-byte column`,
);
console.log(JSON.stringify(report, null, 2));
