import type { ByteSource } from "./source.js";

/** Requests and bytes charged to one caller. */
export interface Cost {
  requests: number;
  bytesFetched: number;
}

/** Cumulative cost of a cache, and what the source moved to serve it. */
export interface Stats extends Cost {
  /** The source holds the whole file in memory (a host answered a range request with 200). */
  wholeFile: boolean;
  /** Bytes the source really moved; `bytesFetched` unless the source says otherwise. */
  bytesDownloaded: number;
}

/** One range request in flight, covering whole blocks from `start`. */
interface Pending {
  start: number;
  blocks: Promise<Uint8Array[]>;
  controller: AbortController;
  waiters: number;
}

/** Reject as soon as `signal` aborts, without cancelling `promise` itself. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Reads a `ByteSource` through fixed-size blocks aligned to the file.
 *
 * - Adjacent missing blocks are fetched with one range request.
 * - Two readers that need the same block share one request. The request is
 *   cancelled only when every reader waiting on it has aborted.
 * - Blocks are evicted least-recently-used once they exceed `cacheBytes`.
 */
export class BlockCache {
  /** Cumulative cost of every request made through this cache. */
  readonly stats: Stats = { requests: 0, bytesFetched: 0, wholeFile: false, bytesDownloaded: 0 };
  private readonly blocks = new Map<number, Uint8Array>();
  private readonly pending = new Map<number, Pending>();
  private cachedBytes = 0;

  constructor(
    private readonly source: ByteSource,
    readonly size: number,
    private readonly blockBytes: number,
    private readonly cacheBytes: number,
  ) {}

  /**
   * Bytes `[offset, offset + length)`. The result may be a view of a cached
   * block: do not modify it. Requests this call starts are charged to `cost`.
   */
  async read(
    offset: number,
    length: number,
    cost: Cost,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    signal?.throwIfAborted();
    if (length === 0) return new Uint8Array(0);
    if (offset < 0 || offset + length > this.size) {
      throw new Error(
        `vzc: read of ${length} bytes at ${offset} is outside the file (${this.size} bytes)`,
      );
    }
    const size = this.blockBytes;
    const first = Math.floor(offset / size);
    const last = Math.floor((offset + length - 1) / size);
    const parts: Uint8Array[] = [];
    const joined = new Set<Pending>();
    let runStart = -1;
    for (let b = first; b <= last + 1; b++) {
      let missing = false;
      if (b <= last) {
        const block = this.blocks.get(b);
        if (block) {
          // Re-insert to mark as most recently used; keep a reference so an
          // eviction while this read waits cannot lose the block.
          this.blocks.delete(b);
          this.blocks.set(b, block);
          parts[b - first] = block;
        } else {
          const pending = this.pending.get(b);
          if (pending && !pending.controller.signal.aborted) joined.add(pending);
          else missing = true;
        }
      }
      if (missing) {
        if (runStart < 0) runStart = b;
      } else if (runStart >= 0) {
        joined.add(this.fetch(runStart, b, cost));
        runStart = -1;
      }
    }

    await Promise.all(
      [...joined].map(async (pending) => {
        pending.waiters++;
        try {
          const blocks = await (signal ? abortable(pending.blocks, signal) : pending.blocks);
          for (let i = 0; i < blocks.length; i++) {
            const b = pending.start + i;
            if (b >= first && b <= last) parts[b - first] = blocks[i];
          }
        } finally {
          // Nobody is left to use the bytes. A no-op once the request settled.
          if (--pending.waiters === 0) pending.controller.abort();
        }
      }),
    );

    const skip = offset - first * size;
    if (first === last) return parts[0].subarray(skip, skip + length);
    const out = new Uint8Array(length);
    let at = 0;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i].subarray(i === 0 ? skip : 0, i === 0 ? skip + length : length - at);
      out.set(part, at);
      at += part.length;
    }
    return out;
  }

  /** Start one range request for blocks `[from, to)`. */
  private fetch(from: number, to: number, cost: Cost): Pending {
    const size = this.blockBytes;
    const offset = from * size;
    const length = Math.min(to * size, this.size) - offset;
    const controller = new AbortController();
    this.stats.requests++;
    cost.requests++;
    const blocks = this.source.read(offset, length, controller.signal).then((bytes) => {
      if (bytes.length !== length) {
        throw new Error(
          `vzc: short read at ${offset}: wanted ${length} bytes, got ${bytes.length}`,
        );
      }
      this.stats.bytesFetched += length;
      cost.bytesFetched += length;
      const moved = this.source.transferred?.();
      this.stats.wholeFile = moved?.wholeFile ?? false;
      this.stats.bytesDownloaded = moved ? moved.bytesDownloaded : this.stats.bytesFetched;
      const out: Uint8Array[] = [];
      for (let b = from; b < to; b++) {
        const view = bytes.subarray((b - from) * size, (b - from + 1) * size);
        // A block of a longer run is copied, so evicting its neighbours
        // really frees their memory.
        const block = to - from > 1 ? view.slice() : view;
        out.push(block);
        this.store(b, block);
      }
      return out;
    });
    const pending: Pending = { start: from, blocks, controller, waiters: 0 };
    for (let b = from; b < to; b++) this.pending.set(b, pending);
    const forget = (): void => {
      for (let b = from; b < to; b++) {
        if (this.pending.get(b) === pending) this.pending.delete(b);
      }
    };
    // Readers observe a failure through their own await; this handler only
    // keeps a request that every reader abandoned from being unhandled.
    blocks.then(forget, forget);
    return pending;
  }

  private store(index: number, block: Uint8Array): void {
    this.cachedBytes -= this.blocks.get(index)?.length ?? 0;
    this.blocks.delete(index);
    this.blocks.set(index, block);
    this.cachedBytes += block.length;
    for (const [oldest, bytes] of this.blocks) {
      if (this.cachedBytes <= this.cacheBytes) break;
      this.blocks.delete(oldest);
      this.cachedBytes -= bytes.length;
    }
  }
}
