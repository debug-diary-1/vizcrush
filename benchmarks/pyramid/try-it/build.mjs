#!/usr/bin/env node
// Build a folder that runs the viewer from any static host, with no bundler
// and no server code:
//
//   viewer.js     examples/billion-points/src/viewer.js with its one import
//                 pointed at ./chartfile.js; otherwise byte for byte the same
//   chartfile.js  packages/chartfile bundled into one unminified ES module
//   sample.vzc    the start of a real seismic recording, small enough to host
//
//   node benchmarks/pyramid/try-it/build.mjs --data <dir> [--out <dir>]
//
// --data <dir>        directory holding seismic-10m.i32 and seismic.json
//                     (benchmarks/pyramid/datasets/fetch-seismic.py writes them)
// --out <dir>         where to write [out/ beside this script, which git ignores];
//                     sample.vzc is 28 MB and must not be committed
// --samples <n>       samples kept from the recording [5760000: sixteen hours at 100 Hz]
// --max-bytes <n>     the build fails if sample.vzc is larger [28000000]
// --no-sample         write only the two modules
//
// The sample is built with the `vzc` binary when target/release/vzc exists and
// with the TypeScript builder otherwise; both write the same bytes.
//
// Everything is built in a hidden folder inside --out and moved into place
// only after every check has passed, so a build that fails leaves the three
// files as they were: those of the last good build, or none. That holds for a
// failure while they are moved, too: the ones already replaced are put back.
// One build writes to a folder at a time; a second one stops with a message
// rather than clear away what the first is building, and so does a build that
// finds the lock of one that was killed: that lock is deleted by hand.
// release.mjs has both, and says what is not atomic: for the few milliseconds
// the files are moved, a reader of the folder can get one new file and one old.

import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";
import { parseFlags, repositoryRoot } from "../measure.mjs";
import { acquireLock, clearAbandoned, createStaging, replaceFiles } from "./release.mjs";

const flags = parseFlags(process.argv.slice(2), {
  data: "",
  out: fileURLToPath(new URL("./out", import.meta.url)),
  samples: 5_760_000,
  maxBytes: 28_000_000,
  sample: true,
});
const out = resolve(flags.out);
const readerEntry = join(repositoryRoot, "packages/chartfile/dist/index.js");
if (!existsSync(readerEntry)) {
  throw new Error(
    "packages/chartfile/dist is missing: run `pnpm --filter @vizcrush/chartfile build` first",
  );
}
mkdirSync(out, { recursive: true });
// One build per output folder: a second one stops here, and so does any
// build while a lock is in the folder. A lock is never taken over; one left
// by a build that was killed is deleted by hand, as the message says.
const lock = acquireLock(out);
let scratch = null;
let staging = null;
const leave = () => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  if (staging) rmSync(staging, { recursive: true, force: true });
  lock.release();
};
// Stopped from the keyboard or asked to end: give the folder back first, so
// that the next build finds no lock. The files are put in place in one
// synchronous step, which a signal handled here cannot interrupt.
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
]) {
  process.once(signal, () => {
    leave();
    process.exit(code);
  });
}

