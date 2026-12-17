#!/usr/bin/env node

import { createRequire } from "node:module";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CallToolRequestSchema,
  McpError,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { z, type ZodRawShape } from "zod";
import {
  DownsampleInput,
  AutoDownsampleInput,
  HistogramInput,
  Bin2dInput,
  StatsInput,
  NormalizeInput,
  SortInput,
  BenchmarkInput,
  BuildIndexInput,
  QueryRangeInput,
  DeleteIndexInput,
  FileInput,
  BuildIndex3dInput,
  QueryRange3dInput,
  Bin3dInput,
  FrustumCullInput,
  SummarizeInput,
  DetectAnomaliesInput,
  AutoOptimizeInput,
  ParseQueryInput,
  ShapeSimilarityInput,
} from "./schemas.js";
import { handleLttb, handleMinMaxLttb, handleAutoDownsample } from "./tools/downsample.js";
import { handleHistogram, handleBin2d } from "./tools/bin.js";
import { handleStats, handleNormalize, handleSort } from "./tools/stats.js";
import { handleCapabilities, handleBenchmark } from "./tools/utils.js";
import { handleBuildIndex, handleQueryRange } from "./tools/spatial.js";
import { handleDeleteIndex } from "./tools/index-lifecycle.js";
import {
  handleBuildIndex3d,
  handleQueryRange3d,
  handleBin3d,
  handleFrustumCull,
} from "./tools/spatial3d.js";
import { handleFileLoad, handleFileInspect } from "./tools/file-input.js";
import {
  handleSummarize,
  handleDetectAnomalies,
  handleAutoOptimize,
  handleParseQuery,
  handleShapeSimilarity,
} from "./tools/ai.js";
import { SpatialIndexRegistry, type SpatialDimension } from "./tools/spatial-index-registry.js";
import { ToolError, toToolErrorPayload } from "./tools/errors.js";
import { configuredToolset, inToolset, type Toolset } from "./tools/toolsets.js";

/**
 * Declarative description of one MCP tool. `registerTool` is the one place
 * that owns response-wrapping (content/JSON) — descriptors themselves never
 * touch the MCP response shape, so adding a tool means adding one entry here,
 * not copying the wrapper.
 */
interface ToolDescriptor {
  name: string;
  description: string;
  schema: ZodRawShape;
  handler: (input: any) => unknown | Promise<unknown>;
}

/**
 * The one seam every tool crosses: schema + handler in, MCP content out. A
 * handler that throws becomes an `isError` response carrying
 * `{ error: { code, message, hint? } }`, so a caller can tell a failed call
 * from a successful one that matched nothing.
 */
function registerTool(server: McpServer, tool: ToolDescriptor): void {
  server.tool(tool.name, tool.description, tool.schema, async (input) => {
    try {
      return {
        content: [{ type: "text", text: JSON.stringify(await tool.handler(input), null, 2) }],
      };
    } catch (error) {
      return errorResult(error);
    }
  });
}

function errorResult(error: unknown): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(toToolErrorPayload(error), null, 2) }],
  };
}

function isCodedFailure(result: CallToolResult): boolean {
  const first = result.content[0];
  if (first?.type !== "text") return false;
  try {
    return typeof JSON.parse(first.text)?.error?.code === "string";
  } catch {
    return false;
  }
}

/** Names why the SDK refused a call it never passed to a handler. */
function classifySdkFailure(
  name: string,
  args: unknown,
  registered: Map<string, ToolDescriptor>,
  toolset: Toolset,
  sdkMessage: string,
): ToolError {
  const tool = registered.get(name);
  if (!tool) {
    return new ToolError(
      "ERR_UNKNOWN_TOOL",
      `No tool '${name}' is registered.`,
      TOOLS.some((known) => known.name === name)
        ? `It is outside the '${toolset}' toolset; start the server with --toolset full.`
        : "List the tools to see the registered names.",
    );
  }
  const parsed = z.object(tool.schema).safeParse(args ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) =>
      issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message,
    );
    return new ToolError(
      "ERR_INVALID_INPUT",
      `Invalid arguments for ${name}: ${issues.join("; ")}`,
      "Fix the listed arguments to match the tool's input schema, then retry.",
    );
  }
  return new ToolError("ERR_INTERNAL", sdkMessage);
}

/**
 * The SDK answers schema failures and unknown tool names itself, as `isError`
 * with plain text. This wraps the `tools/call` handler it installs so those
 * failures leave with the coded body every handler failure already has. Call
 * it before the first tool is registered. Classification runs only on the
 * failure path, so a successful call is validated once.
 */
