# Changelog

## Unreleased

### `@vizcrush/downsample`

- Adds `index` to `TimeSeriesSessionOptions`: `index: true` (or `index: { blockSize }`) keeps a min/max index beside the ring, and `view()` then returns the exact M4 reduction (first, minimum, maximum and last point of each of `floor((pointBudget - edgeNeighborPoints) / 4)` columns) in time that follows the column count instead of the visible points. Off by default; a session without it behaves and allocates as before.
- **`ViewportDecisionReason` gains `"index"`,** the `reason` of a viewport the index answered. Only an indexed session returns it, but a `switch` that is exhaustive over the type needs a case for it.
- `TimeSeriesBufferAccounting` gains the optional `indexCapacityBytes`, present for an indexed session and counted in `totalAccountedCapacityBytes`: about 1.33 bytes per point of capacity at the default block size. An indexed session reserves its linearization scratch only when a viewport first takes the unindexed path.
- The worker protocol, `TimeSeriesWorkerClient` and `installTimeSeriesWorkerHost` are unchanged. A worker entry opts in where it constructs its session.

## `core` is the default MCP toolset (2026-12-18)

### `@vizcrush/mcp-server` v3.0.0

- **Breaking: the server registers 12 tools by default, not 24.** `core` is now the default toolset. To keep every tool, start the server with `--toolset full`, set `VIZCRUSH_MCP_TOOLSET=full`, or pass `createServer({ toolset: "full" })`. A call to a tool outside the active toolset fails with `ERR_UNKNOWN_TOOL`, and the hint names `--toolset full`.
- `core` gains `vizcrush_histogram`, so it has 12 tools.
- The 3D index resources are registered only in `full`, as before, so they are no longer present by default.
- Why: in the toolset eval, agents were as accurate with `core` as with `full` (Opus 5.5 and Haiku 5.5), and a run cost 28% less on Opus and 16% less on Haiku. Histograms were the one task the 11-tool `core` lost in both models; with the tool added it passes in both.

## 3D index resources, file tools reject a wrong delimiter (2026-12-16)

### `@vizcrush/mcp-server` v2.2.0

- Adds the `vizcrush://indexes3d` and `vizcrush://indexes3d/{index_id}` resources, so 3D indexes, their approximate bytes, and store usage are visible the way 2D ones are. They are registered only where `vizcrush_build_index_3d` is, so not in the `core` toolset.
- The `not found` hint for a 3D index now names `vizcrush://indexes3d`.
- **Fixes silent garbage from `vizcrush_load_file`.** Loading a `;`-delimited file with the default `,` returned success with one column used as both `x` and `y`. A delimiter that leaves the header unsplit while `,`, `;`, tab or `|` would split it now fails with `ERR_DELIMITER_MISMATCH`, and the hint names the likely delimiter. `vizcrush_inspect_file` does the same.
- Cells must be wholly numeric. `2abc` or `5;2` was read as `2` or `5`; such rows are now counted in `skipped_rows`.

## MCP failure contract, completed (2026-12-15)

### `@vizcrush/mcp-server` v2.1.0

- Schema failures and unknown tool names now return the coded body too, as `ERR_INVALID_INPUT` and `ERR_UNKNOWN_TOOL`. In 2.0.0 they arrived as `isError` with plain text. A tool outside the active toolset gets a hint naming `--toolset full`.
- **Fixes the `vizcrush://indexes/{index_id}` resource**, which was registered as a literal URI and so never resolved an index. It is now a template, lists each stored 2D index, and fails with JSON-RPC `-32002` (`data.code: "ERR_INDEX_NOT_FOUND"`) for one that is not stored.

## MCP failure contract (2026-12-07)

### `@vizcrush/mcp-server` v2.0.0

