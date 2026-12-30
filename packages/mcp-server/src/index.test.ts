import { afterEach, beforeEach, describe, test, expect } from "vite-plus/test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, TOOLS } from "./index.js";
import { handleLttb, handleMinMaxLttb, handleAutoDownsample } from "./tools/downsample.js";
import { handleHistogram, handleBin2d } from "./tools/bin.js";
import { handleBin3d } from "./tools/spatial3d.js";
import { bin1dCore, bin2dCore } from "@vizcrush/bin";
import { bin3dCore } from "@vizcrush/bin3d";
import { handleStats, handleNormalize, handleSort } from "./tools/stats.js";
import { handleCapabilities, handleBenchmark } from "./tools/utils.js";
import { handleBuildIndex, handleQueryRange } from "./tools/spatial.js";
import { handleDeleteIndex } from "./tools/index-lifecycle.js";
import { SpatialIndexRegistry } from "./tools/spatial-index-registry.js";
import { handleFileInspect, handleFileLoad } from "./tools/file-input.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  delete process.env.VIZCRUSH_ALLOWED_DIRS;
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("MCP tool registry wiring", () => {
  test("every descriptor has a unique name", () => {
    const names = TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.length).toBe(24);
  });

  test("createServer + a real client round-trip lists and calls a tool", async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createServer({ toolset: "full" });
    const client = new Client({ name: "test-client", version: "0.0.0" });

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(TOOLS.map((t) => t.name).sort());

    const x = Array.from({ length: 100 }, (_, i) => i);
    const y = Array.from({ length: 100 }, (_, i) => Math.sin(i * 0.1));
    const result = await client.callTool({
      name: "vizcrush_lttb",
      arguments: { x, y, target_points: 20, backend: "auto" },
    });
    const parsed = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    expect(parsed.output_length).toBe(20);

    await client.close();
    await server.close();
  });
});

