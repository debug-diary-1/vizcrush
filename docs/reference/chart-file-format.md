# Chart file format (`.vzc`), version 1

A `.vzc` file holds one time series and a ladder of pre-reduced levels, laid out
so a reader can fetch exactly the bytes behind the pixels on screen with HTTP
range requests. There is no server component: any static host that honours
`Range` works, and so does a local `File`.

This page is normative. `crates/vizcrush-chartfile` (Rust: builder, reader, CLI)
and `packages/chartfile` (TypeScript: reader, in-memory builder) both implement
it and are tested against each other byte for byte. The decision record and the
pass bar are in [ADR 0005](../adr/0005-chart-file-and-viewport-index.md).

## 1. Model

A series is `n` points `(x_i, y_i)`, `i = 0 … n-1`, with `x` nondecreasing and
every value finite. A file is in one of two modes:

- **uniform**: `x_i = start + i * step` (computed exactly like that, in IEEE
  doubles). No `x` column is stored.
- **explicit**: `x` is stored as a `Float64` column. Duplicate `x` values and
  gaps are allowed.

`y` is stored in its source type: `i16`, `i32`, `f32` or `f64`. Readers return
`y` as doubles, which represent all four exactly.

A **level** partitions the series into buckets and stores, for each bucket, the
four values a line chart needs to draw that bucket as one pixel column: the
first and last point and the minimum and maximum `y` (the M4 reduction).

- uniform: a level has a bucket size `S` in samples. Bucket `k` holds samples
  `[k*S, min((k+1)*S, n))`. Every bucket is non-empty; there are
  `ceil(n / S)` of them.
- explicit: a level has a bucket width `D` in `x` units and the file has one
  `origin`. A point belongs to bucket `k = floor((x - origin) / D)`, computed in
  IEEE doubles in exactly that order. Only non-empty buckets are stored,
  ascending.

## 2. Bytes

All integers and floats are little-endian. Every section starts at a multiple
of 8 bytes; gaps are zero-filled.

| Offset | Size | Content                                                |
| ------ | ---- | ------------------------------------------------------ |
| 0      | 8    | magic `89 56 5A 43 0D 0A 1A 0A` (`\x89VZC\r\n\x1a\n`)  |
| 8      | 4    | format version, `u32`, value `1`                       |
| 12     | 4    | header length `H` in bytes, `u32`                      |
| 16     | `H`  | header: UTF-8 JSON, no byte-order mark                 |
| …      |      | level sections, **coarsest first**                     |
| …      |      | explicit mode only: directory sections, coarsest first |
| …      |      | explicit mode only: raw `x` (`n` × `f64`)              |
| …      |      | raw `y` (`n` × `dtype`)                                |

Coarse levels sit next to the header so that one request for the first 64 KiB
of the file usually returns the header and enough levels to draw the whole
series.

### 2.1 Header

```json
{
  "format": "vzc",
  "version": 1,
  "mode": "uniform",
  "count": 1000000000,
  "x": { "start": 0, "step": 0.01 },
  "y": { "dtype": "i32", "min": -5231, "max": 6120, "offset": 1234567, "byteLength": 4000000000 },
  "recordBytes": 16,
  "levels": [
    { "bucket": 536870912, "records": 2, "offset": 4096, "byteLength": 32 },
    { "bucket": 64, "records": 15625000, "offset": 99992, "byteLength": 250000000 }
  ],
  "meta": { "name": "…", "yUnit": "counts", "xUnit": "s", "source": "…", "license": "…" }
}
```

- `count`, offsets and lengths are integers below 2^53.
- `levels` is ordered by strictly decreasing `bucket`.
- `y.min` / `y.max` are the global extremes, so a reader can set a y-scale
  before fetching anything else.
- `meta` is free-form and optional. Readers ignore unknown keys everywhere.
- explicit mode replaces `x` with
  `{ "dtype": "f64", "min": x_0, "max": x_{n-1}, "offset": …, "byteLength": 8n }`,
  adds a top-level `"origin"` (a double), makes each level's `bucket` a double
  (`D`), and gives each level
  `"dir": { "offset": …, "byteLength": …, "stride": 512 }`.

So that two conforming writers produce identical bytes, the header is written
exactly as ECMAScript's `JSON.stringify` writes it:

- Keys in the order shown, with no insignificant whitespace. In explicit mode
  `origin` follows `x`, the `x` object is `dtype, min, max, offset, byteLength`,
  and each level is `bucket, records, offset, byteLength, dir` with `dir` as
  `offset, byteLength, stride`.
- `meta` is omitted when the caller gives none. Its values are strings and its
  keys are written in the order given. Keys and values are well-formed Unicode
  (no unpaired surrogates). A key that is a canonical array index
  (`"0"`, `"12"`) is rejected, because a JavaScript object cannot keep its
  place.
- Numbers in `Number.prototype.toString` form: the shortest digit string that
  round-trips; among those the one closest to the exact value, and on an exact
  tie the one whose last digit is even. Plain decimals from `1e-6` up to but
  excluding `1e21`, otherwise `d.ddde+x` / `d.ddde-x`; integral values without
  a fraction; `-0` as `0`.
