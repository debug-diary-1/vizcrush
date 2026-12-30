# Chart file measurements

Tools that measure what [ADR 0005](../../docs/adr/0005-chart-file-and-viewport-index.md) promises about the [`.vzc` chart file](../../docs/reference/chart-file-format.md) and the viewport index, in a real browser. Results are written to `results/`.

**Scores use real recordings.** A results file says which kind of data it measured, read from the file's own header (`meta.kind`: `recording` or `generated`; a file that does not say is reported as unknown). Generated data is for finding bugs and for scale runs, and is labelled wherever it appears. The session comparison below runs on generated data and says so in its output.

Everything here was run in Chromium only. Firefox and WebKit runs are owed.

| File                                              | What it does                                                              |
| ------------------------------------------------- | ------------------------------------------------------------------------- |
| [`datasets/`](datasets/README.md)                 | Fetches the recordings (never committed)                                  |
| `serve.mjs`                                       | Static server with `Range`, throttling and a request log                  |
| `run-chromium.mjs`                                | Viewer in Chromium over a throttled link: first paint, frames, cold bytes |
| `session-index.bench.mjs`                         | `TimeSeriesSession` with and without the index, in Node                   |
| `session-browser.html`, `run-session-browser.mjs` | The same comparison in Chromium                                           |
| [`try-it/`](try-it/README.md)                     | Builds a static folder with the viewer, the reader and a sample file      |
| `measure.mjs`                                     | Statistics and the results-file writer the runners share                  |
| `*.test.mjs`                                      | Unit tests, picked up by `pnpm exec vp test run benchmarks/pyramid`       |

## 1. Build a file from a recording

```bash
python3 -I benchmarks/pyramid/datasets/fetch-seismic.py --out /data      # see datasets/README.md
cargo build --release -p vizcrush-chartfile
target/release/vzc build --y /data/seismic-1b.i32 --dtype i32 \
  --start 1672531200.008393 --step 0.01 \
  --meta "name=CI.PASC.10.HHZ seismometer, Pasadena" --meta kind=recording \
  --meta xUnit=s --meta xEpoch=unix --meta yUnit=counts \
  --meta "source=Southern California Seismic Network, doi:10.7914/SN/CI" \
  -o /data/seismic-1b.vzc
target/release/vzc verify /data/seismic-1b.vzc
```

`--start` and `--step` are `startEpochSeconds` and `stepSeconds` from the `seismic.json` the fetch script writes. `kind`, `xUnit` and `xEpoch` are read by the viewer and by these tools: `kind` labels the data in every results file, the other two give the chart a time axis. Keep the `.vzc` outside the repository.

## 2. Serve it

```bash
pnpm --filter @vizcrush/chartfile build
(cd examples/billion-points && pnpm exec vp build --base=./ --target=esnext)
node benchmarks/pyramid/serve.mjs --root examples/billion-points/dist \
  --mount /data/seismic-1b.vzc=/data/seismic-1b.vzc --port 8787
# then open http://127.0.0.1:8787/?file=/data/seismic-1b.vzc
```

The server answers `Range` with `206` and `Content-Range`, answers `HEAD`, sends CORS headers, and never lets the browser cache (`Cache-Control: no-store`). `GET /__log` returns every request with its status, byte range and bytes sent; `/__log?reset=1` also clears the log.

