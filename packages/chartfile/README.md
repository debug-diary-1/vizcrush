# @vizcrush/chartfile

> Reader and in-memory builder for `.vzc` chart files: a viewport costs screen pixels, not data points.

A `.vzc` file holds one time series and a ladder of pre-reduced M4 levels. The reader fetches only
the bytes behind the pixel columns on screen, with HTTP range requests against any static host, a
`File` picked by the user, or a file on disk. It has no dependencies and runs in browsers and Node.

The format is specified in [`docs/reference/chart-file-format.md`](../../docs/reference/chart-file-format.md);
the decision record is [ADR 0005](../../docs/adr/0005-chart-file-and-viewport-index.md). The Rust
crate `vizcrush-chartfile` implements the same format, and the two are tested against each other
byte for byte: `node packages/chartfile/scripts/conformance.mjs` runs every case and needs the CLI
(`cargo build --release -p vizcrush-chartfile`; `--allow-missing` skips instead of failing), and
`pnpm test` runs a subset whenever `target/release/vzc` exists.

This package is private: it is not published to npm until the maintainer decides its name.

## Example

```typescript
import { ChartFile, httpSource } from "@vizcrush/chartfile";

// One request: the first 64 KiB hold the header and the coarse levels.
const file = await ChartFile.open(httpSource("https://example.com/recording.vzc"));
console.log(file.count, file.xMin, file.xMax, file.yMin, file.yMax);

// Snap what the user asked for to whole buckets: the answer is then exact.
const viewport = file.snap({ xMin: file.xMin, xMax: file.xMax, width: canvas.width });
const view = await file.view(viewport);

// view.x / view.y is a polyline of at most four points per pixel column.
ctx.beginPath();
for (let i = 0; i < view.x.length; i++) ctx.lineTo(toPixelX(view.x[i]), toPixelY(view.y[i]));
ctx.stroke();
console.log(view.mode, view.exact, view.requests, view.bytesFetched);
```

## Sources

| Function                           | Reads from                                                                  |
| ---------------------------------- | --------------------------------------------------------------------------- |
| `httpSource(url, init?, options?)` | HTTP `Range` requests. A server that answers 200 is read once, from memory. |
| `blobSource(blob)`                 | A `File` or `Blob`, with `Blob.slice`.                                      |
| `bufferSource(bytes)`              | An `ArrayBuffer` or `Uint8Array`.                                           |
| `fileSource(path)`                 | A local file. Import it from `@vizcrush/chartfile/node`.                    |
| any `{ size(), read() }`           | Your own `ByteSource`.                                                      |

A cross-origin server must expose `Content-Range` (`Access-Control-Expose-Headers`); without it the
reader spends one extra `HEAD` request to learn the file size.

`file.stats` counts since `open`:

| Field             | Meaning                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------- |
| `requests`        | Reads the reader asked of the source (cache misses).                                        |
| `bytesFetched`    | Bytes those reads returned.                                                                 |
| `bytesDownloaded` | Bytes that really came over the network. Equal to `bytesFetched` unless the host sent more. |
| `wholeFile`       | `true` once a host has answered a range request with 200: the whole file is then in memory. |

A host that ignores `Range` still works, but costs one download of the whole file; `wholeFile` and
`bytesDownloaded` are how a page can tell. A `ByteSource` of your own may report the same through an
optional `transferred()` method.

`fileSource` holds no handle (there is nothing to close) and pins the file it first saw: device,
inode, size and modification time are compared on every read, on the handle the bytes came from. A
file replaced by another (an atomic rebuild), truncated, extended or written in place fails with
"changed while it was open"; open it again. It cannot see a rewrite in place that keeps the size and
leaves the modification time as it was.

### What `httpSource` checks

- **Memory.** A response is judged by its headers before any of its body is read, and the body is
  read as a stream that is cut off the moment it runs past what was due, so a host cannot make the
  reader hold more than it asked for. The whole-file fallback has a limit, `maxWholeFileBytes`
  (default 1 GiB, `Infinity` for none): `httpSource(url, undefined, { maxWholeFileBytes: 64 * 2 ** 20 })`.
  Above it the source fails with an error that says the host does not support range requests and
  how large the file is.
- **One revision.** The `ETag` of the first response read to its end (else its `Last-Modified`) is
  remembered; a probe that fails before that pins nothing, so `open` can simply be tried again. A
  later response that carries another one fails with "changed while it was open", and nothing of it
  is mixed with blocks already read; open the file again. Same-origin and outside browsers, later
  range requests also carry the validator in `If-Range` (a strong `ETag` or a date), so a host that
  honours it answers a replaced file with 200, which is refused the same way without being
  downloaded. Cross-origin, `If-Range` is not sent, because it would force a CORS preflight the host
  may not allow; hosts that ignore `If-Range` work as before. By the Fetch standard a browser
  treats a request that carries `If-Range` as `no-store`, so those range reads should always go to
  the network (not measured here); the block cache of the reader is what avoids repeats.
- **What it cannot check.** When no validator is readable (the host sends none, or a cross-origin
  host does not list `ETag` in `Access-Control-Expose-Headers`; `Last-Modified` is always readable),
  a file replaced by another of the same length cannot be told apart, and the cache may then hold
  blocks of both. A change of length is still caught. The format has no checksums.

## Viewports

`view(viewport, options?)` answers in one of three ways and says which in `mode`:

- `aligned`: the viewport names a level and whole buckets (what `snap` returns). Exact.
- `raw`: the viewport holds at most `rawLimit` points (default `64 * width`), which are fetched and
  reduced for any column boundaries. Exact.
- `approximate`: anything else. Whole buckets of one level: no point is lost, and each is drawn in
  its own pixel column or the one to its left. If a bucket would reach further than that, the answer
  is `raw` instead, whatever `rawLimit` is: `rawLimit` is the size up to which a viewport is read
  raw, not a cap on what a call may read. Such a viewport is fetched and reduced 65,536 points at a
  time, so memory stays bounded while the bytes fetched are whatever the points take.

"Exact" means identical pixels to drawing the raw points as a one-pixel line without anti-aliasing.
The result also carries the per-column `first`, `last`, `min`, `max`, `xFirst`, `xLast` and `count`,
and the `requests` and `bytesFetched` the call cost. Bytes are cached in 16 KiB blocks (64 MiB,
least recently used first out); `prefetch(viewport)` warms the cache for a neighbouring viewport, and
both calls take an `AbortSignal`.

A file that contradicts itself is refused, at `open` (a header over 64 MiB, sections that overlap,
start inside the header or run past the end of the file, extremes the wrong way round, a last `x`
that overflows) or by the `view` that meets the damage (level records or directory entries out of
order, a point index outside the series, a value that is not finite in a record or in the raw
columns, raw `x` that decreases). `httpSource` refuses a `206` whose `Content-Range` or body is not
the range it asked for.

## Building a file

```typescript
import { buildChartFile } from "@vizcrush/chartfile";

const uniform = buildChartFile({
  y: int16Samples,
  xStart: 0,
  xStep: 1 / 250,
  meta: { yUnit: "µV" },
});
const explicit = buildChartFile({ y: float64Values, x: timestamps });
```

The builder works in memory and keeps the type of `y` (`Int16Array`, `Int32Array`, `Float32Array` or
`Float64Array`). For series larger than memory use the `vzc` command-line tool of the Rust crate.
`meta` is free-form strings, but the header that holds it is at most 64 MiB: more is a `RangeError`.

## License

MIT
