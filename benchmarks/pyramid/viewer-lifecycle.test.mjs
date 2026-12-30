// The viewer's promises and listeners, driven in Node against a small stand-in
// for the page: an element tree that records listeners, a canvas that draws
// nothing, and animation frames the test runs by hand. The reader is the real
// one, from source, reading files built here in memory.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vite-plus/test";
import * as reader from "../../packages/chartfile/src/index.ts";

// ── A page, as far as the viewer looks at one ───────────────────────────────

class FakeClassList {
  constructor() {
    this.names = new Set();
  }
  add(...names) {
    for (const name of names) this.names.add(name);
  }
  remove(...names) {
    for (const name of names) this.names.delete(name);
  }
  toggle(name, on = !this.names.has(name)) {
    if (on) this.names.add(name);
    else this.names.delete(name);
  }
  contains(name) {
    return this.names.has(name);
  }
}

const nothing = () => {};

/**
 * A canvas context that draws nothing and remembers the filled rectangles and
 * the text of the picture being painted: `picture` starts again each time the
 * whole canvas is filled, which is how the viewer begins a redraw.
 */
function recordingContext(canvas) {
  const target = {
    picture: [],
    measureText: () => ({ width: 10 }),
    fillRect(x, y, width, height) {
      // Opaque and over the whole canvas: the background. (The strip marks
      // its window with a translucent fill that can be as wide.)
      const opaque = target.globalAlpha === undefined || target.globalAlpha === 1;
      if (opaque && x === 0 && y === 0 && width === canvas.width && height === canvas.height) {
        target.picture = [];
      }
      target.picture.push([target.fillStyle, x, y, width, height]);
    },
    fillText(text, x, y) {
      target.picture.push([target.fillStyle, text, x, y]);
    },
  };
  return new Proxy(target, { get: (held, key) => (key in held ? held[key] : nothing) });
}

class FakeElement {
  constructor(tag = "div") {
    this.tagName = tag;
    this.children = [];
    this.listeners = [];
    this.classList = new FakeClassList();
    this.style = {};
    this.dataset = {};
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    this.children = nodes;
  }
  setAttribute() {}
  focus() {}
  click() {}
  setPointerCapture() {}
  releasePointerCapture() {}
  getContext() {
    this.context ??= recordingContext(this);
    return this.context;
  }
  /** Every element under this one with the tag, in document order. */
  all(tag, found = []) {
    for (const child of this.children) {
      if (child.tagName === tag) found.push(child);
      child.all?.(tag, found);
    }
    return found;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 800, height: 400 };
  }
  addEventListener(type, handler, options) {
    const entry = { type, handler };
    this.listeners.push(entry);
    options?.signal?.addEventListener("abort", () => {
      this.listeners = this.listeners.filter((other) => other !== entry);
    });
  }
  removeEventListener(type, handler) {
    this.listeners = this.listeners.filter(
      (entry) => entry.type !== type || entry.handler !== handler,
    );
  }
  dispatchEvent(event) {
    for (const entry of this.listeners.slice()) if (entry.type === event.type) entry.handler(event);
    return true;
  }
}

let frameCallbacks = [];
let frameClock = 0;
let observers = [];

beforeAll(() => {
  const head = new FakeElement("head");
  let style = null;
  Object.assign(globalThis, {
    HTMLElement: FakeElement,
    window: { devicePixelRatio: 1 },
    document: {
      head,
      createElement: (tag) => new FakeElement(tag),
      getElementById: () => style,
    },
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
    matchMedia: undefined,
    requestAnimationFrame: (callback) => frameCallbacks.push(callback),
    cancelAnimationFrame: nothing,
    ResizeObserver: class {
      constructor(callback) {
        this.callback = callback;
        observers.push(this);
      }
      observe(target) {
        this.target = target;
      }
      disconnect() {}
    },
  });
  head.append = (node) => {
    style = node;
  };
});

/** Run the animation frames asked for, then let the reader's promises land. */
async function frame() {
  const callbacks = frameCallbacks;
  frameCallbacks = [];
  frameClock += 1000 / 60;
  for (const callback of callbacks) callback(frameClock);
  await new Promise((done) => setTimeout(done, 0));
}

/**
 * Watch a promise from the moment it exists, so that a rejection always has a
 * handler. `settle()` runs frames until it settles and says how it did.
 */
function watch(promise) {
  const outcome = { state: "pending", value: undefined };
  promise.then(
    (value) => Object.assign(outcome, { state: "resolved", value }),
    (error) => Object.assign(outcome, { state: "rejected", value: error }),
  );
  return outcome;
}

async function settle(watched, frames = 600) {
  const outcome = watched instanceof Promise ? watch(watched) : watched;
  for (let i = 0; i < frames && outcome.state === "pending"; i++) await frame();
  return outcome;
}

// ── The viewer, with the reader handed to it ────────────────────────────────

const source = readFileSync(
  new URL("../../examples/billion-points/src/viewer.js", import.meta.url),
  "utf8",
);
const importStatement = /import \{[^}]*\} from "@vizcrush\/chartfile";/u;
if (!importStatement.test(source)) throw new Error("viewer.js no longer imports the reader once");
/** What `httpSource` was called with, and what it answers with: set per test. */
const http = { calls: [], answer: null };
globalThis.__vzcReaderForTest = {
  ...reader,
  httpSource: (url, init) => {
    http.calls.push({ url, init });
    return http.answer(url, init);
  },
};
// Loaded from a temporary copy with the reader handed in: the viewer's one
// import is a package specifier that only a bundler or an import map resolves.
const copyFolder = mkdtempSync(join(tmpdir(), "vzc-viewer-test-"));
const copy = join(copyFolder, "viewer.mjs");
writeFileSync(
  copy,
  source.replace(
    importStatement,
    "const { ChartFile, blobSource, bufferSource, buildChartFile, httpSource } = globalThis.__vzcReaderForTest;",
  ),
);
const { mountViewer, tickValues, ViewerSupersededError } = await import(pathToFileURL(copy).href);
afterAll(() => rmSync(copyFolder, { recursive: true, force: true }));

const viewers = [];
function mount(options = {}, width = 800) {
  const container = new FakeElement();
  const viewer = mountViewer(container, options);
  viewers.push(viewer);
  const observer = observers.at(-1);
  const resize = (columns, rows = 400) =>
    observer.callback([{ target: observer.target, contentRect: { width: columns, height: rows } }]);
  resize(width);
  const [canvas, overview] = container.all("canvas");
  return { viewer, container, canvas, overview, resize };
}

/** Run frames until the viewer has drawn the reader's answer for its window. */
async function rest(viewer, frames = 600) {
  for (let i = 0; i < frames; i++) {
    await frame();
    if (!viewer.stats.pending) return;
  }
  throw new Error("the viewer did not come to rest");
}

/**
 * The runs of the series in a canvas's last picture, as [column, top, height]:
 * in the line colour on the chart, in the muted one on the strip under it.
 */
function runs(canvas, viewer, color = viewer._colors.line) {
  return canvas.context.picture
    .filter((entry) => entry.length === 5 && entry[0] === color && entry[3] === 1)
    .map(([, column, top, , height]) => [column, top, height]);
}

/** The text of the panel under the chart. */
function hudText(container) {
  const hud = container.all("div").find((node) => node.className === "vzc-hud");
  return hud.children
    .map((cell) => String(cell.innerHTML ?? "").replace(/<[^>]*>/gu, ""))
    .join(" | ")
    .replace(/\s+/gu, " ");
}