function codeSdkToolFailures(
  server: McpServer,
  registered: Map<string, ToolDescriptor>,
  toolset: Toolset,
): void {
  const lowLevel = server.server;
  const setRequestHandler = lowLevel.setRequestHandler.bind(lowLevel) as (
    schema: unknown,
    handler: (request: any, extra: any) => unknown,
  ) => void;
  lowLevel.setRequestHandler = ((schema: unknown, handler: (r: any, e: any) => unknown) => {
    if (schema !== CallToolRequestSchema) return setRequestHandler(schema, handler);
    return setRequestHandler(schema, async (request, extra) => {
      const result = (await handler(request, extra)) as CallToolResult;
      if (!result?.isError || !Array.isArray(result.content) || isCodedFailure(result)) {
        return result;
      }
      const first = result.content[0];
      const { name, arguments: args } = request.params;
      return errorResult(
        classifySdkFailure(
          name,
          args,
          registered,
          toolset,
          first?.type === "text" ? first.text : "The call failed.",
        ),
      );
    });
  }) as typeof lowLevel.setRequestHandler;
}

function createTools(registry: SpatialIndexRegistry): ToolDescriptor[] {
  return [
    // ── Downsampling Tools ──
    {
      name: "vizcrush_lttb",
      description:
        "Downsample time-series data using Largest-Triangle-Three-Buckets. Preserves visual shape. " +
        "x must be non-decreasing (ERR_UNSORTED_X otherwise).",
      schema: DownsampleInput.shape,
      handler: handleLttb,
    },
    {
      name: "vizcrush_minmax_lttb",
      description:
        "MinMax pre-selection + LTTB downsampling. Better for spiky data (financial, IoT). " +
        "x must be non-decreasing (ERR_UNSORTED_X otherwise).",
      schema: DownsampleInput.shape,
      handler: handleMinMaxLttb,
    },
    {
      name: "vizcrush_auto_downsample",
      description:
        "Downsample with the algorithm chosen from data_hint: LTTB (time_series, default), " +
        "MinMax-LTTB (financial, sensor), M4 (scatter). x must be non-decreasing unless the hint is scatter.",
      schema: AutoDownsampleInput.shape,
      handler: handleAutoDownsample,
    },

    // ── Binning Tools ──
    {
      name: "vizcrush_histogram",
      description: "1D histogram binning. Returns bin counts and edges.",
      schema: HistogramInput.shape,
      handler: handleHistogram,
    },
    {
      name: "vizcrush_bin2d",
      description: "Compute a 2D density grid (heatmap) from scatter data.",
      schema: Bin2dInput.shape,
      handler: handleBin2d,
    },

    // ── Spatial Indexing Tools ──
    {
      name: "vizcrush_build_index",
      description: "Build a spatial index (quadtree) over 2D point data for fast range queries.",
      schema: BuildIndexInput.shape,
      handler: (input) => handleBuildIndex(registry, input),
    },
    {
      name: "vizcrush_query_range",
      description:
        "Find all points within a bounding box using a previously built spatial index. " +
        "Use it to count points in a box as well, even for a few dozen points: counting " +
        "coordinates by hand is error-prone, and total_count is exact. " +
        "total_count 0 means no points matched; a missing index is an ERR_INDEX_NOT_FOUND error.",
      schema: QueryRangeInput.shape,
      handler: (input) => handleQueryRange(registry, input),
    },
    {
      name: "vizcrush_delete_index",
      description: "Delete a stored 2D or 3D spatial index and release its memory.",
      schema: DeleteIndexInput.shape,
      handler: (input) => handleDeleteIndex(registry, input),
    },

    // ── 3D Spatial Tools ──
    {
      name: "vizcrush_build_index_3d",
      description: "Build a 3D spatial index (octree) over 3D point data for range queries.",
      schema: BuildIndex3dInput.shape,
      handler: (input) => handleBuildIndex3d(registry, input),
    },
    {
      name: "vizcrush_query_range_3d",
      description: "Find all points within a 3D bounding box using a previously built octree.",
      schema: QueryRange3dInput.shape,
      handler: (input) => handleQueryRange3d(registry, input),
    },
    {
      name: "vizcrush_bin3d",
      description: "Compute a 3D voxel density grid from point cloud data.",
      schema: Bin3dInput.shape,
      handler: handleBin3d,
    },
    {
      name: "vizcrush_frustum_cull",
      description: "Cull 3D points outside a camera frustum defined by a 4x4 MVP matrix.",
      schema: FrustumCullInput.shape,
      handler: handleFrustumCull,
    },

    // ── Statistics & Transform Tools ──
    {
      name: "vizcrush_stats",
      description:
        "Compute summary statistics (count, min, max, mean, std_dev, percentiles) over a numeric array.",
      schema: StatsInput.shape,
      handler: handleStats,
    },
    {
      name: "vizcrush_normalize",
      description: "Min-max normalize values to [0, 1].",
      schema: NormalizeInput.shape,
      handler: handleNormalize,
    },
    {
      name: "vizcrush_sort",
      description: "Sort a numeric array. Uses radix sort in WASM, Array.sort in JS fallback.",
      schema: SortInput.shape,
      handler: handleSort,
    },

    // ── Utility Tools ──
    {
      name: "vizcrush_capabilities",
      description:
        "Report the WASM/WebGPU capabilities of the MCP server's own runtime, not of the user's browser.",
      schema: {},
      handler: () => handleCapabilities(),
    },
    {
      name: "vizcrush_benchmark",
      description:
        "Time the pure-JS cores in the MCP server's Node runtime. Does not compare backends and " +
        "does not predict browser performance.",
      schema: BenchmarkInput.shape,
      handler: handleBenchmark,
    },

    // ── File Input Tools (v0.4) ──
    {
      name: "vizcrush_load_file",
      description: "Load a CSV file into numeric arrays for use with other vizcrush tools.",
      schema: FileInput.shape,
      handler: handleFileLoad,
    },
    {
      name: "vizcrush_inspect_file",
      description:
        "Inspect a CSV file: show columns, row count, detect numeric columns, preview sample rows.",
      schema: {
        file_path: z.string().describe("Path to file"),
        delimiter: z.string().default(",").describe("CSV delimiter"),
      },
      handler: handleFileInspect,
    },

    // ── AI Tools ──
    {
      name: "vizcrush_summarize",
      description:
        "Summarize a numeric dataset: trend, distribution, spikes, anomalies, and a human-readable paragraph for LLM context.",
      schema: SummarizeInput.shape,
      handler: handleSummarize,
    },
    {
      name: "vizcrush_detect_anomalies",
      description:
        "Detect statistical anomalies (spikes, dips, shifts) using robust MAD-based Z-scores.",
      schema: DetectAnomaliesInput.shape,
      handler: handleDetectAnomalies,
    },
    {
      name: "vizcrush_ai_auto_optimize",
      description:
        "Analyze data characteristics and recommend optimal vizcrush algorithm, target points, and backend settings.",
      schema: AutoOptimizeInput.shape,
      handler: handleAutoOptimize,
    },
    {
      name: "vizcrush_parse_query",
      description:
        "Parse a natural language query about data into a structured operation (filter, anomaly, downsample, summarize).",
      schema: ParseQueryInput.shape,
      handler: handleParseQuery,
    },
    {
      name: "vizcrush_shape_similarity",
      description:
        "Compute shape similarity between two time-series using feature embeddings and cosine similarity.",
      schema: ShapeSimilarityInput.shape,
      handler: handleShapeSimilarity,
    },
  ];
}

