// Byte identity with the Rust implementation, on machines that built the CLI
// (`cargo build --release -p vizcrush-chartfile`). The full run is
// `node packages/chartfile/scripts/conformance.mjs`.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vite-plus/test";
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
  REFUSED: string;
  verdict(rust: string, ts: string, mustAnswer?: boolean): string;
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

it("a refusal is agreement only where no answer is due", async () => {
  const { verdict, REFUSED } = (await import(/* @vite-ignore */ core)) as Core;
  const answer = '{"mode":"raw","exact":true,"x":[1],"y":[0.1]}\n';
  expect(verdict(answer, answer)).toBe("same");
  expect(verdict(answer, answer, true)).toBe("same");
  expect(verdict(answer, answer.replace("0.1", "0.10"))).toBe("spelling");
  expect(verdict(answer, answer.replace("0.1", "0.2"))).toBe("different");
  expect(verdict(REFUSED, answer)).toBe("different");
  // Both sides refusing a viewport nobody promised an answer for: agreement.
  expect(verdict(REFUSED, REFUSED)).toBe("same");
  // The same where the case names the mode the answer must have: a failure.
  expect(verdict(REFUSED, REFUSED, true)).toBe("refused");
  expect(verdict(REFUSED, answer, true)).toBe("refused");
  expect(verdict(answer, REFUSED, true)).toBe("refused");
});

it.skipIf(!built)(
  "a viewport that must be answered and is refused by both sides fails the run",
  async () => {
    const { conformance, conformanceCases } = (await import(/* @vite-ignore */ core)) as Core;
    // Both sides are made to refuse every forced-raw viewport (rawLimit 1e9):
    // the CLI through a wrapper, the reader through a subclass.
    const dir = mkdtempSync(join(tmpdir(), "vzc-refusing-"));
    try {
      const wrapper = join(dir, "vzc");
      writeFileSync(
        wrapper,
        `#!/bin/sh\ncase "$*" in *"--raw-limit 1000000000"*) echo "vzc: refused" >&2; exit 1;; esac\nexec "${vzc}" "$@"\n`,
      );
      chmodSync(wrapper, 0o755);
      const open = (...args: Parameters<typeof chartfile.ChartFile.open>) =>
        chartfile.ChartFile.open(...args).then((file) => {
          const view = file.view.bind(file);
          file.view = (viewport, options) =>
            options?.rawLimit === 1e9
              ? Promise.reject(new Error("vzc: refused"))
              : view(viewport, options);
          return file;
        });
      const cases = conformanceCases(12)
        .filter((c) => c.count === 5000)
        .map((c) => ({ ...c, viewports: 6 }));
      expect(cases.length).toBe(1);
      const lines: string[] = [];
      const result = await conformance({
        vzc: wrapper,
        api: { ...chartfile, ...fixtures, ChartFile: { open } },
        cases,
        log: () => {},
        error: (line) => lines.push(line),
      });
      expect(result.failures).toBe(6);
      expect(lines[0]).toMatch(
        /raw .*: must be answered, but vzc query failed: vzc: refused; ChartFile.view threw: vzc: refused/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  60_000,
);
