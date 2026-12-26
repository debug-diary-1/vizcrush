// The viewer's promises and listeners, driven in Node against a small stand-in
// for the page: an element tree that records listeners, a canvas that draws
// nothing, and animation frames the test runs by hand. The reader is the real
// one, from source, reading files built here in memory.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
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
const context = new Proxy(
  {},
  {
    get: (target, key) =>
      key in target ? target[key] : key === "measureText" ? () => ({ width: 10 }) : nothing,
  },
);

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
    return context;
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
function mount(options = {}) {
  const container = new FakeElement();
  const viewer = mountViewer(container, options);
  viewers.push(viewer);
  const observer = observers.at(-1);
  observer.callback([{ target: observer.target, contentRect: { width: 800, height: 400 } }]);
  return { viewer, container };
}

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
  it("resolves after the exact whole-series paint", async () => {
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