It sends a strong `ETag` (the file's size and modification time) and honours `If-Range`: a range is served only while the validator is still the file's tag, and otherwise the whole file comes back with `200`, as HTTP specifies for a file that changed. A file is opened by its real path and only when that lies inside the folder or file that was mounted, so a symbolic link cannot serve anything outside it.

The server is for measuring on your own machine and nothing else. It listens on `127.0.0.1` unless `--host` says otherwise, and anyone who can reach it can read the request log and clear it. Do not expose it to a network.

| Flag                | Effect                                                                                 |
| ------------------- | -------------------------------------------------------------------------------------- |
| `--kbps <n>`        | Pace each response body at `n` kilobits per second (20 Mbit/s is `--kbps 20000`)       |
| `--latency-ms <n>`  | Wait `n` ms before each response                                                       |
| `--no-range`        | Ignore `Range` and always send the whole file, as some hosts do                        |
| `--isolate`         | Send the headers that make a page cross-origin isolated (a finer clock for benchmarks) |
| `--log-file <path>` | Write the request log as JSON on exit                                                  |

Throttling here is per response, so two responses in flight each get the full rate. `run-chromium.mjs` does not use it; it limits the page through the browser instead, where the limit is shared.

## 3. Measure the viewer

```bash
node benchmarks/pyramid/run-chromium.mjs --file /data/seismic-1b.vzc --name seismic-1b
```

It builds `examples/billion-points`, serves the build and the file, opens the page in headless Chromium with the network limited through the DevTools protocol (`Network.emulateNetworkConditions`: 20 Mbit/s and 40 ms by default, HTTP cache off), and writes `results/<name>.json`. The chart is exactly 2,000 device-pixel columns wide (a 1,000 CSS pixel window at device pixel ratio 2); the run fails if the canvas is any other width. The flags are listed at the top of the script.

What each number means:

| Results field                    | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Pass-bar row |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| `firstPaint.ms`                  | Navigation start to the end of the draw call that put the exact whole-series picture on the canvas, over `--opens` cold page loads. Nothing navigates before it; the runner stops if the first paint was anything else. It includes fetching the page and its script through the same throttled link.                                                                                                                                                                                                                                                                                                                                                                                                 | 5            |
| `firstPaint.opens[]`             | Each open: `bucketsPerColumn` and `fillOfWidth` describe the whole-series step the viewer chose (how many buckets of one level share a column, and how much of the width the series fills). More buckets per column means more bytes before the first paint.                                                                                                                                                                                                                                                                                                                                                                                                                                          |              |
| `trace.frames.all.intervalMs`    | Time between consecutive animation frames over the whole scripted trace: the frames with an interaction and the frames in which the chart waited for an answer and painted it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 6            |
| `trace.frames.all.workMs`        | Script time inside each frame's callback: the interaction plus the whole redraw. The reader decodes an answer between frames, when its bytes arrive; that time is not in here, and shows in the interval if it delays a frame                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 6            |
| `trace.frames.all.missedFrames`  | Frame-clock periods skipped (an interval of two periods is one missed frame)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 6            |
| `trace.frames.moving.…`          | The same three over only the frames in which an interaction moved the view                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |              |
| `trace.timeToExactMs`            | From an interaction to the exact picture of its viewport. Steps whose viewport was replaced by the next interaction first are counted in `stepsSuperseded` and have no time. A step the reader answered approximately (a file with its own `x`, zoomed in past its finest level) is counted in `stepsAnsweredApproximately` with its time in `timeToApproximateMs`, never here.                                                                                                                                                                                                                                                                                                                       |              |
| `trace.settleMs`                 | After the last interaction of each gesture, the wait for the reader's picture of the viewport it stopped on: exact, except for the `settlesOnApproximate` gestures that stopped on an approximate one                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |              |
| `coldAligned.requests`, `.bytes` | One aligned viewport of 2,000 columns on a random level at a random place, from a reader with an empty cache. `asDescribed` says whether every sample came back aligned, exact and with data in all 2,000 columns. In a file with its own `x` only buckets that hold points are stored, so the place is chosen from its `x` column, on the level drawn or one next to it, where every column is filled; if there is none, the fullest window found is measured, counts in `reducedWorkloadSamples` and makes `asDescribed` false (`columnsFilled` says how full). A file with no level of 2,000 records has no such viewport: the result then holds `skipped` with the reason in place of the numbers | 7            |
| `coldRaw.bytes`                  | The largest viewport read raw: 64 points in each of 2,000 columns, at a random place. It is cut by counting samples (for a file with its own `x`, from its `x` column), and `asDescribed` says whether every sample came back raw, exact and with that many points. A window that repeated `x` values made smaller counts in `reducedWorkloadSamples` and makes `asDescribed` false. A file with fewer points is `skipped`                                                                                                                                                                                                                                                                            | 8            |
| `…WithOpen`                      | The same plus opening the file: what a first visit to that viewport costs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |              |
| `file.indexShareOfRawY`          | Bytes of all levels over bytes of the raw `y` column                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 9            |
| `frameClock`                     | The frame period measured over thirty idle frames before the trace, and whether it was steady                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |              |
| `machine`, `browser`, `network`  | CPU model, cores, load average at start and end, Chromium version, renderer, the link                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |              |

Things to know when reading them:

- **The frame clock.** Headless Chromium has no display. `requestAnimationFrame` ticks at about 60 Hz from an internal timer and the canvas is rasterized in software (`browser.renderer` names SwiftShader). A frame interval cannot be shorter than the clock's period, so a perfect run has every interval at about 16.67 ms and the literal count of intervals over 16.7 ms (`over16_7ms`) flips on timer noise. Judge smoothness by `missedFrames` and `over25ms`, and the cost of a frame by `workMs`, which does not depend on the clock. Nothing here measures presentation on a real display.
- **Percentiles** are nearest-rank: each is a value that occurred.
- **The trace** (`viewer.runTrace` in `examples/billion-points/src/viewer.js`) is seeded: three gestures in ten are pans of 8 to 24 frames with eased speed, the rest are runs of up to ten zoom notches toward a level drawn evenly from the whole ladder, down to four steps of raw points. About half the interactions are pans. It is the same for a given seed, file and width.
- **Prefetching** is on, as in the page (`--no-prefetch` switches it off). Its requests are in the totals and not in the cold-viewport numbers, which use the reader directly.
- **Reader and server counts.** Cold viewports are counted twice, by the reader (`chart.stats`) and by the server's log; `readerAndServerAgree` says whether they match. For the trace the server can report more bytes than the reader (`serverBytesSent` against `readerBytes`): the server writes a whole response before a throttled page has read it, so a request the viewer cancels counts in full on the server and not at all in the reader.
- **Cold** means a new `ChartFile` with an empty block cache and the browser's HTTP cache disabled. The connection to the server is reused.
- A run on a shared or busy machine is not a score. Say so with `--label`; the load average is recorded either way.

## 4. Measure the session index

```bash
pnpm --filter @vizcrush/core build && pnpm --filter @vizcrush/downsample build
node benchmarks/pyramid/session-index.bench.mjs            # Node
node benchmarks/pyramid/run-session-browser.mjs            # Chromium, writes results/session-browser.json
```

Both time `TimeSeriesSession.view` with `index: true` against the same session without it, at 10 thousand to 20 million visible points, 2,000 CSS pixels wide, 4 points per pixel, on a generated random walk (or, with `ticks`, irregular `x` with repeats). Each row is the median and 95th percentile of 30 calls, each on a viewport not asked for before, after warm-up; the speedup is the ratio of medians, and the load average is printed with it. Both keep count of the viewports each session has answered. A row that could not be given fresh ones says so in its `windows` field and in a line under the table: the last row always (all points are one window), and any row of a series not much longer than its span (10,001 points have two windows of 10,000). A row of a short series that repeats windows is timed with the caches flushed before each call of both sessions, and gives the indexed session's unflushed time beside it. The last row flushes before the indexed session's calls only, as it always has: its baseline is timed as it comes, which if anything counts against the index. The default 20-million-point run repeats nothing but the last row. The baseline is asked for the JS backend in both, so the WASM boundary copy is not counted against it.

The browser run times the same single calls: one `session.view()` per sample, each on a viewport not asked for before. A browser clock is coarse (5 µs on a cross-origin isolated page, which this one is; 100 µs otherwise), and nothing is batched to hide that: an indexed call that takes less than the clock's step reads as zero or one step, so treat the indexed medians of the smallest rows as accurate to that step and no finer. It needs about 70 bytes of memory per point in the tab; `--points` lowers the size.

## 5. Measure the file against a scan

```bash
node benchmarks/pyramid/file-vs-lttb.bench.mjs <file.vzc> <raw.i32>
```

Opens the file on a new reader for every call and answers one aligned viewport of 2,000 columns, at 10 million, 100 million and 1 billion visible points, against `lttbCore` over the same samples held in memory. The scan is not charged for reading the samples and is not run above 100 million points.

## 6. Tests

```bash
pnpm exec vp test run benchmarks/pyramid
```

`serve.test.mjs` covers the range logic (suffix and open-ended ranges, clamping, 416, sizes beyond 32 bits) and the server end to end, a file replaced during a response included. `measure.test.mjs` covers the statistics and the choice of the cold viewports. `viewer-raster.test.mjs` checks that the viewer's rasterizer lights the same pixels from a per-column reduction as from the raw points, and the choice of the whole-series step. `viewer-lifecycle.test.mjs` mounts the viewer on a stand-in for the page and checks what its promises, its panel and its canvas do when files are opened, replaced, empty, unreadable or at the edges of what a double holds. `try-it/release.test.mjs` covers the lock and the all-or-nothing replacement of the static folder's files.