describe("MCP failure contract", () => {
  async function connect(options: Parameters<typeof createServer>[0] = { toolset: "full" }) {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createServer(options);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return {
      client,
      close: async () => {
        await client.close();
        await server.close();
      },
    };
  }

  function body(result: unknown) {
    return JSON.parse((result as { content: Array<{ text: string }> }).content[0].text);
  }

  test("a precondition failure is an isError response with a stable code", async () => {
    const { client, close } = await connect();

    const unsorted = await client.callTool({
      name: "vizcrush_lttb",
      arguments: { x: [0, 2, 1, 3], y: [0, 1, 2, 3], target_points: 2 },
    });
    expect(unsorted.isError).toBe(true);
    expect(body(unsorted).error).toMatchObject({
      code: "ERR_UNSORTED_X",
      hint: expect.any(String),
    });

    const mismatched = await client.callTool({
      name: "vizcrush_bin2d",
      arguments: { x: [0, 1, 2], y: [0, 1] },
    });
    expect(mismatched.isError).toBe(true);
    expect(body(mismatched).error.code).toBe("ERR_LENGTH_MISMATCH");

    await close();
  });

  test("failures the SDK raises before a handler runs carry a code too", async () => {
    const { client, close } = await connect({ toolset: "core" });

    const invalid = await client.callTool({
      name: "vizcrush_auto_downsample",
      arguments: { x: [0, 1], y: "nope", target_points: 1 },
    });
    expect(invalid.isError).toBe(true);
    expect(body(invalid).error).toMatchObject({
      code: "ERR_INVALID_INPUT",
      message: expect.stringContaining("y"),
    });
    expect(body(invalid).error.message).toContain("target_points");

    const outsideToolset = await client.callTool({ name: "vizcrush_lttb", arguments: {} });
    expect(outsideToolset.isError).toBe(true);
    expect(body(outsideToolset).error).toMatchObject({
      code: "ERR_UNKNOWN_TOOL",
      hint: expect.stringContaining("full"),
    });

    const unknown = await client.callTool({ name: "vizcrush_nope", arguments: {} });
    expect(body(unknown).error).toMatchObject({
      code: "ERR_UNKNOWN_TOOL",
      hint: expect.not.stringContaining("full"),
    });

    await close();
  });

  test("the index detail resource reads a stored index and rejects a missing one", async () => {
    const { client, close } = await connect();
    await client.callTool({
      name: "vizcrush_build_index",
      arguments: { x: [0, 1], y: [2, 3], index_id: "my pts" },
    });

    // "." cannot round-trip through a URI, so it is not offered as one.
    await client.callTool({
      name: "vizcrush_build_index",
      arguments: { x: [0, 1], y: [2, 3], index_id: "." },
    });

    const listed = (await client.listResources()).resources.map((resource) => resource.uri);
    expect(listed).toContain("vizcrush://indexes/my%20pts");
    expect(listed.filter((uri) => uri.startsWith("vizcrush://indexes/"))).toHaveLength(1);

    const detail = await client.readResource({ uri: "vizcrush://indexes/my%20pts" });
    expect(JSON.parse((detail.contents[0] as { text: string }).text)).toMatchObject({
      index_id: "my pts",
      point_count: 2,
    });

    await expect(client.readResource({ uri: "vizcrush://indexes/gone" })).rejects.toMatchObject({
      code: -32002,
      data: { code: "ERR_INDEX_NOT_FOUND" },
    });

    await close();
  });

  test("3D indexes are listed and readable under vizcrush://indexes3d", async () => {
    const { client, close } = await connect();
    await client.callTool({
      name: "vizcrush_build_index_3d",
      arguments: { x: [0, 1], y: [2, 3], z: [4, 5], index_id: "cloud" },
    });
    const read = async (uri: string) =>
      JSON.parse(((await client.readResource({ uri })).contents[0] as { text: string }).text);

    const all = await read("vizcrush://indexes3d");
    expect(all.usage).toMatchObject({ entries: 1 });
    expect(all.indexes).toEqual([
      expect.objectContaining({ index_id: "cloud", point_count: 2, approx_bytes: 64 }),
    ]);
    // 2D and 3D ids are separate namespaces, so the 2D listing stays empty.
    expect((await read("vizcrush://indexes")).indexes).toEqual([]);

    const listed = (await client.listResources()).resources.map((resource) => resource.uri);
    expect(listed).toContain("vizcrush://indexes3d/cloud");
    expect(await read("vizcrush://indexes3d/cloud")).toMatchObject({
      index_id: "cloud",
      bounds: expect.objectContaining({ zMin: expect.any(Number) }),
    });

    await expect(client.readResource({ uri: "vizcrush://indexes3d/gone" })).rejects.toMatchObject({
      code: -32002,
      data: { code: "ERR_INDEX_NOT_FOUND", message: expect.stringContaining("3d") },
    });

    await close();
  });

  test("the core toolset, which has no 3D tools, exposes no 3D resources", async () => {
    const { client, close } = await connect({ toolset: "core" });
    const listed = (await client.listResources()).resources.map((resource) => resource.uri);
    expect(listed).toEqual(["vizcrush://indexes"]);
    await close();
  });

  test("an empty spatial match succeeds; a missing index fails", async () => {
    const { client, close } = await connect();
    await client.callTool({
      name: "vizcrush_build_index",
      arguments: { x: [0, 1], y: [0, 1], index_id: "pts" },
    });
    const box = { x_min: 50, x_max: 60, y_min: 50, y_max: 60 };

    const empty = await client.callTool({
      name: "vizcrush_query_range",
      arguments: { index_id: "pts", ...box },
    });
    expect(empty.isError).toBeFalsy();
    expect(body(empty)).toMatchObject({ count: 0, total_count: 0 });

    const missing = await client.callTool({
      name: "vizcrush_query_range",
      arguments: { index_id: "gone", ...box },
    });
    expect(missing.isError).toBe(true);
    expect(body(missing).error.code).toBe("ERR_INDEX_NOT_FOUND");

    await close();
  });

  test("the core toolset registers a subset of the full table", async () => {
    const { client, close } = await connect({ toolset: "core" });
    const names = (await client.listTools()).tools.map((tool) => tool.name);

    expect(names).toHaveLength(12);
    expect(names).toContain("vizcrush_auto_downsample");
    expect(names).toContain("vizcrush_histogram");
    expect(names).not.toContain("vizcrush_lttb");
    for (const name of names) expect(TOOLS.map((tool) => tool.name)).toContain(name);

    await close();
  });

  test("core is the default toolset; full is opt-in by option or environment", async () => {
    const saved = process.env.VIZCRUSH_MCP_TOOLSET;
    const count = async (options: Parameters<typeof createServer>[0]) => {
      const { client, close } = await connect(options);
      const { tools } = await client.listTools();
      await close();
      return tools.length;
    };
    try {
      delete process.env.VIZCRUSH_MCP_TOOLSET;
      expect(await count({})).toBe(12);
      expect(await count({ toolset: "full" })).toBe(TOOLS.length);

      process.env.VIZCRUSH_MCP_TOOLSET = "full";
      expect(await count({})).toBe(TOOLS.length);

      process.env.VIZCRUSH_MCP_TOOLSET = "everything";
      expect(await count({})).toBe(12);
    } finally {
      if (saved === undefined) delete process.env.VIZCRUSH_MCP_TOOLSET;
      else process.env.VIZCRUSH_MCP_TOOLSET = saved;
    }
  });
});