- **Breaking: error shape.** A tool that cannot run now returns an MCP error result (`isError: true`) with `{ error: { code, message, hint? } }`. Missing indexes, unreadable files, and missing columns previously came back as a successful result containing `{ error: "…" }`.
- Downsampling tools reject decreasing `x` with `ERR_UNSORTED_X` instead of returning wrong buckets; `vizcrush_auto_downsample` still accepts unordered `x` with `data_hint: "scatter"`. Tools that take paired coordinate arrays reject empty input and length mismatches.
- Stored indexes are bounded by approximate bytes (`VIZCRUSH_MAX_INDEX_BYTES`, default 256 MiB per dimension) as well as count, with an optional idle TTL (`VIZCRUSH_INDEX_TTL_MS`). Build results report `approx_bytes` and `evicted_index_ids`. The registry no longer retains the raw input arrays alongside each index.
- Adds `--toolset core` / `VIZCRUSH_MCP_TOOLSET=core` / `createServer({ toolset })` to register 11 intent-level tools. The default remains all 24.
- The `vizcrush_optimize_chart` and `vizcrush_migration_guide` prompts no longer ask for a speedup estimate or point at `vizcrush_benchmark`, which times only the JS cores.

## Caret ranges and backend contracts (2026-11-26)

Every package republishes in this release. Tarballs already on npm keep their exact sibling pins, so the range fix only reaches consumers through new versions.

### Inter-package dependencies are caret ranges

- Published packages now depend on their `@vizcrush/*` siblings with `^` ranges instead of exact versions, so mixed installs deduplicate onto one compatible `@vizcrush/core`.
- **Fixes `@vizcrush/downsample` 1.1.0**, which was published pinned to `@vizcrush/core` 2.0.0. That core lacks the `requestedBackend`/`reason` fields and the `KernelBackendReason` type the session and worker subpaths rely on, so those fields were `undefined` and `dist/session.d.ts` failed to type-check. Use 1.1.1.

### `@vizcrush/core` v2.1.0

- `withBackend` results report `requestedBackend` and `reason`; exports `KernelBackendReason`.
- `init()` returns `preferredBackend`. `backend` remains as a deprecated 2.x alias.

### `@vizcrush/ai` v1.0.1

- Anomaly and changepoint detection ignore non-finite values and report indices into the original input.
- Variance is documented as population variance; `@vizcrush/aggregate` keeps sample variance.
- Drops the unused `@vizcrush/core` dependency.

### `@vizcrush/downsample` v1.1.1

- Worker client and host share one request/response envelope.

### `@vizcrush/aggregate` v1.1.2, `@vizcrush/spatial` v1.0.1, `@vizcrush/spatial3d` v1.0.1

- Sketches and spatial handles select their JS or WASM adapter once. Fixes the `spatial3d` WASM parity gate.

### `@vizcrush/mcp-server` v1.1.1

- Spatial indexes live in a per-server 2D/3D registry.
- Downsample tool results report the backend that actually ran and why.
- `zod` 4.6.

### `@vizcrush/bin` v1.1.1, `@vizcrush/bin3d` v1.0.1, `@vizcrush/transform` v1.0.1, `@vizcrush/react` v1.0.2

- Republished for the caret ranges; no behavior change.

## Dependency and toolchain refresh (2026-09-09)

- Updates every direct npm and Rust dependency to its latest stable compatible release, including Vite 8, Vitest 5, TypeScript 7, Zod 4, deck.gl 9.4, Three.js r186, and wasm-bindgen 0.2.128.
- Moves repository development and CI to the latest Node.js 24 LTS, pnpm 12.3.4, and Rust 1.98.1, and refreshes pinned GitHub Actions. Node.js 26 remains excluded after the regression suite measured LTTB 2.5–3× slower across all input sizes.
- Adopts current optimized APIs: Zod's compiled schemas and `z.int()`, Vitest's persistent transform cache, deck.gl's WebGL-only export condition, and Three.js's WebGPU renderer with asynchronous initialization.
- Pins patched transitive `hono`, `qs`, Vite, and `fflate` releases; the full dependency audit reports no known vulnerabilities.

