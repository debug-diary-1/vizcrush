import { describe, expect, test } from "vite-plus/test";
import * as fc from "fast-check";
import {
  TimeSeriesSession,
  type TimeSeriesSessionOptions,
  type ViewportRequest,
  type ViewportResult,
} from "./session.js";
import { RingMinMaxIndex } from "./session-index.js";
import { TimeSeriesWorkerClient, type TimeSeriesWorkerTransport } from "./worker-client.js";
import { installTimeSeriesWorkerHost, type TimeSeriesWorkerHostScope } from "./worker-host.js";

interface Point {
  x: number;
  y: number;
}

interface Reference {
  /** Null when the contract leaves the viewport to the unindexed path. */
  indexed: { x: number[]; y: number[] } | null;
  visiblePoints: number;
  selectedPoints: number;
  edgeNeighborPoints: number;
}

/**
 * The contract, written without any search or index: every point is assigned
 * to a column by walking the column edges, and every column is reduced by
 * reading all of its points. `resumeEdges` starts each point's walk at the
 * previous point's column instead of the first, which finds the same column
 * because x never decreases; the large cases use it to stay quick.
 */
function reference(
  retained: readonly Point[],
  xMin: number,
  xMax: number,
  pointBudget: number,
  resumeEdges = false,
): Reference {
  const visible: number[] = [];
  let before = 0;
  for (let index = 0; index < retained.length; index += 1) {
    const { x } = retained[index];
    if (x < xMin) before += 1;
    else if (x <= xMax) visible.push(index);
  }
  const hasLeft = before > 0;
  const hasRight = before + visible.length < retained.length;
  const edgeNeighborPoints = (hasLeft ? 1 : 0) + (hasRight ? 1 : 0);
  const selectedPoints = visible.length + edgeNeighborPoints;
  const columns = Math.floor((pointBudget - edgeNeighborPoints) / 4);
  const summary = { visiblePoints: visible.length, selectedPoints, edgeNeighborPoints };
  if (selectedPoints <= pointBudget || columns < 1) return { indexed: null, ...summary };

  const edges: number[] = [];
  for (let j = 0; j <= columns; j += 1) edges.push(xMin + j * ((xMax - xMin) / columns));
  const members: number[][] = Array.from({ length: columns }, () => []);
  let previous = 0;
  for (const index of visible) {
    const { x } = retained[index];
    // The last column takes every point no earlier column claims.
    let column = columns - 1;
    for (let j = resumeEdges ? previous : 0; j < columns - 1; j += 1) {
      if (edges[j] <= x && x < edges[j + 1]) {
        column = j;
        break;
      }
    }
    members[column].push(index);
    previous = column;
  }

  const chosen: number[] = [];
  if (hasLeft) chosen.push(before - 1);
  for (const column of members) {
    if (column.length === 0) continue;
    let min = column[0];
    let max = column[0];
    for (const index of column) {
      if (retained[index].y < retained[min].y) min = index;
      if (retained[index].y > retained[max].y) max = index;
    }
    const picked = new Set([column[0], min, max, column[column.length - 1]]);
    chosen.push(...[...picked].sort((a, b) => a - b));
  }
  if (hasRight) chosen.push(before + visible.length);
  return {
    indexed: {
      x: chosen.map((index) => retained[index].x),
      y: chosen.map((index) => retained[index].y),
    },
    ...summary,
  };
}

/** An indexed session, the same session without an index, and a plain model. */
class Trio {
  readonly indexed: TimeSeriesSession;
  readonly plain: TimeSeriesSession;
  readonly capacity: number;
  retained: Point[] = [];
  /** Set for large cases; see `reference`. */
  resumeEdges = false;

  constructor(options: TimeSeriesSessionOptions, index: TimeSeriesSessionOptions["index"] = true) {
    this.capacity = options.capacity;
    this.indexed = new TimeSeriesSession({ ...options, index });
    this.plain = new TimeSeriesSession(options);
  }

  load(x: Float64Array, y: Float64Array): void {
    this.indexed.load(x, y);
    this.plain.load(x, y);
    this.retained = [];
    this.#remember(x, y);
  }

  append(x: Float64Array, y: Float64Array): void {
    this.indexed.append(x, y);
    this.plain.append(x, y);
    this.#remember(x, y);
  }

  get newestX(): number {
    return this.retained.length === 0 ? 0 : this.retained[this.retained.length - 1].x;
  }

