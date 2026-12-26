// Times TimeSeriesSession.view with and without the opt-in min/max index.
//
//   pnpm --filter @vizcrush/core build && pnpm --filter @vizcrush/downsample build
//   node benchmarks/pyramid/session-index.bench.mjs [points] [walk|ticks] [compile runs]
//
// Every timed call asks for a viewport the session has not answered before: a
// different seeded window of the same span each time, and the same windows in
// the same order for both sessions. The one span that has a single window, all
// points, is timed after reading a buffer larger than the processor's cache,
// so that it too starts from memory nobody has just read. Each session runs
// its own loop, after both have answered enough other windows of every span
// for the engine to have compiled their code, and the table gives the median
// and the 95th percentile of both and the ratio of the medians.
//
// The data is generated, so the numbers describe scale, not any real
// recording: `walk` is a seeded random walk on x = 0, 1, 2, ... and `ticks`
// puts the same kind of walk on irregular x with many repeated values. The
// baseline is asked for the JS backend so that the WASM boundary copy is not
// counted against it. Needs about 70 bytes of memory per point while loading.

import { cpus, loadavg } from "node:os";
import { TimeSeriesSession } from "../../packages/downsample/dist/session.js";

const POINTS = Number(process.argv[2] ?? 20_000_000);
const DATA = process.argv[3] ?? "walk";
const WIDTH_CSS_PIXELS = 2_000;
const COMPILE_RUNS = Number(process.argv[4] ?? 40);
const WARM_UPS = 5;
const SAMPLES = 30;
const APPEND_POINTS = 10_000;
const CACHE_FLUSH_BYTES = 96 * 1024 * 1024;

if (!Number.isSafeInteger(POINTS) || POINTS < APPEND_POINTS) {
  throw new RangeError(`points must be an integer of at least ${APPEND_POINTS}`);
}
if (DATA !== "walk" && DATA !== "ticks") {
  throw new RangeError("data must be walk or ticks");
}
if (!Number.isSafeInteger(COMPILE_RUNS) || COMPILE_RUNS < 0) {
  throw new RangeError("compile runs must be a nonnegative integer");
}

function generator(seed) {
  return () => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return seed / 4_294_967_296;
  };
}

const random = generator(7);

/** The next `length` points of the series, which continue from `after`. */
function series(length, after) {
  const x = new Float64Array(length);
  const y = new Float64Array(length);
  let time = after.x;
  let value = after.y;
  for (let index = 0; index < length; index += 1) {
    value += random() - 0.5;
    if (DATA === "walk") {
      time += 1;
      y[index] = value;
    } else {
      // Bursts on one timestamp, short gaps, and now and then a long one.
      const kind = random();
      if (kind >= 0.999) time += Math.floor(random() * 100_000);
      else if (kind >= 0.9) time += Math.floor(random() * 200);
      else if (kind >= 0.35) time += Math.floor(random() * 3);
      y[index] = Math.round(value * 4) / 4;
    }
    x[index] = time;
  }
  after.x = time;
  after.y = value;
  return { x, y };
}

function summary(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return {
    medianMs: sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
    minMs: sorted[0],
    maxMs: sorted[sorted.length - 1],
  };
}

// Every page of the buffer is written once, here, outside any timed call. A
// typed array that was never written is backed by one shared page of zeros on
// Linux, and reading it would pass over 4 KiB of memory again and again
// instead of pushing 96 MiB through the caches.
const FLUSH_PAGE_VALUES = 4096 / 8;
const flushBuffer = new Float64Array(CACHE_FLUSH_BYTES / 8);
for (let index = 0; index < flushBuffer.length; index += FLUSH_PAGE_VALUES) flushBuffer[index] = 1;
let flushed = 0;
function flushCaches() {
  let sum = 0;
  for (let index = 0; index < flushBuffer.length; index += 1) sum += flushBuffer[index];
  flushed += sum;
}

/** Time one call per request, after the warm-up requests. */
async function timeViews(session, requests, options, flushFirst) {
  const samples = [];
  let result;
  for (let run = 0; run < requests.length; run += 1) {
    if (flushFirst) flushCaches();
    const started = performance.now();
    result = await session.view(requests[run], options);
    const elapsed = performance.now() - started;
    if (run >= WARM_UPS) samples.push(elapsed);
  }
  return { ...summary(samples), result };
}

const options = {
  capacity: POINTS,
  maxOutputPoints: 8_000,
  pointsPerPixel: 4,
  maxIngestionBatchPoints: APPEND_POINTS,
};
const loadAverageAtStart = loadavg()[0];
const indexed = new TimeSeriesSession({ ...options, index: true });
const plain = new TimeSeriesSession(options);
const tail = { x: -1, y: 0 };
const source = series(POINTS, tail);
indexed.load(source.x, source.y);
plain.load(source.x, source.y);

