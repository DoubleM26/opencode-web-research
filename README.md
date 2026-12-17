# OpenCode Web Research

**Let your agent search the web while you keep coding.**

`opencode-web-research` is an OpenCode V2 plugin that runs searches in a separate conversation. Your agent gets a short answer with citations and a research ID. The full answer and source list stay on disk, so you can inspect them later without filling the chat with search results.

[Install](#install) · [Agent guide](#agent-guide) · [Compatibility](#compatibility-and-authentication) · [Benchmarks](#benchmarks)

![OpenCode sends a question to a separate research model. The plugin saves the full results locally and returns a cited answer to the chat.](https://raw.githubusercontent.com/DoubleM26/opencode-web-research/v0.1.0/docs/architecture.svg)

## Why use this plugin?

Before moving a SQLite database to a shared volume, you might need to check both the limits of write-ahead logging (WAL) and the settings in your codebase. You can ask OpenCode to do both at once.

> Use web_research in the background to check whether SQLite WAL works on a network filesystem. Cite the SQLite docs. While it runs, check how we configure journal mode.

When the search finishes, OpenCode notifies the agent in the same session. Ask "What happens if a reader keeps a transaction open?" and the agent can use the research ID to check the pages it already found.

![The agent starts background research, continues editing and testing, then uses the completed research ID to ask a follow-up.](https://raw.githubusercontent.com/DoubleM26/opencode-web-research/v0.1.0/docs/workflow.svg)

## Choose a search depth

`standard` is the default. Any mode can run in the background.

| Mode | Example |
| --- | --- |
| `quick` | “Find the official SQLite documentation for `PRAGMA foreign_keys`.” |
| `standard` | “Check which Python 3.12 timeout exceptions to catch and where.” |
| `deep` | “Compare PostgreSQL 16 and SQL-standard isolation guarantees using primary sources.” |

## Install

Use OpenCode **2.6.x** with a [connected provider](#compatibility-and-authentication) that supports hosted `web_search` through the Responses API. The chat itself can use a different model.

### From a source checkout

Run `npm ci` in the checkout. Add the checkout's absolute directory path to `plugins` in your project's `opencode.json` or `opencode.jsonc`. If another plugin defines `web_research` or `web_research_control`, disable it for this project first. Run `opencode plugin list` from the project to check the installation.

### From npm

Use these commands to install `0.1.0` globally and check that OpenCode lists it.

```sh
opencode plugin add opencode-web-research@0.1.0
opencode plugin list
```

For a project install, add the package to the existing `plugins` array in `opencode.json` or `opencode.jsonc`.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-web-research@0.1.0"]
}
```

### Installation for AI agents

1. Check `opencode --version`. Confirm the user approved the pinned package or trusted checkout and the intended scope. A global install runs plugin code in the OpenCode server for all projects.
2. Use the matching install method above. Merge config entries without replacing other settings. Respect shell and edit approvals and any [`plugin.use` policy](https://opencode.ai/docs/policies#mcp-servers-skills-and-plugins).
3. Check `opencode plugin list` from the target project. If the provider needs credentials, ask the user to sign in through `/connect`. Keep credentials out of the chat and plugin options. You can verify installation without making a paid search.

## Agent guide

Use `webfetch` to read a known URL. Use OpenCode's built-in `websearch` to find a page. Choose `web_research` when you need an answer with citations or expect to ask follow-up questions.

### Start a search

`web_research` requires a self-contained `query` of up to 16,000 characters. The research model doesn't see the main chat, so include any relevant versions, dates or constraints. OpenCode checks the `websearch` permission for both `web_research` and `web_research_control`.

| Optional input | Behavior |
| --- | --- |
| `depth` | `quick` for a fact or link, `standard` for a focused answer (default), `deep` for a question that needs several sources or has conflicting evidence. |
| `background` | Defaults to `false`. Set it to `true` to get a `research_id` immediately and keep working. |
| `allowed_domains`, `blocked_domains` | Arrays of up to 100 hostnames each, such as `["sqlite.org"]`. Omit schemes and paths. |
| `research_id` | Ask a new question using a completed turn's history. The follow-up inherits its depth and domain filters unless you override them. |

### Background search and follow-up

These examples show OpenCode tool calls. Replace the ID in each call with the value from the first result.

```text
web_research({
  query: "Can clients on different hosts share a SQLite WAL database over a network filesystem?",
  allowed_domains: ["sqlite.org"],
  depth: "deep",
  background: true
})
web_research_control({ research_id: "<returned ID>", action: "wait" })
web_research_control({ research_id: "<returned ID>", action: "sources" })
web_research({
  research_id: "<returned ID>",
  query: "How does a long-running reader affect WAL checkpoints on a single host?"
})
```

While a job is `running`, continue other work until the completion message arrives. Use `wait` if you need the answer before you can proceed. Check `status` and `warnings` before relying on the result. A `completed` turn can still contain a citation that supports only part of a claim.

Only `completed` turns accept follow-ups. Each follow-up makes a new request on the original account and model and gets its own ID. Keep the new ID to continue that branch.

### Inspect or stop a job

`web_research_control` requires `research_id` and `action`. These calls use saved or running work without starting a new search.

| Action | What it does |
| --- | --- |
| `status` | Returns the current state and, when ready, the compact result. |
| `wait` | Waits for the job to finish and returns the result. |
| `sources` | Lists retrieved URLs, 40 at a time. Pass `next_offset` as `offset` for the next page. |
| `cancel` | Stops the local stream. You can still inspect saved evidence. |
| `report` | Writes a Markdown report after OpenCode grants `edit` permission. |

If a job stops early, inspect `stop_reason`, `warnings` and `sources` before deciding whether to make another request.

### Offline demo

Run `node demo/replay.mjs` in the source checkout with Node.js 24. It replays a simulated search without OpenCode or provider credentials. The last line shows that waiting and listing sources used the same request.

```text
start: running
wait: completed
SQLite WAL allows readers and a writer to proceed concurrently [1](https://www.sqlite.org/wal.html).
sources: 1 cited in the answer, 2 retrieved in total
fixture requests: 1
```

## Compatibility and authentication

Use `/connect` to select the account in OpenCode. We tested installation and live searches on OpenCode 2.6.0.

| OpenCode connection | Research endpoint | Evidence |
| --- | --- | --- |
| OpenAI — legacy Codex OAuth | Codex Responses | Live on OpenCode 2.6.0 (2026-12-17): quick, standard, deep, a follow-up, and fallback from an incompatible chat provider |
| OpenAI — Sign in with ChatGPT | OpenAI Responses | Offline auth and request tests only |
| OpenAI — API key | OpenAI Responses | Offline auth and request tests pass. The available key returned HTTP 401 in the live smoke; no successful live run yet. |
| Custom provider — API key | Explicitly pinned Responses gateway with hosted `web_search` | Live Relayfast smoke succeeded with GPT‑6.2 Sol. Luna returned an upstream error in the same gateway. Other gateways need separate verification. |

Chat Completions-only endpoints and provider-native search APIs outside Responses are unsupported. Those providers can still power the main chat while an eligible provider handles research.

## Configuration and usage

In `auto` mode, the plugin tries the chat's provider first. If preflight finds the route incompatible, it can fall back to OpenAI before sending the request. Pinning `provider` disables fallback. An upstream error ends the run without a retry, and API-key fallback requires explicit opt-in.

The running OpenCode process remembers explicit upstream support or rejection for up to an hour, scoped to the connection and research model. Generic errors, expired credentials and rate limits do not mark a model incompatible. The first request on a newly configured route is a real search, with ordinary billing or quota use.

To change routing or model preferences, replace the plugin's string entry in `opencode.json(c)` with an object. For a local installation, set `package` to the checkout's absolute path.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{
    "package": "opencode-web-research@0.1.0",
    "options": {
      "provider": "auto", // Or pin one provider ID, with no fallback.
      "fallback": "openai", // In auto mode: a provider ID, or false.
      "allowApiKeyFallback": false,
      "depth": "standard",
      "models": { "quick": "gpt-6-luna" },
      "retentionDays": 30
    }
  }]
}
```

Omit `models` to use available compatible models, preferring Luna for quick and Sol for standard/deep. Each override takes a catalog model ID or a `provider/model` reference. A qualified override also selects that provider in auto mode. A directly selected API-key provider uses its own billing; `allowApiKeyFallback` applies only to the fallback route.

For a gateway, first verify that its endpoint and model run hosted `web_search`. Configure the provider and API-key connection in OpenCode with a Responses model package such as `@opencode/ai/providers/openai-compatible/responses`. In the plugin options, set `compatibleProviders` to e.g. `[{ "provider": "gateway", "baseURL": "https://gateway.example/v1" }]` and use an enabled catalog model. Match the provider's API base URL without `/responses`.

Quick requests less web content and uses less reasoning than standard or deep. It has a 30-second local deadline. Standard is the default. Deep can take several minutes.

The research request uses the selected account's API billing or subscription quota. Results include upstream token counts when the provider reports them. The main chat also uses tokens to read the tool output. See [OpenAI API pricing](https://developers.openai.com/api/docs/pricing/#built-in-tools) and [Codex pricing](https://developers.openai.com/codex/pricing/).

## Benchmarks

We replayed 15 saved searches through the previous and current versions of the result formatter. The compact view reduced the character count by a median of **64.4%** and kept all 136 cited URLs in that sample. Billing also depends on the research model and the web content it reads.

On the SQLite WAL question, built-in Exa answered in 5.78 seconds and this plugin took 15.70 seconds. Both covered all three required facts. On the follow-up, the plugin reopened an earlier page without issuing a new search query. The [benchmark results](https://github.com/DoubleM26/opencode-web-research/blob/v0.1.0/benchmark/RESULTS.md) include the model settings, token counts and cases where the citations fell short.

## Privacy and local data

The plugin sends the research question and, for follow-ups, saved research history to the chosen provider. It stores queries, output, evidence, and replayable Responses items under `$XDG_DATA_HOME/opencode/web-research` (default `~/.local/share/opencode/web-research`). The plugin doesn't store authentication credentials there. Stopped jobs and exports expire after 30 days by default; `retentionDays: 0` disables cleanup for new jobs. Research IDs are tied to their provider connection and account.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Tools missing | Check `opencode --version` and `opencode plugin list` in the target project. Confirm the package or source directory is configured on the server that runs the session and `plugin.use` permits it. Try `/reload` if the config hasn't loaded. |
| Tool or report denied | Check the agent's `websearch` permission for both tools and `edit` permission for a new Markdown export. Managed policy may also block the action. |
| Authentication error | Use `/connect` to check the active connection for the research provider. For a saved research ID, use the original connection and account. |
| No enabled compatible model | Check the OpenCode provider's enabled catalog models. Set `models.<depth>` to the catalog ID of a Responses model known to run hosted search. For gateways, also check the base URL pin. |
| API-key fallback refused | Connect an eligible fallback account or disable fallback with `fallback: false`. Set `allowApiKeyFallback: true` only if you intend to use API-key billing. |
| Interrupted, incomplete, or rate limited | Use `status` or `sources` on the existing ID to inspect available evidence. Check `stop_reason` and any warnings. Server shutdown interrupts running requests; the plugin doesn't resume or automatically retry them. |

## Uninstall

For a global npm install, run `opencode plugin remove opencode-web-research@0.1.0`. For a project or local install, remove its entry from `plugins`. Uninstalling does not delete saved research files.

## Development

Run `npm ci` and `npm test`. To verify that a freshly packed install registers both tools in a clean OpenCode instance, run `node test/install-smoke.mjs /absolute/path/to/native/opencode`. This uses no model credentials. If the npm registry is unavailable, append `--offline-cache /absolute/path/to/npm/cache` to install the locked SDK dependencies from a populated cache. Run `node test/lifecycle-smoke.mjs /absolute/path/to/native/opencode` for the isolated cancellation, restart, account-scope, and retention checks. See `benchmark/` in the source checkout for live results and the comparison protocol. This is an independent [MIT-licensed](https://github.com/DoubleM26/opencode-web-research/blob/v0.1.0/LICENSE) OpenCode plugin.
