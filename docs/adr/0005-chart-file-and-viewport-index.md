# ADR 0005 — A pixel-budget index: viewports that cost screen pixels, not data points

- **Status:** Proposed (pass bar written before the work; results appended below when measured)
- **Date:** 2026-12-26
- **Relates to:** ADR 0001 (resident buffers deferred until a per-frame use case), ADR 0003 (scan speed is engine-dependent), PRD #58 (streaming viewport)

## Context

`TimeSeriesSession.view` copies the whole ring and runs LTTB over every visible
point on each pan or zoom. That is a full scan per interaction, and the scan is
already within a small factor of memory speed in every engine, so a faster
scan cannot buy much. A series larger than memory cannot be opened at all.

Maps (PMTiles, COG), point clouds (COPC) and genomics tracks (bigWig) solve
the same problem with one static file of pre-reduced levels read by range
requests. We found no equivalent for ordinary time series. We do not claim to
be first.

## Decision

1. **A file format**, `.vzc`, specified in
   [`docs/reference/chart-file-format.md`](../reference/chart-file-format.md):
   a header, a ladder of M4 levels with fixed-size records, and the raw
   columns. No compression and no server.
2. **Two independent implementations**: `crates/vizcrush-chartfile` (builder,
   reader and the workspace's first native binary, `vzc`) and
   `packages/chartfile` (TypeScript reader and in-memory builder, no
   dependencies). They must produce identical files and identical answers.
   The browser reader is TypeScript because the cost is I/O, not arithmetic,
   and ADR 0001 and 0003 show the WASM boundary copy would dominate.
3. **The same idea in memory**, opt-in, behind `TimeSeriesSession`: a min/max
   index over the ring that answers any viewport exactly, because in memory
   the column edges can drop to the raw points for free.
4. `packages/chartfile` is `private` until the maintainer decides its name and
   whether to publish it. Nothing is added to the release workflow.

## What "exact" means here

Under a one-pixel, non-anti-aliased reference rasterizer, the picture drawn
from the reduced points equals the picture drawn from the raw points. That
needs four points per pixel column. Under anti-aliasing any M4 reduction
differs by sub-pixel coverage; we do not claim otherwise.

The file reader is exact for aligned viewports and for viewports small enough
to read raw points. Between those it is bounded: no point is lost, a point
can be drawn one pixel column to the left of its true place, and the edge
columns can show points from just outside the viewport. The in-memory index is exact for
every viewport.

## Pass bar

Scores use real recordings. Generated data is for finding bugs and for scale
runs, and is labelled wherever it appears. A referee owns held-out recordings,
viewport seeds and its own rasterizer outside the repository; workers never
read them, and only totals per dataset family come back.

| #   | Measure                                                                                                                                                                                  | Bar                                    |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| 1   | Differing pixels, aligned and raw viewports, 1,000 random viewports per held-out file                                                                                                    | 0                                      |
| 2   | Approximate viewports: lit pixels of the raw picture with no lit pixel in the same row within one column of the reader's picture, and the reverse outside the first and last two columns | 0, and the differing share is reported |
| 3   | `TimeSeriesSession.view` with the index against without it, 10 million or more visible points, same machine, Node and Chromium                                                           | 100× faster at the median              |
| 4   | Index output against brute-force M4 over the same columns, any viewport                                                                                                                  | identical                              |
| 5   | A real recording of 1 billion samples over a 20 Mbit/s, 40 ms link: open to first full-series paint                                                                                      | about 1 s                              |
| 6   | Same file: p95 frame time over a scripted pan-and-zoom trace                                                                                                                             | under 16.7 ms                          |
| 7   | Bytes and requests for a cold aligned viewport, 2,000 columns                                                                                                                            | at most 200 KB and 4 requests          |
| 8   | Bytes for a cold raw viewport, 2,000 columns                                                                                                                                             | at most 1 MB                           |
| 9   | Index size against the raw `y` column                                                                                                                                                    | at most 25%                            |
| 10  | Build speed, single thread                                                                                                                                                               | at least 50 million samples per second |
| 11  | Rust and TypeScript builders on the same input                                                                                                                                           | byte-identical files                   |

Measured in Chromium only on the machine this was built on; Firefox and WebKit
runs are owed.

## Not in scope

Compression, Parquet input (a new Rust dependency: ask first), several series
in one file, missing values, appending to a file, WebGPU, and any change to the
default behaviour of `TimeSeriesSession`.

## Open questions for the maintainer

- US patents 11,830,166 and 11,295,414 describe min/max time-series tiles per
  resolution. Nobody here has read them. Review before promoting the format.
- The package name, and whether the file format belongs in this repository or
  beside it.

## Results

_To be filled from committed runs in `benchmarks/pyramid/results/`._
