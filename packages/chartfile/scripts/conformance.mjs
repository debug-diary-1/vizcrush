#!/usr/bin/env node
// Conformance of the TypeScript chart-file implementation against the Rust one.
//
//   node packages/chartfile/scripts/conformance.mjs [path/to/vzc] [--quick]
//
// For each case the Rust CLI generates (or is given) raw columns and builds a
// file; buildChartFile builds the same input; the two files must be identical
// bytes, and `vzc verify` must accept the TypeScript one. Then seeded
// viewports of every mode are asked of both, and the JSON
// `vzc query` / `vzc snap` print must equal the TypeScript answer character
// for character. Needs a built package (`pnpm --filter @vizcrush/chartfile build`).
// Exits 0 with a "skipped" line when the vzc binary does not exist.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const quick = args.includes("--quick");
const vzc = resolve(
  args.find((a) => !a.startsWith("--")) ?? join(here, "../../../target/release/vzc"),
);

if (!existsSync(vzc)) {
  console.log(
    `conformance: skipped (no vzc binary at ${vzc}; build it with cargo build --release -p vizcrush-chartfile)`,
  );
  process.exit(0);
}
const dist = join(here, "../dist");
if (!existsSync(join(dist, "index.js"))) {
  console.error(
    "conformance: packages/chartfile/dist is missing; run pnpm --filter @vizcrush/chartfile build",
  );
  process.exit(1);
}
const { buildChartFile, bufferSource, ChartFile } = await import(join(dist, "index.js"));
const { fixture, mulberry32 } = await import(join(dist, "fixture.js"));

const run = (...argv) =>
  execFileSync(vzc, argv, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 1 << 30,
  });

/** Bytes of a typed array, little-endian (the host is assumed little-endian, as the reader's fast path is). */
const raw = (values) => new Uint8Array(values.buffer, values.byteOffset, values.byteLength);

const DTYPE = new Map([
  [Int16Array, "i16"],
  [Int32Array, "i32"],
  [Float32Array, "f32"],
  [Float64Array, "f64"],
]);

/**
 * The cases. `kind` series come from `vzc fixture` (and must equal the
 * TypeScript mirror); `derive` turns one into a series the fixture command
 * does not offer, written by this script and given to `vzc build` as a file.
 */
const full = quick ? 40 : 200;
const cases = [
  { kind: "uniform-i32", count: 0, seed: 1, viewports: 20 },
  { kind: "uniform-i32", count: 1, seed: 1, viewports: 20 },
  { kind: "uniform-i32", count: 64, seed: 2, viewports: 20 },
  { kind: "uniform-i32", count: 65, seed: 3, viewports: 40 },
  { kind: "uniform-i32", count: 129, seed: 3, viewports: 40 },
  { kind: "uniform-i32", count: 100003, seed: 4, viewports: full, start: "-12.5", step: "0.004" },
  {
    kind: "uniform-i32",
    count: 1000000,
    seed: 5,
    viewports: full,
    meta: [
      ["name", "sine"],
      ["yUnit", "counts"],
    ],
  },
  { kind: "uniform-f64", count: 97, seed: 6, viewports: 40 },
  {
    kind: "uniform-f64",
    count: 250000,
    seed: 7,
    viewports: full,
    start: "1700000000",
    step: "1e-7",
  },
  { kind: "explicit-f64", count: 0, seed: 1, viewports: 20 },
  { kind: "explicit-f64", count: 1, seed: 1, viewports: 20 },
  { kind: "explicit-f64", count: 65, seed: 8, viewports: 40 },
  { kind: "explicit-f64", count: 129, seed: 9, viewports: 40 },
  { kind: "explicit-f64", count: 5000, seed: 10, viewports: 80 },
  {
    kind: "explicit-f64",
    count: 300000,
    seed: 11,
    viewports: full,
    meta: [
      ["xUnit", "ms"],
      ["source", 'a "quoted" µ'],
    ],
  },
  {
    name: "uniform-i16 (derived)",
    kind: "uniform-i32",
    count: 50000,
    seed: 12,
    viewports: 80,
    base: 16,
    derive: ({ y }) => ({ y: Int16Array.from(y, (v) => Math.max(-32768, Math.min(32767, v * 3))) }),
  },
  {
    name: "uniform-f32 (derived)",
    kind: "uniform-f64",
    count: 50000,
    seed: 13,
    viewports: 80,
    step: "0.25",
    derive: ({ y }) => ({ y: Float32Array.from(y) }),
  },
  {
    name: "explicit-i16 with duplicate x (derived)",
    kind: "explicit-f64",
    count: 60000,
    seed: 14,
    viewports: 80,
    derive: ({ x, y }) => ({
      x: x.map((v) => Math.floor(v / 4) * 4),
      y: Int16Array.from(y, (v) => Math.round(v * 20)),
    }),
  },
  {
    name: "explicit-f32, one burst at a single x (derived)",
    kind: "explicit-f64",
    count: 20000,
    seed: 15,
    viewports: 80,
    derive: ({ x, y }) => ({
      x: x.map((v, i) => (i >= 5000 && i < 15000 ? x[5000] : v)),
      y: Float32Array.from(y),
    }),
  },
  {
    // Spec note 33: few distinct x, many points each (a plateau in c_p).
    name: "explicit-i16, 1,000 points per x (derived)",
    kind: "explicit-f64",
    count: 200000,
    seed: 16,
    viewports: 80,
    derive: ({ x, y }) => ({
      x: x.map((_, i) => 1.7e12 + Math.floor(i / 1000)),
      y: Int16Array.from(y, (v) => Math.round(v * 20)),
    }),
  },
  {
    // Spec note 33: 100 points per x, the x unevenly spaced.
    name: "explicit-f64, 100 points per x, uneven (derived)",
    kind: "explicit-f64",
    count: 200000,
    seed: 17,
    viewports: 80,
    derive: ({ x, y }) => ({ x: x.map((_, i) => 1.7e12 + Math.floor(i / 100) ** 2 / 1024), y }),
  },
];

