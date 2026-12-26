/**
 * Min/max index over the physical slots of a ring buffer. Internal to
 * `TimeSeriesSession`; not part of the package's public surface.
 *
 * Level 0 has one node for every block of `blockSize` consecutive slots, a
 * power of two, and every level above has one node for each group of `FANOUT`
 * nodes of the level below, up to a single root. A node keeps the minimum and
 * the maximum y of its slots and the first slot that attains each. It also
 * keeps the same four facts about the nodes before it in its group taken
 * together, and about the nodes after it.
 *
 * A range of slots is then read from its two ends inward. The nodes strictly
 * between the block that holds the range's first slot and the block that
 * holds its last are the ones after the first in its group, the ones before
 * the last in its group, and whatever lies between their two parents, which
 * is the same question one level up. Each level costs two records, and the
 * record at a column's right edge is the one the next column starts from.
 *
 * A node always describes what its slots hold right now, whether or not the
 * ring still retains them, so a query takes a node's word only when the whole
 * node lies inside the queried slot range. For the two blocks at the ends it
 * reads the raw values, unless the block's own extremes rule them out or its
 * first extreme slot is inside the range and settles it.
 */

/** Slots per level-0 block when the caller does not choose. */
export const DEFAULT_INDEX_BLOCK_SIZE = 64;

/** Nodes per group, as a power of two. */
const FANOUT_SHIFT = 4;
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

/** Numbers per record: minimum and maximum of the node, of what is before it and of what is after it. */
const RECORD = 6;
const BEFORE = 2;
const AFTER = 4;

