// A canvas viewer for `.vzc` chart files.
//
// One ES module with one import (the reader). It draws straight from the
// reader's per-column reduction: one vertical run per device-pixel column from
// that column's minimum to its maximum, joined to the next column by the
// one-pixel line between its last and the next column's first value. No path
// stroking and no anti-aliasing are involved, so the picture is the M4 picture
// by construction.
//
// Every zoom level a gesture can reach is a ladder step of the file (the
// wheel, a pinch and the keys move one step at a time; a drag on the strip
// under the chart, of an edge of its window or, while that shows the whole
// series, from anywhere on it, goes to the step nearest the pointer), and
// every pan moves by whole columns, so for an evenly sampled series the
// viewport on screen is always one the reader answers exactly. A file with
// its own x values can, below its finest level, get an approximate answer;
// the badge shows what the reader said. While that answer is on its way the
// viewer draws what it already holds (the previous answer, resampled, over
// the whole-series overview) and never waits for the network inside a frame.
//
//   import { mountViewer } from "./viewer.js";
//   const viewer = mountViewer(document.getElementById("chart"), {
//     source: { url: "sample.vzc" },
//     onStats(stats) {},
//   });
//
// Colours come from CSS custom properties on the container: --vzc-bg,
// --vzc-ink, --vzc-muted, --vzc-grid, --vzc-line, --vzc-accent.

import {
  ChartFile,
  blobSource,
  bufferSource,
  buildChartFile,
  httpSource,
} from "@vizcrush/chartfile";

const TILE_LIMIT = 32;
// The whole-series view may put several buckets in a column so that the series
// fills the width: the smallest count that fills FIT_FILL of it, at most
// FIT_MAX_BUCKETS. Thirteen is enough for any series of more than about 520
// points per column; a shorter one that no level fits is read raw, which is
// at most FIT_RAW_POINTS points per column.
const FIT_FILL = 0.9;
const FIT_MAX_BUCKETS = 13;
const FIT_RAW_POINTS = 600;
const COLUMN_FIELDS = ["first", "last", "min", "max", "count"];
const PREFETCH_IDLE_MS = 120;
const PREFETCH_MAX_BYTES = 300_000;
const WHEEL_NOTCH = 100;
// The strip under the chart. An edge of its window is taken within this many
// CSS pixels of it, by a mouse and by a finger.
const STRIP_REACH = 7;
const STRIP_REACH_TOUCH = 14;
// While an edge is dragged the step in use is kept until another fits the
// pointer better by more than this many CSS pixels.
const STRIP_SLACK = 2;
const MAX_TICKS = 200;
const EMPTY_TOP = 0x7fffffff;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const X_UNIT_MS = { s: 1000, sec: 1000, seconds: 1000, ms: 1, us: 1e-3, µs: 1e-3, ns: 1e-6 };
const TIME_STEPS_MS = [
  1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10_000, 15_000, 30_000, 60_000, 120_000,
  300_000, 600_000, 900_000, 1_800_000, 3_600_000, 7_200_000, 10_800_000, 21_600_000, 43_200_000,
  86_400_000, 172_800_000, 604_800_000, 1_209_600_000, 2_592_000_000, 7_776_000_000, 31_536_000_000,
];
const LIGHT = {
  bg: "#ffffff",
  ink: "#16181d",
  muted: "#667085",
  grid: "#e4e7ec",
  line: "#1f6feb",
  accent: "#d9480f",
};
const DARK = {
  bg: "#0e1116",
  ink: "#e6e9ef",
  muted: "#8b93a1",
  grid: "#262c36",
  line: "#6cb6ff",
  accent: "#ffa657",
};

const STYLE_ID = "vzc-viewer-style";
const STYLE = `
:where(.vzc-root){display:flex;flex-direction:column;gap:6px;height:460px;min-width:0;position:relative;
  color:var(--vzc-ink,#16181d);background:var(--vzc-bg,#fff);font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
@media (prefers-color-scheme:dark){:where(.vzc-root){color:var(--vzc-ink,#e6e9ef);background:var(--vzc-bg,#0e1116)}}
.vzc-root *{box-sizing:border-box}
.vzc-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;min-width:0}
.vzc-bar button,.vzc-bar label{font:inherit;color:inherit;background:transparent;border:1px solid var(--vzc-grid,#8884);
  border-radius:4px;padding:3px 8px;cursor:pointer;display:inline-flex;gap:5px;align-items:center;white-space:nowrap}
.vzc-bar button:hover,.vzc-bar label:hover{border-color:var(--vzc-muted,#888)}
.vzc-bar button:focus-visible,.vzc-canvas:focus-visible,.vzc-overview:focus-visible{outline:2px solid var(--vzc-accent,#d9480f);outline-offset:1px}
.vzc-bar input{margin:0;accent-color:var(--vzc-accent,#d9480f)}
.vzc-title{flex:1 1 120px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--vzc-muted,#888)}
.vzc-plot{position:relative;flex:1 1 0;min-height:120px;min-width:0}
.vzc-canvas{position:absolute;inset:0;width:100%;height:100%;display:block;touch-action:none;cursor:grab;outline:none}
.vzc-canvas.vzc-dragging{cursor:grabbing}
.vzc-overview{display:block;width:100%;height:44px;flex:none;touch-action:none;cursor:default}
.vzc-message{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;text-align:center;
  padding:16px;color:var(--vzc-muted,#888);pointer-events:none}
.vzc-message[hidden]{display:none}
.vzc-message.vzc-error{color:var(--vzc-accent,#d9480f)}
.vzc-root.vzc-dropping .vzc-plot{outline:2px dashed var(--vzc-accent,#d9480f);outline-offset:-2px}
.vzc-hud{display:grid;grid-template-columns:repeat(auto-fit,minmax(172px,1fr));gap:2px 14px;min-width:0;font-size:11px}
.vzc-hud div{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.vzc-hud span{color:var(--vzc-muted,#888)}
.vzc-hud .vzc-wide{grid-column:1/-1;white-space:normal}
.vzc-badge{color:var(--vzc-bg,#fff);background:var(--vzc-line,#1f6feb);border-radius:3px;padding:0 4px}
.vzc-badge.vzc-wait{background:var(--vzc-muted,#888)}
.vzc-badge.vzc-approx{background:var(--vzc-accent,#d9480f)}
`;

const integer = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const compact = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumSignificantDigits: 4,
});

/** Deterministic generator for traces and the built-in demo series. */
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

function formatBytes(bytes) {
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(2)} MB`;
  return `${(bytes / 1e3).toFixed(1)} KB`;
}

function niceStep(rough) {
  const power = 10 ** Math.floor(Math.log10(rough));
  const unit = rough / power;
  // Capped for a range near the largest number there is.
  return Math.min(Number.MAX_VALUE, (unit <= 1 ? 1 : unit <= 2 ? 2 : unit <= 5 ? 5 : 10) * power);
}

/**
 * Axis ticks: the multiples of `step` from the first at or after `low` up to
 * `high` (`high` itself only when `closed`). Each is `first + i * step`, there
 * are at most MAX_TICKS, and the list ends when a tick does not come out
 * larger than the one before: where `step` is below the spacing of the
 * numbers around `low` (1e16 + 0.5 is 1e16), adding it never gets anywhere.
 */
export function tickValues(low, high, step, closed = true) {
  const ticks = [];
  if (!(step > 0) || !Number.isFinite(step) || !Number.isFinite(low) || !Number.isFinite(high)) {
    return ticks;
  }
  const first = Math.ceil(low / step) * step;
  let previous = -Infinity;
  for (let i = 0; i < MAX_TICKS; i++) {
    const value = first + i * step;
    if (closed ? value > high : value >= high) break;
    if (!(value > previous)) break;
    ticks.push(value);
    previous = value;
  }
  return ticks;
}

const float64 = new Float64Array(1);
const bits64 = new BigUint64Array(float64.buffer);

/** The next number above `x` that a double can hold. */
function nextUp(x) {
  if (!(x < Infinity)) return x;
  if (x === 0) return Number.MIN_VALUE;
  float64[0] = x;
  bits64[0] += x > 0 ? 1n : -1n;
  return float64[0];
}

const nextDown = (x) => -nextUp(-x);

/**
 * `[low, high]` widened on each side by `share` of its height, and finite for
 * any finite input. The height of a range of finite numbers can overflow
 * (-1e308 to 1e308), so it is taken from the halves, and the result is kept
 * inside what a double holds.
 */
export function padRange(low, high, share) {
  const pad = (high / 2 - low / 2) * (2 * share);
  return [Math.max(-Number.MAX_VALUE, low - pad), Math.min(Number.MAX_VALUE, high + pad)];
}

/**
 * How close, in samples, a raw column edge of a step comes to a sample. The
 * edges lie at `k * samples - 1/3`. For columns of p / 2^q samples (the raw
 * steps: 48, 32, … 1.5, 1, 0.75, … 1/32) that is never closer than a third of
 * 1 / 2^q; for any other width (the raw whole-series step) it can be anything.
 */
function edgeMargin(samples) {
  let scaled = samples;
  for (let q = 0; q <= 12; q++) {
    if (Math.abs(scaled - Math.round(scaled)) <= 1e-9 * scaled) return 1 / (3 * 2 ** q);
    scaled *= 2;
  }
  return 0;
}

/** A range around one value, for a series that never leaves it. */
function flatRange(value) {
  const pad = Math.abs(value) * 0.01 || 1;
  return [Math.max(-Number.MAX_VALUE, value - pad), Math.min(Number.MAX_VALUE, value + pad)];
}

/**
 * How a value maps to a pixel row on a scale from `high` (row 0) to `low`
 * (row `rows - 1`): `Math.round((top - value * by) * perUnit)`. Where the
 * height of the scale would overflow, both ends and every value are halved
 * first, which is exact; otherwise `by` is 1 and nothing changes.
 */
function rowScale(low, high, rows) {
  const by = Number.isFinite(high - low) ? 1 : 0.5;
  const top = high * by;
  return { by, top, perUnit: high > low ? (rows - 1) / (top - low * by) : 0 };
}

/**
 * Why a promise of the viewer was rejected without a failure of its own: the
 * source it was waiting for was replaced by another `open()` or `generate()`,
 * or the viewer was destroyed. `ready`, `open()`, `generate()` and
 * `runTrace()` reject with it; none of them ever settles on another source.
 */
export class ViewerSupersededError extends Error {
  constructor(message) {
    super(message);
    this.name = "ViewerSupersededError";
  }
}

function formatTick(value, step) {
  if (Math.abs(step) >= 1e15) {
    // Past the units the compact form has names for: 5e307, not 300 digits.
    if (value === 0) return "0";
    const digits = Math.min(6, Math.max(0, Math.ceil(Math.log10(Math.abs(value / step)) + 1e-9)));
    return value
      .toExponential(digits)
      .replace(/\.?0+e/u, "e")
      .replace("e+", "e");
  }
  if (Math.abs(step) >= 1000) return compact.format(value);
  const decimals = Math.min(12, Math.max(0, -Math.floor(Math.log10(step) + 1e-9)));
  return value.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

const two = (n) => String(n).padStart(2, "0");

function formatTimeTick(ms, stepMs) {
  const date = new Date(ms);
  const day = `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}`;
  if (stepMs >= 86_400_000) return day;
  const clock = `${two(date.getUTCHours())}:${two(date.getUTCMinutes())}`;
  if (stepMs >= 60_000) return ms % 86_400_000 === 0 ? day : clock;
  const seconds = `${clock}:${two(date.getUTCSeconds())}`;
  if (stepMs >= 1000) return seconds;
  return `${seconds}.${String(date.getUTCMilliseconds()).padStart(3, "0")}`;
}

function formatInstant(ms, withMillis) {
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return "—";
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 10)} ${withMillis ? iso.slice(11, 23) : iso.slice(11, 19)}`;
}

