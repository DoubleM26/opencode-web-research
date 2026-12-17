# December 2026 benchmark pilot

OpenCode 2.6.0, December 17, 2026. The live pilot covers selected cases from the 100-case corpus, with one attempt per arm and case in each trial. Times and usage from the direct runs refer to research only. Token counts are upstream reports, including web context where reported; they are not an invoice or a measure of subscription credits.

## Controlled research model comparison

Same legacy Codex OAuth connection, standard profile, medium reasoning and medium search context. Cases: SQLite foreign keys, Python timeouts, HTTP ETag preconditions, PostgreSQL repeatable read. A separate evaluator scored responses without model labels. Each model received 14 fact checks. All 16 requests completed. Percentiles use nearest rank; with four runs, p95 is the slowest of the four.

| Research model | p50 / p95 | p50 / p95 upstream tokens | Correct / missing / wrong | Cited URLs: supports / partial |
| --- | ---: | ---: | ---: | ---: |
| GPT-6 Luna | 11.53 / 16.28 s | 13,237 / 13,309 | 10 / 4 / 0 | 4 / 1 |
| GPT-6.1 Sol | 19.57 / 31.25 s | 13,571 / 26,477 | 14 / 0 / 0 | 9 / 2 |
| GPT-6.2 Sol | 17.10 / 22.12 s | 15,773 / 17,308 | 12 / 2 / 0 | 3 / 1 |
| GPT-6.3 Astra | 25.17 / 53.78 s | 9,600 / 15,268 | 13 / 1 / 0 | 11 / 1 |

The first trial had 49/56 correct facts and no unsupported or unreachable annotated URLs. Omissions included the `asyncio.shield()` caveat, a requested HTTP implementation reference, a PostgreSQL retry requirement, and the SQLite compile-time default. This trial predates the runner's corpus snapshots; the table records its original blind grading. The repeat trial used the saved corpus and is the reproducible release baseline.

The second trial completed another 16/16 requests on the same four questions with the same reasoning and search context. It used the release prompt, which asks for a shorter answer and explicit version matching, so the trials are reported separately.

| Research model | p50 / p95 | p50 / p95 upstream tokens | Correct / missing / wrong | Cited URLs: supports / partial / unsupported |
| --- | ---: | ---: | ---: | ---: |
| GPT-6 Luna | 10.29 / 18.04 s | 9,150 / 13,569 | 11 / 3 / 0 | 2 / 2 / 0 |
| GPT-6.1 Sol | 18.32 / 40.14 s | 17,551 / 30,709 | 14 / 0 / 0 | 6 / 4 / 2 |
| GPT-6.2 Sol | 14.82 / 24.76 s | 13,612 / 19,685 | 13 / 1 / 0 | 5 / 1 / 0 |
| GPT-6.3 Astra | 24.35 / 35.99 s | 9,769 / 14,294 | 13 / 1 / 0 | 11 / 0 / 0 |

The second evaluator gave 51/56 correct facts and marked two of 33 cited URLs unsupported: both official PostgreSQL PDF links led to pages that did not contain the claimed example. Across both trials, Sol 6.1 missed no required facts, Luna had the lowest p50 latency, and Astra had the most supporting annotated links. This supports keeping the current defaults on these questions; it does not establish a universal model ranking. Counts cover URLs identified by provider annotations; answers may contain other Markdown links. The [per-attempt measurements and grade counts](pilot.csv) contain no prompts, account data, or replay state.

## Profile choices

