#!/usr/bin/env python3
"""Fetch Binance spot aggregated trades and write them as two raw little-endian
float64 columns: time (epoch milliseconds, nondecreasing) and price.

    python3 -I fetch-ticks.py --out /some/dir/outside/the/repo

writes, by default (BTCUSDT from 2024-01-01, whole days until 60 million trades),

    ticks-btcusdt.x.f64   trade time, epoch milliseconds
    ticks-btcusdt.y.f64   trade price, USDT
    ticks.json            what the files are, where they came from, the checks

Trades are irregular in time and many share a millisecond, so this is the
"explicit x, duplicates allowed" case. The run streams one day at a time and
can be interrupted and restarted (`ticks.state.json`, `.partial` files).

Needs `pip install numpy`. Source: https://data.binance.vision (public, no
account). Read the Binance Vision Dataset Terms before using the data for
anything but a local benchmark: CC BY-NC-SA 4.0, non-commercial.
"""

import argparse
import datetime as dt
import hashlib
import io
import json
import os
import sys
import time
import urllib.error
import urllib.request
import zipfile

import numpy as np

BASE = "https://s3-ap-northeast-1.amazonaws.com/data.binance.vision"

LICENCE = {
    "name": "CC BY-NC-SA 4.0, under the Binance Vision Dataset Terms (version 1.1, last updated 2026-12-21)",
    "url": "https://github.com/binance/binance-public-data/blob/master/TERMS_AND_CONDITIONS.md",
    "summary": (
        "Non-commercial use only (the terms list academic research, non-monetised educational projects, "
        "personal backtesting and non-commercial open-source data science evaluations). Attribute "
        "Binance Vision. A redistributed derivative must stay CC BY-NC-SA 4.0. The terms forbid "
        "hosting the datasets or derivative data feeds for others; commercial use needs a separate "
        "licence from Binance. Read from the terms document on the date this file was written; "
        "this summary is not legal advice."
    ),
    "attribution": "Market data from Binance Vision (https://data.binance.vision).",
}


def download(path, tries=6):
    """Return the object's bytes, or None if it does not exist."""
    for attempt in range(tries):
        try:
            with urllib.request.urlopen(f"{BASE}/{path}", timeout=300) as r:
                body = r.read()
                want = r.headers.get("Content-Length")
                if want is not None and int(want) != len(body):
                    raise IOError(f"short read: {len(body)} of {want} bytes")
                return body
        except urllib.error.HTTPError as e:
            if e.code in (403, 404):
                return None
            err = e
        except Exception as e:  # network trouble: retry
            err = e
        time.sleep(2**attempt)
    raise SystemExit(f"giving up on {path}: {err}")


def read_day(zipped):
    """Parse one daily zip into (aggTradeId, price, timestamp) float64 columns."""
    with zipfile.ZipFile(io.BytesIO(zipped)) as z:
        (member,) = z.namelist()
        with z.open(member) as raw:
            header = not raw.read(1).isdigit()  # spot files have no header row; tolerate one
        with z.open(member) as raw:
            text = io.TextIOWrapper(raw, "ascii")
            rows = np.loadtxt(
                text, delimiter=",", usecols=(0, 1, 5), dtype=np.float64, skiprows=1 if header else 0, ndmin=2
            )
    return rows[:, 0], rows[:, 1], rows[:, 2]


def today():
    return dt.datetime.now(dt.timezone.utc).date()


