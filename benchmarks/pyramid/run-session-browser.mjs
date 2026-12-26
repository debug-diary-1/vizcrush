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
// Flags: --points <n> [20000000]  --data walk|ticks [walk]  --compile-runs <n> [40]
//        --name <text> [session-browser]  --label <text>  --out <path>

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { machineInfo, parseFlags, repositoryRoot, writeResults } from "./measure.mjs";
import { createStaticServer } from "./serve.mjs";

const flags = parseFlags(process.argv.slice(2), {
  points: 20_000_000,
  data: "walk",
  compileRuns: 40,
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
  const report = await page.evaluate((request) => window.runSessionBench(request), {
    points: flags.points,
    data: flags.data,
    compileRuns: flags.compileRuns,
  });
  const results = {
    name: flags.name,
    label: flags.label || null,
    date: new Date().toISOString(),
    machine: { ...machine, loadAverage1mAtEnd: machineInfo().loadAverage1m },
    browser: { name: "Chromium", version: browser.version(), headless: true },
    ...report,
  };
  writeResults(out, results);

  // Rows whose windows could not all be fresh: too few places for the span.
  const repeatedRows = report.views.filter((view) => view.distinctWindows !== undefined);
  const row = (cells) =>
    cells.map((cell, i) => String(cell).padStart([14, 12, 10, 13, 12, 8, 10, 13][i])).join("  ");
  console.log(
    `TimeSeriesSession.view in Chromium ${browser.version()}, ${flags.points.toLocaleString("en-US")} generated points (${flags.data}), ` +
      `${report.widthCssPixels} px wide, ${report.samples} ${repeatedRows.length > 0 ? "viewports per row, fresh except where noted below" : "fresh viewports per row"}, ` +
      `load average ${machine.loadAverage1m} at start and ${results.machine.loadAverage1mAtEnd} at end` +
      (report.crossOriginIsolated ? "" : " (coarse clock: the page is not cross-origin isolated)"),
  );
  console.log(
    row([
      "visible points",
      "index median",
      "index p95",
      "no index med.",
      "no index p95",
      "speedup",
      "index out",
      "no index out",
    ]),
  );
  for (const view of report.views) {
    console.log(
      row([
        view.visiblePoints.toLocaleString("en-US"),
        `${view.indexMedianMs.toFixed(3)} ms`,
        `${view.indexP95Ms.toFixed(3)} ms`,
        `${view.baselineMedianMs.toFixed(1)} ms`,
        `${view.baselineP95Ms.toFixed(1)} ms`,
        `${view.speedup.toFixed(0)}x`,
        view.indexOutputPoints,
        view.baselineOutputPoints,
      ]),
    );
  }
  for (const view of repeatedRows) {
    console.log(
      `${view.visiblePoints.toLocaleString("en-US")} visible points: ${view.windows}; ` +
        `without the flush the indexed session takes ${view.indexRepeatedMedianMs.toFixed(3)} ms ` +
        `(p95 ${view.indexRepeatedP95Ms.toFixed(3)} ms)`,
    );
  }
  const all = report.views[report.views.length - 1];
  console.log(
    "the last row has one possible window: the indexed session answers it after the caches were flushed" +
      (all.indexRepeatedMedianMs === undefined
        ? ""
        : `; asked again and again without the flush it takes ${all.indexRepeatedMedianMs.toFixed(3)} ms ` +
          `(p95 ${all.indexRepeatedP95Ms.toFixed(3)} ms)`),
  );
  console.log(
    `append of ${report.append.points.toLocaleString("en-US")} points: ` +
      `${report.append.indexMs.toFixed(3)} ms with the index, ${report.append.baselineMs.toFixed(3)} ms without`,
  );
  console.log(`wrote ${out}`);
} finally {
  await browser.close();
  await server.close();
}
