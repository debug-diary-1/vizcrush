import { afterEach, describe, expect, test } from "vite-plus/test";
import { BoundedIndexStore, paginateIndices } from "./bounded-index-store.js";

afterEach(() => {
  delete process.env.VIZCRUSH_MAX_STORED_INDEXES;
});

describe("BoundedIndexStore", () => {
  test("evicts the least recently used entry at the configured limit", () => {
    process.env.VIZCRUSH_MAX_STORED_INDEXES = "2";
    const store = new BoundedIndexStore<number>();
    store.set("old", 1);
    store.set("recent", 2);
    expect(store.get("old")).toBe(1);

    store.set("new", 3);

    expect(store.get("recent")).toBeUndefined();
    expect(store.get("old")).toBe(1);
    expect(store.get("new")).toBe(3);
  });

  test("evicts least recently used entries to stay inside the byte budget", () => {
    const store = new BoundedIndexStore<number>(10, { sizeOf: (bytes) => bytes, maxBytes: 100 });
    store.set("a", 40);
    store.set("b", 40);
    store.get("a");

    expect(store.set("c", 40)).toEqual({ evicted: ["b"], bytes: 40 });
    expect(store.usage()).toMatchObject({ entries: 2, approx_bytes: 80, max_bytes: 100 });
  });

  test("replacing an entry releases its previous bytes", () => {
    const store = new BoundedIndexStore<number>(10, { sizeOf: (bytes) => bytes, maxBytes: 100 });
    store.set("a", 90);

    expect(store.set("a", 60).evicted).toEqual([]);
    expect(store.usage().approx_bytes).toBe(60);
  });

  test("rejects a single entry larger than the whole budget", () => {
    const store = new BoundedIndexStore<number>(10, { sizeOf: (bytes) => bytes, maxBytes: 100 });
    store.set("keep", 10);

    expect(() => store.set("huge", 101)).toThrow(
      expect.objectContaining({ code: "ERR_INDEX_TOO_LARGE" }),
    );
    expect(store.get("keep")).toBe(10);
  });

  test("drops entries idle past the TTL and keeps touched ones", () => {
    let now = 0;
    const store = new BoundedIndexStore<number>(10, { ttlMs: 100, now: () => now });
    store.set("idle", 1);
    store.set("touched", 2);

    now = 80;
    store.get("touched");
    now = 150;

    expect(store.get("idle")).toBeUndefined();
    expect(store.get("touched")).toBe(2);
  });

  test("paginates typed-array results before converting them to JSON arrays", () => {
    expect(paginateIndices(new Uint32Array([0, 1, 2, 3]), 1, 2)).toEqual({
      indices: [1, 2],
      count: 2,
      total_count: 4,
      truncated: true,
      next_offset: 3,
    });
  });
});
