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

export interface HttpSourceOptions {
  /**
   * Largest file kept in memory when the host ignores `Range` and answers
   * with the whole file. Above it the source fails instead of downloading.
   * Default 1 GiB; `Infinity` lifts the limit.
   */
  maxWholeFileBytes?: number;
}

/** What a response says about which revision of the file it is. */
interface Validator {
  header: "ETag" | "Last-Modified";
  value: string;
}

function validatorOf(response: Response): Validator | undefined {
  for (const header of ["ETag", "Last-Modified"] as const) {
    const value = response.headers.get(header);
    if (value) return { header, value };
  }
  return undefined;
}

/** Entity tags compare without the weak prefix; dates compare as text. */
const sameRevision = (a: string, b: string): boolean =>
  a.replace(/^W\//, "") === b.replace(/^W\//, "");

/**
 * Read a response body without ever holding more than `limit` bytes of it:
 * the stream is cancelled, and `tooLong` thrown, as soon as it runs over.
 */
async function readBody(
  response: Response,
  limit: number,
  hint: number,
  tooLong: () => Error,
  count: (bytes: number) => void,
): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array(0);
  let out = new Uint8Array(Math.min(hint, limit));
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    count(value.length);
    if (size + value.length > limit) {
      void reader.cancel().catch(() => {});
      throw tooLong();
    }
    if (size + value.length > out.length) {
      const grown = new Uint8Array(Math.max(2 * out.length, size + value.length, 65536));
      grown.set(out.subarray(0, size));
      out = grown;
    }
    out.set(value, size);
    size += value.length;
  }
  // Do not keep a buffer much larger than what arrived.
  return size === out.length
    ? out
    : size * 2 > out.length
      ? out.subarray(0, size)
      : out.slice(0, size);
}

/**
 * A file behind HTTP `Range` requests. `size()` costs one request for the
 * first 64 KiB and learns the size from `Content-Range`; a `read` inside those
 * bytes costs nothing. If the server ignores `Range` and answers 200 with the
 * whole body, the body is kept (up to `maxWholeFileBytes`) and every later
 * read is served from memory.
 *
 * The first response's `ETag` (else `Last-Modified`) is remembered when the
 * script can read it. Later range requests carry it in `If-Range` (same-origin
 * and outside browsers; a strong `ETag` or a date), and a response that names
 * another revision fails with "changed while it was open" rather than being
 * mixed with bytes already read. Without a readable validator a replaced file
 * of the same length cannot be told apart.
 */
