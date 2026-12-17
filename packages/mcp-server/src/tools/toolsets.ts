/**
 * Named subsets of the tool table. `core` is the default: the intent-level
 * set, so agents do not weigh near-duplicate primitives against each other.
 * It keeps the auto-selecting entry points and drops the tools they already
 * adjudicate between. `full` registers every tool.
 */
export type Toolset = "full" | "core";

export const TOOLSETS: readonly Toolset[] = ["full", "core"];

const CORE_TOOLS: ReadonlySet<string> = new Set([
  "vizcrush_inspect_file",
  "vizcrush_load_file",
  "vizcrush_summarize",
  "vizcrush_stats",
  "vizcrush_histogram",
  "vizcrush_ai_auto_optimize",
  "vizcrush_auto_downsample",
  "vizcrush_bin2d",
  "vizcrush_build_index",
  "vizcrush_query_range",
  "vizcrush_delete_index",
  "vizcrush_capabilities",
]);

export function isToolset(value: unknown): value is Toolset {
  return TOOLSETS.includes(value as Toolset);
}

export function inToolset(toolName: string, toolset: Toolset): boolean {
  return toolset === "full" || CORE_TOOLS.has(toolName);
}

/** Reads `VIZCRUSH_MCP_TOOLSET`; anything unrecognised falls back to `core`. */
export function configuredToolset(): Toolset {
  const value = process.env.VIZCRUSH_MCP_TOOLSET;
  return isToolset(value) ? value : "core";
}