describe("MCP downsample tools", () => {
  test("downsamplers reject unsorted x but auto_downsample accepts it for scatter", () => {
    const x = [3, 1, 2, 0];
    const y = [0, 1, 2, 3];

    expect(() => handleAutoDownsample({ x, y, target_points: 2 })).toThrow(
      expect.objectContaining({ code: "ERR_UNSORTED_X" }),
    );
    expect(() =>
      handleAutoDownsample({ x, y, target_points: 2, data_hint: "scatter" }),
    ).not.toThrow();
    expect(() => handleAutoDownsample({ x: [], y: [], target_points: 2 })).toThrow(
      expect.objectContaining({ code: "ERR_EMPTY_INPUT" }),
    );
  });

  const x = Array.from({ length: 100 }, (_, i) => i);
  const y = Array.from({ length: 100 }, (_, i) => Math.sin(i * 0.1));

  test("vizcrush_lttb returns correct structure", async () => {
    const result = await handleLttb({ x, y, target_points: 20, backend: "auto" });
    expect(result.x.length).toBe(20);
    expect(result.y.length).toBe(20);
    expect(result.original_length).toBe(100);
    expect(result.output_length).toBe(20);
    expect(result.algorithm).toBe("lttb");
    expect(result.reason).toBe("auto-size-threshold");
    expect(typeof result.elapsed_ms).toBe("number");
    expect(result.x[0]).toBe(0); // first preserved
    expect(result.x[19]).toBe(99); // last preserved
  });

  test("vizcrush_minmax_lttb returns result", async () => {
    const result = await handleMinMaxLttb({ x, y, target_points: 10, backend: "auto" });
    expect(result.output_length).toBe(10);
    expect(result.algorithm).toBe("minmax_lttb");
  });

  test("backend_used reflects what actually ran, not just the request", async () => {
    const forcedJs = await handleLttb({ x, y, target_points: 20, backend: "js" });
    expect(forcedJs.backend_used).toBe("js");

    // 100 points is below the kernel's default auto-threshold (1000), so
    // 'auto' legitimately resolves to the JS core here — deterministic
    // regardless of whether a WASM binary happens to be built in this
    // environment, unlike forcing 'wasm' would be.
    const auto = await handleLttb({ x, y, target_points: 20, backend: "auto" });
    expect(auto.backend_used).toBe("js");
  });

  test("vizcrush_auto_downsample selects algorithm by hint", () => {
    const ts = handleAutoDownsample({ x, y, target_points: 10, data_hint: "time_series" });
    expect(ts.algorithm).toBe("lttb");

    const fin = handleAutoDownsample({ x, y, target_points: 10, data_hint: "financial" });
    expect(fin.algorithm).toBe("minmax_lttb");

    const scatter = handleAutoDownsample({ x, y, target_points: 10, data_hint: "scatter" });
    expect(scatter.algorithm).toBe("m4");
  });

  test("threshold >= input returns all", async () => {
    const result = await handleLttb({
      x: [1, 2, 3],
      y: [4, 5, 6],
      target_points: 10,
      backend: "auto",
    });
    expect(result.x.length).toBe(3);
  });
});

