#!/usr/bin/env node
// A small static file server for chart-file measurements.
//
// It exists because the numbers in this directory depend on HTTP range
// behaviour being right and observable: every response is logged with its byte
// range, and the same process can delay or pace responses. It has no
// dependencies and is not meant for production use.
//
//   node benchmarks/pyramid/serve.mjs --root examples/billion-points/dist \
//     --mount /data/seismic.vzc=/data/seismic-100m.vzc --port 8787
//
// Flags: --root <dir>  --mount <url-path>=<file-or-dir> (repeatable)
//        --port <n> (default 8787, 0 picks a free port)  --host <addr>
//        --kbps <kilobits per second, per response>  --latency-ms <n, per response>
//        --no-range (ignore Range and always send the whole file)
//        --isolate (send COOP/COEP headers, for a cross-origin isolated page)
//        --log-file <path> (write the request log as JSON on exit)  --quiet
//
// GET /__log returns the request log as JSON; GET /__log?reset=1 also clears it.

import { createReadStream, statSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".vzc": "application/octet-stream",
};

/**
 * Decide what a `Range` request header means for a resource of `size` bytes.
 *
 * Follows RFC 9110 section 14: a header that is absent, is not in bytes, is
 * malformed or asks for several ranges is ignored (the whole resource is
 * sent); a well-formed single range that cannot overlap the resource is
 * unsatisfiable (416).
 *
 * @param {string | undefined | null} header
 * @param {number} size
 * @returns {{ kind: "whole" } | { kind: "unsatisfiable" } | { kind: "partial", start: number, end: number }}
 */
export function parseRange(header, size) {
  if (typeof header !== "string") return { kind: "whole" };
  const match = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/iu.exec(header);
  if (!match) return { kind: "whole" };
  const [, firstText, lastText] = match;
  if (firstText === "" && lastText === "") return { kind: "whole" };

  if (firstText === "") {
    // Suffix range: the final `lastText` bytes.
    const suffix = Number(lastText);
    if (!Number.isSafeInteger(suffix)) return { kind: "whole" };
    if (suffix === 0 || size === 0) return { kind: "unsatisfiable" };
    return { kind: "partial", start: Math.max(0, size - suffix), end: size - 1 };
  }

  const start = Number(firstText);
  if (!Number.isSafeInteger(start)) return { kind: "whole" };
  let end = size - 1;
  if (lastText !== "") {
    const last = Number(lastText);
    if (!Number.isSafeInteger(last) || last < start) return { kind: "whole" };
    end = Math.min(last, size - 1);
  }
  if (start >= size) return { kind: "unsatisfiable" };
  return { kind: "partial", start, end };
}

/**
 * Status and headers for a GET or HEAD of a `size`-byte resource.
 *
 * @param {string | undefined | null} rangeHeader
 * @param {number} size
 * @param {{ ranges?: boolean }} [options]
 * @returns {{ status: 200 | 206 | 416, headers: Record<string, string>, start: number, end: number, length: number }}
 */
export function planResponse(rangeHeader, size, options = {}) {
  const ranges = options.ranges !== false;
  const range = ranges ? parseRange(rangeHeader, size) : { kind: "whole" };
  if (range.kind === "unsatisfiable") {
    return {
      status: 416,
      headers: { "Content-Range": `bytes */${size}`, "Content-Length": "0" },
      start: 0,
      end: -1,
      length: 0,
    };
  }
  if (range.kind === "partial") {
    const length = range.end - range.start + 1;
    return {
      status: 206,
      headers: {
        "Accept-Ranges": "bytes",
        "Content-Range": `bytes ${range.start}-${range.end}/${size}`,
        "Content-Length": String(length),
      },
      start: range.start,
      end: range.end,
      length,
    };
  }
  return {
    status: 200,
    headers: { "Accept-Ranges": ranges ? "bytes" : "none", "Content-Length": String(size) },
    start: 0,
    end: size - 1,
    length: size,
  };
}

/**
 * Map a request path to a file under one of the mounts, refusing anything that
 * escapes its mount.
 *
 * @param {string} urlPath decoded request path, starting with "/"
 * @param {{ prefix: string, target: string }[]} mounts longest prefix first
 * @returns {string | null}
 */
