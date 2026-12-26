// The viewer says its picture is exact by construction. This checks the part
// of that claim the viewer owns: given the exact per-column reduction (first,
// last, min, max), its rasterizer lights the same pixels as drawing every raw
// point and every raw segment with the same one-pixel line rule.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// viewer.js imports only the reader, which the rasterizer does not use. It is
// loaded here without it, so the test needs no built package.
const source = readFileSync(
  new URL("../../examples/billion-points/src/viewer.js", import.meta.url),
  "utf8",
);
const importStatement = /import \{[^}]*\} from "@vizcrush\/chartfile";/u;
if (!importStatement.test(source)) throw new Error("viewer.js no longer imports the reader once");
const standalone = source.replace(
  importStatement,
  "const ChartFile = null, blobSource = null, bufferSource = null, buildChartFile = null, httpSource = null;",
);
const { fitStep, rasterColumns } = await import(
  `data:text/javascript;base64,${Buffer.from(standalone).toString("base64")}`
);

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Reference: every raw point and segment, pixel by pixel, into a bitmap. */
function referenceBitmap(points, width, rows, yLow, yHigh) {
  const bitmap = new Uint8Array(width * rows);
  const k = (rows - 1) / (yHigh - yLow);
  const rowOf = (y) => Math.round((yHigh - y) * k);
  const light = (column, row) => {
    if (row >= 0 && row < rows) bitmap[row * width + column] = 1;
  };
  for (let i = 0; i < points.length; i++) {
    const { column, y } = points[i];
    const row = rowOf(y);
    light(column, row);
    if (i === 0) continue;
    const before = points[i - 1];
    const a = rowOf(before.y);
    if (before.column === column) {
      for (let r = Math.min(a, row); r <= Math.max(a, row); r++) light(column, r);
      continue;
    }
    // The one-pixel line from (p, a) to (j, b): each column c holds the rows
    // the line crosses between c - 1/2 and c + 1/2, ends clipped to the points.
    const p = before.column;
    const j = column;
    const slope = (row - a) / (j - p);
    const sign = Math.sign(row - a);
    for (let c = p; c <= j; c++) {
      const start = Math.round(a + slope * (Math.max(p, c - 0.5) - p));
      let end = c === j ? row : Math.round(a + slope * (Math.min(j, c + 0.5) - p)) - sign;
      if ((end - start) * sign < 0) end = start;
      for (let r = Math.min(start, end); r <= Math.max(start, end); r++) light(c, r);
    }
  }
  return bitmap;
}

/** The exact reduction a reader returns for these points. */
function reduce(points, width) {
  const columns = {
    first: new Float64Array(width).fill(NaN),
    last: new Float64Array(width).fill(NaN),
    min: new Float64Array(width).fill(NaN),
    max: new Float64Array(width).fill(NaN),
    count: new Float64Array(width),
  };
  for (const { column, y } of points) {
    if (columns.count[column] === 0) {
      columns.first[column] = y;
      columns.min[column] = y;
      columns.max[column] = y;
    }
    columns.last[column] = y;
    if (y < columns.min[column]) columns.min[column] = y;
    if (y > columns.max[column]) columns.max[column] = y;
    columns.count[column] += 1;
  }
  return columns;
}

function viewerBitmap(columns, width, rows, yLow, yHigh) {
  const top = new Int32Array(width);
  const bot = new Int32Array(width);
  rasterColumns(columns, width, rows, yLow, yHigh, top, bot);
  const bitmap = new Uint8Array(width * rows);
  for (let c = 0; c < width; c++) {
    for (let r = Math.max(0, top[c]); r <= Math.min(rows - 1, bot[c]); r++) {
      bitmap[r * width + c] = 1;
    }
  }
  return bitmap;
}

function differingPixels(a, b) {
  let differing = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) differing++;
  return differing;
}