const stripRuns = (overview, viewer) => runs(overview, viewer, viewer._colors.muted);

afterEach(() => {
  for (const viewer of viewers.splice(0)) viewer.destroy();
  frameCallbacks = [];
  http.calls.length = 0;
});

function uniformFile(count, seed = 1) {
  const y = new Float32Array(count);
  for (let i = 0; i < count; i++) y[i] = Math.sin(i * 0.01 * seed) * 100 + (i % 7);
  return reader.buildChartFile({ y, xStart: 0, xStep: 1 });
}

/**
 * A byte source whose reads wait from `hold()` until `release()`: the file is
 * open, and its viewports do not arrive.
 */
function holding(bytes) {
  const inner = reader.bufferSource(bytes);
  let gate = Promise.resolve();
  let open = null;
  return {
    hold() {
      gate = new Promise((done) => {
        open = done;
      });
    },
    release() {
      open?.();
    },
    source: {
      size: () => inner.size(),
      read: (offset, length, signal) => gate.then(() => inner.read(offset, length, signal)),
    },
  };
}

function noise(count, seed = 7) {
  const y = new Float64Array(count);
  let state = seed;
  for (let i = 0; i < count; i++) {
    state = (state * 1103515245 + 12345) % 2147483648;
    y[i] = state / 2147483648 - 0.5;
  }
  return y;
}

/** A byte source that answers nothing until `release()` is called. */
function gated(bytes) {
  let release;
  const gate = new Promise((done) => {
    release = done;
  });
  const inner = reader.bufferSource(bytes);
  return {
    release,
    source: {
      size: () => gate.then(() => inner.size()),
      read: (offset, length, signal) => gate.then(() => inner.read(offset, length, signal)),
    },
  };
}

describe("viewer: ready and open() settle against their own source", () => {
  it("resolves after the exact whole-series paint when nothing navigated first", async () => {
    const { viewer } = mount({ source: { bytes: uniformFile(200_000) } });
    expect(await settle(viewer.ready)).toMatchObject({ state: "resolved" });
    expect(viewer.stats).toMatchObject({ exact: true, pointsInView: 200_000 });
    expect(viewer.firstPaintMs).not.toBeNull();
  });

  it("resolves for a file with no points", async () => {
    const empty = reader.buildChartFile({ y: new Float32Array(0), xStart: 0, xStep: 1 });
    const { viewer } = mount({ source: { bytes: empty } });
    expect(await settle(viewer.ready, 50)).toMatchObject({ state: "resolved" });
    expect(viewer.chart.count).toBe(0);
    // And again for a second open of one.
    expect(await settle(viewer.open({ bytes: empty }), 50)).toMatchObject({ state: "resolved" });
  });

  it("rejects an open that another open replaced while its file was loading", async () => {
    const { viewer } = mount();
    const slow = gated(uniformFile(50_000, 2));
    http.answer = () => slow.source;
    const first = watch(viewer.open({ url: "https://files.invalid/first.vzc" }));
    const second = viewer.open({ bytes: uniformFile(120_000) });
    slow.release();
    expect(await settle(second)).toMatchObject({ state: "resolved" });
    const outcome = await settle(first, 5);
    expect(outcome.state).toBe("rejected");
    expect(outcome.value).toBeInstanceOf(ViewerSupersededError);
    expect(outcome.value.name).toBe("ViewerSupersededError");
    expect(viewer.chart.count).toBe(120_000);
  });

  it("rejects an open that was replaced after its file was read and before its paint", async () => {
    const { viewer } = mount();
    const first = watch(viewer.open({ bytes: uniformFile(50_000, 2) }));
    // The file is read and set up, and no frame has painted it yet.
    for (let i = 0; i < 5; i++) await new Promise((done) => setTimeout(done, 0));
    expect(viewer.chart?.count).toBe(50_000);
    const second = viewer.open({ bytes: uniformFile(120_000) });
    expect(await settle(second)).toMatchObject({ state: "resolved" });
    // The second source's paint must not have resolved the first.
    const outcome = await settle(first, 5);
    expect(outcome.state).toBe("rejected");
    expect(outcome.value).toBeInstanceOf(ViewerSupersededError);
  });

  it("rejects with the file's own error when it cannot be read", async () => {
    const { viewer } = mount();
    const outcome = await settle(viewer.open({ bytes: new Uint8Array(100) }), 20);
    expect(outcome.state).toBe("rejected");
    expect(outcome.value).not.toBeInstanceOf(ViewerSupersededError);
  });

  it("cancels the download of a source that is replaced or destroyed", async () => {
    const { viewer } = mount();
    http.answer = () => gated(uniformFile(10_000)).source;
    const first = watch(viewer.open({ url: "https://files.invalid/a.vzc" }));
    const signal = http.calls[0].init.signal;
    expect(signal.aborted).toBe(false);
    const second = watch(viewer.open({ url: "https://files.invalid/b.vzc" }));
    expect(signal.aborted).toBe(true);
    expect(signal.reason).toBeInstanceOf(ViewerSupersededError);
    expect(http.calls[1].init.signal.aborted).toBe(false);
    viewer.destroy();
    expect(http.calls[1].init.signal.aborted).toBe(true);
    for (const pending of [first, second]) {
      const outcome = await settle(pending, 5);
      expect(outcome.state).toBe("rejected");
      expect(outcome.value).toBeInstanceOf(ViewerSupersededError);
    }
  });
});

describe("viewer: generate()", () => {
  it("does not replace a source opened while it was generating", async () => {
    const { viewer } = mount();
    const generated = watch(viewer.generate(20_000));
    const opened = viewer.open({ bytes: uniformFile(120_000) });
    expect(await settle(opened)).toMatchObject({ state: "resolved" });
    await new Promise((done) => setTimeout(done, 80));
    const outcome = await settle(generated, 20);
    expect(outcome.state).toBe("rejected");
    expect(outcome.value).toBeInstanceOf(ViewerSupersededError);
    expect(viewer.chart.count).toBe(120_000);
  });

  it("stops when the viewer is destroyed while it was generating", async () => {
    const { viewer } = mount();
    const generated = watch(viewer.generate(20_000));
    viewer.destroy();
    await new Promise((done) => setTimeout(done, 80));
    const outcome = await settle(generated, 5);
    expect(outcome.state).toBe("rejected");
    expect(outcome.value).toBeInstanceOf(ViewerSupersededError);
    expect(viewer.chart).toBeNull();
  });

  it("opens what it generated when nothing else was chosen", async () => {
    const { viewer } = mount();
    expect(await settle(viewer.generate(20_000))).toMatchObject({ state: "resolved" });
    expect(viewer.chart.count).toBe(20_000);
  });
});

