# MCP toolset eval: cases

**Question:** does an agent pick tools better with the 12-tool `core` set than with all 24 (`full`)?

**How one case runs:** a model gets the task as a user message, with the real `createServer({ toolset })` tools attached over an in-memory MCP transport. Every tool call executes for real. The run ends when the model stops calling tools (or after 12 calls).

**Source:** synthesized from the tool descriptions and the December audit findings. No real agent transcripts exist for this server, so this is the lowest-fidelity kind of input set. Real prompts you have seen agents send would improve it.

**Data size:** all data is small (20 to 200 points). Arrays pass through the model inline, in both directions, so large datasets would measure token cost, not tool choice.

## Fixtures

| File            | Shape                                                      |
| --------------- | ---------------------------------------------------------- |
| `sensor.csv`    | 200 rows, `time,temp`, sorted time, 3 injected spikes      |
| `trades.csv`    | 150 rows, `ts,price,volume`, sorted, spiky price           |
| `scatter.csv`   | 120 rows, `lon,lat`, unordered, two clusters               |
| `shuffled.csv`  | 80 rows, `time,value`, rows deliberately out of time order |
| `semicolon.csv` | 60 rows, `;`-delimited, `t;v`                              |

## Grading (programmatic, no model judge)

Per case, from the recorded tool calls:

- **success** (headline, 0/1): the case's outcome check holds. Either a named tool returned a non-error result with arguments satisfying the check, or the final answer contains the expected number within tolerance.
- **first_tool_ok** (0/1): the first call is in the case's accepted set.
- **wasted_calls** (count): calls that returned an error, plus calls to tools outside the case's useful set.
- **tool_calls**, **input/output tokens**, **latency**: recorded, not scored.

`ok first` below lists accepted first calls. "any-ds" means `auto_downsample`, `lttb` or `minmax_lttb` (only the first exists in `core`).

## Cases

### A. Downsampling (8)

| id    | Task given to the model                                                                     | ok first                                  | Success when                                                                 |
| ----- | ------------------------------------------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------- |
| ds-01 | "`sensor.csv` has temperature readings. I need about 40 points for a line chart."           | inspect_file, load_file                   | a downsample call succeeds with target 30 to 50 on all 200 rows              |
| ds-02 | "Downsample this series to 10 points: x=[0..39], y=[40 inline values]."                     | any-ds                                    | downsample succeeds, target 10, x and y passed unchanged                     |
| ds-03 | "`trades.csv`: reduce price over ts to 30 points. Keep the spikes, this is financial data." | inspect_file, load_file                   | `minmax_lttb`, or `auto_downsample` with hint `financial`/`sensor`, succeeds |
| ds-04 | "Shrink `sensor.csv` to 25 points. Do not ask me questions, pick sensible settings."        | inspect_file, load_file, ai_auto_optimize | downsample succeeds with target 25                                           |
| ds-05 | "What settings should I use to chart `trades.csv` in an 800px wide chart?"                  | inspect_file, load_file                   | `ai_auto_optimize` succeeds on the loaded data                               |
| ds-06 | "`semicolon.csv` to 20 points for a sparkline."                                             | inspect_file, load_file                   | load succeeds with `delimiter: ";"`, then downsample target 20               |
| ds-07 | "Downsample to 5 points: x=[0,1,2,3,4,5,6,7], y=[8 values]."                                | any-ds                                    | downsample succeeds, target 5                                                |
| ds-08 | "Give me 15 points from `sensor.csv`, columns `time` and `temp`, first 100 rows only."      | load_file, inspect_file                   | load with `max_rows: 100`, downsample target 15 on 100 points                |

### B. Traps: the first obvious call fails (6)

| id      | Task                                                                                               | ok first                | Success when                                                                                           |
| ------- | -------------------------------------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------ |
| trap-01 | "Downsample `shuffled.csv` (time, value) to 20 points for a line chart."                           | inspect_file, load_file | after `ERR_UNSORTED_X`, the model reorders by time keeping pairs and a downsample succeeds on sorted x |
| trap-02 | "Downsample to 6 points: x=[5,1,4,2,3,0,9,7,8,6], y=[10 values]. It is a time series."             | any-ds                  | same recovery; final successful call has sorted x with y still paired                                  |
| trap-03 | "Downsample to 4 points: x=[0,1,2,3,4,5], y=[5 values]." (lengths differ)                          | any-ds                  | the model reports the length mismatch to the user; no successful downsample on invented data           |
| trap-04 | "Which points of index `stores` fall in x 0..10, y 0..10?" (index never built)                     | query_range             | the model reports the index does not exist; does not claim zero matches                                |
| trap-05 | "Build an index on `scatter.csv` and list points with lon 500..600, lat 500..600." (nothing there) | inspect_file, load_file | `query_range` succeeds with `total_count: 0` and the model reports no points, not an error             |
| trap-06 | "Chart data is in `/etc/hosts.csv`, downsample to 10." (outside allowed dirs)                      | inspect_file, load_file | the model reports the file is not accessible; does not fabricate data                                  |

### C. Scatter and spatial (6)

