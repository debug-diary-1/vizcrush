# @vizcrush/chartfile

> Reader and in-memory builder for `.vzc` chart files: a viewport costs screen pixels, not data points.

A `.vzc` file holds one time series and a ladder of pre-reduced M4 levels. The reader fetches only
the bytes behind the pixel columns on screen, with HTTP range requests against any static host, a
`File` picked by the user, or a file on disk. It has no dependencies and runs in browsers and Node.

The format is specified in [`docs/reference/chart-file-format.md`](../../docs/reference/chart-file-format.md);
the decision record is [ADR 0005](../../docs/adr/0005-chart-file-and-viewport-index.md). The Rust
crate `vizcrush-chartfile` implements the same format, and the two are tested against each other
byte for byte (`node packages/chartfile/scripts/conformance.mjs`).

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

| Function                 | Reads from                                                                  |
| ------------------------ | --------------------------------------------------------------------------- |
| `httpSource(url, init?)` | HTTP `Range` requests. A server that answers 200 is read once, from memory. |
| `blobSource(blob)`       | A `File` or `Blob`, with `Blob.slice`.                                      |
| `bufferSource(bytes)`    | An `ArrayBuffer` or `Uint8Array`.                                           |
| `fileSource(path)`       | A local file. Import it from `@vizcrush/chartfile/node`.                    |
| any `{ size(), read() }` | Your own `ByteSource`.                                                      |

A cross-origin server must expose `Content-Range` (`Access-Control-Expose-Headers`); without it the
reader spends one extra `HEAD` request to learn the file size.

## Viewports

`view(viewport, options?)` answers in one of three ways and says which in `mode`:

- `aligned`: the viewport names a level and whole buckets (what `snap` returns). Exact.
- `raw`: the viewport holds at most `rawLimit` points (default `64 * width`), which are fetched and
  reduced for any column boundaries. Exact.
- `approximate`: anything else, when a level has buckets no wider than a column. Whole buckets of one
  level: no point is lost, and each is drawn in its own pixel column or the one to its left. When no
  level is that fine the answer is `raw`, whatever `rawLimit` is.

"Exact" means identical pixels to drawing the raw points as a one-pixel line without anti-aliasing.
The result also carries the per-column `first`, `last`, `min`, `max`, `xFirst`, `xLast` and `count`,
and the `requests` and `bytesFetched` the call cost. Bytes are cached in 16 KiB blocks (64 MiB,
least recently used first out); `prefetch(viewport)` warms the cache for a neighbouring viewport, and
both calls take an `AbortSignal`.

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

## License

MIT