describe("viewer: destroy()", () => {
  it("rejects a pending ready and a running trace", async () => {
    const { viewer } = mount({ source: { bytes: uniformFile(200_000) } });
    const ready = viewer.ready;
    viewer.destroy();
    const outcome = await settle(ready, 5);
    expect(outcome.state).toBe("rejected");
    expect(outcome.value).toBeInstanceOf(ViewerSupersededError);

    const { viewer: second } = mount({ source: { bytes: uniformFile(200_000) } });
    await settle(second.ready);
    const trace = watch(second.runTrace(1, 50));
    for (let i = 0; i < 40; i++) await frame();
    second.destroy();
    const traced = await settle(trace, 5);
    expect(traced.state).toBe("rejected");
    expect(traced.value).toBeInstanceOf(ViewerSupersededError);
  });

  it("takes its drop listeners off the container", async () => {
    const { viewer, container } = mount({ source: { bytes: uniformFile(20_000) } });
    await settle(viewer.ready);
    expect(container.listeners.map((entry) => entry.type).sort()).toEqual([
      "dragenter",
      "dragleave",
      "dragover",
      "drop",
    ]);
    viewer.destroy();
    expect(container.listeners).toEqual([]);
    // A file dropped on the container afterwards reaches no viewer.
    let read = false;
    const file = {
      name: "late.vzc",
      get size() {
        read = true;
        return 0;
      },
    };
    container.dispatchEvent({ type: "drop", dataTransfer: { files: [file] }, preventDefault() {} });
    await new Promise((done) => setTimeout(done, 0));
    expect(read).toBe(false);
  });

  it("refuses to open anything afterwards", async () => {
    const { viewer } = mount();
    viewer.destroy();
    const outcome = await settle(viewer.open({ bytes: uniformFile(1000) }), 5);
    expect(outcome.state).toBe("rejected");
    expect(outcome.value).toBeInstanceOf(ViewerSupersededError);
  });
});

describe("viewer: a trace on a file with its own x values", () => {
  it("does not count an approximate answer as time to exact", async () => {
    // 90,000 points at x = 0 and 10,000 at x = 1: zoomed in below the finest
    // level, a window still holds more points than the reader reads raw.
    const count = 100_000;
    const x = new Float64Array(count);
    const y = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      x[i] = i < 90_000 ? 0 : 1;
      y[i] = Math.sin(i * 0.37) * 50;
    }
    const { viewer } = mount({ source: { bytes: reader.buildChartFile({ x, y }) } });
    expect(await settle(viewer.ready)).toMatchObject({ state: "resolved" });

    // What the reader itself said about every answer it gave.
    const answers = [];
    const view = viewer.chart.view.bind(viewer.chart);
    viewer.chart.view = async (...args) => {
      const answer = await view(...args);
      answers.push(answer.exact);
      return answer;
    };

    const result = await settle(viewer.runTrace(3, 80, { settleTimeoutMs: 2000 }), 6000);
    expect(result.state).toBe("resolved");
    const steps = result.value.steps;
    expect(answers).toContain(false);
    const approximate = steps.filter((step) => step.approximateMs !== null);
    expect(approximate.length).toBeGreaterThan(0);
    for (const step of approximate) expect(step.exactMs).toBeNull();
    for (const step of steps) {
      expect(step.exactMs !== null && step.approximateMs !== null).toBe(false);
    }
    // Every gesture still came to rest: an approximate answer ends the wait.
    expect(result.value.settles.every((settled) => !settled.timedOut)).toBe(true);
    expect(result.value.settles.some((settled) => settled.exact === false)).toBe(true);
  });
});

describe("viewer: axis ticks", () => {
  it("ends when the step is below the spacing of the values", async () => {
    // 1e16 + 0.5 is 1e16: a loop that adds the step would never end.
    expect(tickValues(1e16, 1e16 + 2, 0.5)).toEqual([1e16]);
    expect(tickValues(0, 2, 0.5)).toEqual([0, 0.5, 1, 1.5, 2]);
    expect(tickValues(0, 2, 0.5, false)).toEqual([0, 0.5, 1, 1.5]);
    expect(tickValues(0.1, 1e9, 1e-3).length).toBe(200);
    expect(tickValues(0, 1, 0)).toEqual([]);
    expect(tickValues(0, 1, Number.NaN)).toEqual([]);
    expect(tickValues(0, Infinity, 1)).toEqual([]);
  });

  it("draws a series whose values are that far apart", async () => {
    const y = new Float64Array([1e16, 1e16 + 2]);
    const { viewer } = mount({
      source: { bytes: reader.buildChartFile({ y, xStart: 0, xStep: 1 }) },
    });
    expect(await settle(viewer.ready, 50)).toMatchObject({ state: "resolved" });
    expect(viewer.stats).toMatchObject({ exact: true, pointsInView: 2 });
  });
});

describe("viewer: the first paint of a source", () => {
  it("settles ready on the zoomed answer when the user zoomed while the file was opening", async () => {
    const held = holding(uniformFile(2_000_000));
    const chart = await reader.ChartFile.open(held.source);
    held.hold();
    const { viewer } = mount();
    const opened = watch(viewer.open({ chart }));
    for (let i = 0; i < 3; i++) await new Promise((done) => setTimeout(done, 0));
    // The file is open and laid out; its whole-series answer has not arrived.
    expect(viewer.chart).toBe(chart);
    const whole = viewer.stats.xMax - viewer.stats.xMin;
    viewer.zoom(4);
    for (let i = 0; i < 5; i++) await frame();
    expect(viewer.stats.xMax - viewer.stats.xMin).toBeLessThan(whole / 2);
    expect(opened.state).toBe("pending");

    held.release();
    expect(await settle(opened)).toMatchObject({ state: "resolved" });
    const stats = viewer.stats;
    expect(stats).toMatchObject({ pending: false, exact: true });
    expect(stats.xMax - stats.xMin).toBeLessThan(whole / 2);
    expect(stats.pointsInView).toBeLessThan(2_000_000);
    // That was not the whole series, so it is not the first-paint time.
    expect(viewer.firstPaintMs).toBeNull();

    viewer.reset();
    await rest(viewer);
    expect(viewer.stats.pointsInView).toBe(2_000_000);
    expect(viewer.firstPaintMs).not.toBeNull();
  });

  it("is the whole series, with its time, when nothing moved first", async () => {
    const { viewer } = mount({ source: { bytes: uniformFile(2_000_000) } });
    expect(await settle(viewer.ready)).toMatchObject({ state: "resolved" });
    expect(viewer.stats).toMatchObject({ exact: true, pointsInView: 2_000_000 });
    expect(viewer.firstPaintMs).not.toBeNull();
  });
});

