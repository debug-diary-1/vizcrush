import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createStaticServer, parseArgs, parseRange, planResponse, resolveMount } from "./serve.mjs";

describe("parseRange", () => {
  it("sends the whole resource when the header is absent, foreign or malformed", () => {
    for (const header of [
      undefined,
      null,
      "",
      "items=0-5",
      "bytes=",
      "bytes=-",
      "bytes=a-b",
      "bytes=5",
      "bytes=1.5-3",
      "bytes=-5-",
      "bytes=0-1,4-5",
      "bytes=9-3",
      "bytes=99999999999999999999-",
    ]) {
      expect(parseRange(header, 100), String(header)).toEqual({ kind: "whole" });
    }
  });

  it("reads closed, open-ended and suffix ranges", () => {
    expect(parseRange("bytes=0-0", 100)).toEqual({ kind: "partial", start: 0, end: 0 });
    expect(parseRange("bytes=10-19", 100)).toEqual({ kind: "partial", start: 10, end: 19 });
    expect(parseRange("bytes=90-", 100)).toEqual({ kind: "partial", start: 90, end: 99 });
    expect(parseRange("bytes=-10", 100)).toEqual({ kind: "partial", start: 90, end: 99 });
    expect(parseRange(" Bytes = 1 - 2 ", 100)).toEqual({ kind: "partial", start: 1, end: 2 });
  });

  it("clamps the end and an oversized suffix to the resource", () => {
    expect(parseRange("bytes=95-200", 100)).toEqual({ kind: "partial", start: 95, end: 99 });
    expect(parseRange("bytes=-500", 100)).toEqual({ kind: "partial", start: 0, end: 99 });
  });

  it("reports ranges that cannot overlap the resource", () => {
    expect(parseRange("bytes=100-", 100)).toEqual({ kind: "unsatisfiable" });
    expect(parseRange("bytes=100-200", 100)).toEqual({ kind: "unsatisfiable" });
    expect(parseRange("bytes=-0", 100)).toEqual({ kind: "unsatisfiable" });
    expect(parseRange("bytes=0-", 0)).toEqual({ kind: "unsatisfiable" });
    expect(parseRange("bytes=-1", 0)).toEqual({ kind: "unsatisfiable" });
  });

  it("is exact beyond 32 bits, where a billion-sample file lives", () => {
    const size = 4_840_000_123;
    expect(parseRange("bytes=4294967296-4294967311", size)).toEqual({
      kind: "partial",
      start: 4_294_967_296,
      end: 4_294_967_311,
    });
    expect(parseRange("bytes=-16", size)).toEqual({
      kind: "partial",
      start: size - 16,
      end: size - 1,
    });
    expect(parseRange(`bytes=${size - 1}-`, size)).toEqual({
      kind: "partial",
      start: size - 1,
      end: size - 1,
    });
  });
});

describe("planResponse", () => {
  it("answers a range with 206 and a matching Content-Range", () => {
    expect(planResponse("bytes=10-19", 100)).toEqual({
      status: 206,
      headers: {
        "Accept-Ranges": "bytes",
        "Content-Range": "bytes 10-19/100",
        "Content-Length": "10",
      },
      start: 10,
      end: 19,
      length: 10,
    });
  });

  it("answers no range with 200 and advertises range support", () => {
    const plan = planResponse(undefined, 100);
    expect(plan.status).toBe(200);
    expect(plan.headers).toEqual({ "Accept-Ranges": "bytes", "Content-Length": "100" });
    expect(plan.length).toBe(100);
  });

  it("answers an unsatisfiable range with 416 and the resource size", () => {
    const plan = planResponse("bytes=100-", 100);
    expect(plan.status).toBe(416);
    expect(plan.headers["Content-Range"]).toBe("bytes */100");
    expect(plan.length).toBe(0);
  });

  it("ignores Range when ranges are switched off", () => {
    const plan = planResponse("bytes=10-19", 100, { ranges: false });
    expect(plan.status).toBe(200);
    expect(plan.headers).toEqual({ "Accept-Ranges": "none", "Content-Length": "100" });
    expect([plan.start, plan.end]).toEqual([0, 99]);
  });
});

describe("resolveMount", () => {
  const mounts = [
    { prefix: "/data/a.vzc", target: `${sep}files${sep}a.vzc` },
    { prefix: "/", target: `${sep}site` },
  ];

  it("prefers the longest mount and maps the rest under the root", () => {
    expect(resolveMount("/data/a.vzc", mounts)).toBe(`${sep}files${sep}a.vzc`);
    expect(resolveMount("/assets/app.js", mounts)).toBe(`${sep}site${sep}assets${sep}app.js`);
    expect(resolveMount("/", mounts)).toBe(`${sep}site`);
  });

  it("refuses paths that climb out of a mount", () => {
    expect(resolveMount("/../etc/passwd", mounts)).toBeNull();
    expect(resolveMount("/assets/../../etc/passwd", mounts)).toBeNull();
    expect(resolveMount("/a\0b", mounts)).toBeNull();
  });

  it("does not treat a file mount as a prefix of its neighbours", () => {
    expect(resolveMount("/data/a.vzc.bak", mounts)).toBe(`${sep}site${sep}data${sep}a.vzc.bak`);
  });
});

