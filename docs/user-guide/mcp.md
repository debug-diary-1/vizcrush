# MCP Server (Claude / Cursor)

`@vizcrush/mcp-server` exposes a curated set of vizcrush workflows as **MCP tools** that AI agents like Claude Desktop, Claude Code, Cursor, and other MCP-aware clients can call directly.

This means an AI agent can "load my CSV, downsample to 1920 points, detect anomalies, and tell me what's interesting" without any glue code on your end.

## What's MCP?

[Model Context Protocol](https://modelcontextprotocol.io) is an open standard for AI agents to call tools and access resources from external servers. An MCP server exposes a list of typed tools; an agent picks which ones to call based on user intent.

vizcrush ships with **24 MCP tools** covering downsampling, binning, spatial indexing, statistics, and AI features. Twelve are registered by default; see [Toolsets](#toolsets) for the rest. The generated [project inventory](../reference/generated-inventory.md) is the canonical list.

## Available tools

### Downsampling

| Tool                       | Purpose                        |
| -------------------------- | ------------------------------ |
| `vizcrush_lttb`            | LTTB downsampling              |
| `vizcrush_minmax_lttb`     | MinMax-LTTB (preserves spikes) |
| `vizcrush_auto_downsample` | Auto-pick the best algorithm   |

### Binning

| Tool                 | Purpose         |
| -------------------- | --------------- |
| `vizcrush_histogram` | 1D histogram    |
| `vizcrush_bin2d`     | 2D density grid |
| `vizcrush_bin3d`     | 3D voxel grid   |

### Spatial indexing

| Tool                      | Purpose                           |
| ------------------------- | --------------------------------- |
| `vizcrush_build_index`    | Build a 2D quadtree               |
| `vizcrush_query_range`    | Range query on a quadtree         |
| `vizcrush_delete_index`   | Release a stored 2D or 3D index   |
| `vizcrush_build_index_3d` | Build a 3D octree                 |
| `vizcrush_query_range_3d` | Range query on an octree          |
| `vizcrush_frustum_cull`   | Frustum culling for GPU rendering |

### Aggregate & transform

| Tool                 | Purpose                          |
| -------------------- | -------------------------------- |
| `vizcrush_stats`     | Summary statistics + percentiles |
| `vizcrush_normalize` | Min-max normalization            |
| `vizcrush_sort`      | Radix sort                       |

### AI

| Tool                        | Purpose                             |
| --------------------------- | ----------------------------------- |
| `vizcrush_summarize`        | Generate a structured data summary  |
| `vizcrush_detect_anomalies` | Anomaly detection (MAD-based)       |
| `vizcrush_ai_auto_optimize` | Recommend algorithm + parameters    |
| `vizcrush_parse_query`      | Parse a natural-language data query |
| `vizcrush_shape_similarity` | Compare two series by shape         |

### Utility

| Tool                    | Purpose                         |
| ----------------------- | ------------------------------- |
| `vizcrush_capabilities` | Report environment capabilities |
| `vizcrush_benchmark`    | Run a quick benchmark           |
| `vizcrush_load_file`    | Load a CSV file                 |
| `vizcrush_inspect_file` | Inspect CSV columns and dtypes  |

All tools have Zod-validated schemas (in `packages/mcp-server/src/schemas.ts`) so the agent gets exact type information for every parameter.

### Toolsets

By default the server registers the `core` toolset: 12 intent-level tools, so an agent does not have to choose between near-duplicate primitives:

`vizcrush_inspect_file`, `vizcrush_load_file`, `vizcrush_summarize`, `vizcrush_stats`, `vizcrush_histogram`, `vizcrush_ai_auto_optimize`, `vizcrush_auto_downsample`, `vizcrush_bin2d`, `vizcrush_build_index`, `vizcrush_query_range`, `vizcrush_delete_index`, `vizcrush_capabilities`.

`core` keeps `vizcrush_auto_downsample` and drops the individual downsamplers it chooses between, along with the 3D, anomaly, transform, benchmark, and query-parsing tools.

Pass `--toolset full` (or set `VIZCRUSH_MCP_TOOLSET=full`) to register all 24. Programmatic servers take the same choice as `createServer({ toolset: "full" })`. Calling a tool outside the active toolset fails with `ERR_UNKNOWN_TOOL` and a hint naming `--toolset full`.

Versions before 3.0 registered all 24 by default. In the [toolset eval](https://github.com/debug-diary-1/vizcrush/tree/main/evals/mcp-toolset), agents were as accurate with `core` as with `full` on the tasks both can do, at lower cost per task.

### Errors

A tool that cannot run returns an MCP error result (`isError: true`) whose text is JSON:

```json
{ "error": { "code": "ERR_UNSORTED_X", "message": "x decreases at index 2 (2 → 1).", "hint": "…" } }
```

A successful result with `total_count: 0` therefore means the query ran and matched nothing (`count` is the size of the current page).

Arguments that fail a tool's schema, such as `target_points: 1`, and calls to a tool that is not registered are rejected before any tool runs. They carry the same body, with `ERR_INVALID_INPUT` or `ERR_UNKNOWN_TOOL`.

Stored indexes are readable as resources: `vizcrush://indexes` and `vizcrush://indexes/{index_id}` for 2D, `vizcrush://indexes3d` and `vizcrush://indexes3d/{index_id}` for 3D. The roots differ because 2D and 3D ids are separate namespaces. Each root reports `usage` against the count and byte bounds, and each stored index is listed as its own resource. The 3D resources exist only where `vizcrush_build_index_3d` is registered, so not in the `core` toolset.

Resources have no error result, so reading an index that is not stored fails with JSON-RPC error `-32002` whose `data` is `{ code: "ERR_INDEX_NOT_FOUND", message, hint }`.

| Code                                                                                                          | Meaning                                                                               |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `ERR_INVALID_INPUT`                                                                                           | Arguments do not match the tool's schema; the message lists each one                  |
| `ERR_UNKNOWN_TOOL`                                                                                            | No such tool, or it is outside the active toolset                                     |
| `ERR_EMPTY_INPUT`                                                                                             | A coordinate array is empty                                                           |
| `ERR_LENGTH_MISMATCH`                                                                                         | Paired coordinate arrays differ in length                                             |
| `ERR_UNSORTED_X`                                                                                              | A downsampler received decreasing `x`; repeated values are allowed                    |
| `ERR_INDEX_NOT_FOUND`                                                                                         | The index was never built, was deleted, or was evicted; rebuild it                    |
| `ERR_INDEX_TOO_LARGE`                                                                                         | One index exceeds the whole byte budget                                               |
| `ERR_FILE_NOT_FOUND`, `ERR_FILE_ACCESS_DENIED`, `ERR_FILE_TOO_LARGE`, `ERR_FILE_UNREADABLE`, `ERR_FILE_EMPTY` | The file tools refused or could not read the path                                     |
| `ERR_COLUMN_NOT_FOUND`                                                                                        | `x_column` or `y_column` is not a header; the message lists the available columns     |
| `ERR_DELIMITER_MISMATCH`                                                                                      | `delimiter` does not split the header but another common one would; the hint names it |
| `ERR_INTERNAL`                                                                                                | Anything unexpected                                                                   |

`vizcrush_auto_downsample` accepts unordered `x` only with `data_hint: "scatter"`.

### File and index limits

File tools resolve symlinks before applying `VIZCRUSH_ALLOWED_DIRS`; a symlink inside an allowed directory cannot expose a target outside it. Files default to a 10 MiB limit (`VIZCRUSH_MAX_FILE_SIZE`), and `vizcrush_load_file` returns at most 100,000 rows unless `max_rows` is set to a smaller or larger value (maximum 1,000,000).

Spatial range tools return at most 10,000 indices per call and accept `offset`/`limit` for pagination. The server retains at most 16 indexes and about 256 MiB of index data per dimension by default, evicts least recently used indexes when either bound is reached, and exposes `vizcrush_delete_index` for explicit cleanup. Build results report `approx_bytes` and `evicted_index_ids`. Set `VIZCRUSH_MAX_STORED_INDEXES` or `VIZCRUSH_MAX_INDEX_BYTES` to a positive integer to change the bounds, and `VIZCRUSH_INDEX_TTL_MS` to also drop indexes left idle that long (off by default). Byte figures are estimates from point counts, not measurements.

## Transports

The MCP server supports two transports:

- **stdio** (default) — for desktop AI clients (Claude Desktop, Claude Code, Cursor) that launch the server as a subprocess
- **HTTP streaming** — for remote / hosted scenarios

## Setup: Claude Desktop

1. **Build the MCP server** (once, from the monorepo):

   ```bash
   cd /path/to/vizcrush
   pnpm install && pnpm build
   ```

2. **Edit `~/Library/Application Support/Claude/claude_desktop_config.json`** (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

   ```json
   {
     "mcpServers": {
       "vizcrush": {
         "command": "node",
         "args": ["/absolute/path/to/vizcrush/packages/mcp-server/dist/cli.js"]
       }
     }
   }
   ```

3. **Restart Claude Desktop.** You should see "vizcrush" in the MCP servers list with the 12 `core` tools. Add `"--toolset", "full"` to `args` for all 24; see [Toolsets](#toolsets).

4. **Try it.** Open a chat and say: _"Load /tmp/data.csv, downsample the value column to 1000 points, and summarize it."_ Claude will pick the right tools and report back. The summary counts spikes; the dedicated `vizcrush_detect_anomalies` tool needs `--toolset full`.

## Setup: Claude Code

Add to `~/.claude.json` or your project's `.mcp.json`:

```json
{
  "mcpServers": {
    "vizcrush": {
      "command": "node",
      "args": ["/absolute/path/to/vizcrush/packages/mcp-server/dist/cli.js"]
    }
  }
}
```

## Setup: Cursor

In Cursor settings → MCP → Add server:

```json
{
  "mcpServers": {
    "vizcrush": {
      "command": "node",
      "args": ["/absolute/path/to/vizcrush/packages/mcp-server/dist/cli.js"]
    }
  }
}
```

## Setup: HTTP transport (remote)

The HTTP transport binds to `127.0.0.1` by default:

```bash
node packages/mcp-server/dist/cli.js --transport http --port 3847
```

Then point any MCP client at `http://localhost:3847/mcp`.

In tokenless loopback mode, the server accepts only the bound listener authority (or `localhost` on the same port). Requests with a forged `Host` are rejected, and browser requests with an `Origin` are rejected unless it exactly matches `VIZCRUSH_MCP_CORS_ORIGIN`. This binds local trust to the listener and prevents DNS-rebinding access.

To listen on a non-loopback interface, authentication is mandatory:

```bash
VIZCRUSH_MCP_TOKEN="$(openssl rand -hex 32)" \
  node packages/mcp-server/dist/cli.js --transport http --host 0.0.0.0 --port 3847
```

Clients send the token as `Authorization: Bearer <token>`. Request bodies are measured as they stream, including chunked requests, and are rejected above 10 MiB.

Browser clients require an explicit allowed origin, for example `VIZCRUSH_MCP_CORS_ORIGIN=https://app.example.com`. Preflight requests are accepted only when that variable is configured. When `VIZCRUSH_MCP_TOKEN` is set, tool requests must still carry its bearer token.

## Example agent prompts

Once configured, you can ask the agent things like:

- _"Load `/tmp/financial.csv`, build a quadtree on the (timestamp, price) columns, and tell me how many points are in the box (1700000000, 100, 1700100000, 150)."_
- _"Run `vizcrush_summarize` on the temperature series in `/tmp/sensors.csv` and explain what you find."_
- _"Downsample the `cpu_usage` column to 1920 points and check for anomalies above 90%."_
- _"Bin the (lat, lng) columns into a 256×256 density grid and tell me where the hottest cell is."_

The agent will pick the right tools, chain them, and report results in natural language.

## Inspecting tool schemas

For development, you can list and introspect tools without an AI client by using the MCP inspector:

```bash
npx @modelcontextprotocol/inspector node packages/mcp-server/dist/cli.js
```

This opens a browser UI at `http://localhost:5173` where you can call tools manually.

## See also

- **[Examples / mcp-demo](../reference/examples.md)** — full setup walkthrough with sample data
- **[@vizcrush/ai](../packages/ai.md)** — the underlying functions exposed via the AI tools
- **[parseDataQuery](../packages/ai.md#parsedataqueryquery-datainfo)** — how the natural-language query parsing works
