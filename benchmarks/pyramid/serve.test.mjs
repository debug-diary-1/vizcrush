import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import {
  confineToMount,
  createStaticServer,
  entityTag,
  ifRangeHolds,
  parseArgs,
  parseRange,
  planResponse,
  resolveMount,
} from "./serve.mjs";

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

describe("If-Range", () => {
  const etag = '"3e8-18c5a9e1f00"';

  it("lets a range through only for the current strong entity tag", () => {
    expect(ifRangeHolds(undefined, etag)).toBe(true);
    expect(ifRangeHolds("", etag)).toBe(true);
    expect(ifRangeHolds(etag, etag)).toBe(true);
    expect(ifRangeHolds(` ${etag} `, etag)).toBe(true);
    expect(ifRangeHolds('"3e8-18c5a9e1f01"', etag)).toBe(false);
    // If-Range compares strongly: a weak tag never matches, even its own.
    expect(ifRangeHolds(`W/${etag}`, etag)).toBe(false);
    expect(ifRangeHolds(`W/${etag}`, `W/${etag}`.slice(2))).toBe(false);
    // No Last-Modified is sent, so no date can be the current validator.
    expect(ifRangeHolds("Sat, 26 Dec 2026 02:00:00 GMT", etag)).toBe(false);
    expect(ifRangeHolds(etag, undefined)).toBe(false);
  });

  it("answers a stale validator with 200 and the whole resource", () => {
    const fresh = planResponse("bytes=10-19", 1000, { etag, ifRange: etag });
    expect(fresh.status).toBe(206);
    expect(fresh.headers.ETag).toBe(etag);
    expect(fresh.headers["Content-Range"]).toBe("bytes 10-19/1000");

    const stale = planResponse("bytes=10-19", 1000, { etag, ifRange: '"old"' });
    expect(stale.status).toBe(200);
    expect(stale.length).toBe(1000);
    expect(stale.headers.ETag).toBe(etag);
    expect(stale.headers["Content-Range"]).toBeUndefined();
    // Ranges are still on offer; only this request's validator was stale.
    expect(stale.headers["Accept-Ranges"]).toBe("bytes");
    // A range that could not be satisfied is not an error then either.
    expect(planResponse("bytes=5000-", 1000, { etag, ifRange: '"old"' }).status).toBe(200);
  });

  it("derives the tag from size and modification time", () => {
    expect(entityTag({ size: 1000, mtimeMs: 1700000000000.4 })).toBe('"3e8-18bcfe56800"');
    expect(entityTag({ size: 1001, mtimeMs: 1700000000000 })).not.toBe(
      entityTag({ size: 1000, mtimeMs: 1700000000000 }),
    );
    expect(entityTag({ size: 1000, mtimeMs: 1700000000001 })).not.toBe(
      entityTag({ size: 1000, mtimeMs: 1700000000000 }),
    );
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
    expect(preflight.headers.get("access-control-allow-headers")).toBe("Range, If-Range");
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

  it("paces a response shorter than one chunk at the configured rate", async () => {
    // 16 kbit/s is 2 bytes per millisecond: 1000 bytes are due over 500 ms,
    // and half of them not before 250 ms.
    const slow = createStaticServer({ root: directory, kbps: 16 });
    const { origin: slowOrigin } = await slow.listen(0);
    try {
      const response = await fetch(`${slowOrigin}/data.vzc`);
      const started = performance.now();
      const reader = response.body.getReader();
      let received = 0;
      let halfAt = null;
      const parts = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        received += value.length;
        if (halfAt === null && received >= 500) halfAt = performance.now() - started;
      }
      const took = performance.now() - started;
      expect(Buffer.concat(parts)).toEqual(body);
      expect(took).toBeGreaterThanOrEqual(400);
      expect(took).toBeLessThan(5000);
      expect(halfAt).toBeGreaterThanOrEqual(150);
      expect(slow.log.entries[0]).toMatchObject({ status: 200, bytes: 1000 });
    } finally {
      await slow.close();
    }
  });

  it("sends a strong ETag and serves a range only while If-Range still matches", async () => {
    const whole = await fetch(`${origin}/data.vzc`, { method: "HEAD" });
    const etag = whole.headers.get("etag");
    expect(etag).toBe(entityTag(statSync(join(directory, "data.vzc"))));
    expect(etag).toMatch(/^"[0-9a-f]+-[0-9a-f]+"$/u);
    expect(whole.headers.get("access-control-expose-headers")).toContain("ETag");

    const current = await fetch(`${origin}/data.vzc`, {
      headers: { Range: "bytes=100-299", "If-Range": etag },
    });
    expect(current.status).toBe(206);
    expect(current.headers.get("etag")).toBe(etag);
    expect(Buffer.from(await current.arrayBuffer())).toEqual(body.subarray(100, 300));

    const stale = await fetch(`${origin}/data.vzc`, {
      headers: { Range: "bytes=100-299", "If-Range": '"0-0"' },
    });
    expect(stale.status).toBe(200);
    expect(stale.headers.get("content-range")).toBeNull();
    expect(stale.headers.get("etag")).toBe(etag);
    expect(Buffer.from(await stale.arrayBuffer())).toEqual(body);
  });

  it("gives a file that was rewritten a new ETag, so an old If-Range gets the whole file", async () => {
    const path = join(directory, "changing.vzc");
    writeFileSync(path, body.subarray(0, 600));
    const before = (await fetch(`${origin}/changing.vzc`, { method: "HEAD" })).headers.get("etag");
    writeFileSync(path, body.subarray(0, 700));
    const after = await fetch(`${origin}/changing.vzc`, {
      headers: { Range: "bytes=0-9", "If-Range": before },
    });
    expect(after.status).toBe(200);
    expect(after.headers.get("etag")).not.toBe(before);
    expect((await after.arrayBuffer()).byteLength).toBe(700);
  });

  it("sends the bytes of the file its headers describe when the file is replaced meanwhile", async () => {
    // The response waits 150 ms before its body; the file is renamed over in
    // between, as a rebuild would, with other bytes of another length.
    const slow = createStaticServer({ root: directory, latencyMs: 150 });
    const { origin: slowOrigin } = await slow.listen(0);
    const path = join(directory, "replaced.vzc");
    const first = Buffer.alloc(5000, "a");
    const second = Buffer.alloc(3000, "b");
    try {
      writeFileSync(path, first);
      utimesSync(path, 1_700_000_000, 1_700_000_000);
      const tag = entityTag(statSync(path));
      const pending = fetch(`${slowOrigin}/replaced.vzc`, {
        headers: { Range: "bytes=1000-4999" },
      });
      // Not after a guessed delay: once the server has the original file
      // open. It logs a request when it has opened the file and read its
      // size and tag from it, and only then starts the 150 ms wait.
      const deadline = Date.now() + 10_000;
      while (slow.log.entries.length === 0) {
        if (Date.now() > deadline) throw new Error("the server never logged the request");
        await new Promise((done) => setTimeout(done, 1));
      }
      expect(slow.log.entries[0]).toMatchObject({ path: "/replaced.vzc", status: 206 });
      writeFileSync(`${path}.next`, second);
      renameSync(`${path}.next`, path);
      const response = await pending;
      expect(response.status).toBe(206);
      expect(response.headers.get("etag")).toBe(tag);
      expect(response.headers.get("content-range")).toBe("bytes 1000-4999/5000");
      const bytes = Buffer.from(await response.arrayBuffer());
      expect(bytes.equals(first.subarray(1000, 5000))).toBe(true);
      // The next request sees the new file, under its own tag.
      const next = await fetch(`${slowOrigin}/replaced.vzc`);
      expect(next.headers.get("etag")).not.toBe(tag);
      expect(Buffer.from(await next.arrayBuffer()).equals(second)).toBe(true);
    } finally {
      await slow.close();
    }
  });

  // Counted where the system lists a process's open files.
  const countable = existsSync("/proc/self/fd");
  it.skipIf(!countable)(
    "leaves no file open after HEAD, 416, an empty file and a client that goes away",
    async () => {
      const open = () => readdirSync("/proc/self/fd").length;
      const slow = createStaticServer({ root: directory, kbps: 64 });
      const { origin: slowOrigin } = await slow.listen(0);
      writeFileSync(join(directory, "empty.vzc"), "");
      try {
        const before = open();
        for (let i = 0; i < 20; i++) {
          await fetch(`${origin}/data.vzc`, { method: "HEAD" });
          await (await fetch(`${origin}/data.vzc`, { headers: { Range: "bytes=5000-" } })).text();
          await (await fetch(`${origin}/empty.vzc`)).text();
          await (await fetch(`${origin}/data.vzc`)).arrayBuffer();
          // 1,000 bytes at 8 kB/s take 125 ms: gone after 20.
          const gone = new AbortController();
          const request = fetch(`${slowOrigin}/data.vzc`, { signal: gone.signal });
          setTimeout(() => gone.abort(), 20);
          await request.then((response) => response.arrayBuffer()).catch(() => {});
        }
        await new Promise((done) => setTimeout(done, 300));
        // Sockets come and go; twenty rounds of leaked files would not.
        expect(open() - before).toBeLessThan(10);
      } finally {
        await slow.close();
      }
    },
  );
});

describe("symbolic links", () => {
  let base;
  let instance;
  let origin;

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), "vzc-serve-links-"));
    mkdirSync(join(base, "mount", "inner"), { recursive: true });
    mkdirSync(join(base, "outside"));
    writeFileSync(join(base, "outside", "secret.txt"), "outside the mount");
    writeFileSync(join(base, "mount", "inner", "data.txt"), "inside the mount");
    symlinkSync(join(base, "outside", "secret.txt"), join(base, "mount", "leak.txt"));
    symlinkSync(join(base, "outside"), join(base, "mount", "leakdir"));
    symlinkSync(join(base, "mount", "inner", "data.txt"), join(base, "mount", "alias.txt"));
    symlinkSync(join(base, "outside", "secret.txt"), join(base, "chosen.txt"));
    instance = createStaticServer({
      root: join(base, "mount"),
      // A mount whose own target is a link is what the operator asked for.
      mounts: { "/chosen.txt": join(base, "chosen.txt") },
    });
    ({ origin } = await instance.listen(0));
  });

  afterAll(async () => {
    await instance.close();
    rmSync(base, { recursive: true, force: true });
  });

  it("does not follow a link out of the mount", async () => {
    for (const path of ["/leak.txt", "/leakdir/secret.txt", "/leakdir/"]) {
      const response = await fetch(`${origin}${path}`);
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain("outside the mount");
    }
    expect(await confineToMount(join(base, "mount", "leak.txt"), join(base, "mount"))).toBeNull();
    expect(await confineToMount(join(base, "mount", "missing"), join(base, "mount"))).toBeNull();
  });

  it("follows a link that stays inside the mount, and a mount that is itself a link", async () => {
    const alias = await fetch(`${origin}/alias.txt`);
    expect(alias.status).toBe(200);
    expect(await alias.text()).toBe("inside the mount");
    expect(await (await fetch(`${origin}/inner/data.txt`)).text()).toBe("inside the mount");
    const chosen = await fetch(`${origin}/chosen.txt`);
    expect(chosen.status).toBe(200);
    expect(await chosen.text()).toBe("outside the mount");
  });
});