let failures = 0;
const fail = (label, message) => {
  failures++;
  if (failures <= 20) console.error(`FAIL ${label}: ${message}`);
};
// Texts that differ but parse to the same numbers: the two sides print one
// double with different digits. Still a failure (the header is printed by the
// same code, so files differ too), but a different bug from a wrong answer.
let spellings = 0;
let differentHeaders = 0;
const spelling = (label, message) => {
  spellings++;
  if (spellings <= 5) console.error(`SPELLING ${label}: ${message}`);
};

/** Compare two JSON texts: equal text, equal values printed differently, or different values. */
function compareJson(label, what, rust, ts) {
  if (rust === ts) return;
  let same = false;
  try {
    // JSON.stringify prints every double the same way, so equal values give equal text.
    same = JSON.stringify(JSON.parse(rust)) === JSON.stringify(JSON.parse(ts));
  } catch {
    // An error on one side only, or text that is not JSON.
  }
  (same ? spelling : fail)(label, `${what}: ${firstDifference(rust, ts)}`);
}

/** Where two strings first differ, with a little context. */
function firstDifference(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return `at character ${i}: rust …${a.slice(Math.max(0, i - 30), i + 40)}… ts …${b.slice(Math.max(0, i - 30), i + 40)}…`;
}

const viewJson = (view) =>
  `${JSON.stringify({ mode: view.mode, exact: view.exact, x: Array.from(view.x), y: Array.from(view.y) })}\n`;

