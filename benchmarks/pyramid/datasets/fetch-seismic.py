#!/usr/bin/env python3
"""Fetch one continuous seismic channel from the SCEDC public bucket and write
it as one evenly sampled raw little-endian int32 stream.

    python3 -I fetch-seismic.py --out /some/dir/outside/the/repo

writes, by default,

    seismic-10m.i32    first    10,000,000 samples
    seismic-100m.i32   first   100,000,000 samples
    seismic-1b.i32     first 1,000,000,000 samples (4 GB, about 116 days)
    seismic.json       what the files are, where they came from, what was filled

The three files are strict prefixes of one another. The run streams one day at
a time (about 12 MB of miniSEED held in memory, nothing else), and can be
interrupted and restarted: progress is kept in `seismic.state.json` next to a
`.partial` file, and a file only gets its final name once it is complete.

Needs `pip install obspy numpy`. Source: s3://scedc-pds (public, no account).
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

import numpy as np
import obspy

BUCKET = "https://scedc-pds.s3.amazonaws.com"
STEP_NS = 10_000_000  # 100 samples per second

CITATION = {
    "licence": (
        "SCEDC herby grants the non-exclusive, royalty free, non-transferable, worldwide right and license "
        "to use, reproduce and publicly display in all media public data from the Southern California "
        "Seismic Network. Please cite the SCEDC (doi:10.7909/C3WD3xH1) and SCSN (doi:10.7914/SN/CI) for "
        "any research publications using this data."
    ),
    "licenceSource": (
        "Quoted from the dataset's entry in the Registry of Open Data on AWS "
        "(https://registry.opendata.aws/southern-california-earthquakes/, read from "
        "datasets/southern-california-earthquakes.yaml in github.com/awslabs/open-data-registry on 2026-12-26)."
    ),
    "network": (
        "California Institute of Technology and United States Geological Survey Pasadena (1926): "
        "Southern California Seismic Network. International Federation of Digital Seismograph "
        "Networks. Dataset/Seismic Network. doi:10.7914/SN/CI"
    ),
    "dataCenter": "SCEDC (2013): Southern California Earthquake Data Center. Caltech. Dataset. doi:10.7909/C3WD3xH1",
    "note": (
        "The two DOIs are the ones the licence names. The full reference wording above is as recalled from "
        "the SCEDC citation page (https://scedc.caltech.edu/about/citation.html), which was not reachable "
        "from the machine that wrote this file: check it there before publishing."
    ),
}

GAP_POLICY = (
    "Every miniSEED trace is placed on one global sample grid: index = round((trace start - "
    "stream start) / 0.01 s), samples inside a trace are taken as evenly spaced. If a trace starts "
    "after the write cursor (a gap, including a missing day), the gap is filled by repeating the last "
    "written value. If a trace starts before the cursor (an overlap), its overlapping head is dropped "
    "and the samples already written are kept. Nothing else is altered: values are the raw digitiser "
    "counts as decoded by ObsPy."
)


def short(n):
    """10000000 -> '10m', 1000000000 -> '1b'."""
    if n % 1_000_000_000 == 0:
        return f"{n // 1_000_000_000}b"
    if n % 1_000_000 == 0:
        return f"{n // 1_000_000}m"
    if n % 1_000 == 0:
        return f"{n // 1_000}k"
    return str(n)


def object_key(net, sta, loc, cha, day):
    # SCEDC names: NN + SSSSS + CCC + LLL, station and location padded with '_'.
    doy = day.timetuple().tm_yday
    return (
        f"continuous_waveforms/{day.year}/{day.year}_{doy:03d}/"
        f"{net}{sta.ljust(5, '_')}{cha}{loc.ljust(3, '_')}{day.year}{doy:03d}.ms"
    )


def download(key, tries=6):
    """Return the object's bytes, or None if it does not exist."""
    for attempt in range(tries):
        try:
            with urllib.request.urlopen(f"{BUCKET}/{key}", timeout=120) as r:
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
    raise SystemExit(f"giving up on {key}: {err}")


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