describe("viewer: a file with no points", () => {
  const empty = () => reader.buildChartFile({ y: new Float32Array(0), xStart: 0, xStep: 1 });

  it("shows nothing of the file before it and waits for nothing", async () => {
    const held = holding(uniformFile(3_000_000));
    const chart = await reader.ChartFile.open(held.source);
    const { viewer, container, canvas, overview, resize } = mount({ source: { chart } });
    expect(await settle(viewer.ready)).toMatchObject({ state: "resolved" });
    await new Promise((done) => setTimeout(done, 300));
    for (let i = 0; i < 5; i++) await frame();
    expect(runs(canvas, viewer).length).toBeGreaterThan(0);
    expect(stripRuns(overview, viewer).length).toBeGreaterThan(0);
    // A view whose answer never arrives is on screen when the file changes.
    held.hold();
    viewer.zoom(3);
    await frame();
    viewer.pan(300);
    await frame();
    expect(viewer.stats.pending).toBe(true);
    expect(viewer.stats.pointsInView).toBeGreaterThan(0);
    expect(hudText(container)).toContain("3,000,000");
    // One more move, which no frame has shown yet when the file changes.
    viewer.pan(-40);

    expect(await settle(viewer.open({ bytes: empty() }), 50)).toMatchObject({ state: "resolved" });
    held.release();
    for (let i = 0; i < 5; i++) await frame();
    const shown = {
      pending: false,
      pointsInView: 0,
      totalPoints: 0,
      answerMs: null,
      lastRequests: 0,
      lastBytes: 0,
      level: null,
      xMin: null,
      xMax: null,
    };
    expect(viewer.stats).toMatchObject(shown);
    expect(runs(canvas, viewer)).toEqual([]);
    expect(stripRuns(overview, viewer)).toEqual([]);
    // The panel under the chart says the same, with nothing of the last file.
    expect(hudText(container)).toContain("no points");
    expect(hudText(container)).toMatch(/in view 0 of 0 points\s*\|/u);
    expect(hudText(container)).not.toMatch(/3,000,000|exact|approximate|loading/u);

    // Nothing a person can do to an empty chart starts a wait or throws.
    const event = { preventDefault() {}, clientX: 300, pointerId: 1, deltaX: 0, deltaMode: 0 };
    canvas.dispatchEvent({ ...event, type: "wheel", deltaY: -400 });
    for (const key of ["ArrowRight", "+", "-", "Home", "PageDown"]) {
      canvas.dispatchEvent({ ...event, type: "keydown", key });
    }
    canvas.dispatchEvent({ ...event, type: "dblclick" });
    canvas.dispatchEvent({ ...event, type: "pointerdown", pointerType: "mouse", button: 0 });
    canvas.dispatchEvent({ ...event, type: "pointermove", clientX: 350 });
    canvas.dispatchEvent({ ...event, type: "pointerup" });
    overview.dispatchEvent({ ...event, type: "pointerdown" });
    viewer.zoom(2);
    viewer.pan(40);
    viewer.reset();
    resize(640, 300);
    for (let i = 0; i < 5; i++) await frame();
    await new Promise((done) => setTimeout(done, 300));
    for (let i = 0; i < 5; i++) await frame();
    expect(viewer.stats).toMatchObject(shown);
    const trace = await settle(viewer.runTrace(1, 10), 5);
    expect(trace.state).toBe("rejected");

    // And the next file opens as any other.
    expect(await settle(viewer.open({ bytes: uniformFile(50_000) }))).toMatchObject({
      state: "resolved",
    });
    expect(viewer.stats).toMatchObject({ pending: false, exact: true, pointsInView: 50_000 });
  });
});

describe("viewer: a viewport that could not be read", () => {
  it("takes the error off the chart when a later answer is drawn", async () => {
    const { viewer, container } = mount({ source: { bytes: uniformFile(3_000_000) } });
    expect(await settle(viewer.ready)).toMatchObject({ state: "resolved" });
    const message = viewer._messageNode;
    expect(message.hidden).toBe(true);
    const view = viewer.chart.view.bind(viewer.chart);
    let failing = true;
    viewer.chart.view = (...args) =>
      failing ? Promise.reject(new Error("the network went away")) : view(...args);
    const errors = [];
    viewer.container.addEventListener("vzc:error", (event) => errors.push(event.detail));
    viewer.zoom(5);
    for (let i = 0; i < 10 && errors.length === 0; i++) await frame();
    expect(errors.length).toBe(1);
    expect(message.hidden).toBe(false);
    expect(message.textContent).toContain("the network went away");
    // The panel says it of the window on screen, and claims nothing exact.
    for (let i = 0; i < 3; i++) await frame();
    expect(viewer.stats).toMatchObject({ failed: true, pending: true });
    expect(hudText(container)).toContain("not read");
    expect(hudText(container)).not.toMatch(/exact|loading/u);

    failing = false;
    viewer.pan(60);
    await rest(viewer);
    expect(viewer.stats).toMatchObject({ pending: false, exact: true, failed: false });
    expect(message.hidden).toBe(true);
    expect(message.textContent).toBe("");
    for (let i = 0; i < 3; i++) await frame();
    expect(hudText(container)).toContain("exact");
    expect(hudText(container)).not.toContain("not read");
  });
});

describe("viewer: the whole-series view holds every point", () => {
  it("with its own x values and the last point on a bucket edge", async () => {
    // x = 0 … 64,000: the length fits 512 columns of one level exactly, and
    // the last point starts a bucket of its own, one column too far.
    const count = 64_001;
    const x = Float64Array.from({ length: count }, (_, i) => i);
    const { viewer } = mount(
      { source: { bytes: reader.buildChartFile({ x, y: noise(count) }) } },
      512,
    );
    expect(await settle(viewer.ready)).toMatchObject({ state: "resolved" });
    expect(viewer.stats).toMatchObject({ exact: true, pointsInView: count });
  });

  it("at every width, for series that end on and beside bucket edges", async () => {
    for (const [count, width] of [
      [64_001, 500],
      [96_001, 1000],
      [128_000, 2000],
      [128_001, 2000],
      [1_000_001, 800],
    ]) {
      const x = Float64Array.from({ length: count }, (_, i) => i);
      const bytes = reader.buildChartFile({ x, y: noise(count) });
      const { viewer } = mount({ source: { bytes } }, width);
      expect(await settle(viewer.ready)).toMatchObject({ state: "resolved" });
      expect(viewer.stats, `${count} points in ${width} columns`).toMatchObject({
        exact: true,
        pointsInView: count,
      });
    }
  });

  it("at an origin where x cannot tell neighbouring samples apart", async () => {
    // At 1e16 a double moves in steps of 2: samples one apart share bounds.
    for (const count of [1, 2, 3, 300, 5000]) {
      const bytes = reader.buildChartFile({ y: noise(count), xStart: 1e16, xStep: 1 });
      const { viewer, canvas } = mount({ source: { bytes } });
      expect(await settle(viewer.ready, 100), `${count} points`).toMatchObject({
        state: "resolved",
      });
      expect(viewer.stats, `${count} points`).toMatchObject({ exact: true, pointsInView: count });
      expect(runs(canvas, viewer).length).toBeGreaterThan(0);
    }
  });
});