def write_json(path, value):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(value, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(1 << 24):
            h.update(chunk)
    return h.hexdigest()


def recorded(json_path, paths):
    """True if the metadata file lists both columns with their hashes."""
    try:
        with open(json_path) as f:
            meta = json.load(f)
        return all(
            meta[axis]["file"] == os.path.basename(path) and meta[axis]["sha256"] for axis, path in zip("xy", paths)
        )
    except (OSError, ValueError, KeyError, TypeError):
        return False


def iso(ms):
    whole = dt.datetime.fromtimestamp(int(ms) // 1000, dt.timezone.utc)
    return f"{whole:%Y-%m-%dT%H:%M:%S}.{int(ms) % 1000:03d}Z"


def main():
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--out", required=True, help="output directory (keep it outside the repository)")
    p.add_argument("--symbol", default="BTCUSDT")
    p.add_argument("--start", default="2024-01-01", help="first UTC day, YYYY-MM-DD")
    p.add_argument("--days", type=int, default=366, help="stop after this many days at the latest")
    p.add_argument(
        "--trades",
        type=int,
        default=60_000_000,
        help="stop after the first whole day that brings the count to at least this (0: no limit)",
    )
    args = p.parse_args()

    os.makedirs(args.out, exist_ok=True)
    stem = os.path.join(args.out, f"ticks-{args.symbol.lower()}")
    x_path, y_path = stem + ".x.f64", stem + ".y.f64"
    state_path = os.path.join(args.out, "ticks.state.json")
    json_path = os.path.join(args.out, "ticks.json")
    columns = (x_path, y_path)
    # Final names without a .partial mean the trades are all there. The run is only over once
    # ticks.json records the files, though: a run stopped in between is finished below.
    renamed = [os.path.exists(path) and not os.path.exists(path + ".partial") for path in columns]
    if all(renamed) and not os.path.exists(state_path):
        if recorded(json_path, columns):
            print(f"{x_path} already exists; nothing to do")
            return
        raise SystemExit(
            f"{x_path} and {y_path} exist, but {json_path} does not record them and there is no "
            f"{state_path} to finish them from; remove the files to fetch them again"
        )

    request = {"symbol": args.symbol, "start": args.start, "days": args.days, "trades": args.trades}
    state = {
        "request": request,
        "count": 0,
        "daysDone": 0,
        "lastX": None,  # last timestamp written, ms
        "lastId": None,  # last aggTradeId written
        "firstX": None,
        "firstId": None,
        "duplicates": 0,  # rows whose timestamp equals the previous row's
        "resorted": 0,  # rows that arrived earlier than their predecessor (fixed by a stable sort)
        "idGaps": 0,  # places where aggTradeId does not increase by exactly 1
        "microsecondDays": 0,
        "yMin": None,
        "yMax": None,
        "missingDays": [],
        "sources": [],
    }

    def fetched():
        if state.get("stoppedBefore"):  # the next day had not happened yet
            return True
        return state["daysDone"] >= args.days or bool(args.trades and state["count"] >= args.trades)

    present = [done or os.path.exists(path + ".partial") for done, path in zip(renamed, columns)]
    resume = os.path.exists(state_path) and all(present)
    if resume:
        with open(state_path) as f:
            saved = json.load(f)
        if saved["request"] != request:
            raise SystemExit(f"{state_path} belongs to a different request; remove it and the .partial files")
        state = saved
        print(f"resuming at trade {state['count']:,}, day {state['daysDone']}")
    if resume and any(renamed) and not fetched():  # a column is only renamed once the fetch is over
        raise SystemExit(f"{state_path} does not match the files in {args.out}; remove them to start over")
    outs = []
    if not (resume and fetched()):  # otherwise it stopped after the last day: nothing left to fetch
        for path in columns:
            f = open(path + ".partial", "r+b" if resume else "w+b")
            f.truncate(state["count"] * 8)  # drop anything written after the last saved state
            f.seek(state["count"] * 8)
            outs.append(f)
        fx, fy = outs

    first_day = dt.date.fromisoformat(args.start)
    while not fetched():
        day = first_day + dt.timedelta(days=state["daysDone"])
        key = f"data/spot/daily/aggTrades/{args.symbol}/{args.symbol}-aggTrades-{day}.zip"
        if day > today():  # do not ask for, or record as missing, days that have not happened
            if state["count"] == 0:
                raise SystemExit(f"{day} has not happened yet: nothing to fetch")
            print(f"{day} has not happened yet: stopping at {state['count']:,} trades")
            state["stoppedBefore"] = day.isoformat()
            write_json(state_path, state)
            break
        zipped = download(key)
        if zipped is None:
            if state["count"] == 0:
                raise SystemExit(f"no object {key}: nothing to start from")
            print(f"{day} missing ({key})")
            state["missingDays"].append(day.isoformat())
        else:
            checksum = download(key + ".CHECKSUM")
            if checksum is None or checksum.split()[0].decode() != hashlib.sha256(zipped).hexdigest():
                raise SystemExit(f"{key}: SHA-256 does not match the published .CHECKSUM")
            ids, price, t = read_day(zipped)
            if len(t) and np.median(t) > 1e14:  # microseconds (spot files from 2025 on): normalise
                t = t / 1000.0
                state["microsecondDays"] += 1
            if not (np.isfinite(t).all() and np.isfinite(price).all()):
                raise SystemExit(f"{key}: non-finite value")
            late = int(np.count_nonzero(np.diff(t) < 0))
            if late:  # not seen in practice; a stable sort keeps the exchange's order within a millisecond
                order = np.argsort(t, kind="stable")
                ids, price, t = ids[order], price[order], t[order]
                state["resorted"] += late
            if state["lastX"] is not None and len(t) and t[0] < state["lastX"]:
                raise SystemExit(f"{key}: starts before the previous day ended; cannot fix while streaming")
            previous_t = np.concatenate(([np.nan if state["lastX"] is None else state["lastX"]], t[:-1]))
            previous_id = np.concatenate(([np.nan if state["lastId"] is None else state["lastId"]], ids[:-1]))
            state["duplicates"] += int(np.count_nonzero(t == previous_t))
            if not late:
                state["idGaps"] += int(np.count_nonzero(ids - previous_id != 1)) - (state["lastId"] is None)
            t.astype("<f8", copy=False).tofile(fx)
            price.astype("<f8", copy=False).tofile(fy)
            if state["count"] == 0:
                state["firstX"], state["firstId"] = float(t[0]), int(ids[0])
            state["count"] += len(t)
            state["lastX"], state["lastId"] = float(t[-1]), int(ids[-1])
            lo, hi = float(price.min()), float(price.max())
            state["yMin"] = lo if state["yMin"] is None else min(lo, state["yMin"])
            state["yMax"] = hi if state["yMax"] is None else max(hi, state["yMax"])
            state["sources"].append(key)
        state["daysDone"] += 1
        for f in outs:
            f.flush()
            os.fsync(f.fileno())
        write_json(state_path, state)
        print(f"{key}  {state['count']:>12,} trades", flush=True)

    # Every step from here can be repeated, so a run stopped anywhere below finishes on a restart.
    # The state file goes last: while it exists, the metadata is not complete.
    for f in outs:
        f.close()
    n = state["count"]
    for path in columns:
        if os.path.exists(path + ".partial"):
            if os.path.getsize(path + ".partial") != n * 8:
                raise SystemExit(f"{path}.partial has the wrong size")
            os.replace(path + ".partial", path)
    last_day = first_day + dt.timedelta(days=state["daysDone"] - 1)
    write_json(
        json_path,
        {
            "dataset": "Binance spot aggregated trades (aggTrades), one symbol",
            "symbol": args.symbol,
            "dateRange": {"firstDay": args.start, "lastDay": last_day.isoformat(), "days": state["daysDone"]},
            "count": n,
            "x": {
                "file": os.path.basename(x_path),
                "dtype": "float64 little-endian",
                "unit": "milliseconds since 1970-01-01T00:00:00Z",
                "bytes": n * 8,
                "first": state["firstX"],
                "last": state["lastX"],
                "firstIso": iso(state["firstX"]),
                "lastIso": iso(state["lastX"]),
                "nondecreasing": True,
                "sha256": sha256_of(x_path),
            },
            "y": {
                "file": os.path.basename(y_path),
                "dtype": "float64 little-endian",
                "unit": "price in quote currency (USDT for BTCUSDT)",
                "bytes": n * 8,
                "min": state["yMin"],
                "max": state["yMax"],
                "sha256": sha256_of(y_path),
            },
            "duplicates": state["duplicates"],
            "duplicatesNote": "Rows whose timestamp equals the previous row's. They are kept: the file is nondecreasing, not strictly increasing.",
            "distinctTimestamps": n - state["duplicates"],
            "rowsOutOfOrderInSource": state["resorted"],
            "aggTradeId": {"first": state["firstId"], "last": state["lastId"], "gaps": state["idGaps"]},
            "timestampUnitInSource": "microseconds on %d day(s), milliseconds on the rest; written as milliseconds"
            % state["microsecondDays"],
            "missingDays": state["missingDays"],
            "source": {
                "base": BASE,
                "site": "https://data.binance.vision",
                "columns": "aggTradeId, price, quantity, firstTradeId, lastTradeId, timestamp, isBuyerMaker, isBestMatch (price and timestamp are used)",
                "checksums": "every zip matched its published .CHECKSUM (SHA-256)",
                "keys": state["sources"],
            },
            "licence": LICENCE,
        },
    )
    os.remove(state_path)
    print(f"wrote {x_path} and {y_path}: {n:,} trades")


if __name__ == "__main__":
    sys.exit(main())