const spans = [10_000, 100_000, 1_000_000, 10_000_000, POINTS].filter(
  (span, position, all) => span <= POINTS && all.indexOf(span) === position,
);
const windowRandom = generator(20_260_101);
// A window is `span` consecutive points; its viewport runs from the first
// one's x to the last one's, so equal x at either end can add a few more.
function windows(span, count) {
  const requests = [];
  for (let run = 0; run < count; run += 1) {
    const first = Math.floor(windowRandom() * (POINTS - span + 1));
    requests.push({
      xMin: source.x[first],
      xMax: source.x[first + span - 1],
      widthCssPixels: WIDTH_CSS_PIXELS,
    });
  }
  return requests;
}

// Which viewports each session has been asked for, by their x range. A window
// is fresh for a session the first time only; with few places a window can be
// (10,001 points and a span of 10,000 have two) the draws repeat.
const asked = new Map([
  [indexed, new Set()],
  [plain, new Set()],
]);
const domain = (request) => `${request.xMin}:${request.xMax}`;
/** Note the requests as asked of `session`; how many from `from` on were not new. */
function askedBefore(session, requests, from = requests.length) {
  const seen = asked.get(session);
  let repeats = 0;
  requests.forEach((request, run) => {
    if (run >= from && seen.has(domain(request))) repeats += 1;
    seen.add(domain(request));
  });
  return repeats;
}

// Let the engine compile both sessions' code before anything is timed, on
// windows of every span that are not used again.
for (const span of spans) {
  const compile = windows(span, COMPILE_RUNS);
  askedBefore(indexed, compile);
  for (const request of compile) await indexed.view(request);
  const warm = windows(span, WARM_UPS);
  askedBefore(plain, warm);
  for (const request of warm) await plain.view(request, { backend: "js" });
}

const views = [];
for (const span of spans) {
  const requests = windows(span, WARM_UPS + SAMPLES);
  const singleWindow = span === POINTS;
  // Timed calls on a viewport the session had answered before. None, unless
  // the series is not much longer than the span.
  const timedRepeats = Math.max(
    askedBefore(indexed, requests, WARM_UPS),
    askedBefore(plain, requests, WARM_UPS),
  );
  const distinctWindows = new Set(requests.slice(WARM_UPS).map(domain)).size;
  // Windows that repeat are timed as the single window is: after a flush of
  // the caches, so that a call does not find what the same call left there.
  const repeatedWindows = singleWindow || timedRepeats > 0;
  // The same windows again and again, with whatever the last call left in
  // the caches: the best case, given next to the flushed one.
  const repeated = repeatedWindows ? await timeViews(indexed, requests, {}, false) : null;
  const withIndex = await timeViews(indexed, requests, {}, repeatedWindows);
  // A row of repeated windows times both sessions under the same condition:
  // the baseline is flushed before each call as well. The single window is
  // left as it has always been timed, flushed for the index only, which if
  // anything counts against the index.
  const baselineFlushed = repeatedWindows && !singleWindow;
  const withoutIndex = await timeViews(plain, requests, { backend: "js" }, baselineFlushed);
  if (
    withIndex.result.visiblePoints < span ||
    withIndex.result.visiblePoints !== withoutIndex.result.visiblePoints
  ) {
    throw new Error(`expected the same ${span} or more visible points from both sessions`);
  }
  views.push({
    visiblePoints: span,
    windows: singleWindow
      ? "one window, caches flushed before each indexed call, baseline calls not flushed"
      : repeatedWindows
        ? `${distinctWindows} windows repeated over ${SAMPLES} timed calls, caches flushed before each call of both sessions`
        : "fresh seeded windows",
    ...(repeatedWindows && !singleWindow
      ? { distinctWindows, timedCallsOnRepeatedWindows: timedRepeats, baselineFlushed }
      : {}),
    indexMedianMs: withIndex.medianMs,
    indexP95Ms: withIndex.p95Ms,
    indexMinMs: withIndex.minMs,
    indexMaxMs: withIndex.maxMs,
    ...(repeated
      ? { indexRepeatedMedianMs: repeated.medianMs, indexRepeatedP95Ms: repeated.p95Ms }
      : {}),
    baselineMedianMs: withoutIndex.medianMs,
    baselineP95Ms: withoutIndex.p95Ms,
    speedup: withoutIndex.medianMs / withIndex.medianMs,
    indexOutputPoints: withIndex.result.x.length,
    baselineOutputPoints: withoutIndex.result.x.length,
    indexReason: withIndex.result.reason,
    baselineReason: withoutIndex.result.reason,
  });
}

