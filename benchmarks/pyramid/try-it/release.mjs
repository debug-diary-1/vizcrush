// How build.mjs keeps an output folder whole: one build at a time per folder,
// and a set of files that is replaced completely or not at all.
//
// What this does and does not promise:
//
//   - A build that fails, at any step, leaves the files of the last good
//     build as they were. If it fails while putting the new files in place,
//     the ones already replaced are put back.
//   - Each file is replaced by a rename, so a reader never finds one missing
//     or half written.
//   - The set is not replaced in one step: for the few milliseconds the
//     renames take, a reader can get one new file and one old. So can a
//     reader after a build is killed in those milliseconds (a build that is
//     stopped cannot put anything back); the next build that succeeds
//     replaces all of them.

import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/** Folders inside the output folder, named `<prefix><process id>-<random>`. */
export const STAGING_PREFIX = ".building-";
export const BACKUP_PREFIX = ".replaced-";
export const LOCK_NAME = ".building.lock";

/** Whether a process with this id exists (also one this user may not signal). */
export function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

/**
 * Take the output folder for one build. Throws when a build that is still
 * running holds it; a lock left by a process that is gone is taken over.
 *
 * The lock is a file that names its owner. Taking over a stale one is a
 * delete followed by a create, and two builds that start at the same instant
 * can both get past it; `assertHeld()`, called before the files are put in
 * place, stops the one whose lock was replaced.
 *
 * @param {string} out
 * @param {{ pid?: number, alive?: (pid: number) => boolean }} [options]
 */
export function acquireLock(out, { pid = process.pid, alive = processIsAlive } = {}) {
  const path = join(out, LOCK_NAME);
  const mine = JSON.stringify({
    pid,
    token: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
  });
  const held = () => {
    try {
      return readFileSync(path, "utf8") === mine;
    } catch {
      return false;
    }
  };
  // Written whole under another name and linked into place: the lock exists
  // with its content or not at all, and the link fails if there is one.
  const candidate = `${path}.${pid}.${Math.random().toString(36).slice(2)}`;
  writeFileSync(candidate, mine);
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        linkSync(candidate, path);
        return {
          path,
          assertHeld() {
            if (!held()) {
              throw new Error(
                `another build took ${path} while this one was running: nothing was replaced`,
              );
            }
          },
          release() {
            if (held()) rmSync(path, { force: true });
          },
        };
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      let owner = null;
      try {
        owner = JSON.parse(readFileSync(path, "utf8"));
      } catch {
        // Released between the two calls, or not a lock of ours: see below.
      }
      if (owner === null && existsSync(path)) {
        throw new Error(
          `${path} exists and does not name a build: delete it if no build is running`,
        );
      }
      if (owner !== null && (!Number.isInteger(owner.pid) || alive(owner.pid))) {
        throw new Error(
          `another build (process ${owner.pid}) is writing to ${out}: wait for it, or delete ${path} if it is not running any more`,
        );
      }
      // Its owner is gone.
      rmSync(path, { force: true });
    }
    throw new Error(`could not take ${path}: other builds keep taking it`);
  } finally {
    rmSync(candidate, { force: true });
  }
}

/**
 * Remove what builds that are gone left in the output folder: their staging
 * folders and the copies they kept of files they were replacing. A folder
 * whose name carries the id of a process that is still running is left alone,
 * whoever holds the lock.
 *
 * @param {string} out
 * @param {{ pid?: number, alive?: (pid: number) => boolean }} [options]
 * @returns {string[]} the names removed
 */
export function clearAbandoned(out, { pid = process.pid, alive = processIsAlive } = {}) {
  const removed = [];
  for (const name of readdirSync(out)) {
    const prefix = [STAGING_PREFIX, BACKUP_PREFIX].find((start) => name.startsWith(start));
    if (!prefix) continue;
    const owner = /^(\d+)-/u.exec(name.slice(prefix.length));
    if (owner && Number(owner[1]) !== pid && alive(Number(owner[1]))) continue;
    rmSync(join(out, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

/** A folder in `out` for this process to build in. */
export function createStaging(out, pid = process.pid) {
  return mkdtempSync(join(out, `${STAGING_PREFIX}${pid}-`));
}

/**
 * Move `names` from `staging` into `out`, each by a rename over the file in
 * place. If one cannot be moved, those already moved are undone: a file that
 * was replaced gets its previous content back, one that was new is removed,
 * and the error is thrown again. `out` then holds what it held before.
 *
 * @param {string} out
 * @param {string} staging a folder on the same file system as `out`
 * @param {string[]} names
 * @param {{ rename?: (from: string, to: string) => void, pid?: number }} [options]
 */
export function replaceFiles(out, staging, names, { rename = renameSync, pid = process.pid } = {}) {
  const backup = mkdtempSync(join(out, `${BACKUP_PREFIX}${pid}-`));
  const replaced = [];
  try {
    for (const name of names) {
      const target = join(out, name);
      const previous = existsSync(target);
      if (previous) {
        // A second name for the file in place, not a move: the target is
        // there throughout. A file system without hard links gets a copy.
        try {
          linkSync(target, join(backup, name));
        } catch {
          copyFileSync(target, join(backup, name));
        }
      }
      rename(join(staging, name), target);
      replaced.push({ name, previous });
    }
  } catch (error) {
    const stuck = [];
    for (const { name, previous } of replaced.reverse()) {
      try {
        if (previous) rename(join(backup, name), join(out, name));
        else rmSync(join(out, name), { force: true });
      } catch (failure) {
        stuck.push(`${name}: ${failure.message}`);
      }
    }
    if (stuck.length > 0) {
      throw new Error(
        `the files could not be put in place (${error.message}), and those already replaced could not all be put back (${stuck.join("; ")}): the previous ones are in ${backup}`,
        { cause: error },
      );
    }
    rmSync(backup, { recursive: true, force: true });
    throw error;
  }
  rmSync(backup, { recursive: true, force: true });
}
