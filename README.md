# OpenCode Web Research

Web search with citations for OpenCode V2. Use it to look up a flag in versioned docs, verify conflicting sources, or continue a saved investigation. OpenCode supplies the provider connection. The plugin returns a compact answer and keeps the source list available separately.

| Mode | Example |
| --- | --- |
| `quick` | “Find the official SQLite documentation for `PRAGMA foreign_keys`.” |
| `standard` | “Check which Python 3.12 timeout exceptions to catch and where.” |
| `deep` | “Compare PostgreSQL 16 and SQL-standard isolation guarantees using primary sources.” |

## Install

Requires OpenCode **2.6.x** and a connection that supports hosted `web_search` through the OpenAI Responses API. Connect in OpenCode using `/connect`.

Once `0.1.0` is published, install the pinned release with:

```sh
opencode plugin add opencode-web-research@0.1.0
opencode plugin list
```

For one project, add `"opencode-web-research@0.1.0"` to the existing `plugins` array in `opencode.json(c)`. From a checkout before publication, run `npm ci` and put the checkout directory's absolute path in that array instead. If replacing a private plugin that defines the same tools, disable the old plugin at that location first.

To remove a global installation, run `opencode plugin remove opencode-web-research@0.1.0`. For a project installation, remove its entry from `plugins`.

## Use it

Ask your agent to use `web_research`, specifying `quick` when you need a single fact or `deep` when it should check several sources. Give it versions or dates when they matter. For a known URL, use OpenCode's `webfetch` tool.

```text
web_research({ query: "Find the official git push --force-with-lease docs", depth: "quick" })
web_research({ query: "Compare PostgreSQL 16 isolation levels with SQL", depth: "deep", background: true })
web_research_control({ research_id: "<returned ID>", action: "status" })
web_research({ query: "Now verify a write-skew example", research_id: "<completed ID>" })
```

`background: true` returns the ID and lets the session keep working. A completion message wakes the session; `wait` can also attach to an active job. `cancel` closes the local stream. `sources` lists retrieved URLs, 40 per page; pass its `next_offset` as `offset` to fetch the next page. `report` writes a Markdown copy after OpenCode grants `edit` permission. A follow-up makes a new request on the original provider connection and model with the saved conversation included.

## Connection and usage

The default route uses the chat's provider when the plugin can establish that it supports the search API, with OpenAI as the fallback. It decides **before** sending a request. An upstream error, including a rate limit, never causes a second request. A fallback that would use a billable API key requires explicit opt-in. Native OpenAI routes include Sign in with ChatGPT, legacy Codex OAuth, and API-key connections. Other providers require explicit configuration and a compatible Responses API that runs hosted `web_search`.

Configure routing and model preferences with the plugin's object form in `opencode.json(c)`:

```jsonc
{
  "plugins": [{
    "package": "opencode-web-research@0.1.0",
    "options": {
      "provider": "auto", // Or pin a provider ID.
      "fallback": "openai", // A provider ID, or false to disable fallback.
      "allowApiKeyFallback": false,
      "depth": "standard",
      "models": { "quick": "gpt-6-luna" },
      "retentionDays": 30
    }
  }]
}
```

Omit `models` to use available compatible models, preferring Luna for quick and Sol for standard/deep. Each override takes a catalog model ID or a `provider/model` reference. A qualified override also selects that provider in auto mode. A directly selected API-key provider uses its own billing; `allowApiKeyFallback` applies only to the fallback route.

For a compatible gateway, configure the provider and credential in OpenCode first. Set `compatibleProviders` to e.g. `[{ "provider": "gateway", "baseURL": "https://gateway.example/v1" }]` and select an enabled Responses model. Pin the exact API base URL without `/responses`. This opts the provider into handling hosted search, so verify that capability with the gateway first.

Quick uses less reasoning and requests less web content than standard or deep. It has a 30-second local deadline. Standard is the default; deep can take several minutes. Actual times and availability depend on the model, provider and account.

The research request uses the selected account's API billing or subscription quota. Results include upstream token counts when the provider reports them. The main chat also uses tokens to read the tool output. See [OpenAI API pricing](https://developers.openai.com/api/docs/pricing/#built-in-tools) and [Codex pricing](https://developers.openai.com/codex/pricing/).

## Local data

The plugin sends the research question and, for follow-ups, the saved research history to the chosen provider. It stores queries, output, cited evidence and replayable Responses items under `$XDG_DATA_HOME/opencode/web-research` (default `~/.local/share/opencode/web-research`). Credentials aren't saved there. Completed jobs and exports expire after 30 days by default; `retentionDays: 0` disables cleanup. Changing retention affects new jobs. Cancelled and interrupted runs retain available evidence; closing the OpenCode server interrupts in-flight requests. A previous configuration's private research IDs remain with that configuration.

## Development

Run `npm ci` and `npm test`. To verify that a freshly packed install registers both tools in a clean OpenCode instance, run `node test/install-smoke.mjs /absolute/path/to/native/opencode`. The smoke test requires npm registry access for dependencies and uses no model credentials. See [`benchmark/`](benchmark/) for live smoke results and the comparison protocol. This is an independent MIT-licensed OpenCode plugin.
