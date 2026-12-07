import { ToolError } from "./errors.js";

const DEFAULT_MAX_STORED_INDEXES = 16;
const DEFAULT_MAX_INDEX_BYTES = 256 * 1024 * 1024;
export const DEFAULT_QUERY_LIMIT = 10_000;

function positiveIntegerFromEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function configuredIndexLimit(): number {
  return positiveIntegerFromEnv("VIZCRUSH_MAX_STORED_INDEXES", DEFAULT_MAX_STORED_INDEXES);
}

export function configuredIndexByteBudget(): number {
  return positiveIntegerFromEnv("VIZCRUSH_MAX_INDEX_BYTES", DEFAULT_MAX_INDEX_BYTES);
}

/** Idle lifetime in ms; 0 (the default) disables expiry. */
export function configuredIndexTtlMs(): number {
  return positiveIntegerFromEnv("VIZCRUSH_INDEX_TTL_MS", 0);
}

export interface BoundedIndexStoreOptions<T> {
  /** Approximate retained bytes of one entry. Omit to bound by count only. */
  sizeOf?: (value: T) => number;
  maxBytes?: number;
  /** Entries untouched for this long are dropped on the next store access. 0 = never. */
  ttlMs?: number;
  now?: () => number;
}

interface StoredEntry<T> {
  value: T;
  bytes: number;
  lastAccessed: number;
  touchedAt: number;
}

/** LRU store bounded by entry count, approximate bytes, and optional idle TTL. */
export class BoundedIndexStore<T> {
  private entriesById = new Map<string, StoredEntry<T>>();
  private accessCounter = 0;
  private bytes = 0;
  private readonly sizeOf: (value: T) => number;
  private readonly maxBytes: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(
    private readonly maxEntries = configuredIndexLimit(),
    options: BoundedIndexStoreOptions<T> = {},
  ) {
    this.sizeOf = options.sizeOf ?? (() => 0);
    this.maxBytes = options.maxBytes ?? configuredIndexByteBudget();
    this.ttlMs = options.ttlMs ?? configuredIndexTtlMs();
    this.now = options.now ?? Date.now;
  }

  /** Stores `value`, returning the ids evicted to make room for it. */
  set(id: string, value: T): { evicted: string[]; bytes: number } {
    const bytes = this.sizeOf(value);
    if (bytes > this.maxBytes) {
      throw new ToolError(
        "ERR_INDEX_TOO_LARGE",
        `Index '${id}' needs about ${bytes} bytes; the budget is ${this.maxBytes}.`,
        "Index fewer points, or raise VIZCRUSH_MAX_INDEX_BYTES.",
      );
    }

    this.dropExpired();
    this.remove(id);
    const evicted: string[] = [];
    while (this.entriesById.size >= this.maxEntries || this.bytes + bytes > this.maxBytes) {
      const oldestId = this.leastRecentlyUsedId();
      if (oldestId === undefined) break;
      this.remove(oldestId);
      evicted.push(oldestId);
    }

    this.entriesById.set(id, {
      value,
      bytes,
      lastAccessed: ++this.accessCounter,
      touchedAt: this.now(),
    });
    this.bytes += bytes;
    return { evicted, bytes };
  }

  get(id: string): T | undefined {
    this.dropExpired();
    const entry = this.entriesById.get(id);
    if (!entry) return undefined;
    entry.lastAccessed = ++this.accessCounter;
    entry.touchedAt = this.now();
    return entry.value;
  }

  delete(id: string): boolean {
    return this.remove(id);
  }

  entries(): Array<[string, T]> {
    this.dropExpired();
    return Array.from(this.entriesById, ([id, entry]) => [id, entry.value]);
  }

  /** Approximate bytes retained by `id`, or undefined when it is not stored. */
  bytesOf(id: string): number | undefined {
    return this.entriesById.get(id)?.bytes;
  }

  usage(): { entries: number; max_entries: number; approx_bytes: number; max_bytes: number } {
    this.dropExpired();
    return {
      entries: this.entriesById.size,
      max_entries: this.maxEntries,
      approx_bytes: this.bytes,
      max_bytes: this.maxBytes,
    };
  }

  private remove(id: string): boolean {
    const entry = this.entriesById.get(id);
    if (!entry) return false;
    this.bytes -= entry.bytes;
    return this.entriesById.delete(id);
  }

  private leastRecentlyUsedId(): string | undefined {
    let oldestId: string | undefined;
    let oldestAccess = Infinity;
    for (const [candidateId, entry] of this.entriesById) {
      if (entry.lastAccessed < oldestAccess) {
        oldestId = candidateId;
        oldestAccess = entry.lastAccessed;
      }
    }
    return oldestId;
  }

  private dropExpired(): void {
    if (this.ttlMs <= 0) return;
    const cutoff = this.now() - this.ttlMs;
    for (const [id, entry] of this.entriesById) {
      if (entry.touchedAt < cutoff) this.remove(id);
    }
  }
}

export function paginateIndices(
  indices: Uint32Array | number[],
  offset = 0,
  limit = DEFAULT_QUERY_LIMIT,
) {
  const safeOffset = Math.max(0, offset);
  const safeLimit = Math.max(1, Math.min(limit, DEFAULT_QUERY_LIMIT));
  const totalCount = indices.length;
  const page = Array.from(indices.slice(safeOffset, safeOffset + safeLimit));
  const nextOffset = safeOffset + page.length;
  return {
    indices: page,
    count: page.length,
    total_count: totalCount,
    truncated: nextOffset < totalCount,
    next_offset: nextOffset < totalCount ? nextOffset : null,
  };
}
