import { open, stat } from "node:fs/promises";
import type { ByteSource } from "./source.js";

/**
 * A local file, read with positional reads. The file is opened for each read
 * and closed again, so there is no handle to release.
 */
export function fileSource(path: string): ByteSource {
  return {
    size: async () => (await stat(path)).size,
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
        signal?.throwIfAborted();
        return bytes.subarray(0, done);
      } finally {
        await handle.close();
      }
    },
  };
}