describe("viewer rasterizer", () => {
  it("lights the same pixels from the reduction as from the raw points", () => {
    const random = mulberry32(20261226);
    let lit = 0;
    for (let trial = 0; trial < 60; trial++) {
      const width = 8 + Math.floor(random() * 120);
      const rows = 6 + Math.floor(random() * 90);
      // Dense, sparse and gappy series: zero to many points per column.
      const density = [0.3, 1, 4, 40][trial % 4];
      const points = [];
      let y = 0;
      for (let column = 0; column < width; column++) {
        if (trial % 5 === 0 && random() < 0.35) continue;
        const inColumn = Math.floor(
          random() * density * 2 + (density >= 1 ? 1 : random() < density ? 1 : 0),
        );
        for (let n = 0; n < inColumn; n++) {
          y += (random() - 0.5) * 10;
          if (random() < 0.03) y += (random() - 0.5) * 400;
          points.push({ column, y: trial % 3 === 0 ? Math.round(y) : y });
        }
      }
      if (points.length === 0) points.push({ column: 0, y: 1 });
      let low = Infinity;
      let high = -Infinity;
      for (const point of points) {
        low = Math.min(low, point.y);
        high = Math.max(high, point.y);
      }
      if (high === low) high = low + 1;
      // Some trials clip: the scale covers only the middle of the range.
      const inset = trial % 7 === 0 ? (high - low) * 0.2 : -(high - low) * 0.05;
      const yLow = low + inset;
      const yHigh = high - inset;

      const expected = referenceBitmap(points, width, rows, yLow, yHigh);
      const actual = viewerBitmap(reduce(points, width), width, rows, yLow, yHigh);
      expect(differingPixels(expected, actual), `trial ${trial}`).toBe(0);
      lit += expected.reduce((sum, pixel) => sum + pixel, 0);
    }
    expect(lit).toBeGreaterThan(10_000);
  });

  it("draws nothing for empty columns and one pixel for a lone point", () => {
    const width = 5;
    const rows = 11;
    const columns = reduce([{ column: 2, y: 5 }], width);
    const bitmap = viewerBitmap(columns, width, rows, 0, 10);
    expect(bitmap.reduce((sum, pixel) => sum + pixel, 0)).toBe(1);
    expect(bitmap[5 * width + 2]).toBe(1);
  });

  it("joins neighbouring columns with one unbroken, one-pixel line", () => {
    // Column 0 ends at the bottom, column 1 starts at the top: the connector
    // splits the rows between them, with no row lit twice and none skipped.
    const width = 2;
    const rows = 10;
    const columns = reduce(
      [
        { column: 0, y: 0 },
        { column: 1, y: 9 },
      ],
      width,
    );
    const bitmap = viewerBitmap(columns, width, rows, 0, 9);
    for (let r = 0; r < rows; r++) {
      expect(bitmap[r * width] + bitmap[r * width + 1], `row ${r}`).toBe(1);
    }
  });
});

describe("whole-series step", () => {
  // The levels of a file: buckets of 64·2^j and 96·2^j samples.
  const steps = [];
  for (let j = 24; j >= 0; j--) {
    steps.push({ colX: 96 * 2 ** j, level: steps.length, m: 1 });
    steps.push({ colX: 64 * 2 ** j, level: steps.length, m: 1 });
  }

  it("fills nine tenths of the width with at most 13 buckets a column", () => {
    // From 520 samples a column up: shorter series are read raw by the viewer.
    let worst = 1;
    for (let need = 520; need < 64 * 2 ** 24; need *= 1.0003) {
      const best = fitStep(steps, need);
      expect(best.m * best.step.colX).toBeGreaterThanOrEqual(need);
      expect(best.m).toBeLessThanOrEqual(13);
      worst = Math.min(worst, best.fill);
    }
    expect(worst).toBeGreaterThanOrEqual(0.9);
  });

  it("takes the fewest buckets that fill the width, and one when a level fits", () => {
    expect(fitStep(steps, 64 * 1024)).toMatchObject({ m: 1, fill: 1 });
    expect(fitStep(steps, 96 * 512 * 0.95)).toMatchObject({ m: 1, good: true });
    // 50,000 samples a column: 9 × 6,144 = 55,296 is the first to reach 90%.
    const best = fitStep(steps, 50_000);
    expect(best.m).toBe(9);
    expect(best.step.colX).toBe(6144);
    expect(best.fill).toBeCloseTo(0.904, 3);
  });

  it("returns the fullest choice when none reaches nine tenths, and null without levels", () => {
    const best = fitStep(steps, 65);
    expect(best).toMatchObject({ m: 1, good: false });
    expect(best.step.colX).toBe(96);
    expect(fitStep([{ colX: 48, level: -1, m: 1 }], 65)).toBeNull();
  });
});
