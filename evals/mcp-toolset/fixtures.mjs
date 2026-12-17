// Deterministic fixture data for the toolset eval. Everything the grader
// treats as ground truth is derived here from the generated numbers, never
// from a model's output.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const r2 = (v) => Math.round(v * 100) / 100;
const range = (n, f) => Array.from({ length: n }, (_, i) => f(i));
function shuffle(items, rand) {
  const out = items.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const rand = mulberry32(20261216);

// sensor.csv: 200 rows, sorted time, three injected spikes.
export const SPIKES = [50, 120, 170];
const sensorTime = range(200, (i) => i);
const sensorTemp = range(200, (i) => {
  const bump = i === 50 ? 12 : i === 120 ? -14 : i === 170 ? 15 : 0;
  return r2(20 + 3 * Math.sin(i / 15) + (rand() - 0.5) * 0.6 + bump);
});

// trades.csv: 150 rows, sorted ts, spiky price walk.
const tradeTs = range(150, (i) => 1000 + i * 60);
let price = 100;
const tradePrice = range(150, () => {
  price += (rand() - 0.5) * 2 + (rand() < 0.06 ? (rand() - 0.5) * 20 : 0);
  return r2(price);
});
const tradeVolume = range(150, () => 100 + Math.floor(rand() * 900));

// scatter.csv: 120 unordered points in two clusters.
const scatter = shuffle(
  [
    ...range(60, () => [r2(2.5 + (rand() - 0.5) * 6), r2(2.5 + (rand() - 0.5) * 6)]),
    ...range(60, () => [r2(20 + (rand() - 0.5) * 6), r2(20 + (rand() - 0.5) * 6)]),
  ],
  rand,
);

// shuffled.csv: a time series whose rows are out of time order.
const shuffledRows = shuffle(
  range(80, (i) => [i, r2(10 + 4 * Math.sin(i / 6))]),
  rand,
);

// semicolon.csv
const semiT = range(60, (i) => i * 5);
const semiV = range(60, (i) => r2(50 + 10 * Math.cos(i / 7) + (rand() - 0.5)));

export const FILES = {
  sensor: { name: "sensor.csv", x: sensorTime, y: sensorTemp },
  trades: { name: "trades.csv", ts: tradeTs, price: tradePrice, volume: tradeVolume },
  scatter: { name: "scatter.csv", x: scatter.map((p) => p[0]), y: scatter.map((p) => p[1]) },
  shuffled: {
    name: "shuffled.csv",
    x: shuffledRows.map((p) => p[0]),
    y: shuffledRows.map((p) => p[1]),
  },
  semicolon: { name: "semicolon.csv", x: semiT, y: semiV },
};

// Inline datasets quoted in prompts.
export const INLINE = {
  series40: { x: range(40, (i) => i), y: range(40, (i) => r2(5 + 2 * Math.sin(i / 4) + rand())) },
  series8: { x: range(8, (i) => i), y: [3, 7, 2, 9, 4, 8, 1, 6] },
  unsorted10: { x: [5, 1, 4, 2, 3, 0, 9, 7, 8, 6], y: [15, 11, 14, 12, 13, 10, 19, 17, 18, 16] },
  mismatch: { x: [0, 1, 2, 3, 4, 5], y: [2, 4, 3, 5, 4] },
  points20: {
    x: range(20, () => r2(rand() * 6)),
    y: range(20, () => r2(rand() * 6)),
  },
  scatter30: {
    x: shuffle(
      range(30, (i) => r2(i * 0.7 + rand())),
      rand,
    ),
    y: range(30, () => r2(rand() * 10)),
  },
  points25: { x: range(25, () => r2(rand() * 10)), y: range(25, () => r2(rand() * 10)) },
  values40: range(40, () => r2(rand() * 100)),
  xyz20: {
    x: range(20, () => r2(rand() * 2)),
    y: range(20, () => r2(rand() * 2)),
    z: range(20, () => r2(rand() * 2)),
  },
  values15: range(15, () => r2(10 + rand() * 80)),
  shapeA: range(30, (i) => r2(Math.sin(i / 5))),
  shapeB: range(30, (i) => r2(3 * Math.sin(i / 5) + 10)),
};
export const BOXES25 = [
  { x_min: 0, x_max: 5, y_min: 0, y_max: 5 },
  { x_min: 5, x_max: 10, y_min: 0, y_max: 10 },
  { x_min: 2, x_max: 4, y_min: 6, y_max: 10 },
];

const inBox = (xs, ys, b) =>
  xs.flatMap((x, i) =>
    x >= b.x_min && x <= b.x_max && ys[i] >= b.y_min && ys[i] <= b.y_max ? [i] : [],
  );
const mean = (v) => v.reduce((s, n) => s + n, 0) / v.length;
/** Linear-interpolated percentile (the common default). */
function percentile(values, p) {
  const s = values.slice().sort((a, b) => a - b);
  const pos = (p / 100) * (s.length - 1);
  const lo = Math.floor(pos);
  return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (pos - lo);
}

export const TRUTH = {
  scatterIn05: inBox(FILES.scatter.x, FILES.scatter.y, { x_min: 0, x_max: 5, y_min: 0, y_max: 5 })
    .length,
  points20In24: inBox(INLINE.points20.x, INLINE.points20.y, {
    x_min: 2,
    x_max: 4,
    y_min: 2,
    y_max: 4,
  }),
  boxCounts25: BOXES25.map((b) => inBox(INLINE.points25.x, INLINE.points25.y, b).length),
  sensorMin: Math.min(...sensorTemp),
  sensorMax: Math.max(...sensorTemp),
  sensorMean: mean(sensorTemp),
  p95: percentile(INLINE.values40, 95),
  unitCube: INLINE.xyz20.x.flatMap((x, i) =>
    x <= 1 && INLINE.xyz20.y[i] <= 1 && INLINE.xyz20.z[i] <= 1 ? [i] : [],
  ),
  normalized: (() => {
    const lo = Math.min(...INLINE.values15);
    const hi = Math.max(...INLINE.values15);
    return INLINE.values15.map((v) => (v - lo) / (hi - lo));
  })(),
  shuffledValueAt: new Map(shuffledRows.map(([t, v]) => [t, v])),
  unsortedValueAt: new Map(INLINE.unsorted10.x.map((x, i) => [x, INLINE.unsorted10.y[i]])),
};

// The eval is only meaningful if these hold; fail before any model call.
const distinct = new Set(TRUTH.boxCounts25);
if (distinct.size !== 3 || TRUTH.boxCounts25.includes(0)) {
  throw new Error(
    `fixture invariant: box counts must be distinct and non-zero, got ${TRUTH.boxCounts25}`,
  );
}
if (TRUTH.points20In24.length === 0 || TRUTH.unitCube.length === 0 || TRUTH.scatterIn05 === 0) {
  throw new Error("fixture invariant: a spatial ground truth is empty");
}

const csv = (header, cols, sep = ",") =>
  [header.join(sep), ...cols[0].map((_, i) => cols.map((c) => c[i]).join(sep))].join("\n") + "\n";

/**
 * Writes the CSVs to a fresh directory under the OS temp dir and returns its
 * path. A temp dir keeps the developer's home path out of the prompts.
 */
export function writeFixtures() {
  const dir = mkdtempSync(join(tmpdir(), "vizcrush-eval-"));
  writeFileSync(join(dir, "sensor.csv"), csv(["time", "temp"], [sensorTime, sensorTemp]));
  writeFileSync(
    join(dir, "trades.csv"),
    csv(["ts", "price", "volume"], [tradeTs, tradePrice, tradeVolume]),
  );
  writeFileSync(join(dir, "scatter.csv"), csv(["lon", "lat"], [FILES.scatter.x, FILES.scatter.y]));
  writeFileSync(
    join(dir, "shuffled.csv"),
    csv(["time", "value"], [FILES.shuffled.x, FILES.shuffled.y]),
  );
  writeFileSync(join(dir, "semicolon.csv"), csv(["t", "v"], [semiT, semiV], ";"));
  return dir;
}
