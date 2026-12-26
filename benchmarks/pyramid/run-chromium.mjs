#!/usr/bin/env node
// Measure the chart-file viewer in Chromium over a throttled link.
//
//   node benchmarks/pyramid/run-chromium.mjs --file /data/seismic-1b.vzc --name seismic-1b
//
// It builds examples/billion-points, serves the build and the file from one
// local server, limits the page's network through the DevTools protocol, and
// writes benchmarks/pyramid/results/<name>.json. README.md in this directory
// says what each number means.
//
// Flags (defaults in brackets):
//   --file <path>          the .vzc file to measure (required)
//   --name <text>          results file name [the file's base name]
//   --label <text>         free text stored in the results, e.g. "smoke run on a busy machine"
//   --mbps <n> [20]        download and upload limit, megabits per second
//   --latency-ms <n> [40]  added latency per request
//   --no-throttle          leave the network unlimited
//   --columns <n> [2000]   device-pixel columns of the chart
//   --dpr <n> [2]          device pixel ratio (the window is columns / dpr CSS pixels wide)
//   --height <n> [640]     window height in CSS pixels
//   --opens <n> [5]        cold page loads timed to the first whole-series paint
//   --steps <n> [600]      interactions in the scripted trace
//   --seed <n> [1]         seed of the trace and of the cold viewports
//   --cold <n> [12]        cold aligned and cold raw viewports measured
//   --no-prefetch          switch the viewer's idle prefetching off
//   --viewer-dist <dir>    use an existing build of the example
//   --out <path>           write the results somewhere else

import { closeSync, existsSync, mkdtempSync, openSync, readSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { chromium } from "playwright";
import { build } from "vite";
import {
  coldAlignedViewport,
  coldRawViewport,
  frameClock,
  frameSummary,
  headerSummary,
  machineInfo,
  mulberry32,
  parseFlags,
  repositoryRoot,
  summarize,
  writeResults,
} from "./measure.mjs";
import { createStaticServer } from "./serve.mjs";

const flags = parseFlags(process.argv.slice(2), {
  file: "",
  name: "",
  label: "",
  mbps: 20,
  latencyMs: 40,
  throttle: true,
  columns: 2000,
  dpr: 2,
  height: 640,
  opens: 5,
  steps: 600,
  seed: 1,
  cold: 12,
  prefetch: true,
  viewerDist: "",
  out: "",
});
if (!flags.file) throw new Error("--file <path to a .vzc file> is required");
const file = resolve(flags.file);
const fileBytes = statSync(file).size;
const name = flags.name || basename(file).replace(/\.vzc$/u, "");
const out = flags.out
  ? resolve(flags.out)
  : join(repositoryRoot, "benchmarks/pyramid/results", `${name}.json`);

// ── The viewer build ────────────────────────────────────────────────────────

let viewerDist = flags.viewerDist ? resolve(flags.viewerDist) : "";
let temporary = "";
if (!viewerDist) {
  if (!existsSync(join(repositoryRoot, "packages/chartfile/dist/index.js"))) {
    throw new Error(
      "packages/chartfile/dist is missing: run `pnpm --filter @vizcrush/chartfile build` first",
    );
  }
  temporary = mkdtempSync(join(tmpdir(), "vzc-viewer-"));
  viewerDist = temporary;
  await build({
    root: join(repositoryRoot, "examples/billion-points"),
    base: "./",
    logLevel: "error",
    build: { outDir: viewerDist, emptyOutDir: true, target: "esnext" },
  });
}

const dataPath = `/data/${basename(file)}`;
const server = createStaticServer({ root: viewerDist, mounts: { [dataPath]: file } });
const { origin } = await server.listen(0);
const dataLog = () => server.log.summary((entry) => entry.path === dataPath);

const startedAt = new Date();
const machine = machineInfo();
const browser = await chromium.launch();
const network = flags.throttle
  ? {
      offline: false,
      latency: flags.latencyMs,
      // The protocol takes bytes per second.
      downloadThroughput: (flags.mbps * 1e6) / 8,
      uploadThroughput: (flags.mbps * 1e6) / 8,
    }
  : null;

async function openPage() {
  const context = await browser.newContext({
    viewport: { width: Math.round(flags.columns / flags.dpr), height: flags.height },
    deviceScaleFactor: flags.dpr,
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error.stack ?? error)));
  const session = await context.newCDPSession(page);
  await session.send("Network.enable");
  await session.send("Network.setCacheDisabled", { cacheDisabled: true });
  if (network) await session.send("Network.emulateNetworkConditions", network);
  const query = new URLSearchParams({ file: dataPath, bench: "1" });
  if (!flags.prefetch) query.set("prefetch", "0");
  server.log.reset();
  await page.goto(`${origin}/?${query}`);
  const opened = await page.evaluate(async () => {
    await window.__vzc.ready;
    const viewer = window.__vzc.viewer;
    const navigation = performance.getEntriesByType("navigation")[0];
    return {
      firstPaintMs: window.__vzc.firstPaintMs,
      columns: viewer.columns,
      canvasWidth: document.querySelector(".vzc-canvas").width,
      responseEndMs: navigation?.responseEnd ?? null,
      domContentLoadedMs: navigation?.domContentLoadedEventEnd ?? null,
      mode: viewer.stats.mode,
      bucketsPerColumn: viewer.stats.bucketsPerColumn,
      fillOfWidth:
        (viewer.chart.xMax - viewer.chart.xMin) / (viewer.stats.xMax - viewer.stats.xMin),
      exact: viewer.stats.exact,
      pointsInView: viewer.stats.pointsInView,
      totalPoints: viewer.stats.totalPoints,
      readerRequests: viewer.chart.stats.requests,
      readerBytes: viewer.chart.stats.bytesFetched,
    };
  });
  if (errors.length > 0) throw new Error(`page error: ${errors[0]}`);
  // `ready` is the first paint of the file's data. Nothing here navigates
  // before it, so that paint must be the exact whole series: its time is the
  // one this run reports, and anything else is not that measurement.
  if (opened.firstPaintMs === null || !opened.exact || opened.pointsInView !== opened.totalPoints) {
    throw new Error(
      "the first paint was not the exact whole series, so there is no first-paint time to report",
    );
  }
  if (opened.columns !== flags.columns || opened.canvasWidth !== flags.columns) {
    throw new Error(
      `the canvas has ${opened.canvasWidth} device columns, not ${flags.columns}: check --columns and --dpr`,
    );
  }
  const log = dataLog();
  opened.serverRequests = log.requests;
  opened.serverBytes = log.bytes;
  return { context, page, opened };
}