| Variation | Evidence | Default decision |
| --- | --- | --- |
| Quick: Luna vs 6.1 Sol | Both passed 5/5 facts across SQLite foreign keys and Git lease. Luna: 6.62–7.49 s and 8,771–8,916 tokens; Sol: 8.87–15.98 s and 8,841–12,984 tokens. Both had an unversioned Git annotation. | Keep Luna first. The final quick prompt asks for the decisive caveat and matching edition. Recheck: 7.54 s and 6.08 s, respectively; both answers mention the required detail and the latter links to Git 2.47.0, though its inline annotation still points to the unversioned manual. |
| Standard: low vs medium effort | Same 6.1 Sol and medium context. Low passed 6/6 facts in 8.27 and 27.43 s. Medium passed 6/6 on the same two questions in 8.65 and 26.54 s. No consistent speed advantage. | Keep medium effort/context and 6.1 Sol first. |
| Standard: low, medium, and high search context | Same 6.1 Sol, medium effort, ETags and PostgreSQL repeatable read. Each arm passed 8/8 facts. Supporting/partial URLs: low 3/2, medium 4/2, high 6/0. Low: 30.33–30.75 s, 19,535–26,453 tokens; medium: 19.57–31.25 s, 13,571–26,477 tokens; high: 19.57–30.81 s, 13,345–22,002 tokens. The same-session medium attempts errored in the runner; the medium measurements are from the controlled comparison above. | Keep medium as the default. High had better citation support on these two questions; the sample is too small to generalize. |
| Deep: high vs extra-high effort | Same 6.1 Sol and high context on ETag preconditions. Both passed 4/4 facts. High: 50.39 s, 40,109 tokens, 2 supporting URLs. Extra-high: 99.72 s, 58,613 tokens, 1 supporting and 1 partial URL. | Keep high effort/context and unlimited returned web content. |
| Quick API-key route: four-call cap vs one | Pinned Relayfast GPT-6.2 Sol, same SQLite/Git questions. Four: 4.89–5.23 s, 8,993/13,194 tokens. One: 5.32–6.11 s, 8,912/13,159 tokens. Each recorded one actual search; this did not stress the cap. | Keep four pending a larger trial. OAuth does not use this request field. |

The profiles run also passed the direct SQLite WAL parent. Its first continuation completed upstream but failed at the benchmark RPC boundary. After the adapter fix, an independent replay run completed both turns: 10.79 s, 8,482 tokens for WAL and 10.52 s, 13,251 tokens for the follow-up. The latter checked an existing page and sent no new search query. A generic server error on Relayfast Luna did not mark the endpoint incompatible. Four attempts with the available OpenAI API key returned HTTP 401. No live Sign in with ChatGPT credential was present.

The two release-prompt quick answers were 365 and 399 characters. Release-prompt standard answers from the default model (6.1 Sol) had a p50 of 2,118 and a maximum of 3,791 characters on the four controlled cases. These are answer lengths, excluding the separate source list. Neither quick run approached the 30-second deadline; the pilot does not establish an optimal deadline.

## Compact tool view

Re-rendered the same 15 previously completed Codex jobs with the old renderer and the release renderer. Compared the JSON fields shared by the two renderers (status, answer, warnings, sources and nonempty search actions). Median lengths were 23,801 and 8,323 JS string characters; the median paired reduction was **64.4%**. All **136 of 136** citation URLs in the full release results survived in the compact view in this sample. All 15 completed, with one shortened view. This is an offline size comparison, not a billed token or latency estimate. Prompts and raw replay items from those earlier jobs are private.

## OpenCode integration comparisons

[The pinned compatibility matrix](competitors/README.md) verifies which alternatives run on OpenCode 2.6.0. The synthetic test exercised two turns per working alternative, with no real credentials or live inference. One V1 plugin failed the V2 entrypoint check. These fixture results do not compare answer quality.

### Built-in Exa vs. the plugin

Both ran in separate OpenCode locations with GPT-6.2 Sol as the chat model. On `sqlite-wal` and `sqlite-wal-followup`, the plugin used standard GPT-6.1 Sol via legacy Codex OAuth. The parent passed all three required facts and the follow-up passed both; both workflows cited the official SQLite documentation for their claims. Main-model tokens are the sum of OpenCode's reported input, output and cache reads for the turn. Exa does not report separate search-model tokens.

| Workflow | WAL / follow-up wall time | Main tokens | Research tokens | Follow-up behavior |
| --- | ---: | ---: | ---: | --- |
| Built-in OpenCode Exa | 5.78 / 4.49 s | 6,504 / 15,625 | — | Called search again |
| OpenCode Web Research | 15.70 / 14.70 s | 3,316 / 4,866 | 8,712 / 13,323 | Continued the saved ID, opened a prior page, and issued no new search query |

