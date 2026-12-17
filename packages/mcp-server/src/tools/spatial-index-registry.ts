import type { QuadtreeHandle } from "@vizcrush/spatial";
import type { OctreeHandle } from "@vizcrush/spatial3d";
import { BoundedIndexStore, configuredIndexLimit } from "./bounded-index-store.js";
import { ToolError } from "./errors.js";

const SAMPLE_POINTS = 10;

export interface SpatialIndex2dEntry {
  /** The first few input points, kept for the resource preview only. */
  sample: Array<{ x: number; y: number }>;
  handle: QuadtreeHandle;
}

export interface SpatialIndex3dEntry {
  handle: OctreeHandle;
}

export type SpatialDimension = "2d" | "3d";

/**
 * Approximate retained bytes of an index: the handle keeps the f64 coordinates
 * plus a u32 ordering and tree nodes, budgeted here as one further u32 per
 * point. An estimate for eviction, not a measurement.
 */
function approxIndexBytes(pointCount: number, dimensions: number): number {
  return pointCount * (dimensions * 8 + 8);
}

export function sample2d(x: ArrayLike<number>, y: ArrayLike<number>) {
  return Array.from({ length: Math.min(SAMPLE_POINTS, x.length) }, (_, i) => ({
    x: x[i],
    y: y[i],
  }));
}

export function indexNotFound(id: string, dimension: SpatialDimension): ToolError {
  const build = dimension === "2d" ? "vizcrush_build_index" : "vizcrush_build_index_3d";
  const resource = dimension === "2d" ? "vizcrush://indexes" : "vizcrush://indexes3d";
  return new ToolError(
    "ERR_INDEX_NOT_FOUND",
    `No ${dimension} index '${id}' is stored.`,
    `It was never built, was deleted, or was evicted. Rebuild it with ${build}; ` +
      `the ${resource} resource lists what is stored.`,
  );
}

/** Owns the independent 2D and 3D index namespaces for one MCP server. */
export class SpatialIndexRegistry {
  readonly #indexes2d: BoundedIndexStore<SpatialIndex2dEntry>;
  readonly #indexes3d: BoundedIndexStore<SpatialIndex3dEntry>;
  #counter2d = 0;
  #counter3d = 0;

  constructor(limit = configuredIndexLimit()) {
    this.#indexes2d = new BoundedIndexStore(limit, {
      sizeOf: (entry) => approxIndexBytes(entry.handle.pointCount, 2),
    });
    this.#indexes3d = new BoundedIndexStore(limit, {
      sizeOf: (entry) => approxIndexBytes(entry.handle.pointCount, 3),
    });
  }

  nextId(dimension: SpatialDimension): string {
    return dimension === "2d" ? `idx_${this.#counter2d++}` : `oct_${this.#counter3d++}`;
  }

  set2d(id: string, entry: SpatialIndex2dEntry) {
    return this.#indexes2d.set(id, entry);
  }

  set3d(id: string, entry: SpatialIndex3dEntry) {
    return this.#indexes3d.set(id, entry);
  }

  get2d(id: string): SpatialIndex2dEntry | undefined {
    return this.#indexes2d.get(id);
  }

  get3d(id: string): SpatialIndex3dEntry | undefined {
    return this.#indexes3d.get(id);
  }

  delete(id: string, dimension: SpatialDimension): boolean {
    return dimension === "2d" ? this.#indexes2d.delete(id) : this.#indexes3d.delete(id);
  }

  usage(dimension: SpatialDimension) {
    return this.#store(dimension).usage();
  }

  list(dimension: SpatialDimension) {
    const store = this.#store(dimension);
    return store.entries().map(([id, entry]) => ({
      index_id: id,
      point_count: entry.handle.pointCount,
      bounds: entry.handle.bounds,
      approx_bytes: store.bytesOf(id),
    }));
  }

  /** Throws `ERR_INDEX_NOT_FOUND` when `id` is not stored. */
  detail(id: string, dimension: SpatialDimension) {
    const store = this.#store(dimension);
    const entry = store.get(id);
    if (!entry) throw indexNotFound(id, dimension);
    return {
      index_id: id,
      point_count: entry.handle.pointCount,
      bounds: entry.handle.bounds,
      approx_bytes: store.bytesOf(id),
      // Only 2D entries keep a preview of their input points.
      ...("sample" in entry
        ? { sample_points: entry.sample.map((point, index) => ({ index, ...point })) }
        : {}),
    };
  }

  #store(
    dimension: SpatialDimension,
  ): BoundedIndexStore<SpatialIndex2dEntry> | BoundedIndexStore<SpatialIndex3dEntry> {
    return dimension === "2d" ? this.#indexes2d : this.#indexes3d;
  }
}