  /** View all three and assert the indexed session honours the contract. */
  async check(request: ViewportRequest): Promise<ViewportResult> {
    const result = await this.indexed.view(request, { backend: "js" });
    const plain = await this.plain.view(request, { backend: "js" });
    const expected = reference(
      this.retained,
      request.xMin,
      request.xMax,
      plain.pointBudget,
      this.resumeEdges,
    );

    expect(result.pointBudget).toBe(plain.pointBudget);
    expect(result.sourceRevision).toBe(plain.sourceRevision);
    expect(result.x.length).toBeLessThanOrEqual(result.pointBudget);
    expect(result.y).toHaveLength(result.x.length);
    expect(result.outputBytes).toBe(result.x.byteLength + result.y.byteLength);
    expect(result.x.buffer.byteLength).toBe(result.x.byteLength);
    expect(result.y.buffer.byteLength).toBe(result.y.byteLength);

    if (expected.indexed === null || plain.pointBudget === 0) {
      expect(result).toEqual(plain);
      expect(result.reason).not.toBe("index");
    } else {
      expect(Array.from(result.x)).toEqual(expected.indexed.x);
      expect(Array.from(result.y)).toEqual(expected.indexed.y);
      expect(result).toMatchObject({
        visiblePoints: expected.visiblePoints,
        selectedPoints: expected.selectedPoints,
        edgeNeighborPoints: expected.edgeNeighborPoints,
        requestedBackend: "js",
        backend: "js",
        reason: "index",
      });
    }
    return result;
  }

  #remember(x: Float64Array, y: Float64Array): void {
    for (let index = 0; index < x.length; index += 1) {
      this.retained.push({ x: x[index], y: y[index] });
    }
    if (this.retained.length > this.capacity) {
      this.retained.splice(0, this.retained.length - this.capacity);
    }
  }
}

function series(length: number, start = 0): { x: Float64Array; y: Float64Array } {
  const x = new Float64Array(length);
  const y = new Float64Array(length);
  for (let index = 0; index < length; index += 1) {
    x[index] = start + index;
    y[index] = (start + index) * 10;
  }
  return { x, y };
}

/** Deterministic generator so the larger cases replay exactly. */
function randomSource(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 4_294_967_296;
  };
}

function randomWalk(
  random: () => number,
  length: number,
  startX: number,
  stepX: () => number,
): { x: Float64Array; y: Float64Array } {
  const x = new Float64Array(length);
  const y = new Float64Array(length);
  let currentX = startX;
  let currentY = 0;
  for (let index = 0; index < length; index += 1) {
    currentX += stepX();
    currentY += Math.round((random() - 0.5) * 8);
    x[index] = currentX;
    y[index] = currentY;
  }
  return { x, y };
}

const batchArbitrary = fc.array(
  fc.record({
    // Zero steps make duplicate timestamps; the small y range makes ties.
    step: fc.constantFrom(0, 0, 0.5, 1, 1, 3),
    y: fc.constantFrom(-3, -2, -1, -0, 0, 1, 2, 3),
  }),
  { maxLength: 70 },
);

const operationArbitrary = fc.record({
  kind: fc.constantFrom("append", "append", "append", "load"),
  batch: batchArbitrary,
  views: fc.array(
    fc.record({
      // Positions are fractions of the retained x range, stretched past both ends.
      from: fc.double({ min: -0.3, max: 1.3, noNaN: true }),
      span: fc.double({ min: 0, max: 1.4, noNaN: true }),
      snap: fc.boolean(),
      budget: fc.integer({ min: 1, max: 48 }),
    }),
    { minLength: 1, maxLength: 4 },
  ),
});