describe("viewer: raw windows at an origin where x is coarse", () => {
  /** The samples the window on screen is meant to hold, counted in samples. */
  function meant(viewer) {
    const samples = viewer._ladder[viewer._zi].colX / viewer.chart.header.x.step;
    const clamp = (value) => Math.min(viewer.chart.count, Math.max(0, value));
    const first = clamp(Math.ceil(viewer._k0 * samples - 1 / 3));
    const end = clamp(Math.ceil((viewer._k0 + viewer.columns) * samples - 1 / 3));
    return end - first;
  }

  it("hold the samples they are meant to, wherever they are panned", async () => {
    const count = 5000;
    const bytes = reader.buildChartFile({ y: noise(count), xStart: 1e16, xStep: 1 });
    const { viewer } = mount({ source: { bytes } });
    expect(await settle(viewer.ready)).toMatchObject({ state: "resolved" });
    for (const [steps, pans] of [
      [1, [37, 5, -12, 300, -300]],
      [2, [1, 1, 1, 250, -77]],
      [3, [-90, 13, 800, -800, 3]],
    ]) {
      viewer.zoom(steps);
      await rest(viewer);
      for (const pan of pans) {
        viewer.pan(pan);
        await rest(viewer);
        const stats = viewer.stats;
        expect(stats.exact).toBe(true);
        expect(stats.mode).toBe("raw");
        // Every sample of the window, and at most the neighbours that x
        // cannot tell from its edges.
        expect(stats.pointsInView).toBeGreaterThanOrEqual(meant(viewer));
        expect(stats.pointsInView).toBeLessThanOrEqual(meant(viewer) + 4);
      }
    }
  });

  /** A viewer zoomed `depth` steps in around `column`, at rest. */
  async function zoomed(bytes, depth, column) {
    const mounted = mount({ source: { bytes } });
    expect(await settle(mounted.viewer.ready)).toMatchObject({ state: "resolved" });
    mounted.viewer.zoom(depth, column);
    await rest(mounted.viewer);
    return mounted;
  }

  /**
   * The same windows reached two ways: in small pans, which hold columns over
   * from one answer to the next where the grid allows, and in one move from a
   * view zoomed around another column, which holds other answers.
   */
  async function reachedTwoWays(bytes, depth) {
    const walked = await zoomed(bytes, depth, 400);
    let differ = 0;
    for (const pan of [37, 5, -12, 3, 61, 1]) {
      walked.viewer.pan(pan);
      await rest(walked.viewer);
      const direct = await zoomed(bytes, depth, 123);
      direct.viewer.pan(walked.viewer._k0 - direct.viewer._k0);
      await rest(direct.viewer);
      expect(direct.viewer._k0).toBe(walked.viewer._k0);
      const a = runs(walked.canvas, walked.viewer);
      expect(a.length).toBeGreaterThan(0);
      if (JSON.stringify(a) !== JSON.stringify(runs(direct.canvas, direct.viewer))) differ++;
      direct.viewer.destroy();
    }
    return differ;
  }

  it("draw the same picture however the window was reached", async () => {
    const count = 5000;
    for (const [xStart, xStep] of [
      [1e16, 1],
      [3e15, 1],
    ]) {
      const bytes = reader.buildChartFile({ y: noise(count), xStart, xStep });
      for (const depth of [2, 4, 6, 8]) {
        expect(await reachedTwoWays(bytes, depth), `${xStart}, depth ${depth}`).toBe(0);
      }
    }
  });

  it("keep one grid where x still tells samples apart, down to the step where it does not", async () => {
    // 48 kHz at epoch seconds: 87 values of x per sample.
    const count = 400_000;
    const bytes = reader.buildChartFile({ y: noise(count), xStart: 1.7e9, xStep: 1 / 48_000 });
    const { viewer } = mount({ source: { bytes } });
    expect(await settle(viewer.ready)).toMatchObject({ state: "resolved" });
    expect(viewer.stats.pointsInView).toBe(count);
    const raw = viewer._ladder.map((entry, zi) => zi).filter((zi) => viewer._ladder[zi].level < 0);
    const samples = (zi) => viewer._ladder[zi].colX * 48_000;
    // An edge of a column of p / 2^q samples comes within 1 / (3 * 2^q) of a
    // sample; x is spaced 0.0115 samples here. The steps whose edges come
    // within three spacings are the ones below, and only they lose the grid.
    const close = [3 / 16, 3 / 32, 1 / 16, 3 / 64, 1 / 32];
    for (const zi of raw.slice(1)) {
      const near = close.some((width) => Math.abs(samples(zi) - width) < 1e-6);
      expect(viewer._gridless(zi), `${samples(zi)} samples a column`).toBe(near);
    }
    const whole = raw.find((zi) => Math.abs(samples(zi) - 1) < 1e-6);
    viewer.zoom(whole);
    await rest(viewer);
    expect(viewer.stats.mode).toBe("raw");
    for (const pan of [37, 5, -12, 3000, -811]) {
      viewer.pan(pan);
      await rest(viewer);
      expect(viewer.stats.exact).toBe(true);
      expect(viewer.stats.pointsInView).toBe(meant(viewer));
    }
    for (const depth of [whole, raw.at(-1)]) expect(await reachedTwoWays(bytes, depth)).toBe(0);
  });

  it("keep one grid on every raw step of a recording at 100 Hz", async () => {
    const bytes = reader.buildChartFile({ y: noise(200_000), xStart: 1.7e9, xStep: 0.01 });
    const { viewer } = mount({ source: { bytes } });
    expect(await settle(viewer.ready)).toMatchObject({ state: "resolved" });
    const raw = viewer._ladder.filter((entry) => entry.level < 0);
    expect(raw.length).toBeGreaterThan(10);
    for (let zi = 1; zi < viewer._ladder.length; zi++) expect(viewer._gridless(zi)).toBe(false);
  });
});

describe("viewer: values near the largest a double holds", () => {
  it("draws the series, the strip and the y ticks", async () => {
    const y = Float64Array.from(noise(4000), (value) => value * 1.9 * 1e308);
    y[0] = -1e308;
    y[1] = 1e308;
    const bytes = reader.buildChartFile({ y, xStart: 0, xStep: 1 });
    const { viewer, canvas, overview } = mount({ source: { bytes } });
    expect(await settle(viewer.ready)).toMatchObject({ state: "resolved" });
    expect(viewer.stats).toMatchObject({ exact: true, pointsInView: 4000 });
    await new Promise((done) => setTimeout(done, 300));
    for (let i = 0; i < 5; i++) await frame();

    const drawn = runs(canvas, viewer);
    expect(drawn.length).toBe(800);
    const tops = drawn.map(([, top]) => top);
    const ends = drawn.map(([, top, height]) => top + height - 1);
    for (const row of [...tops, ...ends]) expect(Number.isInteger(row)).toBe(true);
    // The two extremes are 6% of the height from the edges of the plot.
    const rows = canvas.height - 20;
    expect(Math.min(...tops)).toBeGreaterThan(0.03 * rows);
    expect(Math.min(...tops)).toBeLessThan(0.08 * rows);
    expect(Math.max(...ends)).toBeGreaterThan(0.92 * rows);
    expect(Math.max(...ends)).toBeLessThan(0.97 * rows);
    const labels = canvas.context.picture.filter((entry) => entry.length === 4);
    // Ticks at round values, labelled so that they can be read.
    const yLabels = labels.filter(([, , x]) => x === 6).map(([, text]) => text);
    expect(yLabels).toEqual(["-1e308", "-5e307", "0", "5e307"]);
    // The strip under the chart, in its own colour.
    expect(stripRuns(overview, viewer).length).toBe(overview.width);
  });

  it("draws a series that stays at the largest value", async () => {
    const y = new Float64Array(500).fill(Number.MAX_VALUE);
    const bytes = reader.buildChartFile({ y, xStart: 0, xStep: 1 });
    const { viewer, canvas } = mount({ source: { bytes } });
    expect(await settle(viewer.ready)).toMatchObject({ state: "resolved" });
    const drawn = runs(canvas, viewer);
    expect(drawn.length).toBeGreaterThan(0);
    for (const [, top] of drawn) expect(Number.isInteger(top)).toBe(true);
  });
});