export class RingMinMaxIndex {
  readonly #capacity: number;
  readonly #blockSize: number;
  /** `1 / blockSize`: exact, because the block size is a power of two. */
  readonly #blocksPerSlot: number;
  /** Number of nodes on each level; level 0 is the block level. */
  readonly #levelCount: number[] = [];
  /**
   * Record number of node 0 on each level. A level's records run from node -1,
   * which stands for "before the first node", to node `count`, which stands
   * for "after the last"; neither covers any slot.
   */
  readonly #levelBase: Int32Array;
  /**
   * Record `r` holds six values from `6r` on: the minimum and the maximum y of
   * its node, then of the nodes before it in its group, then of the nodes
   * after it in its group.
   */
  readonly #values: Float64Array;
  /** The first slot that attains each of the six values, at the same place. */
  readonly #slots: SlotArray;
  /** x of the first slot of each block: a copy small enough to stay in the processor's cache. */
  readonly #firstX: Float64Array;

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
    this.#firstX = new Float64Array(count);
    const bases: number[] = [];
    let records = 0;
    for (;;) {
      this.#levelCount.push(count);
      bases.push(records + 1);
      records += count + 2;
      if (count === 1) break;
      count = Math.ceil(count / FANOUT);
    }
    this.#levelBase = Int32Array.from(bases);
    this.#values = new Float64Array(records * RECORD);
    this.#slots =
      capacity <= 0x1_0000_0000
        ? new Uint32Array(records * RECORD)
        : new Float64Array(records * RECORD);
    // Until its slots are written, and for good where it covers none, a record
    // holds the extremes of nothing: they lose every comparison.
    for (let at = 0; at < this.#values.length; at += 2) {
      this.#values[at] = Infinity;
      this.#values[at + 1] = -Infinity;
    }
  }

  /** Slots per level-0 block. */
  get blockSize(): number {
    return this.#blockSize;
  }

  /** `firstX[b]` is the x in slot `b * blockSize`. */
  get firstX(): Float64Array {
    return this.#firstX;
  }

  /** Bytes held by the index. */
  get byteLength(): number {
    return (
      this.#values.byteLength +
      this.#slots.byteLength +
      this.#firstX.byteLength +
      this.#levelBase.byteLength
    );
  }

  /**
   * Bring the index up to date after slots `[from, to)` of `x` and `y` were
   * written. Costs the written slots, rounded out to whole blocks, plus one
   * short path to the root.
   */
  update(x: Float64Array, y: Float64Array, from: number, to: number): void {
    if (from >= to) return;
    const blockSize = this.#blockSize;
    const values = this.#values;
    const slots = this.#slots;
    const firstX = this.#firstX;
    const bases = this.#levelBase;
    let low = Math.floor(from * this.#blocksPerSlot) | 0;
    let high = Math.floor((to - 1) * this.#blocksPerSlot) | 0;
    const base = bases[0];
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
      const own = (base + block) * RECORD;
      values[own] = minValue;
      values[own + 1] = maxValue;
      slots[own] = minSlot;
      slots[own + 1] = maxSlot;
      firstX[block] = x[start];
    }
    for (let level = 0; level < bases.length - 1; level += 1) {
      const count = this.#levelCount[level];
      const childBase = bases[level];
      const parentBase = bases[level + 1];
      low >>= FANOUT_SHIFT;
      high >>= FANOUT_SHIFT;
      for (let group = low; group <= high; group += 1) {
        const first = (childBase + group * FANOUT) * RECORD;
        const end = (childBase + Math.min((group + 1) * FANOUT, count)) * RECORD;
        // Forward: what lies before each node, and the group as a whole. An
        // equal value never replaces an earlier one.
        let minValue = Infinity;
        let maxValue = -Infinity;
        let minSlot = 0;
        let maxSlot = 0;
        for (let own = first; own < end; own += RECORD) {
          values[own + BEFORE] = minValue;
          values[own + BEFORE + 1] = maxValue;
          slots[own + BEFORE] = minSlot;
          slots[own + BEFORE + 1] = maxSlot;
          if (values[own] < minValue) {
            minValue = values[own];
            minSlot = slots[own];
          }
          if (values[own + 1] > maxValue) {
            maxValue = values[own + 1];
            maxSlot = slots[own + 1];
          }
        }
        // The record after the level's last node, when it shares this group.
        if (end < first + FANOUT * RECORD) {
          values[end + BEFORE] = minValue;
          values[end + BEFORE + 1] = maxValue;
          slots[end + BEFORE] = minSlot;
          slots[end + BEFORE + 1] = maxSlot;
        }
        const parent = (parentBase + group) * RECORD;
        values[parent] = minValue;
        values[parent + 1] = maxValue;
        slots[parent] = minSlot;
        slots[parent + 1] = maxSlot;
        // Backward: what lies after each node. Here an equal value does
        // replace the one held, which comes later.
        minValue = Infinity;
        maxValue = -Infinity;
        for (let own = end - RECORD; own >= first; own -= RECORD) {
          values[own + AFTER] = minValue;
          values[own + AFTER + 1] = maxValue;
          slots[own + AFTER] = minSlot;
          slots[own + AFTER + 1] = maxSlot;
          if (values[own] <= minValue) {
            minValue = values[own];
            minSlot = slots[own];
          }
          if (values[own + 1] >= maxValue) {
            maxValue = values[own + 1];
            maxSlot = slots[own + 1];
          }
        }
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
   * Read the record of the block that holds `slot` and return something that
   * depends on it. A caller that is about to scan many ranges calls this for
   * the ends of each one first: the reads do not wait on one another, so the
   * memory they need arrives together instead of one piece per range.
   */
  touch(slot: number): number {
    const own = (this.#levelBase[0] + (Math.floor(slot * this.#blocksPerSlot) | 0)) * RECORD;
    return this.#values[own] + this.#values[own + RECORD - 1];
  }

  /**
   * Fold slots `[from, to)` of `y` into the running minimum and maximum. Call
   * once per contiguous slot range, in the order the ranges should be read; an
   * equal value never replaces an earlier slot, so each extreme ends on the
   * first slot that attains it.
   */
  scan(y: Float64Array, from: number, to: number): void {
    const blockSize = this.#blockSize;
    const firstBlock = Math.ceil(from * this.#blocksPerSlot) | 0;
    // The last block may be short; it is whole when the range reaches the end.
    const endBlock =
      to === this.#capacity ? this.#levelCount[0] : Math.floor(to * this.#blocksPerSlot) | 0;

    if (firstBlock > endBlock) {
      // The range is inside one block: read it.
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

    const values = this.#values;
    const slots = this.#slots;
    const bases = this.#levelBase;
    const base = bases[0];

    // Whole blocks [firstBlock, endBlock). `left` and `right` are the nodes
    // just outside them. While the two sit in different groups, the nodes
    // after `left` in its group and the nodes before `right` in its group are
    // inside, and the rest is between their parents. In slot order that reads:
    // what is after `left` level by level going up, the nodes between the
    // last pair, then what is before `right` level by level going down. The
    // right side is met going up instead, so there an equal value replaces
    // the one already held, which comes later in slot order.
    //
    // Each `At` is where the winning value sits, and its slot at the same
    // place in `slots`.
    let nodeMin = Infinity;
    let nodeMinAt = 0;
    let nodeMax = -Infinity;
    let nodeMaxAt = 1;
    if (firstBlock < endBlock) {
      const top = bases.length - 1;
      let rightMin = Infinity;
      let rightMinAt = 0;
      let rightMax = -Infinity;
      let rightMaxAt = 1;
      let left = firstBlock - 1;
      let right = endBlock;
      let level = 0;
      let levelBase = base;
      while (level < top && left >> FANOUT_SHIFT !== right >> FANOUT_SHIFT) {
        const after = (levelBase + left) * RECORD + AFTER;
        const before = (levelBase + right) * RECORD + BEFORE;
        if (values[after] < nodeMin) {
          nodeMin = values[after];
          nodeMinAt = after;
        }
        if (values[after + 1] > nodeMax) {
          nodeMax = values[after + 1];
          nodeMaxAt = after + 1;
        }
        if (values[before] <= rightMin) {
          rightMin = values[before];
          rightMinAt = before;
        }
        if (values[before + 1] >= rightMax) {
          rightMax = values[before + 1];
          rightMaxAt = before + 1;
        }
        left >>= FANOUT_SHIFT;
        right >>= FANOUT_SHIFT;
        level += 1;
        levelBase = bases[level];
      }
      const end = (levelBase + right) * RECORD;
      for (let own = (levelBase + left + 1) * RECORD; own < end; own += RECORD) {
        if (values[own] < nodeMin) {
          nodeMin = values[own];
          nodeMinAt = own;
        }
        if (values[own + 1] > nodeMax) {
          nodeMax = values[own + 1];
          nodeMaxAt = own + 1;
        }
      }
      if (rightMin < nodeMin) {
        nodeMin = rightMin;
        nodeMinAt = rightMinAt;
      }
      if (rightMax > nodeMax) {
        nodeMax = rightMax;
        nodeMaxAt = rightMaxAt;
      }
    }

    // This range's own extremes. A slot of -1 stands for "the slot of the node
    // found above", which is only looked up if it survives to the end.
    let minValue = nodeMin;
    let minSlot = -1;
    let maxValue = nodeMax;
    let maxSlot = -1;

    // Slots before the first whole block come earlier, so they win ties. Their
    // block's own extremes bound them: most of the time that is enough to know
    // they cannot win. When the block's first extreme slot is one of them, it
    // is theirs too. Only otherwise are the raw values read.
    const headEnd = firstBlock * blockSize;
    if (from < headEnd) {
      const own = (base + firstBlock - 1) * RECORD;
      if (values[own] <= nodeMin) {
        if (slots[own] >= from) {
          minValue = values[own];
          minSlot = slots[own];
        } else {
          const slot = firstMinimum(y, from, headEnd);
          if (y[slot] <= nodeMin) {
            minValue = y[slot];
            minSlot = slot;
          }
        }
      }
      if (values[own + 1] >= nodeMax) {
        if (slots[own + 1] >= from) {
          maxValue = values[own + 1];
          maxSlot = slots[own + 1];
        } else {
          const slot = firstMaximum(y, from, headEnd);
          if (y[slot] >= nodeMax) {
            maxValue = y[slot];
            maxSlot = slot;
          }
        }
      }
    }

    // Slots after the last whole block come later, so they must be strictly
    // better to win.
    const tailStart = endBlock * blockSize;
    if (tailStart < to) {
      const own = (base + endBlock) * RECORD;
      if (values[own] < minValue) {
        if (slots[own] < to) {
          minValue = values[own];
          minSlot = slots[own];
        } else {
          const slot = firstMinimumFromEnd(y, tailStart, to);
          if (y[slot] < minValue) {
            minValue = y[slot];
            minSlot = slot;
          }
        }
      }
      if (values[own + 1] > maxValue) {
        if (slots[own + 1] < to) {
          maxValue = values[own + 1];
          maxSlot = slots[own + 1];
        } else {
          const slot = firstMaximumFromEnd(y, tailStart, to);
          if (y[slot] > maxValue) {
            maxValue = y[slot];
            maxSlot = slot;
          }
        }
      }
    }

    if (minValue < this.minValue) {
      this.minValue = minValue;
      this.minSlot = minSlot >= 0 ? minSlot : slots[nodeMinAt];
    }
    if (maxValue > this.maxValue) {
      this.maxValue = maxValue;
      this.maxSlot = maxSlot >= 0 ? maxSlot : slots[nodeMaxAt];
    }
  }
}