/**
 * Backward-compatible descriptor inventory. Servers do not register these
 * stateful handler instances; `createServer` constructs descriptors around its
 * own registry below.
 */
export const TOOLS: ToolDescriptor[] = createTools(new SpatialIndexRegistry());

/**
 * The package's real version — read at runtime so it can't drift from
 * package.json (works from both src/ under vitest and dist/ at runtime).
 */
const PACKAGE_VERSION: string = createRequire(import.meta.url)("../package.json").version;

/** MCP's "resource not found" JSON-RPC code; the SDK's `ErrorCode` omits it. */
const RESOURCE_NOT_FOUND = -32002;

/**
 * Registers the listing and per-index detail resources for one dimension:
 * `vizcrush://indexes[/{index_id}]` for 2D, `vizcrush://indexes3d[/{index_id}]`
 * for 3D. The roots differ because 2D and 3D ids are separate namespaces.
 */
function registerIndexResources(
  server: McpServer,
  registry: SpatialIndexRegistry,
  dimension: SpatialDimension,
): void {
  const root = dimension === "2d" ? "vizcrush://indexes" : "vizcrush://indexes3d";
  const label = dimension === "2d" ? "spatial" : "spatial-3d";
  const json = (uri: URL, value: unknown) => ({
    contents: [
      { uri: uri.href, mimeType: "application/json", text: JSON.stringify(value, null, 2) },
    ],
  });
  // "", "." and ".." do not survive URL normalisation, so they cannot be read
  // back by URI; they stay visible in the root listing.
  const hasReadableUri = (id: string) => id !== "" && id !== "." && id !== "..";

  server.resource(`${label}-indexes`, root, async (uri) =>
    json(uri, {
      description: `All ${dimension.toUpperCase()} spatial indexes currently held in memory by vizcrush MCP server.`,
      usage: registry.usage(dimension),
      indexes: registry.list(dimension),
    }),
  );

  server.resource(
    `${label}-index-detail`,
    new ResourceTemplate(`${root}/{index_id}`, {
      list: () => ({
        resources: registry
          .list(dimension)
          .filter((index) => hasReadableUri(index.index_id))
          .map((index) => ({
            uri: `${root}/${encodeURIComponent(index.index_id)}`,
            name: `${dimension.toUpperCase()} spatial index ${index.index_id}`,
            mimeType: "application/json",
          })),
      }),
    }),
    async (uri, variables) => {
      const indexId = decodeURIComponent(String(variables.index_id));
      try {
        return json(uri, registry.detail(indexId, dimension));
      } catch (error) {
        // Resources have no isError result; a missing one is JSON-RPC -32002.
        if (!(error instanceof ToolError)) throw error;
        throw new McpError(RESOURCE_NOT_FOUND, error.message, toToolErrorPayload(error).error);
      }
    },
  );
}

