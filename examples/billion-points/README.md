# Billion-point chart file viewer

A canvas viewer for `.vzc` chart files ([format](../../docs/reference/chart-file-format.md)). The file is static: the page reads it with HTTP range requests, or straight from disk when you drop it on the chart. Nothing but the bytes behind the pixels on screen is fetched, so the size of the series does not matter.

```bash
pnpm install
pnpm --filter @vizcrush/chartfile build
pnpm --dir examples/billion-points dev
```

Open the page as it is and it builds five million points in the browser with `buildChartFile`. That series is generated and says so in its title; it is there so the page is never empty. To look at real data:

- **Over HTTP:** add `?file=<url of a .vzc>`. Any static host that honours `Range` works. A host that ignores `Range` and sends the whole file also works; the reader keeps the body and answers from memory.
- **From disk:** drop a `.vzc` on the chart, or use **Open .vzc…**. The file is read with `Blob.slice`, so a multi-gigabyte file opens without a server and without loading it.

Build a file from a raw column with the `vzc` binary (`cargo build --release -p vizcrush-chartfile`):

```bash
target/release/vzc build --y seismic.i32 --dtype i32 --start 1672531200.008393 --step 0.01 \
  --meta "name=CI.PASC.10.HHZ" --meta kind=recording --meta xUnit=s --meta xEpoch=unix -o seismic.vzc
```

To replace a file that is already being served, add `--verify`: the new file is checked before it is renamed over the old one, and the old one stays if the check fails.

## What is exact

The chart has one pixel column per device pixel. Each wheel notch moves one step along the file's ladder of levels (1.33× or 1.5×), a drag on the strip under the chart (of an edge of its window, or from anywhere on it while it shows the whole series) goes to the step nearest the pointer, and each pan moves by whole columns, so for an evenly sampled series the viewport on screen is always one the reader answers exactly: an aligned viewport on a stored level, or, below the finest level, the raw points.

A file that carries its own `x` values is exact on its stored levels too. Below the finest one a window can hold more points than the reader reads raw (many samples on one timestamp, say); the reader then answers from whole buckets of a level and says so. Such a view is bounded, not exact: no point in the window is lost, and each is drawn in its own column or the one to its left ([format, 3.3](../../docs/reference/chart-file-format.md)). The badge in the HUD is the reader's own verdict on the picture on screen, not a promise: **exact**, **approximate**, or **loading** while the answer is on its way.

The first view, **Whole series**, is fitted to the chart: each column holds a whole number of buckets of one level (`bucketsPerColumn` in the reader's aligned viewport), chosen so that the series fills at least 90% of the width. It is as exact as any other step.

The renderer draws from the reader's per-column reduction and nothing else: one vertical run per column from its minimum to its maximum, joined to the next column by the one-pixel line between its last value and the next column's first. It fills whole device pixels and strokes no paths, so nothing is anti-aliased. `benchmarks/pyramid/viewer-raster.test.mjs` checks that this lights the same pixels as drawing every raw point and segment.

While an answer is on its way the chart draws what it holds: the columns of this level it already has, over the nearest other level stretched to fit, over the whole-series picture. The badge reads **loading** until the exact picture replaces it. A frame never waits for the network.

## What it fetches

The viewer asks for a margin beyond the window (half a window on each side for a level, a quarter for raw points), so a pan inside the margin is exact in the same frame with no request. When a pan nears the edge of what is held it fetches the next stretch, and when the chart is idle it fetches the two neighbouring zoom steps. `?prefetch=0` switches all three off; every viewport then costs exactly its own columns. The HUD's **this view** line counts only what the current window needed, and **total** counts everything.

## Reading the HUD

| Line                       | Meaning                                                                                                                                                    |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| in view                    | Points the visible columns represent, of the points in the file; the answer's mode; the badge                                                              |
| answer                     | Time from the last interaction to the exact picture on the canvas                                                                                          |
| this view                  | Requests and bytes the current window needed, or "from memory"                                                                                             |
| total                      | Requests and bytes since the file was opened, prefetching included                                                                                         |
| whole file downloaded once | Shown in place of **total** when the host ignored `Range` and sent the whole file: the bytes that crossed the network. Every view is then read from memory |
| moving                     | Frames per second over the last frames in which the view moved                                                                                             |

## Axis labels

`x` is shown as time when the file's `meta` says how: `xUnit` (`s`, `ms`, `us` or `ns`) and `xEpoch` (`unix`, or an ISO-8601 instant at which `x` is 0). Labels are UTC. Without both, `x` is shown as plain numbers. These two keys, and `kind` (`recording` or `generated`), are conventions of this viewer and of `benchmarks/pyramid`; the format itself leaves `meta` free-form.

## Using the viewer elsewhere

`src/viewer.js` is one ES module whose only import is the reader. `src/main.js` and `index.html` are the page around it.

```js
import { mountViewer } from "./viewer.js";

const viewer = mountViewer(document.getElementById("chart"), {
  source: { url: "sample.vzc" }, // or { file }, { bytes }, { chart }
  onStats(stats) {},
});
await viewer.ready; // the file's data is on the canvas
```

`ready` and `open(source)` settle against their own source: they resolve at the first paint of that source's data, which is the whole series unless the user zoomed or panned while the file was still opening (at once for a file with no points), reject with the error that stopped the file from opening, and reject with a `ViewerSupersededError` (`error.name`) when another source is opened or `destroy()` is called first. They never resolve on another source's picture. Opening another source also cancels the download of the one it replaces.

Colours come from CSS custom properties on the container: `--vzc-bg`, `--vzc-ink`, `--vzc-muted`, `--vzc-grid`, `--vzc-line`, `--vzc-accent`. The full list of options, methods and events is in [`benchmarks/pyramid/try-it/README.md`](../../benchmarks/pyramid/try-it/README.md), which also builds the module into a folder that needs no bundler.

## Measuring

`?bench=1` strips the page to the chart and exposes `window.__vzc` (`ready`, `firstPaintMs`, `runTrace(seed, steps)`). `benchmarks/pyramid/run-chromium.mjs` drives it; see [`benchmarks/pyramid/README.md`](../../benchmarks/pyramid/README.md).

## Limits

- Measured in Chromium only. Firefox and WebKit are expected to work and have not been run.
- One series per file. Explicit-`x` files open and draw; a viewport below their finest level can hold more points than the reader reads raw, and is then answered approximately and labelled so.
- The whole-series view fills at least 90% of the width, not all of it: its columns are a whole number of buckets of one level (up to 13), so that it stays exact. It costs up to 13 records per column to read, where an ordinary step costs one. A series of fewer than 600 points per column that no level fits that well is read raw for this view (all of its points, once), and then fills the width.