- Strings escaped as `JSON.stringify` escapes them.
- `y.min` / `y.max` of an `f32` column are the stored values widened to
  doubles. With `count` 0 they, and `x.min`, `x.max` and `origin`, are `0`.

Sections are packed: the first starts at the next multiple of 8 after the
header, each following one at the next multiple of 8 after the previous one
ends, and nothing follows raw `y`. A zero-length section still gets the offset
it would have had. Because the offsets appear in the header, its length `H` is
the least fixed point: lay the file out with `H = 0`, serialise, and repeat with
the new length until it stops changing. The offsets in the example above are
illustrative.

### 2.2 Level records

uniform, `recordBytes = 4 * sizeof(dtype)`:

| Field   | Type  | Meaning                          |
| ------- | ----- | -------------------------------- |
| `first` | dtype | `y` of the bucket's first sample |
| `last`  | dtype | `y` of the bucket's last sample  |
| `min`   | dtype | smallest `y` in the bucket       |
| `max`   | dtype | largest `y` in the bucket        |

Record `k` is at `level.offset + k * recordBytes`: no directory is needed.

Among equal values the earliest wins: scan in order and replace the running
minimum only on a strict `<` and the maximum only on a strict `>`. This decides
the bytes when a float column holds both `-0` and `+0`, and the same rule
applies wherever records are combined.

explicit, `recordBytes = 24 + 4 * sizeof(dtype)` rounded up to a multiple of 8:

| Field    | Type  | Meaning                                              |
| -------- | ----- | ---------------------------------------------------- |
| `xFirst` | f64   | `x` of the bucket's first point                      |
| `xLast`  | f64   | `x` of the bucket's last point                       |
| `start`  | f64   | index of the bucket's first point in the raw columns |
| `first`  | dtype | as above                                             |
| `last`   | dtype |                                                      |
| `min`    | dtype |                                                      |
| `max`    | dtype |                                                      |
| padding  |       | zero bytes up to `recordBytes`                       |

A bucket's index is recomputed from `xFirst` with the bucket formula. Its point
count is the next record's `start` minus its own (`count` for the last record).

The directory of an explicit level is a `Float64` array holding `xFirst` of
records `0, stride, 2*stride, …`. A reader binary-searches it, then fetches one
contiguous run of records.

### 2.3 Level ladder

A writer may store any set of levels. The default ladder, with base `B = 64`
(`B` is an even integer from 2 to 2^20, in both modes):

- uniform: bucket sizes `B * 2^j` and `(3B/2) * 2^j` for `j = 0, 1, …`, keeping
  every size with at least two buckets (`ceil(n / S) >= 2`).
- explicit: widths `D0 * 2^j` and `1.5 * D0 * 2^j`, keeping every width with at
  least two non-empty buckets. `origin` is `x_0`. With
  `span = x_{n-1} - x_0`, let `c_p` be the number of non-empty buckets of width
  `span / 2^p`, and let `P` be the largest `p` in `1 … 52` such that
  `c_q <= ceil(n / B)` for every `q` from 1 to `p`: the search stops at the
  first `p` that fails, and a `p` whose width rounds to zero fails. `D0 = span / 2^p` for the smallest `p` with
  `c_p = c_P`: halving the width further would not separate any more points,
  which matters when many points share an `x`. `span / 2^p` is one division by
  an exact power of two; `1.5 * D0` is rounded once and then scaled by exact
  powers of two. Two widths that round to the same double are one level. If `span` is zero or no such `p` exists, the file has
  no levels and every viewport is answered from the raw columns.

A writer rejects non-finite values, decreasing `x`, a uniform `step` that is
not a positive finite number, and a series whose last `x` or whose `span`
overflows. The header is at most 64 MiB; a writer refuses metadata that would
make it larger, and a reader refuses a longer one. A reader rejects a stored
value that is not finite, in a record or in the raw columns.

Consecutive sizes differ by 1.33× or 1.5×, so there is an exact level for every
zoom step of that size, and the levels together cost about 21% of a raw column
of the same type in uniform mode (`4/64 * (2 + 4/3)`).

## 3. Viewports

A viewport is `width` pixel columns over an `x` interval. A reader answers it in
one of three ways and says which.

### 3.1 Aligned (exact)

An aligned viewport names a level and whole buckets:
`{ level, firstBucket: k0, bucketsPerColumn: m }` with integer `k0` (may be
negative) and integer `m >= 1`. Column `j` is buckets
`[k0 + j*m, k0 + (j+1)*m)`:

- uniform: samples `[(k0 + j*m) * S, (k0 + (j+1)*m) * S)`, clipped to `[0, n)`.
- explicit: points whose bucket index lies in that range.

Its `x` interval is `xMin = start + (k0*S)*step`,
`xMax = start + ((k0 + width*m)*S)*step` (uniform: the integer sample index
first, then `* step`, then `+ start`, as for `x_i`) or `xMin = origin + k0*D`,
`xMax = origin + (k0 + width*m)*D` (explicit). The reader combines `m` stored records per column, so the answer is
the exact M4 reduction of the raw points and costs `width * m` records.