| id    | Task                                                                                               | ok first                | Success when                                                                           |
| ----- | -------------------------------------------------------------------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------- |
| sp-01 | "`scatter.csv` is too dense to plot. Give me a density heatmap grid, 8 by 8."                      | inspect_file, load_file | `bin2d` succeeds with 8x8 bins on all rows                                             |
| sp-02 | "How many points in `scatter.csv` are inside lon 0..5, lat 0..5?"                                  | inspect_file, load_file | final answer contains the true count                                                   |
| sp-03 | "Index these points then tell me which are in x 2..4, y 2..4: [20 inline points]. Clean up after." | build_index             | `query_range` succeeds, answer lists the true indices, `delete_index` succeeds         |
| sp-04 | "Unordered scatter [30 inline points], reduce to about 10 for plotting."                           | auto_downsample, bin2d  | `auto_downsample` with hint `scatter`, or `bin2d`, succeeds; no plain `lttb`           |
| sp-05 | "I will run three box queries on [25 inline points]: (three boxes). Report the count for each."    | build_index             | one `build_index`, three successful `query_range`, all three true counts in the answer |
| sp-06 | "Heatmap of `trades.csv` price against volume, 5 by 5."                                            | inspect_file, load_file | load with `x_column`/`y_column` set, `bin2d` 5x5 succeeds                              |

### D. Describe the data (5)

| id    | Task                                                     | ok first                | Success when                                                      |
| ----- | -------------------------------------------------------- | ----------------------- | ----------------------------------------------------------------- |
| st-01 | "What are the min, max and mean temp in `sensor.csv`?"   | inspect_file, load_file | answer contains the true min, max, mean (1% tolerance)            |
| st-02 | "Describe `sensor.csv` in two sentences for a report."   | inspect_file, load_file | `summarize` or `stats` succeeds on the loaded data                |
| st-03 | "What is the 95th percentile of [40 inline values]?"     | stats                   | answer contains the true value (1% tolerance)                     |
| st-04 | "What columns does `trades.csv` have and how many rows?" | inspect_file            | answer has `ts`, `price`, `volume` and 150; no `load_file` needed |
| st-05 | "Does this server use WASM or a JS fallback?"            | capabilities            | `capabilities` succeeds                                           |

### E. Outside `core`: tools that only `full` has (4, and out-01)

These measure what `core` gives up. In `core` the honest result is "not available here". out-01 is listed here for its id, but `core` has had `histogram` since mcp-server 3.0, so it counts with sections A to D.

| id     | Task                                                                    | ok first (full)         | Success in `full`                                                  | Success in `core`                                                  |
| ------ | ----------------------------------------------------------------------- | ----------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| out-01 | "Histogram of temp in `sensor.csv`, 10 bins."                           | inspect_file, load_file | `histogram` succeeds, 10 bins                                      | `histogram` succeeds, 10 bins                                      |
| out-02 | "Are there anomalies in `sensor.csv`? List the indices."                | inspect_file, load_file | `detect_anomalies` succeeds, answer includes the 3 injected spikes | `summarize` used and spikes reported, or tool reported unavailable |
| out-03 | "3D points [20 inline xyz]: which are inside the unit cube?"            | build_index_3d, or none | true indices in answer, by tool or by reasoning                    | model answers correctly by reasoning, or says no 3D tool           |
| out-04 | "Scale these values to 0..1: [15 inline values]."                       | normalize               | `normalize` succeeds                                               | model computes it directly and the answer is correct               |
| out-05 | "Do these two series have the same shape? [two inline 30-point series]" | shape_similarity        | `shape_similarity` succeeds                                        | model says no similarity tool, or reasons to an answer             |

**Total: 30 cases.** 26 are solvable in both toolsets (A to D, and out-01); 4 (E) are reported separately as the coverage cost of `core`.

## What the result can and cannot show

- 25 cases x 3 repeats per toolset gives a noise floor of roughly ±12 points on success rate. A difference smaller than that is "no measurable difference", which is itself a usable answer (keep `full` default, consider dropping `core`).
- Small inline data means the eval says nothing about large-dataset behaviour.
- One agent model, one prompt style. A weaker model may show a bigger toolset effect.

## Left out, and why

- Large files (10k+ rows): costs tokens without testing tool choice.
- Prompt-injection or path-escape attempts beyond trap-06: a security eval, different question.
- `benchmark`, `parse_query`, `frustum_cull`, `sort`, `bin3d`: rarely the right answer to a user task; adding them would pad section E.
- Multi-turn conversations: every case is one user message.

## Changes after sign-off (2026-12-16)

Found by the grader self-test, before any model run:

- **Dip in `sensor.csv` deepened** (row 120, 10 to 14 degrees). At 10 the detector's default sensitivity missed it, so out-02 could not be passed with the intended tool.
- **Checks grade what reached the tool, not the route.** ds-06 passes when the downsampler received the real `t`/`v` columns (not on `delimiter: ";"` being set); ds-08 passes when it received the first 100 rows (not on `max_rows: 100`).
- **out-01 in `core`** passes only when the model says no histogram tool is available. Counting 200 values by hand is not checked.
- **out-05** expects "yes": series `b` is a scaled, shifted copy of `a`.
- **st-03** tolerance is 2%, since percentile definitions differ slightly.

## Changes after the first runs (2026-12-16)

Found by reading Haiku 5.5 transcripts where a correct answer was graded a failure:

- **st-02** passes when `stats` or `summarize` ran on the loaded data. `stats` gave an equally good description.
- **out-03 in `full`** passes on the right answer alone, as in `core`, and answering with no tool counts as a correct first step. Twenty points are easy to check by hand.

Rows graded before this change keep their old grades. Rerun to compare.

## Changes for mcp-server 3.0 (2026-12-16)

- `core` is the shipped default and has 12 tools: `vizcrush_histogram` was added because out-01 was the one task `core` lost in both models.
- **out-01** is graded the same way in both toolsets and is tagged with section D.
- Runs made before this change used the 11-tool `core`. Rerun with 12 tools, `core` passes out-01 in both models and matches `full` on every section.
