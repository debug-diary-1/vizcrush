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
    data: dataLabel(header.meta),
  };
}

/**
 * What a result says about where its data came from. Scores use recordings; a
 * file says which it is in `header.meta.kind`, and generated data is always
 * labelled as generated.
 *
 * @param {{ kind?: unknown } | null | undefined} meta
 */
export function dataLabel(meta) {
  const kind = meta?.kind;
  return kind === "recording"
    ? "real recording"
    : kind === "generated"
      ? "generated"
      : "unknown (header.meta.kind is absent)";
}

/**
 * Fill the first `length` bytes of `buffer` from `position` in an open file.
 * One `read` may return fewer bytes than asked for, so this reads until the
 * bytes are all there, and throws if the file ends first: a short file must
 * not leave zeros, or bytes of an earlier read, to be taken for data.
 *
 * @param {{ read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }> }} handle
 * @param {Uint8Array} buffer
 * @param {number} length
 * @param {number} position
 */
export async function readExactly(handle, buffer, length, position) {
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
    if (bytesRead === 0) {
      throw new Error(
        `the file ends at byte ${position + filled}: ${length} bytes were due from byte ${position}`,
      );
    }
    filled += bytesRead;
  }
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

/** A seeded generator of numbers in [0, 1): the same seed, the same viewports. */
export function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The cold aligned viewport to measure: `width` columns of one bucket each on
 * a level picked at random among those with at least `width` records, so that
 * every column holds data. A file too small to have such a level gets
 * `{ skipped }` with the reason, and the measurement is left out.
 *
 * @param {{ levels: { bucket: number, records: number }[] }} header
 * @param {number} width
 * @param {() => number} random
 */
export function coldAlignedViewport(header, width, random) {
  const usable = header.levels
    .map((level, index) => ({ level, index }))
    .filter(({ level }) => level.records >= width);
  if (usable.length === 0) {
    const most = Math.max(0, ...header.levels.map((level) => level.records));
    return {
      skipped: `no level of this file has ${width} records (the largest has ${most}), so no aligned viewport fills ${width} columns`,
    };
  }
  const pick = usable[Math.floor(random() * usable.length)];
  const firstBucket = Math.floor(random() * (pick.level.records - width + 1));
  return {
    viewport: {
      xMin: 0,
      xMax: 1,
      width,
      aligned: { level: pick.index, firstBucket, bucketsPerColumn: 1 },
    },
    columnWidth: pick.level.bucket,
  };
}

/**
 * The cold raw viewport to measure: the largest one the reader answers from
 * the raw points, `64 * width` of them, at a random place and off the bucket
 * grid. It is chosen by counting samples, not by a share of the x range: in a
 * file with its own x values a share of the range says nothing about how many
 * points it holds.
 *
 * For such a file `xAt(i)` must return the x of sample `i`. The window is
 * `[x[a], x[a + points])` with `a` moved back to the first sample that shares
 * its x, so it holds at most `points` samples, and fewer only where equal x
 * values straddle its right edge. `points` in the result is the count it
 * holds and `documented` the count the measurement is described as reading
 * (64 per column); a window that holds fewer is a reduced workload. A file with too few samples, or one whose equal x values leave no
 * such window, gets `{ skipped }`.
 *
 * @param {object} header the file's header
 * @param {number} width
 * @param {() => number} random
 * @param {(index: number) => number} [xAt]
 */
export function coldRawViewport(header, width, random, xAt) {
  const points = 64 * width;
  const count = header.count;
  if (count < points + 3) {
    return {
      skipped: `the file holds ${count} points, fewer than the ${points} (64 per column) this measurement reads`,
    };
  }
  if (header.mode === "uniform") {
    const first = Math.floor(random() * (count - points - 2)) + 0.5;
    const { start, step } = header.x;
    return {
      viewport: { xMin: start + first * step, xMax: start + (first + points) * step, width },
      points,
      documented: points,
    };
  }
  /** The first sample whose x is at least `value`. */
  const lowerBound = (value) => {
    let low = 0;
    let high = count;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (xAt(middle) < value) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  for (let attempt = 0; attempt < 16; attempt++) {
    const drawn = Math.floor(random() * (count - points));
    const xMin = xAt(drawn);
    const from = lowerBound(xMin);
    const xMax = xAt(from + points);
    const to = lowerBound(xMax);
    // Equal x values across the whole stretch leave nothing between the edges.
    if (to - from >= points / 2) {
      return { viewport: { xMin, xMax, width }, points: to - from, documented: points };
    }
  }
  return {
    skipped: `no window of about ${points} points could be cut between distinct x values (too many samples share one x)`,
  };
}
