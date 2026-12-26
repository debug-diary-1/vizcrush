// Shared pieces of the Chromium runners: statistics, machine description and
// writing a results file.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { cpus, loadavg, platform, release, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repositoryRoot = resolve(fileURLToPath(new URL("../../", import.meta.url)));

/**
 * Nearest-rank quantile: the smallest observed value with at least `q` of the
 * sample at or below it. Every reported percentile is a value that occurred.
 *
 * @param {number[]} values
 * @param {number} q between 0 and 1
 */
export function quantile(values, q) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(q * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

const round = (value, digits = 2) =>
  value === null || value === undefined ? null : Number(value.toFixed(digits));

/** @param {number[]} values */
export function summarize(values, digits = 2) {
  if (values.length === 0) {
    return { count: 0, min: null, median: null, p95: null, p99: null, max: null, mean: null };
  }
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    sum += value;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return {
    count: values.length,
    min: round(min, digits),
    median: round(quantile(values, 0.5), digits),
    p95: round(quantile(values, 0.95), digits),
    p99: round(quantile(values, 0.99), digits),
    max: round(max, digits),
    mean: round(sum / values.length, digits),
  };
}

/**
 * Describe the clock the frames were measured against, from intervals between
 * animation frames in which the page did nothing.
 *
 * @param {number[]} idleIntervals
 */
export function frameClock(idleIntervals) {
  const period = quantile(idleIntervals, 0.5);
  if (period === null) return { periodMs: null, hz: null, steady: false };
  const near = idleIntervals.filter((interval) => Math.abs(interval - period) <= period * 0.15);
  return {
    periodMs: round(period, 3),
    hz: round(1000 / period, 1),
    // A display-driven clock ticks evenly; a timer-driven one wanders.
    steady: near.length >= idleIntervals.length * 0.9,
    idleFrames: idleIntervals.length,
  };
}

/**
 * Summarise the frames of a trace.
 *
 * `interval` is what a person sees: the time between two animation frames. It
 * cannot be shorter than the frame clock's period, so with a 60 Hz clock a
 * perfect run has every interval near 16.67 ms and "over 16.7 ms" flips on
 * timer noise. `missed` therefore counts the periods skipped (an interval of
 * two periods is one missed frame), and `work` is the script time inside each
 * frame's callback, which does not depend on the clock. Work done between
 * frames (the reader decoding an answer when its bytes arrive) is not in
 * `work`; if it is long enough to delay a frame it shows in `interval`.
 *
 * @param {{ interval: number[], work: number[], moving: number[] }} frames
 * @param {number | null} periodMs
 */
export function frameSummary(frames, periodMs) {
  const summary = (keep) => {
    const interval = [];
    const work = [];
    for (let i = 0; i < frames.interval.length; i++) {
      if (!keep(i)) continue;
      interval.push(frames.interval[i]);
      work.push(frames.work[i]);
    }
    let missed = 0;
    if (periodMs) {
      for (const value of interval) missed += Math.max(0, Math.round(value / periodMs) - 1);
    }
    return {
      frames: interval.length,
      intervalMs: summarize(interval),
      workMs: summarize(work),
      over16_7ms: interval.filter((value) => value > 16.7).length,
      over25ms: interval.filter((value) => value > 25).length,
      missedFrames: periodMs ? missed : null,
      workOver16_7ms: work.filter((value) => value > 16.7).length,
    };
  };
  return {
    // Every frame of the trace: the ones with an interaction and the ones in
    // which the chart waited for an answer and painted it when it arrived.
    all: summary(() => true),
    // Only the frames in which an interaction moved the view.
    moving: summary((i) => frames.moving[i] === 1),
  };
}

export function machineInfo() {
  const processors = cpus();
  return {
    cpu: processors[0]?.model ?? "unknown",
    cores: processors.length,
    memoryGB: round(totalmem() / 2 ** 30, 1),
    os: `${platform()} ${release()}`,
    node: process.version,
    loadAverage1m: round(loadavg()[0], 2),
  };
}

/** What a results file says about the file it measured. */
export function headerSummary(header, fileBytes) {
  const levelBytes = header.levels.reduce((sum, level) => sum + level.byteLength, 0);
  const dirBytes = header.levels.reduce((sum, level) => sum + (level.dir?.byteLength ?? 0), 0);
  const kind = header.meta?.kind;
  return {
    mode: header.mode,
    count: header.count,
    dtype: header.y.dtype,
    x: header.mode === "uniform" ? header.x : { min: header.x.min, max: header.x.max },
    yMin: header.y.min,
    yMax: header.y.max,
    levels: header.levels.length,
    coarsestBucket: header.levels[0]?.bucket ?? null,
    finestBucket: header.levels.at(-1)?.bucket ?? null,
    fileBytes,
    rawYBytes: header.y.byteLength,
    indexBytes: levelBytes + dirBytes,
    indexShareOfRawY: header.y.byteLength
      ? round((levelBytes + dirBytes) / header.y.byteLength, 4)
      : null,
    meta: header.meta ?? null,
    // Scores use recordings. A file says which it is in header.meta.kind.
    data:
      kind === "recording"
        ? "real recording"
        : kind === "generated"
          ? "generated"
          : "unknown (header.meta.kind is absent)",
  };
}

/** @param {string[]} argv @param {Record<string, string | number | boolean>} defaults */
export function parseFlags(argv, defaults) {
  const flags = { ...defaults };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) throw new Error(`unexpected argument ${token}`);
    const negated = token.startsWith("--no-");
    const name = token
      .slice(negated ? 5 : 2)
      .replaceAll(/-([a-z0-9])/gu, (_, letter) => letter.toUpperCase());
    if (!(name in defaults)) throw new Error(`unknown flag ${token}`);
    if (typeof defaults[name] === "boolean") {
      flags[name] = !negated;
      continue;
    }
    const value = argv[++i];
    if (value === undefined) throw new Error(`${token} needs a value`);
    flags[name] = typeof defaults[name] === "number" ? Number(value) : value;
    if (typeof defaults[name] === "number" && !Number.isFinite(flags[name])) {
      throw new Error(`${token} needs a number`);
    }
  }
  return flags;
}

/**
 * Write a results file and format it the way the repository's formatter
 * would, so `oxfmt --check` stays clean without hand edits.
 *
 * @param {string} path
 * @param {unknown} results
 */
export function writeResults(path, results) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(results, null, 2)}\n`);
  const oxfmt = join(repositoryRoot, "node_modules/.bin/oxfmt");
  if (existsSync(oxfmt) && resolve(path).startsWith(repositoryRoot)) {
    spawnSync(oxfmt, [path], { cwd: repositoryRoot, stdio: "ignore" });
  }
}