describe("MCP bin tools", () => {
  test("vizcrush_histogram", () => {
    const data = Array.from({ length: 100 }, (_, i) => i);
    const result = handleHistogram({ data, bins: 10 });
    expect(result.counts.length).toBe(10);
    expect(result.edges.length).toBe(11);
    const total = result.counts.reduce((a: number, b: number) => a + b, 0);
    expect(total).toBe(100);
  });

  test("vizcrush_bin2d", () => {
    const x = Array.from({ length: 50 }, (_, i) => i);
    const y = Array.from({ length: 50 }, (_, i) => i);
    const result = handleBin2d({ x, y, x_bins: 4, y_bins: 4 });
    expect(result.grid.length).toBe(4);
    expect(result.grid[0].length).toBe(4);
    expect(result.x_edges.length).toBe(5);
    expect(result.max_count).toBeGreaterThan(0);
  });

  test("vizcrush_bin3d", () => {
    const x = Array.from({ length: 50 }, (_, i) => i % 10);
    const y = Array.from({ length: 50 }, (_, i) => (i * 3) % 10);
    const z = Array.from({ length: 50 }, (_, i) => (i * 7) % 10);
    const result = handleBin3d({ x, y, z, x_bins: 2, y_bins: 2, z_bins: 2 });
    expect(result.grid.length).toBe(8);
    const total = result.grid.reduce((a: number, b: number) => a + b, 0);
    expect(total).toBe(50);
  });

  // Each handler must produce the same numbers as the shared core it now calls,
  // proving the former two copies can no longer drift.
  test("handlers agree with the shared cores", () => {
    const data = Array.from({ length: 100 }, (_, i) => i);
    const h = handleHistogram({ data, bins: 10 });
    const c = bin1dCore(new Float64Array(data), 10);
    expect(h.counts).toEqual(Array.from(c.counts));
    expect(h.edges).toEqual(Array.from(c.edges));

    const x = Array.from({ length: 50 }, (_, i) => i);
    const y = Array.from({ length: 50 }, (_, i) => i);
    const b2 = handleBin2d({ x, y, x_bins: 4, y_bins: 4 });
    const c2 = bin2dCore(new Float64Array(x), new Float64Array(y), 4, 4, NaN, NaN, NaN, NaN);
    for (let yi = 0; yi < 4; yi++)
      for (let xi = 0; xi < 4; xi++) expect(b2.grid[yi][xi]).toBe(c2.grid[yi * 4 + xi]);

    const z = Array.from({ length: 50 }, (_, i) => (i * 7) % 10);
    const b3 = handleBin3d({
      x: x.map((v) => v % 10),
      y: y.map((v) => v % 10),
      z,
      x_bins: 2,
      y_bins: 2,
      z_bins: 2,
    });
    const c3 = bin3dCore(
      new Float64Array(x.map((v) => v % 10)),
      new Float64Array(y.map((v) => v % 10)),
      new Float64Array(z),
      { xBins: 2, yBins: 2, zBins: 2 },
    );
    expect(b3.grid).toEqual(Array.from(c3.grid));
  });
});