try {
  // What a killed build left behind is cleared first; what a build that is
  // still running owns is not.
  clearAbandoned(out);
  scratch = mkdtempSync(join(tmpdir(), "vzc-try-it-build-"));
  // Inside --out, so that moving a finished file into place is a rename on
  // one file system and never a copy that could stop half way, and so that
  // the 28 MB sample is never written anywhere git does not already ignore.
  staging = createStaging(out);

  // viewer.js: the example's module, importing the reader from the file beside it.
  const viewerSource = readFileSync(
    join(repositoryRoot, "examples/billion-points/src/viewer.js"),
    "utf8",
  );
  const specifier = 'from "@vizcrush/chartfile";';
  if (viewerSource.split(specifier).length !== 2) {
    throw new Error("viewer.js must import the reader exactly once");
  }
  const viewer = viewerSource.replace(specifier, 'from "./chartfile.js";');
  if (/^\s*import\s[^;]*?from\s+["'](?!\.\/chartfile\.js)/mu.test(viewer)) {
    throw new Error("viewer.js imports something other than the reader");
  }
  writeFileSync(join(staging, "viewer.js"), viewer);

  // chartfile.js: the reader package as one readable module.
  await build({
    configFile: false,
    root: join(repositoryRoot, "packages/chartfile"),
    logLevel: "error",
    build: {
      lib: { entry: readerEntry, formats: ["es"], fileName: () => "chartfile.js" },
      outDir: scratch,
      emptyOutDir: false,
      minify: false,
      target: "esnext",
      sourcemap: false,
    },
  });
  const reader = readFileSync(join(scratch, "chartfile.js"), "utf8");
  if (/^\s*import\s/mu.test(reader)) throw new Error("the bundled reader still has imports");
  writeFileSync(join(staging, "chartfile.js"), reader);

  // sample.vzc: the first --samples samples of the recording.
  let sample = null;
  if (flags.sample) {
    if (!flags.data)
      throw new Error("--data <dir with seismic-10m.i32 and seismic.json> is required");
    const data = resolve(flags.data);
    const info = JSON.parse(readFileSync(join(data, "seismic.json"), "utf8"));
    const source = join(data, "seismic-10m.i32");
    const samples = Math.min(flags.samples, statSync(source).size / 4);
    const raw = Buffer.alloc(samples * 4);
    const handle = openSync(source, "r");
    try {
      if (readSync(handle, raw, 0, raw.length, 0) !== raw.length) throw new Error("short read");
    } finally {
      closeSync(handle);
    }
    const held = info.gaps
      .filter((gap) => gap.index < samples)
      .reduce((sum, gap) => sum + Math.min(gap.samples, samples - gap.index), 0);
    const hours = (samples * info.stepSeconds) / 3600;
    const meta = {
      name: `${info.seedId} seismometer, Pasadena: ${Number(hours.toFixed(2))} hours at ${info.samplesPerSecond} samples per second`,
      kind: "recording",
      xUnit: "s",
      xEpoch: "unix",
      yUnit: info.yUnit,
      network: info.network,
      station: info.station,
      location: info.location,
      channel: info.channel,
      start: info.start,
      samplesPerSecond: String(info.samplesPerSecond),
      samples: String(samples),
      samplesFilledByHold: String(held),
      source: `${info.dataset}; ${info.source.bucket}; first ${samples} samples of ${info.source.keys[0]} onwards`,
      attribution: `${info.citation.network} ${info.citation.dataCenter}`,
    };
    const target = join(staging, "sample.vzc");
    const vzc = join(repositoryRoot, "target/release/vzc");
    let builder;
    if (existsSync(vzc)) {
      const input = join(scratch, "sample.i32");
      writeFileSync(input, raw);
      const args = ["build", "--y", input, "--dtype", "i32"];
      args.push("--start", String(info.startEpochSeconds), "--step", String(info.stepSeconds));
      for (const [key, value] of Object.entries(meta)) args.push("--meta", `${key}=${value}`);
      args.push("-o", target);
      const result = spawnSync(vzc, args, { encoding: "utf8" });
      if (result.status !== 0)
        throw new Error(`vzc build failed: ${result.stderr || result.stdout}`);
      builder = "vzc (Rust)";
    } else {
      const { buildChartFile } = await import(readerEntry);
      const y = new Int32Array(raw.buffer, raw.byteOffset, samples);
      const bytes = buildChartFile({
        y,
        xStart: info.startEpochSeconds,
        xStep: info.stepSeconds,
        meta,
      });
      writeFileSync(target, bytes);
      builder = "buildChartFile (TypeScript)";
    }
    const bytes = statSync(target).size;
    if (bytes > flags.maxBytes) {
      throw new Error(`sample.vzc would be ${bytes} bytes, over --max-bytes ${flags.maxBytes}`);
    }
    // The last check: the reader that ships beside it opens it.
    const bundled = await import(pathToFileURL(join(staging, "chartfile.js")).href);
    const chart = await bundled.ChartFile.open(bundled.bufferSource(readFileSync(target)));
    if (chart.count !== samples) {
      throw new Error(`sample.vzc holds ${chart.count} points where ${samples} were written`);
    }
    sample = { samples, bytes, builder };
  }

  // Every check has passed: put the files in place, all of them or none.
  lock.assertHeld();
  replaceFiles(out, staging, ["viewer.js", "chartfile.js", ...(sample ? ["sample.vzc"] : [])]);

  console.log(`wrote ${out}`);
  console.log(`  viewer.js     ${statSync(join(out, "viewer.js")).size} bytes`);
  console.log(`  chartfile.js  ${statSync(join(out, "chartfile.js")).size} bytes`);
  if (sample) {
    console.log(
      `  sample.vzc    ${sample.bytes} bytes, ${sample.samples.toLocaleString("en-US")} samples, built with ${sample.builder}`,
    );
  }
} finally {
  leave();
}
