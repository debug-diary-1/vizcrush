# MCP toolset eval

Does an agent choose tools better with the 12-tool `core` set than with all 24 (`full`)?

Each case gives a model one user message and the real server's tools over an in-memory MCP transport. Tool calls execute for real. Grading is programmatic, from the recorded calls and the final answer. Cases and grading rules: [`CASES.md`](./CASES.md).

| File           | Role                                                                  |
| -------------- | --------------------------------------------------------------------- |
| `cases.mjs`    | 30 cases, each with an outcome check and a scripted oracle            |
| `fixtures.mjs` | Seeded data and the ground truth derived from it                      |
| `harness.mjs`  | One trial: fresh server, agent loop, recorded trajectory              |
| `selftest.mjs` | Proves the grader with no model: oracles pass, do-nothing agents fail |
| `run-eval.mjs` | Runner (resume, retries, timeouts, error sidecar)                     |
| `results/`     | Seed for a results directory: metric config and the `v1` change note  |

## Run

From the repo root, after `pnpm install` and `pnpm --filter @vizcrush/mcp-server build`:

```bash
node evals/mcp-toolset/selftest.mjs          # free, no API calls

# Results go outside the repo, in a folder no sync tool touches (see below).
FLOW=~/.local/state/vizcrush-eval/mcp-toolset
mkdir -p "$FLOW" && cp -R evals/mcp-toolset/results/_state.json evals/mcp-toolset/results/v1 "$FLOW"/

# Paid. Needs Anthropic credentials (ant auth login, or ANTHROPIC_API_KEY).
# The first run of a changed harness must add --approve-harness.
node evals/mcp-toolset/run-eval.mjs --flow "$FLOW" --variant baseline --model claude-opus-5-5 --reps 3 --timeout-s 300
node evals/mcp-toolset/run-eval.mjs --flow "$FLOW" --variant v1       --model claude-opus-5-5 --reps 3 --timeout-s 300
```

`baseline/` is `full`, `v1/` is `core`. Use one results directory per model, so rows from different models never share a table.

**Keep the results directory out of synced folders.** Google Drive for desktop, and tools like it, hard-link the files they back up, and the runner refuses any output file that has a second hard link. If the repo sits in a synced folder, `--flow evals/mcp-toolset/results` fails on the first write.

Runs resume: a finished (case, repeat) is skipped. Failed attempts go to `errors.jsonl`, never into the scores.

## Reading the result

- Compare sections A to D (25 cases) between the two variants. Section E (`outside-core`) is what `core` gives up and is reported separately.
- 25 cases x 3 repeats gives a noise floor near ±12 points on success rate. A smaller gap is "no measurable difference".
- All data is 200 points or fewer, because arrays pass through the model inline. The eval says nothing about large datasets.
