// Incumbent arm of the campaign, in Node: the vizcrush kernels beside
// `downsample`, `d3-array`, `simple-statistics`, `rbush`, and `kdbush`, under
// the campaign protocol (seeded input, batch timing, consumed output, a gate
// that must pass before any timing).
//
//   SESSIONS=5 node benchmarks/campaign/run-incumbents.mjs
//
// Each session is a fresh Node process, so the reported spread is across
// independent launches rather than within one warm process, and the arm order
// rotates per session. Requires a built workspace (`pnpm build`): the vizcrush
// arms load the real `packages/*/dist` and `packages/*/wasm` artifacts.

import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  DOMAIN,
  HISTOGRAM_BINS,
  INCUMBENT_SIZES,
  MIN_BLOCK_MS,
  REFERENCE_ARM,
  STATS_RELATIVE_TOLERANCE,
  VIEWPORT,
  buildOperations,
  measureOperationCell,
} from "./incumbents.mjs";
import { REPS, SEED, THRESHOLD, WARMUPS, probeTimerResolution, sinkValue } from "./protocol.mjs";
import { median } from "./stats.mjs";

const SELF = fileURLToPath(import.meta.url);
const PACKAGES = new URL("../../packages/", import.meta.url);
const INCUMBENT_PACKAGES = ["downsample", "d3-array", "simple-statistics", "rbush", "kdbush"];
const VIZCRUSH_PACKAGES = ["downsample", "bin", "aggregate", "spatial"];

const readJson = (url) => JSON.parse(readFileSync(url, "utf8"));

async function loadWasm(pkg, glueName) {
  const dir = new URL(`${pkg}/wasm/`, PACKAGES);
  const glue = await import(new URL(`${glueName}.js`, dir).href);
  // The shipped glue targets the web (it fetches the .wasm relative to
  // import.meta.url), so in Node we hand it the bytes directly.
  await glue.default({ module_or_path: readFileSync(new URL(`${glueName}_bg.wasm`, dir)) });
  return glue;
}

async function loadLibraries() {
  const core = (pkg) => import(new URL(`${pkg}/dist/cores.js`, PACKAGES).href);
  const [downsample, bin, aggregate, spatial] = await Promise.all(VIZCRUSH_PACKAGES.map(core));
  const [downsampleWasm, binWasm, aggregateWasm] = await Promise.all([
    loadWasm("downsample", "vizcrush_downsample"),
    loadWasm("bin", "vizcrush_bin"),
    loadWasm("aggregate", "vizcrush_aggregate"),
  ]);
  return {
    cores: {
      lttbCore: downsample.lttbCore,
      bin1dCore: bin.bin1dCore,
      statsCore: aggregate.statsCore,
      buildQuadtreeCore: spatial.buildQuadtreeCore,
      queryRangeCore: spatial.queryRangeCore,
    },
    wasm: {
      lttb: downsampleWasm.lttb,
      histogram: binWasm.histogram,
      compute_stats: aggregateWasm.compute_stats,
    },
  };
}

/** One session: every cell measured in this process, arm order rotated by `session`. */
async function runSession(session) {
  const operations = buildOperations(await loadLibraries());
  const out = {
    session,
    startedAt: new Date().toISOString(),
    timerResolutionProbeMs: probeTimerResolution(),
    cells: [],
  };
  for (const operation of operations) {
    for (const n of INCUMBENT_SIZES) {
      const cell = measureOperationCell(operation, n, { rotation: session });
      out.cells.push(cell);
      const reference = median(cell.arms[REFERENCE_ARM].samples);
      const summary = Object.entries(cell.arms)
        .map(([id, arm]) => `${id}=${(median(arm.samples) / reference).toFixed(2)}x`)
        .join("  ");
      console.error(
        `  [session ${session}] ${operation.id.padEnd(14)} n=${String(n).padStart(9)}  ` +
          `${REFERENCE_ARM}=${reference.toFixed(4)}ms  ${summary}`,
      );
    }
  }
  out.benchmarkSink = sinkValue();
  return out;
}

function versions() {
  const require = createRequire(new URL("../package.json", import.meta.url));
  const incumbents = Object.fromEntries(
    INCUMBENT_PACKAGES.map((name) => {
      // Resolve the entry point, then walk up to the package root: not every
      // incumbent exports its own package.json.
      let dir = new URL(".", `file://${require.resolve(name)}`);
      for (;;) {
        try {
          const manifest = readJson(new URL("package.json", dir));
          if (manifest.name === name) return [name, manifest.version];
        } catch {
          // keep walking
        }
        const parent = new URL("..", dir);
        if (parent.href === dir.href) throw new Error(`cannot find package.json for ${name}`);
        dir = parent;
      }
    }),
  );
  const vizcrush = Object.fromEntries(
    VIZCRUSH_PACKAGES.map((pkg) => {
      const manifest = readJson(new URL(`${pkg}/package.json`, PACKAGES));
      return [manifest.name, manifest.version];
    }),
  );
  return { incumbents, vizcrush };
}

function parseSessions(value) {
  const sessions = Number(value ?? 5);
  if (!Number.isInteger(sessions) || sessions <= 0) {
    throw new Error(`SESSIONS must be a positive integer, got ${JSON.stringify(value)}`);
  }
  return sessions;
}

const sessionFlag = process.argv.indexOf("--session");
if (sessionFlag !== -1) {
  // Child mode: measure one session and hand the result to the parent on
  // stdout. Progress goes to stderr so stdout stays a single JSON document.
  const result = await runSession(Number(process.argv[sessionFlag + 1]));
  process.stdout.write(JSON.stringify(result));
} else {
  const sessions = parseSessions(process.env.SESSIONS);
  const out = {
    startedAt: new Date().toISOString(),
    machine: { platform: process.platform, arch: process.arch, node: process.version },
    versions: versions(),
    config: {
      sessions,
      reps: REPS,
      warmups: WARMUPS,
      seed: SEED,
      sizes: INCUMBENT_SIZES,
      minBlockMs: MIN_BLOCK_MS,
      referenceArm: REFERENCE_ARM,
      lttbThreshold: THRESHOLD,
      histogramBins: HISTOGRAM_BINS,
      domain: DOMAIN,
      viewport: VIEWPORT,
      statsRelativeTolerance: STATS_RELATIVE_TOLERANCE,
    },
    sessions: [],
  };
  for (let session = 0; session < sessions; session += 1) {
    console.error(`session ${session + 1}/${sessions}`);
    const stdout = execFileSync(process.execPath, [SELF, "--session", String(session)], {
      stdio: ["ignore", "pipe", "inherit"],
      maxBuffer: 64 * 1024 * 1024,
    });
    out.sessions.push(JSON.parse(stdout.toString("utf8")));
  }
  const file = process.env.INCUMBENTS_OUT ?? "incumbents.json";
  mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
  writeFileSync(new URL(`./results/${file}`, import.meta.url), `${JSON.stringify(out, null, 2)}\n`);
  console.error(`wrote results/${file}`);
}