describe("parseArgs", () => {
  it("reads every flag", () => {
    expect(
      parseArgs([
        "--root",
        "site",
        "--mount",
        "/d.vzc=/tmp/d.vzc",
        "--port",
        "0",
        "--kbps",
        "20000",
        "--latency-ms",
        "40",
        "--no-range",
        "--quiet",
      ]),
    ).toEqual({
      port: 0,
      host: "127.0.0.1",
      root: "site",
      mounts: { "/d.vzc": "/tmp/d.vzc" },
      kbps: 20000,
      latencyMs: 40,
      ranges: false,
      quiet: true,
    });
  });

  it("rejects unknown flags and missing values", () => {
    expect(() => parseArgs(["--nope"])).toThrow(/unknown flag/u);
    expect(() => parseArgs(["--port"])).toThrow(/needs a value/u);
    expect(() => parseArgs(["--mount", "nopath"])).toThrow(/--mount takes/u);
  });
});

describe("server", () => {
  const body = Buffer.from(Array.from({ length: 1000 }, (_, index) => index % 251));
  let directory;
  let instance;
  let origin;

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), "vzc-serve-"));
    writeFileSync(join(directory, "data.vzc"), body);
    writeFileSync(join(directory, "index.html"), "<!doctype html><title>t</title>");
    instance = createStaticServer({
      root: directory,
      mounts: { "/alias.vzc": join(directory, "data.vzc") },
    });
    ({ origin } = await instance.listen(0));
  });

  afterAll(async () => {
    await instance.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("serves a byte range with 206 and the right bytes", async () => {
    instance.log.reset();
    const response = await fetch(`${origin}/data.vzc`, { headers: { Range: "bytes=100-299" } });
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 100-299/1000");
    expect(response.headers.get("content-length")).toBe("200");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-expose-headers")).toContain("Content-Range");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(body.subarray(100, 300));
    expect(instance.log.summary()).toMatchObject({ requests: 1, bytes: 200, rangeRequests: 1 });
    expect(instance.log.entries[0]).toMatchObject({
      path: "/data.vzc",
      status: 206,
      range: [100, 299],
    });
  });

  it("serves the whole file with 200 and through a file mount", async () => {
    const response = await fetch(`${origin}/alias.vzc`);
    expect(response.status).toBe(200);
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(body);
  });

  it("answers HEAD with headers only", async () => {
    instance.log.reset();
    const response = await fetch(`${origin}/data.vzc`, { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe("1000");
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect((await response.arrayBuffer()).byteLength).toBe(0);
    expect(instance.log.summary()).toMatchObject({ requests: 1, bytes: 0 });
  });

  it("answers 416, 404, 405 and preflight", async () => {
    const past = await fetch(`${origin}/data.vzc`, { headers: { Range: "bytes=1000-" } });
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe("bytes */1000");
    expect((await fetch(`${origin}/missing.vzc`)).status).toBe(404);
    expect((await fetch(`${origin}/data.vzc`, { method: "POST" })).status).toBe(405);
    const preflight = await fetch(`${origin}/data.vzc`, { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-headers")).toBe("Range");
  });

  it("serves index.html for a directory and exposes the log", async () => {
    const page = await fetch(`${origin}/`);
    expect(page.headers.get("content-type")).toContain("text/html");
    instance.log.reset();
    await (await fetch(`${origin}/data.vzc`, { headers: { Range: "bytes=0-15" } })).arrayBuffer();
    const log = await (await fetch(`${origin}/__log?reset=1`)).json();
    expect(log).toMatchObject({ requests: 1, bytes: 16, rangeRequests: 1 });
    expect(instance.log.entries).toHaveLength(0);
  });

  it("ignores Range when asked to, as a host without range support would", async () => {
    const plain = createStaticServer({ root: directory, ranges: false });
    const { origin: plainOrigin } = await plain.listen(0);
    try {
      const response = await fetch(`${plainOrigin}/data.vzc`, { headers: { Range: "bytes=0-9" } });
      expect(response.status).toBe(200);
      expect(response.headers.get("accept-ranges")).toBe("none");
      expect((await response.arrayBuffer()).byteLength).toBe(1000);
    } finally {
      await plain.close();
    }
  });

  it("delays a response by the configured latency and still sends every byte", async () => {
    // 800 kbit/s is 100 bytes per millisecond: 1000 bytes add about 10 ms.
    const slow = createStaticServer({ root: directory, kbps: 800, latencyMs: 40 });
    const { origin: slowOrigin } = await slow.listen(0);
    try {
      const started = performance.now();
      const response = await fetch(`${slowOrigin}/data.vzc`, { headers: { Range: "bytes=0-999" } });
      const headersAfter = performance.now() - started;
      expect(Buffer.from(await response.arrayBuffer())).toEqual(body);
      expect(headersAfter).toBeGreaterThanOrEqual(35);
    } finally {
      await slow.close();
    }
  });
});