## @vizcrush/downsample v1.1.0 (2026-09-07)

### Bounded streaming viewport sessions

- Adds `@vizcrush/downsample/session`, a renderer-independent time-series session with validated paired `Float64Array` input, fixed-capacity circular retention, inclusive viewport selection, continuity neighbors, and pixel-bounded LTTB output.
- Adds `@vizcrush/downsample/worker-client` and `@vizcrush/downsample/worker-host` for persistent browser-worker ownership, bounded latest-request scheduling, source/request identity, explicit lifecycle failures, and separate worker-processing timing.
- Adds acknowledged streaming ingestion with safe-copy and explicit-transfer modes, one-unacknowledged-batch backpressure, atomic host validation, and named typed-array buffer accounting.
- Existing primitive signatures and global backend-selection behavior are unchanged.
- The million-point Canvas example and adoption guide document ownership, follow-latest behavior, cleanup, actual JS/WASM execution, reproducible local measurement/export, and renderer integration. Packaged artifacts and the complete demo flow are verified in Chromium, Firefox, and WebKit.

## Reliability and adoption hardening (2026-08-29)

### `@vizcrush/mcp-server` v1.1.0

- Resolves real filesystem targets before enforcing allowed directories, closing symlink escapes.
- Uses a dedicated CLI entry so npm/pnpm bin shims and symlinked installs start reliably.
- Binds HTTP to loopback by default, validates tokenless request authority/origin against the listener, requires authentication for non-loopback listeners, and measures streamed request bodies rather than trusting `Content-Length`.
- Caps file rows and spatial query results, bounds retained indexes with LRU eviction, and adds `vizcrush_delete_index`.
- **Breaking behavior:** HTTP now binds to loopback by default, file tools reject inputs above 10 MiB by default, and the package starts through the dedicated `dist/cli.js` entry instead of treating `dist/index.js` as an executable.

### `@vizcrush/react` v1.0.1

- Invalidates in-flight results when inputs are cleared, reacts to explicit bin ranges, and recreates streaming accumulators when `windowSize` changes.

### `@vizcrush/aggregate` v1.1.1

- Fixes rolling `StreamingStats` at `windowSize=1`, which divided by zero while replacing the single retained value.

### Repository verification

- Benchmarks call shipped cores with deterministic data and a regenerated, seed-validated baseline; missing or incomplete baselines fail instead of reporting zero regressions.
- Freshly packed npm artifacts, including the transitive `@vizcrush/core` dependency, execute JS/WASM parity checks in Chromium, Firefox, and WebKit.
- Source-derived documentation inventories and pnpm-catalog dependency policy checks now fail CI on drift.
- Adds a production adoption path with renderer adapters and deployment checks.

## @vizcrush/aggregate v1.1.0 (2026-08-29)

### `appendAndDownsample` now throws

- **It never worked.** The function returned array indices rather than data:
  for any input it produced `y = [0, step, 2*step, ...]`. Given 500 points of
  `42.0` with a spike of `9999` it returned `0, 50, 100 ... 450`, containing
  none of the caller's values. The source said as much
  (`y[i] = i * step; // placeholder`). It shipped in 1.0.0.
- Charted, that output is a clean diagonal, which is why it went unnoticed: it
  looks like a plausible series. It now **throws**, and the error names the
  replacement. Nothing that worked breaks, because nothing worked — every
  caller was already receiving fabricated numbers. A `@deprecated` tag was not
  enough: it is invisible at runtime and to JavaScript callers.
- **No drop-in replacement, deliberately.** `StreamingStats` is a fixed-size
  rolling window over _values_ and never retained the x/y history a
  downsampler needs. Keep chart history in application state and downsample it:
  `lttb(historyX, historyY, 1000)` from `@vizcrush/downsample`.
