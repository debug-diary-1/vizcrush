// Byte identity with the Rust implementation, on machines that built the CLI
// (`cargo build --release -p vizcrush-chartfile`). The full run is
// `node packages/chartfile/scripts/conformance.mjs`.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import * as fixtures from "./fixture.js";
import * as chartfile from "./index.js";

const vzc = fileURLToPath(new URL("../../../target/release/vzc", import.meta.url));
const core = new URL("../scripts/conformance-core.mjs", import.meta.url).href;

interface Case {
  name?: string;
  count: number;
  viewports: number;
}
interface Core {
  conformanceCases(full: number): Case[];
  conformance(run: {
    vzc: string;
    api: object;
    cases: Case[];
    log: (line: string) => void;
    error: (line: string) => void;
  }): Promise<{ failures: number; spellings: number; differentHeaders: number }>;
}

const built = existsSync(vzc);
// The default reporter prints no name for a skipped test: say why here.
if (!built) {
  console.warn(
    `chartfile: the Rust conformance test is skipped, no vzc binary at ${vzc} (cargo build --release -p vizcrush-chartfile)`,
  );
}

it.skipIf(!built)(
  built
    ? "builds the same bytes and gives the same answers as the Rust vzc CLI"
    : `Rust conformance: skipped, no vzc binary at ${vzc} (cargo build --release -p vizcrush-chartfile)`,
  async () => {
    const { conformance, conformanceCases } = (await import(/* @vite-ignore */ core)) as Core;
    // Every small case, both modes and every dtype, a dozen viewports of each kind.
    const cases = conformanceCases(12)
      .filter((c) => c.count <= 60000)
      .map((c) => ({ ...c, viewports: Math.min(c.viewports, 12) }));
    expect(cases.length).toBeGreaterThanOrEqual(12);
    const lines: string[] = [];
    const result = await conformance({
      vzc,
      api: { ...chartfile, ...fixtures },
      cases,
      log: () => {},
      error: (line) => lines.push(line),
    });
    expect(lines).toEqual([]);
    expect(result).toEqual({ failures: 0, spellings: 0, differentHeaders: 0 });
  },
  120_000,
);

it("the conformance script fails without the CLI unless --allow-missing is passed", () => {
  const script = fileURLToPath(new URL("../scripts/conformance.mjs", import.meta.url));
  const run = (...flags: string[]) =>
    spawnSync(process.execPath, [script, "/nonexistent/vzc", ...flags], { encoding: "utf8" });
  const strict = run();
  expect(strict.status).toBe(1);
  expect(strict.stderr).toMatch(/no vzc binary at \/nonexistent\/vzc.*--allow-missing/);
  const lenient = run("--allow-missing");
  expect(lenient.status).toBe(0);
  expect(lenient.stdout).toMatch(/^conformance: skipped \(no vzc binary/);
});