Earlier runs exposed a failure: the chat model paraphrased the question into a page lookup, and the research model opened the page without issuing a query. The tool reported `incomplete`, so its result could not serve as a parent; the chat had to retry with fresh research. The tool now accepts page-only research when it opened and cited every explicitly named URL. An ambiguous domain and filename supplied separately are still insufficient. In the successful measured run, the first turn issued one query and the second resumed successfully. Exa was faster on both questions, and the plugin's smaller main-chat input did not translate to lower reported model usage. Exa's separate search usage was unavailable. Provider quotas and credits are accounted for separately; token counts are not a price comparison.

On the second case, `sqlite-foreign-keys`, the built-in Exa request returned HTTP 403. The failed turn took 12.04 s and the main model reported 2,157 tokens. The final chat text from that turn is excluded from source-verified scoring. The plugin, run with both chat and research on Relayfast for this case, completed with SQLite citations in 15.87 s. One rejected Exa request does not establish a failure rate.

### Pinned competitor pilot on Relayfast

All three eligible third-party arms answered the same `sqlite-wal` case with GPT-6.2 Sol and the same Responses gateway. A blind evaluator gave all three **3/3** facts and verified that official SQLite URLs supported all required facts. One extra recommendation was not supported by the answer's citation. No call failed or retried. The broker buffers responses, so these are turn wall times rather than time to first token.

| Arm | Wall time | Main tokens | Separate research tokens | Total tokens | Queries / hosted actions |
| --- | ---: | ---: | ---: | ---: | ---: |
| emilsvennesson 0.7.1 | 11.31 s | 817 | 13,563 | 14,380 | 1 / 2 |
| gotenksIN 1.4.0 | 9.99 s | 1,314 | 8,859 | 10,173 | 1 / 1 |
| petkiii `7ad0e75` | 4.75 s | 8,948 | — | 8,948 | 1 / 1 |
| OpenCode Web Research, standard | 8.19 s | 3,169 | 8,951 | 12,120 | 1 / 1 |

The plugin row is a separate OpenCode run on the same question, gateway and models, using its ordinary tool and agent prompting instead of the competitors' forced-tool broker. Its answer also passed all three facts, and its cited URLs support those facts; the citation on an extra client/server recommendation does not establish that recommendation. Its follow-up ran in 8.31 s, with 4,447 main tokens, 11,258 research tokens and one page open without a search query. The third-party arms did not run a live follow-up. Petkiii runs search within the main model request; its research tokens cannot be separated from main inference.

The same four arms each completed the second question, `sqlite-foreign-keys`. The three brokered arms used seven new upstream requests in total without retries. All three passed the independent blind review at **3/3** facts; the plugin's separately checked answer also passed **3/3**. All four cited official SQLite pages that support the claims, but none cited a 3.46.0-pinned source.

| Arm | Wall time | Main tokens | Separate research tokens | Total tokens | Queries / hosted actions |
| --- | ---: | ---: | ---: | ---: | ---: |
| emilsvennesson 0.7.1 | 18.60 s | 1,517 | 19,671 | 21,188 | 2 / 3 |
| gotenksIN 1.4.0 | 9.80 s | 1,110 | 12,959 | 14,069 | 1 / 2 |
| petkiii `7ad0e75` | 5.63 s | 8,815 | — | 8,815 | 1 / 1 |
| OpenCode Web Research, standard | 15.87 s | 3,076 | 13,244 | 16,320 | 1 / 3 |

Petkiii was fastest with the lowest reported total usage on both cases. OpenCode Web Research was faster than the separate-model alternatives on WAL and slower than gotenksIN on foreign keys. DavidNepozitek and ysm-dev passed the compatibility fixture; their fixed legacy Codex endpoints were outside the authorized Relayfast broker route. Mateus's pinned version did not load on V2. Two single-attempt questions cannot rank overall quality, reliability, or cost.
