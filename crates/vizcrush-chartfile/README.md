# vizcrush-chartfile

Reference builder and reader for the `.vzc` chart file format, and the `vzc`
command-line tool.

A `.vzc` file holds one time series plus a ladder of pre-reduced M4 levels, laid
out so a reader can fetch exactly the bytes behind the pixels on screen with
range requests. The format is specified in
[`docs/reference/chart-file-format.md`](../../docs/reference/chart-file-format.md)
(normative); the decision record is
[ADR 0005](../../docs/adr/0005-chart-file-and-viewport-index.md). The TypeScript
implementation in `packages/chartfile` follows the same specification, and the
two are compared byte for byte by `packages/chartfile/scripts/conformance.mjs`.

This crate has no dependencies, is not published (`publish = false`) and has no
`wasm-bindgen` surface. It is the workspace's first native binary; it still
compiles for `wasm32-unknown-unknown` because CI builds the whole workspace for
that target.

## Command line

```
cargo build --release -p vizcrush-chartfile      # -> target/release/vzc
```

Raw input files are headerless little-endian arrays. Diagnostics go to stderr,
results to stdout. Exit status: 0 success, 1 failure, 2 usage error.

```
# uniform x (x_i = start + i * step): one pass over y, then a straight copy
vzc build --y samples.i32 --dtype i32 --start 1672531200.008393 --step 0.01 \
          --meta name=PASC.HHZ --meta yUnit=counts -o seismic.vzc

# explicit x (a Float64 column; duplicates and gaps allowed)
vzc build --x ticks.x.f64 --y ticks.y.f64 --dtype f64 -o ticks.vzc

# CSV convenience: numeric, comma-separated, columns numbered from 0
vzc build --csv data.csv --x-col 0 --y-col 2 --has-header -o data.vzc           # explicit
vzc build --csv data.csv --y-col 2 --has-header --start 0 --step 0.5 -o data.vzc # uniform

vzc info seismic.vzc          # the header JSON, exactly as stored
vzc snap seismic.vzc --x-min A --x-max B --width W
vzc query seismic.vzc --x-min A --x-max B --width W [--raw-limit N]
vzc query seismic.vzc --level L --first-bucket K --buckets-per-column M --width W
vzc verify seismic.vzc [--viewports 100] [--seed 1] [--base 64 | --any-ladder]
vzc fixture --kind uniform-i32 --count 1000000 --seed 7 --out-prefix /tmp/fx
            # kinds: uniform-i32, uniform-f64, explicit-f64, explicit-dup-f64
```

