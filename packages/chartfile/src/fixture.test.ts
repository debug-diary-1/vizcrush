import { describe, expect, test } from "vite-plus/test";
import { fixture, mulberry32 } from "./fixture.js";

describe("fixture generator", () => {
  test("mulberry32 gives the well-known sequence", () => {
    const one = mulberry32(1);
    expect([one(), one(), one()]).toEqual([2693262067, 11749833, 2265367787]);
    expect(mulberry32(0)()).toBe(1144304738);
  });

  test("uniform-i32: a sine with noise, two draws per sample, rare spikes of 30000", () => {
    const { y, x } = fixture("uniform-i32", 200_000, 7);
    expect(x).toBeUndefined();
    expect(y).toBeInstanceOf(Int32Array);
    const next = mulberry32(7);
    for (let i = 0; i < 1000; i++) {
      const value = Math.round(1000 * Math.sin(i / 50) + 400 * (next() / 2 ** 32 - 0.5));
      expect(y[i]).toBe(next() % 5000 === 0 ? 30000 : value);
    }
    const spikes = y.filter((v) => v === 30000).length;
    expect(spikes).toBeGreaterThan(10);
    expect(spikes).toBeLessThan(100);
    expect(y.every((v) => v === 30000 || Math.abs(v) <= 1200)).toBe(true);
  });

  test("uniform-f64: a random walk from zero", () => {
    const { y } = fixture("uniform-f64", 1000, 3);
    const next = mulberry32(3);
    expect(y[0]).toBe(next() / 2 ** 32 - 0.5);
    expect(y[1]).toBe(y[0] + (next() / 2 ** 32 - 0.5));
  });

  test("explicit-f64: nondecreasing x past 1.7e12 with gaps, three draws per point", () => {
    const { x, y } = fixture("explicit-f64", 20_000, 5);
    const next = mulberry32(5);
    const u = (): number => next() / 2 ** 32;
    const gap = u() < 0.02;
    const u2 = u();
    expect(x![0]).toBe(1.7e12 + (gap ? 1000 * u2 : u2));
    expect(y[0]).toBe(u() - 0.5);
    let gaps = 0;
    for (let i = 1; i < x!.length; i++) {
      expect(x![i]).toBeGreaterThanOrEqual(x![i - 1]);
      if (x![i] - x![i - 1] > 1) gaps++;
    }
    expect(gaps).toBeGreaterThan(200);
    expect(gaps).toBeLessThan(600);
  });

  test("the same seed gives the same series; a different seed does not", () => {
    expect(fixture("uniform-f64", 500, 9).y).toEqual(fixture("uniform-f64", 500, 9).y);
    expect(fixture("uniform-f64", 500, 9).y).not.toEqual(fixture("uniform-f64", 500, 10).y);
  });
});