export interface CreateServerOptions {
  /** Which tools to register. Defaults to `VIZCRUSH_MCP_TOOLSET`, else `core`. */
  toolset?: Toolset;
}

export function createServer(options: CreateServerOptions = {}): McpServer {
  const toolset = options.toolset ?? configuredToolset();
  const registry = new SpatialIndexRegistry();
  const server = new McpServer({
    name: "vizcrush",
    version: PACKAGE_VERSION,
  });

  const registered = new Map<string, ToolDescriptor>();
  codeSdkToolFailures(server, registered, toolset);
  for (const tool of createTools(registry)) {
    if (!inToolset(tool.name, toolset)) continue;
    registered.set(tool.name, tool);
    registerTool(server, tool);
  }

  // ── MCP Resources — expose stored spatial indexes ──

  registerIndexResources(server, registry, "2d");
  // 3D indexes can only exist where the tool that builds them is registered.
  if (registered.has("vizcrush_build_index_3d")) registerIndexResources(server, registry, "3d");

  // ── MCP Prompts (v0.3) ──

  server.prompt(
    "vizcrush_optimize_chart",
    "Analyze a dataset and recommend optimal downsampling strategy for chart rendering.",
    {
      data_size: z.string().describe("Number of data points"),
      chart_width: z.string().describe("Chart width in pixels"),
    },
    async ({ data_size, chart_width }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `I have a dataset with ${data_size} data points that needs to be rendered in a chart ${chart_width}px wide.

Please analyze and recommend:
1. Call vizcrush_stats to profile the data
2. If x is ordered (a time series), call vizcrush_auto_downsample with target_points=${chart_width}; pass data_hint "financial" or "sensor" when the series is spiky
3. If the data is unordered scatter, call vizcrush_bin2d for a density heatmap instead
4. Summarize: which algorithm, the point reduction achieved, and whether a heatmap is better than points

Do not quote a speedup. WASM versus JS speed depends on the browser engine (roughly 1.1x in Chromium 149+, near parity or slower in Firefox and Safari), so it has to be measured in the target browser. WebGPU is an opt-in on bin2d only and is slower end to end than WASM; do not recommend it.`,
          },
        },
      ],
    }),
  );

  server.prompt(
    "vizcrush_profile_data",
    "Run statistics on a dataset and suggest the best visualization approach.",
    { data_description: z.string().describe("Description of the data") },
    async ({ data_description }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `I have this data: ${data_description}

Please profile it by:
1. Call vizcrush_stats with percentiles [10, 25, 50, 75, 90, 95, 99]
2. If 2D scatter data, call vizcrush_bin2d to generate a density grid
3. Based on the distribution shape (skew, outliers, clusters), recommend:
   - Best chart type (line, scatter, heatmap, histogram)
   - Whether downsampling is needed (and which algorithm)
   - Appropriate axis ranges and scales (linear vs log)`,
          },
        },
      ],
    }),
  );

  server.prompt(
    "vizcrush_migration_guide",
    "Generate code replacing CPU-bound downsampling with vizcrush.",
    { current_approach: z.string().describe("Current downsampling code or approach") },
    async ({ current_approach }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `I currently use this approach for data processing: ${current_approach}

Please help me migrate to vizcrush:
1. Identify which vizcrush functions replace the current code
2. Show the before/after code changes
3. Pass Float64Array columns (x and y), not arrays of point objects, and keep x non-decreasing for the downsamplers
4. Note any API differences or gotchas
5. Leave backend selection on its default: vizcrush falls back from WASM to JS by itself

Do not promise a speedup figure. WASM versus JS speed depends on the browser engine and must be measured in the target browser; vizcrush_benchmark only times the JS cores in this server's Node runtime. Do not select the WebGPU bin2d path: it is opt-in and slower end to end than WASM.`,
          },
        },
      ],
    }),
  );

  return server;
}
