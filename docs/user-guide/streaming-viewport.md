# Streaming viewport adoption

Use `TimeSeriesSession` when a chart must explore a large ordered series while new points arrive. The supported browser path keeps fixed-capacity history and preprocessing in one persistent worker, returns only a pixel-bounded result, and leaves rendering to your chart or Canvas code.

Try the [live million-point viewport](https://debug-diary-1.github.io/vizcrush/examples/viewport-session/) or copy its complete source from [`examples/viewport-session`](https://github.com/debug-diary-1/vizcrush/tree/main/examples/viewport-session).

## Install

```bash
npm install @vizcrush/downsample
```

There is no umbrella runtime dependency. The session, worker client, and worker host remain explicit subpath imports.

## Create the worker entry

Keep this entry in the consuming application so Vite and other static bundlers can discover it:

```ts
// viewport.worker.ts
import { TimeSeriesSession } from "@vizcrush/downsample/session";
import { installTimeSeriesWorkerHost } from "@vizcrush/downsample/worker-host";

const session = new TimeSeriesSession({
  capacity: 1_000_000,
  maxIngestionBatchPoints: 65_536,
  maxOutputPoints: 20_000,
  pointsPerPixel: 1,
});

session.load(initialTimestamps, initialValues);
installTimeSeriesWorkerHost(self, session);
```

Vite projects must keep `worker.format: "es"` because the WASM glue is code split:

```ts
// vite.config.ts
import { defineConfig } from "vite";

export default defineConfig({ worker: { format: "es" } });
```

`load()` and `append()` validate equal-length `Float64Array` pairs, finite coordinates, and nondecreasing timestamps before mutation. Duplicate timestamps remain in input order. An append may equal the newest retained timestamp but cannot precede it. When capacity is exceeded, the session evicts the oldest paired points through fixed circular storage.

## Own one worker client

```ts
// main.ts
import {
  TimeSeriesWorkerBusyError,
  TimeSeriesWorkerClient,
} from "@vizcrush/downsample/worker-client";

const worker = new Worker(new URL("./viewport.worker.ts", import.meta.url), {
  type: "module",
});
const client = new TimeSeriesWorkerClient(worker);

const response = await client.view(
  {
    xMin: visibleStart,
    xMax: visibleEnd,
    widthCssPixels: canvas.clientWidth,
    devicePixelRatio: window.devicePixelRatio,
  },
  { backend: "auto" },
);

renderLine(response.value.x, response.value.y);
console.log(response.value.backend, response.value.reason);
console.log(response.workerProcessingMs);
```

`workerProcessingMs` measures host handling inside the worker. Measure around `await client.view(...)` for caller round trip, and stop the caller-to-render timer only after your renderer completes. These are different boundaries; none is a universal frame-rate promise.

One viewport may run while one replaceable latest viewport waits. Replaced callers reject with `TimeSeriesWorkerSupersededError`. Synchronous WASM work already running is allowed to finish, but an obsolete result is suppressed.

## Append with backpressure

Safe-copy mode leaves producer buffers usable and snapshots their values when accepted:

```ts
await client.append(batchTimestamps, batchValues);
```

Transfer mode relinquishes two complete, separate `ArrayBuffer` instances immediately after client-side layout checks and backpressure acceptance:

```ts
await client.append(batchTimestamps, batchValues, { transfer: true });
// batchTimestamps.byteLength === 0
// batchValues.byteLength === 0
```

Subarrays, shared buffers, or x/y views over the same buffer reject before detachment. Only one append may be unacknowledged. Await its acknowledgement before producing another batch:

```ts
try {
  await client.append(x, y, { transfer: true });
} catch (error) {
  if (error instanceof TimeSeriesWorkerBusyError) {
    // This batch was not accepted and its buffers remain owned by the producer.
  }
}
```

Finite-coordinate, length, ordering, and configured batch-size validation happens in the worker before session mutation. A host validation error can therefore arrive after an accepted transfer has detached the producer buffers; only a client-side layout or backpressure rejection guarantees that transfer ownership stayed with the producer.

The client prioritizes the latest queued viewport between append batches. A viewport result identifies the source revision it actually read; it may reflect an earlier acknowledged append without being allowed to overwrite a newer viewport request.

## Follow, pan, and render

Follow-latest belongs in the controller, not retained storage. Keep the current visible span and move its end to `state.newestX` after an append acknowledgement. Disable following when the user pans. Do not move a panned-away domain when retention advances: `visiblePoints === 0` tells you the requested range was evicted, while an `edgeNeighborPoints` result may retain one line-continuity point.

Scale x positions from returned timestamps, not array indexes:

```ts
const px = ((result.x[index] - visibleStart) / (visibleEnd - visibleStart)) * width;
```

Returned x/y buffers belong to the caller. Convert them into renderer-specific objects only after reduction, and release results your renderer no longer needs.

## Index the history for exact, pixel-cost viewports

By default every `view()` copies the retained ring and runs LTTB over all visible points, so a pan across ten million points costs ten million points. Pass `index: true` and the session keeps a min/max index beside the ring. A viewport then costs time in proportion to its pixel columns, and returns the exact M4 reduction: the first, minimum, maximum and last point of every column, each with its true `x`.

```ts
const session = new TimeSeriesSession({
  capacity: 20_000_000,
  maxOutputPoints: 16_002,
  pointsPerPixel: 4,
  index: true,
});
```

The index is off unless you ask for it, and a session without it behaves exactly as before. With it:

- **When it answers.** `view()` makes the same comparison as before: the selected points (the visible points plus up to two edge neighbours) against the point budget. If they fit, they are all returned, with `reason: "no-kernel"`. If not, the index answers when the budget has room for at least one column, `C = floor((pointBudget - edgeNeighborPoints) / 4) >= 1`. A smaller budget (5 points or fewer with both neighbours) takes the unindexed path, with the `reason` that path reports.
- **Columns.** The edges are `e_j = xMin + j * ((xMax - xMin) / C)`. Column `j < C - 1` holds the visible points with `e_j <= x < e_(j+1)`. The last column holds every visible point with `x >= e_(C-1)`, which includes the points at `xMax`.
- **Points.** Each non-empty column contributes its first point, its minimum, its maximum and its last point, in the order they occur and without repeats. Among equal values the earliest point is the minimum or maximum, the same rule as `m4`. The result is the left edge neighbour if there is one, the columns' points, then the right edge neighbour, and never exceeds `pointBudget`.
- **Metadata.** `backend` is `"js"` and `reason` is `"index"`. `visiblePoints`, `selectedPoints`, `edgeNeighborPoints`, `pointBudget`, `sourceRevision` and `outputBytes` mean what they always mean. `"index"` is a new member of the `ViewportDecisionReason` type: a `switch` that is exhaustive over `reason` needs a case for it, though only an indexed session ever returns it.
- **Spans a double cannot hold.** If `xMax - xMin` overflows to `Infinity` there is no column width, and the viewport takes the unindexed path.

### Budget four points per pixel

M4 needs four points for each pixel column, so set `pointsPerPixel: 4`. Then drawing the result as a line with a one-pixel, non-anti-aliased rasterizer lights the same pixels as drawing every raw point, provided the columns are the pixel columns. Two edge neighbours take two points of the budget, which leaves `floor((4 * width - 2) / 4) = width - 1` columns: one too few. Ask for two more points to keep one column per pixel. With `devicePixelRatio` 1, half a pixel of width does it:

```ts
const result = await session.view({
  xMin,
  xMax,
  widthCssPixels: canvas.width + 0.5, // budget 4 * width + 2: one column per pixel
});
```

`maxOutputPoints` must allow that budget (`4 * width + 2`). Under anti-aliasing, any M4 reduction differs from the raw picture by sub-pixel coverage; the claim is for the one-pixel raster only.

### What it costs

The index takes about one and a third bytes per point of capacity at the default block size of 64: a sixth of one eight-byte column, 26.5 MB for 20 million points. `bufferBytes.indexCapacityBytes` reports it and `totalAccountedCapacityBytes` includes it. An indexed session does not reserve the two linearization scratch buffers, so `scratchCapacityBytes` is 0 and the session is smaller than an unindexed one of the same capacity. The scratch pair is reserved the first time a viewport takes the unindexed path, and stays.

`index: { blockSize }` trades memory for the raw points read at the two ends of a column. The size rounds up to a power of two; halving it doubles the index. Results do not depend on it.

`load()` and `append()` keep the index current. An append costs the appended points plus a short path through the index, not the capacity.

Timings depend on the machine and on what else it is running. `benchmarks/pyramid/session-index.bench.mjs` measures both paths on generated data.

### From the worker client

The session lives in the worker entry, so that is where the index is switched on. Nothing else changes: the client, the host and the messages between them are the ones described above.

```ts
// viewport.worker.ts
const session = new TimeSeriesSession({
  capacity: 20_000_000,
  maxOutputPoints: 16_002,
  pointsPerPixel: 4,
  index: true,
});
installTimeSeriesWorkerHost(self, session);
```

`client.view()` then resolves with `reason: "index"` results, and `client.state()` reports `bufferBytes.indexCapacityBytes`.

## Account for buffers

`client.state()` and append acknowledgements report:

- retained source bytes and fixed source-buffer capacity;
- reusable linearization scratch capacity;
- the min/max index, when the session has one;
- the maximum accepted pending append batch;
- the maximum caller-owned output pair; and
- their summed accounted capacity.

The browser example also accounts for its producer batch and retained comparison results. These figures are typed-array bounds, not total browser heap: worker runtime, WASM memory, renderer objects, messages, and garbage-collector state are outside that claim. Allocation is bounded, not absent.

## Dispose and surface failures

```ts
window.addEventListener("pagehide", () => void client.dispose(), { once: true });
```

`dispose()` is idempotent, rejects outstanding work, terminates the owned worker, and prevents late results from publishing. Worker startup and runtime failures remain visible; the client never silently falls back to main-thread processing.

## Run and export the measured scenario

From a repository checkout:

```bash
pnpm install
pnpm build:wasm
pnpm --dir examples/viewport-session dev
```

Choose **Run measured scenario**, then **Download raw JSON**. Each run first resets to the same seeded million-point state, regardless of prior interactive streaming. The local report contains that cold initialization, exact starting source index and revision, every viewport domain, warm viewport and real Canvas-resize samples, a navigation burst, steady-state streaming after retention is full, actual backends, numerical JS/WASM comparisons, raw frame gaps, p50/p95 timing summaries, scenario parameters, browser/package identifiers, and named buffer accounting. No telemetry is sent.

The provisional 100 ms p95 caller-to-render target is reported only for that run. Treat a miss as evidence to investigate on that device, not as a flaky CI threshold; treat a pass as local evidence, not a portable responsiveness claim.