try {
  // ── 1. Navigation start to the first whole-series paint, cold each time ───
  const opens = [];
  let live = null;
  for (let i = 0; i < Math.max(1, flags.opens); i++) {
    if (live) await live.context.close();
    live = await openPage();
    opens.push(live.opened);
  }
  const { page } = live;

  const environment = await page.evaluate(() => {
    const viewer = window.__vzc.viewer;
    let renderer = null;
    try {
      const gl = document.createElement("canvas").getContext("webgl");
      const info = gl?.getExtension("WEBGL_debug_renderer_info");
      renderer = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : null;
    } catch {
      renderer = null;
    }
    return {
      header: viewer.chart.header,
      userAgent: navigator.userAgent,
      renderer,
      canvas: [viewer.columns, document.querySelector(".vzc-canvas").height],
      devicePixelRatio: window.devicePixelRatio,
    };
  });

  // ── 2. The scripted pan-and-zoom trace ───────────────────────────────────
  server.log.reset();
  const trace = await page.evaluate(
    ([seed, steps, prefetch]) => window.__vzc.runTrace(seed, steps, { prefetch }),
    [flags.seed, flags.steps, flags.prefetch],
  );
  const traceLog = dataLog();
  const clock = frameClock(trace.idleFrameIntervals);
  const answered = trace.steps.filter((step) => step.exactMs !== null);
  // Answered, but approximately (a file with its own x values, zoomed in past
  // its finest level): never counted as time to exact.
  const approximate = trace.steps.filter((step) => step.approximateMs !== null);
  const fetched = answered.filter((step) => !step.fromMemory && step.requests > 0);
  const traceSummary = {
    seed: trace.seed,
    steps: trace.steps.length,
    pans: trace.steps.filter((step) => step.kind === "pan").length,
    zooms: trace.steps.filter((step) => step.kind === "zoom").length,
    rawSteps: trace.steps.filter((step) => step.level === -1).length,
    durationMs: Math.round(trace.durationMs),
    prefetch: trace.prefetch,
    frames: frameSummary(trace.frames, clock.periodMs),
    // From an interaction to the exact picture of its viewport. Steps whose
    // viewport was replaced by the next interaction first have no such time.
    timeToExactMs: summarize(answered.map((step) => step.exactMs)),
    stepsAnswered: answered.length,
    stepsAnsweredApproximately: approximate.length,
    timeToApproximateMs: summarize(approximate.map((step) => step.approximateMs)),
    stepsSuperseded: trace.steps.length - answered.length - approximate.length,
    stepsAnsweredInTheirOwnFrame: answered.filter((step) => step.exactMs < (clock.periodMs ?? 16.7))
      .length,
    stepsAnsweredFromMemory: answered.filter((step) => step.fromMemory).length,
    // After the last interaction of each gesture the trace waits for the
    // reader's picture of the viewport it stopped on: exact, unless counted
    // in settlesOnApproximate.
    settleMs: summarize(trace.settles.filter((s) => s.ms !== null).map((s) => s.ms)),
    settlesOnApproximate: trace.settles.filter((s) => s.exact === false).length,
    settlesTimedOut: trace.settles.filter((s) => s.timedOut).length,
    perFetchedStep: {
      requests: summarize(fetched.map((step) => step.requests)),
      bytes: summarize(
        fetched.map((step) => step.bytes),
        0,
      ),
    },
    // What the reader counted, and what the server sent. The server writes a
    // whole response before a throttled page has read it, so a request the
    // viewer cancels counts in full on the server and not at all in the reader.
    readerRequests: trace.requests,
    readerBytes: trace.bytes,
    serverRequests: traceLog.requests,
    serverBytesSent: traceLog.bytes,
  };

  // The viewer is done: stop it, so nothing it prefetches lands in the
  // per-sample request logs below.
  await page.evaluate(() => window.__vzc.viewer.destroy());
  await page.waitForTimeout(500);

  // ── 3. Cold viewports at the measured width ──────────────────────────────
  // Each sample opens the file afresh (a new reader with an empty cache; the
  // browser's HTTP cache is off) and asks for one viewport.
  // The viewport is chosen here, from the header (and, for a file with its
  // own x values, from its x column on disk), so the page only asks for it.
  const header = environment.header;
  const xColumn = header.mode === "explicit" ? openSync(file, "r") : null;
  const xValue = Buffer.alloc(8);
  const xAt = (index) => {
    readSync(xColumn, xValue, 0, 8, header.x.offset + index * 8);
    return xValue.readDoubleLE(0);
  };

  async function coldViewport(kind, index) {
    const random = mulberry32(flags.seed * 1000 + index * 2 + (kind === "raw" ? 1 : 0));
    const choice =
      kind === "aligned"
        ? coldAlignedViewport(header, flags.columns, random, xAt)
        : coldRawViewport(header, flags.columns, random, xAt);
    if (choice.skipped) return { skipped: choice.skipped };
    server.log.reset();
    const sample = await page.evaluate(
      async ([url, viewport]) => {
        const { ChartFile, httpSource } = window.__vzc.chartfile;
        const openedAt = performance.now();
        const chart = await ChartFile.open(httpSource(url));
        const open = { ...chart.stats, ms: performance.now() - openedAt };
        const viewedAt = performance.now();
        const answer = await chart.view(viewport);
        return {
          mode: answer.mode,
          exact: answer.exact,
          level: answer.level,
          visiblePoints: answer.visiblePoints,
          columnsFilled: answer.columns.count.reduce((sum, count) => sum + (count > 0 ? 1 : 0), 0),
          requests: answer.requests,
          bytes: answer.bytesFetched,
          ms: performance.now() - viewedAt,
          openRequests: open.requests,
          openBytes: open.bytesFetched,
          openMs: open.ms,
          totalRequests: chart.stats.requests,
          totalBytes: chart.stats.bytesFetched,
        };
      },
      [dataPath, choice.viewport],
    );
    sample.columnWidth =
      choice.columnWidth ?? (choice.viewport.xMax - choice.viewport.xMin) / flags.columns;
    if (kind === "aligned") {
      // The columns the window was found to fill, and the number the
      // measurement is described as reading: every one.
      sample.columnsExpected = choice.filled;
      sample.columnsDocumented = choice.documented;
    } else {
      // The points the window was cut to hold, and the number the
      // measurement is described as reading (64 per column).
      sample.pointsExpected = choice.points;
      sample.pointsDocumented = choice.documented;
    }
    const log = dataLog();
    sample.serverRequests = log.requests;
    sample.serverBytes = log.bytes;
    return sample;
  }

  function coldSummary(taken, mode) {
    // A file too small for this viewport has no such measurement: say why.
    const skipped = taken.find((sample) => sample.skipped);
    if (skipped) return { samples: 0, skipped: skipped.skipped };
    const samples = taken;
    return {
      samples: samples.length,
      modes: [...new Set(samples.map((sample) => sample.mode))],
      // Whether every sample is the measurement its name says: answered in
      // this mode, exactly, and holding what its window was chosen for, which
      // must be what the measurement is described as reading. Raw: 64 points
      // per column; a window that repeated x values made smaller is a reduced
      // workload. Aligned: data in every column; a window with empty buckets
      // (a file with its own x values and gaps in them) reads fewer records.
      asDescribed: samples.every(
        (sample) =>
          sample.mode === mode &&
          sample.exact &&
          (sample.pointsExpected === undefined || sample.visiblePoints === sample.pointsExpected) &&
          (sample.pointsDocumented === undefined ||
            sample.visiblePoints === sample.pointsDocumented) &&
          (sample.columnsExpected === undefined ||
            sample.columnsFilled === sample.columnsExpected) &&
          (sample.columnsDocumented === undefined ||
            sample.columnsFilled === sample.columnsDocumented),
      ),
      reducedWorkloadSamples: samples.filter(
        (sample) =>
          (sample.pointsDocumented !== undefined &&
            sample.visiblePoints < sample.pointsDocumented) ||
          (sample.columnsDocumented !== undefined &&
            sample.columnsFilled < sample.columnsDocumented),
      ).length,
      columnsFilled: summarize(
        samples.map((sample) => sample.columnsFilled),
        0,
      ),
      allExact: samples.every((sample) => sample.exact),
      visiblePoints: summarize(
        samples.map((sample) => sample.visiblePoints),
        0,
      ),
      // The viewport alone, after the file is open.
      requests: summarize(
        samples.map((sample) => sample.requests),
        0,
      ),
      bytes: summarize(
        samples.map((sample) => sample.bytes),
        0,
      ),
      ms: summarize(samples.map((sample) => sample.ms)),
      // Opening the file and the viewport together: what a first visit costs.
      requestsWithOpen: summarize(
        samples.map((sample) => sample.totalRequests),
        0,
      ),
      bytesWithOpen: summarize(
        samples.map((sample) => sample.totalBytes),
        0,
      ),
      msWithOpen: summarize(samples.map((sample) => sample.ms + sample.openMs)),
      // What the server saw for the same samples; any difference is reported.
      serverRequests: summarize(
        samples.map((sample) => sample.serverRequests),
        0,
      ),
      serverBytes: summarize(
        samples.map((sample) => sample.serverBytes),
        0,
      ),
      readerAndServerAgree: samples.every(
        (sample) =>
          sample.totalRequests === sample.serverRequests &&
          sample.totalBytes === sample.serverBytes,
      ),
    };
  }

  const coldAligned = [];
  const coldRaw = [];
  for (let i = 0; i < flags.cold; i++) coldAligned.push(await coldViewport("aligned", i));
  for (let i = 0; i < flags.cold; i++) coldRaw.push(await coldViewport("raw", i));
  if (xColumn !== null) closeSync(xColumn);

  const paint = summarize(opens.map((open) => open.firstPaintMs));
  const results = {
    name,
    label: flags.label || null,
    date: startedAt.toISOString(),
    machine: { ...machine, loadAverage1mAtEnd: machineInfo().loadAverage1m },
    browser: {
      name: "Chromium",
      version: browser.version(),
      headless: true,
      userAgent: environment.userAgent,
      renderer: environment.renderer,
    },
    // Frames were measured against this clock. Headless Chromium has no
    // display: the period is what requestAnimationFrame delivered while idle.
    frameClock: {
      ...clock,
      source: "requestAnimationFrame in headless Chromium, no display or vsync",
    },
    network: network
      ? {
          throttle: "DevTools Network.emulateNetworkConditions",
          mbps: flags.mbps,
          latencyMs: flags.latencyMs,
        }
      : { throttle: "none" },
    canvas: {
      columns: environment.canvas[0],
      rows: environment.canvas[1],
      devicePixelRatio: environment.devicePixelRatio,
    },
    file: { name: basename(file), ...headerSummary(environment.header, fileBytes) },
    firstPaint: {
      // Navigation start to the end of the draw call that put the exact
      // whole-series picture on the canvas; includes loading the page itself.
      ms: paint,
      opens: opens.map((open) => ({
        firstPaintMs: Number(open.firstPaintMs.toFixed(1)),
        pageLoadedMs: open.domContentLoadedMs === null ? null : Math.round(open.domContentLoadedMs),
        requests: open.serverRequests,
        bytes: open.serverBytes,
        readerRequests: open.readerRequests,
        readerBytes: open.readerBytes,
        mode: open.mode,
        // The whole-series step: buckets of one level per column, and the
        // share of the chart's width the series fills.
        bucketsPerColumn: open.bucketsPerColumn,
        fillOfWidth: Number(open.fillOfWidth.toFixed(3)),
        exact: open.exact,
      })),
    },
    trace: traceSummary,
    coldAligned: coldSummary(coldAligned, "aligned"),
    coldRaw: coldSummary(coldRaw, "raw"),
    raw: {
      frameIntervalsMs: trace.frames.interval.map((value) => Number(value.toFixed(2))),
      frameWorkMs: trace.frames.work.map((value) => Number(value.toFixed(2))),
      frameMoving: trace.frames.moving,
      idleFrameIntervalsMs: trace.idleFrameIntervals.map((value) => Number(value.toFixed(2))),
      stepExactMs: trace.steps.map((step) =>
        step.exactMs === null ? null : Number(step.exactMs.toFixed(2)),
      ),
      stepApproximateMs: trace.steps.map((step) =>
        step.approximateMs === null ? null : Number(step.approximateMs.toFixed(2)),
      ),
      stepLevel: trace.steps.map((step) => step.level),
      stepBytes: trace.steps.map((step) => step.bytes),
      coldAligned,
      coldRaw,
    },
  };
  writeResults(out, results);

  const line = (label, value) => console.log(`${label.padEnd(34)} ${value}`);
  console.log(`${name}${flags.label ? ` (${flags.label})` : ""}`);
  line("file", `${results.file.count.toLocaleString("en-US")} points, ${results.file.data}`);
  line("network", network ? `${flags.mbps} Mbit/s, ${flags.latencyMs} ms` : "unlimited");
  line("frame clock", `${clock.hz} Hz${clock.steady ? "" : " (unsteady)"}, headless`);
  line(
    "first whole-series paint",
    `${paint.median} ms median of ${paint.count} (max ${paint.max})`,
  );
  for (const [label, f] of [
    ["all frames", traceSummary.frames.all],
    ["moving frames", traceSummary.frames.moving],
  ]) {
    line(
      `${label}: interval`,
      `median ${f.intervalMs.median} p95 ${f.intervalMs.p95} p99 ${f.intervalMs.p99} max ${f.intervalMs.max} ms`,
    );
    line(`${label}: work`, `median ${f.workMs.median} p95 ${f.workMs.p95} max ${f.workMs.max} ms`);
    line(`${label}: missed`, `${f.missedFrames} of ${f.frames} (over 16.7 ms: ${f.over16_7ms})`);
  }
  line(
    "time to exact",
    `median ${traceSummary.timeToExactMs.median} p95 ${traceSummary.timeToExactMs.p95} ms (${traceSummary.stepsAnswered} of ${traceSummary.steps} steps)`,
  );
  line(
    "settle after a gesture",
    `median ${traceSummary.settleMs.median} p95 ${traceSummary.settleMs.p95} ms`,
  );
  for (const [label, cold] of [
    ["cold aligned viewport", results.coldAligned],
    ["cold raw viewport", results.coldRaw],
  ]) {
    line(
      label,
      cold.skipped
        ? `not measured: ${cold.skipped}`
        : `${cold.requests.max} req / ${(cold.bytes.max / 1000).toFixed(1)} KB max; with open ${cold.requestsWithOpen.max} req / ${(cold.bytesWithOpen.max / 1000).toFixed(1)} KB${cold.asDescribed ? "" : " (NOT as described: see the samples)"}`,
    );
  }
  console.log(`wrote ${out}`);
} finally {
  await browser.close();
  await server.close();
  if (temporary) rmSync(temporary, { recursive: true, force: true });
}
