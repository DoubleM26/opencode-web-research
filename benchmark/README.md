# Compare search tools

`cases.json` contains versioned developer questions and expected facts. Run the questions without showing the tool the checks or reference URLs. A reference is a starting point for the evaluator; other primary sources can earn full credit.

1. Compare end to end in separate OpenCode sessions with the same main model. Pin the OpenCode version, competing plugin versions, account type and date. In each session, expose only the search tool under test. Run each case three times in shuffled order. For a follow-up, reuse the tool's conversation or session mechanism and record whether it was able to continue.
2. For each run, capture elapsed time, status, search provider/model, main-model and research-model token usage where reported, counted search actions, final answer and cited links. Record missing usage as `null`. For API-key runs, apply the published pricing for each model and search tool; report measured subscription usage separately where available.
3. Have a reviewer grade answers without seeing the tool names. Score each expected fact as correct, missing or wrong. Check that each link exists and supports the associated claim. Report factual accuracy, citation support, failure rate and median/p95 latency, split by depth. Report sample sizes and keep raw results for reproduction.

To isolate the effect of research model or effort, run a separate comparison using the same OpenCode version and provider connection. A tool that does not expose a comparable model or depth should appear only in the end-to-end comparison.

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
