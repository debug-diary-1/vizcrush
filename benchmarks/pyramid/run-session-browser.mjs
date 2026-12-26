#!/usr/bin/env node
// Run the TimeSeriesSession index comparison inside Chromium.
//
//   pnpm --filter @vizcrush/core build && pnpm --filter @vizcrush/downsample build
//   node benchmarks/pyramid/run-session-browser.mjs [--points 20000000] [--name session-browser]
//
// The page is session-browser.html; it loads packages/downsample/dist as built
// and repeats what session-index.bench.mjs does in Node. The data is generated,
// so the numbers describe scale, not a recording. Needs about 70 bytes of
// memory per point in the browser tab.
//
// Flags: --points <n> [20000000]  --name <text> [session-browser]
//        --label <text>  --out <path>

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { machineInfo, parseFlags, repositoryRoot, writeResults } from "./measure.mjs";
import { createStaticServer } from "./serve.mjs";

const flags = parseFlags(process.argv.slice(2), {
  points: 20_000_000,
  name: "session-browser",
  label: "",
  out: "",
});
for (const built of ["packages/core/dist/index.js", "packages/downsample/dist/session.js"]) {
  if (!existsSync(join(repositoryRoot, built))) {
    throw new Error(
      `${built} is missing: run \`pnpm --filter @vizcrush/core build && pnpm --filter @vizcrush/downsample build\``,
    );
  }
}
const out = flags.out
  ? resolve(flags.out)
  : join(repositoryRoot, "benchmarks/pyramid/results", `${flags.name}.json`);

// Cross-origin isolation gives the page a 5 µs clock instead of a 100 µs one.
const server = createStaticServer({ root: repositoryRoot, isolate: true });
const { origin } = await server.listen(0);
const machine = machineInfo();
const browser = await chromium.launch({ args: ["--js-flags=--max-old-space-size=4096"] });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error.stack ?? error)));
  await page.goto(`${origin}/benchmarks/pyramid/session-browser.html`);
  await page.waitForFunction(() => window.sessionBenchReady === true, null, { timeout: 30_000 });
  if (errors.length > 0) throw new Error(`page error: ${errors[0]}`);
  const report = await page.evaluate((points) => window.runSessionBench({ points }), flags.points);
  const results = {
    name: flags.name,
    label: flags.label || null,
    date: new Date().toISOString(),
    machine: { ...machine, loadAverage1mAtEnd: machineInfo().loadAverage1m },
    browser: { name: "Chromium", version: browser.version(), headless: true },
    ...report,
  };
  writeResults(out, results);

  const row = (cells) =>
    cells.map((cell, i) => String(cell).padStart([14, 13, 16, 9, 10, 13][i])).join("  ");
  console.log(
    `TimeSeriesSession.view in Chromium ${browser.version()}, ${flags.points.toLocaleString("en-US")} generated points, ` +
      `${report.widthCssPixels} px wide, median of ${report.samples}` +
      (report.crossOriginIsolated ? "" : " (coarse clock: the page is not cross-origin isolated)"),
  );
  console.log(
    row(["visible points", "index ms", "no index ms", "speedup", "index out", "no index out"]),
  );
  for (const view of report.views) {
    console.log(
      row([
        view.visiblePoints.toLocaleString("en-US"),
        view.indexMs.toFixed(4),
        view.baselineMs.toFixed(3),
        `${view.speedup.toFixed(0)}x`,
        view.indexOutputPoints,
        view.baselineOutputPoints,
      ]),
    );
  }
  console.log(
    `append of ${report.append.points.toLocaleString("en-US")} points: ` +
      `${report.append.indexMs.toFixed(3)} ms with the index, ${report.append.baselineMs.toFixed(3)} ms without`,
  );
  console.log(`wrote ${out}`);
} finally {
  await browser.close();
  await server.close();
}