export function httpSource(
  url: string,
  init?: RequestInit,
  options: HttpSourceOptions = {},
): ByteSource {
  const maxWhole = options.maxWholeFileBytes ?? 2 ** 30;
  if (typeof maxWhole !== "number" || !(maxWhole >= 0)) {
    throw new RangeError(`vzc: maxWholeFileBytes must be a number >= 0, got ${String(maxWhole)}`);
  }
  let whole: Uint8Array | undefined;
  let head: Uint8Array | undefined;
  let total: number | undefined;
  let probe: Promise<void> | undefined;
  /** Of the first response; `null` when it carried none the script can read. */
  let validator: Validator | null | undefined;
  /** The validator as an `If-Range` value, when it may be sent. */
  let ifRange: string | undefined;
  /** Bytes of every response body received, whatever was asked for. */
  let bytesDownloaded = 0;
  const count = (bytes: number): void => {
    bytesDownloaded += bytes;
  };

  /**
   * Refuse a response that names another revision than the one pinned. Until
   * a response has been read to its end nothing is pinned, and nothing is
   * refused: a first probe whose body fails leaves no trace, so a retry may
   * meet a newer file.
   */
  const sameFile = (response: Response, becauseOfIfRange = false): void => {
    const seen = validator && response.headers.get(validator.header);
    if (validator && (seen ? !sameRevision(seen, validator.value) : becauseOfIfRange)) {
      void response.body?.cancel().catch(() => {});
      throw new Error(
        `vzc: ${url} changed while it was open (${validator.header} was ${validator.value}, ` +
          `now ${seen ?? "not sent, and the range request was answered with the whole file"}); open it again`,
      );
    }
  };

  /**
   * Pin the revision and size of a response that was read to its end. A
   * response that finished first may have pinned them already: then this one
   * must agree, like any later one.
   */
  const pin = (response: Response, size: number | undefined, becauseOfIfRange = false): void => {
    sameFile(response, becauseOfIfRange);
    if (size !== undefined && total !== undefined && size !== total) {
      throw new Error(
        `vzc: ${url} answered with a file of ${size} bytes, which had ${total} before (did it change?)`,
      );
    }
    if (validator === undefined) {
      const now = validatorOf(response);
      validator = now ?? null;
      // If-Range takes a strong entity tag or a date. Cross-origin it would
      // force a preflight that hosts need not allow, so it is not sent there.
      if (now && response.type !== "cors" && !now.value.startsWith("W/")) ifRange = now.value;
    }
    total = size ?? total;
  };

  const request = async (
    offset: number,
    length: number,
    signal: AbortSignal | null | undefined,
  ): Promise<Uint8Array> => {
    const headers = new Headers(init?.headers);
    headers.set("Range", `bytes=${offset}-${offset + length - 1}`);
    const conditional = ifRange !== undefined;
    if (conditional) headers.set("If-Range", ifRange!);
    const response = await fetch(url, { ...init, headers, signal: signal ?? init?.signal });
    const contentRange = response.headers.get("Content-Range");
    // The length of the body as sent; it says nothing once the body is compressed.
    const declared = response.headers.get("Content-Encoding")
      ? NaN
      : Number(response.headers.get("Content-Length") ?? NaN);
    /** Drop the body unread and say why. */
    const refusal = (message: string): Error => {
      void response.body?.cancel().catch(() => {});
      return new Error(`vzc: ${url} ${message}`);
    };

    if (response.status === 200) {
      // The whole file: the host ignores Range, or If-Range did not match.
      sameFile(response, conditional);
      const resized = (bytes: string): Error =>
        refusal(
          `answered a range request with a whole file of ${bytes} bytes, which had ${total} before (did it change?)`,
        );
      const tooLarge = (bytes: string): Error =>
        refusal(
          `does not support range requests (it answered with the whole file) and the file is ${bytes} bytes, ` +
            `over maxWholeFileBytes (${maxWhole}); serve it from a host that supports Range, or raise the limit`,
        );
      if (total !== undefined && declared !== total && !Number.isNaN(declared)) {
        throw resized(`${declared}`);
      }
      if (declared > maxWhole) throw tooLarge(`${declared}`);
      const known = total;
      const body = await readBody(
        response,
        Math.min(maxWhole, known ?? Infinity),
        Number.isNaN(declared) ? (known ?? 0) : declared,
        () =>
          known !== undefined && known <= maxWhole
            ? resized(`more than ${known}`)
            : tooLarge(`more than ${maxWhole}`),
        count,
      );
      if (known !== undefined && body.length !== known) throw resized(`${body.length}`);
      pin(response, body.length, conditional);
      whole = body;
      return whole.subarray(offset, offset + length);
    }
    const range = /\/(\d+)\s*$/.exec(contentRange ?? "");
    if (response.status === 416 && range) {
      // The file is shorter than the range asked for (an empty file, for the probe).
      void response.body?.cancel().catch(() => {});
      total = Number(range[1]);
      return new Uint8Array(0);
    }
    if (response.status !== 206) {
      throw refusal(`answered HTTP ${response.status} ${response.statusText}`);
    }
    sameFile(response);
    let fileSize = total;
    // A 206 may carry any range the server liked. Only the one asked for,
    // cut short by nothing but the end of the file, is an answer; and that
    // is settled from the headers, before any of the body is read.
    const asked = `a request for bytes ${offset}-${offset + length - 1}`;
    let expected = length;
    if (contentRange !== null) {
      const got = /^\s*bytes\s+(\d+)-(\d+)\/(\d+|\*)\s*$/i.exec(contentRange);
      if (!got) {
        throw refusal(`answered ${asked} with an unreadable Content-Range "${contentRange}"`);
      }
      const [first, last] = [Number(got[1]), Number(got[2])];
      const size = got[3] === "*" ? total : Number(got[3]);
      if (total !== undefined && size !== total) {
        throw refusal(
          `answered ${asked} with a file of ${size} bytes, which had ${total} before (did it change?)`,
        );
      }
      const end = Math.min(offset + length, size ?? Infinity);
      if (first !== offset || last + 1 !== end) {
        throw refusal(`answered ${asked} with Content-Range "${contentRange}"`);
      }
      fileSize = size;
      expected = end - offset;
    } else if (total !== undefined) {
      expected = Math.min(length, total - offset);
    }
    // Without a readable Content-Range and before the size is known, a
    // short body can only be the end of the file; a long one is never right.
    const exact = contentRange !== null || total !== undefined;
    const wrongLength = (bytes: string): Error =>
      refusal(`answered ${asked} with a body of ${bytes} bytes where ${expected} were due`);
    if (declared > expected || (exact && declared < expected)) throw wrongLength(`${declared}`);
    const body = await readBody(
      response,
      expected,
      expected,
      () => wrongLength(`more than ${expected}`),
      count,
    );
    if (exact && body.length !== expected) throw wrongLength(`${body.length}`);
    pin(response, fileSize);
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
      pin(response, Number(length));
    }
    // Pinned by the probe, by the HEAD, or by a read that finished meanwhile.
    return total!;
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