export function resolveMount(urlPath, mounts) {
  if (urlPath.includes("\0")) return null;
  for (const mount of mounts) {
    const exact = urlPath === mount.prefix;
    const under = mount.prefix.endsWith("/")
      ? urlPath.startsWith(mount.prefix)
      : urlPath.startsWith(`${mount.prefix}/`);
    if (!exact && !under) continue;
    const rest = urlPath.slice(mount.prefix.length);
    const candidate = normalize(join(mount.target, rest));
    if (candidate !== mount.target && !candidate.startsWith(mount.target + sep)) return null;
    return candidate;
  }
  return null;
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Wait until a response can take more bytes, or has gone away. */
function drained(response) {
  return new Promise((done) => {
    const settle = () => {
      response.off("drain", settle);
      response.off("close", settle);
      done(undefined);
    };
    response.once("drain", settle);
    response.once("close", settle);
  });
}

/**
 * @param {object} [options]
 * @param {string} [options.root] directory served at "/"
 * @param {Record<string, string>} [options.mounts] url path → file or directory
 * @param {number} [options.kbps] pace each response body at this many kilobits per second
 * @param {number} [options.latencyMs] wait this long before each response
 * @param {boolean} [options.ranges] false ignores Range and always sends the whole file
 * @param {boolean} [options.isolate] true adds the headers that make a page cross-origin isolated
 */
export function createStaticServer(options = {}) {
  const mounts = [];
  for (const [prefix, target] of Object.entries(options.mounts ?? {})) {
    mounts.push({
      prefix: prefix.startsWith("/") ? prefix : `/${prefix}`,
      target: resolve(target),
    });
  }
  if (options.root) mounts.push({ prefix: "/", target: resolve(options.root) });
  mounts.sort((a, b) => b.prefix.length - a.prefix.length);

  const settings = {
    kbps: options.kbps ?? 0,
    latencyMs: options.latencyMs ?? 0,
    ranges: options.ranges !== false,
  };
  /** @type {{ method: string, path: string, status: number, range: [number, number] | null, bytes: number, ms: number }[]} */
  let entries = [];

  const log = {
    get entries() {
      return entries;
    },
    reset() {
      entries = [];
    },
    /** @param {(entry: (typeof entries)[number]) => boolean} [filter] */
    summary(filter) {
      const picked = filter ? entries.filter(filter) : entries;
      return {
        requests: picked.length,
        bytes: picked.reduce((sum, entry) => sum + entry.bytes, 0),
        rangeRequests: picked.filter((entry) => entry.status === 206).length,
        entries: picked,
      };
    },
  };

  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Range",
    "Access-Control-Expose-Headers": "Accept-Ranges, Content-Length, Content-Range",
    "Cache-Control": "no-store",
    ...(options.isolate
      ? {
          "Cross-Origin-Opener-Policy": "same-origin",
          "Cross-Origin-Embedder-Policy": "require-corp",
          "Cross-Origin-Resource-Policy": "cross-origin",
        }
      : {}),
  };

  const server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      if (!response.headersSent) response.writeHead(500, cors);
      response.end(String(error?.message ?? error));
    });
  });

  async function handle(request, response) {
    const started = performance.now();
    const url = new URL(request.url ?? "/", "http://localhost");
    let path;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      response.writeHead(400, cors).end("bad path");
      return;
    }

    if (path === "/__log") {
      const body = JSON.stringify(log.summary());
      if (url.searchParams.has("reset")) log.reset();
      response
        .writeHead(200, {
          ...cors,
          "Content-Type": MIME[".json"],
          "Content-Length": Buffer.byteLength(body),
        })
        .end(body);
      return;
    }
    if (request.method === "OPTIONS") {
      response.writeHead(204, cors).end();
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { ...cors, Allow: "GET, HEAD, OPTIONS" }).end();
      return;
    }

    let file = resolveMount(path, mounts);
    let info = file ? await stat(file).catch(() => null) : null;
    if (file && info?.isDirectory()) {
      file = join(file, "index.html");
      info = await stat(file).catch(() => null);
    }
    const entry = { method: request.method, path, status: 404, range: null, bytes: 0, ms: 0 };
    entries.push(entry);
    if (!file || !info?.isFile()) {
      response.writeHead(404, cors).end("not found");
      return;
    }

    const plan = planResponse(request.headers.range, info.size, settings);
    entry.status = plan.status;
    if (plan.status === 206) entry.range = [plan.start, plan.end];
    const headers = {
      ...cors,
      ...plan.headers,
      "Content-Type": MIME[extname(file).toLowerCase()] ?? "application/octet-stream",
    };

    if (settings.latencyMs > 0) await sleep(settings.latencyMs);
    response.writeHead(plan.status, headers);
    if (request.method === "HEAD" || plan.length === 0) {
      response.end();
      entry.ms = performance.now() - started;
      return;
    }

    const stream = createReadStream(file, {
      start: plan.start,
      end: plan.end,
      highWaterMark: settings.kbps > 0 ? 16 * 1024 : 256 * 1024,
    });
    response.on("close", () => stream.destroy());
    const bytesPerMs = settings.kbps / 8;
    const bodyStarted = performance.now();
    try {
      for await (const chunk of stream) {
        if (response.destroyed) break;
        if (!response.write(chunk)) await drained(response);
        entry.bytes += chunk.length;
        if (bytesPerMs > 0) {
          // Pace against the schedule, so timer slop does not accumulate.
          const due = entry.bytes / bytesPerMs - (performance.now() - bodyStarted);
          if (due > 1) await sleep(due);
        }
      }
    } finally {
      response.end();
      entry.ms = performance.now() - started;
    }
  }

  return {
    server,
    log,
    settings,
    /** @returns {Promise<{ port: number, origin: string }>} */
    listen(port = 0, host = "127.0.0.1") {
      return new Promise((done, fail) => {
        server.once("error", fail);
        server.listen(port, host, () => {
          const address = server.address();
          const actual = typeof address === "object" && address ? address.port : port;
          done({ port: actual, origin: `http://${host}:${actual}` });
        });
      });
    },
    close() {
      return new Promise((done) => {
        server.closeAllConnections?.();
        server.close(() => done(undefined));
      });
    },
  };
}