describe("TimeSeriesSession with index", () => {
  test("is off by default and leaves state and results unchanged", async () => {
    const session = new TimeSeriesSession({ capacity: 100, maxOutputPoints: 8 });
    const input = series(100);
    const state = session.load(input.x, input.y);
    expect(state.bufferBytes).not.toHaveProperty("indexCapacityBytes");
    expect(state.bufferBytes.scratchCapacityBytes).toBe(1600);

    const explicit = new TimeSeriesSession({ capacity: 100, maxOutputPoints: 8, index: false });
    explicit.load(input.x, input.y);
    expect(explicit.state).toEqual(state);
    const request = { xMin: 10, xMax: 90, widthCssPixels: 8 };
    const result = await session.view(request, { backend: "js" });
    expect(result.reason).toBe("explicit-js");
    expect(await explicit.view(request, { backend: "js" })).toEqual(result);
  });

  test("validates the index option", () => {
    const base = { capacity: 10, maxOutputPoints: 10 };
    expect(() => new TimeSeriesSession({ ...base, index: "yes" as never })).toThrow(TypeError);
    expect(() => new TimeSeriesSession({ ...base, index: null as never })).toThrow(/index/);
    expect(() => new TimeSeriesSession({ ...base, index: 1 as never })).toThrow(/index/);
    expect(() => new TimeSeriesSession({ ...base, index: { blockSize: 0 } })).toThrow(
      /index.blockSize/,
    );
    expect(() => new TimeSeriesSession({ ...base, index: { blockSize: 2.5 } })).toThrow(RangeError);
    expect(() => new TimeSeriesSession({ ...base, index: {} })).not.toThrow();
    expect(() => new TimeSeriesSession({ ...base, index: { blockSize: 1 } })).not.toThrow();
    expect(() => new TimeSeriesSession({ ...base, index: { blockSize: 100_000 } })).not.toThrow();
  });

  test("returns first, minimum, maximum and last of each column with true x", async () => {
    const session = new TimeSeriesSession({ capacity: 16, maxOutputPoints: 8, index: true });
    session.load(
      new Float64Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
      new Float64Array([5, 9, 1, 4, 4, 4, 4, 4, 2, 7, 7, 0]),
    );
    // Budget 8 with no neighbours: two columns, [0, 5.5) and [5.5, 11].
    const result = await session.view({ xMin: 0, xMax: 11, widthCssPixels: 8 });
    expect(Array.from(result.x)).toEqual([0, 1, 2, 5, 6, 9, 11]);
    expect(Array.from(result.y)).toEqual([5, 9, 1, 4, 4, 7, 0]);
    expect(result).toMatchObject({
      pointBudget: 8,
      visiblePoints: 12,
      selectedPoints: 12,
      edgeNeighborPoints: 0,
      requestedBackend: "auto",
      backend: "js",
      reason: "index",
      sourceRevision: 1,
      outputBytes: 112,
    });
  });

  test("places edge neighbours around the columns and inside the budget", async () => {
    const trio = new Trio({ capacity: 64, maxOutputPoints: 10 });
    const input = series(40);
    trio.load(input.x, input.y);
    // Two neighbours leave room for floor((10 - 2) / 4) = 2 columns.
    const result = await trio.check({ xMin: 5, xMax: 30, widthCssPixels: 10 });
    expect(Array.from(result.x)).toEqual([4, 5, 17, 18, 30, 31]);
    expect(result).toMatchObject({ visiblePoints: 26, edgeNeighborPoints: 2, selectedPoints: 28 });

    // One neighbour: floor((7 - 1) / 4) = 1 column.
    const trailing = new Trio({ capacity: 64, maxOutputPoints: 7 });
    trailing.load(input.x, input.y);
    const tail = await trailing.check({ xMin: 20, xMax: 100, widthCssPixels: 7 });
    expect(Array.from(tail.x)).toEqual([19, 20, 39]);
    expect(tail.edgeNeighborPoints).toBe(1);
  });

  test("the first index wins ties for minimum and maximum", async () => {
    const trio = new Trio({ capacity: 40, maxOutputPoints: 4 }, { blockSize: 4 });
    const x = Float64Array.from({ length: 40 }, (_, index) => index);
    const y = Float64Array.from({ length: 40 }, (_, index) => [3, 0, 7, 7, 0, 3][index % 6]);
    trio.load(x, y);
    const result = await trio.check({ xMin: 0, xMax: 39, widthCssPixels: 4 });
    expect(Array.from(result.x)).toEqual([0, 1, 2, 39]);
    expect(Array.from(result.y)).toEqual([3, 0, 7, 7]);

    // Negative zero and zero compare equal, so the earlier one is the extreme.
    const zeros = new Trio({ capacity: 12, maxOutputPoints: 4 }, { blockSize: 2 });
    zeros.load(
      Float64Array.from({ length: 12 }, (_, index) => index),
      new Float64Array([1, 0, -0, 0, 1, 1, 1, -0, 0, 1, 1, 1]),
    );
    const flat = await zeros.check({ xMin: 0, xMax: 11, widthCssPixels: 4 });
    expect(Array.from(flat.x)).toEqual([0, 1, 11]);
    expect(Object.is(flat.y[1], 0)).toBe(true);
  });

  test("puts every point in the last column when xMin equals xMax", async () => {
    const trio = new Trio({ capacity: 32, maxOutputPoints: 9 }, { blockSize: 4 });
    trio.load(
      new Float64Array([1, ...Array.from({ length: 20 }, () => 5), 8]),
      new Float64Array([0, ...Array.from({ length: 20 }, (_, index) => (index * 7) % 11), 0]),
    );
    const result = await trio.check({ xMin: 5, xMax: 5, widthCssPixels: 9 });
    expect(Array.from(result.x)).toEqual([1, 5, 5, 5, 8]);
    expect(Array.from(result.y)).toEqual([0, 0, 10, 1, 0]);
  });

  test("keeps columns exact when x is large and the viewport is fractional", async () => {
    const random = randomSource(11);
    const trio = new Trio({ capacity: 4_000, maxOutputPoints: 400 }, { blockSize: 16 });
    const input = randomWalk(random, 4_000, 1_700_000_000_000, () => 100);
    trio.load(input.x, input.y);
    for (let round = 0; round < 60; round += 1) {
      const xMin = 1_700_000_000_000 + random() * 300_000;
      const xMax = xMin + random() * 150_000 + 0.1;
      await trio.check({ xMin, xMax, widthCssPixels: 1 + Math.floor(random() * 399) });
    }
  });

  test("matches the reference on a wrapped ring with the default block size", async () => {
    const random = randomSource(7);
    const capacity = 20_000;
    const trio = new Trio({ capacity, maxOutputPoints: 8_000, pointsPerPixel: 4 });
    const stepX = (): number => (random() < 0.1 ? 0 : random() * 2);
    const initial = randomWalk(random, 17_000, 0, stepX);
    trio.load(initial.x, initial.y);
    for (const batchLength of [2_500, 4_999, 1, 63, 64, 65, 9_000]) {
      const batch = randomWalk(random, batchLength, trio.newestX, stepX);
      trio.append(batch.x, batch.y);
      const oldest = trio.retained[0].x;
      const range = trio.newestX - oldest;
      for (let round = 0; round < 12; round += 1) {
        const xMin = oldest + (random() * 1.2 - 0.1) * range;
        const xMax = xMin + random() ** 2 * range;
        await trio.check({ xMin, xMax, widthCssPixels: 1 + Math.floor(random() * 2_000) });
      }
      const whole = await trio.check({ xMin: oldest, xMax: trio.newestX, widthCssPixels: 2_000 });
      expect(whole.reason).toBe("index");
      expect(whole.visiblePoints).toBe(trio.retained.length);
    }
    expect(trio.retained).toHaveLength(capacity);
  });

  test("matches the reference when columns span many index blocks", async () => {
    const random = randomSource(23);
    let walk = 0;
    const shapes: Record<string, (position: number) => number> = {
      "coarse walk": () => {
        walk += random() - 0.5;
        return Math.round(walk * 2);
      },
      rising: (position) => position,
      falling: (position) => -position,
      plateaus: (position) => Math.floor(position / 1_000),
      "falling plateaus": (position) => -Math.floor(position / 777),
      sawtooth: (position) => position % 97,
      constant: () => 5,
      alternating: (position) => position % 2,
      "noisy trend": (position) => Math.sin(position / 9_000) * 50 + Math.round(random() * 4),
    };
    for (const [name, shape] of Object.entries(shapes)) {
      // The capacity is no multiple of the block size and the ring ends up
      // starting mid-block, so every level of the index has a short last node.
      const capacity = 60_001;
      const trio = new Trio({ capacity, maxOutputPoints: 400 });
      trio.resumeEdges = true;
      let position = 0;
      let currentX = 0;
      const bursty = name === "coarse walk";
      const feed = (length: number): { x: Float64Array; y: Float64Array } => {
        const x = new Float64Array(length);
        const y = new Float64Array(length);
        for (let index = 0; index < length; index += 1) {
          currentX += bursty && random() < 0.01 ? 400 * random() : 1;
          x[index] = currentX;
          y[index] = shape(position);
          position += 1;
        }
        return { x, y };
      };
      const initial = feed(45_000);
      trio.load(initial.x, initial.y);
      const wrap = feed(20_011);
      trio.append(wrap.x, wrap.y);

      const oldest = trio.retained[0].x;
      const range = trio.newestX - oldest;
      const whole = await trio.check({ xMin: oldest, xMax: trio.newestX, widthCssPixels: 400 });
      expect(whole.reason, name).toBe("index");
      expect(whole.visiblePoints, name).toBe(capacity);
      for (let round = 0; round < 24; round += 1) {
        const xMin = oldest + (random() * 1.1 - 0.05) * range;
        const xMax = xMin + (0.2 + random() * 0.8) * range;
        const widthCssPixels = 4 + Math.floor(random() ** 2 * 397);
        await trio.check({ xMin, xMax, widthCssPixels });
      }
    }
  });

  test("stays correct when a smaller load leaves stale slots behind", async () => {
    const trio = new Trio({ capacity: 50, maxOutputPoints: 8 }, { blockSize: 4 });
    const big = series(50);
    big.y.fill(-1_000);
    trio.load(big.x, big.y);
    trio.load(new Float64Array([0, 1, 2]), new Float64Array([5, 6, 7]));
    await trio.check({ xMin: 0, xMax: 2, widthCssPixels: 8 });

    const more = series(30, 3);
    trio.append(more.x, more.y);
    const result = await trio.check({ xMin: 0, xMax: 40, widthCssPixels: 8 });
    expect(result.reason).toBe("index");
    expect(Math.min(...result.y)).toBe(5);

    // Wrap once, then again, so old and new values share blocks.
    for (let round = 0; round < 6; round += 1) {
      const next = series(17, trio.newestX + 1);
      trio.append(next.x, next.y);
      await trio.check({ xMin: trio.retained[0].x, xMax: trio.newestX, widthCssPixels: 8 });
      await trio.check({ xMin: trio.newestX - 20, xMax: trio.newestX - 3, widthCssPixels: 4 });
    }
  });

  test("replaces the whole ring on a batch of at least the capacity", async () => {
    const trio = new Trio(
      { capacity: 30, maxOutputPoints: 8, maxIngestionBatchPoints: 60 },
      { blockSize: 8 },
    );
    const first = series(20);
    trio.load(first.x, first.y);
    const wrap = series(15, 20);
    trio.append(wrap.x, wrap.y);
    const flood = Float64Array.from({ length: 45 }, (_, index) => 100 + index);
    trio.append(
      flood,
      flood.map((value) => (value % 7) - 3),
    );
    const result = await trio.check({ xMin: 0, xMax: 1_000, widthCssPixels: 8 });
    expect(result.visiblePoints).toBe(30);
    expect(result.x[0]).toBe(115);
  });

  test("any load, append and viewport sequence matches the reference", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 48 }),
        fc.constantFrom(1, 2, 3, 4, 5, 8, 64),
        fc.array(operationArbitrary, { minLength: 1, maxLength: 8 }),
        async (capacity, blockSize, operations) => {
          const trio = new Trio(
            { capacity, maxOutputPoints: 1_000, maxIngestionBatchPoints: 100 },
            { blockSize },
          );
          for (const operation of operations) {
            let current = operation.kind === "load" ? 1_000 : trio.newestX;
            const x = new Float64Array(operation.batch.length);
            const y = new Float64Array(operation.batch.length);
            operation.batch.forEach((point, index) => {
              current += point.step;
              x[index] = current;
              y[index] = point.y;
            });
            if (operation.kind === "load") trio.load(x, y);
            else trio.append(x, y);

            const oldest = trio.retained.length === 0 ? 0 : trio.retained[0].x;
            const range = trio.newestX - oldest || 1;
            for (const view of operation.views) {
              let xMin = oldest + view.from * range;
              let xMax = xMin + view.span * range;
              if (view.snap) {
                // Land exactly on retained timestamps to hit the inclusive edges.
                xMin = Math.round(xMin * 2) / 2;
                xMax = Math.max(xMin, Math.round(xMax * 2) / 2);
              }
              await trio.check({ xMin, xMax, widthCssPixels: view.budget });
            }
          }
        },
      ),
      { numRuns: 400 },
    );
  });

  test("column boundaries survive uneven spacing and long runs of duplicates", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            // Mostly tiny steps with rare jumps, so interpolated guesses miss.
            step: fc.oneof(
              { weight: 6, arbitrary: fc.constant(0) },
              { weight: 6, arbitrary: fc.double({ min: 0, max: 1e-3, noNaN: true }) },
              { weight: 1, arbitrary: fc.double({ min: 0, max: 1e6, noNaN: true }) },
            ),
            y: fc.integer({ min: -2, max: 2 }),
          }),
          { minLength: 30, maxLength: 300 },
        ),
        fc.integer({ min: 0, max: 299 }),
        fc.integer({ min: 4, max: 60 }),
        fc.constantFrom(1, 4, 64),
        async (points, rotation, budget, blockSize) => {
          const capacity = points.length;
          const trio = new Trio({ capacity, maxOutputPoints: 1_000 }, { blockSize });
          const x = new Float64Array(points.length);
          const y = new Float64Array(points.length);
          let current = -5e5;
          points.forEach((point, index) => {
            current += point.step;
            x[index] = current;
            y[index] = point.y;
          });
          // Feed the head again after the tail so the ring starts mid-array.
          const split = rotation % points.length;
          trio.load(x.subarray(0, split), y.subarray(0, split));
          trio.append(x.subarray(split), y.subarray(split));
          const shifted = x.subarray(0, split).map((value) => value - x[0] + current);
          trio.append(shifted, y.subarray(0, split));

          const oldest = trio.retained[0].x;
          await trio.check({ xMin: oldest, xMax: trio.newestX, widthCssPixels: budget });
          await trio.check({ xMin: oldest - 1, xMax: trio.newestX + 1, widthCssPixels: budget });
          const inner = trio.retained[Math.floor(capacity / 3)].x;
          await trio.check({ xMin: inner, xMax: trio.newestX, widthCssPixels: budget });
          await trio.check({ xMin: oldest, xMax: inner, widthCssPixels: budget });
        },
      ),
      { numRuns: 300 },
    );
  });

  test("many columns over short blocks on a wrapped ring match the reference", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 500, max: 900 }),
        fc.constantFrom(1, 2, 4),
        fc.integer({ min: 0, max: 899 }),
        // Whole steps keep column edges on timestamps; runs of zeros repeat
        // one timestamp across several blocks.
        fc.array(fc.constantFrom(0, 0, 0, 0, 1, 1, 2, 7), { minLength: 40, maxLength: 40 }),
        fc.integer({ min: 140, max: 400 }),
        fc.integer({ min: 1, max: 5 }),
        async (capacity, blockSize, rotation, steps, budget, stretch) => {
          const trio = new Trio(
            { capacity, maxOutputPoints: 1_000, maxIngestionBatchPoints: capacity },
            { blockSize },
          );
          const x = new Float64Array(capacity);
          const y = new Float64Array(capacity);
          let current = 0;
          for (let index = 0; index < capacity; index += 1) {
            current += steps[(index * 7 + Math.floor(index / 40)) % steps.length];
            x[index] = current;
            y[index] = ((index * 37) % 11) - 5;
          }
          // Load part, then append the rest and some more, so the ring wraps.
          const split = rotation % capacity;
          trio.load(x.subarray(0, split), y.subarray(0, split));
          trio.append(x.subarray(split), y.subarray(split));
          const again = x.subarray(0, split).map((value) => value + current);
          trio.append(again, y.subarray(0, split));

          const oldest = trio.retained[0].x;
          const whole = await trio.check({
            xMin: oldest,
            xMax: trio.newestX,
            widthCssPixels: budget,
          });
          // A span that is a whole multiple of the column count puts every
          // edge on a whole number, and so on timestamps and block starts.
          const columns = Math.floor((budget - whole.edgeNeighborPoints) / 4);
          await trio.check({
            xMin: oldest,
            xMax: oldest + columns * stretch,
            widthCssPixels: budget,
          });
          const inner = trio.retained[Math.floor(capacity / 4)].x;
          await trio.check({
            xMin: inner,
            xMax: inner + (columns - 1) * stretch,
            widthCssPixels: budget,
          });
          await trio.check({ xMin: inner + 0.5, xMax: trio.newestX + 3, widthCssPixels: budget });
        },
      ),
      { numRuns: 150 },
    );
  });

  test("a span too wide for a double goes to the unindexed path", async () => {
    const options = { capacity: 400, maxOutputPoints: 20 };
    const indexed = new TimeSeriesSession({ ...options, index: { blockSize: 4 } });
    const plain = new TimeSeriesSession(options);
    const input = randomWalk(randomSource(11), 400, -1e308, () => 5e305);
    indexed.load(input.x, input.y);
    plain.load(input.x, input.y);

    // xMax - xMin is Infinity: there is no column width to speak of.
    const request = { xMin: -1.5e308, xMax: 1.5e308, widthCssPixels: 20 };
    const result = await indexed.view(request, { backend: "js" });
    expect(result).toEqual(await plain.view(request, { backend: "js" }));
    expect(result.reason).toBe("explicit-js");
    expect(result.x).toHaveLength(20);
    expect(result.visiblePoints).toBe(400);

    // The widest span that still has a width is answered by the index.
    const finite = await indexed.view(
      { xMin: -8e307, xMax: 8e307, widthCssPixels: 20 },
      { backend: "js" },
    );
    expect(finite.reason).toBe("index");
    expect(finite.x.length).toBeGreaterThan(4);
  });

  test("the index finds the first extremes of any slot range after any rewrite", () => {
    const random = randomSource(5);
    for (const [capacity, blockSize] of [
      [1, 1],
      [37, 1],
      [300, 2],
      [1_000, 4],
      [5_000, 64],
    ]) {
      const index = new RingMinMaxIndex(capacity, blockSize);
      const x = new Float64Array(capacity);
      const y = new Float64Array(capacity);
      for (let round = 0; round < 6; round += 1) {
        // Rewrite a stretch of slots, as an append does, then ask for ranges.
        const from = round === 0 ? 0 : Math.floor(random() * capacity);
        const to = round === 0 ? capacity : from + 1 + Math.floor(random() * (capacity - from));
        for (let slot = from; slot < to; slot += 1) {
          x[slot] = slot;
          y[slot] = Math.round((random() - 0.5) * 6);
        }
        index.update(x, y, from, to);
        expect(Array.from(index.firstX)).toEqual(
          Array.from({ length: Math.ceil(capacity / blockSize) }, (_, block) => block * blockSize),
        );
        for (let query = 0; query < 200; query += 1) {
          const low = Math.floor(random() * capacity);
          const high = low + 1 + Math.floor(random() * (capacity - low));
          let minSlot = low;
          let maxSlot = low;
          for (let slot = low + 1; slot < high; slot += 1) {
            if (y[slot] < y[minSlot]) minSlot = slot;
            if (y[slot] > y[maxSlot]) maxSlot = slot;
          }
          index.begin();
          index.scan(y, low, high);
          expect([index.minSlot, index.maxSlot]).toEqual([minSlot, maxSlot]);
          expect([index.minValue, index.maxValue]).toEqual([y[minSlot], y[maxSlot]]);
        }
      }
    }
  });

  test("accounts for the index and reserves scratch only when it is needed", async () => {
    const options = { capacity: 1_000_000, maxOutputPoints: 8_000, maxIngestionBatchPoints: 100 };
    const session = new TimeSeriesSession({ ...options, index: true });
    const bytes = session.state.bufferBytes;
    expect(bytes.scratchCapacityBytes).toBe(0);
    expect(bytes.indexCapacityBytes).toBeGreaterThan(0);
    // Default blocks of 64: about one and a third bytes per point.
    expect(bytes.indexCapacityBytes!).toBeGreaterThan(options.capacity * 1.3);
    expect(bytes.indexCapacityBytes!).toBeLessThan(options.capacity * 1.35);
    expect(bytes.totalAccountedCapacityBytes).toBe(
      bytes.sourceCapacityBytes +
        bytes.scratchCapacityBytes +
        bytes.indexCapacityBytes! +
        bytes.pendingAppendCapacityBytes +
        bytes.outputCapacityBytes,
    );
    const plain = new TimeSeriesSession(options).state.bufferBytes;
    expect(bytes.totalAccountedCapacityBytes).toBeLessThan(plain.totalAccountedCapacityBytes);

    const input = series(1_000);
    session.load(input.x, input.y);
    await session.view({ xMin: 0, xMax: 999, widthCssPixels: 2_000 });
    await session.view({ xMin: 100, xMax: 900, widthCssPixels: 20 });
    expect(session.state.bufferBytes.scratchCapacityBytes).toBe(0);

    // Two neighbours and a budget of five leave no room for a column.
    const tiny = await session.view({ xMin: 100, xMax: 900, widthCssPixels: 5 });
    expect(tiny.reason).not.toBe("index");
    expect(tiny.x).toHaveLength(5);
    const after = session.state.bufferBytes;
    expect(after.scratchCapacityBytes).toBe(options.capacity * 16);
    expect(after.totalAccountedCapacityBytes).toBe(
      bytes.totalAccountedCapacityBytes + options.capacity * 16,
    );

    const fine = new TimeSeriesSession({ ...options, index: { blockSize: 16 } });
    expect(fine.state.bufferBytes.indexCapacityBytes!).toBeGreaterThan(
      bytes.indexCapacityBytes! * 3.9,
    );
    // Block sizes round up to a power of two.
    const rounded = new TimeSeriesSession({ ...options, index: { blockSize: 33 } });
    expect(rounded.state.bufferBytes.indexCapacityBytes).toBe(bytes.indexCapacityBytes);
  });

  test("validates configuration and requests exactly as without the index", async () => {
    expect(() => new TimeSeriesSession({ capacity: 0, maxOutputPoints: 10, index: true })).toThrow(
      /capacity/,
    );
    const session = new TimeSeriesSession({ capacity: 10, maxOutputPoints: 10, index: true });
    const input = series(6);
    session.load(input.x, input.y);
    await expect(session.view({ xMin: 2, xMax: 1, widthCssPixels: 10 })).rejects.toThrow(/xMin/);
    await expect(session.view({ xMin: 0, xMax: NaN, widthCssPixels: 10 })).rejects.toThrow(/xMax/);
    await expect(session.view({ xMin: 0, xMax: 1, widthCssPixels: -1 })).rejects.toThrow(
      /widthCssPixels/,
    );
    await expect(
      session.view({ xMin: 0, xMax: 1, widthCssPixels: 1, devicePixelRatio: 0 }),
    ).rejects.toThrow(/devicePixelRatio/);
    await expect(session.view(null as never)).rejects.toThrow(/viewport request/);
  });

  test("rejects invalid loads and appends without touching data or index", async () => {
    const trio = new Trio(
      { capacity: 12, maxOutputPoints: 4, maxIngestionBatchPoints: 8 },
      { blockSize: 2 },
    );
    const input = series(10);
    trio.load(input.x, input.y);
    const { indexed } = trio;
    expect(() => indexed.append(new Float64Array([10, 9]), new Float64Array([-99, -99]))).toThrow(
      /nondecreasing/,
    );
    expect(() => indexed.append(new Float64Array(9).fill(20), new Float64Array(9))).toThrow(
      /maxIngestionBatchPoints/,
    );
    expect(() => indexed.append(new Float64Array([1]), new Float64Array([-99]))).toThrow(
      /last retained timestamp/,
    );
    expect(() => indexed.append(new Float64Array([10]), new Float64Array([NaN]))).toThrow(/finite/);
    expect(() => indexed.load(new Float64Array([0, 2, 1]), new Float64Array([-99, 0, 0]))).toThrow(
      /nondecreasing/,
    );
    expect(() => indexed.load(new Float64Array([0, 1]), new Float64Array([0]))).toThrow(
      /equal lengths/,
    );
    expect(indexed.state.sourceRevision).toBe(1);
    const result = await trio.check({ xMin: 0, xMax: 9, widthCssPixels: 4 });
    expect(Array.from(result.x)).toEqual([0, 9]);
  });

  test("returns empty and all-points results exactly as without the index", async () => {
    const trio = new Trio({ capacity: 5, maxOutputPoints: 10, maxIngestionBatchPoints: 3 });
    expect((await trio.check({ xMin: 0, xMax: 10, widthCssPixels: 10 })).x).toHaveLength(0);

    const initial = series(4);
    trio.load(initial.x, initial.y);
    trio.append(new Float64Array([4, 5]), new Float64Array([40, 50]));
    trio.append(new Float64Array([5, 6, 7]), new Float64Array([51, 60, 70]));
    const all = await trio.check({ xMin: -1, xMax: 10, widthCssPixels: 10 });
    expect(Array.from(all.x)).toEqual([4, 5, 5, 6, 7]);
    expect(Array.from(all.y)).toEqual([40, 50, 51, 60, 70]);
    expect(all).toMatchObject({ backend: null, reason: "no-kernel" });

    const zero = await trio.check({ xMin: 0, xMax: 10, widthCssPixels: 0 });
    expect(zero).toMatchObject({ pointBudget: 0, backend: null, reason: "no-kernel" });
    expect(zero.x).toHaveLength(0);

    // A range between retained points keeps only its two neighbours.
    const gap = await trio.check({ xMin: 5.25, xMax: 5.75, widthCssPixels: 10 });
    expect(Array.from(gap.x)).toEqual([5, 6]);
    expect(gap).toMatchObject({ visiblePoints: 0, edgeNeighborPoints: 2, selectedPoints: 2 });

    const evicted = await trio.check({ xMin: 0, xMax: 3, widthCssPixels: 10 });
    expect(Array.from(evicted.x)).toEqual([4]);
    expect(evicted).toMatchObject({ visiblePoints: 0, edgeNeighborPoints: 1 });
    const future = await trio.check({ xMin: 100, xMax: 200, widthCssPixels: 10 });
    expect(Array.from(future.x)).toEqual([7]);
  });

  test("selects inclusive viewports, duplicates and tiny budgets as without the index", async () => {
    const trio = new Trio({ capacity: 10, maxOutputPoints: 10 });
    const input = series(6);
    trio.load(input.x, input.y);
    const inclusive = await trio.check({ xMin: 2, xMax: 3, widthCssPixels: 10 });
    expect(Array.from(inclusive.x)).toEqual([1, 2, 3, 4]);
    expect(inclusive).toMatchObject({ visiblePoints: 2, edgeNeighborPoints: 2, selectedPoints: 4 });

    trio.load(new Float64Array([0, 1, 1, 1, 2]), new Float64Array([0, 10, 11, 12, 20]));
    const duplicates = await trio.check({ xMin: 1, xMax: 1, widthCssPixels: 10 });
    expect(Array.from(duplicates.y)).toEqual([0, 10, 11, 12, 20]);
    expect(duplicates.visiblePoints).toBe(3);

    const tiny = new Trio({ capacity: 10, maxOutputPoints: 2 });
    tiny.load(input.x, input.y);
    const reduced = await tiny.check({ xMin: 2, xMax: 3, widthCssPixels: 2 });
    expect(Array.from(reduced.x)).toEqual([1, 4]);

    const single = new Trio({ capacity: 10, maxOutputPoints: 1 });
    single.load(new Float64Array([5]), new Float64Array([50]));
    expect(Array.from((await single.check({ xMin: 5, xMax: 5, widthCssPixels: 1 })).x)).toEqual([
      5,
    ]);
    single.load(input.x, input.y);
    const nearest = await single.check({ xMin: 1.4, xMax: 1.6, widthCssPixels: 1 });
    expect(Array.from(nearest.x)).toEqual([1]);
  });

  test("derives the budget from physical pixels and the configured maximum", async () => {
    const trio = new Trio({ capacity: 100, maxOutputPoints: 30, pointsPerPixel: 4 });
    const input = series(100);
    trio.load(input.x, input.y);
    const physical = await trio.check({
      xMin: 0,
      xMax: 99,
      widthCssPixels: 3,
      devicePixelRatio: 2,
    });
    expect(physical.pointBudget).toBe(24);
    expect(physical.reason).toBe("index");
    const capped = await trio.check({ xMin: 0, xMax: 99, widthCssPixels: 100 });
    expect(capped.pointBudget).toBe(30);
    expect(capped.x.length).toBeLessThanOrEqual(28);
  });

  test("returned buffers are owned by the caller and survive later work", async () => {
    const session = new TimeSeriesSession({ capacity: 40, maxOutputPoints: 8, index: true });
    const first = series(40);
    session.load(first.x, first.y);
    first.x.fill(99);
    first.y.fill(99);
    const result = await session.view({ xMin: 0, xMax: 39, widthCssPixels: 8 });
    const snapshot = { x: Array.from(result.x), y: Array.from(result.y) };
    expect(snapshot.x).toEqual([0, 19, 20, 39]);

    const replacement = series(40, 100);
    session.load(replacement.x, replacement.y);
    await session.view({ xMin: 100, xMax: 139, widthCssPixels: 8 });
    expect(Array.from(result.x)).toEqual(snapshot.x);
    expect(Array.from(result.y)).toEqual(snapshot.y);
    result.x.fill(-1);
    const again = await session.view({ xMin: 100, xMax: 139, widthCssPixels: 8 });
    expect(Array.from(again.x)).toEqual([100, 119, 120, 139]);
  });
});

