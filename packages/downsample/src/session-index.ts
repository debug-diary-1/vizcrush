/**
 * Min/max index over the physical slots of a ring buffer. Internal to
 * `TimeSeriesSession`; not part of the package's public surface.
 *
 * Level 0 has one node for every block of `blockSize` consecutive slots, a
 * power of two, and every level above has one node for `FANOUT` nodes of the
 * level below, up to a single root. A node keeps the minimum and the maximum
 * y of its slots and the first slot that attains each. It always describes
 * what its slots hold right now, whether or not the ring still retains them,
 * so a query may take a node's word only when the whole node lies inside the
 * queried slot range. Elsewhere it reads the raw values, unless the block
 * they sit in already rules them out.
 *
 * A node's minimum and maximum sit next to each other, so reading both costs
 * one cache line.
 */

/** Slots per level-0 block when the caller does not choose. */
export const DEFAULT_INDEX_BLOCK_SIZE = 64;

/** Children per node above level 0, as a power of two. */
const FANOUT_SHIFT = 2;
const FANOUT = 1 << FANOUT_SHIFT;

/** Node numbers are handled as 32-bit integers. */
const MAX_BLOCKS = 2 ** 30;

type SlotArray = Uint32Array | Float64Array;

/*
 * The four loops below each return the first slot in `[from, to)`, which must
 * not be empty, that holds the range's minimum or maximum. The ends of a range
 * are where a rising or falling series keeps its extremes: the pair that reads
 * forward serves the slots before a range's whole blocks, and the pair that
 * reads backward serves the slots after them, so that on such a series each
 * loop meets its answer early and then runs without surprises.
 */

function firstMinimum(y: Float64Array, from: number, to: number): number {
  let best = from;
  let value = y[from];
  for (let slot = from + 1; slot < to; slot += 1) {
    if (y[slot] < value) {
      value = y[slot];
      best = slot;
    }
  }
  return best;
}

function firstMaximum(y: Float64Array, from: number, to: number): number {
  let best = from;
  let value = y[from];
  for (let slot = from + 1; slot < to; slot += 1) {
    if (y[slot] > value) {
      value = y[slot];
      best = slot;
    }
  }
  return best;
}

function firstMinimumFromEnd(y: Float64Array, from: number, to: number): number {
  let best = to - 1;
  let value = y[best];
  for (let slot = to - 2; slot >= from; slot -= 1) {
    if (y[slot] <= value) {
      value = y[slot];
      best = slot;
    }
  }
  return best;
}

function firstMaximumFromEnd(y: Float64Array, from: number, to: number): number {
  let best = to - 1;
  let value = y[best];
  for (let slot = to - 2; slot >= from; slot -= 1) {
    if (y[slot] >= value) {
      value = y[slot];
      best = slot;
    }
  }
  return best;
}

export class RingMinMaxIndex {
  readonly #capacity: number;
  readonly #blockSize: number;
  /** `1 / blockSize`: exact, because the block size is a power of two. */
  readonly #blocksPerSlot: number;
  /** Number of nodes on each level; level 0 is the block level. */
  readonly #levelCount: number[] = [];
  /** Number of nodes on all levels below each level. */
  readonly #levelOffset: number[] = [];
  /** Node `n`, counted across levels, has its minimum at `2n` and maximum at `2n + 1`. */
  readonly #extremes: Float64Array;
  /** Node `n` has the first slot of its minimum at `2n` and of its maximum at `2n + 1`. */
  readonly #slots: SlotArray;
  /** Per level: the nodes a running `scan` still has to read on its way down. */
  readonly #rightLow: Int32Array;
  readonly #rightHigh: Int32Array;

  /** Smallest y seen since `begin()`. */
  minValue = Infinity;
  /** First slot, in scan order, that holds `minValue`; -1 before any scan. */
  minSlot = -1;
  /** Largest y seen since `begin()`. */
  maxValue = -Infinity;
  /** First slot, in scan order, that holds `maxValue`; -1 before any scan. */
  maxSlot = -1;

  constructor(capacity: number, blockSize: number) {
    this.#capacity = capacity;
    this.#blockSize = blockSize;
    this.#blocksPerSlot = 1 / blockSize;
    let count = Math.ceil(capacity / blockSize);
    if (count > MAX_BLOCKS) {
      throw new RangeError(`index.blockSize must be at least ${Math.ceil(capacity / MAX_BLOCKS)}`);
    }
    let total = 0;
    for (;;) {
      this.#levelCount.push(count);
      this.#levelOffset.push(total);
      total += count;
      if (count === 1) break;
      count = Math.ceil(count / FANOUT);
    }
    this.#extremes = new Float64Array(total * 2);
    this.#slots =
      capacity <= 0x1_0000_0000 ? new Uint32Array(total * 2) : new Float64Array(total * 2);
    this.#rightLow = new Int32Array(this.#levelCount.length);
    this.#rightHigh = new Int32Array(this.#levelCount.length);
  }

