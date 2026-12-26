/** Random access to the bytes of one file. */
export interface ByteSource {
  /** Total size of the file in bytes. */
  size(): Promise<number>;
  /**
   * Read `length` bytes starting at `offset`. The range always lies inside the
   * file. The returned array may be a view; callers must not modify it.
   */
  read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array>;
  /**
   * Optional: what the source really moved, when that differs from what was
   * asked of it. `httpSource` reports here that a host ignored `Range` and
   * sent the whole file. A source without it moved exactly the bytes read.
   */
  transferred?(): { wholeFile: boolean; bytesDownloaded: number };
}

/** Bytes requested by the size probe; the first `read` is served from it. */
const PROBE_BYTES = 65536;

/**
 * A file behind HTTP `Range` requests. `size()` costs one request for the
 * first 64 KiB and learns the size from `Content-Range`; a `read` inside those
 * bytes costs nothing. If the server ignores `Range` and answers 200 with the
 * whole body, the body is kept and every later read is served from memory.
 */
export function httpSource(url: string, init?: RequestInit): ByteSource {
  let whole: Uint8Array | undefined;
  let head: Uint8Array | undefined;
  let total: number | undefined;
  let probe: Promise<void> | undefined;
  /** Bytes of every response body received, whatever was asked for. */
  let bytesDownloaded = 0;

  const request = async (
    offset: number,
    length: number,
    signal: AbortSignal | null | undefined,
  ): Promise<Uint8Array> => {
    const headers = new Headers(init?.headers);
    headers.set("Range", `bytes=${offset}-${offset + length - 1}`);
    const response = await fetch(url, { ...init, headers, signal: signal ?? init?.signal });
    const contentRange = response.headers.get("Content-Range");
    const range = /\/(\d+)\s*$/.exec(contentRange ?? "");
    if (response.status === 200) {
      whole = new Uint8Array(await response.arrayBuffer());
      total = whole.length;
      bytesDownloaded += whole.length;
      return whole.subarray(offset, offset + length);
    }
    if (response.status === 416 && range) {
      // The file is shorter than the range asked for (an empty file, for the probe).
      total = Number(range[1]);
      return new Uint8Array(0);
    }
    if (response.status !== 206) {
      throw new Error(`vzc: HTTP ${response.status} ${response.statusText} for ${url}`);
    }
    const body = new Uint8Array(await response.arrayBuffer());
    bytesDownloaded += body.length;
    // A 206 may carry any range the server liked. Only the one asked for,
    // cut short by nothing but the end of the file, is an answer.
    const asked = `bytes ${offset}-${offset + length - 1}`;
    const wrong = (problem: string): never => {
      throw new Error(`vzc: ${url} answered a request for ${asked} with ${problem}`);
    };
    let expected = length;
    if (contentRange !== null) {
      const got = /^\s*bytes\s+(\d+)-(\d+)\/(\d+|\*)\s*$/i.exec(contentRange);
      if (!got) wrong(`an unreadable Content-Range "${contentRange}"`);
      const [first, last] = [Number(got![1]), Number(got![2])];
      const size = got![3] === "*" ? total : Number(got![3]);
      if (total !== undefined && size !== total) {
        wrong(`a file of ${size} bytes, which had ${total} before (did it change?)`);
      }
      const end = Math.min(offset + length, size ?? Infinity);
      if (first !== offset || last + 1 !== end) wrong(`Content-Range "${contentRange}"`);
      total = size;
      expected = end - offset;
    } else if (total !== undefined) {
      expected = Math.min(length, total - offset);
    }
    // Without a readable Content-Range and before the size is known, a
    // short body can only be the end of the file; a long one is never right.
    if (
      contentRange === null && total === undefined ? body.length > length : body.length !== expected
    ) {
      wrong(`a body of ${body.length} bytes where ${expected} were due`);
    }
    return body;
  };

  const size = async (): Promise<number> => {
    // A probe aborted by one caller must not poison the next one, so it is
    // retried until it succeeds.
    probe ??= request(0, PROBE_BYTES, undefined).then(
      (bytes) => {
        if (!whole) head = bytes;
      },
      (error: unknown) => {
        probe = undefined;
        throw error;
      },
    );
    await probe;
    if (total === undefined) {
      // Content-Range is hidden from cross-origin scripts unless the server
      // exposes it; Content-Length of a HEAD is always readable.
      const response = await fetch(url, { ...init, method: "HEAD" });
      const length = response.headers.get("Content-Length");
      if (!response.ok || length === null) {
        throw new Error(
          `vzc: cannot learn the size of ${url} (no Content-Range, no Content-Length)`,
        );
      }
      total = Number(length);
    }
    return total;
  };

  return {
    size,
    async read(offset, length, signal) {
      signal?.throwIfAborted();
      const kept = whole ?? head;
      if (kept && (whole || offset + length <= kept.length)) {
        return kept.subarray(offset, offset + length);
      }
      return request(offset, length, signal);
    },
    transferred: () => ({ wholeFile: whole !== undefined, bytesDownloaded }),
  };
}

/** A `File` or `Blob`, read with `Blob.slice`. */
export function blobSource(blob: Blob): ByteSource {
  return {
    size: () => Promise.resolve(blob.size),
    async read(offset, length, signal) {
      signal?.throwIfAborted();
      const bytes = new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
      signal?.throwIfAborted();
      return bytes;
    },
  };
}

/** Bytes already in memory. Reads are views, not copies. */
export function bufferSource(bytes: ArrayBuffer | Uint8Array): ByteSource {
  const all = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return {
    size: () => Promise.resolve(all.length),
    read(offset, length, signal) {
      if (signal?.aborted) return Promise.reject(signal.reason);
      return Promise.resolve(all.subarray(offset, offset + length));
    },
  };
}