describe("viewer: the strip under the chart", () => {
  /** A pointer event on the strip; its rectangle starts at 0 and is 800 wide, a pixel a column. */
  const pointer = (overview, type, clientX, more = {}) =>
    overview.dispatchEvent({
      type,
      clientX,
      pointerId: 1,
      pointerType: "mouse",
      button: 0,
      preventDefault() {},
      ...more,
    });
  const drag = (overview, from, to, more) => {
    pointer(overview, "pointerdown", from, more);
    const steps = 8;
    for (let i = 1; i <= steps; i++) {
      pointer(overview, "pointermove", from + ((to - from) * i) / steps, more);
    }
    pointer(overview, "pointerup", to, more);
  };
  const range = (viewer) => ({ xMin: viewer.stats.xMin, xMax: viewer.stats.xMax });
  const columnWidth = (viewer) => (viewer.stats.xMax - viewer.stats.xMin) / viewer.columns;
  /** Where an x lies on the strip, in columns, given the whole-series range. */
  const onStrip = (x, whole) => ((x - whole.xMin) / (whole.xMax - whole.xMin)) * 800;

  async function opened(count = 2_000_000) {
    const mounted = mount({ source: { bytes: uniformFile(count) } });
    expect(await settle(mounted.viewer.ready)).toMatchObject({ state: "resolved" });
    return { ...mounted, whole: range(mounted.viewer), count };
  }

  it("narrows the range when the right edge is dragged in from the opening view, and widens it back", async () => {
    const { viewer, container, overview, whole, count } = await opened();
    // Taking hold of the edge changes nothing by itself.
    pointer(overview, "pointerdown", 797);
    expect(range(viewer)).toEqual(whole);
    for (const x of [700, 600, 500, 400]) pointer(overview, "pointermove", x);
    pointer(overview, "pointerup", 400);
    await rest(viewer);
    const narrowed = range(viewer);
    const share = (narrowed.xMax - narrowed.xMin) / (whole.xMax - whole.xMin);
    // About half: which step exactly is checked against its neighbours below.
    expect(share).toBeGreaterThan(0.35);
    expect(share).toBeLessThan(0.65);
    expect(viewer.stats).toMatchObject({ exact: true, mode: "aligned", pending: false });
    expect(viewer.stats.pointsInView).toBeLessThan(count);
    // The edge that was not touched is where it was, to a column.
    expect(Math.abs(narrowed.xMin - whole.xMin)).toBeLessThanOrEqual(columnWidth(viewer));
    // The edge that was dragged is as near the pointer as the steps allow:
    // the next step either way would be further from it.
    const edge = onStrip(narrowed.xMax, whole);
    const fitColX = viewer._ladder[0].colX;
    const widthOf = (zi) => (800 * viewer._ladder[zi].colX) / fitColX;
    const zi = viewer._zi;
    expect(zi).toBeGreaterThan(0);
    for (const other of [zi - 1, zi + 1]) {
      expect(Math.abs(edge - 400)).toBeLessThanOrEqual(Math.abs(widthOf(other) - 400) + 2);
    }

    // Back out, past the end of the strip: the whole series again.
    drag(overview, edge - 2, 900);
    await rest(viewer);
    expect(range(viewer)).toEqual(whole);
    expect(viewer.stats).toMatchObject({ exact: true, pointsInView: count });
    // That view was held in memory and drawn in the frame of the last move:
    // the panel under the chart says so too, without waiting for another.
    await frame();
    expect(hudText(container)).toContain("in view 2,000,000 of 2,000,000 points");
  });

  it("does the same from the left edge, holding the right one", async () => {
    const { viewer, overview, whole, count } = await opened();
    drag(overview, 4, 330);
    await rest(viewer);
    const narrowed = range(viewer);
    expect(Math.abs(narrowed.xMax - whole.xMax)).toBeLessThanOrEqual(columnWidth(viewer));
    const share = (narrowed.xMax - narrowed.xMin) / (whole.xMax - whole.xMin);
    expect(share).toBeGreaterThan(0.5);
    expect(share).toBeLessThan(0.68);
    expect(viewer.stats).toMatchObject({ exact: true, pending: false });
    drag(overview, onStrip(narrowed.xMin, whole) + 3, -50);
    await rest(viewer);
    expect(range(viewer)).toEqual(whole);
    expect(viewer.stats.pointsInView).toBe(count);
  });

  it("follows the pointer step by step in both directions, without flipping where it rests", async () => {
    const { viewer, overview, whole } = await opened();
    const fitColX = viewer._ladder[0].colX;
    const widthOf = (zi) => (800 * viewer._ladder[zi].colX) / fitColX;
    pointer(overview, "pointerdown", 800);
    const inward = [];
    for (let x = 800; x >= 150; x--) {
      pointer(overview, "pointermove", x);
      inward.push(viewer._zi);
      // The whole series is left as soon as this is a drag: seven columns,
      // and two that a step is held for.
      if (x >= 794) expect(viewer._zi).toBe(0);
      if (x <= 790) {
        expect(viewer._zi).toBeGreaterThan(0);
        // From there no other step is nearer the pointer by more than the
        // two columns.
        const off = Math.abs(widthOf(viewer._zi) - x);
        for (let other = 1; other < viewer._ladder.length; other++) {
          expect(off).toBeLessThanOrEqual(Math.abs(widthOf(other) - x) + 2);
        }
      }
      // And the left edge has not moved.
      expect(Math.abs(viewer.stats.xMin - whole.xMin)).toBeLessThanOrEqual(columnWidth(viewer));
    }
    expect(inward).toEqual([...inward].sort((a, b) => a - b));
    expect(new Set(inward).size).toBeGreaterThan(4);

    // Rest where the step last changed and tremble by a column: no change.
    const changedAt = 800 - inward.lastIndexOf(inward.at(-1) - 1) - 1;
    for (let x = 150; x <= changedAt + 1; x++) pointer(overview, "pointermove", x);
    let changes = 0;
    let step = viewer._zi;
    for (const wobble of [0, 1, 0, -1, 0, 1, -1, 1, 0, -1, 1]) {
      pointer(overview, "pointermove", changedAt + wobble);
      if (viewer._zi !== step) changes++;
      step = viewer._zi;
    }
    expect(changes).toBeLessThanOrEqual(1);

    const outward = [];
    for (let x = changedAt; x <= 800; x++) {
      pointer(overview, "pointermove", x);
      outward.push(viewer._zi);
    }
    pointer(overview, "pointerup", 800);
    expect(outward).toEqual([...outward].sort((a, b) => b - a));
    expect(viewer._zi).toBe(0);
    await rest(viewer);
    expect(range(viewer)).toEqual(whole);
  });

  it("gives a finger a wider hold on an edge than a mouse", async () => {
    const { viewer, overview, whole } = await opened();
    viewer.zoom(1, 400);
    await rest(viewer);
    const zi = viewer._zi;
    const width = viewer.stats.xMax - viewer.stats.xMin;
    // Twelve columns in from the right edge: inside the window for a mouse,
    // which moves it.
    const edge = () => onStrip(viewer.stats.xMax, whole);
    const from = edge() - 12;
    drag(overview, from, from - 60);
    await rest(viewer);
    expect(viewer._zi).toBe(zi);
    expect(viewer.stats.xMax - viewer.stats.xMin).toBe(width);
    expect(Math.abs(edge() - (from + 12 - 60))).toBeLessThan(1.5);
    // On the edge for a finger, which resizes it.
    const left = viewer.stats.xMin;
    drag(overview, edge() - 12, edge() - 212, { pointerType: "touch" });
    await rest(viewer);
    expect(viewer._zi).toBeGreaterThan(zi);
    expect(viewer.stats.xMax - viewer.stats.xMin).toBeLessThan(0.8 * width);
    expect(Math.abs(viewer.stats.xMin - left)).toBeLessThanOrEqual(columnWidth(viewer));
    expect(viewer.stats.exact).toBe(true);
    // A second finger on the strip meanwhile takes no part.
    pointer(overview, "pointerdown", 100, { pointerType: "touch" });
    const before = range(viewer);
    pointer(overview, "pointermove", 700, { pointerType: "touch", pointerId: 2 });
    expect(range(viewer)).toEqual(before);
    pointer(overview, "pointerup", 100, { pointerType: "touch" });
  });

  it("resizes from any drag inside the window that shows the whole series", async () => {
    const { viewer, overview, whole, count } = await opened();
    const share = () => (viewer.stats.xMax - viewer.stats.xMin) / (whole.xMax - whole.xMin);
    // Pressed in the middle and dragged left: the right edge comes in by as
    // much, to the nearest step, and the left edge stays.
    drag(overview, 400, 150);
    await rest(viewer);
    expect(share()).toBeGreaterThan(0.55);
    expect(share()).toBeLessThan(0.8);
    expect(Math.abs(viewer.stats.xMin - whole.xMin)).toBeLessThanOrEqual(columnWidth(viewer));
    expect(viewer.stats).toMatchObject({ exact: true, mode: "aligned", pending: false });
    expect(viewer.stats.pointsInView).toBeLessThan(count);
    viewer.reset();
    await rest(viewer);
    expect(range(viewer)).toEqual(whole);

    // Dragged right instead: the left edge comes in and the right one stays.
    drag(overview, 400, 650);
    await rest(viewer);
    expect(share()).toBeGreaterThan(0.55);
    expect(share()).toBeLessThan(0.8);
    expect(Math.abs(viewer.stats.xMax - whole.xMax)).toBeLessThanOrEqual(columnWidth(viewer));
    expect(viewer.stats.exact).toBe(true);
    viewer.reset();
    await rest(viewer);

    // Near one end and dragged towards the middle: from the nearer edge.
    drag(overview, 720, 480);
    await rest(viewer);
    // The right edge is 240 columns in: between the steps at 0.6 and 0.8.
    expect(share()).toBeGreaterThan(0.55);
    expect(share()).toBeLessThan(0.85);
    expect(Math.abs(viewer.stats.xMin - whole.xMin)).toBeLessThanOrEqual(columnWidth(viewer));
    expect(viewer.stats.exact).toBe(true);
    viewer.reset();
    await rest(viewer);

    // One drag, there and back and on to the other side: the whole series
    // again where it was pressed, then narrowing from the other edge.
    pointer(overview, "pointerdown", 400);
    for (let x = 400; x >= 100; x -= 10) pointer(overview, "pointermove", x);
    expect(share()).toBeLessThan(0.7);
    expect(Math.abs(viewer.stats.xMin - whole.xMin)).toBeLessThanOrEqual(columnWidth(viewer));
    for (let x = 100; x <= 400; x += 10) pointer(overview, "pointermove", x);
    expect(range(viewer)).toEqual(whole);
    for (let x = 400; x <= 700; x += 10) pointer(overview, "pointermove", x);
    expect(share()).toBeLessThan(0.7);
    expect(Math.abs(viewer.stats.xMax - whole.xMax)).toBeLessThanOrEqual(columnWidth(viewer));
    pointer(overview, "pointerup", 700);
    await rest(viewer);
    expect(viewer.stats.exact).toBe(true);
  });

  it("shows a short drag from the whole series, and not a press that trembles", async () => {
    const { viewer, overview, whole } = await opened();
    // Five columns are within what a press may tremble by.
    pointer(overview, "pointerdown", 300);
    for (const x of [301, 303, 305, 302]) pointer(overview, "pointermove", x);
    expect(viewer._zi).toBe(0);
    // Thirty are a drag, though the nearest step to a window thirty columns
    // narrower is still the whole series: the next step is taken, from the
    // left edge, which the pointer is moving away from.
    for (let x = 306; x <= 330; x++) pointer(overview, "pointermove", x);
    expect(viewer._zi).toBe(1);
    expect(Math.abs(viewer.stats.xMax - whole.xMax)).toBeLessThanOrEqual(columnWidth(viewer));
    // Trembling where it was left changes nothing more.
    let changes = 0;
    let step = viewer._zi;
    for (const x of [311, 310, 309, 308, 309, 310, 309, 308, 310, 309]) {
      pointer(overview, "pointermove", x);
      if (viewer._zi !== step) changes++;
      step = viewer._zi;
    }
    expect(changes).toBe(0);
    // Back where it was pressed, it is the whole series again.
    for (let x = 308; x >= 300; x--) pointer(overview, "pointermove", x);
    expect(viewer._zi).toBe(0);
    for (let x = 300; x <= 340; x++) pointer(overview, "pointermove", x);
    pointer(overview, "pointerup", 340);
    await rest(viewer);
    expect(viewer._zi).toBe(1);
    expect(viewer.stats).toMatchObject({ exact: true, mode: "aligned", pending: false });
    expect(viewer.stats.xMax - viewer.stats.xMin).toBeLessThan(whole.xMax - whole.xMin);

    // The same from an edge: a short pull inward takes the next step.
    viewer.reset();
    await rest(viewer);
    drag(overview, 797, 770);
    await rest(viewer);
    expect(viewer._zi).toBe(1);
    expect(Math.abs(viewer.stats.xMin - whole.xMin)).toBeLessThanOrEqual(columnWidth(viewer));
    expect(viewer.stats.exact).toBe(true);
  });

  it("takes the first step past 9 pixels of drag, 16 for a finger, and gives it back within 7 and 14", async () => {
    // The figures the try-it README states; a strip pixel is a column here.
    const { viewer, overview } = await opened();
    for (const [more, leave, back] of [
      [{}, 9, 7],
      [{ pointerType: "touch" }, 16, 14],
    ]) {
      // Half a pixel either side of each figure: on it, rounding decides.
      pointer(overview, "pointerdown", 300, more);
      for (let gone = 1; gone <= leave - 0.5; gone += 0.5) {
        pointer(overview, "pointermove", 300 + gone, more);
        expect(viewer._zi, `${gone} gone`).toBe(0);
      }
      pointer(overview, "pointermove", 300 + leave + 0.5, more);
      expect(viewer._zi).toBe(1);
      for (let gone = leave; gone >= back + 0.5; gone -= 0.5) {
        pointer(overview, "pointermove", 300 + gone, more);
        expect(viewer._zi, `back to ${gone}`).toBe(1);
      }
      pointer(overview, "pointermove", 300 + back - 0.5, more);
      expect(viewer._zi).toBe(0);
      // The same going left, from the other edge.
      pointer(overview, "pointermove", 300 - leave + 0.5, more);
      expect(viewer._zi).toBe(0);
      pointer(overview, "pointermove", 300 - leave - 0.5, more);
      expect(viewer._zi).toBe(1);
      pointer(overview, "pointermove", 300 - back - 0.5, more);
      expect(viewer._zi).toBe(1);
      pointer(overview, "pointermove", 300 - back + 0.5, more);
      expect(viewer._zi).toBe(0);
      pointer(overview, "pointerup", 300 - back, more);
    }
  });

  it("leaves the whole series alone on a click without a drag", async () => {
    const { viewer, overview, whole, count } = await opened();
    const moves = viewer._viewSeq;
    for (const more of [{}, { pointerType: "touch" }]) {
      for (const x of [400, 100, 795, 3]) {
        pointer(overview, "pointerdown", x, more);
        pointer(overview, "pointerup", x, more);
        // A press that trembles by a pixel is still a click.
        pointer(overview, "pointerdown", x, more);
        pointer(overview, "pointermove", x, more);
        pointer(overview, "pointermove", Math.min(800, x + 1), more);
        pointer(overview, "pointerup", x, more);
      }
    }
    expect(range(viewer)).toEqual(whole);
    // Not even a view that was left and come back to.
    expect(viewer._viewSeq).toBe(moves);
    await rest(viewer);
    expect(viewer.stats).toMatchObject({ exact: true, pointsInView: count });
  });

  it("still moves the window from inside it and centres it on a press outside", async () => {
    const { viewer, overview, whole } = await opened();
    viewer.zoom(4);
    await rest(viewer);
    const zi = viewer._zi;
    const before = range(viewer);
    const middle = onStrip((before.xMin + before.xMax) / 2, whole);
    drag(overview, middle, middle + 60);
    await rest(viewer);
    expect(viewer._zi).toBe(zi);
    const moved = onStrip(viewer.stats.xMin, whole) - onStrip(before.xMin, whole);
    expect(Math.abs(moved - 60)).toBeLessThan(1.5);
    pointer(overview, "pointerdown", 120);
    pointer(overview, "pointerup", 120);
    await rest(viewer);
    expect(viewer._zi).toBe(zi);
    const centre = onStrip((viewer.stats.xMin + viewer.stats.xMax) / 2, whole);
    expect(Math.abs(centre - 120)).toBeLessThan(1.5);
    expect(viewer.stats.exact).toBe(true);
  });

  it("shows by its cursor what a press would take hold of", async () => {
    const { viewer, overview, whole } = await opened();
    const hover = (x) => {
      pointer(overview, "pointermove", x);
      return overview.style.cursor;
    };
    // The whole series has nowhere to move to: every drag on the strip
    // changes the scale, and the cursor says so all the way across.
    for (const x of [2, 100, 400, 700, 798]) expect(hover(x)).toBe("ew-resize");
    pointer(overview, "pointerdown", 400);
    expect(overview.style.cursor).toBe("ew-resize");
    pointer(overview, "pointerup", 400);
    expect(overview.style.cursor).toBe("ew-resize");
    viewer.zoom(4);
    await rest(viewer);
    const left = onStrip(viewer.stats.xMin, whole);
    const right = onStrip(viewer.stats.xMax, whole);
    expect(hover(left)).toBe("ew-resize");
    expect(hover(right + 4)).toBe("ew-resize");
    expect(hover((left + right) / 2)).toBe("grab");
    expect(hover(left - 60)).toBe("pointer");
    // An edge keeps its cursor while it is dragged, wherever the pointer goes.
    const before = range(viewer);
    pointer(overview, "pointerdown", right - 1);
    pointer(overview, "pointermove", right + 40);
    expect(overview.style.cursor).toBe("ew-resize");
    pointer(overview, "pointermove", right - 1);
    pointer(overview, "pointerup", right - 1);
    expect(range(viewer)).toEqual(before);
    pointer(overview, "pointerdown", (left + right) / 2);
    expect(overview.style.cursor).toBe("grabbing");
    pointer(overview, "pointerup", (left + right) / 2);
    expect(overview.style.cursor).toBe("grab");
  });
});

