# MCP toolset eval

Does an agent choose tools better with the 11-tool `core` set than with all 24 (`full`)?

Each case gives a model one user message and the real server's tools over an in-memory MCP transport. Tool calls execute for real. Grading is programmatic, from the recorded calls and the final answer. Cases and grading rules: [`CASES.md`](./CASES.md).

| File           | Role                                                                  |
| -------------- | --------------------------------------------------------------------- |
| `cases.mjs`    | 30 cases, each with an outcome check and a scripted oracle            |
| `fixtures.mjs` | Seeded data and the ground truth derived from it                      |
| `harness.mjs`  | One trial: fresh server, agent loop, recorded trajectory              |
| `selftest.mjs` | Proves the grader with no model: oracles pass, do-nothing agents fail |
| `run-eval.mjs` | Runner (resume, retries, timeouts, error sidecar)                     |
| `results/`     | `baseline/` is `full`, `v1/` is `core`                                |

## Run

From the repo root, after `pnpm install` and `pnpm --filter @vizcrush/mcp-server build`:

```bash
node evals/mcp-toolset/selftest.mjs          # free, no API calls

# Paid. Needs Anthropic credentials (ant auth login, or ANTHROPIC_API_KEY).
# The first run of a changed harness must add --approve-harness.
node evals/mcp-toolset/run-eval.mjs --flow evals/mcp-toolset/results --variant baseline --model claude-opus-5-5 --reps 3 --timeout-s 300
node evals/mcp-toolset/run-eval.mjs --flow evals/mcp-toolset/results --variant v1       --model claude-opus-5-5 --reps 3 --timeout-s 300
```

Runs resume: a finished (case, repeat) is skipped. Failed attempts go to `errors.jsonl`, never into the scores.

## Reading the result

- Compare sections A to D (25 cases) between the two variants. Section E (`outside-core`) is what `core` gives up and is reported separately.
- 25 cases x 3 repeats gives a noise floor near ±12 points on success rate. A smaller gap is "no measurable difference".
- All data is 200 points or fewer, because arrays pass through the model inline. The eval says nothing about large datasets.