`snap(viewport)` returns the aligned viewport closest to an arbitrary one, with
`m = 1`:

- the requested column width is `c = ((xMax - xMin) / step) / width` samples
  (uniform) or `c = (xMax - xMin) / width` (explicit);
- the level is the one nearest `c` in log scale, decided without logarithms:
  the distance of a level is `bucket / c` when `bucket >= c`, else
  `c / bucket`; the smallest distance wins and an exact tie goes to the
  coarser level;
- `k0 = round(v)` with `v = ((xMin - start) / step) / S` (uniform) or
  `v = (xMin - origin) / D` (explicit), where `round` is `floor(v)` plus one
  when `v - floor(v) >= 0.5` (halves go up, also for negatives).

A file with no levels has no aligned viewport and `snap` is an error, as is any
viewport with `xMax <= xMin`, a non-finite edge or a `width` below 1. A request
is answered as aligned only when it names `{ level, firstBucket,
bucketsPerColumn }`; an `x` interval that happens to coincide with one is not.

### 3.2 Raw (exact)

When the viewport holds at most `rawLimit` points (default `64 * width`), or
the file has no levels, or its buckets are too wide for the columns (3.3), the reader fetches the raw points and reduces them
itself, for any column boundaries:

- uniform: `s = (xMin - start) / step`, `spc = ((xMax - xMin) / step) / width`,
  `b_j = ceil(s + j * spc)` for `j = 0 … width`. Column `j` is samples
  `[b_j, b_{j+1})` clipped to `[0, n)`.
- explicit: `e_j = xMin + j * ((xMax - xMin) / width)`. Column `j` is the points
  with `e_j <= x < e_{j+1}`.

Columns are half-open, so adjacent viewports never share a point; to include
the last point of a series ask for an `xMax` beyond it. The points a viewport
holds are the ones those columns cover: samples
`[b_0, b_width)` clipped to `[0, n)`, or points with `e_0 <= x < e_width`
(`e_width` can differ from `xMax` in the last bit; `e_width` is the one used).

### 3.3 Approximate (bounded)

Any other viewport uses whole buckets from one level and the column boundaries
of 3.2. With `c` the column width (`spc` samples, or `(xMax - xMin) / width`):

- level: the coarsest level with `bucket <= c / 4`, else the finest level.
- the buckets drawn are those that overlap the viewport: uniform, buckets with
  `(k+1)*S > b_0` and `k*S < b_width`; explicit, records with `xLast >= e_0`
  and `xFirst < e_width`.
- a bucket goes to the column where it starts, and a bucket that starts before
  the viewport goes to column 0. Uniform: column 0 holds buckets
  `[floor(b_0 / S), ceil(b_1 / S))` and column `j >= 1` holds
  `[ceil(b_j / S), ceil(b_{j+1} / S))`, clipped to the level. Explicit: a record
  goes to the column `j` with `e_j <= xFirst < e_{j+1}`, or to column 0 when
  `xFirst < e_0`.

A drawn bucket must not reach past the column after the one it starts in.
Take the column of its first point and of its last point (uniform: samples
`k*S` and `min((k+1)*S, n) - 1`; explicit: `xFirst` and `xLast`), by the edges
of 3.2, clamping a point outside the viewport to the first or last column. If
the two differ by more than one for any drawn bucket, the viewport is answered
raw (3.2) instead, whatever `rawLimit` is. A bucket no wider than a column
always passes; so does a bucket whose points share one `x`.

A column's `xFirst` comes from its first bucket and its `xLast` from its last
bucket (either can lie outside the column); its `count` is the sum of its
buckets' counts. Each column's values are the exact reduction of the buckets
assigned to it, so:

- no point inside the viewport is lost;
- a point is drawn in its own column or in the one to its left;
- the first and last columns can also show points from up to one bucket
  outside the viewport.

### 3.4 Output

For each non-empty column, in order, with `c` points in the column:

- `c == 1`: one point `(xFirst, first)`.
- `c >= 2`: four points `(xFirst, first)`, `(xMid, min)`, `(xMid, max)`,
  `(xLast, last)`, where `xMid = xFirst + (xLast - xFirst) / 2`.

In uniform mode `xFirst` and `xLast` are `start + i * step` for the column's
first and last sample index. The positions of the extremes inside a column are
not stored: under a one-pixel, non-anti-aliased line raster they do not change
which pixels are lit.

A reader also returns the per-column arrays (`first`, `last`, `min`, `max`,
`xFirst`, `xLast`, `count`), the mode used, whether the answer is exact, and the
requests and bytes it cost.

## 4. What "exact" means

Draw the raw points of the viewport as a one-pixel polyline with no
anti-aliasing, mapping each point to the pixel column it belongs to under 3.1 or
3.2. Draw the reader's output the same way. For aligned and raw answers the two
images are identical. Under anti-aliasing they differ by sub-pixel coverage,
as any M4 reduction does.

## 5. Not in version 1

Compression, more than one series per file, missing values, appending to a
file, and the positions of extremes inside a bucket. The header's `version`
gates all of them.
