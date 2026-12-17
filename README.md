# OpenCode Web Research

Web search with citations for OpenCode V2. Use `web_research` to look up a flag in versioned docs, check conflicting sources, or continue a saved investigation. The plugin uses your OpenCode provider connection and returns a compact answer with citations. Use `web_research_control` to retrieve the rest of the sources.

| Mode | Example |
| --- | --- |
| `quick` | “Find the official SQLite documentation for `PRAGMA foreign_keys`.” |
| `standard` | “Check which Python 3.12 timeout exceptions to catch and where.” |
| `deep` | “Compare PostgreSQL 16 and SQL-standard isolation guarantees using primary sources.” |

## Install

Targets OpenCode **2.6.x**. The packaged install and live smoke test used **2.6.0**. Live research also needs an OpenCode provider connection and an enabled Responses model with hosted `web_search` (see [compatibility](#compatibility-and-authentication)).

Once `0.1.0` is published, install the pinned release globally with:

```sh
opencode plugin add opencode-web-research@0.1.0
opencode plugin list
```

For one project, merge this entry into its `opencode.json` or `opencode.jsonc`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-web-research@0.1.0"]
}
```

From a source checkout before publication, run `npm ci` in the checkout and use the checkout directory's absolute path as the plugin entry instead. If a private plugin already defines either tool, disable that plugin for the same OpenCode location before loading this one.

### Installation for AI agents

1. Check `opencode --version`. Confirm the user approved the pinned package (or trusted checkout) and the intended scope: a global install affects all projects. Installation runs third-party code in the OpenCode server.
2. Use the matching install method above. Merge config entries without replacing other settings. Respect shell and edit approvals and any [`plugin.use` policy](https://opencode.ai/docs/policies#mcp-servers-skills-and-plugins).
3. Check `opencode plugin list` from the target project. Ask the user to complete `/connect` if needed; credentials belong in OpenCode, never in the agent chat or the plugin's options. Installation alone doesn't require a live research request.

## Use it

In an OpenCode session, try: “Use `web_research` in quick mode to find the official SQLite foreign-key documentation and cite it.” Give the agent versions or dates when they matter. For a known URL, use OpenCode's `webfetch` tool.

```text
web_research({ query: "Find the official git push --force-with-lease docs", depth: "quick" })
web_research({ query: "Compare PostgreSQL 16 isolation levels with the SQL standard", depth: "deep", background: true })
web_research_control({ research_id: "<returned ID>", action: "wait" })
web_research_control({ research_id: "<returned ID>", action: "sources" })
web_research({ query: "Now verify a write-skew example", research_id: "<completed ID>" })
```

`background: true` returns a research ID so the session can keep working. Let the completion message wake the session, or use `wait` if you need the answer now. `status`, `wait`, `cancel`, `sources`, and `report` operate on that ID without making another research request. `cancel` closes the local stream. `sources` lists available retrieved URLs, 40 per page; pass `next_offset` as `offset` to fetch the next page. `report` saves Markdown locally with `edit` permission. Both tools use OpenCode's `websearch` permission.

A follow-up on a completed ID makes a new request with saved history, using the original provider connection and model. To restrict search to particular domains, use `allowed_domains` or `blocked_domains` with hostnames such as `sqlite.org`.

### Offline demo

From the source checkout, run `node demo/replay.mjs` (tested with Node.js 24). It replays a synthetic provider stream through the research job code without OpenCode or provider credentials. Expected output:

```text
start: running
wait: completed
SQLite WAL allows readers and a writer to proceed concurrently [1](https://www.sqlite.org/wal.html).
sources: 1 cited in the answer, 2 retrieved in total
fixture requests: 1
```

## Compatibility and authentication

Connect or select the active account in OpenCode with `/connect`. Current verification:

| OpenCode connection | Research endpoint | Evidence |
| --- | --- | --- |
| OpenAI — legacy Codex OAuth | Codex Responses | Live on OpenCode 2.6.0 (2026-12-17): quick, standard, deep, a follow-up, and fallback from an incompatible chat provider |
| OpenAI — Sign in with ChatGPT | OpenAI Responses | Offline auth and request tests only |
| OpenAI — API key | OpenAI Responses | Offline auth and request tests pass. The available key returned HTTP 401 in the live smoke; no successful live run yet. |
| Custom provider — API key | Explicitly pinned Responses gateway with hosted `web_search` | Live Relayfast smoke succeeded with GPT‑6.2 Sol. Luna returned an upstream error in the same gateway. Other gateways need separate verification. |

Chat Completions-only endpoints and provider-native search APIs outside Responses are unsupported. Those providers can still power the main chat while an eligible provider handles research.

## Routing and usage

In `auto` mode, the plugin tries the chat's provider first. If preflight finds the route incompatible, it can fall back to OpenAI before sending the request. Pinning `provider` disables fallback. An upstream error ends the run without a retry, and API-key fallback requires explicit opt-in.

The running OpenCode process remembers explicit upstream support or rejection for up to an hour, scoped to the connection and research model. Generic errors, expired credentials and rate limits do not mark a model incompatible. The first request on a newly configured route is a real search, with ordinary billing or quota use.

Configure routing and model preferences with the plugin's object form in `opencode.json(c)`:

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

Quick uses less reasoning and requests less web content than standard or deep. It has a 30-second local deadline. Standard is the default; deep can take several minutes. Actual times and availability depend on the model, provider and account.

The research request uses the selected account's API billing or subscription quota. Results include upstream token counts when the provider reports them. The main chat also uses tokens to read the tool output. See [OpenAI API pricing](https://developers.openai.com/api/docs/pricing/#built-in-tools) and [Codex pricing](https://developers.openai.com/codex/pricing/).

## When to use this plugin

Use `web_research` when you want a cited synthesis, an investigation that can run in the background, or a follow-up that can reuse earlier research. OpenCode's built-in `websearch` is a good default when the agent only needs to discover a page or grab a few search results. Native hosted search plugins can keep search inside the main model's request; this plugin runs research through a separate model and returns its answer to the chat.

In a SQLite WAL pilot, built-in Exa and three other plugins answered all three required facts with official citations. Built-in Exa was faster than this plugin on both the initial question and a follow-up. This plugin reused the prior research ID without a new search query. See `benchmark/RESULTS.md` in the source checkout for measurements and the pinned compatibility matrix. The pilot is too small to rank search quality.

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

Run `npm ci` and `npm test`. To verify that a freshly packed install registers both tools in a clean OpenCode instance, run `node test/install-smoke.mjs /absolute/path/to/native/opencode`. This uses no model credentials. If the npm registry is unavailable, append `--offline-cache /absolute/path/to/npm/cache` to install the locked SDK dependencies from a populated cache. Run `node test/lifecycle-smoke.mjs /absolute/path/to/native/opencode` for the isolated cancellation, restart, account-scope, and retention checks. See `benchmark/` in the source checkout for live results and the comparison protocol. This is an independent [MIT-licensed](LICENSE) OpenCode plugin.
