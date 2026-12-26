// A viewport answered from a .vzc file against an LTTB scan of the same points.
//
//   pnpm --filter @vizcrush/chartfile build && pnpm --filter @vizcrush/downsample build
//   node benchmarks/pyramid/file-vs-lttb.bench.mjs <file.vzc> <raw.i32> [width]
//
// For each span it draws seeded random windows, snaps each to the nearest
// aligned (exact) viewport and times `ChartFile.view` on a reader opened for
// that one call, so every answer is read from the file: nothing is cached
// between calls except by the operating system. The baseline is `lttbCore`,
// the JavaScript LTTB that `TimeSeriesSession` runs today, over the visible
// points already in memory as two Float64Arrays; reading and converting them
// is not charged to it. The file must be a uniform int32 file built from the
// raw file given.

import { open } from "node:fs/promises";
import { loadavg } from "node:os";
import { performance } from "node:perf_hooks";

import { ChartFile } from "../../packages/chartfile/dist/index.js";
import { fileSource } from "../../packages/chartfile/dist/node.js";
import { lttbCore } from "../../packages/downsample/dist/cores.js";
import { dataLabel, readExactly } from "./measure.mjs";

const [vzcPath, rawPath, widthArg] = process.argv.slice(2);
if (!vzcPath || !rawPath) {
  console.error("usage: file-vs-lttb.bench.mjs <file.vzc> <raw.i32> [width]");
  process.exit(2);
}
const WIDTH = Number(widthArg ?? 2000);
const SPANS = [10_000_000, 100_000_000, 1_000_000_000];
const WINDOWS = 15;
const BASELINE_LIMIT = 100_000_000; // two Float64Arrays of this length are 1.6 GB

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantile(values, q) {
  const sorted = Float64Array.from(values).sort();
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

async function readVisible(handle, first, count) {
  const y = new Float64Array(count);
  const x = new Float64Array(count);
  const chunk = 4_000_000;
  const bytes = new Uint8Array(chunk * 4);
  const view = new DataView(bytes.buffer);
  for (let done = 0; done < count; done += chunk) {
    const take = Math.min(chunk, count - done);
    // A read may return fewer bytes than asked for, and a raw file shorter
    // than the chart file says must fail here, not be scanned as zeros.
    await readExactly(handle, bytes, take * 4, (first + done) * 4);
    for (let i = 0; i < take; i++) {
      y[done + i] = view.getInt32(i * 4, true);
      x[done + i] = first + done + i;
    }
  }
  return { x, y };
}

const probe = await ChartFile.open(fileSource(vzcPath));
const { count } = probe;
const { start, step } = probe.header.x;
const raw = await open(rawPath, "r");
const random = mulberry32(20261226);
const rows = [];

for (const span of SPANS) {
  if (span > count) continue;
  const fileMs = [];
  const baselineMs = [];
  const bytes = [];
  const requests = [];
  let visible = 0;
  let outputPoints = 0;
  const windows = span === count ? 1 : WINDOWS;
  for (let w = 0; w < windows; w++) {
    const first = Math.floor(random() * (count - span + 1));
    const wanted = {
      xMin: start + first * step,
      xMax: start + (first + span) * step,
      width: WIDTH,
    };
    const viewport = probe.snap(wanted);

    // The file: a reader opened for this call alone.
    const before = performance.now();
    const chart = await ChartFile.open(fileSource(vzcPath));
    const answer = await chart.view(viewport);
    fileMs.push(performance.now() - before);
    if (!answer.exact) throw new Error("expected an exact answer");
    bytes.push(chart.stats.bytesFetched);
    requests.push(chart.stats.requests);
    visible = answer.visiblePoints;
    outputPoints = answer.x.length;

    // The scan: LTTB over the same samples, already in memory.
    if (span <= BASELINE_LIMIT && w < 5) {
      const firstSample = Math.max(0, Math.round((viewport.xMin - start) / step));
      const samples = Math.min(count - firstSample, visible);
      const { x, y } = await readVisible(raw, firstSample, samples);
      lttbCore(x, y, WIDTH * 4); // warm
      const t = performance.now();
      const result = lttbCore(x, y, WIDTH * 4);
      baselineMs.push(performance.now() - t);
      if (result.x.length === 0) throw new Error("empty LTTB result");
    }
  }
  const fileMedian = quantile(fileMs, 0.5);
  const baselineMedian = baselineMs.length ? quantile(baselineMs, 0.5) : null;
  rows.push({
    visiblePoints: visible,
    windows,
    outputPoints,
    fileMedianMs: fileMedian,
    fileP95Ms: quantile(fileMs, 0.95),
    fileBytesMedian: quantile(bytes, 0.5),
    fileRequestsMedian: quantile(requests, 0.5),
    lttbMedianMs: baselineMedian,
    speedup: baselineMedian === null ? null : baselineMedian / fileMedian,
  });
}
await raw.close();

console.log(
  JSON.stringify(
    {
      benchmark: "file-vs-lttb",
      file: { points: count, mode: probe.header.mode, dtype: probe.header.y.dtype },
      data: dataLabel(probe.header.meta),
      width: WIDTH,
      node: process.version,
      loadAverage1m: loadavg()[0],
      statistic:
        "file: open plus one aligned view per call on a new reader, median over seeded windows; " +
        "lttb: median of up to 5 scans of the same visible samples held in memory; " +
        "scans above 100 million points are not run",
      rows,
    },
    null,
    2,
  ),
);
