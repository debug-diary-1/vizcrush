# Benchmark recordings

Real recordings for building and benchmarking chart files (`.vzc`, see
[the format reference](../../../docs/reference/chart-file-format.md)). The
scripts here fetch them from public buckets and write plain little-endian arrays
that the builder reads directly.

**The data files are never committed.** Both scripts require `--out` and you
should point it outside the repository: the repository is public, the files are
large (5 GB together), and the tick data is licensed for non-commercial use
only and may not be hosted for others. Only the scripts, this page and `manifest.json` live here.

| Dataset | Mode     | Files                                                   | Points        | Size                  |
| ------- | -------- | ------------------------------------------------------- | ------------- | --------------------- |
| seismic | uniform  | `seismic-10m.i32`, `seismic-100m.i32`, `seismic-1b.i32` | 1,000,000,000 | 40 MB + 400 MB + 4 GB |
| ticks   | explicit | `ticks-btcusdt.x.f64`, `ticks-btcusdt.y.f64`            | 60,645,163    | 485 MB + 485 MB       |

`manifest.json` holds the same facts in machine-readable form, with the SHA-256
of every file as produced on 2026-12-26. Each script also writes a JSON file
next to the data (`seismic.json`, `ticks.json`) describing what that run
produced.

## Fetching

```sh
pip install obspy numpy
python3 -I benchmarks/pyramid/datasets/fetch-seismic.py --out /path/outside/the/repo
python3 -I benchmarks/pyramid/datasets/fetch-ticks.py   --out /path/outside/the/repo
```

Both stream one day at a time (peak memory measured at about 180 MB) and can be
interrupted and run again: progress is kept in a `*.state.json` file, output is
written as `*.partial`, and a file gets its final name only when it is
complete. On a cloud machine each run took about four minutes (the seismic one
downloads 1.36 GB).

| Option                          | Default              | Meaning                                                |
| ------------------------------- | -------------------- | ------------------------------------------------------ |
| `fetch-seismic.py --samples N`  | `1000000000`         | length of the longest file                             |
| `fetch-seismic.py --also N ...` | `10000000 100000000` | shorter prefixes to write as their own files           |
| `fetch-seismic.py --start DAY`  | `2023-01-01`         | first UTC day                                          |
| `fetch-ticks.py --trades N`     | `60000000`           | stop after the first whole day that reaches this count |
| `fetch-ticks.py --days N`       | `366`                | stop after this many days at the latest                |
| `fetch-ticks.py --start DAY`    | `2024-01-01`         | first UTC day                                          |

For a quick try: `fetch-seismic.py --out DIR --samples 10000000 --also` fetches
two days.

## seismic: one billion evenly spaced samples

Southern California Seismic Network station CI.PASC (Pasadena), location code
10, channel HHZ: the vertical component of a broadband seismometer at 100
samples per second, as raw digitiser counts (`int32`). The instrument response
is not removed.

- Sample `i` is at `start + i * 0.01` seconds, with
  `start = 1672531200.008393` (2023-01-01T00:00:00.008393Z).
- `seismic-1b.i32` covers 10,000,000 seconds, ending on 2023-04-26. The three
  files are strict prefixes of one another.
- Source: `s3://scedc-pds`, 116 miniSEED objects named
  `continuous_waveforms/2023/2023_DDD/CIPASC_HHZ10_2023DDD.ms`, decoded with
  ObsPy.
- Location 10 rather than 00, because location 00 has no objects for days 55 to
  88 of 2023.

**Gap policy.** Every miniSEED trace is placed on one global sample grid
(`index = round((trace start - start) / 0.01 s)`). Where a trace starts after
the write position, the gap is filled by repeating the last written value;
where it starts before, its overlapping head is dropped. Nothing else is
altered. The script stops rather than fill a gap longer than
`--max-gap-seconds` (one hour by default).

| File               | Gaps | Samples filled by hold | Overlaps |
| ------------------ | ---- | ---------------------- | -------- |
| `seismic-10m.i32`  | 0    | 0                      | 0        |
| `seismic-100m.i32` | 4    | 2,585                  | 0        |
| `seismic-1b.i32`   | 106  | 102,885 (0.0103 %)     | 0        |

The longest gap is 42,396 samples (about seven minutes) at index 213,504,895.
`seismic.json` lists every gap. Trace start times never differ from the grid by
more than 2 microseconds.

The values range from -24,629,897 to 25,412,763 counts. Both extremes sit in a
one-minute transient on 2023-01-06 at 14:52 UTC that is in the source as
recorded; its cause was not investigated. The usual signal is a few thousand
counts.

**Licence.** As stated in the dataset's entry in the
[Registry of Open Data on AWS](https://registry.opendata.aws/southern-california-earthquakes/):

> SCEDC herby grants the non-exclusive, royalty free, non-transferable,
> worldwide right and license to use, reproduce and publicly display in all
> media public data from the Southern California Seismic Network. Please cite
> the SCEDC (doi:10.7909/C3WD3xH1) and SCSN (doi:10.7914/SN/CI) for any research
> publications using this data.

**Citation.** The two DOIs are the ones the licence names. The full reference
wording below is as recalled from the SCEDC citation page, which could not be
reached when this was written; check it against
<https://scedc.caltech.edu/about/citation.html> before publishing.

> California Institute of Technology and United States Geological Survey
> Pasadena (1926): Southern California Seismic Network. International
> Federation of Digital Seismograph Networks. Dataset/Seismic Network.
> doi:10.7914/SN/CI
>
> SCEDC (2013): Southern California Earthquake Data Center. Caltech. Dataset.
> doi:10.7909/C3WD3xH1

## ticks: sixty million irregular trades

Binance spot BTCUSDT aggregated trades from 2024-01-01 to 2024-02-16 (47 whole
days). `x` is the trade time in milliseconds since the Unix epoch and `y` the
price in USDT, both `float64`, in the exchange's own order.

- 60,645,163 trades; `x` is nondecreasing (checked: no row is earlier than the
  one before it).
- 28,312,564 rows (46.7 %) have the same timestamp as the previous row. They
  are kept, so there are 32,332,599 distinct timestamps.
- Aggregate trade ids run from 2807759891 to 2868405053 with no gap; no day is
  missing; every zip matched its published SHA-256.
- Timestamps were milliseconds in every file fetched. Binance spot files switch
  to microseconds from 2025-01-01; the script detects that and divides by 1000.
- Source: <https://data.binance.vision>, objects named
  `data/spot/daily/aggTrades/BTCUSDT/BTCUSDT-aggTrades-YYYY-MM-DD.zip`.

**Licence: non-commercial, share-alike, no hosting.** The
[Binance Vision Dataset Terms](https://github.com/binance/binance-public-data/blob/master/TERMS_AND_CONDITIONS.md)
(version 1.1, last updated 2026-12-21) provide the data under CC BY-NC-SA 4.0.
They allow "non-commercial open-source data science evaluations", require
attribution to Binance Vision, require a redistributed derivative to stay
CC BY-NC-SA 4.0, and forbid hosting the datasets or derivative data feeds for
others. In practice: use these files for local benchmarks, publish the
measurements, and do not publish the files or a chart file built from them
(for example as a hosted demo) without reading the terms first. Whether a given
use counts as non-commercial is for the person using the data to decide. For a
public demo, use the seismic dataset, whose licence covers public display. This
paragraph is a summary, not legal advice.

Attribution: market data from Binance Vision (<https://data.binance.vision>).
