import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  BACKUP_PREFIX,
  LOCK_NAME,
  STAGING_PREFIX,
  acquireLock,
  clearAbandoned,
  createStaging,
  processIsAlive,
  replaceFiles,
} from "./release.mjs";

let out;
beforeEach(() => {
  out = mkdtempSync(join(tmpdir(), "vzc-release-"));
});
afterEach(() => {
  rmSync(out, { recursive: true, force: true });
});

const NAMES = ["viewer.js", "chartfile.js", "sample.vzc"];
/** The files of `out` that are part of a release, by name. */
const held = () =>
  Object.fromEntries(
    NAMES.filter((name) => existsSync(join(out, name))).map((name) => [
      name,
      readFileSync(join(out, name), "utf8"),
    ]),
  );
/** A staging folder holding one build of the three files. */
function staged(build) {
  const staging = createStaging(out);
  for (const name of NAMES) writeFileSync(join(staging, name), `${build} ${name}`);
  return staging;
}
const release = (build) => Object.fromEntries(NAMES.map((name) => [name, `${build} ${name}`]));
/** Hidden entries of `out`: staging folders, backups, locks. */
const hidden = () => readdirSync(out).filter((name) => name.startsWith("."));

describe("the lock on an output folder", () => {
  // No process has this id: the largest a Linux kernel hands out is 2^22.
  const GONE = 2 ** 30;

  it("is held by one build at a time", () => {
    const first = acquireLock(out, { pid: 4242, alive: () => true });
    const lock = join(out, LOCK_NAME);
    let refusal;
    try {
      acquireLock(out, { pid: 4343, alive: () => true });
    } catch (error) {
      refusal = error.message;
    }
    // The lock by its path, its owner, whether the owner runs, and what to do.
    expect(refusal).toContain(lock);
    expect(refusal).toMatch(/made by process 4242, which is still running/u);
    expect(refusal).toMatch(/If the build that made it is gone, delete /u);
    first.assertHeld();
    first.release();
    expect(hidden()).toEqual([]);
    const second = acquireLock(out, { pid: 4343, alive: () => true });
    second.release();
  });

  it("is not taken over from a process that is gone: it says so and leaves the lock", () => {
    expect(processIsAlive(process.pid)).toBe(true);
    expect(processIsAlive(GONE)).toBe(false);
    acquireLock(out, { pid: GONE });
    // Left behind: its owner never released it.
    const left = readFileSync(join(out, LOCK_NAME), "utf8");
    expect(() => acquireLock(out)).toThrow(
      new RegExp(`made by process ${GONE}, which is not running any more\\. If the build`, "u"),
    );
    expect(readFileSync(join(out, LOCK_NAME), "utf8")).toBe(left);
    expect(hidden()).toEqual([LOCK_NAME]);
    // Deleted by hand, as the message says: the next build takes the folder.
    rmSync(join(out, LOCK_NAME));
    const next = acquireLock(out);
    next.assertHeld();
    expect(JSON.parse(readFileSync(join(out, LOCK_NAME), "utf8")).pid).toBe(process.pid);
    next.release();
    expect(hidden()).toEqual([]);
  });

  it("leaves a live lock alone when two builds find the same dead owner", () => {
    acquireLock(out, { pid: GONE });
    // The second build is asking whether the owner is alive when the first
    // build comes by. Neither may remove what it found, so neither can remove
    // a lock the other has taken since.
    let first = "not tried";
    const second = () =>
      acquireLock(out, {
        pid: 5002,
        alive: () => {
          try {
            acquireLock(out, { pid: 5001, alive: () => false });
            first = "took the folder";
          } catch {
            first = "refused";
          }
          return false;
        },
      });
    expect(second).toThrow(/is not running any more/u);
    expect(first).toBe("refused");
    expect(JSON.parse(readFileSync(join(out, LOCK_NAME), "utf8")).pid).toBe(GONE);
  });

  it("says so when its lock was deleted, and does not remove a lock that is not its own", () => {
    const mine = acquireLock(out, { pid: 4242 });
    // Deleted by hand while that build ran, and another build started.
    rmSync(join(out, LOCK_NAME));
    const other = acquireLock(out, { pid: 4343 });
    expect(() => mine.assertHeld()).toThrow(/no longer this build's/u);
    mine.release();
    other.assertHeld();
    other.release();
    expect(hidden()).toEqual([]);
  });

  it("refuses a lock file it cannot read rather than delete it", () => {
    writeFileSync(join(out, LOCK_NAME), "not a lock");
    expect(() => acquireLock(out)).toThrow(/does not name the process that made it/u);
    expect(readFileSync(join(out, LOCK_NAME), "utf8")).toBe("not a lock");
  });
});

describe("clearing what earlier builds left", () => {
  it("removes the folders of builds that are gone and keeps those of one still running", () => {
    const running = 7001;
    const gone = 7002;
    const alive = (pid) => pid === running;
    for (const name of [
      `${STAGING_PREFIX}${running}-aaaaaa`,
      `${STAGING_PREFIX}${gone}-bbbbbb`,
      `${BACKUP_PREFIX}${running}-cccccc`,
      `${BACKUP_PREFIX}${gone}-dddddd`,
      // From before the folders carried a process id.
      `${STAGING_PREFIX}eeeeee`,
      "kept-by-the-person",
    ]) {
      mkdirSync(join(out, name));
      writeFileSync(join(out, name, "sample.vzc"), "x");
    }
    writeFileSync(join(out, "viewer.js"), "live");
    const removed = clearAbandoned(out, { pid: 7003, alive });
    expect(removed.sort()).toEqual(
      [
        `${STAGING_PREFIX}${gone}-bbbbbb`,
        `${BACKUP_PREFIX}${gone}-dddddd`,
        `${STAGING_PREFIX}eeeeee`,
      ].sort(),
    );
    expect(readdirSync(out).sort()).toEqual(
      [
        `${STAGING_PREFIX}${running}-aaaaaa`,
        `${BACKUP_PREFIX}${running}-cccccc`,
        "kept-by-the-person",
        "viewer.js",
      ].sort(),
    );
  });

  it("removes this process's own leftovers", () => {
    const staging = createStaging(out);
    expect(staging.startsWith(join(out, `${STAGING_PREFIX}${process.pid}-`))).toBe(true);
    expect(clearAbandoned(out)).toHaveLength(1);
    expect(existsSync(staging)).toBe(false);
  });
});

describe("putting a build in place", () => {
  it("replaces every file and leaves nothing else behind", () => {
    replaceFiles(out, staged("first"), NAMES);
    expect(held()).toEqual(release("first"));
    const staging = staged("second");
    replaceFiles(out, staging, NAMES);
    expect(held()).toEqual(release("second"));
    // Only the two staging folders, emptied; no copy of a replaced file.
    expect(hidden().every((name) => name.startsWith(STAGING_PREFIX))).toBe(true);
    expect(readdirSync(staging)).toEqual([]);
  });

  it("puts the previous files back when a later one cannot be moved", () => {
    replaceFiles(out, staged("first"), NAMES);
    for (const failAt of [1, 2, 3]) {
      const staging = staged(`second-${failAt}`);
      let moves = 0;
      const rename = (from, to) => {
        // Only moves into place count: putting a file back must still work.
        if (from.startsWith(staging) && ++moves === failAt) throw new Error("disk full");
        renameSync(from, to);
      };
      expect(() => replaceFiles(out, staging, NAMES, { rename })).toThrow(/disk full/u);
      expect(held(), `failing at file ${failAt}`).toEqual(release("first"));
      expect(hidden().filter((name) => name.startsWith(BACKUP_PREFIX))).toEqual([]);
      rmSync(staging, { recursive: true });
    }
  });

  it("removes the files of a first build that could not be finished", () => {
    const staging = staged("first");
    let moves = 0;
    const rename = (from, to) => {
      if (++moves === 3) throw new Error("disk full");
      renameSync(from, to);
    };
    expect(() => replaceFiles(out, staging, NAMES, { rename })).toThrow(/disk full/u);
    expect(held()).toEqual({});
  });

  it("keeps a file the build does not write", () => {
    replaceFiles(out, staged("first"), NAMES);
    replaceFiles(out, staged("second"), ["viewer.js", "chartfile.js"]);
    expect(held()).toEqual({ ...release("second"), "sample.vzc": "first sample.vzc" });
  });

  it("says where the previous files are when they cannot be put back", () => {
    replaceFiles(out, staged("first"), NAMES);
    const staging = staged("second");
    let moves = 0;
    const rename = (from, to) => {
      if (++moves >= 2) throw new Error("read-only file system");
      renameSync(from, to);
    };
    expect(() => replaceFiles(out, staging, NAMES, { rename })).toThrow(
      /could not all be put back \(viewer\.js: read-only file system\): the previous ones are in /u,
    );
    const [backup] = hidden().filter((name) => name.startsWith(BACKUP_PREFIX));
    expect(readFileSync(join(out, backup, "viewer.js"), "utf8")).toBe("first viewer.js");
  });
});
