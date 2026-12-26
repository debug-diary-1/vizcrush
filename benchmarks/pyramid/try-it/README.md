# A static folder that runs the viewer

`build.mjs` writes three files that work from any static host, with no bundler and no server code:

| File           | What it is                                                                                     |
| -------------- | ---------------------------------------------------------------------------------------------- |
| `viewer.js`    | `examples/billion-points/src/viewer.js`, with its one import pointed at `./chartfile.js`       |
| `chartfile.js` | `@vizcrush/chartfile` bundled into one unminified ES module                                    |
| `sample.vzc`   | The first sixteen hours of a real seismometer recording (5,760,000 samples at 100 Hz), 27.8 MB |

```bash
pnpm --filter @vizcrush/chartfile build
node benchmarks/pyramid/try-it/build.mjs --data <dir with seismic-10m.i32 and seismic.json> --out <dir>
```

`--out` defaults to `out/` beside the script, which git ignores: `sample.vzc` must not be committed. `--samples` and `--max-bytes` change how much of the recording is kept and the size the build refuses to exceed (28,000,000 bytes by default, for hosts that cap a file at 32 MiB; a sample costs 4 bytes plus 21% for the levels). `--no-sample` writes only the two modules. The sample is built with `target/release/vzc` when that binary exists and with the TypeScript builder otherwise; the two write the same bytes.

A build that fails leaves the folder as it was. The files are built in a hidden folder inside `--out` and moved into place after every check has passed; if one of them cannot be moved, the ones already replaced are put back. Each file is replaced by a rename, so a reader never finds one missing or half written. The three are not replaced in one step: for the few milliseconds the renames take, and after a build that is killed in those milliseconds, a reader can get one new file and one old; delete the lock that build left (below) and run the build again. One build writes to a folder at a time. It holds a lock file, `.building.lock`, in `--out`, and a build that finds one there stops without touching anything: the message names the file and the process that made it and says whether that process is still running. A lock is never taken over. A build that ends, fails or is stopped with Ctrl-C removes its own; one that was killed outright leaves it, and you delete it by hand once you know that build is gone. The next build then also clears the hidden folders the killed one left (`release.mjs`).

`sample.vzc` carries its provenance in `header.meta`, all strings: `kind` (`recording`), `network`, `station`, `location`, `channel`, `start`, `samplesPerSecond`, `samples`, `samplesFilledByHold`, `yUnit`, `source` and `attribution` (the citations the Southern California Earthquake Data Center asks for). Only the seismic recording is ever bundled.

## Mounting it in a page

```html
<div id="chart" style="height: 460px"></div>
<script type="module">
  import { mountViewer } from "./viewer.js";

  const viewer = mountViewer(document.getElementById("chart"), {
    source: { url: "sample.vzc" },
    onStats(stats) {
      // stats.pointsInView, stats.totalPoints, stats.exact, stats.totalBytes, …
    },
  });
  await viewer.ready; // the file's data is on the canvas
</script>
```

The page must be served over HTTP (module scripts do not load from `file://`). The container needs a height: the viewer gives it 460px unless the page sets one, and fills whatever it gets. It adds the class `vzc-root` to the container and replaces its children.

The host does not have to support `Range`. If it answers a range request with `200` and the whole file, the reader keeps the body and serves every later read from memory: the chart works the same, at the cost of downloading the file once. The HUD then says so: **this view** reads "from memory" and the total reads "whole file downloaded once" with the bytes that crossed the network (`stats.wholeFile`, `stats.bytesDownloaded`).

### Options