const work = await mkdtemp(join(tmpdir(), "vzc-conformance-"));
try {
  for (const c of cases) {
    const label = c.name ?? `${c.kind} n=${c.count} seed=${c.seed}`;
    const before = failures + spellings;
    const prefix = join(work, "fixture");
    run(
      "fixture",
      "--kind",
      c.kind,
      "--count",
      String(c.count),
      "--seed",
      String(c.seed),
      "--out-prefix",
      prefix,
    );

    // 1. The fixture generators agree.
    let series = fixture(c.kind, c.count, c.seed);
    const rustY = await readFile(`${prefix}.y`);
    if (!rustY.equals(raw(series.y)))
      fail(label, "vzc fixture y differs from the TypeScript generator");
    if (series.x && !(await readFile(`${prefix}.x`)).equals(raw(series.x))) {
      fail(label, "vzc fixture x differs from the TypeScript generator");
    }
    if (c.derive) {
      series = c.derive(series);
      await writeFile(`${prefix}.y`, raw(series.y));
      if (series.x) await writeFile(`${prefix}.x`, raw(series.x));
    }

    // 2. The builders agree, byte for byte.
    const out = join(work, "rust.vzc");
    const start = c.start ?? "0";
    const step = c.step ?? "1";
    const meta = c.meta ? Object.fromEntries(c.meta) : undefined;
    run(
      "build",
      "--y",
      `${prefix}.y`,
      "--dtype",
      DTYPE.get(series.y.constructor),
      ...(series.x ? ["--x", `${prefix}.x`] : ["--start", start, "--step", step]),
      ...(c.base ? ["--base", String(c.base)] : []),
      ...(c.meta ?? []).flatMap(([key, value]) => ["--meta", `${key}=${value}`]),
      "-o",
      out,
    );
    const rustFile = await readFile(out);
    const tsFile = buildChartFile({
      y: series.y,
      x: series.x,
      xStart: Number(start),
      xStep: Number(step),
      base: c.base,
      meta,
    });
    // The Rust reference recomputes every level of the TypeScript file from
    // its raw columns and checks viewports against its own brute force.
    const tsPath = join(work, "ts.vzc");
    await writeFile(tsPath, tsFile);
    try {
      run("verify", tsPath, "--viewports", "30", ...(c.base ? ["--base", String(c.base)] : []));
    } catch (error) {
      fail(
        label,
        `vzc verify rejects the TypeScript file: ${String(error.stderr ?? error.message)
          .trim()
          .split("\n")
          .slice(0, 3)
          .join(" | ")}`,
      );
    }
    const identical = rustFile.equals(tsFile);
    if (!identical) {
      let i = 0;
      while (i < rustFile.length && i < tsFile.length && rustFile[i] === tsFile[i]) i++;
      const rustEnd = 16 + rustFile.readUInt32LE(12);
      const tsEnd = 16 + Buffer.from(tsFile.buffer).readUInt32LE(12);
      const rustHeader = rustFile.subarray(16, rustEnd).toString("utf8");
      const tsHeader = Buffer.from(tsFile.buffer).subarray(16, tsEnd).toString("utf8");
      if (
        rustHeader !== tsHeader &&
        rustFile.length === tsFile.length &&
        rustFile.subarray(rustEnd).equals(tsFile.subarray(tsEnd))
      ) {
        differentHeaders++;
        compareJson(label, "files differ in the header only", rustHeader, tsHeader);
      } else {
        fail(
          label,
          `files differ: rust ${rustFile.length} bytes, ts ${tsFile.length} bytes, first difference at byte ${i}` +
            (i < Math.max(rustEnd, tsEnd)
              ? `\n  rust header: ${rustHeader}\n  ts header:   ${tsHeader}`
              : ""),
        );
      }
    }

    // 3. The readers agree on seeded viewports of every mode, reading the Rust file.
    const file = await ChartFile.open(bufferSource(rustFile));
    const header = file.header;
    const levels = header.levels;
    const n = header.count;
    const next = mulberry32(c.seed * 7919 + 17);
    const u = () => next() / 2 ** 32;
    const int = (lo, hi) => lo + (next() % (hi - lo + 1));
    // The x interval of the data, widened so that viewports hang off both ends.
    const x0 = n ? file.xMin : 0;
    const x1 = n ? file.xMax : 1;
    const span = Math.max(x1 - x0, header.mode === "uniform" ? header.x.step : 1e-3);
    const xAt = (i) =>
      header.mode === "uniform" ? header.x.start + i * header.x.step : series.x[i];
    const counts = { aligned: 0, raw: 0, approximate: 0, snap: 0 };

    const compare = async (what, argv, viewport, options, expectMode) => {
      let rust;
      let ts;
      // A viewport both sides refuse is agreement; the wording is not compared.
      try {
        rust = run("query", out, ...argv);
      } catch {
        rust = "error";
      }
      try {
        const view = await file.view(viewport, options);
        ts = viewJson(view);
        if (expectMode && view.mode !== expectMode) {
          fail(label, `${what} ${argv.join(" ")}: expected mode ${expectMode}, got ${view.mode}`);
        }
        counts[view.mode]++;
      } catch {
        ts = "error";
      }
      compareJson(label, `${what} ${argv.join(" ")}`, rust, ts);
    };

    for (let i = 0; i < c.viewports; i++) {
      // Aligned: any level, any first bucket around the data, several buckets per column.
      if (levels.length > 0) {
        const level = int(0, levels.length - 1);
        const { bucket } = levels[level];
        const lastBucket =
          header.mode === "uniform"
            ? Math.ceil(n / bucket) - 1
            : Math.floor((x1 - header.origin) / bucket);
        const m = int(1, 4);
        const width = int(1, i % 5 === 0 ? 2000 : 300);
        const k0 = int(0, lastBucket + 12) - 6 - (i % 7 === 0 ? width * m : 0);
        await compare(
          "aligned",
          [
            "--level",
            String(level),
            "--first-bucket",
            String(k0),
            "--buckets-per-column",
            String(m),
            "--width",
            String(width),
          ],
          { xMin: 0, xMax: 1, width, aligned: { level, firstBucket: k0, bucketsPerColumn: m } },
          undefined,
          "aligned",
        );
      }

      // Raw: a window of at most 30,000 points, read raw whatever its size.
      {
        const a = int(0, Math.max(n - 1, 0));
        const b = Math.min(Math.max(n - 1, 0), a + int(0, 30000));
        const pad = (u() - 0.3) * span * 1e-4;
        const xMin = n ? xAt(a) - pad : -1;
        const xMax = Math.max(n ? xAt(b) + pad : 1, xMin + span * 1e-9);
        const width = int(1, 400);
        if (xMax > xMin) {
          await compare(
            "raw",
            [
              "--x-min",
              String(xMin),
              "--x-max",
              String(xMax),
              "--width",
              String(width),
              "--raw-limit",
              "1000000000",
            ],
            { xMin, xMax, width },
            { rawLimit: 1e9 },
            "raw",
          );
        }
      }

      // Approximate: a wide window, hanging off either end, never read raw.
      {
        const xMin = x0 + (u() * 1.3 - 0.15) * span;
        const xMax = xMin + (0.02 + u() * 1.2) * span;
        const width = int(1, i % 4 === 0 ? 2000 : 500);
        await compare(
          "approximate",
          [
            "--x-min",
            String(xMin),
            "--x-max",
            String(xMax),
            "--width",
            String(width),
            "--raw-limit",
            "0",
          ],
          { xMin, xMax, width },
          { rawLimit: 0 },
          undefined,
        );
      }

      // Default raw limit: the reader picks the mode; windows of every scale.
      {
        const xMin = x0 + (u() * 1.2 - 0.1) * span;
        const xMax = xMin + u() ** 4 * span + span * 1e-7;
        const width = int(1, 300);
        const argv = ["--x-min", String(xMin), "--x-max", String(xMax), "--width", String(width)];
        if (xMax > xMin)
          await compare("default", argv, { xMin, xMax, width }, undefined, undefined);

        // Snap of the same window.
        let rust;
        let ts;
        try {
          rust = run("snap", out, ...argv);
        } catch {
          rust = "error";
        }
        try {
          ts = `${JSON.stringify(file.snap({ xMin, xMax, width }))}\n`;
        } catch {
          ts = "error";
        }
        counts.snap++;
        compareJson(label, `snap ${argv.join(" ")}`, rust, ts);
      }
    }
    console.log(
      `${failures + spellings === before ? "ok  " : "FAIL"} ${label}: ${tsFile.length} bytes ${identical ? "identical" : "DIFFERENT"}, ${levels.length} levels; viewports compared: ` +
        `${counts.aligned} aligned, ${counts.raw} raw, ${counts.approximate} approximate, ${counts.snap} snap`,
    );
  }
} finally {
  await rm(work, { recursive: true, force: true });
}

if (failures + spellings > 0) {
  console.error(
    `conformance: ${failures} mismatches in values or data bytes; ${spellings} texts with equal values ` +
      `printed with different digits (${differentHeaders} of them file headers, so those files differ)`,
  );
  process.exit(1);
}
console.log("conformance: TypeScript and Rust agree on every file and every viewport");
