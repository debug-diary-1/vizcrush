/**
 * Named subsets of the tool table. `full` registers every tool and is the
 * default. `core` is the intent-level set for agents that should not weigh
 * near-duplicate primitives against each other: it keeps the auto-selecting
 * entry points and drops the tools they already adjudicate between.
 */
export type Toolset = "full" | "core";

export const TOOLSETS: readonly Toolset[] = ["full", "core"];

const CORE_TOOLS: ReadonlySet<string> = new Set([
  "vizcrush_inspect_file",
  "vizcrush_load_file",
  "vizcrush_summarize",
  "vizcrush_stats",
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

/** Reads `VIZCRUSH_MCP_TOOLSET`; anything unrecognised falls back to `full`. */
export function configuredToolset(): Toolset {
  const value = process.env.VIZCRUSH_MCP_TOOLSET;
  return isToolset(value) ? value : "full";
}