describe("MCP stats tools", () => {
  test("vizcrush_stats", () => {
    const result = handleStats({ data: [1, 2, 3, 4, 5], percentiles: [50] });
    expect(result.count).toBe(5);
    expect(result.min).toBe(1);
    expect(result.max).toBe(5);
    expect(result.mean).toBe(3);
    expect(result.percentiles.p50).toBe(3);
  });

  test("vizcrush_normalize", () => {
    const result = handleNormalize({ data: [0, 50, 100] });
    expect(result.data).toEqual([0, 0.5, 1]);
  });

  test("vizcrush_sort ascending", () => {
    const result = handleSort({ data: [5, 3, 1, 4, 2], descending: false });
    expect(result.data).toEqual([1, 2, 3, 4, 5]);
  });

  test("vizcrush_sort descending", () => {
    const result = handleSort({ data: [5, 3, 1, 4, 2], descending: true });
    expect(result.data).toEqual([5, 4, 3, 2, 1]);
  });
});

describe("MCP utility tools", () => {
  test("vizcrush_capabilities probes the real runtime", async () => {
    const result = await handleCapabilities();
    // Node has WebAssembly and no WebGPU — the probe must say so, not a
    // hard-coded table.
    expect(result.wasm).toBe(true);
    expect(result.webgpu).toBe(false);
    expect(result).toHaveProperty("wasm_simd");
    expect(result.runtime).toMatch(/^node v/);
  });

  test("vizcrush_benchmark", () => {
    const result = handleBenchmark({ data_size: 1000, algorithms: ["lttb"] });
    expect(result.data_size).toBe(1000);
    expect(result.results.lttb).toBeDefined();
    expect(typeof result.results.lttb.median_ms).toBe("number");
  });
});

