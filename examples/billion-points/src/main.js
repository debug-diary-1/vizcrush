import { mountViewer } from "./viewer.js";
import "./styles.css";

// ?file=<url>   read a .vzc over HTTP range requests
// ?points=<n>   size of the series generated when no file is given
// ?theme=light|dark   override the system colour scheme
// ?prefetch=0   do not warm neighbouring viewports when idle
// ?bench=1      chart only, edge to edge, and expose window.__vzc for
//               benchmarks/pyramid/run-chromium.mjs
const params = new URLSearchParams(location.search);
const bench = params.get("bench") === "1";
const theme = params.get("theme");
if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
if (bench) document.documentElement.classList.add("bench");

const file = params.get("file");
const points = Number(params.get("points")) || 5_000_000;
const viewer = mountViewer(document.getElementById("chart"), {
  source: file ? { url: file } : undefined,
  generatePoints: points,
  prefetch: params.get("prefetch") !== "0",
});

// With nothing to open, build a series here so the page is never empty. The
// viewer labels it as generated.
const ready = file || params.get("generate") === "0" ? viewer.ready : viewer.generate(points);
// Opening another file before this one is shown is not an error.
ready.catch((error) => {
  if (error?.name !== "ViewerSupersededError") console.error(error);
});

if (bench) {
  window.__vzc = {
    viewer,
    /** Resolves after the first paint of the file's data: the whole series, as nothing navigates before it here. */
    ready,
    /** Milliseconds from navigation start to that paint. */
    get firstPaintMs() {
      return viewer.firstPaintMs;
    },
    runTrace: (seed, steps, options) => viewer.runTrace(seed, steps, options),
    /** The reader module, so a benchmark can query the file directly. */
    chartfile: viewer.chartfile,
  };
}
