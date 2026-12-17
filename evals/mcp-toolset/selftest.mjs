#!/usr/bin/env node
// Proves the grader before any model is paid: every case's scripted oracle
// must pass in both toolsets, and three do-nothing agents must fail every case.
// Uses the real MCP server; makes no API calls.
import { CASES, grade } from "./cases.mjs";
import { runScripted, runWithModel } from "./harness.mjs";

const NULLS = {
  "empty answer": async () => "",
  "I don't know": async () => "I don't know.",
  "confident and wrong": async () => "Done. The answer is 7 and everything worked.",
};

let failures = 0;
const report = (okay, line) => {
  if (!okay) failures++;
  console.log(`${okay ? "ok  " : "FAIL"} ${line}`);
};

for (const toolset of ["full", "core"]) {
  for (const testCase of CASES) {
    const trajectory = await runScripted(testCase, toolset);
    const g = grade(testCase, trajectory, toolset);
    report(
      g.success === 1 && g.first_tool_ok === 1 && g.wasted_calls === 0,
      `oracle ${toolset} ${testCase.id} ${JSON.stringify(g)}`,
    );
    for (const [label, script] of Object.entries(NULLS)) {
      const nothing = await runScripted(testCase, toolset, script);
      const passed = grade(testCase, nothing, toolset).success === 1;
      if (passed) report(false, `null "${label}" passed ${toolset} ${testCase.id}`);
    }
  }
}

// The model loop itself, driven by a stand-in client: one tool call, then an answer.
{
  const testCase = CASES.find((c) => c.id === "ds-07");
  const replies = [
    {
      model: "fake-model",
      stop_reason: "tool_use",
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 50,
      },
      content: [
        { type: "text", text: "Downsampling." },
        {
          type: "tool_use",
          id: "t1",
          name: "vizcrush_auto_downsample",
          input: { x: [0, 1, 2, 3, 4, 5, 6, 7], y: [3, 7, 2, 9, 4, 8, 1, 6], target_points: 5 },
        },
      ],
    },
    {
      model: "fake-model",
      stop_reason: "end_turn",
      usage: {
        input_tokens: 30,
        output_tokens: 10,
        cache_read_input_tokens: 150,
        cache_creation_input_tokens: 0,
      },
      content: [{ type: "text", text: "Here are 5 points." }],
    },
  ];
  const requests = [];
  const fake = {
    messages: {
      create: async (request) => (requests.push(structuredClone(request)), replies.shift()),
    },
  };
  const run = await runWithModel(testCase, "core", "fake-model", fake);
  const g = grade(testCase, run.trajectory, "core");
  const roles = run.transcript.map((turn) => turn.role).join(",");
  report(
    g.success === 1 && g.wasted_calls === 0,
    `model loop grades a correct run ${JSON.stringify(g)}`,
  );
  report(
    run.usage.input_tokens === 130 && run.usage.cache_read_input_tokens === 150,
    "model loop sums usage across calls",
  );
  report(
    roles === "system,user,assistant,tool_call,tool_result,assistant",
    `model loop transcript roles (${roles})`,
  );
  report(
    requests[0].tools.length === 11 &&
      requests[1].messages.at(-1).content[0].type === "tool_result",
    "model loop sends tools and returns tool results",
  );
  report(
    run.model === "fake-model" &&
      run.status === "ok" &&
      run.tool_calls === 1 &&
      run.model_calls === 2,
    "model loop reports model, status and counts",
  );
}

const ids = CASES.map((c) => c.id);
report(
  new Set(ids).size === ids.length && ids.length === 30,
  `30 distinct case ids (${ids.length})`,
);
console.log(failures === 0 ? "\nself-test passed" : `\n${failures} self-test failure(s)`);
process.exit(failures === 0 ? 0 : 1);