describe("MCP spatial tools", () => {
  let registry: SpatialIndexRegistry;

  beforeEach(() => {
    registry = new SpatialIndexRegistry();
  });

  test("registries isolate server state and id counters", () => {
    const other = new SpatialIndexRegistry();
    const first = handleBuildIndex(registry, { x: [0], y: [0] });
    const second = handleBuildIndex(other, { x: [1], y: [1] });

    expect(first.index_id).toBe("idx_0");
    expect(second.index_id).toBe("idx_0");
    expect(registry.list("2d")).toHaveLength(1);
    expect(other.list("2d")).toHaveLength(1);
    expect(registry.detail(second.index_id, "2d")).toMatchObject({ sample_points: [{ x: 0 }] });
    expect(other.detail(first.index_id, "2d")).toMatchObject({ sample_points: [{ x: 1 }] });
  });

  test("build_index + query_range round-trip", () => {
    const x = Array.from({ length: 100 }, (_, i) => i);
    const y = Array.from({ length: 100 }, (_, i) => i);

    const buildResult = handleBuildIndex(registry, { x, y, index_id: "test_idx" });
    expect(buildResult.index_id).toBe("test_idx");
    expect(buildResult.point_count).toBe(100);

    const queryResult = handleQueryRange(registry, {
      index_id: "test_idx",
      x_min: 10,
      x_max: 20,
      y_min: 10,
      y_max: 20,
    });
    expect(queryResult.count).toBeGreaterThan(0);
    for (const idx of queryResult.indices) {
      expect(x[idx]).toBeGreaterThanOrEqual(10);
      expect(x[idx]).toBeLessThanOrEqual(20);
    }
  });

  test("query_range with an unknown index throws ERR_INDEX_NOT_FOUND", () => {
    expect(() =>
      handleQueryRange(registry, {
        index_id: "nonexistent",
        x_min: 0,
        x_max: 1,
        y_min: 0,
        y_max: 1,
      }),
    ).toThrow(expect.objectContaining({ code: "ERR_INDEX_NOT_FOUND" }));
  });

  test("build_index rejects coordinate arrays of different lengths", () => {
    expect(() => handleBuildIndex(registry, { x: [0, 1, 2], y: [0, 1] })).toThrow(
      expect.objectContaining({ code: "ERR_LENGTH_MISMATCH" }),
    );
  });

  test("build_index reports its approximate size and what it evicted", () => {
    const small = new SpatialIndexRegistry(1);
    const first = handleBuildIndex(small, { x: [0, 1], y: [0, 1] });
    const second = handleBuildIndex(small, { x: [2, 3], y: [2, 3] });

    expect(first.approx_bytes).toBeGreaterThan(0);
    expect(first.evicted_index_ids).toEqual([]);
    expect(second.evicted_index_ids).toEqual([first.index_id]);
  });

  test("getIndexList returns array", () => {
    const list = registry.list("2d");
    expect(Array.isArray(list)).toBe(true);
  });

  test("getIndexDetail returns info", () => {
    const x = Array.from({ length: 10 }, (_, i) => i);
    const y = Array.from({ length: 10 }, (_, i) => i);
    handleBuildIndex(registry, { x, y, index_id: "detail_test" });

    const detail = registry.detail("detail_test", "2d");
    expect(detail.point_count).toBe(10);
    expect(detail.sample_points!.length).toBe(10);
  });

  test("range queries paginate large result sets", () => {
    const x = Array.from({ length: 100 }, (_, i) => i);
    const y = Array.from({ length: 100 }, (_, i) => i);
    handleBuildIndex(registry, { x, y, index_id: "paginated" });

    const result = handleQueryRange(registry, {
      index_id: "paginated",
      x_min: 0,
      x_max: 99,
      y_min: 0,
      y_max: 99,
      limit: 5,
      offset: 0,
    });

    expect(result.count).toBe(5);
    expect(result.total_count).toBe(100);
    expect(result.truncated).toBe(true);
    expect(result.next_offset).toBe(5);
  });

  test("stored indexes can be explicitly deleted", () => {
    handleBuildIndex(registry, { x: [0, 1], y: [0, 1], index_id: "delete-me" });

    expect(handleDeleteIndex(registry, { index_id: "delete-me", dimension: "2d" })).toEqual({
      index_id: "delete-me",
      deleted: true,
    });
    expect(() =>
      handleQueryRange(registry, {
        index_id: "delete-me",
        x_min: 0,
        x_max: 1,
        y_min: 0,
        y_max: 1,
      }),
    ).toThrow(expect.objectContaining({ code: "ERR_INDEX_NOT_FOUND" }));
  });
});