/**
 * How `x` maps to wall-clock time, read from `header.meta`:
 * `xUnit` (s, ms, us, ns) and `xEpoch` ("unix" or an ISO-8601 instant at which
 * `x` is 0). Without both, `x` is shown as plain numbers.
 */
function timeAxisOf(meta) {
  if (!meta) return null;
  const unitMs = X_UNIT_MS[String(meta.xUnit ?? "").toLowerCase()];
  const epochText = meta.xEpoch ?? meta.epoch;
  if (unitMs === undefined || epochText === undefined) return null;
  const epochMs = /^unix$/iu.test(epochText) ? 0 : Date.parse(epochText);
  return Number.isFinite(epochMs) ? { unitMs, epochMs } : null;
}

/**
 * The zoom steps of a file, coarsest first. Stored levels come first (aligned,
 * exact); below the finest one the ladder continues with the same 1.33× / 1.5×
 * steps and is answered from the raw points. The whole-series step is not
 * here: it depends on the width of the chart (see `_layout`).
 */
function buildLadder(header, span) {
  const uniform = header.mode === "uniform";
  const scale = uniform ? header.x.step : 1;
  const spacing = uniform ? header.x.step : span / Math.max(1, header.count - 1) || 1;
  const ladder = header.levels.map((level, index) => ({
    colX: level.bucket * scale,
    // The bucket as the file counts it: samples (uniform) or x units.
    bucket: level.bucket,
    level: index,
    m: 1,
  }));
  const finest = ladder.length > 0 ? ladder[ladder.length - 1].colX : 64 * spacing;
  const floor = spacing / 32;
  for (let k = 1; k < 80; k++) {
    const colX = k % 2 === 1 ? finest * 0.75 * 2 ** (-(k - 1) / 2) : finest * 2 ** (-k / 2);
    if (colX < floor) break;
    ladder.push({ colX, level: -1, m: 1 });
  }
  return ladder;
}

/**
 * The aligned step for the whole-series view: the stored level and the number
 * `m` of its buckets per column that hold the series in `width` columns most
 * tightly. Among the choices that fill FIT_FILL of the width it is the one
 * with the fewest buckets per column, which is the cheapest to read; if none
 * does, the fullest. `null` when no level can hold the series.
 *
 * `span` and `last` are in the unit of `step.bucket` (samples for an evenly
 * sampled file, x for one with its own x values): the length of the series
 * and how far its last point lies from its first. The last point must fall in
 * one of the `width` columns, so the group of `m` buckets that holds it must
 * be numbered below `width`. A series whose last point sits exactly on a
 * bucket edge (x = 0…64,000 on buckets of 125 in 512 columns) needs that
 * check: its length fits, and its last point is one bucket too far.
 */
export function fitStep(steps, span, last, width) {
  const need = span / width;
  let best = null;
  for (const step of steps) {
    if (step.level < 0) continue;
    let m = Math.max(1, Math.ceil(need / step.bucket - 1e-9));
    const lastBucket = Math.floor(last / step.bucket);
    while (m <= FIT_MAX_BUCKETS && Math.floor(lastBucket / m) >= width) m++;
    if (m > FIT_MAX_BUCKETS) continue;
    const fill = Math.min(1, need / (m * step.bucket));
    const good = fill >= FIT_FILL;
    const better =
      best === null ||
      (good !== best.good
        ? good
        : good
          ? m < best.m || (m === best.m && fill > best.fill)
          : fill > best.fill);
    if (better) best = { step, m, fill, good, columns: Math.floor(lastBucket / m) + 1 };
  }
  return best;
}

/**
 * The ladder step for a window that an edge of is being dragged: the one
 * whose window is nearest in width to `colX` (x per column) among the steps
 * from `first` to the last. The step in use, `current`, is kept until
 * another is nearer by more than `slack`, so a pointer that trembles where
 * two steps are equally near does not flip between them.
 *
 * With `leave`, the first step is given up as soon as the window is to be
 * narrower than it by more than that, however far off the next step is: a
 * drag that begins at the whole series shows at once that it is one, where
 * the nearest step would stay the whole series for up to a fifth of the
 * strip. It comes back within `leave` of its width.
 */
export function resizeStep(ladder, first, colX, current, slack = 0, leave = Infinity) {
  let from = first;
  const narrower = ladder[first].colX - colX;
  if (first + 1 < ladder.length && narrower > leave + (current === first ? slack : 0)) {
    from = first + 1;
  }
  let best = from;
  for (let zi = from + 1; zi < ladder.length; zi++) {
    if (Math.abs(ladder[zi].colX - colX) < Math.abs(ladder[best].colX - colX)) best = zi;
  }
  if (current >= from && current < ladder.length && current !== best) {
    const kept = Math.abs(ladder[current].colX - colX);
    if (kept <= Math.abs(ladder[best].colX - colX) + slack) return current;
  }
  return best;
}

/**
 * What a press at `column` of the strip under the chart takes hold of, where
 * the window on show reaches from `left` to `right`: one of its edges
 * ("left", "right": dragging changes the scale), the window itself ("move")
 * or nothing ("centre": the window is centred there). An edge is taken
 * within `reach` columns outside it and as far inside, but no further in
 * than a quarter of the window, so that the middle always moves it. A window
 * narrower than two reaches is moved within one reach of its middle and
 * resized from the reach beyond that on either side.
 */
export function stripZone(column, left, right, reach) {
  const size = right - left;
  if (size < 2 * reach) {
    const away = column - (left + right) / 2;
    if (Math.abs(away) <= reach) return "move";
    if (Math.abs(away) <= 2 * reach) return away < 0 ? "left" : "right";
    return "centre";
  }
  const inward = Math.min(reach, size / 4);
  if (column >= left - reach && column <= left + inward) return "left";
  if (column <= right + reach && column >= right - inward) return "right";
  return column > left && column < right ? "move" : "centre";
}

function createColumns(width) {
  return {
    first: new Float64Array(width),
    last: new Float64Array(width),
    min: new Float64Array(width),
    max: new Float64Array(width),
    count: new Float64Array(width),
  };
}

/**
 * Light the rows of the one-pixel line from (p, a) to (j, b), j > p, as one
 * vertical run per column. For neighbouring columns this is the usual integer
 * line: the first half of the rows in column p, the rest in column j.
 */
function connect(top, bot, p, a, j, b) {
  if (a === b) {
    for (let c = p + 1; c < j; c++) {
      if (a < top[c]) top[c] = a;
      if (a > bot[c]) bot[c] = a;
    }
    return;
  }
  const slope = (b - a) / (j - p);
  const sign = b > a ? 1 : -1;
  for (let c = p; c <= j; c++) {
    const start = Math.round(a + slope * (Math.max(p, c - 0.5) - p));
    let end = c === j ? b : Math.round(a + slope * (Math.min(j, c + 0.5) - p)) - sign;
    if ((end - start) * sign < 0) end = start;
    const low = start < end ? start : end;
    const high = start < end ? end : start;
    if (low < top[c]) top[c] = low;
    if (high > bot[c]) bot[c] = high;
  }
}

/**
 * Turn per-column reductions into one run of rows per pixel column.
 * `top[c] > bot[c]` marks a column with nothing to draw.
 */
export function rasterColumns(columns, width, rows, yLow, yHigh, top, bot) {
  const { first, last, min, max, count } = columns;
  const { by, top: topY, perUnit: k } = rowScale(yLow, yHigh, rows);
  top.fill(EMPTY_TOP, 0, width);
  bot.fill(-1, 0, width);
  let previous = -1;
  let previousRow = 0;
  for (let c = 0; c < width; c++) {
    if (!(count[c] > 0)) continue;
    const high = Math.round((topY - max[c] * by) * k);
    const low = Math.round((topY - min[c] * by) * k);
    if (high < top[c]) top[c] = high;
    if (low > bot[c]) bot[c] = low;
    if (previous >= 0)
      connect(top, bot, previous, previousRow, c, Math.round((topY - first[c] * by) * k));
    previous = c;
    previousRow = Math.round((topY - last[c] * by) * k);
  }
}

function paintRuns(context, top, bot, width, rows) {
  for (let c = 0; c < width; c++) {
    let t = top[c];
    let b = bot[c];
    if (b < t) continue;
    if (t < 0) t = 0;
    if (b > rows - 1) b = rows - 1;
    if (b >= t) context.fillRect(c, t, 1, b - t + 1);
  }
}

function element(tag, className, parent) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  parent?.append(node);
  return node;
}

class Viewer {
  constructor(container, options) {
    if (!(container instanceof HTMLElement)) throw new TypeError("mountViewer needs an element");
    this.container = container;
    this.options = options;
    /** The reader module, for pages that want to query a file themselves. */
    this.chartfile = { ChartFile, blobSource, bufferSource, buildChartFile, httpSource };
    /** @type {ChartFile | null} */
    this.chart = null;
    /**
     * Milliseconds from navigation start to the first exact whole-series
     * paint; null until there has been one.
     */
    this.firstPaintMs = null;
    this.columns = 0;
    this.rows = 0;

    this._ladder = [];
    this._fitZi = 0;
    this._zi = 0;
    this._k0 = 0;
    this._tiles = [];
    this._overview = null;
    this._inflight = null;
    this._queue = [];
    this._clock = 0;
    this._direction = 0;
    this._viewCost = { requests: 0, bytes: 0, asked: false };
    this._failed = false;
    this._prefetchOn = options.prefetch !== false;
    this._openSeq = 0;
    this._viewSeq = 0;
    this._frameViewSeq = 0;
    this._raf = 0;
    this._dirty = false;
    this._yLock = options.yLock === true;
    this._wheel = 0;
    this._wheelColumn = 0;
    this._wheelPan = 0;
    this._pointers = new Map();
    this._gesture = null;
    this._motion = [];
    this._lastMoveTs = 0;
    this._interactionAt = 0;
    this._awaiting = null;
    this._shown = { exact: false, mode: "", points: 0 };
    this._last = { answerMs: null, requests: 0, bytes: 0, cached: false };
    this._hudAt = 0;
    this._prefetchTimer = 0;
    this._trace = null;
    this._firstPaintWaiters = [];
    this._openAbort = null;
    this._superseded = null;
    this._destroyed = false;
    // Ends the listeners on the container, which outlives the viewer.
    this._lifecycle = new AbortController();
    this._scratch = createColumns(1);
    this._exactColumns = createColumns(1);
    this._top = new Int32Array(1);
    this._bot = new Int32Array(1);
    this._colors = { ...LIGHT };

    this._build();
    this.refreshTheme();
    /** Resolves after the first paint of the initial source's data: see `open`. */
    this.ready = options.source ? this.open(options.source) : Promise.resolve();
    this.ready.catch(() => {});
  }

  // ── Public API ────────────────────────────────────────────────────────────