- `build` options: `--dtype i16|i32|f32|f64` (CSV default `f64`), `--base 64`
  (ladder base: an even integer from 2 to 2^20, in both modes),
  `--meta key=value` (repeatable, written in the order given; duplicate keys
  and array-index keys such as `"0"` are refused, and so is metadata that
  would make the header longer than 64 MiB), `--temp-dir` (where large levels
  spill; defaults to the output's directory). It prints rows per second and
  the sizes to stderr. `y` must be finite; `x` must be finite and must not
  decrease.
- `build` writes the chart to a new file next to the output and renames it
  into place when it is complete: a build that fails leaves an existing
  output as it was, and a reader never sees half a chart. The new file has
  the permissions of the one it replaces from the moment it is created.
  - If that new file cannot be created (the directory does not allow it),
    the build stops with an error. It never falls back to writing over the
    old chart.
  - An output that is a symbolic link keeps the link: the chart is staged
    beside the file the link names and renamed onto it. That file must
    exist.
  - An output that is a device, a pipe or another special file (`/dev/null`,
    `/dev/stdout`) is written in place. That is deliberate: there is nothing
    to rename onto and no old chart to protect.
  - An output that is one of the inputs, by any name or link, is refused.
- `build --verify` runs `vzc verify` (for the `--base` in use) on the new file
  before the rename, and keeps the old output if it does not pass. Use it
  when replacing a file that is being served. It is off by default because
  it reads the whole file again; it needs an output that can be read back,
  so not a device or a pipe.
- Temporary files (spilled levels, the columns of a CSV) go in a directory
  made for the build under `--temp-dir`, private to the user (mode 0700,
  files 0600, created exclusively) and removed when the build ends, whether
  it succeeded or not.
- `snap` prints
  `{"xMin":…,"xMax":…,"width":…,"aligned":{"level":i,"firstBucket":k0,"bucketsPerColumn":1}}`
  where `level` indexes the header's `levels` (0 is the coarsest).
- `query` prints `{"mode":"aligned|raw|approximate","exact":bool,"x":[…],"y":[…]}`,
  the canonical polyline of §3.4, with numbers written as `JSON.stringify`
  writes them. An `x` interval is answered raw when it holds at most
  `--raw-limit` points (default `64 * width`), when the file has no levels, or
  when a bucket of the chosen level would span more than two columns;
  otherwise approximate.
- `verify` re-derives every level record and directory entry from the raw
  columns by definition, checks the header extremes and (unless
  `--any-ladder`) that the ladder is the default one for `--base`, then
  compares random aligned, raw and approximate viewports with a brute-force
  reduction of the raw points. It prints `ok` or the mismatches and exits
  non-zero on any.

## Library

```rust
use std::fs::File;
use vizcrush_chartfile::{build_uniform, BuildOptions, Dtype, Reader, SeekSource};

let mut y = File::open("samples.i32")?;
let mut out = File::create("seismic.vzc")?;
build_uniform(&mut y, Dtype::I32, 0.0, 0.01, &BuildOptions::default(), &mut out)?;

let mut reader = Reader::open(SeekSource(File::open("seismic.vzc")?))?;
let snap = reader.snap(120.0, 480.0, 1000)?;
let exact = reader.view_aligned(&snap.aligned, snap.width)?;   // §3.1
let view = reader.view(120.0, 480.0, 1000, None)?;             // §3.2 or §3.3
println!("{} points, mode {}, exact {}", view.x.len(), view.mode.name(), view.exact);
```

- `build_uniform` / `build_explicit` read `Read + Seek` columns and write the
  file strictly front to back. Memory is bounded: finished records go to a
  per-level buffer that spills to a temporary file once it holds 256 KiB, so a
  billion-sample build stays in tens of megabytes.
- `Reader` works over the `Source` trait (`SeekSource` for anything
  `Read + Seek`; `&[u8]` and `Vec<u8>` for in-memory bytes). It validates the
  header against the file length and returns errors, never panics, on bad
  input. Each `View` carries the polyline, the per-column arrays, the mode, the
  exact flag and the reads and bytes it cost.
- `reference` holds the brute-force reductions (`reference_m4`,
  `reference_level_uniform`, `reference_level_explicit`, `RefScan`, …) and
  `verify` the whole-file check; neither shares code with the builder or the
  reader's viewport paths.
- `json` is the canonical writer (`Number.prototype.toString` digits, including
  ties to the even digit, and `JSON.stringify` string escapes) and a strict
  parser that keeps key order.

## How the builder works

Uniform mode reduces the stream to units of `base / 2` samples. Sizes
`base * 2^j` are pairs of units merged upwards, sizes `(3 * base / 2) * 2^j`
triples of units merged upwards, so every level is updated in one pass. The
header is laid out last (its length depends on the digits of `y.min`, `y.max`
and of the offsets), then the levels are written coarsest first and raw `y` is
copied.

Explicit mode reads `x` once to validate it and to apply the `D0` rule: with
`k = floor((x - x_0) / (span / 2^52))`, the bucket index at `span / 2^p` is
`k >> (52 - p)`, because dividing by a power-of-two multiple scales the IEEE
quotient exactly, so one division per point counts the buckets of all 52
candidate widths. `D0` is then the widest of those widths that has as many
buckets as the finest one that fits in `ceil(n / base)`. The second pass drives the two chains `D0 * 2^j` and
`1.5 * D0 * 2^j` from two divisions per point in the same way. (When
`span / 2^52` is subnormal the counts are taken width by width instead.)

## Fixtures

`vzc fixture` writes deterministic raw columns (`P.y`, and `P.x` for the
explicit kinds) that another implementation can reproduce. The generator is
mulberry32 with the 32-bit `--seed` as its state:

```rust
fn next(s: &mut u32) -> u32 {
    *s = s.wrapping_add(0x6D2B79F5);
    let mut t = *s;
    t = (t ^ (t >> 15)).wrapping_mul(t | 1);
    t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
    t ^ (t >> 14)
}
```

`u()` below is `next() / 2^32` as a double; `round` is `Math.round` (halves
towards +∞). Draws happen in exactly the order written, once per point, for
`i = 0 … count-1`.

| Kind               | Columns              | Recipe per point                                                                                                                                                                                                                                                     |
| ------------------ | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `uniform-i32`      | `P.y` (`i32`)        | `a = u()`; `v = round(1000 * sin(i / 50) + 400 * (a - 0.5))`; `spike = next() % 5000 == 0`; `y_i = spike ? 30000 : v`                                                                                                                                                |
| `uniform-f64`      | `P.y` (`f64`)        | `w += u() - 0.5` starting from `w = 0`; `y_i = w` (the value after the step)                                                                                                                                                                                         |
| `explicit-f64`     | `P.x`, `P.y` (`f64`) | `a = u()`; `b = u()`; `x += a < 0.02 ? 1000 * b : b` starting from `x = 1.7e12`; `c = u()`; `w += c - 0.5` starting from `w = 0`; the point is `(x, w)` (both after their steps)                                                                                     |
| `explicit-dup-f64` | `P.x`, `P.y` (`f64`) | `a = u()`; `b = u()`; `if (a >= 0.99) x += 1 + floor(20 * b)` starting from `x = 1.7e12`; `c = u()`; `w += c - 0.5` starting from `w = 0`; the point is `(x, w)`. About 99% of the points repeat the previous `x`, so there are far fewer distinct `x` than `n / 64` |

`sin` is the platform's: two math libraries can differ in the last bit, which
can flip a rounded `uniform-i32` sample. For byte-for-byte comparisons between
implementations, generate the raw files once and feed the same files to both.

## Tests

```
cargo test -p vizcrush-chartfile
```

Golden header strings (cross-checked with `JSON.stringify` in Node), every
ladder edge and dtype against the reference, aligned / raw / approximate views
against brute force with viewports hanging off both ends, explicit mode with
duplicate `x`, gaps, bursts and the `D0` rule, `snap` round trips, truncated and
mutated files, and the binary end to end. `json::tests::number_dump` (ignored
by default) writes 600,000 formatted doubles for a differential check against a
JavaScript engine.
