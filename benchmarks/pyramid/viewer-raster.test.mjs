// The viewer says its picture is exact by construction. This checks the part
// of that claim the viewer owns: given the exact per-column reduction (first,
// last, min, max), its rasterizer lights the same pixels as drawing every raw
// point and every raw segment with the same one-pixel line rule.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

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
const { fitStep, padRange, rasterColumns, resizeStep, stripZone } = await import(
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

describe("values near the largest a double holds", () => {
  it("pads a range without leaving the numbers there are", () => {
    expect(padRange(0, 100, 0.06)).toEqual([-6, 106]);
    const [low, high] = padRange(-1e308, 1e308, 0.06);
    expect(low).toBeCloseTo(-1.12e308, -306);
    expect(high).toBeCloseTo(1.12e308, -306);
    // 1.7e308 and 6% more would be past the largest number: it is kept.
    expect(padRange(-1.7e308, 1.7e308, 0.06)).toEqual([-Number.MAX_VALUE, Number.MAX_VALUE]);
  });

  it("draws the same rows as the same series a thousandth the size", () => {
    // The height of this scale, 2.24e308, is not a number a double holds.
    const random = mulberry32(11);
    const width = 300;
    const rows = 201;
    const small = [];
    const huge = [];
    for (let i = 0; i < 4000; i++) {
      const column = Math.floor((i / 4000) * width);
      const value = i === 0 ? -1 : i === 1 ? 1 : random() * 2 - 1;
      small.push({ column, y: value * 1e305 });
      huge.push({ column, y: value * 1e308 });
    }
    const expected = viewerBitmap(
      reduce(small, width),
      width,
      rows,
      ...padRange(-1e305, 1e305, 0.06),
    );
    const actual = viewerBitmap(reduce(huge, width), width, rows, ...padRange(-1e308, 1e308, 0.06));
    expect(expected.reduce((sum, pixel) => sum + pixel, 0)).toBeGreaterThan(10_000);
    expect(differingPixels(expected, actual)).toBeLessThanOrEqual(width);
    // And over the whole of what a double holds.
    const full = viewerBitmap(
      reduce(
        [
          { column: 0, y: -Number.MAX_VALUE },
          { column: 1, y: Number.MAX_VALUE },
        ],
        2,
      ),
      2,
      11,
      -Number.MAX_VALUE,
      Number.MAX_VALUE,
    );
    expect(full[10 * 2]).toBe(1);
    expect(full[1]).toBe(1);
    expect(full.reduce((sum, pixel) => sum + pixel, 0)).toBe(11);
  });
});

describe("whole-series step", () => {
  // The levels of a file: buckets of 64·2^j and 96·2^j samples.
  const steps = [];
  for (let j = 24; j >= 0; j--) {
    steps.push({ bucket: 96 * 2 ** j, level: steps.length, m: 1 });
    steps.push({ bucket: 64 * 2 ** j, level: steps.length, m: 1 });
  }
  const width = 1000;
  /** The step for `need` samples a column: `need * width` samples in all. */
  const fit = (need) => {
    const count = Math.ceil(need * width);
    return fitStep(steps, count, count - 1, width);
  };

  it("fills nine tenths of the width with at most 13 buckets a column", () => {
    // From 520 samples a column up: shorter series are read raw by the viewer.
    let worst = 1;
    for (let need = 520; need < 64 * 2 ** 24; need *= 1.0003) {
      const best = fit(need);
      expect(best.m * best.step.bucket * width).toBeGreaterThanOrEqual(Math.ceil(need * width));
      expect(best.m).toBeLessThanOrEqual(13);
      expect(best.columns).toBeLessThanOrEqual(width);
      worst = Math.min(worst, best.fill);
    }
    expect(worst).toBeGreaterThanOrEqual(0.9);
  });

  it("takes the fewest buckets that fill the width, and one when a level fits", () => {
    expect(fit(64 * 1024)).toMatchObject({ m: 1, fill: 1, columns: width });
    expect(fit(96 * 512 * 0.95)).toMatchObject({ m: 1, good: true });
    // 50,000 samples a column: 9 × 6,144 = 55,296 is the first to reach 90%.
    const best = fit(50_000);
    expect(best.m).toBe(9);
    expect(best.step.bucket).toBe(6144);
    expect(best.fill).toBeCloseTo(0.904, 3);
  });

  it("returns the fullest choice when none reaches nine tenths, and null without levels", () => {
    const best = fit(65);
    expect(best).toMatchObject({ m: 1, good: false });
    expect(best.step.bucket).toBe(96);
    expect(fitStep([{ bucket: 48, level: -1, m: 1 }], 65_000, 64_999, width)).toBeNull();
  });

  it("keeps the last point inside the width when it lies on a bucket edge", () => {
    // x from 0 to 64,000 on buckets of 125: the length is 512 buckets, and
    // the point at 64,000 is alone in bucket 512, the 513th.
    const level = [{ bucket: 125, level: 0, m: 1 }];
    const edge = fitStep(level, 64_000, 64_000, 512);
    expect(edge).toMatchObject({ m: 2, columns: 257 });
    expect(edge.good).toBe(false);
    // One x unit shorter and the last point is in bucket 511.
    expect(fitStep(level, 63_999, 63_999, 512)).toMatchObject({ m: 1, columns: 512 });
    // An evenly sampled series of the same length counts samples: its last
    // sample is number 63,999, inside the last bucket.
    expect(fitStep(level, 64_000, 63_999, 512)).toMatchObject({ m: 1, columns: 512, fill: 1 });
    // Halving the bucket does not help: two, then four, buckets a column end
    // on the same edge. Five of the finest is the fullest that holds it.
    const halves = [
      { bucket: 125, level: 0, m: 1 },
      { bucket: 62.5, level: 1, m: 1 },
      { bucket: 31.25, level: 2, m: 1 },
    ];
    expect(fitStep(halves, 64_000, 64_000, 512)).toMatchObject({ m: 5, columns: 410, good: false });
    // A level of the other family (buckets 1.5 times as wide) does: 13 of
    // its buckets a column fill 92% of the width.
    const best = fitStep([...halves, { bucket: 125 / 12, level: 3, m: 1 }], 64_000, 64_000, 512);
    expect(best).toMatchObject({ m: 13, good: true });
    expect(best.columns).toBeLessThanOrEqual(512);
    expect(best.fill).toBeCloseTo(12 / 13, 6);
  });
});

describe("the strip under the chart", () => {
  // Windows of 800, 600, 400, 300, 200 and 150 columns of the strip.
  const ladder = [800, 600, 400, 300, 200, 150].map((colX) => ({ colX }));

  it("resizes to the step whose window is nearest in width", () => {
    expect(resizeStep(ladder, 0, 800, 0)).toBe(0);
    expect(resizeStep(ladder, 0, 690, 0)).toBe(1);
    expect(resizeStep(ladder, 0, 710, 1)).toBe(0);
    expect(resizeStep(ladder, 0, 410, 0)).toBe(2);
    // Never past the ends of the ladder, nor before the first step allowed.
    expect(resizeStep(ladder, 0, 5000, 3)).toBe(0);
    expect(resizeStep(ladder, 0, 1, 0)).toBe(5);
    expect(resizeStep(ladder, 2, 5000, 4)).toBe(2);
  });

  it("keeps the step in use until another is nearer by more than the slack", () => {
    // 700 is as near to 800 as to 600.
    expect(resizeStep(ladder, 0, 699, 0, 2)).toBe(0);
    expect(resizeStep(ladder, 0, 701, 1, 2)).toBe(1);
    expect(resizeStep(ladder, 0, 698.9, 0, 2)).toBe(1);
    expect(resizeStep(ladder, 0, 701.1, 1, 2)).toBe(0);
    // A pointer that trembles by a column around that place changes nothing.
    let step = 0;
    let changes = 0;
    for (const width of [700, 699, 701, 700, 699, 701, 699.5]) {
      const next = resizeStep(ladder, 0, width, step, 2);
      if (next !== step) changes++;
      step = next;
    }
    expect(changes).toBe(0);
  });

  it("gives up the first step as soon as a drag from it is a drag", () => {
    // Nearest alone keeps the whole series (800) until the window is to be
    // under 700; with seven columns of leave and two of slack it goes at 791.
    expect(resizeStep(ladder, 0, 795, 0, 2, 7)).toBe(0);
    expect(resizeStep(ladder, 0, 791, 0, 2, 7)).toBe(0);
    expect(resizeStep(ladder, 0, 790.9, 0, 2, 7)).toBe(1);
    expect(resizeStep(ladder, 0, 750, 0, 2, 7)).toBe(1);
    // Beyond that, the nearest of the others as before.
    expect(resizeStep(ladder, 0, 510, 1, 2, 7)).toBe(1);
    expect(resizeStep(ladder, 0, 490, 1, 2, 7)).toBe(2);
    // It comes back within the leave, and not a column earlier or later
    // when the pointer trembles there.
    expect(resizeStep(ladder, 0, 792, 1, 2, 7)).toBe(1);
    expect(resizeStep(ladder, 0, 793, 1, 2, 7)).toBe(0);
    let step = 0;
    let changes = 0;
    for (const width of [792, 791, 790, 791, 792, 791, 790, 792, 791]) {
      const next = resizeStep(ladder, 0, width, step, 2, 7);
      if (next !== step) changes++;
      step = next;
    }
    expect(changes).toBeLessThanOrEqual(1);
    // A ladder of one step has nowhere to go.
    expect(resizeStep([{ colX: 800 }], 0, 100, 0, 2, 7)).toBe(0);
  });

  it("takes an edge near it, the window inside it, and nothing outside", () => {
    // The window that shows everything: 800 columns, edges on the strip's ends.
    expect(stripZone(0, 0, 800, 7)).toBe("left");
    expect(stripZone(7, 0, 800, 7)).toBe("left");
    expect(stripZone(8, 0, 800, 7)).toBe("move");
    expect(stripZone(400, 0, 800, 7)).toBe("move");
    expect(stripZone(792, 0, 800, 7)).toBe("move");
    expect(stripZone(793, 0, 800, 7)).toBe("right");
    expect(stripZone(800, 0, 800, 7)).toBe("right");
    // A window in the middle: an edge is also taken from just outside it.
    expect(stripZone(293, 300, 500, 7)).toBe("left");
    expect(stripZone(292, 300, 500, 7)).toBe("centre");
    expect(stripZone(507, 300, 500, 7)).toBe("right");
    expect(stripZone(508, 300, 500, 7)).toBe("centre");
    // A narrow one keeps half of itself for moving.
    expect(stripZone(305, 300, 320, 7)).toBe("left");
    expect(stripZone(306, 300, 320, 7)).toBe("move");
    expect(stripZone(314, 300, 320, 7)).toBe("move");
    expect(stripZone(315, 300, 320, 7)).toBe("right");
    // One of three columns: moved from its middle, resized from beside it.
    expect(stripZone(401.5, 400, 403, 7)).toBe("move");
    expect(stripZone(395, 400, 403, 7)).toBe("move");
    expect(stripZone(390, 400, 403, 7)).toBe("left");
    expect(stripZone(412, 400, 403, 7)).toBe("right");
    expect(stripZone(420, 400, 403, 7)).toBe("centre");
  });
});