  /**
   * Open a chart file: `{ url }` (HTTP range requests), `{ file }` (a `File` or
   * `Blob`), `{ bytes }` (an `ArrayBuffer` or `Uint8Array`) or `{ chart }` (an
   * open `ChartFile`). Resolves after the first paint of this source's data:
   * the reader's answer for the viewport on screen, which is the whole series
   * unless the user zoomed or panned while the file was opening (at once for a
   * file with no points). Rejects with the error that stopped the file from
   * opening or its first viewport from being read, and with a
   * `ViewerSupersededError` when another source is opened or the viewer is
   * destroyed first.
   */
  async open(source) {
    if (this._destroyed) throw new ViewerSupersededError("the viewer was destroyed");
    const sequence = this._supersede("another source was opened before this one was shown");
    const startedAt = performance.now();
    const abort = new AbortController();
    this._openAbort = abort;
    this.chart = null;
    this._entered = false;
    this._tiles = [];
    this._overview = null;
    this._firstPaintPending = true;
    // Nothing of the previous source is on show any more.
    this._zi = 0;
    this._k0 = 0;
    this._shown = { exact: false, mode: "", points: 0 };
    this._last = { answerMs: null, requests: 0, bytes: 0, cached: false };
    this._failed = false;
    this._label = source.label ?? source.file?.name ?? source.url ?? "";
    this._message("Opening…");
    this._invalidate();
    // Registered before the file is read: a file with no points is ready
    // during setup. Only this source's paint, failure or replacement settles it.
    const painted = new Promise((done, fail) => this._firstPaintWaiters.push({ done, fail }));
    painted.catch(() => {});
    try {
      let chart = source.chart;
      if (!chart) {
        // The signal ends the requests of this source, the first download
        // included, when the source is replaced or the viewer destroyed.
        const bytes = source.url
          ? httpSource(source.url, { signal: abort.signal })
          : source.file
            ? blobSource(source.file)
            : source.bytes
              ? bufferSource(source.bytes)
              : null;
        if (!bytes) throw new TypeError("source needs url, file, bytes or chart");
        // Whichever comes first: the file, or this source being replaced. A
        // read that cannot be cancelled (a local file) is left to finish.
        const opening = ChartFile.open(bytes, this.options.reader);
        opening.catch(() => {});
        chart = await Promise.race([opening, painted]);
      }
      if (sequence === this._openSeq) {
        this.chart = chart;
        this._openedAt = startedAt;
        this._setup();
      }
    } catch (error) {
      // Replaced while it was opening: `painted` holds the reason.
      if (sequence === this._openSeq) {
        this._fail(error);
        throw error;
      }
    }
    await painted;
  }

  /**
   * Build a series in the browser with `buildChartFile` and open it. Settles
   * as `open()` does.
   */
  async generate(points = this.options.generatePoints ?? 5_000_000) {
    if (this._destroyed) throw new ViewerSupersededError("the viewer was destroyed");
    const sequence = this._supersede("another source was opened before this one was shown");
    this._message(`Generating ${integer.format(points)} points…`);
    await new Promise((done) => setTimeout(done, 30));
    // Another source was chosen in the meantime: it stays.
    if (sequence !== this._openSeq) throw this._superseded;
    const startedAt = performance.now();
    const y = new Float32Array(points);
    const random = mulberry32(20261226);
    let level = 0;
    let burst = 0;
    for (let i = 0; i < points; i++) {
      // A slow random walk, two periodic components and rare decaying bursts:
      // enough structure to be worth zooming into at every scale.
      level += (random() - 0.5) * 0.4 - level * 2e-6;
      if (random() < 4e-6) burst = 40 + random() * 160;
      burst *= 0.9995;
      y[i] =
        level + 6 * Math.sin(i * 2e-5) + 1.5 * Math.sin(i * 0.013) + (random() - 0.5) * (1 + burst);
    }
    const bytes = buildChartFile({
      y,
      xStart: 0,
      xStep: 0.001,
      meta: {
        name: `Generated in this browser: ${integer.format(points)} points`,
        kind: "generated",
        xUnit: "s",
        yUnit: "arbitrary",
      },
    });
    this._generatedMs = performance.now() - startedAt;
    await this.open({ bytes, label: `generated · ${integer.format(points)} points` });
  }

  /** Show the whole series. */
  reset() {
    if (!this._entered) return;
    const fit = this._fit();
    this._setView(fit.zi, fit.k0);
  }

  /** Zoom by ladder steps (positive zooms in) around a device-pixel column. */
  zoom(steps, column = Math.floor(this.columns / 2)) {
    if (!this._entered || steps === 0) return;
    const zi = Math.min(this._ladder.length - 1, Math.max(this._fitZi, this._zi + steps));
    if (zi === this._zi) return;
    const from = this._ladder[this._zi];
    const anchor = (this._k0 + column + 0.5) * from.colX;
    this._zoomTo(zi, anchor, column);
  }

  /** Pan by whole device-pixel columns (positive moves later in the series). */
  pan(columns) {
    if (!this._entered || columns === 0) return;
    this._setView(this._zi, this._k0 + Math.round(columns));
  }

  setYLock(locked) {
    this._yLock = Boolean(locked);
    if (this._lockInput) this._lockInput.checked = this._yLock;
    this._invalidate();
  }

  /** Re-read the colour custom properties, after a theme change. */
  refreshTheme() {
    const style = getComputedStyle(this.container);
    const fallback = matchMedia?.("(prefers-color-scheme: dark)").matches ? DARK : LIGHT;
    for (const name of Object.keys(LIGHT)) {
      this._colors[name] = style.getPropertyValue(`--vzc-${name}`).trim() || fallback[name];
    }
    this._invalidate();
  }

  /** What the HUD shows, as data. */
  get stats() {
    const chart = this.chart;
    // Entered: a file with points is laid out at the current width.
    const entered = chart !== null && this._entered;
    const view = entered ? this._interval() : null;
    return {
      columns: this.columns,
      pointsInView: this._shown.points,
      totalPoints: chart?.count ?? 0,
      mode: this._shown.mode,
      // Buckets of the level in each column: 1 on an ordinary step, more on
      // the whole-series step when that fills the width better.
      bucketsPerColumn: entered ? this._ladder[this._zi].m : 1,
      exact: this._shown.exact,
      // An exact answer is on its way, or will be asked for at the first layout.
      pending: this._awaiting !== null || (chart !== null && chart.count > 0 && !this._entered),
      // The window on screen could not be read; another move asks again.
      failed: this._failed === true,
      level: entered ? this._ladder[this._zi].level : null,
      xMin: view?.xMin ?? null,
      xMax: view?.xMax ?? null,
      answerMs: this._last.answerMs,
      lastRequests: this._last.requests,
      lastBytes: this._last.bytes,
      lastFromMemory: this._last.cached,
      totalRequests: chart?.stats.requests ?? 0,
      totalBytes: chart?.stats.bytesFetched ?? 0,
      // A host that ignores Range sent the whole file once; every read since
      // came from memory. Absent in readers that do not report it.
      wholeFile: chart?.stats.wholeFile === true,
      bytesDownloaded: chart?.stats.bytesDownloaded ?? null,
      fps: this._fps(),
      firstPaintMs: this.firstPaintMs,
    };
  }

  /**
   * Take the viewer out of its container. Whatever was pending (`ready`, an
   * `open()`, a `runTrace()`) rejects with a `ViewerSupersededError`, requests
   * in flight are cancelled and the listeners on the container are removed.
   */
  destroy() {
    if (this._destroyed) return;
    this._supersede("the viewer was destroyed");
    this._destroyed = true;
    this.chart = null;
    this._lifecycle.abort();
    cancelAnimationFrame(this._raf);
    this._observer.disconnect();
    this._themeQuery?.removeEventListener("change", this._onTheme);
    this.container.classList.remove("vzc-root", "vzc-dropping");
    this.container.replaceChildren();
  }

  /**
   * Replay a seeded sequence of pans and zooms, one interaction per animation
   * frame, and return what was measured. Gestures are runs of pans or zoom
   * steps; after each gesture the trace waits for the exact picture.
   *
   * `frames.interval[i]` is the time between animation frames i-1 and i,
   * `frames.work[i]` the script time spent inside frame i (interaction plus
   * drawing), `frames.moving[i]` whether an interaction ran in it. A step's
   * `exactMs` is the time from its interaction to the exact paint of its
   * viewport. It is null when a later interaction replaced that viewport
   * first, and when the reader's answer was approximate: that time is in
   * `approximateMs`, and never counted as time to an exact picture.
   */
  runTrace(seed = 1, steps = 600, options = {}) {
    if (!this._entered) {
      return Promise.reject(new Error("open a file that holds points before running a trace"));
    }
    if (this._trace) return Promise.reject(new Error("a trace is already running"));
    return new Promise((done, fail) => {
      this.reset();
      this._trace = new Trace(this, seed, steps, options, done, fail);
      this._schedule();
    }).finally(() => {
      this._prefetchOn = this.options.prefetch !== false;
    });
  }

  // ── Construction ──────────────────────────────────────────────────────────

