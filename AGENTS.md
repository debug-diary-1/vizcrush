# vizcrush for coding agents

Changing this repository: read `CLAUDE.md` first; it lists the build and release traps.

Writing application code that calls `@vizcrush/*`: the rules below are the ones the types do not enforce.

## Columns, not points

Every kernel takes one `Float64Array` per coordinate (`x`, `y`, and `z` in 3D) and returns typed arrays. Build the columns once where the data arrives and keep them; convert to the renderer's shape only at the draw call, from the downsampled result.

```typescript
import { lttb } from "@vizcrush/downsample";

const { x, y } = await lttb(xs, ys, chartWidthPx); // Float64Array in, Float64Array out
```

## Ordered x for downsampling

`lttb`, `minMaxLttb`, `m4`, and `ltob` bucket by position and assume `x` never decreases. They do not check: unordered input returns plausible, wrong points. Order the series before the call, keeping each `y` with its `x`. `sortBy` from `@vizcrush/transform` returns a new array, so assign both results, `y` first:

```typescript
ys = await sortBy(ys, xs); // ys reordered by xs
xs = await sortBy(xs);
```

`TimeSeriesSession` is the exception and throws a `RangeError`.

Unordered scatter data is a binning problem: use `bin2d` or a spatial index from `@vizcrush/spatial`.

## Choosing the downsampler

Call `autoOptimize(x, y, screenWidth)` from `@vizcrush/ai` and use the `algorithm` it returns. It is deterministic and picks MinMax-LTTB for spiky series, where plain LTTB flattens extrema. Its `estimatedSpeedup` is the point-reduction ratio, not a timing.

## Backends

Leave the backend on its default. The selector picks `wasm` or `js` from input size and falls back by itself.

- WASM versus JS speed depends on the engine: about 1.1× in Chromium 149+, near parity or slower in Firefox and Safari. Quote a speedup only after measuring in the target browser.
- `bin2d(..., { backend: "webgpu" })` is opt-in and slower end to end than WASM, because rebase, upload, and readback dominate. Use it only when asked to.

`docs/user-guide/backends.md` has the selection rules; ADR 0002–0004 in `docs/adr/` have the measurements.

## Workers

Call kernels directly from the thread that holds the data. For a large series explored while it streams, use the shipped worker pair, `TimeSeriesWorkerClient` and `installTimeSeriesWorkerHost`, and load with `{ transfer: true }` so the buffers move instead of being structured-cloned. Transfer needs each column to own its whole `ArrayBuffer`; a subarray or two columns sharing one buffer is rejected. A hand-rolled `postMessage` wrapper around a kernel clones both columns on every call. `docs/user-guide/streaming-viewport.md` has the setup.

## Stale sources

`VIZCRUSH_SPEC.md` is the original vision document. Its WebGPU auto-selection, SIMD, and speedup claims were retracted; trust `docs/ARCHITECTURE.md` and the ADRs over it.

## MCP server

`docs/user-guide/mcp.md` lists the tools, the `core` toolset, and the error codes. A result with `total_count: 0` matched nothing; a failed call is an `isError` result carrying a code.