- The claim is also removed from `VIZCRUSH_SPEC.md`, the MCP observability
  scenario, `site/index.html`, and the streaming-dashboard card in the examples
  gallery, all of which still advertised it.
- Two tests now cover the behaviour; the function previously had none, which is
  how a stub reached npm.

## Architecture pass (2026-08-13)

### Deep-module cleanup — findings 1, 2, and 5-lite of the August architecture review

- **Parity tests now run through the kernel seam.** Every package's JS ≡ WASM
  parity suite exercises the production `defineKernel` path (marshal →
  dispatch → unmarshal) via `withBackend`, asserting which backend actually
  ran, instead of calling raw wasm-bindgen exports with bespoke re-packing.
  A missing WASM build now **fails** CI (`VIZCRUSH_REQUIRE_WASM=1`) instead
  of silently skipping — previously CI's TypeScript job never built WASM at
  all, so parity had never once run in CI. Test seam:
  `injectWasmModuleForTesting` substitutes only the module transport (Node
  can't run bindgen's `import.meta` fetch).
- **Spatial handles are opaque** (breaking, pre-npm-publish):
  `QuadtreeHandle`, `SpatialHashGridHandle`, and the spatial3d handles no
  longer expose `_core` / `_wasmTree` / `_wasmGrid`; adapter identity lives in
  a module-private WeakMap. Queries on a foreign or deserialized object now
  throw a descriptive error instead of returning empty results. MCP tools use
  the public query API rather than reaching into handle internals.
- **Truthful backend reporting:** new `bin2dWithBackend` reports
  `"webgpu" | "wasm" | "js"` for what actually ran (a fallen-back `webgpu`
  request reports the real path). The MCP `vizcrush_capabilities` tool now
  probes the runtime via `detectCapabilities()` instead of returning a
  hard-coded all-false table, and `vizcrush_benchmark` measures the real JS
  cores instead of inline approximations.

## @vizcrush/bin v1.1.0 (2026-07-31)

### WebGPU compute path for bin2d — opt-in, measured

- **`bin2d(x, y, opts, { backend: "webgpu" })`** runs the previously-draft
  `bin2d.wgsl` compute shader on a real WebGPU pipeline: lazy device
  acquisition with device-loss recovery, f64→f32 range rebase (epoch-scale
  values bin correctly), silent fallback to the wasm/js kernel on any failure.
- Never auto-selected — and for a reason: measured end-to-end it is ~15×
  slower than WASM at 100K/1M/5M points on Apple Silicon/Metal
  (upload + dispatch + readback dominate; ADR 0004 has the numbers and the
  conditions under which this could flip).
- Parity: totals identical to the f64 cores; at most a few boundary-adjacent
  counts differ (f32 bin-edge effects). Edges are always f64.
- New exports: `bin2dGpu`, `rebaseToF32`, `bin2dBounds`; new
  `benchmarks/webgpu-bin2d.html` harness and
  `benchmarks/results/webgpu-bin2d.json`.
- The other four `.wgsl` files remain unwired drafts.

## @vizcrush/core v2.0.0 (2026-05-29)

### Breaking changes — core honesty pass

The backend kernel is now the single consumer of backend selection, so the
decorative parts of `@vizcrush/core`'s public surface have been retired or made
truthful.

- **`Backend` narrowed to `'wasm' | 'js'`.** A single SIMD-enabled WASM binary is
  always built and no WebGPU compute path is wired, so `'wasm-simd'` and
  `'webgpu'` never named a distinct selectable path. `selectBackend` now returns
  `'wasm'` when WebAssembly is available and `'js'` otherwise. `detectCapabilities`
  still probes WebGPU/SIMD/SharedArrayBuffer for reporting.
- **Removed `DEFAULT_THRESHOLDS` and the `BackendThresholds` type.** These were
  exported but unused; the real size threshold lives in the kernel as
  `DEFAULT_AUTO_THRESHOLD` / a spec's `autoThreshold`.
