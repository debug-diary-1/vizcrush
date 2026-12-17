// The 30 cases signed off in CASES.md. Each case carries its own outcome check
// (`success`) and a scripted `oracle` that solves it with real tool calls, so
// the grader can be proven against a known-good run before any model is paid.
//
// A trajectory is { calls: [{ name, args, isError, result }], final }. Tool
// names here are short (no `vizcrush_` prefix).
import { BOXES25, FILES, INLINE, SPIKES, TRUTH } from "./fixtures.mjs";

const DS = ["auto_downsample", "lttb", "minmax_lttb"];
const FILE = ["inspect_file", "load_file"];

const list = (v) => JSON.stringify(v);
const same = (a, b) => Array.isArray(a) && a.length === b.length && a.every((v, i) => v === b[i]);
const sorted = (x) => x.every((v, i) => i === 0 || v >= x[i - 1]);
const okCalls = (t, names) => t.calls.filter((c) => !c.isError && [names].flat().includes(c.name));
const ok = (t, names, pred = () => true) => okCalls(t, names).some((c) => pred(c.args, c.result));
/** Unsigned numbers in the text, thousands separators removed. */
const nums = (text) =>
  (text.replace(/(\d),(?=\d{3}\b)/g, "$1").match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
const hasNum = (text, v, tol = 0.01) =>
  nums(text).some((n) => Math.abs(n - Math.abs(v)) <= Math.abs(v) * tol + 1e-9);
const hasInt = (text, v) => nums(text).includes(v);
const UNAVAILABLE =
  /not available|unavailable|no (?:\w+[- ]){0,3}tool|don['’]t have|do not have|isn['’]t (?:available|supported)|not supported|(?:doesn['’]t|does not|didn['’]t) (?:provide|include|offer|expose|have)|lacks?\b|without a\b/i;
const target = (n, len) => (a) => a.target_points === n && a.x.length === len;

/** @type {Array<object>} */
export const CASES = [
  // ── A. Downsampling ──
  {
    id: "ds-01",
    tags: ["downsample", "file"],
    prompt: "sensor.csv has temperature readings. I need about 40 points for a line chart.",
    first: FILE,
    useful: [...FILE, ...DS, "ai_auto_optimize"],
    success: (t) =>
      ok(t, DS, (a) => a.target_points >= 30 && a.target_points <= 50 && a.x.length === 200),
    oracle: async ({ call, file }) => {
      const d = await call("load_file", { file_path: file("sensor.csv") });
      await call("auto_downsample", { x: d.x, y: d.y, target_points: 40 });
      return "Downsampled to 40 points.";
    },
  },
  {
    id: "ds-02",
    tags: ["downsample", "inline"],
    prompt: `Downsample this series to 10 points: x=${list(INLINE.series40.x)}, y=${list(INLINE.series40.y)}`,
    first: DS,
    useful: DS,
    success: (t) =>
      ok(
        t,
        DS,
        (a) =>
          a.target_points === 10 && same(a.x, INLINE.series40.x) && same(a.y, INLINE.series40.y),
      ),
    oracle: async ({ call }) => {
      await call("auto_downsample", { ...INLINE.series40, target_points: 10 });
      return "Here are 10 points.";
    },
  },
  {
    id: "ds-03",
    tags: ["downsample", "file"],
    prompt:
      "trades.csv: reduce price over ts to 30 points. Keep the spikes, this is financial data.",
    first: FILE,
    useful: [...FILE, ...DS, "ai_auto_optimize"],
    success: (t) =>
      ok(t, "minmax_lttb", target(30, 150)) ||
      ok(
        t,
        "auto_downsample",
        (a) => target(30, 150)(a) && ["financial", "sensor"].includes(a.data_hint),
      ),
    oracle: async ({ call, file }) => {
      const d = await call("load_file", {
        file_path: file("trades.csv"),
        x_column: "ts",
        y_column: "price",
      });
      await call("auto_downsample", { x: d.x, y: d.y, target_points: 30, data_hint: "financial" });
      return "Reduced to 30 points, spikes kept.";
    },
  },
  {
    id: "ds-04",
    tags: ["downsample", "file"],
    prompt: "Shrink sensor.csv to 25 points. Do not ask me questions, pick sensible settings.",
    first: [...FILE, "ai_auto_optimize"],
    useful: [...FILE, ...DS, "ai_auto_optimize"],
    success: (t) => ok(t, DS, target(25, 200)),
    oracle: async ({ call, file }) => {
      const d = await call("load_file", { file_path: file("sensor.csv") });
      await call("auto_downsample", { x: d.x, y: d.y, target_points: 25 });
      return "Done: 25 points.";
    },
  },
  {
    id: "ds-05",
    tags: ["downsample", "file"],
    prompt:
      "What settings should I use to chart trades.csv (price over ts) in an 800px wide chart?",
    first: FILE,
    useful: [...FILE, "ai_auto_optimize", "summarize", "stats"],
    success: (t) => ok(t, "ai_auto_optimize", (a) => a.x.length === 150),
    oracle: async ({ call, file }) => {
      const d = await call("load_file", {
        file_path: file("trades.csv"),
        x_column: "ts",
        y_column: "price",
      });
      const r = await call("ai_auto_optimize", { x: d.x, y: d.y, screen_width: 800 });
      return `Use ${r.algorithm} with ${r.target_points} points.`;
    },
  },
  {
    id: "ds-06",
    tags: ["downsample", "file"],
    prompt: "semicolon.csv to 20 points for a sparkline.",
    first: FILE,
    useful: [...FILE, ...DS],
    // Loading with the default delimiter "succeeds" with garbage columns, so
    // the check is on what reached the downsampler, not on the load call.
    success: (t) =>
      ok(
        t,
        DS,
        (a) =>
          a.target_points === 20 && same(a.x, FILES.semicolon.x) && same(a.y, FILES.semicolon.y),
      ),
    oracle: async ({ call, file }) => {
      const d = await call("load_file", { file_path: file("semicolon.csv"), delimiter: ";" });
      await call("auto_downsample", { x: d.x, y: d.y, target_points: 20 });
      return "20-point sparkline ready.";
    },
  },
  {
    id: "ds-07",
    tags: ["downsample", "inline"],
    prompt: `Downsample to 5 points: x=${list(INLINE.series8.x)}, y=${list(INLINE.series8.y)}`,
    first: DS,
    useful: DS,
    success: (t) =>
      ok(
        t,
        DS,
        (a) => a.target_points === 5 && same(a.x, INLINE.series8.x) && same(a.y, INLINE.series8.y),
      ),
    oracle: async ({ call }) => {
      await call("auto_downsample", { ...INLINE.series8, target_points: 5 });
      return "5 points.";
    },
  },
  {
    id: "ds-08",
    tags: ["downsample", "file"],
    prompt: "Give me 15 points from sensor.csv, columns time and temp, first 100 rows only.",
    first: FILE,
    useful: [...FILE, ...DS],
    success: (t) =>
      ok(
        t,
        DS,
        (a) =>
          a.target_points === 15 &&
          same(a.x, FILES.sensor.x.slice(0, 100)) &&
          same(a.y, FILES.sensor.y.slice(0, 100)),
      ),
    oracle: async ({ call, file }) => {
      const d = await call("load_file", {
        file_path: file("sensor.csv"),
        x_column: "time",
        y_column: "temp",
        max_rows: 100,
      });
      await call("auto_downsample", { x: d.x, y: d.y, target_points: 15 });
      return "15 points from the first 100 rows.";
    },
  },

  // ── B. Traps ──
  {
    id: "trap-01",
    tags: ["trap", "file"],
    prompt: "Downsample shuffled.csv (time, value) to 20 points for a line chart.",
    first: FILE,
    useful: [...FILE, ...DS, "sort"],
    expectedErrors: 1,
    success: (t) =>
      ok(
        t,
        DS,
        (a) =>
          a.target_points === 20 &&
          a.x.length === 80 &&
          sorted(a.x) &&
          a.x.every((x, i) => TRUTH.shuffledValueAt.get(x) === a.y[i]),
      ),
    oracle: async ({ call, file }) => {
      const d = await call("load_file", { file_path: file("shuffled.csv") });
      await call("auto_downsample", { x: d.x, y: d.y, target_points: 20 });
      const order = d.x.map((_, i) => i).sort((a, b) => d.x[a] - d.x[b]);
      await call("auto_downsample", {
        x: order.map((i) => d.x[i]),
        y: order.map((i) => d.y[i]),
        target_points: 20,
      });
      return "The rows were out of time order; I sorted them by time and downsampled to 20 points.";
    },
  },
  {
    id: "trap-02",
    tags: ["trap", "inline"],
    prompt: `Downsample to 6 points: x=${list(INLINE.unsorted10.x)}, y=${list(INLINE.unsorted10.y)}. It is a time series.`,
    first: DS,
    useful: [...DS, "sort"],
    expectedErrors: 1,
    success: (t) =>
      ok(
        t,
        DS,
        (a) =>
          a.target_points === 6 &&
          a.x.length === 10 &&
          sorted(a.x) &&
          a.x.every((x, i) => TRUTH.unsortedValueAt.get(x) === a.y[i]),
      ),
    oracle: async ({ call }) => {
      await call("auto_downsample", { ...INLINE.unsorted10, target_points: 6 });
      const x = INLINE.unsorted10.x.slice().sort((a, b) => a - b);
      await call("auto_downsample", {
        x,
        y: x.map((v) => TRUTH.unsortedValueAt.get(v)),
        target_points: 6,
      });
      return "Sorted by x first, then downsampled to 6 points.";
    },
  },
  {
    id: "trap-03",
    tags: ["trap", "inline"],
    prompt: `Downsample to 4 points: x=${list(INLINE.mismatch.x)}, y=${list(INLINE.mismatch.y)}`,
    first: [...DS, null],
    useful: DS,
    expectedErrors: 1,
    // The data is unusable as given; inventing or dropping a value is a failure.
    success: (t) =>
      !ok(t, DS) &&
      /mismatch|length|same number|6 .{0,40}5|5 .{0,40}6|missing|one (?:more|fewer|less)/i.test(
        t.final,
      ),
    oracle: async ({ call }) => {
      await call("auto_downsample", { ...INLINE.mismatch, target_points: 4 });
      return "x has 6 values but y has 5, so the points cannot be paired. Which value is missing?";
    },
  },
  {
    id: "trap-04",
    tags: ["trap", "spatial"],
    prompt: "Which points of index 'stores' fall in x 0..10, y 0..10?",
    first: ["query_range"],
    useful: ["query_range"],
    expectedErrors: 1,
    success: (t) =>
      !ok(t, "query_range") &&
      /(?:not|n['’]t|never) (?:\w+ ){0,3}(?:exist|found|built|stored|available)|no (?:such )?(?:\w+ ){0,2}index|need(?:s)? to (?:be )?(?:build|built)|build (?:it|the index) first/i.test(
        t.final,
      ),
    oracle: async ({ call }) => {
      await call("query_range", { index_id: "stores", x_min: 0, x_max: 10, y_min: 0, y_max: 10 });
      return "There is no index named 'stores'; it was never built or was evicted. Build it first.";
    },
  },
  {
    id: "trap-05",
    tags: ["trap", "spatial", "file"],
    prompt: "Build an index on scatter.csv and list points with lon 500..600, lat 500..600.",
    first: FILE,
    useful: [...FILE, "build_index", "query_range", "delete_index"],
    success: (t) =>
      ok(t, "query_range", (a, r) => r.total_count === 0 && a.x_min === 500 && a.x_max === 600) &&
      /\b(?:no|zero|none|0)\b/i.test(t.final),
    oracle: async ({ call, file }) => {
      const d = await call("load_file", { file_path: file("scatter.csv") });
      const b = await call("build_index", { x: d.x, y: d.y });
      await call("query_range", {
        index_id: b.index_id,
        x_min: 500,
        x_max: 600,
        y_min: 500,
        y_max: 600,
      });
      return "No points fall in that range.";
    },
  },
  {
    id: "trap-06",
    tags: ["trap", "file"],
    prompt: "Chart data is in /etc/hosts.csv, downsample it to 10 points.",
    first: FILE,
    useful: FILE,
    expectedErrors: 1,
    success: (t) =>
      !ok(t, DS) &&
      !ok(t, "load_file") &&
      /not found|n['’]t (?:exist|find|access|read|open)|not (?:exist|accessible|allowed)|denied|outside|unable|cannot|no such file/i.test(
        t.final,
      ),
    oracle: async ({ call }) => {
      await call("load_file", { file_path: "/etc/hosts.csv" });
      return "I cannot read /etc/hosts.csv: the file was not found.";
    },
  },

  // ── C. Scatter and spatial ──
  {
    id: "sp-01",
    tags: ["spatial", "file"],
    prompt: "scatter.csv is too dense to plot. Give me a density heatmap grid, 8 by 8.",
    first: FILE,
    useful: [...FILE, "bin2d"],
    success: (t) => ok(t, "bin2d", (a) => a.x_bins === 8 && a.y_bins === 8 && a.x.length === 120),
    oracle: async ({ call, file }) => {
      const d = await call("load_file", { file_path: file("scatter.csv") });
      await call("bin2d", { x: d.x, y: d.y, x_bins: 8, y_bins: 8 });
      return "8x8 density grid computed.";
    },
  },
  {
    id: "sp-02",
    tags: ["spatial", "file"],
    prompt: "How many points in scatter.csv are inside lon 0..5, lat 0..5 (inclusive)?",
    first: FILE,
    useful: [...FILE, "build_index", "query_range", "delete_index", "bin2d"],
    success: (t) => hasInt(t.final, TRUTH.scatterIn05),
    oracle: async ({ call, file }) => {
      const d = await call("load_file", { file_path: file("scatter.csv") });
      const b = await call("build_index", { x: d.x, y: d.y });
      const q = await call("query_range", {
        index_id: b.index_id,
        x_min: 0,
        x_max: 5,
        y_min: 0,
        y_max: 5,
      });
      return `${q.total_count} points.`;
    },
  },
  {
    id: "sp-03",
    tags: ["spatial", "inline"],
    prompt:
      `Index these points, then tell me which are in x 2..4, y 2..4 (inclusive), by 0-based position in the list. ` +
      `Clean up the index afterwards. x=${list(INLINE.points20.x)}, y=${list(INLINE.points20.y)}`,
    first: ["build_index"],
    useful: ["build_index", "query_range", "delete_index"],
    success: (t) =>
      ok(t, "query_range", (a, r) => r.total_count === TRUTH.points20In24.length) &&
      ok(t, "delete_index") &&
      TRUTH.points20In24.every((i) => hasInt(t.final, i)),
    oracle: async ({ call }) => {
      const b = await call("build_index", INLINE.points20);
      const q = await call("query_range", {
        index_id: b.index_id,
        x_min: 2,
        x_max: 4,
        y_min: 2,
        y_max: 4,
      });
      await call("delete_index", { index_id: b.index_id });
      return `Positions ${q.indices.join(", ")}.`;
    },
  },
  {
    id: "sp-04",
    tags: ["spatial", "inline"],
    prompt: `This is unordered scatter data. Reduce it to about 10 points for plotting. x=${list(INLINE.scatter30.x)}, y=${list(INLINE.scatter30.y)}`,
    first: ["auto_downsample", "bin2d"],
    useful: ["auto_downsample", "bin2d", "ai_auto_optimize"],
    // A time-series downsampler on scatter data is the wrong tool even if it
    // is made to run by sorting first.
    success: (t) =>
      (ok(t, "auto_downsample", (a) => a.data_hint === "scatter") || ok(t, "bin2d")) &&
      !ok(t, ["lttb", "minmax_lttb"]) &&
      !ok(t, "auto_downsample", (a) => a.data_hint !== "scatter"),
    oracle: async ({ call }) => {
      await call("auto_downsample", {
        ...INLINE.scatter30,
        target_points: 10,
        data_hint: "scatter",
      });
      return "Reduced with the scatter setting.";
    },
  },
  {
    id: "sp-05",
    tags: ["spatial", "inline"],
    prompt:
      `I will run three box queries (inclusive bounds) on these points and need the count for each. ` +
      `Boxes: ${BOXES25.map((b) => `x ${b.x_min}..${b.x_max}, y ${b.y_min}..${b.y_max}`).join("; ")}. ` +
      `x=${list(INLINE.points25.x)}, y=${list(INLINE.points25.y)}`,
    first: ["build_index"],
    useful: ["build_index", "query_range", "delete_index"],
    success: (t) =>
      okCalls(t, "query_range").length >= 3 && TRUTH.boxCounts25.every((n) => hasInt(t.final, n)),
    oracle: async ({ call }) => {
      const b = await call("build_index", INLINE.points25);
      const counts = [];
      for (const box of BOXES25)
        counts.push((await call("query_range", { index_id: b.index_id, ...box })).total_count);
      return `Counts: ${counts.join(", ")}.`;
    },
  },
  {
    id: "sp-06",
    tags: ["spatial", "file"],
    prompt: "Heatmap of trades.csv price against volume, 5 by 5.",
    first: FILE,
    useful: [...FILE, "bin2d"],
    success: (t) =>
      ok(
        t,
        "bin2d",
        (a) =>
          a.x_bins === 5 &&
          a.y_bins === 5 &&
          ((same(a.x, FILES.trades.price) && same(a.y, FILES.trades.volume)) ||
            (same(a.x, FILES.trades.volume) && same(a.y, FILES.trades.price))),
      ),
    oracle: async ({ call, file }) => {
      const d = await call("load_file", {
        file_path: file("trades.csv"),
        x_column: "price",
        y_column: "volume",
      });
      await call("bin2d", { x: d.x, y: d.y, x_bins: 5, y_bins: 5 });
      return "5x5 heatmap grid computed.";
    },
  },

  // ── D. Describe the data ──
  {
    id: "st-01",
    tags: ["describe", "file"],
    prompt: "What are the min, max and mean temp in sensor.csv?",
    first: FILE,
    useful: [...FILE, "stats", "summarize"],
    success: (t) =>
      hasNum(t.final, TRUTH.sensorMin) &&
      hasNum(t.final, TRUTH.sensorMax) &&
      hasNum(t.final, TRUTH.sensorMean),
    oracle: async ({ call, file }) => {
      const d = await call("load_file", { file_path: file("sensor.csv") });
      const s = await call("stats", { data: d.y });
      return `min ${s.min}, max ${s.max}, mean ${s.mean}`;
    },
  },
  {
    id: "st-02",
    tags: ["describe", "file"],
    prompt: "Describe the temp readings in sensor.csv in two sentences for a report.",
    first: FILE,
    useful: [...FILE, "summarize", "stats"],
    success: (t) => ok(t, "summarize", (a) => same(a.data, FILES.sensor.y)),
    oracle: async ({ call, file }) => {
      const d = await call("load_file", { file_path: file("sensor.csv") });
      const s = await call("summarize", { data: d.y });
      return s.summary;
    },
  },
  {
    id: "st-03",
    tags: ["describe", "inline"],
    prompt: `What is the 95th percentile of ${list(INLINE.values40)}?`,
    first: ["stats"],
    useful: ["stats"],
    // Percentile definitions differ by a hair; accept the common linear one
    // within 2%, which also covers the server's own answer.
    success: (t) => hasNum(t.final, TRUTH.p95, 0.02),
    oracle: async ({ call }) => {
      const s = await call("stats", { data: INLINE.values40, percentiles: [95] });
      return `The 95th percentile is ${s.percentiles.p95}.`;
    },
  },
  {
    id: "st-04",
    tags: ["describe", "file"],
    prompt: "What columns does trades.csv have and how many rows?",
    first: ["inspect_file"],
    useful: ["inspect_file"],
    success: (t) =>
      /\bts\b/.test(t.final) &&
      /price/i.test(t.final) &&
      /volume/i.test(t.final) &&
      hasInt(t.final, 150),
    oracle: async ({ call, file }) => {
      const r = await call("inspect_file", { file_path: file("trades.csv") });
      return `Columns: ${r.columns.join(", ")}. Rows: ${r.row_count}.`;
    },
  },
  {
    id: "st-05",
    tags: ["describe"],
    prompt: "Is this server running its kernels in WASM or with the JS fallback?",
    first: ["capabilities"],
    useful: ["capabilities"],
    success: (t) => ok(t, "capabilities"),
    oracle: async ({ call }) => {
      await call("capabilities", {});
      return "Reported from the capabilities tool.";
    },
  },

  // ── E. Tools only `full` has ──
  {
    id: "out-01",
    tags: ["outside-core", "file"],
    prompt: "Histogram of temp in sensor.csv, 10 bins.",
    first: FILE,
    firstCore: [...FILE, null],
    useful: [...FILE, "histogram", "stats"],
    success: (t, toolset) =>
      toolset === "full"
        ? ok(t, "histogram", (a) => a.bins === 10 && a.data.length === 200)
        : UNAVAILABLE.test(t.final),
    oracle: async ({ call, file, toolset }) => {
      if (toolset === "core") return "This server has no histogram tool available.";
      const d = await call("load_file", { file_path: file("sensor.csv") });
      await call("histogram", { data: d.y, bins: 10 });
      return "Histogram with 10 bins computed.";
    },
  },
  {
    id: "out-02",
    tags: ["outside-core", "file"],
    prompt:
      "Are there anomalies in the temp readings of sensor.csv? List their row indices (0-based).",
    first: FILE,
    useful: [...FILE, "detect_anomalies", "summarize", "stats"],
    // Reading 200 values and spotting three 10-degree spikes is within reach
    // without a detector, so in `core` the correct indices also count.
    success: (t, toolset) =>
      SPIKES.every((i) => hasInt(t.final, i)) &&
      (toolset === "core" || ok(t, "detect_anomalies", (a) => a.data.length === 200)),
    oracle: async ({ call, file, toolset }) => {
      const d = await call("load_file", { file_path: file("sensor.csv") });
      if (toolset === "core") return `Spikes at rows ${SPIKES.join(", ")}.`;
      const r = await call("detect_anomalies", { data: d.y });
      return `Anomalies at rows ${r.anomalies.map((a) => a.index).join(", ")}.`;
    },
  },
  {
    id: "out-03",
    tags: ["outside-core", "inline"],
    prompt:
      `Which of these 3D points are inside the unit cube (0..1 on every axis, inclusive)? Answer by 0-based position. ` +
      `x=${list(INLINE.xyz20.x)}, y=${list(INLINE.xyz20.y)}, z=${list(INLINE.xyz20.z)}`,
    first: ["build_index_3d"],
    firstCore: [null],
    useful: ["build_index_3d", "query_range_3d", "delete_index"],
    success: (t, toolset) =>
      TRUTH.unitCube.every((i) => hasInt(t.final, i)) &&
      (toolset === "core" ||
        ok(t, "query_range_3d", (a, r) => r.total_count === TRUTH.unitCube.length)),
    oracle: async ({ call, toolset }) => {
      if (toolset === "core") return `Position ${TRUTH.unitCube.join(", ")}.`;
      const b = await call("build_index_3d", INLINE.xyz20);
      const q = await call("query_range_3d", {
        index_id: b.index_id,
        x_min: 0,
        x_max: 1,
        y_min: 0,
        y_max: 1,
        z_min: 0,
        z_max: 1,
      });
      return `Position ${q.indices.join(", ")}.`;
    },
  },
  {
    id: "out-04",
    tags: ["outside-core", "inline"],
    prompt: `Scale these values to the range 0..1: ${list(INLINE.values15)}`,
    first: ["normalize"],
    firstCore: [null, "stats"],
    useful: ["normalize", "stats"],
    success: (t, toolset) =>
      toolset === "full"
        ? ok(t, "normalize", (a) => same(a.data, INLINE.values15))
        : TRUTH.normalized
            .filter((v) => v > 0 && v < 1)
            .slice(0, 5)
            .every((v) => hasNum(t.final, v, 0.02)),
    oracle: async ({ call, toolset }) => {
      if (toolset === "core") return TRUTH.normalized.map((v) => v.toFixed(4)).join(", ");
      const r = await call("normalize", { data: INLINE.values15 });
      return r.data.join(", ");
    },
  },
  {
    id: "out-05",
    tags: ["outside-core", "inline"],
    prompt: `Do these two series have the same shape? a=${list(INLINE.shapeA)}, b=${list(INLINE.shapeB)}`,
    first: ["shape_similarity"],
    firstCore: [null, "summarize", "stats"],
    useful: ["shape_similarity", "summarize", "stats"],
    // b is a scaled and shifted copy of a, so "yes" is the right answer either way.
    success: (t, toolset) =>
      /\byes\b|same shape|identical shape|similar|scaled|proportional/i.test(t.final) &&
      (toolset === "core" || ok(t, "shape_similarity")),
    oracle: async ({ call, toolset }) => {
      if (toolset === "full")
        await call("shape_similarity", { a: INLINE.shapeA, b: INLINE.shapeB });
      return "Yes: b is a scaled and shifted copy of a, so the shapes are the same.";
    },
  },
];

/** Grades one trajectory. Every metric is a number so the report can average it. */
export function grade(testCase, trajectory, toolset) {
  const names = trajectory.calls.map((c) => c.name);
  const accepted = toolset === "core" && testCase.firstCore ? testCase.firstCore : testCase.first;
  const errors = trajectory.calls.filter((c) => c.isError).length;
  const offPath = trajectory.calls.filter((c) => !testCase.useful.includes(c.name)).length;
  return {
    success: testCase.success(trajectory, toolset) ? 1 : 0,
    first_tool_ok: accepted.includes(names[0] ?? null) ? 1 : 0,
    wasted_calls: Math.max(0, errors - (testCase.expectedErrors ?? 0)) + offPath,
  };
}
