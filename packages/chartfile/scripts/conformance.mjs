#!/usr/bin/env node
// Conformance of the TypeScript chart-file implementation against the Rust one.
//
//   node packages/chartfile/scripts/conformance.mjs [path/to/vzc] [--quick] [--allow-missing]
//
// What is compared is described in conformance-core.mjs. Needs a built
// package (`pnpm --filter @vizcrush/chartfile build`) and the Rust CLI
// (`cargo build --release -p vizcrush-chartfile`).
// Fails when the vzc binary does not exist, unless --allow-missing is given
// (then it prints a "skipped" line and exits 0).

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { conformance, conformanceCases } from "./conformance-core.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const quick = args.includes("--quick");
const vzc = resolve(
  args.find((a) => !a.startsWith("--")) ?? join(here, "../../../target/release/vzc"),
);

if (!existsSync(vzc)) {
  const missing = `no vzc binary at ${vzc}; build it with cargo build --release -p vizcrush-chartfile`;
  if (args.includes("--allow-missing")) {
    console.log(`conformance: skipped (${missing})`);
    process.exit(0);
  }
  console.error(`conformance: ${missing}, or pass --allow-missing to skip`);
  process.exit(1);
}
const dist = join(here, "../dist");
if (!existsSync(join(dist, "index.js"))) {
  console.error(
    "conformance: packages/chartfile/dist is missing; run pnpm --filter @vizcrush/chartfile build",
  );
  process.exit(1);
}
const api = {
  ...(await import(join(dist, "index.js"))),
  ...(await import(join(dist, "fixture.js"))),
};

const { failures, spellings, differentHeaders } = await conformance({
  vzc,
  api,
  cases: conformanceCases(quick ? 40 : 200),
});

if (failures + spellings > 0) {
  console.error(
    `conformance: ${failures} mismatches in values or data bytes; ${spellings} texts with equal values ` +
      `printed with different digits (${differentHeaders} of them file headers, so those files differ)`,
  );
  process.exit(1);
}
console.log("conformance: TypeScript and Rust agree on every file and every viewport");