class LinkedWorker implements TimeSeriesWorkerTransport {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly host: TimeSeriesWorkerHostScope;

  constructor() {
    this.host = {
      onmessage: null,
      postMessage: (message, transfer) => {
        const data = structuredClone(message, { transfer });
        queueMicrotask(() => this.onmessage?.({ data } as MessageEvent<unknown>));
      },
    };
  }

  postMessage(message: unknown, transfer?: Transferable[]): void {
    const data = structuredClone(message, { transfer });
    queueMicrotask(() => this.host.onmessage?.({ data } as MessageEvent<unknown>));
  }

  terminate(): void {
    this.host.onmessage = null;
  }
}

describe("indexed session behind the worker pair", () => {
  test("a host-owned indexed session answers through the client", async () => {
    const worker = new LinkedWorker();
    installTimeSeriesWorkerHost(
      worker.host,
      new TimeSeriesSession({ capacity: 100, maxOutputPoints: 8, index: true }),
    );
    const client = new TimeSeriesWorkerClient(worker);
    const input = series(100);
    const loaded = await client.load(input.x, input.y);
    expect(loaded.value.bufferBytes.indexCapacityBytes).toBeGreaterThan(0);

    const view = await client.view({ xMin: 0, xMax: 99, widthCssPixels: 8 });
    expect(view.value).toMatchObject({ backend: "js", reason: "index", visiblePoints: 100 });
    expect(Array.from(view.value.x)).toEqual([0, 49, 50, 99]);
    expect(Array.from(view.value.y)).toEqual([0, 490, 500, 990]);
    await client.dispose();
  });
});
