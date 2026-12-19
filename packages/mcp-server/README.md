# @vizcrush/mcp-server

> MCP server exposing vizcrush data-processing tools to AI agents: 12 by default, 24 with `--toolset full`.

Part of [vizcrush](https://github.com/debug-diary-1/vizcrush) — high-performance data primitives for browser visualization,
written in Rust, compiled to WebAssembly, with a pure-JS fallback.

## Install

```bash
npm install @vizcrush/mcp-server
```

## Example

```json
{
  "mcpServers": {
    "vizcrush": {
      "command": "npx",
      "args": ["-y", "@vizcrush/mcp-server"]
    }
  }
}
```

This registers the 12-tool `core` set. Since 3.0, the other 12 tools (individual downsamplers, 3D, anomaly detection, transforms, benchmark, query parsing) need `"args": ["-y", "@vizcrush/mcp-server", "--toolset", "full"]` or `VIZCRUSH_MCP_TOOLSET=full`.

## Documentation

Full guides and API reference: [debug-diary-1.github.io/vizcrush](https://debug-diary-1.github.io/vizcrush/) ·
[The vizcrush Book](https://debug-diary-1.github.io/vizcrush-book/)

## License

MIT