  /** Slots per level-0 block. */
  get blockSize(): number {
    return this.#blockSize;
  }

  /** Bytes held by the index. */
  get byteLength(): number {
    return (
      this.#extremes.byteLength +
      this.#slots.byteLength +
      this.#rightLow.byteLength +
      this.#rightHigh.byteLength
    );
  }

  /**
   * Bring the index up to date after slots `[from, to)` of `y` were written.
   * Costs the written slots, rounded out to whole blocks, plus one short path
   * to the root.
   */
  update(y: Float64Array, from: number, to: number): void {
    if (from >= to) return;
    const blockSize = this.#blockSize;
    const extremes = this.#extremes;
    const slots = this.#slots;
    let low = Math.floor(from * this.#blocksPerSlot) | 0;
    let high = Math.floor((to - 1) * this.#blocksPerSlot) | 0;
    for (let block = low; block <= high; block += 1) {
      const start = block * blockSize;
      const end = Math.min(start + blockSize, this.#capacity);
      let minSlot = start;
      let maxSlot = start;
      let minValue = y[start];
      let maxValue = minValue;
      for (let slot = start + 1; slot < end; slot += 1) {
        const value = y[slot];
        if (value < minValue) {
          minValue = value;
          minSlot = slot;
        }
        if (value > maxValue) {
          maxValue = value;
          maxSlot = slot;
        }
      }
      extremes[block * 2] = minValue;
      extremes[block * 2 + 1] = maxValue;
      slots[block * 2] = minSlot;
      slots[block * 2 + 1] = maxSlot;
    }
    for (let level = 1; level < this.#levelCount.length; level += 1) {
      const childOffset = this.#levelOffset[level - 1];
      const childCount = this.#levelCount[level - 1];
      const offset = this.#levelOffset[level];
      low >>= FANOUT_SHIFT;
      high >>= FANOUT_SHIFT;
      for (let node = low; node <= high; node += 1) {
        const start = node * FANOUT;
        const end = Math.min(start + FANOUT, childCount);
        let minChild = start;
        let maxChild = start;
        let minValue = extremes[(childOffset + start) * 2];
        let maxValue = extremes[(childOffset + start) * 2 + 1];
        for (let child = start + 1; child < end; child += 1) {
          const childMin = extremes[(childOffset + child) * 2];
          const childMax = extremes[(childOffset + child) * 2 + 1];
          if (childMin < minValue) {
            minValue = childMin;
            minChild = child;
          }
          if (childMax > maxValue) {
            maxValue = childMax;
            maxChild = child;
          }
        }
        extremes[(offset + node) * 2] = minValue;
        extremes[(offset + node) * 2 + 1] = maxValue;
        slots[(offset + node) * 2] = slots[(childOffset + minChild) * 2];
        slots[(offset + node) * 2 + 1] = slots[(childOffset + maxChild) * 2 + 1];
      }
    }
  }

  /** Start a new range query. */
  begin(): void {
    this.minValue = Infinity;
    this.minSlot = -1;
    this.maxValue = -Infinity;
    this.maxSlot = -1;
  }

  /**
   * Fold slots `[from, to)` of `y` into the running minimum and maximum. Call
   * once per contiguous slot range, in the order the ranges should be read; an
   * equal value never replaces an earlier slot, so each extreme ends on the
   * first slot that attains it.
   */
  scan(y: Float64Array, from: number, to: number): void {
    const blockSize = this.#blockSize;
    const counts = this.#levelCount;
    const blocks = counts[0];
    const firstBlock = Math.ceil(from * this.#blocksPerSlot) | 0;
    // The last block may be short; it is whole when the range reaches the end.
    const endBlock = to === this.#capacity ? blocks : Math.floor(to * this.#blocksPerSlot) | 0;

    if (firstBlock >= endBlock) {
      // No whole block inside the range: read it all.
      let minValue = this.minValue;
      let minSlot = this.minSlot;
      let maxValue = this.maxValue;
      let maxSlot = this.maxSlot;
      for (let slot = from; slot < to; slot += 1) {
        const value = y[slot];
        if (value < minValue) {
          minValue = value;
          minSlot = slot;
        }
        if (value > maxValue) {
          maxValue = value;
          maxSlot = slot;
        }
      }
      this.minValue = minValue;
      this.minSlot = minSlot;
      this.maxValue = maxValue;
      this.maxSlot = maxSlot;
      return;
    }

    // Whole blocks [firstBlock, endBlock), from the fewest nodes that cover
    // them. Going up, each level contributes the nodes to the left of the
    // part its parents cover; the nodes to the right are noted and read on the
    // way back down. Every node is then met in slot order, so a plain
    // comparison keeps the first one that attains an extreme.
    const extremes = this.#extremes;
    const offsets = this.#levelOffset;
    const rightLow = this.#rightLow;
    const rightHigh = this.#rightHigh;
    const top = counts.length - 1;
    let nodeMin = Infinity;
    let nodeMinAt = 0;
    let nodeMax = -Infinity;
    let nodeMaxAt = 0;
    let level = 0;
    let low = firstBlock | 0;
    let high = endBlock | 0;
    for (;;) {
      let leftEnd = high;
      let rightStart = high;
      if (level < top) {
        leftEnd = (low + FANOUT - 1) & -FANOUT;
        if (leftEnd > high) leftEnd = high;
        if (high !== counts[level]) {
          rightStart = high & -FANOUT;
          if (rightStart < leftEnd) rightStart = leftEnd;
        }
      }
      const base = offsets[level] * 2;
      for (let node = low; node < leftEnd; node += 1) {
        const least = extremes[base + node * 2];
        const greatest = extremes[base + node * 2 + 1];
        if (least < nodeMin) {
          nodeMin = least;
          nodeMinAt = base + node * 2;
        }
        if (greatest > nodeMax) {
          nodeMax = greatest;
          nodeMaxAt = base + node * 2 + 1;
        }
      }
      rightLow[level] = rightStart;
      rightHigh[level] = high;
      if (leftEnd >= rightStart) break;
      low = leftEnd >> FANOUT_SHIFT;
      high = (rightStart + FANOUT - 1) >> FANOUT_SHIFT;
      level += 1;
    }
    for (; level >= 0; level -= 1) {
      const base = offsets[level] * 2;
      const end = rightHigh[level];
      for (let node = rightLow[level]; node < end; node += 1) {
        const least = extremes[base + node * 2];
        const greatest = extremes[base + node * 2 + 1];
        if (least < nodeMin) {
          nodeMin = least;
          nodeMinAt = base + node * 2;
        }
        if (greatest > nodeMax) {
          nodeMax = greatest;
          nodeMaxAt = base + node * 2 + 1;
        }
      }
    }

    // This range's own extremes. A slot of -1 stands for "the slot the node
    // found above names", which is only looked up if it survives to the end.
    let minValue = nodeMin;
    let minSlot = -1;
    let maxValue = nodeMax;
    let maxSlot = -1;

    // Slots before the first whole block come earlier, so they win ties. Their
    // block's own extremes bound them: most of the time that is enough to know
    // they cannot win, and the raw values stay unread.
    const headEnd = firstBlock * blockSize;
    if (from < headEnd) {
      if (extremes[firstBlock * 2 - 2] <= nodeMin) {
        const slot = firstMinimum(y, from, headEnd);
        if (y[slot] <= nodeMin) {
          minValue = y[slot];
          minSlot = slot;
        }
      }
      if (extremes[firstBlock * 2 - 1] >= nodeMax) {
        const slot = firstMaximum(y, from, headEnd);
        if (y[slot] >= nodeMax) {
          maxValue = y[slot];
          maxSlot = slot;
        }
      }
    }

    // Slots after the last whole block come later, so they must be strictly
    // better to win.
    const tailStart = endBlock * blockSize;
    if (tailStart < to) {
      if (extremes[endBlock * 2] < minValue) {
        const slot = firstMinimumFromEnd(y, tailStart, to);
        if (y[slot] < minValue) {
          minValue = y[slot];
          minSlot = slot;
        }
      }
      if (extremes[endBlock * 2 + 1] > maxValue) {
        const slot = firstMaximumFromEnd(y, tailStart, to);
        if (y[slot] > maxValue) {
          maxValue = y[slot];
          maxSlot = slot;
        }
      }
    }

    if (minValue < this.minValue) {
      this.minValue = minValue;
      this.minSlot = minSlot >= 0 ? minSlot : this.#slots[nodeMinAt];
    }
    if (maxValue > this.maxValue) {
      this.maxValue = maxValue;
      this.maxSlot = maxSlot >= 0 ? maxSlot : this.#slots[nodeMaxAt];
    }
  }
}
