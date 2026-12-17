# Compare search tools

`cases.json` contains 100 public developer questions with expected facts: 20 facts, 20 versioned documentation questions, 15 errors, 15 comparisons, 10 conflicting-source questions, 10 multistep investigations and 10 follow-ups. The tools receive only the question. A reference is a starting point for the evaluator; other primary sources can earn full credit.

See [the December benchmark pilot](RESULTS.md) for measured results and profile decisions.

## Run a controlled model comparison

Use OpenCode 2.6.x, this repo's locked dependencies (`npm ci`) and a connected OpenAI account. Run the benchmark in a scratch directory where the local benchmark plugin may load. It uses the active OpenCode credential; it doesn't read or print credentials. API-key requests require explicit `allowKey: true` in the options file passed to `init`.

```sh
node benchmark/run.mjs init /absolute/path/to/new-run
node benchmark/run.mjs run /absolute/path/to/new-run --dry-run
node benchmark/run.mjs run /absolute/path/to/new-run \
  --cases sqlite-foreign-keys,python-timeout-error,etag-preconditions,postgres-repeatable-read \
  --depth standard --models gpt-6-luna,gpt-6.1-sol,gpt-6.2-sol,gpt-6.3-astra --budget 16
node benchmark/run.mjs review /absolute/path/to/new-run > review.json
node benchmark/run.mjs summary /absolute/path/to/new-run --scores scores.json
```

`--budget` limits new research turns, including required parent turns. It does not cap tokens or dollars. `--seed` shuffles cases and model order reproducibly; `--repeat` schedules additional independent attempts. `review` and scored summaries use the run's saved corpus; new dispatch requires the same corpus fingerprint. If a request is lost mid-run, rerunning the same schedule does not repeat it. A rate-limit response stops dispatch. `--server` selects an existing private OpenCode server if needed. Keep the private run directory: it holds the launch config, full evidence, original result, and attempt records. Publish reviewed data only, without research IDs, private configuration, or encrypted replay state.

For blind scoring, hand reviewers `review.json` alone. Save an array with `id`, `checks` (one mark per expected fact: `correct`, `missing`, `wrong`), and `citations` (one mark per listed URL: `supports`, `partial`, `unsupported`, `unreachable`). The summary uses nearest-rank p50/p95, groups by provider/model/depth/profile, and omits missing usage from percentiles. These measurements do not include a main chat model.

## Compare OpenCode workflows

1. Compare end to end in separate OpenCode sessions with the same main model. Pin the OpenCode version, competing plugin versions, account type and date. In each session, expose only the search tool under test. Run each case three times in shuffled order. For a follow-up, reuse the tool's conversation or session mechanism and record whether it was able to continue.
2. For each run, capture elapsed time, status, search provider/model, main-model and research-model token usage where reported, counted search actions, final answer and cited links. Record missing usage as `null`. For API-key runs, apply the published pricing for each model and search tool; report measured subscription usage separately where available.
3. Have a reviewer grade answers without seeing the tool names. Score each expected fact as correct, missing or wrong. Check that each link exists and supports the associated claim. Report factual accuracy, citation support, failure rate and median/p95 latency, split by depth. Report sample sizes and keep raw results for reproduction.

`node benchmark/baseline.mjs /absolute/path/to/new-run provider/model [plugin-id ...]` runs the SQLite WAL question and follow-up in separate OpenCode locations using built-in Exa and this plugin with the same chat model. Set `BENCHMARK_CASE=sqlite-foreign-keys` for the second, single-turn case. It will use the connected chat model, Exa, and the active OpenAI account. Pass any globally installed plugin IDs as arguments to disable them in the benchmark locations. The raw assistant messages capture both tool calls and the final answers. Set `BENCHMARK_PLUGIN_PATH` to the absolute path of a fresh package directory if the running OpenCode server has already loaded an earlier build from the checkout. To reproduce the plugin's Relayfast arm, set `BENCHMARK_MODE=web-research BENCHMARK_RELAYFAST=1` and use `relayfast-openai/gpt-6.2-sol` for the chat. That uses the active Relayfast key for both chat and research.

`node benchmark/competitors.mjs /absolute/path/to/native/opencode` runs the [pinned competitor compatibility matrix](competitors/README.md) on macOS. The isolated hosts use a deterministic local Responses/search fixture and fake credentials. It verifies installation, tool calls and integration with native search or chat. Synthetic answers cannot establish relative quality, latency or cost. See [`competitors/pins.json`](competitors/pins.json) for the exact releases and revisions.

## Reproduce the compact-view measurement

`node benchmark/compact.mjs /path/to/trusted/legacy/search.js /path/to/private/legacy/account/jobs 15` renders the 15 oldest completed jobs through both renderers. It only prints aggregate sizes and citation counts. Use the original renderer and a fixed snapshot of job files to reproduce the exact pilot sample. The prior private renderer and artifacts are not part of this repo. The compact-output tests in `test/search.test.js` provide public fixtures for citation retention, truncation and full-source retrieval.

## Initial live smoke test

OpenCode 2.6.0, legacy ChatGPT/Codex OAuth, 2026-12-17. All six research turns completed. Elapsed time and tokens cover the research request only, excluding the main chat's tool selection and reply.

| Case | Depth | Research model | Time | Upstream tokens | Primary citation |
| --- | --- | --- | ---: | ---: | --- |
| SQLite foreign keys | Quick | GPT-6 Luna | 6 s | 8,723 | [SQLite](https://www.sqlite.org/foreignkeys.html) |
| Git force-with-lease, fallback to OpenAI | Quick | GPT-6 Luna | 5 s | 8,779 | [Git `push` manual](https://git-scm.com/docs/git-push.html) |
| SQLite WAL | Standard | GPT-6.1 Sol | 10 s | 8,631 | [SQLite](https://www.sqlite.org/wal.html) |
| SQLite WAL follow-up | Standard | GPT-6.1 Sol | 13 s | 13,245 | [SQLite checkpoint starvation](https://www.sqlite.org/wal.html#avoiding_excessively_large_wal_files) |
| ETag preconditions, background and wait | Deep | GPT-6.1 Sol | 49 s | 39,038 | [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110.html), [Go `net/http`](https://go.dev/src/net/http/fs.go) |
| ETag preconditions, repeat using the direct tools | Deep | GPT-6.1 Sol | 45 s | 47,308 | [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110.html), [Go `net/http`](https://go.dev/src/net/http/fs.go) |

For the fallback run, the chat used a different provider that the plugin had not configured for hosted web search. The Git citation pointed to the official manual, but did not pin the version. The follow-up checked existing evidence without issuing a new search query. The SQLite foreign-keys answer omitted the caveat that the compile-time default can be changed. This smoke test does not compare models or plugins, establish typical performance, or measure subscription spend.
