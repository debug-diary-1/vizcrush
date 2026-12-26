#!/usr/bin/env node
// A small static file server for chart-file measurements.
//
// It exists because the numbers in this directory depend on HTTP range
// behaviour being right and observable: every response is logged with its byte
// range, and the same process can delay or pace responses. It has no
// dependencies. It is a tool for measuring on this machine and nothing else:
// it listens on the loopback address by default, anyone who can reach it can
// read and clear its request log, and it must not be exposed to a network.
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

import { statSync, writeFileSync } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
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
 * With `etag`, the answer carries it, and a request's `If-Range` is honoured
 * as RFC 9110 section 13.1.5 says: the range is served only when the
 * validator is the resource's current strong entity tag; otherwise `Range` is
 * ignored and the whole resource is sent with 200, which is how a reader
 * learns that the file changed under it.
 *
 * @param {string | undefined | null} rangeHeader
 * @param {number} size
 * @param {{ ranges?: boolean, etag?: string, ifRange?: string | null }} [options]
 * @returns {{ status: 200 | 206 | 416, headers: Record<string, string>, start: number, end: number, length: number }}
 */
export function planResponse(rangeHeader, size, options = {}) {
  const ranges = options.ranges !== false && ifRangeHolds(options.ifRange, options.etag);
  const range = ranges ? parseRange(rangeHeader, size) : { kind: "whole" };
  const validator = options.etag ? { ETag: options.etag } : {};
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
        ...validator,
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
    headers: {
      ...validator,
      "Accept-Ranges": options.ranges !== false ? "bytes" : "none",
      "Content-Length": String(size),
    },
    start: 0,
    end: size - 1,
    length: size,
  };
}

/**
 * Whether an `If-Range` header lets the `Range` beside it be served. No
 * header: yes. A strong entity tag: only when it is the current one. A weak
 * tag never matches (If-Range compares strongly), and neither does a date,
 * because this server sends no `Last-Modified` to take one from.
 *
 * @param {string | undefined | null} header
 * @param {string | undefined} etag the resource's current strong entity tag
 */
export function ifRangeHolds(header, etag) {
  if (typeof header !== "string" || header.trim() === "") return true;
  return etag !== undefined && header.trim() === etag;
}

/**
 * A strong entity tag from a file's size and modification time: any write
 * that changes either gives the file a new tag.
 *
 * @param {{ size: number, mtimeMs: number }} info
 */
export function entityTag(info) {
  return `"${info.size.toString(16)}-${Math.round(info.mtimeMs).toString(16)}"`;
}

/**
 * The real path of `file` if it lies inside the real path of the mount it was
 * found under, else null. `resolveMount` confines a request by the text of
 * its path; this confines it by where the path leads, so a symbolic link
 * inside a mount cannot serve a file outside it. (The mount's own target may
 * be a link: whoever started the server chose it.)
 *
 * @param {string} file
 * @param {string} mountTarget
 * @returns {Promise<string | null>}
 */
export async function confineToMount(file, mountTarget) {
  let real;
  let base;
  try {
    [real, base] = await Promise.all([realpath(file), realpath(mountTarget)]);
  } catch {
    return null;
  }
  return real === base || real.startsWith(base + sep) ? real : null;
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
  return findMount(urlPath, mounts)?.file ?? null;
}

/**
 * As `resolveMount`, and which mount the file was found under.
 *
 * @param {string} urlPath
 * @param {{ prefix: string, target: string }[]} mounts longest prefix first
 * @returns {{ file: string, mount: { prefix: string, target: string } } | null}
 */
export function findMount(urlPath, mounts) {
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
    return { file: candidate, mount };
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
    "Access-Control-Allow-Headers": "Range, If-Range",
    "Access-Control-Expose-Headers": "Accept-Ranges, Content-Length, Content-Range, ETag",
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

    const found = findMount(path, mounts);
    let file = found?.file ?? null;
    let info = file ? await stat(file).catch(() => null) : null;
    if (file && info?.isDirectory()) {
      file = join(file, "index.html");
      info = await stat(file).catch(() => null);
    }
    // The file is opened by its real path, and only when that path is inside
    // the mount: a symbolic link must not lead out of what was mounted.
    if (file && info?.isFile()) file = await confineToMount(file, found.mount.target);
    // Opened once: the size and the entity tag in the headers are read from
    // the open file, and the body from the same one. A file replaced under
    // its name while a response is on its way (a rebuild renamed over it)
    // cannot put the new bytes under the old tag and length.
    const handle = file && info?.isFile() ? await open(file, "r").catch(() => null) : null;
    info = handle ? await handle.stat().catch(() => null) : null;
    const entry = { method: request.method, path, status: 404, range: null, bytes: 0, ms: 0 };
    entries.push(entry);
    if (!handle || !info?.isFile()) {
      await handle?.close();
      response.writeHead(404, cors).end("not found");
      return;
    }
    try {
      await send(request, response, handle, info, file, entry, started);
    } finally {
      // The stream closes the file when it ends; this is for every other way
      // out (HEAD, an empty body, an error before the stream exists).
      await handle.close().catch(() => {});
    }
  }

  async function send(request, response, handle, info, file, entry, started) {
    const plan = planResponse(request.headers.range, info.size, {
      ...settings,
      etag: entityTag(info),
      ifRange: request.headers["if-range"],
    });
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

    const stream = handle.createReadStream({
      start: plan.start,
      end: plan.end,
      highWaterMark: settings.kbps > 0 ? 16 * 1024 : 256 * 1024,
    });
    response.on("close", () => stream.destroy());
    const bytesPerMs = settings.kbps / 8;
    const bodyStarted = performance.now();
    // A paced body goes out in pieces of about 20 ms of bytes, each one when
    // the rate allows its last byte: a short response is delayed like a long
    // one, and timer slop does not accumulate against the schedule.
    const piece = bytesPerMs > 0 ? Math.max(64, Math.ceil(bytesPerMs * 20)) : Infinity;
    try {
      for await (const chunk of stream) {
        for (let offset = 0; offset < chunk.length && !response.destroyed; offset += piece) {
          const part = piece >= chunk.length ? chunk : chunk.subarray(offset, offset + piece);
          if (bytesPerMs > 0) {
            const due =
              (entry.bytes + part.length) / bytesPerMs - (performance.now() - bodyStarted);
            if (due > 1) await sleep(due);
            if (response.destroyed) break;
          }
          if (!response.write(part)) await drained(response);
          entry.bytes += part.length;
        }
        if (response.destroyed) break;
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