// Appends run after the views and continue the series, so both rings wrap.
const appendSamples = { indexed: [], plain: [] };
for (let run = 0; run < WARM_UPS + SAMPLES; run += 1) {
  const batch = series(APPEND_POINTS, tail);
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
  indexMs: summary(appendSamples.indexed).medianMs,
  baselineMs: summary(appendSamples.plain).medianMs,
};

const indexedBytes = indexed.state.bufferBytes;
const plainBytes = plain.state.bufferBytes;
const report = {
  benchmark: "session-index",
  data:
    DATA === "walk"
      ? "generated random walk, x = 0..points-1"
      : "generated random walk on irregular x with repeated values",
  points: POINTS,
  widthCssPixels: WIDTH_CSS_PIXELS,
  pointsPerPixel: options.pointsPerPixel,
  maxOutputPoints: options.maxOutputPoints,
  compileRuns: COMPILE_RUNS,
  warmUps: WARM_UPS,
  samples: SAMPLES,
  statistic:
    "median and 95th percentile of single calls, each on a viewport not asked for before" +
    (views.some((view) => view.distinctWindows !== undefined)
      ? " (except in the rows whose `windows` says they repeat: the series is too short for that many places)"
      : "") +
    "; speedup is the ratio of medians",
  node: process.version,
  cpu: cpus()[0]?.model ?? "unknown",
  loadAverage1m: { atStart: loadAverageAtStart, atEnd: loadavg()[0] },
  views,
  append,
  memory: {
    indexCapacityBytes: indexedBytes.indexCapacityBytes,
    indexBytesPerPoint: indexedBytes.indexCapacityBytes / POINTS,
    indexedTotalAccountedCapacityBytes: indexedBytes.totalAccountedCapacityBytes,
    baselineTotalAccountedCapacityBytes: plainBytes.totalAccountedCapacityBytes,
  },
  checksum: flushed,
};

/** Rows whose windows could not all be fresh: too few places for the span. */
const repeatedRows = views.filter((view) => view.distinctWindows !== undefined);

function row(cells, widths) {
  return cells.map((cell, position) => String(cell).padStart(widths[position])).join("  ");
}

const widths = [14, 12, 10, 13, 12, 8, 10, 13];
console.log(
  `TimeSeriesSession.view, ${POINTS.toLocaleString("en-US")} generated points (${DATA}), ` +
    `${WIDTH_CSS_PIXELS} px wide, ${SAMPLES} ${repeatedRows.length > 0 ? "viewports per row, fresh except where noted below" : "fresh viewports per row"} (${process.version}), ` +
    `load average ${loadAverageAtStart.toFixed(2)} at start and ${report.loadAverage1m.atEnd.toFixed(2)} at end`,
);
console.log(
  row(
    [
      "visible points",
      "index median",
      "index p95",
      "no index med.",
      "no index p95",
      "speedup",
      "index out",
      "no index out",
    ],
    widths,
  ),
);
for (const view of views) {
  console.log(
    row(
      [
        view.visiblePoints.toLocaleString("en-US"),
        `${view.indexMedianMs.toFixed(3)} ms`,
        `${view.indexP95Ms.toFixed(3)} ms`,
        `${view.baselineMedianMs.toFixed(1)} ms`,
        `${view.baselineP95Ms.toFixed(1)} ms`,
        `${view.speedup.toFixed(0)}x`,
        view.indexOutputPoints,
        view.baselineOutputPoints,
      ],
      widths,
    ),
  );
}
for (const view of repeatedRows) {
  console.log(
    `${view.visiblePoints.toLocaleString("en-US")} visible points: ${view.windows}; ` +
      `without the flush the indexed session takes ${view.indexRepeatedMedianMs.toFixed(3)} ms ` +
      `(p95 ${view.indexRepeatedP95Ms.toFixed(3)} ms)`,
  );
}
const all = views[views.length - 1];
console.log(
  "the last row has one possible window: the indexed session answers it after the caches were flushed" +
    (all.indexRepeatedMedianMs === undefined
      ? ""
      : `; asked again and again without the flush it takes ${all.indexRepeatedMedianMs.toFixed(3)} ms ` +
        `(p95 ${all.indexRepeatedP95Ms.toFixed(3)} ms)`),
);
console.log(
  `append of ${APPEND_POINTS.toLocaleString("en-US")} points: ` +
    `${append.indexMs.toFixed(3)} ms with index, ${append.baselineMs.toFixed(3)} ms without`,
);
console.log(
  `index memory: ${(indexedBytes.indexCapacityBytes / 1e6).toFixed(1)} MB, ` +
    `${report.memory.indexBytesPerPoint.toFixed(3)} bytes per point`,
);
console.log(JSON.stringify(report, null, 2));