def recorded(json_path, file_name):
    """True if the metadata file lists file_name with its hash."""
    try:
        with open(json_path) as f:
            files = json.load(f)["files"]
        return any(entry["file"] == file_name and entry["sha256"] for entry in files)
    except (OSError, ValueError, KeyError, TypeError):
        return False


def copy_prefix(src, dst, nbytes):
    with open(src, "rb") as a, open(dst + ".partial", "wb") as b:
        left = nbytes
        while left:
            chunk = a.read(min(left, 1 << 24))
            if not chunk:
                raise SystemExit(f"{src} is shorter than {nbytes} bytes")
            b.write(chunk)
            left -= len(chunk)
    os.replace(dst + ".partial", dst)


def main():
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--out", required=True, help="output directory (keep it outside the repository)")
    p.add_argument("--samples", type=int, default=1_000_000_000, help="length of the longest file")
    p.add_argument(
        "--also",
        type=int,
        nargs="*",
        default=[10_000_000, 100_000_000],
        help="also write these shorter prefixes as their own files",
    )
    p.add_argument("--network", default="CI")
    p.add_argument("--station", default="PASC")
    p.add_argument("--location", default="10")
    p.add_argument("--channel", default="HHZ")
    p.add_argument("--start", default="2023-01-01", help="first UTC day, YYYY-MM-DD")
    p.add_argument("--max-gap-seconds", type=float, default=3600, help="stop rather than fill a longer gap")
    args = p.parse_args()

    os.makedirs(args.out, exist_ok=True)
    sizes = sorted({n for n in args.also if 0 < n < args.samples} | {args.samples})
    name = {n: f"seismic-{short(n)}.i32" for n in sizes}
    final = os.path.join(args.out, name[args.samples])
    partial = final + ".partial"
    state_path = os.path.join(args.out, "seismic.state.json")
    json_path = os.path.join(args.out, "seismic.json")
    # The final name without a .partial means the samples are all there. The run is only over
    # once seismic.json records the file, though: a run stopped in between is finished below.
    renamed = os.path.exists(final) and not os.path.exists(partial)
    if renamed and not os.path.exists(state_path):
        if recorded(json_path, name[args.samples]):
            print(f"{final} already exists; nothing to do")
            return
        raise SystemExit(
            f"{final} exists, but {json_path} does not record it and there is no {state_path} "
            "to finish it from; remove the file to fetch it again"
        )

    request = {
        "samples": args.samples,
        "network": args.network,
        "station": args.station,
        "location": args.location,
        "channel": args.channel,
        "start": args.start,
    }
    state = {
        "request": request,
        "cursor": 0,  # samples written so far
        "nextDay": args.start,
        "t0ns": None,  # time of sample 0, integer nanoseconds since the epoch
        "last": None,  # last value written, for gap filling
        "min": None,
        "max": None,
        "maxResidualNs": 0,
        "gaps": [],  # [first index, length] of every held-value fill
        "overlaps": [],  # [index where the overlapping trace began, samples dropped]
        "missingDays": [],
        "sources": [],
        "done": {},  # samples -> {min, max} at the moment a prefix completed
    }
    if os.path.exists(state_path) and (renamed or os.path.exists(partial)):
        with open(state_path) as f:
            saved = json.load(f)
        if saved["request"] != request:
            raise SystemExit(f"{state_path} belongs to a different request; remove it and {partial} to start over")
        state = saved
        print(f"resuming at sample {state['cursor']:,}, day {state['nextDay']}")
    out = None
    if renamed:  # stopped after the rename, before the metadata: nothing left to fetch
        if state["cursor"] != args.samples:
            raise SystemExit(f"{state_path} does not match {final}; remove both to start over")
    else:
        out = open(partial, "r+b" if os.path.exists(partial) else "w+b")
        out.truncate(state["cursor"] * 4)  # drop anything written after the last saved state
        out.seek(state["cursor"] * 4)

    def emit(values):
        """Append values (int32 array), stopping at the target; note finished prefixes."""
        values = values[: args.samples - state["cursor"]]
        if len(values) == 0:
            return
        values.astype("<i4", copy=False).tofile(out)
        before = state["cursor"]
        state["cursor"] += len(values)
        state["last"] = int(values[-1])
        for n in sizes:
            if before < n <= state["cursor"]:
                head = values[: n - before]
                lo, hi = int(head.min()), int(head.max())
                if state["min"] is not None:
                    lo, hi = min(lo, state["min"]), max(hi, state["max"])
                state["done"][str(n)] = {"min": lo, "max": hi}
        lo, hi = int(values.min()), int(values.max())
        state["min"] = lo if state["min"] is None else min(lo, state["min"])
        state["max"] = hi if state["max"] is None else max(hi, state["max"])

    def describe():
        """seismic.json: the facts about every file that is complete so far."""
        t0 = state["t0ns"]
        files = []
        for n in sizes:
            if str(n) not in state.get("sha256", {}):  # not yet under its final name
                continue
            filled = sum(max(0, min(start + length, n) - start) for start, length in state["gaps"] if start < n)
            dropped = sum(length for start, length in state["overlaps"] if start < n)
            files.append(
                {
                    "file": name[n],
                    "dtype": "int32 little-endian",
                    "samples": n,
                    "bytes": n * 4,
                    "durationSeconds": n * STEP_NS / 1e9,
                    "yMin": state["done"][str(n)]["min"],
                    "yMax": state["done"][str(n)]["max"],
                    "gapsFilled": sum(1 for start, _ in state["gaps"] if start < n),
                    "samplesFilledByHold": filled,
                    "overlaps": sum(1 for start, _ in state["overlaps"] if start < n),
                    "overlapSamplesDropped": dropped,
                    "sha256": state["sha256"][str(n)],
                }
            )
        start = dt.datetime.fromtimestamp(t0 // 10**9, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
        return {
            "dataset": "Southern California Seismic Network continuous waveform, one channel",
            "network": args.network,
            "station": args.station,
            "location": args.location,
            "channel": args.channel,
            "seedId": f"{args.network}.{args.station}.{args.location}.{args.channel}",
            "yUnit": "counts (raw digitiser output, instrument response not removed)",
            "start": f"{start}.{t0 % 10**9 // 1000:06d}Z",
            "startEpochSeconds": t0 / 1e9,
            "startEpochNanoseconds": t0,
            "stepSeconds": STEP_NS / 1e9,
            "samplesPerSecond": 1e9 / STEP_NS,
            "files": files,
            "gapPolicy": GAP_POLICY,
            "gaps": [{"index": a, "samples": b} for a, b in state["gaps"]],
            "overlapsDropped": [{"index": a, "samples": b} for a, b in state["overlaps"]],
            "missingDays": state["missingDays"],
            "maxTimingResidualSeconds": state["maxResidualNs"] / 1e9,
            "timingNote": (
                "Sample i is at start + i * 0.01 s. maxTimingResidualSeconds is the largest difference "
                "between that grid and a trace's own start time; it stays below half a sample by construction."
            ),
            "source": {
                "bucket": "s3://scedc-pds (https://scedc-pds.s3.amazonaws.com/)",
                "format": "miniSEED, one object per channel per UTC day, decoded with ObsPy " + obspy.__version__,
                "keys": state["sources"],
            },
            "citation": CITATION,
        }

    def publish_prefixes():
        """Give every finished prefix its own file, hash and entry in seismic.json. Safe to repeat."""
        for n in sizes[:-1]:
            if str(n) in state["done"] and str(n) not in state.get("sha256", {}):
                target = os.path.join(args.out, name[n])
                copy_prefix(partial if os.path.exists(partial) else final, target, n * 4)
                state.setdefault("sha256", {})[str(n)] = sha256_of(target)
                write_json(state_path, state)
                write_json(json_path, describe())
                print(f"wrote {target}", flush=True)

    max_gap = int(args.max_gap_seconds * 1e9 / STEP_NS)
    day = dt.date.fromisoformat(state["nextDay"])
    skipped = []  # missing days since the last day that had data; saved only once data resumes
    while state["cursor"] < args.samples:
        key = object_key(args.network, args.station, args.location, args.channel, day)
        progress = f"{state['cursor']:,} of {args.samples:,} samples are written and kept"
        if day > today():
            raise SystemExit(f"{day} has not happened yet: {progress}; run again later to continue")
        body = download(key)
        if body is None:
            if state["t0ns"] is None:
                raise SystemExit(f"no object {key}: nothing to start from")
            # The recording cannot resume before the next midnight. If that is already further
            # away than the gap limit, no later day can be accepted either: stop asking.
            midnight = dt.datetime.combine(day + dt.timedelta(days=1), dt.time(), dt.timezone.utc)
            silent = (int(midnight.timestamp()) * 10**9 - state["t0ns"]) // STEP_NS - state["cursor"]
            if silent > max_gap:
                raise SystemExit(
                    f"no object {key}: the recording is silent for at least {silent:,} samples after index "
                    f"{state['cursor']:,}, more than --max-gap-seconds allows. {progress}. If the recording "
                    "ends here it is shorter than --samples; if the day is only late, run again later; to fill "
                    "a longer gap, run again with a larger --max-gap-seconds."
                )
            print(f"{day} missing ({key})", flush=True)
            skipped.append(day.isoformat())
            day += dt.timedelta(days=1)
            continue  # nothing is saved for a missing day: a restart asks for it again
        else:
            stream = obspy.read(io.BytesIO(body), format="MSEED")
            stream.sort(["starttime"])
            for tr in stream:
                if state["cursor"] >= args.samples:
                    break  # the request is complete: later traces, and gaps before them, are not ours
                if tr.stats.sampling_rate != 1e9 / STEP_NS or tr.data.dtype != np.int32:
                    raise SystemExit(f"{key}: expected 100 Hz int32, got {tr.stats.sampling_rate} Hz {tr.data.dtype}")
                start_ns = tr.stats.starttime.ns
                if state["t0ns"] is None:
                    state["t0ns"] = start_ns
                index = round((start_ns - state["t0ns"]) / STEP_NS)
                residual = abs(start_ns - state["t0ns"] - index * STEP_NS)
                state["maxResidualNs"] = max(state["maxResidualNs"], residual)
                data = tr.data
                if index > state["cursor"]:  # gap: hold the last value
                    gap = index - state["cursor"]
                    if gap > max_gap:
                        out.flush()
                        raise SystemExit(
                            f"{key}: gap of {gap} samples at index {state['cursor']} exceeds --max-gap-seconds"
                        )
                    gap = min(gap, args.samples - state["cursor"])
                    state["gaps"].append([state["cursor"], gap])
                    emit(np.full(gap, state["last"], dtype=np.int32))
                elif index < state["cursor"]:  # overlap: keep what is already written
                    drop = min(state["cursor"] - index, len(data))
                    state["overlaps"].append([index, drop])
                    data = data[drop:]
                emit(data)
            state["sources"].append(key)
            state["missingDays"] += skipped
            skipped = []
        day += dt.timedelta(days=1)
        state["nextDay"] = day.isoformat()
        out.flush()
        os.fsync(out.fileno())
        write_json(state_path, state)
        print(f"{key}  {state['cursor']:>13,} / {args.samples:,} samples", flush=True)
        publish_prefixes()  # a finished prefix becomes a file as soon as the stream passes it

    # Every step from here can be repeated, so a run stopped anywhere below finishes on a restart.
    # The state file goes last: while it exists, the metadata is not complete.
    publish_prefixes()
    if out is not None:
        out.close()
        if os.path.getsize(partial) != args.samples * 4:
            raise SystemExit(f"{partial} has the wrong size")
        os.replace(partial, final)
    state.setdefault("sha256", {})[str(args.samples)] = sha256_of(final)
    write_json(json_path, describe())
    os.remove(state_path)
    print(f"wrote {final}")


if __name__ == "__main__":
    sys.exit(main())
