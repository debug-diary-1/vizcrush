// Wires one eval trial: a fresh in-process vizcrush MCP server with the chosen
// toolset, an agent (a model, or a scripted stand-in for self-tests), and a
// recorded trajectory for the grader.
import Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "@vizcrush/mcp-server";
import { join } from "node:path";
import { writeFixtures } from "./fixtures.mjs";

export const MAX_TOOL_CALLS = 12;
const PREFIX = "vizcrush_";

// Read-only CSVs shared by every trial; index state lives in each server.
let fixtureDir;
function fixtures() {
  fixtureDir ??= writeFixtures();
  process.env.VIZCRUSH_ALLOWED_DIRS = fixtureDir;
  return fixtureDir;
}

/** Identical for both toolsets, so the tool list is the only variable. */
export const systemPrompt = (dir) =>
  "You help users prepare data for charts using the vizcrush tools. " +
  `CSV files the user mentions are in ${dir}; pass their absolute path to the file tools. ` +
  "Work autonomously and do not ask clarifying questions unless the data cannot be used as given. " +
  "When you are done, reply with a short final answer.";

/** Variant directory name -> toolset. `baseline` is every tool, `v1` is the shipped default. */
export function toolsetFor(variant) {
  if (variant === "baseline") return "full";
  if (variant === "v1") return "core";
  throw new Error(`no toolset is mapped to variant '${variant}'`);
}

/**
 * Starts an isolated server and returns its tool list plus a `call` that
 * executes a tool for real and records it.
 */
export async function openTrial(toolset) {
  const dir = fixtures();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createServer({ toolset });
  const client = new Client({ name: "toolset-eval", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const { tools } = await client.listTools();
  const calls = [];

  async function call(name, args) {
    const full = name.startsWith(PREFIX) ? name : PREFIX + name;
    const response = await client.callTool({ name: full, arguments: args });
    const text = response.content?.[0]?.text ?? "";
    let result;
    try {
      result = JSON.parse(text);
    } catch {
      result = { text };
    }
    calls.push({
      name: full.slice(PREFIX.length),
      args,
      isError: response.isError === true,
      result,
    });
    return { text, isError: response.isError === true, result };
  }

  return {
    dir,
    tools,
    calls,
    call,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** Runs a case's scripted oracle through the same server path a model uses. */
export async function runScripted(testCase, toolset, script = testCase.oracle) {
  const trial = await openTrial(toolset);
  try {
    const final = await script({
      toolset,
      file: (name) => join(trial.dir, name),
      call: async (name, args) => (await trial.call(name, args)).result,
    });
    return { calls: trial.calls, final };
  } finally {
    await trial.close();
  }
}

const USAGE_KEYS = [
  "input_tokens",
  "output_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
];

let anthropic;

/**
 * Runs one case with a model as the agent: a plain Messages API tool loop.
 * Server-side fallbacks are deliberately off; a trial answered by a different
 * model would not be comparable. `client` is injectable for the self-test.
 */
export async function runWithModel(testCase, toolset, model, client) {
  client ??= anthropic ??= new Anthropic();
  const trial = await openTrial(toolset);
  const system = systemPrompt(trial.dir);
  const tools = trial.tools.map((tool) => ({
    name: tool.name,
    description: tool.description ?? "",
    input_schema: tool.inputSchema,
  }));
  const messages = [{ role: "user", content: testCase.prompt }];
  const transcript = [
    { role: "system", content: system },
    { role: "user", content: testCase.prompt },
  ];
  const usage = Object.fromEntries(USAGE_KEYS.map((key) => [key, 0]));
  let final = "";
  let stopReason = null;
  let servedModel = null;
  let modelCalls = 0;
  let capped = false;

  try {
    for (;;) {
      const response = await client.messages.create({
        model,
        max_tokens: 16000,
        system,
        tools,
        // The tool list and system prompt repeat across every case of a variant.
        cache_control: { type: "ephemeral" },
        output_config: { effort: "medium" },
        messages,
      });
      modelCalls++;
      servedModel ??= response.model;
      if (response.model !== servedModel) {
        throw Object.assign(
          new Error(`model changed mid-trial: ${servedModel} -> ${response.model}`),
          {
            failure_class: "serving_substitution",
          },
        );
      }
      for (const key of USAGE_KEYS) usage[key] += response.usage?.[key] ?? 0;
      stopReason = response.stop_reason;
      messages.push({ role: "assistant", content: response.content });

      const text = response.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n")
        .trim();
      const toolUses = response.content.filter((block) => block.type === "tool_use");
      if (response.stop_reason !== "tool_use" || toolUses.length === 0) {
        final = text;
        if (text) transcript.push({ role: "assistant", content: text });
        break;
      }
      if (text) transcript.push({ role: "assistant", content: text });

      const results = [];
      for (const use of toolUses) {
        transcript.push({
          role: "tool_call",
          name: use.name,
          content: JSON.stringify(use.input, null, 2),
        });
        const outcome = await trial.call(use.name, use.input);
        transcript.push({ role: "tool_result", content: outcome.text });
        results.push({
          type: "tool_result",
          tool_use_id: use.id,
          content: outcome.text,
          ...(outcome.isError ? { is_error: true } : {}),
        });
      }
      messages.push({ role: "user", content: results });
      if (trial.calls.length >= MAX_TOOL_CALLS) {
        capped = true;
        break;
      }
    }
  } finally {
    await trial.close();
  }

  return {
    output: final,
    trajectory: { calls: trial.calls, final },
    transcript,
    model: servedModel,
    usage,
    stop_reason: stopReason,
    // A refusal or a clipped reply is not a wrong answer; keep it out of the means.
    status: stopReason === "refusal" ? "refused" : stopReason === "max_tokens" ? "truncated" : "ok",
    tool_calls: trial.calls.length,
    model_calls: modelCalls,
    capped,
  };
}
