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
every viewport whose point budget leaves room for at least one column; smaller
budgets take the existing path.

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

### Changes to the bar after it was set

The bar above was written before any code. Three rows changed once real files
were measured, and the original wording is kept here so the change is visible.

- Row 2 originally read "approximate viewports: differing pixels that have no
  lit pixel in the same row one column away: 0", and the format said an extreme
  "can appear at most one pixel column to the left of its true place". The
  referee showed that rule lost points at the left edge and moved extremes
  several columns in bursty files. The approximate rule was rewritten (buckets
  overlapping the viewport are drawn, a bucket that would span more than two
  columns sends the viewport to raw) and row 2 was restated to match the bound
  the format now gives.
- Rows 8 and 9 hold only for uniform files with 4-byte samples. A raw viewport
  of 8-byte samples is 2,000 × 64 × 8 bytes, just over 1 MB, and an explicit
  file stores `x` as well. An explicit record is `24 + 4 × sizeof(dtype)` bytes,
  so its index is larger than 25% of `y`. Both are reported as not met for
  those files.
- A viewport sent to raw by the approximate rule has no size limit. How often
  that happens, and how large it gets, is reported with the scores.

## Not in scope

Compression, Parquet input (a new Rust dependency: ask first), several series
in one file, missing values, appending to a file, WebGPU, and any change to the
default behaviour of `TimeSeriesSession`.

## Open questions for the maintainer

- US patents 11,830,166 and 11,295,414 came up in a search for prior work on
  multi-resolution time-series display. Nobody here has read them, so nothing
  is known about what they claim. Review before promoting the format.
- The citation wording for the seismic recording in
  `benchmarks/pyramid/datasets/README.md` was written from memory of the data
  centre's request and could not be checked against its site.
- The package name, and whether the file format belongs in this repository or
  beside it.

## Results

Measured on 26 December 2026 on a 4-core x86 cloud machine (Xeon 2.8 GHz,
15 GB), Node 24.24 and headless Chromium 159; row 3 was retaken later the same
day on a replacement host (Xeon 2.1 GHz). Correctness rows come from the
referee's held-out set: five real recordings in four families (two ECG
recordings, a seismometer channel, market ticks and a cluster-load trace; 65
million points in all) and 37 generated hard cases. Its files and seeds are
not in this repository, so those rows cannot be reproduced from it; the
conformance script and the test suites are the committed checks. The referee
scored the tree three times with identical counts: before the speed pass on the
session index and the reader hardening, after it, and after the fixes that
followed code review.

| #   | Result                                                                                                                                                                                                       | Verdict                |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------- |
| 1   | 0 differing pixels on 6,670 aligned and 4,215 raw viewports of the held-out recordings through the TypeScript reader and 438 through the CLI; 0 on 11,345 viewports of the hard cases                        | met                    |
| 2   | 0 violations of either direction on 2,530 approximate viewports; 8% of lit pixels differ on ECG and seismic, 14% on ticks, 0.3% on the cluster trace                                                         | met as restated        |
| 3   | 93× to 101× at 10 million visible points and 106× to 157× at 20 million in Node (five runs); 96× to 98× and 98× to 116× in Chromium (two runs); 57× to 84× on irregular `x` with repeats                     | not met                |
| 4   | Identical on 1,805 held-out and 1,083 hard-case viewports, including after ring appends; an independent fuzz found no difference on 135,000 views before the speed pass and on 34,000 indexed views after it | met                    |
| 5   | 291 ms at the median of five opens (worst 317 ms), `results/seismic-1b.json`                                                                                                                                 | met                    |
| 6   | No missed frame in 777; frame work 2.9 ms at p95, 6.4 ms at worst. The interval itself sits on the 60 Hz clock (16.7 to 16.8 ms), so it cannot be under 16.7 ms                                              | met on frame work      |
| 7   | 49 KB in 1 request (uniform); 164 to 180 KB in 2 requests (ticks); opening a file is one more request of 64 KiB                                                                                              | met                    |
| 8   | 541 KB for 4-byte samples; 1.05 MB for 8-byte samples; 2.15 to 2.29 MB for ticks                                                                                                                             | met for 4-byte uniform |
| 9   | 20.83% for uniform files; 28.1% for ticks; 7.2% for the cluster trace                                                                                                                                        | met for uniform        |
| 10  | 128 to 137 million samples per second on the billion-sample file and 118 to 120 million on a 100-million-sample file, one pinned core; 19 to 20 million for 61 million ticks                                 | met for uniform        |
| 11  | 42 of 42 referee files and 24 of 24 conformance cases byte-identical                                                                                                                                         | met                    |

The billion-sample file is 116 days of one seismometer channel at 100 Hz
(`benchmarks/pyramid/datasets/`), 4.83 GB, built in 7.3 to 7.8 s with a peak of 10 MB
of memory. 102,885 of its samples fill gaps in the recording by repeating the
last value.

On the ticks recording, 3.4% of random viewports are sent to raw by the rule in
section 3.3 of the format; such a viewport holds up to 370,000 points (5.9 MB).
A ladder that goes finer where points are dense would remove this and is not in
version 1.

The ticks figures in rows 7 and 8 were retaken after review changed how the
cold viewports are picked: 12 of each, on a 61-million-tick file kept outside
the repository. Six of the raw viewports held up to 61 points fewer than
128,000, because repeated `x` moves a window's edge.

Row 3 (`results/session-node.json`, `session-node-irregular.json`,
`session-browser.json`; 20 million generated points, 2,000 pixels, each call on
a viewport not asked for before). These timings were retaken after review found
that the benchmark's cache flush read a buffer it had never written, so it
flushed nothing. By then the build machine had been replaced by another host
(4-core Xeon 2.1 GHz), so they are not comparable with the first set (90× and
99× in Node on the 2.8 GHz host) and replace it. In the committed run the index
answers in 0.77 ms at 10 million visible points and 0.68 ms at 20 million
after a real flush, against 73 ms and 107 ms without it. The 20-million row
moves between runs (0.68 to 1.04 ms); asked for the same viewport again
without a flush it takes 0.5 ms. On irregular `x` with many repeats the index
takes 1.0 to 1.9 ms. So the bar is met at 20 million points on evenly spaced
`x`, sits on the line at 10 million, and is missed on irregular `x`. A fresh
column costs about five cache and page misses (`x` and `y` at the edge, the
index record, `x` at the minimum and the maximum); going lower needs `x` and
`y` stored together, a change to the published class. The index costs 1.3
bytes per point and makes an append of 10,000 points take about twice as long
(0.11 ms against 0.05 ms in Node).

The file against a scan (`results/file-vs-lttb.json`): opening the
billion-sample file from disk and answering one exact 2,000-column viewport
takes 1.6 ms at the median whatever the span, reading 115 KB. An LTTB scan of
the same samples already in memory takes 36 ms at 8 million points (22×) and
404 ms at 98 million (255×); it was not run at 1 billion. So the file passes
100× from about 40 million visible points, not from 10 million.

Not measured: Firefox and WebKit, and any real network.
