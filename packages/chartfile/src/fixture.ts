/**
 * The generated series of `vzc fixture`, mirrored so both implementations can
 * be fed the same input. Generated data is for finding bugs and for scale
 * runs; it is not a benchmark dataset.
 */

export type FixtureKind = "uniform-i32" | "uniform-f64" | "explicit-f64";

export const FIXTURE_KINDS: readonly FixtureKind[] = ["uniform-i32", "uniform-f64", "explicit-f64"];

/** mulberry32: a 32-bit generator; each call returns an integer in `[0, 2^32)`. */
export function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
}

export interface Fixture {
  y: Int32Array | Float64Array;
  x?: Float64Array;
}

const TWO_32 = 4294967296;

/**
 * - `uniform-i32`: a sine with noise and rare spikes. Per sample, one draw `u`
 *   gives `round(1000 * sin(i / 50) + 400 * (u - 0.5))` (`Math.round`, half
 *   toward +infinity) and a second draw replaces it with 30000 when it is a
 *   multiple of 5000.
 * - `uniform-f64`: a random walk from 0; each sample adds `u - 0.5`.
 * - `explicit-f64`: three draws per point. `x` starts at 1.7e12 and grows by
 *   `u2`, or by `1000 * u2` when `u < 0.02` (a gap); `y` is a random walk on
 *   the third draw. The steps are applied before the point is stored.
 */
export function fixture(kind: FixtureKind, count: number, seed: number): Fixture {
  const next = mulberry32(seed);
  const u = (): number => next() / TWO_32;
  if (kind === "uniform-i32") {
    const y = new Int32Array(count);
    for (let i = 0; i < count; i++) {
      const value = Math.round(1000 * Math.sin(i / 50) + 400 * (u() - 0.5));
      y[i] = next() % 5000 === 0 ? 30000 : value;
    }
    return { y };
  }
  const y = new Float64Array(count);
  let walk = 0;
  if (kind === "uniform-f64") {
    for (let i = 0; i < count; i++) {
      walk += u() - 0.5;
      y[i] = walk;
    }
    return { y };
  }
  const x = new Float64Array(count);
  let at = 1.7e12;
  for (let i = 0; i < count; i++) {
    const gap = u() < 0.02;
    const u2 = u();
    at += gap ? 1000 * u2 : u2;
    walk += u() - 0.5;
    x[i] = at;
    y[i] = walk;
  }
  return { x, y };
}