  _build() {
    const { container, options } = this;
    if (!document.getElementById(STYLE_ID)) {
      const style = element("style");
      style.id = STYLE_ID;
      style.textContent = STYLE;
      document.head.append(style);
    }
    container.classList.add("vzc-root");
    container.replaceChildren();

    if (options.controls !== false) {
      const bar = element("div", "vzc-bar", container);
      const open = element("button", "", bar);
      open.type = "button";
      open.textContent = "Open .vzc…";
      const input = element("input", "", bar);
      input.type = "file";
      input.accept = ".vzc,application/octet-stream";
      input.hidden = true;
      open.addEventListener("click", () => input.click());
      input.addEventListener("change", () => {
        const file = input.files?.[0];
        if (file) this.open({ file }).catch(() => {});
        input.value = "";
      });
      const generate = element("button", "", bar);
      generate.type = "button";
      const points = options.generatePoints ?? 5_000_000;
      generate.textContent = `Generate ${compact.format(points)} points`;
      generate.addEventListener("click", () => this.generate(points).catch(() => {}));
      const lock = element("label", "", bar);
      this._lockInput = element("input", "", lock);
      this._lockInput.type = "checkbox";
      this._lockInput.checked = this._yLock;
      lock.append("Lock y to file range");
      this._lockInput.addEventListener("change", () => this.setYLock(this._lockInput.checked));
      const reset = element("button", "", bar);
      reset.type = "button";
      reset.textContent = "Whole series";
      reset.addEventListener("click", () => this.reset());
      this._title = element("div", "vzc-title", bar);
    }

    const plot = element("div", "vzc-plot", container);
    this._canvas = element("canvas", "vzc-canvas", plot);
    this._canvas.tabIndex = 0;
    this._canvas.setAttribute("role", "img");
    this._canvas.setAttribute(
      "aria-label",
      "Time series chart. Arrow keys pan, plus and minus zoom, Home shows the whole series.",
    );
    this._context = this._canvas.getContext("2d", { alpha: false });
    this._messageNode = element("div", "vzc-message", plot);
    this._messageNode.setAttribute("role", "status");
    this._message("Drop a .vzc file here, or open one.");

    if (options.overview !== false) {
      this._overviewCanvas = element("canvas", "vzc-overview", container);
      this._overviewCanvas.setAttribute(
        "aria-label",
        "Whole series with the visible window marked",
      );
      this._overviewContext = this._overviewCanvas.getContext("2d", { alpha: false });
      this._bindOverview();
    }
    if (options.hud !== false) {
      this._hud = element("div", "vzc-hud", container);
      this._hudCells = {};
      for (const name of ["range", "view", "answer", "last", "total", "fps"]) {
        const wide = name === "range" || name === "view";
        this._hudCells[name] = element("div", wide ? "vzc-wide" : "", this._hud);
      }
    }

    this._bindCanvas();
    if (options.drop !== false) this._bindDrop();

    this._observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target !== this._canvas) continue;
        const box = entry.devicePixelContentBoxSize?.[0];
        const ratio = window.devicePixelRatio || 1;
        let width = Math.round(entry.contentRect.width * ratio);
        let height = Math.round(entry.contentRect.height * ratio);
        // The device-pixel box is the exact size when the scale is fractional.
        // Under device emulation it can report CSS pixels; then it is ignored.
        if (box && Math.abs(box.inlineSize - width) <= 2 && Math.abs(box.blockSize - height) <= 2) {
          width = box.inlineSize;
          height = box.blockSize;
        }
        this._resize(Math.max(1, width), Math.max(1, height));
      }
    });
    try {
      this._observer.observe(this._canvas, { box: "device-pixel-content-box" });
    } catch {
      this._observer.observe(this._canvas);
    }
    this._onTheme = () => this.refreshTheme();
    this._themeQuery = matchMedia?.("(prefers-color-scheme: dark)");
    this._themeQuery?.addEventListener("change", this._onTheme);
  }

  _bindCanvas() {
    const canvas = this._canvas;
    const columnOf = (event) => {
      const box = canvas.getBoundingClientRect();
      const column = Math.floor(((event.clientX - box.left) / box.width) * this.columns);
      return Math.min(this.columns - 1, Math.max(0, column));
    };
    const scale = () => this.columns / canvas.getBoundingClientRect().width;

    canvas.addEventListener(
      "wheel",
      (event) => {
        if (!this._entered) return;
        event.preventDefault();
        const unit = event.deltaMode === 1 ? 33 : event.deltaMode === 2 ? 300 : 1;
        if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
          this._wheelPan += (event.deltaX || event.deltaY) * unit * scale();
        } else {
          // A mouse notch is about 100 units; trackpads and pinch (ctrl) send
          // many small ones, which add up to the same steps.
          this._wheel += event.deltaY * unit * (event.ctrlKey ? 8 : 1);
          this._wheelColumn = columnOf(event);
        }
        this._schedule();
      },
      { passive: false },
    );

    canvas.addEventListener("pointerdown", (event) => {
      if (!this._entered || (event.pointerType === "mouse" && event.button !== 0)) return;
      canvas.setPointerCapture(event.pointerId);
      this._pointers.set(event.pointerId, event.clientX);
      this._beginGesture();
    });
    canvas.addEventListener("pointermove", (event) => {
      if (!this._pointers.has(event.pointerId)) return;
      this._pointers.set(event.pointerId, event.clientX);
      const gesture = this._gesture;
      if (!gesture) return;
      const box = canvas.getBoundingClientRect();
      const xs = [...this._pointers.values()];
      if (gesture.pinch && xs.length >= 2) {
        const spread = Math.max(8, Math.abs(xs[0] - xs[1]));
        const middle = (((xs[0] + xs[1]) / 2 - box.left) / box.width) * this.columns;
        const steps = Math.round(2 * Math.log2(spread / gesture.spread));
        const zi = Math.min(this._ladder.length - 1, Math.max(this._fitZi, gesture.zi + steps));
        this._zoomTo(zi, gesture.anchor, Math.min(this.columns - 1, Math.max(0, middle)));
      } else if (!gesture.pinch) {
        const moved = Math.round((xs[0] - gesture.x) * scale());
        this._setView(gesture.zi, gesture.k0 - moved);
      }
    });
    const release = (event) => {
      if (!this._pointers.delete(event.pointerId)) return;
      this._beginGesture();
    };
    canvas.addEventListener("pointerup", release);
    canvas.addEventListener("pointercancel", release);
    canvas.addEventListener("dblclick", () => this.reset());

    canvas.addEventListener("keydown", (event) => {
      if (!this._entered || event.ctrlKey || event.metaKey || event.altKey) return;
      const page = event.shiftKey ? 0.5 : 0.1;
      const key = event.key;
      if (key === "ArrowLeft") this.pan(-Math.max(1, Math.round(this.columns * page)));
      else if (key === "ArrowRight") this.pan(Math.max(1, Math.round(this.columns * page)));
      else if (key === "PageUp") this.pan(-this.columns);
      else if (key === "PageDown") this.pan(this.columns);
      else if (key === "+" || key === "=" || key === "ArrowUp") this.zoom(1);
      else if (key === "-" || key === "_" || key === "ArrowDown") this.zoom(-1);
      else if (key === "Home" || key === "0") this.reset();
      else if (key === "l" || key === "L") this.setYLock(!this._yLock);
      else return;
      event.preventDefault();
    });
  }

  _beginGesture() {
    const xs = [...this._pointers.values()];
    this._canvas.classList.toggle("vzc-dragging", xs.length > 0);
    if (xs.length === 0) {
      this._gesture = null;
      return;
    }
    const box = this._canvas.getBoundingClientRect();
    const gesture = { zi: this._zi, k0: this._k0, x: xs[0], pinch: xs.length >= 2 };
    if (gesture.pinch) {
      const middle = (((xs[0] + xs[1]) / 2 - box.left) / box.width) * this.columns;
      gesture.spread = Math.max(8, Math.abs(xs[0] - xs[1]));
      gesture.anchor = (this._k0 + middle) * this._ladder[this._zi].colX;
    }
    this._gesture = gesture;
  }

  _bindOverview() {
    const canvas = this._overviewCanvas;
    let drag = null;
    /** Where the pointer is on the strip, and what the window is there. */
    const place = (event) => {
      const fit = this._fit();
      const box = canvas.getBoundingClientRect();
      const perPixel = this.columns / box.width;
      const fitColX = this._ladder[fit.zi].colX;
      const colX = this._ladder[this._zi].colX;
      const left = (this._k0 * colX) / fitColX - fit.k0;
      const right = ((this._k0 + this.columns) * colX) / fitColX - fit.k0;
      // The pointer is held while it is dragged, also beyond the strip's ends.
      const column = Math.min(this.columns, Math.max(0, (event.clientX - box.left) * perPixel));
      // A finger covers more than a mouse pointer points at.
      const reach = (event.pointerType === "touch" ? STRIP_REACH_TOUCH : STRIP_REACH) * perPixel;
      let zone = stripZone(column, left, right, reach);
      // The window that shows everything has nowhere to move to. A drag
      // inside it changes the scale as well: it takes "either" edge, the
      // one the pointer then moves away from.
      if (zone === "move" && this._zi === this._fitZi) zone = "either";
      return { fit, fitColX, perPixel, left, right, column, reach, zone };
    };
    const cursorOf = (zone) =>
      zone === "move" ? "grab" : zone === "centre" ? "pointer" : "ew-resize";
    const moveTo = (at) => {
      const centre = (at.fit.k0 + at.column - drag.offset) * at.fitColX;
      const colX = this._ladder[this._zi].colX;
      this._setView(this._zi, Math.round(centre / colX - this.columns / 2));
    };
    /**
     * An edge of the window (`side`) follows the pointer; the other edge,
     * at `anchor` (x from the origin), stays. The window goes to the ladder
     * step whose width is nearest to `size` columns of the strip, through
     * the same path as a pinch: every view on the way is one the reader
     * answers. The limits of every view hold here too, and they can move
     * the edge that stays: the whole series is the one fitted view, and no
     * view reaches further beyond either end of the data than half its
     * width.
     */
    const resize = (at, side, anchor, size) => {
      // Not narrower than one column of the strip: it could not show less.
      const colX = (Math.max(1, size) * at.fitColX) / this.columns;
      const perColumn = at.fitColX / this.columns;
      const slack = STRIP_SLACK * at.perPixel * perColumn;
      // From the whole series, a drag longer than a press can tremble
      // already takes the next step: the drag is seen to do something.
      const leave = drag.whole ? at.reach * perColumn : Infinity;
      const zi = resizeStep(this._ladder, this._fitZi, colX, this._zi, slack, leave);
      // The edge that stays is a column edge: the left one of column 0, or
      // the right one of the last column.
      this._zoomTo(zi, anchor, side === "right" ? -0.5 : this.columns - 0.5);
    };
    const resizeTo = (at) => {
      if (drag.zone === "either") {
        // From the whole series, by as much as the pointer has gone from
        // where it was pressed, to the nearest step. Going right brings the
        // left edge in, going left the right one; back where it began, it
        // is the whole series.
        const gone = at.column - drag.start;
        const side = gone > 0 ? "left" : "right";
        const stays = side === "left" ? at.fit.k0 + this.columns : at.fit.k0;
        resize(at, side, stays * at.fitColX, this.columns - Math.abs(gone));
        return;
      }
      const edge = at.column - drag.offset;
      // Where the edge that stays is on the strip.
      const fixed = drag.anchor / at.fitColX - at.fit.k0;
      resize(at, drag.zone, drag.anchor, drag.zone === "right" ? edge - fixed : fixed - edge);
    };
    canvas.addEventListener("pointerdown", (event) => {
      if (!this._entered || drag) return;
      if (event.pointerType === "mouse" && event.button !== 0) return;
      canvas.setPointerCapture(event.pointerId);
      const at = place(event);
      drag = {
        id: event.pointerId,
        zone: at.zone,
        chart: this.chart,
        whole: this._zi === this._fitZi,
      };
      if (at.zone === "left" || at.zone === "right") {
        const colX = this._ladder[this._zi].colX;
        // Taken from the view, not from the pixels: the edge that stays, as
        // x from the origin, and how far from the other edge the pointer
        // took hold.
        drag.anchor = (at.zone === "right" ? this._k0 : this._k0 + this.columns) * colX;
        drag.offset = at.column - (at.zone === "right" ? at.right : at.left);
        canvas.style.cursor = "ew-resize";
        return;
      }
      if (at.zone === "either") {
        // Nothing changes until the pointer moves: a click is not a drag.
        drag.start = at.column;
        canvas.style.cursor = "ew-resize";
        return;
      }
      // Grab the window where it was touched; a press outside centres it there.
      drag.offset = at.zone === "move" ? at.column - (at.left + at.right) / 2 : 0;
      canvas.style.cursor = at.zone === "move" ? "grabbing" : cursorOf(at.zone);
      moveTo(at);
    });
    canvas.addEventListener("pointermove", (event) => {
      if (!this._entered) return;
      if (!drag) {
        canvas.style.cursor = cursorOf(place(event).zone);
        return;
      }
      // Another finger, or a drag begun on a file that is no longer open.
      if (event.pointerId !== drag.id || drag.chart !== this.chart) return;
      if (drag.zone === "move" || drag.zone === "centre") moveTo(place(event));
      else resizeTo(place(event));
    });
    const end = (event) => {
      if (!drag || event.pointerId !== drag.id) return;
      drag = null;
      if (this._entered) canvas.style.cursor = cursorOf(place(event).zone);
    };
    canvas.addEventListener("pointerup", end);
    canvas.addEventListener("pointercancel", end);
    // However the hold on the pointer ended, the drag is over.
    canvas.addEventListener("lostpointercapture", end);
  }

  _bindDrop() {
    const { container } = this;
    // The container is the page's, not the viewer's: these listeners are
    // taken off it again in destroy().
    const lifetime = { signal: this._lifecycle.signal };
    let depth = 0;
    const hasFile = (event) => [...(event.dataTransfer?.types ?? [])].includes("Files");
    container.addEventListener(
      "dragenter",
      (event) => {
        if (!hasFile(event)) return;
        depth++;
        container.classList.add("vzc-dropping");
      },
      lifetime,
    );
    container.addEventListener(
      "dragover",
      (event) => {
        if (hasFile(event)) event.preventDefault();
      },
      lifetime,
    );
    container.addEventListener(
      "dragleave",
      () => {
        depth = Math.max(0, depth - 1);
        if (depth === 0) container.classList.remove("vzc-dropping");
      },
      lifetime,
    );
    container.addEventListener(
      "drop",
      (event) => {
        depth = 0;
        container.classList.remove("vzc-dropping");
        const file = event.dataTransfer?.files?.[0];
        if (!file) return;
        event.preventDefault();
        this.open({ file }).catch(() => {});
      },
      lifetime,
    );
  }

  // ── View state ────────────────────────────────────────────────────────────

  _setup() {
    const { chart } = this;
    const header = chart.header;
    this._uniform = header.mode === "uniform";
    this._origin = this._uniform ? header.x.start : header.origin;
    this._span = this._uniform ? chart.count * header.x.step : chart.xMax - this._origin;
    if (!(this._span > 0)) this._span = this._uniform ? header.x.step : 1;
    this._base = buildLadder(header, this._span);
    this._ladder = this._base;
    this._fitSteps = new Map();
    // How far apart the numbers x can hold are at the far end of the series,
    // in samples: 2.4e-5 for 100 Hz at epoch seconds, 2 at 1e16 with a step
    // of 1. Raw viewports are rounded by about this much: see _gridless.
    const far = this._uniform
      ? Math.max(Math.abs(header.x.start), Math.abs(header.x.start + this._span))
      : 0;
    this._xSpacing = this._uniform ? (nextUp(far) - far) / header.x.step : 0;
    this._time = timeAxisOf(header.meta);
    if (this._title) {
      const name = header.meta?.name ?? this._label;
      this._title.textContent = name;
      this._title.title = name;
    }
    this._message(chart.count === 0 ? "This file holds no points." : "");
    this._emit("open", { chart, header, label: this._label });
    if (chart.count === 0) {
      // Nothing to wait for and nothing to navigate: the file is shown, as an
      // empty chart, the moment it is open.
      this._firstPaintPending = false;
      this._shown = { exact: true, mode: "", points: 0 };
      for (const waiter of this._firstPaintWaiters.splice(0)) waiter.done();
      this._invalidate();
      return;
    }
    if (this.columns > 0) this._enter();
  }

  /** Start at the whole series for the current canvas width. */
  _enter() {
    this._layout();
    this._entered = true;
    this._setView(0, this._fitView.k0, true);
  }

  /**
   * Build the ladder for the current width: the whole-series step first, then
   * every step of the file that is clearly finer.
   *
   * The whole-series step is chosen to fill the width. Levels step by 1.33× or
   * 1.5×, so one bucket per column can leave a third of the chart empty; an
   * aligned viewport may put `m` whole buckets in each column instead, which
   * is just as exact. The step is the level and `m` that fill at least
   * FIT_FILL of the width with the smallest `m` (the fewest records to read).
   * A series small enough to read raw gets columns of exactly span / width,
   * and so does a short series that no level fits that well.
   */
  _layout() {
    const width = this.columns;
    const count = this.chart.count;
    let fit = null;
    let used = width;
    if (count > 64 * width) {
      // In the unit of the buckets: samples, or x for a file with its own.
      const best = this._uniform
        ? fitStep(this._base, count, count - 1, width)
        : fitStep(this._base, this._span, this._span, width);
      // A short series that no level fits well is read raw instead.
      if (best && (best.good || count > FIT_RAW_POINTS * width)) {
        const key = `${best.step.level}:${best.m}`;
        fit = best.m === 1 ? best.step : this._fitSteps.get(key);
        if (!fit) {
          fit = { colX: best.m * best.step.colX, level: best.step.level, m: best.m };
          this._fitSteps.set(key, fit);
        }
        used = best.columns;
      }
    }
    if (!fit) {
      const key = `raw:${width}`;
      fit = this._fitSteps.get(key) ?? {
        colX: (this._span / width) * (1 + 1e-9),
        level: -1,
        m: 1,
        rawLimit: count,
      };
      this._fitSteps.set(key, fit);
    }
    this._ladder = [fit];
    for (const entry of this._base) {
      if (entry !== fit && entry.colX <= fit.colX / 1.2) this._ladder.push(entry);
    }
    this._fitView = { zi: 0, k0: -Math.floor(Math.max(0, width - used) / 2) };
    this._fitZi = 0;

    // Steps are numbered afresh; answers follow their step or are dropped.
    this._inflight?.controller.abort();
    this._inflight = null;
    this._queue.length = 0;
    this._layoutVersion = (this._layoutVersion ?? 0) + 1;
    this._tiles = this._tiles.filter((tile) => {
      tile.zi = this._ladder.indexOf(tile.step);
      return tile.zi >= 0;
    });
    this._overview = null;
  }

  /** The whole-series view: step 0, centred. */
  _fit() {
    return this._fitView;
  }

  _key() {
    return `${this._zi}:${this._k0}`;
  }

  _setView(zi, k0, force = false) {
    // Before the first layout, and for a file with no points, there is no
    // view to set and no answer that could end the wait for one.
    if (!this._entered) return;
    const colX = this._ladder[zi].colX;
    const half = Math.floor(this.columns / 2);
    const most = Math.max(-half, Math.ceil(this._span / colX) - (this.columns - half));
    k0 = Math.min(most, Math.max(-half, Math.round(k0)));
    // The whole-series step shows everything already: it does not pan.
    if (zi === 0) k0 = this._fitView.k0;
    if (!force && zi === this._zi && k0 === this._k0) return;
    this._direction = zi === this._zi ? Math.sign(k0 - this._k0) : 0;
    this._zi = zi;
    this._k0 = k0;
    this._viewSeq++;
    this._interactionAt = performance.now();
    this._awaiting = this._key();
    this._viewCost = { requests: 0, bytes: 0, asked: false };
    this._failed = false;
    this._queue.length = 0;
    clearTimeout(this._prefetchTimer);
    this._invalidate();
  }

  /** Change level keeping `anchor` (x relative to the origin) under `column`. */
  _zoomTo(zi, anchor, column) {
    const entry = this._ladder[zi];
    const left = anchor - (column + 0.5) * entry.colX;
    let k0 = Math.round(left / entry.colX);
    if (entry.level >= 0 && entry.m === 1) {
      // The reader decides which aligned viewport is nearest.
      const snapped = this.chart.snap({
        xMin: this._origin + left,
        xMax: this._origin + left + this.columns * entry.colX,
        width: this.columns,
      });
      if (snapped.aligned.level === entry.level) k0 = snapped.aligned.firstBucket;
    }
    this._setView(zi, k0);
  }

  /**
   * The reader's viewport for `width` columns of a ladder step starting at
   * column `k0`. Columns are counted from the file's origin, so two answers on
   * the same step share one column grid and can be joined or cut exactly.
   */
  _viewport(zi, k0, width) {
    const entry = this._ladder[zi];
    if (this._uniform) {
      const { start, step } = this.chart.header.x;
      const samples = entry.colX / step;
      if (entry.level >= 0) {
        return {
          xMin: start + k0 * samples * step,
          xMax: start + (k0 + width) * samples * step,
          width,
          aligned: { level: entry.level, firstBucket: k0 * entry.m, bucketsPerColumn: entry.m },
        };
      }
      // Raw columns. A third of a sample to the left keeps every column edge
      // clear of a sample index, so rounding in x cannot move a point between
      // columns and the grid stays the same wherever the answer starts.
      const low = k0 * samples - 1 / 3;
      const high = (k0 + width) * samples - 1 / 3;
      let xMin = start + low * step;
      let xMax = start + high * step;
      // That holds while x can express a third of a sample. At a large origin
      // it cannot, and the bounds round: [1e16 - 1/3, 1e16 + 2.67) becomes
      // [1e16, 1e16 + 2), which would leave the third sample out. The reader
      // turns the bounds back into sample numbers (as below); they are moved
      // outwards, one representable number at a time, until that takes in
      // every sample the window is meant to hold.
      const count = this.chart.count;
      const first = Math.min(count, Math.max(0, Math.ceil(low)));
      const end = Math.min(count, Math.max(0, Math.ceil(high)));
      if (end > first) {
        const firstRead = () => Math.ceil((xMin - start) / step);
        const endRead = () =>
          Math.ceil((xMin - start) / step + width * ((xMax - xMin) / step / width));
        for (let i = 0; i < 64 && firstRead() > first; i++) xMin = nextDown(xMin);
        for (let i = 0; i < 64 && endRead() < end; i++) xMax = nextUp(xMax);
      }
      if (!(xMax > xMin)) xMax = nextUp(xMin);
      return { xMin, xMax, width };
    }
    const viewport = {
      xMin: this._origin + k0 * entry.colX,
      xMax: this._origin + (k0 + width) * entry.colX,
      width,
    };
    if (entry.rawLimit !== undefined) {
      // The raw whole-series step: the bounds must take in the last point,
      // which rounding at a large origin can leave on the open right edge.
      viewport.xMin = Math.min(viewport.xMin, this.chart.xMin);
      for (let i = 0; i < 64 && !(viewport.xMax > this.chart.xMax); i++) {
        viewport.xMax = nextUp(viewport.xMax);
      }
    }
    if (entry.level >= 0) {
      viewport.aligned = {
        level: entry.level,
        firstBucket: k0 * entry.m,
        bucketsPerColumn: entry.m,
      };
    }
    return viewport;
  }

  _interval() {
    const colX = this._ladder[this._zi].colX;
    return {
      xMin: this._origin + this._k0 * colX,
      xMax: this._origin + (this._k0 + this.columns) * colX,
    };
  }

  /** Rough bytes a cold answer of `width` columns costs, to bound prefetching. */
  _costOf(zi, width) {
    const header = this.chart.header;
    const entry = this._ladder[zi];
    if (entry.level >= 0) return width * entry.m * header.recordBytes;
    const points = Math.min(header.count, (width * entry.colX * header.count) / this._span);
    return points * (header.y.byteLength / Math.max(1, header.count) + (this._uniform ? 0 : 8));
  }

  // ── Answers held in memory ────────────────────────────────────────────────
  //
  // An answer ("tile") is the reader's exact reduction of `width` columns of
  // one ladder step. The viewer asks for a little more than the window, so a
  // pan inside that margin is exact at once, with nothing to fetch.

  /** Columns fetched beyond each side of the window. */
  _margin(zi) {
    if (!this._prefetchOn || this._gridless(zi) || zi === 0) return 0;
    return Math.ceil(this.columns / (this._ladder[zi].level >= 0 ? 2 : 4));
  }

  /**
   * Raw columns of an explicit-x file are cut at x values computed from the
   * viewport's own edges, so two answers do not share a column grid to the
   * last bit. Such a step is only ever shown from an answer for exactly the
   * window, never from a wider or a neighbouring one.
   *
   * An evenly sampled file has one grid per raw step for as long as rounding
   * cannot carry a column edge across a sample. The bounds of a viewport and
   * the column width the reader derives from them are each rounded to what x
   * can hold, up to one and a half spacings of x between them; a step whose
   * nearest edge is closer to a sample than twice that is treated the same
   * way. That is every raw step at an origin like 1e16, and only the deepest
   * ones (columns of a sixteenth of a sample) for 48 kHz at epoch seconds.
   */
  _gridless(zi) {
    const entry = this._ladder[zi];
    if (entry.level >= 0) return false;
    if (!this._uniform) return true;
    entry.margin ??= edgeMargin(entry.colX / this.chart.header.x.step);
    return 3 * this._xSpacing >= entry.margin;
  }

  /** The tiles of a step that may be cut and joined to cover `[from, to)`. */
  _tilesAt(zi, from, to) {
    let tiles = this._tiles.filter((tile) => tile.zi === zi);
    if (this._overview?.zi === zi) tiles.push(this._overview);
    if (this._gridless(zi)) {
      tiles = tiles.filter((tile) => tile.k0 === from && tile.k0 + tile.width === to);
    }
    return tiles.sort((a, b) => a.k0 - b.k0);
  }

  /**
   * How far the tiles of a step reach without a hole: `right` is the first
   * column not covered going right from `from`, `left` the first column
   * covered going left from `to`. `[from, to)` is covered when `right >= to`.
   */
  _extent(zi, from, to) {
    const tiles = this._tilesAt(zi, from, to);
    let right = from;
    for (const tile of tiles) {
      if (tile.k0 > right) break;
      right = Math.max(right, tile.k0 + tile.width);
    }
    let left = to;
    tiles.sort((a, b) => b.k0 + b.width - (a.k0 + a.width));
    for (const tile of tiles) {
      if (tile.k0 + tile.width < left) break;
      left = Math.min(left, tile.k0);
    }
    return { left, right };
  }

  /**
   * Copy the window's columns out of the tiles of its step. Returns true when
   * every column was there: the result is then the exact picture.
   */
  _assemble() {
    const { _zi: zi, _k0: k0, columns: width } = this;
    const target = this._exactColumns;
    const end = k0 + width;
    let covered = k0;
    let exact = true;
    let mode = "";
    for (const tile of this._tilesAt(zi, k0, end)) {
      const from = Math.max(k0, tile.k0);
      const to = Math.min(end, tile.k0 + tile.width);
      if (to <= from) continue;
      if (from > covered) break;
      tile.used = ++this._clock;
      for (const name of COLUMN_FIELDS) {
        target[name].set(tile.columns[name].subarray(from - tile.k0, to - tile.k0), from - k0);
      }
      covered = Math.max(covered, to);
      exact &&= tile.exact;
      mode ||= tile.mode;
    }
    if (covered < end) return null;
    let points = 0;
    for (let c = 0; c < width; c++) points += target.count[c];
    return { columns: target, exact, mode, points };
  }

  // ── Fetching ──────────────────────────────────────────────────────────────

  /** Ask for whatever the window still lacks; otherwise look ahead. */
  _ensure() {
    const chart = this.chart;
    if (!chart || !this._entered || chart.count === 0 || this._failed) return;
    const { _zi: zi, _k0: k0, columns: width } = this;
    const end = k0 + width;
    const { left, right } = this._extent(zi, k0, end);
    if (right < end) {
      this._viewCost.asked = true;
      // The hull of the holes, widened by the margin where it meets an edge.
      const margin = this._margin(zi);
      const from = right === k0 ? k0 - margin : right;
      const to = left === end ? end + margin : left;
      this._want({ zi, k0: from, width: to - from, purpose: "view" });
      return;
    }
    if (!this._prefetchOn || this._inflight || zi === 0) return;
    // Covered. Fetch the next stretch before a pan in progress reaches the edge.
    const margin = this._margin(zi);
    const colX = this._ladder[zi].colX;
    const ahead = Math.ceil(width / (this._ladder[zi].level >= 0 ? 1 : 2));
    const needRight = right - end < margin / 2 && right * colX < this._span;
    const needLeft = k0 - left < margin / 2 && left > 0;
    if (needRight && (this._direction >= 0 || !needLeft)) {
      this._want({ zi, k0: right, width: ahead, purpose: "ahead" });
    } else if (needLeft) {
      this._want({ zi, k0: left - ahead, width: ahead, purpose: "ahead" });
    }
  }

  _want(request) {
    const running = this._inflight;
    if (running) {
      if (
        running.zi === request.zi &&
        running.k0 === request.k0 &&
        running.width === request.width
      ) {
        return;
      }
      if (request.purpose !== "view") return;
      // A request on this step that overlaps the window is still useful: let
      // it land, then ask again for what is left. Anything else is stale.
      const useful =
        running.zi === this._zi &&
        running.k0 < this._k0 + this.columns &&
        running.k0 + running.width > this._k0;
      if (useful) return;
      running.controller.abort();
      this._inflight = null;
    }
    this._start(request);
  }

  _start(request) {
    const chart = this.chart;
    const controller = new AbortController();
    const layout = this._layoutVersion;
    request.controller = controller;
    this._inflight = request;
    chart
      .view(this._viewport(request.zi, request.k0, request.width), {
        signal: controller.signal,
        // Only the raw whole-series step of a short series asks for more than
        // the reader's usual raw limit.
        rawLimit: this._ladder[request.zi].rawLimit,
      })
      .then((result) => {
        if (chart !== this.chart || layout !== this._layoutVersion) return;
        const tile = {
          step: this._ladder[request.zi],
          zi: request.zi,
          k0: request.k0,
          width: request.width,
          columns: result.columns,
          mode: result.mode,
          exact: result.exact,
          used: ++this._clock,
        };
        if (request.purpose === "view") {
          this._viewCost.requests += result.requests;
          this._viewCost.bytes += result.bytesFetched;
        }
        if (tile.zi === 0 && tile.k0 === this._fitView.k0 && tile.width === this.columns) {
          this._overview = tile;
        } else {
          this._tiles.push(tile);
          if (this._tiles.length > TILE_LIMIT) {
            let oldest = 0;
            for (let i = 1; i < this._tiles.length; i++) {
              if (this._tiles[i].used < this._tiles[oldest].used) oldest = i;
            }
            this._tiles.splice(oldest, 1);
          }
        }
        this._invalidate();
      })
      .catch((error) => {
        if (controller.signal.aborted || chart !== this.chart) return;
        this._fail(error);
      })
      .finally(() => {
        if (this._inflight !== request) return;
        this._inflight = null;
        if (chart !== this.chart) return;
        this._ensure();
        this._pump();
      });
  }

  /** Start the next queued background request once nothing else is running. */
  _pump() {
    while (!this._inflight && this._queue.length > 0) {
      const request = this._queue.shift();
      const { right } = this._extent(request.zi, request.k0, request.k0 + request.width);
      if (request.purpose !== "overview" && right >= request.k0 + request.width) continue;
      if (this._costOf(request.zi, request.width) > PREFETCH_MAX_BYTES) continue;
      this._start(request);
    }
  }

  /**
   * End what the current source had pending, because another one takes its
   * place or the viewer goes away: its download, its first-paint waiters and
   * a trace running on it. Returns the number of the operation that follows.
   */
  _supersede(reason) {
    const sequence = ++this._openSeq;
    const error = new ViewerSupersededError(reason);
    this._superseded = error;
    this._openAbort?.abort(error);
    this._openAbort = null;
    for (const waiter of this._firstPaintWaiters.splice(0)) waiter.fail(error);
    this._trace?.abort(error);
    this._cancelWork();
    return sequence;
  }

  _cancelWork() {
    this._inflight?.controller.abort();
    this._inflight = null;
    this._queue.length = 0;
    clearTimeout(this._prefetchTimer);
    this._awaiting = null;
  }

  /**
   * When idle: hold the two neighbouring zoom steps, so a notch is instant
   * (unless prefetching is off), and the whole-series picture for the strip.
   */
  _prefetch() {
    if (!this._entered || this._awaiting !== null) return;
    const { _zi: zi, _k0: k0, columns } = this;
    const centre = (k0 + columns / 2) * this._ladder[zi].colX;
    for (const next of this._prefetchOn ? [zi + 1, zi - 1] : []) {
      // Step 0 is the whole-series picture, fetched below when it is not held.
      if (next < 1 || next >= this._ladder.length) continue;
      const margin = this._margin(next);
      const left = Math.round(centre / this._ladder[next].colX - columns / 2) - margin;
      this._queue.push({ zi: next, k0: left, width: columns + 2 * margin, purpose: "prefetch" });
    }
    // The strip under the chart needs the whole-series picture at this width.
    // It is on hand unless the chart was resized while zoomed in.
    if (!this._overview) {
      const fit = this._fit();
      this._queue.push({ zi: fit.zi, k0: fit.k0, width: columns, purpose: "overview" });
    }
    this._pump();
  }

  // ── Drawing ───────────────────────────────────────────────────────────────

  _resize(width, height) {
    if (width === this.columns && height === this._height) return;
    const entered = this.chart !== null && this._entered;
    const centre = entered ? (this._k0 + this.columns / 2) * this._ladder[this._zi].colX : 0;
    const wasFit = !entered || (this._zi === this._fitZi && this._k0 === this._fit().k0);
    const widthChanged = width !== this.columns;
    this.columns = width;
    this._height = height;
    this._canvas.width = width;
    this._canvas.height = height;
    if (this._overviewCanvas) {
      const box = this._overviewCanvas.getBoundingClientRect();
      this._overviewCanvas.width = width;
      this._overviewCanvas.height = Math.max(1, Math.round((box.height * width) / box.width));
    }
    if (widthChanged) {
      this._scratch = createColumns(width);
      this._exactColumns = createColumns(width);
      this._top = new Int32Array(width);
      this._bot = new Int32Array(width);
    }
    if (this.chart && this.chart.count > 0 && widthChanged) {
      // Tiles are in file columns, not window columns, so they survive a
      // resize; only the whole-series step depends on the width.
      if (wasFit) this._enter();
      else {
        const step = this._ladder[this._zi];
        this._layout();
        let zi = this._ladder.indexOf(step);
        if (zi < 1) {
          // That step is not on the new ladder: take the nearest one.
          zi = 1;
          for (let i = 2; i < this._ladder.length; i++) {
            const nearer =
              Math.abs(Math.log(this._ladder[i].colX / step.colX)) <
              Math.abs(Math.log(this._ladder[zi].colX / step.colX));
            if (nearer) zi = i;
          }
          zi = Math.min(zi, this._ladder.length - 1);
        }
        this._setView(zi, Math.round(centre / this._ladder[zi].colX - width / 2), true);
      }
    }
    this._invalidate();
  }

  _invalidate() {
    this._dirty = true;
    this._schedule();
  }

  _schedule() {
    if (this._raf || this._destroyed) return;
    this._raf = requestAnimationFrame((timestamp) => this._frame(timestamp));
  }

  _frame(timestamp) {
    this._raf = 0;
    const started = performance.now();
    const trace = this._trace;
    if (trace) trace.before(started);
    this._applyWheel();
    // A move asked of the previous file is not one of this file's.
    const moved = this._entered && this._viewSeq !== this._frameViewSeq;
    if (moved) {
      this._frameViewSeq = this._viewSeq;
      this._ensure();
      if (timestamp - this._lastMoveTs < 120) {
        this._motion.push(timestamp - this._lastMoveTs);
        if (this._motion.length > 30) this._motion.shift();
      } else {
        this._motion.length = 0;
      }
      this._lastMoveTs = timestamp;
      this._emit("viewport", this._interval());
    }
    if (this._dirty) {
      this._dirty = false;
      this._draw();
    }
    const finished = performance.now();
    if (trace) {
      trace.after(timestamp, finished - started, moved);
      this._schedule();
    }
    if (finished - this._hudAt > 100 || !moved) this._updateHud(finished);
    // The panel was left for a later frame. A view that was drawn from
    // memory in this one asks for none, so ask here.
    else this._schedule();
  }

  _applyWheel() {
    const steps = Math.trunc(this._wheel / WHEEL_NOTCH);
    if (steps !== 0) {
      this._wheel -= steps * WHEEL_NOTCH;
      this.zoom(-steps, this._wheelColumn);
    }
    const columns = Math.trunc(this._wheelPan);
    if (columns !== 0) {
      this._wheelPan -= columns;
      this.pan(columns);
    }
  }

  _fps() {
    const motion = this._motion;
    if (motion.length < 2) return null;
    let sum = 0;
    for (const interval of motion) sum += interval;
    return 1000 / (sum / motion.length);
  }

  /** Share of the window that a tile covers. */
  _overlap(tile) {
    const colX = this._ladder[tile.zi].colX;
    const here = this._ladder[this._zi].colX;
    const left = Math.max(tile.k0 * colX, this._k0 * here);
    const right = Math.min((tile.k0 + tile.width) * colX, (this._k0 + this.columns) * here);
    return Math.max(0, right - left) / (this.columns * here);
  }

  /**
   * A stand-in for a window whose exact answer has not arrived: the
   * whole-series picture, under the nearest other step that overlaps, under
   * whatever this step already holds. It is replaced as soon as the answer lands.
   */
  _compose() {
    const scratch = this._scratch;
    scratch.count.fill(0);
    let best = null;
    let bestScore = 0;
    for (const tile of this._tiles) {
      if (tile.zi === this._zi) continue;
      const score = this._overlap(tile) * 4 - Math.abs(tile.zi - this._zi) * 0.25;
      if (score > bestScore) {
        best = tile;
        bestScore = score;
      }
    }
    let any = false;
    if (this._overview && this._overview.zi !== this._zi) {
      this._resample(this._overview, false);
      any = true;
    }
    if (best) {
      this._resample(best, true);
      any = true;
    }
    const k0 = this._k0;
    const end = k0 + this.columns;
    for (const tile of this._tilesAt(this._zi, k0, end)) {
      const from = Math.max(k0, tile.k0);
      const to = Math.min(end, tile.k0 + tile.width);
      if (to <= from) continue;
      for (const name of COLUMN_FIELDS) {
        scratch[name].set(tile.columns[name].subarray(from - tile.k0, to - tile.k0), from - k0);
      }
      any = true;
    }
    return any ? scratch : null;
  }

  _resample(tile, replace) {
    const source = tile.columns;
    const sourceWidth = tile.width;
    const sourceColX = this._ladder[tile.zi].colX;
    const colX = this._ladder[this._zi].colX;
    const ratio = colX / sourceColX;
    const offset = (this._k0 * colX - tile.k0 * sourceColX) / sourceColX;
    const { first, last, min, max, count } = this._scratch;
    for (let c = 0; c < this.columns; c++) {
      let from = Math.floor(offset + c * ratio + 1e-9);
      let to = Math.ceil(offset + (c + 1) * ratio - 1e-9) - 1;
      if (to < from) to = from;
      if (from < 0 || to >= sourceWidth) {
        // Only the whole-series picture fills columns it covers in part.
        if (replace || to < 0 || from >= sourceWidth) continue;
        from = Math.max(0, from);
        to = Math.min(sourceWidth - 1, to);
      }
      let n = 0;
      let low = Infinity;
      let high = -Infinity;
      let head = 0;
      let tail = 0;
      for (let i = from; i <= to; i++) {
        if (!(source.count[i] > 0)) continue;
        if (n === 0) head = source.first[i];
        tail = source.last[i];
        if (source.min[i] < low) low = source.min[i];
        if (source.max[i] > high) high = source.max[i];
        n += source.count[i];
      }
      count[c] = n;
      first[c] = head;
      last[c] = tail;
      min[c] = low;
      max[c] = high;
    }
  }

  _draw() {
    const context = this._context;
    const width = this.columns;
    const height = this._height;
    if (!(width > 0 && height > 0)) return;
    const colors = this._colors;
    const ratio = window.devicePixelRatio || 1;
    const band = Math.round(20 * ratio);
    const rows = Math.max(1, height - band);
    context.fillStyle = colors.bg;
    context.fillRect(0, 0, width, height);
    const chart = this.chart;
    if (!chart || !this._entered) {
      // Nothing to draw: no file, one not laid out yet, or one with no points.
      this._drawOverview();
      return;
    }

    const hit = this._assemble();
    const columns = hit ? hit.columns : this._compose();

    // y scale: the visible range, or the file's range when locked.
    let low = chart.yMin;
    let high = chart.yMax;
    if (!this._yLock && columns) {
      let seen = false;
      let a = Infinity;
      let b = -Infinity;
      for (let c = 0; c < width; c++) {
        if (!(columns.count[c] > 0)) continue;
        seen = true;
        if (columns.min[c] < a) a = columns.min[c];
        if (columns.max[c] > b) b = columns.max[c];
      }
      if (seen) {
        low = a;
        high = b;
      }
    }
    if (!(high > low)) [low, high] = flatRange(low);
    [low, high] = padRange(low, high, 0.06);
    const { by, top: topY, perUnit: k } = rowScale(low, high, rows);

    // Grid.
    context.font = `${Math.round(11 * ratio)}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    // Twice half the height: the height itself can overflow.
    const yStep = niceStep(
      ((high / 2 - low / 2) / Math.max(2, Math.floor(rows / (56 * ratio)))) * 2,
    );
    const yTicks = [];
    for (const v of tickValues(low, high, yStep)) {
      const row = Math.round((topY - v * by) * k);
      if (row < 0 || row >= rows) continue;
      yTicks.push([v, row]);
    }
    const xTicks = this._xTicks(width, ratio);
    context.fillStyle = colors.grid;
    for (const [, row] of yTicks) context.fillRect(0, row, width, 1);
    for (const [column] of xTicks) context.fillRect(column, 0, 1, rows);
    context.fillRect(0, rows, width, 1);

    // Series.
    if (columns) {
      rasterColumns(columns, width, rows, low, high, this._top, this._bot);
      context.fillStyle = colors.line;
      paintRuns(context, this._top, this._bot, width, rows);
    }

    // Labels over the series, on a plate so they stay readable.
    context.textBaseline = "middle";
    context.textAlign = "left";
    const inset = Math.round(6 * ratio);
    const lineHeight = Math.round(14 * ratio);
    for (const [value, row] of yTicks) {
      if (row < lineHeight / 2 || row > rows - lineHeight / 2) continue;
      const text = formatTick(Math.abs(value) < yStep * 1e-9 ? 0 : value, yStep);
      const plate = context.measureText(text).width + inset;
      context.globalAlpha = 0.82;
      context.fillStyle = colors.bg;
      context.fillRect(inset / 2, row - lineHeight / 2, plate, lineHeight);
      context.globalAlpha = 1;
      context.fillStyle = colors.muted;
      context.fillText(text, inset, row);
    }
    context.textAlign = "center";
    let free = 0;
    for (const [column, text] of xTicks) {
      const half = context.measureText(text).width / 2;
      const centre = Math.min(width - half - 2, Math.max(half + 2, column));
      if (centre - half < free) continue;
      context.fillStyle = colors.muted;
      context.fillText(text, centre, rows + band / 2 + 1);
      free = centre + half + 10 * ratio;
    }

    if (hit && hit.points === 0) {
      // The reader returns the points inside the window only, so a window that
      // falls in a gap of the series has nothing to draw. Say so.
      context.fillStyle = colors.muted;
      context.fillText("no points in this window", width / 2, rows / 2);
    }

    this._shown = hit
      ? { exact: hit.exact, mode: hit.mode, points: hit.points }
      : { exact: false, mode: "", points: this._shown.points };
    this._drawOverview();
    if (hit && this._awaiting === this._key()) this._answered(hit.exact);
  }

  _xTicks(width, ratio) {
    const colX = this._ladder[this._zi].colX;
    const left = this._k0 * colX;
    const wanted = Math.max(2, Math.floor(width / (96 * ratio)));
    const ticks = [];
    const time = this._time;
    if (time) {
      const spanMs = width * colX * time.unitMs;
      // Past the longest step of the table, whole multiples of it.
      const longest = TIME_STEPS_MS.at(-1);
      const step =
        TIME_STEPS_MS.find((s) => spanMs / s <= wanted) ??
        longest * niceStep(spanMs / longest / wanted);
      const leftMs = time.epochMs + (this._origin + left) * time.unitMs;
      for (const t of tickValues(leftMs, leftMs + spanMs, step, false)) {
        const column = Math.round((t - leftMs) / (colX * time.unitMs));
        ticks.push([column, formatTimeTick(t, step)]);
      }
      return ticks;
    }
    const step = niceStep((width * colX) / wanted);
    const leftX = this._origin + left;
    for (const v of tickValues(leftX, leftX + width * colX, step, false)) {
      ticks.push([Math.round((v - leftX) / colX), formatTick(v, step)]);
    }
    return ticks;
  }

  _drawOverview() {
    const context = this._overviewContext;
    if (!context) return;
    const canvas = this._overviewCanvas;
    const width = canvas.width;
    const rows = canvas.height;
    const colors = this._colors;
    context.fillStyle = colors.bg;
    context.fillRect(0, 0, width, rows);
    context.fillStyle = colors.grid;
    context.fillRect(0, 0, width, 1);
    context.fillRect(0, rows - 1, width, 1);
    const chart = this.chart;
    if (!chart || !this._entered) return;
    const overview = this._overview;
    if (overview && overview.width === width) {
      const { yMin, yMax } = chart;
      const [yLow, yHigh] = yMax > yMin ? padRange(yMin, yMax, 0.04) : flatRange(yMin);
      rasterColumns(overview.columns, width, rows, yLow, yHigh, this._top, this._bot);
      context.fillStyle = colors.muted;
      paintRuns(context, this._top, this._bot, width, rows);
    }
    const fit = this._fit();
    const fitColX = this._ladder[fit.zi].colX;
    const colX = this._ladder[this._zi].colX;
    const ratio = window.devicePixelRatio || 1;
    let left = Math.round((this._k0 * colX) / fitColX - fit.k0);
    let size = Math.round((this.columns * colX) / fitColX);
    const least = Math.round(3 * ratio);
    if (size < least) {
      left -= Math.floor((least - size) / 2);
      size = least;
    }
    const line = Math.max(1, Math.round(ratio));
    context.fillStyle = colors.accent;
    context.globalAlpha = 0.16;
    context.fillRect(left, 0, size, rows);
    context.globalAlpha = 1;
    context.fillRect(left, 0, size, line);
    context.fillRect(left, rows - line, size, line);
    context.fillRect(left, 0, line, rows);
    context.fillRect(left + size - line, 0, line, rows);
    // A grip on each edge: dragging one changes the scale.
    const grip = Math.round(3 * ratio);
    if (size >= 4 * grip) {
      const tall = Math.round(rows / 2);
      const top = Math.round((rows - tall) / 2);
      context.fillRect(left, top, grip, tall);
      context.fillRect(left + size - grip, top, grip, tall);
    }
  }

  /**
   * The reader's picture of the awaited window is on the canvas. It is exact
   * on every step but the raw steps of a file with its own x values, where a
   * window that holds too many points comes back approximate.
   */
  _answered(exact) {
    const now = performance.now();
    const key = this._awaiting;
    this._awaiting = null;
    const cost = this._viewCost;
    this._last = {
      answerMs: now - this._interactionAt,
      requests: cost.requests,
      bytes: cost.bytes,
      // Nothing had to be asked for: the columns were already held.
      cached: !cost.asked,
      exact,
    };
    this._trace?.answered(key, now, this._last);
    // A read that failed earlier is over: this answer is on the canvas.
    if (this._errorShown) this._message("");
    if (this._firstPaintPending) {
      // The first paint of this source's data, whatever it shows: the whole
      // series, unless the user had already moved somewhere else.
      this._firstPaintPending = false;
      this.openMs = now - this._openedAt;
      for (const waiter of this._firstPaintWaiters.splice(0)) waiter.done();
    }
    const fit = this._fit();
    if (exact && this.firstPaintMs === null && this._zi === fit.zi && this._k0 === fit.k0) {
      this.firstPaintMs = now;
    }
    clearTimeout(this._prefetchTimer);
    if (this._prefetchOn || !this._overview) {
      this._prefetchTimer = setTimeout(() => this._prefetch(), PREFETCH_IDLE_MS);
    }
  }

  _updateHud(now) {
    this._hudAt = now;
    const stats = this.stats;
    this.options.onStats?.(stats);
    const cells = this._hudCells;
    if (!cells || !this.chart) return;
    const set = (cell, html) => {
      if (cell._html !== html) {
        cell._html = html;
        cell.innerHTML = html;
      }
    };
    const time = this._time;
    let range;
    if (stats.xMin === null) {
      range = stats.totalPoints === 0 ? "no points" : "…";
    } else if (time) {
      const a = time.epochMs + stats.xMin * time.unitMs;
      const b = time.epochMs + stats.xMax * time.unitMs;
      const fine = b - a < 20_000;
      range = `${formatInstant(a, fine)} → ${formatInstant(b, fine)} UTC`;
    } else {
      const step = (stats.xMax - stats.xMin) / 1000;
      range = `x ${formatTick(stats.xMin, step)} → ${formatTick(stats.xMax, step)}`;
    }
    set(cells.range, range);
    const badge = stats.failed
      ? '<b class="vzc-badge vzc-approx">not read</b>'
      : stats.pending
        ? '<b class="vzc-badge vzc-wait">loading</b>'
        : stats.totalPoints === 0
          ? ""
          : stats.exact
            ? '<b class="vzc-badge">exact</b>'
            : '<b class="vzc-badge vzc-approx">approximate</b>';
    set(
      cells.view,
      `<span>in view</span> ${integer.format(stats.pointsInView)} <span>of</span> ${integer.format(
        stats.totalPoints,
      )} <span>points${stats.totalPoints === 0 ? "" : " ·"}</span> ${stats.pending || stats.failed ? "" : `${stats.mode} `}${badge}`,
    );
    set(
      cells.answer,
      `<span>answer</span> ${stats.answerMs === null ? "—" : `${stats.answerMs.toFixed(1)} ms`}`,
    );
    set(
      cells.last,
      `<span>this view</span> ${
        stats.lastFromMemory ||
        stats.wholeFile ||
        (stats.answerMs !== null && stats.lastRequests === 0)
          ? "from memory"
          : `${stats.lastRequests} req · ${formatBytes(stats.lastBytes)}`
      }`,
    );
    // The whole-file line is longer than a cell: give it a row of its own.
    cells.total.classList.toggle("vzc-wide", stats.wholeFile);
    set(
      cells.total,
      stats.wholeFile
        ? `<span>whole file downloaded once${
            stats.bytesDownloaded === null
              ? ""
              : `:</span> ${formatBytes(stats.bytesDownloaded)}<span>`
          }</span>`
        : `<span>total</span> ${stats.totalRequests} req · ${formatBytes(stats.totalBytes)}`,
    );
    set(
      cells.fps,
      `<span>moving</span> ${stats.fps === null ? "—" : `${stats.fps.toFixed(0)} fps`}`,
    );
  }

  _message(text, isError = false) {
    const node = this._messageNode;
    this._errorShown = isError && text !== "";
    node.textContent = text;
    node.hidden = text === "";
    node.classList.toggle("vzc-error", isError);
    node.setAttribute("role", isError ? "alert" : "status");
  }

  _fail(error) {
    const text = error instanceof Error ? error.message : String(error);
    this._failed = true;
    this._message(`Could not read this file: ${text}`, true);
    // One more frame, so that the panel says so for the window on screen.
    this._invalidate();
    this._emit("error", error);
    this._trace?.abort(error);
    // Whoever waits for the first picture must hear that it will not come.
    for (const waiter of this._firstPaintWaiters.splice(0)) waiter.fail(error);
  }

  _emit(name, detail) {
    const handler = this.options[`on${name[0].toUpperCase()}${name.slice(1)}`];
    if (typeof handler === "function") handler(detail);
    this.container.dispatchEvent(new CustomEvent(`vzc:${name}`, { detail }));
  }
}

/** The scripted pan-and-zoom run behind `runTrace`. */
class Trace {
  constructor(viewer, seed, steps, options, done, fail) {
    this.viewer = viewer;
    this.random = mulberry32(seed);
    this.seed = seed;
    this.target = steps;
    this.done = done;
    this.fail = fail;
    if (options.prefetch === false) viewer._prefetchOn = false;
    this.settleTimeoutMs = options.settleTimeoutMs ?? 10_000;
    // How far below the finest stored level the trace may zoom (raw answers).
    const ladder = viewer._ladder;
    const stored = ladder.findLastIndex((entry) => entry.level >= 0);
    this.deepest = Math.min(ladder.length - 1, stored + (options.rawSteps ?? 4));
    this.queue = [];
    this.steps = [];
    this.settles = [];
    this.frames = { interval: [], work: [], moving: [] };
    this.calibration = [];
    this.lastTimestamp = null;
    this.current = null;
    this.settling = null;
    this.startStats = { ...viewer.chart.stats };
    this.startedAt = performance.now();
  }

  /** Runs at the start of each frame: at most one interaction. */
  before(now) {
    const viewer = this.viewer;
    // Thirty untouched frames first, to learn the frame clock.
    if (this.calibration.length < 30) return;
    if (this.settling) {
      const waited = now - this.settling.since;
      if (viewer._awaiting !== null && waited < this.settleTimeoutMs) return;
      this.settles.push({
        afterStep: this.steps.length - 1,
        ms: viewer._awaiting === null ? (this.settling.ms ?? 0) : null,
        // Whether the picture the gesture settled on is exact.
        exact: viewer._awaiting === null ? (this.settling.exact ?? viewer._shown.exact) : null,
        timedOut: viewer._awaiting !== null,
      });
      this.settling = null;
    }
    if (this.queue.length === 0) {
      if (this.steps.length >= this.target) {
        this.finish();
        return;
      }
      this.plan();
    }
    const action = this.queue.shift();
    const before = viewer._viewSeq;
    if (action.kind === "pan") viewer.pan(action.columns);
    else viewer.zoom(action.steps, action.column);
    const stats = viewer.chart.stats;
    this.current = {
      kind: action.kind,
      at: now,
      key: viewer._key(),
      level: viewer._ladder[viewer._zi].level,
      moved: viewer._viewSeq !== before,
      exactMs: null,
      approximateMs: null,
      fromMemory: null,
      requests: null,
      bytes: null,
      totalRequests: stats.requests,
      totalBytes: stats.bytesFetched,
    };
    if (viewer._awaiting === null) {
      // Clamped at an edge: the viewport did not change and is already drawn.
      const drawn = viewer._shown.exact ? { exactMs: 0 } : { approximateMs: 0 };
      Object.assign(this.current, drawn, { fromMemory: true, requests: 0, bytes: 0 });
    }
    this.steps.push(this.current);
    if (this.queue.length === 0) this.settling = { since: now, ms: null };
  }

  /** Runs at the end of each frame. */
  after(timestamp, work, moved) {
    if (this.lastTimestamp !== null) {
      const interval = timestamp - this.lastTimestamp;
      if (this.calibration.length < 30) this.calibration.push(interval);
      else {
        this.frames.interval.push(interval);
        this.frames.work.push(work);
        this.frames.moving.push(moved ? 1 : 0);
      }
    }
    this.lastTimestamp = timestamp;
  }

  /**
   * The reader's picture for `key` was just painted. Only an exact one counts
   * as time to exact; an approximate one ends the step all the same.
   */
  answered(key, now, last) {
    const step = this.current;
    if (step && step.key === key && step.exactMs === null && step.approximateMs === null) {
      if (last.exact) step.exactMs = now - step.at;
      else step.approximateMs = now - step.at;
      step.fromMemory = last.cached;
      step.requests = last.requests;
      step.bytes = last.bytes;
    }
    if (this.settling && this.settling.ms === null) {
      this.settling.ms = now - this.settling.since;
      this.settling.exact = last.exact;
    }
  }

  /** Queue the next gesture: a run of pans, or a run of zoom steps. */
  plan() {
    const viewer = this.viewer;
    const random = this.random;
    const width = viewer.columns;
    const roll = random();
    if (roll < 0.3 && viewer._zi > viewer._fitZi) {
      const frames = 8 + Math.floor(random() * 17);
      const speed = (random() < 0.5 ? -1 : 1) * (1 + Math.round(width * (0.002 + random() * 0.03)));
      for (let i = 0; i < frames; i++) {
        // Ease in and out, as a drag or a flick does.
        const ease = Math.sin((Math.PI * (i + 0.5)) / frames);
        this.queue.push({ kind: "pan", columns: Math.round(speed * ease) || Math.sign(speed) });
      }
    } else {
      // Head for a level picked evenly from the whole ladder, raw steps
      // included, a few notches at a time around one pointer position.
      if (this.goal === undefined || this.goal === viewer._zi) {
        const levels = this.deepest - viewer._fitZi + 1;
        this.goal = viewer._fitZi + Math.floor(random() * levels);
        if (this.goal === viewer._zi) {
          this.goal =
            viewer._zi > viewer._fitZi ? viewer._zi - 1 : Math.min(this.deepest, viewer._zi + 1);
        }
      }
      const direction = Math.sign(this.goal - viewer._zi);
      const count = Math.min(Math.abs(this.goal - viewer._zi), 1 + Math.floor(random() * 10));
      const column = Math.floor(random() * width);
      for (let i = 0; i < count; i++) this.queue.push({ kind: "zoom", steps: direction, column });
      if (this.queue.length === 0) this.queue.push({ kind: "pan", columns: 1 });
    }
  }

  finish() {
    const viewer = this.viewer;
    viewer._trace = null;
    const stats = viewer.chart.stats;
    this.done({
      seed: this.seed,
      steps: this.steps,
      settles: this.settles,
      frames: this.frames,
      idleFrameIntervals: this.calibration,
      columns: viewer.columns,
      rows: viewer._height,
      devicePixelRatio: window.devicePixelRatio || 1,
      prefetch: viewer._prefetchOn,
      durationMs: performance.now() - this.startedAt,
      requests: stats.requests - this.startStats.requests,
      bytes: stats.bytesFetched - this.startStats.bytesFetched,
    });
  }

  abort(error) {
    this.viewer._trace = null;
    this.fail(error instanceof Error ? error : new Error(String(error)));
  }
}

/**
 * Mount a viewer in `container`.
 *
 * Options: `source` ({ url } | { file } | { bytes } | { chart }), `controls`,
 * `hud`, `overview`, `drop`, `prefetch` (all default true), `yLock`,
 * `generatePoints`, `reader` (options for `ChartFile.open`), and the callbacks
 * `onStats`, `onOpen`, `onViewport`, `onError`. The same events are dispatched
 * on the container as `vzc:open`, `vzc:viewport` and `vzc:error`.
 *
 * @param {HTMLElement} container
 * @param {object} [options]
 */
export function mountViewer(container, options = {}) {
  return new Viewer(container, options);
}