/** @param {string[]} argv */
export function parseArgs(argv) {
  const options = { port: 8787, host: "127.0.0.1", mounts: {}, ranges: true, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${flag} needs a value`);
      return next;
    };
    if (flag === "--root") options.root = value();
    else if (flag === "--mount") {
      const spec = value();
      const cut = spec.indexOf("=");
      if (cut <= 0) throw new Error("--mount takes <url-path>=<file-or-dir>");
      options.mounts[spec.slice(0, cut)] = spec.slice(cut + 1);
    } else if (flag === "--port") options.port = Number(value());
    else if (flag === "--host") options.host = value();
    else if (flag === "--kbps") options.kbps = Number(value());
    else if (flag === "--latency-ms") options.latencyMs = Number(value());
    else if (flag === "--no-range") options.ranges = false;
    else if (flag === "--isolate") options.isolate = true;
    else if (flag === "--log-file") options.logFile = value();
    else if (flag === "--quiet") options.quiet = true;
    else throw new Error(`unknown flag ${flag}`);
  }
  return options;
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const options = parseArgs(process.argv.slice(2));
  if (!options.root && Object.keys(options.mounts).length === 0) options.root = process.cwd();
  for (const target of [options.root, ...Object.values(options.mounts)]) {
    if (target) statSync(target);
  }
  const instance = createStaticServer(options);
  const { origin } = await instance.listen(options.port, options.host);
  if (!options.quiet) {
    const pace = [
      options.kbps ? `${options.kbps} kbit/s` : null,
      options.latencyMs ? `${options.latencyMs} ms latency` : null,
      options.ranges ? null : "Range ignored",
    ].filter(Boolean);
    console.log(`serving on ${origin}${pace.length ? ` (${pace.join(", ")})` : ""}`);
    console.log(`request log: ${origin}/__log`);
  }
  const stop = () => {
    if (options.logFile) {
      writeFileSync(options.logFile, JSON.stringify(instance.log.summary(), null, 2));
    }
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