| Option           | Default   | Meaning                                                                                                                                                                                                                     |
| ---------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source`         | none      | `{ url }` (HTTP), `{ file }` (a `File` or `Blob`), `{ bytes }` (`ArrayBuffer` or `Uint8Array`) or `{ chart }` (an open `ChartFile`). Add `label` to name it. Without a source the chart waits for a dropped or picked file. |
| `controls`       | `true`    | The row of buttons: open a file, generate a series, lock the y scale, whole series                                                                                                                                          |
| `hud`            | `true`    | The readout under the chart                                                                                                                                                                                                 |
| `overview`       | `true`    | The whole-series strip; its window is dragged by an edge to zoom and, once zoomed, by the middle to move                                                                                                                    |
| `drop`           | `true`    | Open a `.vzc` dropped on the container                                                                                                                                                                                      |
| `prefetch`       | `true`    | Fetch a margin beyond the window, the next stretch of a pan, and the neighbouring zoom steps when idle                                                                                                                      |
| `yLock`          | `false`   | Start with the y scale locked to the file's range instead of the visible range                                                                                                                                              |
| `generatePoints` | `5000000` | Size of the series the generate button builds                                                                                                                                                                               |
| `reader`         | none      | Options for `ChartFile.open`: `{ blockBytes, cacheBytes }`                                                                                                                                                                  |
| `onStats`        | none      | Called with the stats object about ten times a second while something changes                                                                                                                                               |
| `onOpen`         | none      | Called with `{ chart, header, label }` when a file is open                                                                                                                                                                  |
| `onViewport`     | none      | Called with `{ xMin, xMax }` when the window moves                                                                                                                                                                          |
| `onError`        | none      | Called with the error when a file cannot be read                                                                                                                                                                            |

### What `mountViewer` returns

| Member                  | Meaning                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------ |
| `ready`                 | Promise: the initial source's data is drawn for the first time (see below)                                   |
| `open(source)`          | Open another file; settles like `ready`, for the source it was given                                         |
| `generate(points?)`     | Build a series in the browser with `buildChartFile` and open it (labelled as generated); settles like `open` |
| `reset()`               | Show the whole series                                                                                        |
| `zoom(steps, column?)`  | Move along the ladder; positive zooms in, around a device-pixel column (default: centre)                     |
| `pan(columns)`          | Move by whole device-pixel columns; positive is later in the series                                          |
| `setYLock(locked)`      | Lock the y scale to the file's range, or follow the visible range                                            |
| `refreshTheme()`        | Re-read the colour properties after the page changes theme                                                   |
| `stats`                 | The stats object (below)                                                                                     |
| `chart`                 | The open `ChartFile`, or `null`                                                                              |
| `columns`               | Device-pixel columns of the chart                                                                            |
| `firstPaintMs`          | Milliseconds from navigation start to the first exact whole-series picture; `null` until there is one        |
| `runTrace(seed, steps)` | Replay a seeded pan-and-zoom sequence and return frame and answer timings                                    |
| `chartfile`             | The reader module (`ChartFile`, `httpSource`, `blobSource`, `bufferSource`, `buildChartFile`)                |
| `destroy()`             | Cancel requests, reject what is pending, remove listeners and empty the container                            |

`stats` holds `columns`, `pointsInView`, `totalPoints`, `mode` (`aligned`, `raw` or `approximate`), `bucketsPerColumn`, `exact`, `pending` (an exact answer is on its way), `failed` (the window on screen could not be read; the next move asks again), `level`, `xMin`, `xMax`, `answerMs`, `lastRequests`, `lastBytes`, `lastFromMemory`, `totalRequests`, `totalBytes`, `wholeFile`, `bytesDownloaded`, `fps` and `firstPaintMs`. `totalBytes` counts the bytes the reader asked for. When the host ignored `Range`, `wholeFile` is true and `bytesDownloaded` is what crossed the network (the size of the file); the HUD then says "whole file downloaded once" in place of the total.

### How the promises settle

`ready`, `open()` and `generate()` each belong to one source. They resolve at the first paint of that source's data: the reader's answer for the viewport on screen, which is the whole series unless the user zoomed or panned while the file was still opening (at once for a file with no points). A page that needs the whole series to be on screen checks `stats` or `firstPaintMs`, not `ready`. They reject with the error that stopped the file from opening, which `onError` also receives. And they reject with a `ViewerSupersededError` when another source is opened, or `destroy()` is called, before that picture: they never resolve on another source's picture, and the download of a replaced source is cancelled. `runTrace()` rejects the same way when its source is replaced or the viewer destroyed.

```js
import { mountViewer, ViewerSupersededError } from "./viewer.js";

viewer.open({ url: "other.vzc" }).catch((error) => {
  if (error instanceof ViewerSupersededError) return; // the user picked something else
  console.error(error);
});
```

### Events

The container dispatches `vzc:open`, `vzc:viewport` and `vzc:error` with the same payloads as the callbacks in `event.detail`.

### Colours

Every colour is read from CSS custom properties on the container (they inherit, so setting them on `:root` works). Call `viewer.refreshTheme()` after changing them; a change of the system colour scheme is picked up without it.

| Property       | Used for                                            |
| -------------- | --------------------------------------------------- |
| `--vzc-bg`     | Canvas background, label plates, badge text         |
| `--vzc-ink`    | Text                                                |
| `--vzc-muted`  | Axis labels, secondary text, the whole-series strip |
| `--vzc-grid`   | Grid lines, control borders                         |
| `--vzc-line`   | The series, the "exact" badge                       |
| `--vzc-accent` | The window on the strip, focus rings, errors        |

```css
:root {
  --vzc-bg: #ffffff;
  --vzc-ink: #16181d;
  --vzc-muted: #5f6b7a;
  --vzc-grid: #e3e6eb;
  --vzc-line: #1558c0;
  --vzc-accent: #c2410c;
}
@media (prefers-color-scheme: dark) {
  :root {
    --vzc-bg: #0e1116;
    --vzc-ink: #e6e9ef;
    --vzc-muted: #8d96a5;
    --vzc-grid: #252b35;
    --vzc-line: #6cb6ff;
    --vzc-accent: #ffa657;
  }
}
```

A property that is not set falls back to a built-in light or dark value, chosen by the system colour scheme.

### Input

Wheel or pinch: one ladder step per notch around the pointer. Drag: pan by whole columns. Double-click: whole series. With the chart focused: ←/→ pan a tenth of the window (Shift: half), Page Up/Down a whole window, +/− zoom, Home whole series, L toggles the y lock. On the strip under the chart: drag an edge of the window to zoom (the window goes to the ladder step nearest the pointer; the other edge stays within a column of where it was, except that the whole series is always the one fitted view and that no view reaches further beyond either end of the data than half its own width). While the window shows the whole series there is nowhere to move it, so a drag from anywhere on the strip zooms: the edge the pointer moves away from comes in by as far as the pointer has gone, to the nearest step. A drag that begins at the whole series takes the first step once the pointer has gone more than 9 CSS pixels (16 for a finger), although the whole series is still the nearer step then, and goes back to the whole series when the pointer returns to within 7 (14) of where it was pressed; a click without a drag changes nothing. Once zoomed, drag the middle of the window to move it, or press outside it to centre it there.
