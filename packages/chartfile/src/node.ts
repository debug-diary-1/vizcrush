import { open, stat } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import type { ByteSource } from "./source.js";

/**
 * A local file, read with positional reads. The file is opened for each read
 * and closed again, so there is no handle to release.
 *
 * The file must stay the one that was first seen. Its device, inode, size and
 * modification time (to the nanosecond, where the file system keeps it) are
 * remembered from the first `size()` or `read()`, and every later call
 * compares them on the handle it reads from, after reading: a file replaced
 * by another (an atomic rebuild renames a new file over the path), truncated,
 * extended or written in place fails with "changed while it was open" instead
 * of being mixed with what was read before. Not detected: a rewrite in place
 * that keeps the size and leaves the modification time as it was (set back,
 * or within the resolution of the file system's clock).
 */
export function fileSource(path: string): ByteSource {
  let first: BigIntStats | undefined;

  /** Pin the first state of the file; refuse any other. */
  const same = (now: BigIntStats): void => {
    first ??= now;
    const what =
      now.dev !== first.dev || now.ino !== first.ino
        ? "it was replaced by another file"
        : now.size !== first.size
          ? `it had ${first.size} bytes, now ${now.size}`
          : now.mtimeNs !== first.mtimeNs
            ? `it was written to at ${now.mtime.toISOString()}`
            : "";
    if (what) throw new Error(`vzc: ${path} changed while it was open (${what}); open it again`);
  };

  return {
    async size() {
      same(await stat(path, { bigint: true }));
      return Number(first!.size);
    },
    async read(offset, length, signal) {
      signal?.throwIfAborted();
      const handle = await open(path, "r");
      try {
        const bytes = new Uint8Array(length);
        let done = 0;
        while (done < length) {
          const { bytesRead } = await handle.read(bytes, done, length - done, offset + done);
          if (bytesRead === 0) break;
          done += bytesRead;
        }
        // Asked of the handle the bytes came from, and after they came: what
        // was read is the pinned file's, or this throws.
        same(await handle.stat({ bigint: true }));
        signal?.throwIfAborted();
        return bytes.subarray(0, done);
      } finally {
        await handle.close();
      }
    },
  };
}