describe("viewer: zooming where x is too coarse to tell buckets apart", () => {
  // A million samples 1e-5 apart at 1e16, where a double moves in steps of
  // 2: the whole series spans five distinct values of x, and a window of a
  // finer step has the same x at both ends.
  const count = 1_000_000;
  const coarse = () => reader.buildChartFile({ y: noise(count), xStart: 1e16, xStep: 1e-5 });
  /** x from the origin of what is under `column`, counted in columns and not through x. */
  const under = (viewer, column) => (viewer._k0 + column + 0.5) * viewer._ladder[viewer._zi].colX;

  it("steps through every level, keeping what is under the pointer there", async () => {
    const { viewer } = mount({ source: { bytes: coarse() } });
    expect(await settle(viewer.ready)).toMatchObject({ state: "resolved" });
    let aligned = 0;
    let indistinct = 0;
    while (viewer._zi < viewer._ladder.length - 1) {
      const zi = viewer._zi;
      const anchor = under(viewer, 300);
      viewer.zoom(1, 300);
      expect(viewer._zi).toBe(zi + 1);
      const step = viewer._ladder[viewer._zi];
      // Half a column for the whole column the view starts on.
      expect(Math.abs(under(viewer, 300) - anchor)).toBeLessThanOrEqual(step.colX * 0.5001);
      if (step.level < 0) continue;
      aligned++;
      await rest(viewer);
      expect(viewer.stats, `level ${step.level}`).toMatchObject({
        exact: true,
        mode: "aligned",
        failed: false,
      });
      if (viewer.stats.xMin === viewer.stats.xMax) indistinct++;
    }
    // Some of them are windows whose two ends x cannot tell apart.
    expect(aligned).toBeGreaterThan(6);
    expect(indistinct).toBeGreaterThan(1);
  });

  it("follows an edge of the strip's window through them", async () => {
    const { viewer, overview } = mount({ source: { bytes: coarse() } });
    expect(await settle(viewer.ready)).toMatchObject({ state: "resolved" });
    const left = viewer._k0 * viewer._ladder[0].colX;
    const event = (type, clientX) =>
      overview.dispatchEvent({
        type,
        clientX,
        pointerId: 1,
        pointerType: "mouse",
        button: 0,
        preventDefault() {},
      });
    event("pointerdown", 797);
    for (let x = 797; x >= 57; x -= 20) event("pointermove", x);
    event("pointerup", 57);
    await rest(viewer);
    const step = viewer._ladder[viewer._zi];
    // The right edge is 57 columns in from the left one: about 7% of the strip.
    const share = (viewer.columns * step.colX) / (viewer.columns * viewer._ladder[0].colX);
    expect(share).toBeGreaterThan(0.05);
    expect(share).toBeLessThan(0.1);
    expect(step.level).toBeGreaterThanOrEqual(0);
    expect(viewer.stats).toMatchObject({ exact: true, mode: "aligned", failed: false });
    // The left edge is held as far as the view's limits allow: the series
    // begins nine columns of the whole-series step in from it, and no view
    // reaches further before the data than half its width.
    const held = Math.max(left, -Math.floor(viewer.columns / 2) * step.colX);
    expect(Math.abs(viewer._k0 * step.colX - held)).toBeLessThanOrEqual(step.colX);
  });

  it("lands, where x is fine enough, on the viewport the reader's snap() names", async () => {
    const bytes = reader.buildChartFile({ y: noise(count), xStart: 1.7e9, xStep: 0.01 });
    const { viewer } = mount({ source: { bytes } });
    expect(await settle(viewer.ready)).toMatchObject({ state: "resolved" });
    let compared = 0;
    for (const [steps, column] of [
      [1, 400],
      [2, 13],
      [1, 799],
      [-1, 250],
      [3, 0],
      [2, 611],
      [-4, 77],
      [5, 400],
    ]) {
      const from = viewer._ladder[viewer._zi];
      const wanted = (viewer._k0 + column + 0.5) * from.colX;
      viewer.zoom(steps, column);
      const step = viewer._ladder[viewer._zi];
      if (step.level < 0 || step.m !== 1) continue;
      const leftEdge = wanted - (column + 0.5) * step.colX;
      const snapped = viewer.chart.snap({
        xMin: 1.7e9 + leftEdge,
        xMax: 1.7e9 + leftEdge + viewer.columns * step.colX,
        width: viewer.columns,
      });
      expect(snapped.aligned.level).toBe(step.level);
      // Unless the view's limits moved it.
      const half = Math.floor(viewer.columns / 2);
      if (viewer._k0 <= -half || snapped.aligned.firstBucket <= -half) continue;
      // Where the window's edge falls midway between two buckets, both are
      // nearest and either may be named.
      const between = Math.abs(((((leftEdge / step.colX) % 1) + 1) % 1) - 0.5) < 1e-6;
      if (between)
        expect(Math.abs(viewer._k0 - snapped.aligned.firstBucket)).toBeLessThanOrEqual(1);
      else expect(viewer._k0).toBe(snapped.aligned.firstBucket);
      if (!between) compared++;
    }
    expect(compared).toBeGreaterThan(3);
  });
});