- **Removed the SharedArrayBuffer zero-copy module.** `createHandle`, `fromHandle`,
  `toSharedFloat64Array`, `createSharedFloat64Array`, `createSharedUint32Array`,
  `isShared`, `hasSharedArrayBuffer`, and the `SharedDataHandle` type are gone.
  They were never consumed; the kernel marshals typed arrays across the WASM
  boundary directly, which is the honest zero-copy story.
- **Removed the `DownsampleOptions` type and the unused `backend?` field on
  `Bin2dOptions`.** Per-call backend selection is expressed via the kernel's
  `KernelCallOptions` (`backend?: 'auto' | 'wasm' | 'js'`).

**Migration:** drop imports of the removed symbols. If you read `init().backend`
for display, expect `'wasm' | 'js'`. To force a path per call, pass
`{ backend: 'js' | 'wasm' | 'auto' }` (a `KernelCallOptions`) to an algorithm
function instead of the old `DownsampleOptions.backend`.

## v1.0.0 (2026-03-31)

### Initial Release

> **Correction (2026-07):** this entry originally described a
> `WebGPU → WASM+SIMD → WASM → JS` backend chain and WASM speedup figures that
> were never real. No WebGPU compute path was ever wired, and `+simd128` does
> not change the generated code for these kernels (see ADR 0002/0003). The
> entry below is corrected to what v1.0.0 actually contained.

**Core Library**

- `@vizcrush/core` — Init, capability detection, backend selection (plus
  SharedArrayBuffer utilities and a WebGPU device probe, both removed in
  v2.0.0 as never-consumed)
- `@vizcrush/downsample` — LTTB, MinMaxLTTB, M4, LTOB downsampling algorithms
- `@vizcrush/bin` — 1D histogram, 2D density grid, hexagonal binning
- `@vizcrush/aggregate` — Welford stats, streaming accumulator, DDSketch/KLL quantile sketches, append+downsample
- `@vizcrush/transform` — Radix sort, min-max normalization, range filter
- `@vizcrush/spatial` — Quadtree, kd-tree (2D spatial indexing)

**3D Extensions**

- `@vizcrush/spatial3d` — Octree, 3D kNN, frustum culling
- `@vizcrush/bin3d` — 3D voxel grid binning

**AI Features**

- `@vizcrush/ai` — Anomaly detection (MAD Z-score), changepoint detection (CUSUM), auto-optimization, natural language query parsing, LLM-ready data summaries, shape embeddings with cosine similarity

**Framework Integration**

- `@vizcrush/react` — useDownsample, useBin2d, useStats, useStreamingStats hooks

**AI Agent Integration**

- `@vizcrush/mcp-server` — 23 MCP tools, 3 prompts, 2 resources, stdio + HTTP transport

**Engine**

- 9 Rust crates compiled to WebAssembly, with a pure-JS fallback core
- Automatic backend selection: WASM → JS fallback
- 5 WGSL shader drafts (never wired to a compute path; see ADR 0002)
- 435 tests (158 Rust + 277 TypeScript), counted at the 2026-07-30 honesty pass rather than at this release

**Performance**

- LTTB 1M→1K: ~1.8ms (JS core, Node/V8); WASM ~4× faster in Chromium,
  engine-dependent elsewhere (ADR 0003; the Chromium figure was true of builds
  through 148 and superseded at Chromium 149 — see ADR 0003's addendum)
- Octree build 500K: ~200ms; 3D kNN query (k=10): ~0.3ms; 3D range query: ~0.01ms

**Examples**

- 37 interactive examples: financial time-series, IoT heatmap, streaming dashboard, ChartGPU integration, D3 large scatter, 3D point cloud, voxel heatmap, 3D benchmark, LiDAR terrain, globe visualization, medical volume viewer, Three.js integration, AI playground, MCP demo configs, and more