describe("MCP file tools", () => {
  test("inspecting a nonexistent file throws ERR_FILE_NOT_FOUND", () => {
    expect(() => handleFileInspect({ file_path: "/nonexistent/file.csv" })).toThrow(
      expect.objectContaining({ code: "ERR_FILE_NOT_FOUND" }),
    );
  });

  test("a missing column throws ERR_COLUMN_NOT_FOUND", () => {
    const root = mkdtempSync(join(tmpdir(), "vizcrush-file-column-"));
    temporaryDirectories.push(root);
    const csv = join(root, "data.csv");
    writeFileSync(csv, "x,y\n1,2\n", "utf8");
    process.env.VIZCRUSH_ALLOWED_DIRS = root;

    expect(() => handleFileLoad({ file_path: csv, delimiter: ",", x_column: "time" })).toThrow(
      expect.objectContaining({ code: "ERR_COLUMN_NOT_FOUND" }),
    );
  });

  test("an allowed-directory symlink cannot expose a file outside that directory", () => {
    const root = mkdtempSync(join(tmpdir(), "vizcrush-file-policy-"));
    temporaryDirectories.push(root);
    const allowed = join(root, "allowed");
    const outside = join(root, "outside.csv");
    const symlink = join(allowed, "data.csv");

    mkdirSync(allowed);
    writeFileSync(outside, "x,y\n1,2\n", "utf8");
    symlinkSync(outside, symlink);
    process.env.VIZCRUSH_ALLOWED_DIRS = allowed;

    expect(() => handleFileLoad({ file_path: symlink, delimiter: "," })).toThrow(
      expect.objectContaining({
        code: "ERR_FILE_ACCESS_DENIED",
        message: expect.stringContaining("outside allowed directories"),
      }),
    );
  });

  test("file loading caps the number of rows returned to an agent", () => {
    const root = mkdtempSync(join(tmpdir(), "vizcrush-file-limit-"));
    temporaryDirectories.push(root);
    const csv = join(root, "data.csv");
    writeFileSync(csv, "x,y\n1,2\n3,4\n5,6\n", "utf8");
    process.env.VIZCRUSH_ALLOWED_DIRS = root;

    const result = handleFileLoad({ file_path: csv, delimiter: ",", max_rows: 2 });

    expect(result).toMatchObject({ point_count: 2, truncated: true });
  });

  test("a delimiter that does not split the header is an error naming the likely one", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "vizcrush-file-parse-"));
    temporaryDirectories.push(tempDir);
    process.env.VIZCRUSH_ALLOWED_DIRS = tempDir;
    const csv = join(tempDir, "semi.csv");
    writeFileSync(csv, "t;v\n0;50.5\n5;51.25\n");

    for (const run of [
      () => handleFileLoad({ file_path: csv, delimiter: "," }),
      () => handleFileInspect({ file_path: csv }),
    ]) {
      expect(run).toThrow(
        expect.objectContaining({
          code: "ERR_DELIMITER_MISMATCH",
          hint: expect.stringContaining('";"'),
        }),
      );
    }
    expect(handleFileLoad({ file_path: csv, delimiter: ";" })).toMatchObject({
      x: [0, 5],
      y: [50.5, 51.25],
    });

    // A file that really has one column still loads.
    const single = join(tempDir, "single.csv");
    writeFileSync(single, "value\n1\n2\n");
    expect(handleFileLoad({ file_path: single, delimiter: "," })).toMatchObject({ x: [1, 2] });
  });

  test("cells that are not wholly numeric are skipped, not truncated to a number", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "vizcrush-file-parse-"));
    temporaryDirectories.push(tempDir);
    process.env.VIZCRUSH_ALLOWED_DIRS = tempDir;
    const csv = join(tempDir, "junk.csv");
    writeFileSync(csv, "t,v\n0,1.5\n1,2abc\n2,\n3,4e2\n");

    expect(handleFileLoad({ file_path: csv, delimiter: "," })).toMatchObject({
      x: [0, 3],
      y: [1.5, 400],
      skipped_rows: 2,
    });
    expect(handleFileInspect({ file_path: csv }).numeric_columns).toEqual(["t"]);
  });
  test("reports an invalid allowed-directory configuration clearly", () => {
    const root = mkdtempSync(join(tmpdir(), "vizcrush-file-config-"));
    temporaryDirectories.push(root);
    const csv = join(root, "data.csv");
    writeFileSync(csv, "x,y\n1,2\n", "utf8");
    process.env.VIZCRUSH_ALLOWED_DIRS = "/definitely/missing/vizcrush-directory";

    expect(() => handleFileInspect({ file_path: csv })).toThrow(
      expect.objectContaining({
        code: "ERR_FILE_ACCESS_DENIED",
        message: expect.stringContaining("Configured allowed directory cannot be resolved"),
      }),
    );
  });

  test("blocks common package-manager credential files inside an allowed directory", () => {
    const root = mkdtempSync(join(tmpdir(), "vizcrush-file-sensitive-"));
    temporaryDirectories.push(root);
    const npmrc = join(root, ".npmrc");
    writeFileSync(npmrc, "//registry.npmjs.org/:_authToken=secret\n", "utf8");
    process.env.VIZCRUSH_ALLOWED_DIRS = root;

    expect(() => handleFileInspect({ file_path: npmrc })).toThrow(
      expect.objectContaining({
        code: "ERR_FILE_ACCESS_DENIED",
        message: expect.stringContaining("blocked pattern"),
      }),
    );
  });
});
