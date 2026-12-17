# Release copy — draft for 0.1.0

Fill in the confirmed public source repository URL before publishing. Set `repository` to `{ "type": "git", "url": "git+https://github.com/OWNER/REPO.git" }`, `homepage` to that repository's `#readme`, and `bugs.url` to its `/issues`. Use the same repository in the Market submission. Confirm the npm publishing account and package name before using these drafts.

## GitHub and npm

- **Repository description / npm description:** Web research for OpenCode V2: cited answers, background jobs, and follow-up questions.
- **GitHub topics:** `opencode`, `opencode-plugin`, `opencode-v2`, `web-search`, `web-research`, `deep-research`, `citations`, `openai`, `chatgpt`, `codex`.
- **Release title:** `v0.1.0 — OpenCode Web Research`

> Search from OpenCode with three depths: quick lookups, standard research, and deep investigations. Get a cited answer, inspect saved sources, run a search in the background, or continue a completed research turn with its saved history.
>
> Targets OpenCode 2.6.x. A packed install and live legacy Codex OAuth and pinned Relayfast gateway searches ran on OpenCode 2.6.0. See the README for the verification status of each connection type.
>
> Install: `opencode plugin add opencode-web-research@0.1.0`

Use the install line only once that version is on npm. The [offline demo](demo/replay.mjs) can be run from the source checkout with `node demo/replay.mjs`.

## OpenDock

The npm metadata includes `opencode-plugin` for [automatic discovery](https://www.opendock.net/about#listing). If manual [submission](https://www.opendock.net/submit) is needed after publication, enter `opencode-web-research` in **npm package**. OpenDock draws the description and source link from npm metadata.

## OpenCode Market

Draft for the [plugin submission form](https://github.com/awesome-market/awesome-opencode-market/issues/new?template=submission.yml), after publication:

- **Title:** `[submit] opencode-web-research`
- **npm package:** `opencode-web-research`
- **GitHub repository:** confirmed public source repository URL
- **Description (English):** Web research for OpenCode V2: cited answers, background jobs, and follow-up questions.
- **Type:** `plugin`
- **Category:** Tools & capabilities

## Community announcement

For the OpenCode community or a relevant forum, after the package is public:

> I built OpenCode Web Research, a V2 plugin for cited research with three depths, background jobs, and follow-ups that reuse earlier research. It uses your existing provider connection. The repo includes a small benchmark against built-in Exa and other plugins, with cases where simpler search was faster. I'd like feedback on installation and provider compatibility.

For Show HN, use `Show HN: OpenCode Web Research – cited search with background jobs and follow-ups` and link the public source and demo. Point readers to the evidence in the repo rather than claiming higher quality across providers.

## Private predecessor coverage audit

The predecessor's 48 tests still pass. The release suite and native smoke cover the retained behavior, with these changes in contract:

| Predecessor test area | Release verification and intentional differences |
| --- | --- |
| Host auth and request adaptation | `test/router.test.js` checks active-account resolution, wire endpoint and credential isolation, fallback, and capability observations. `test/search.test.js` checks stateless replay for both OAuth routes, SSE fragments, event merging and profile controls. Neutrino, private IDs, `webfetch` overrides and the old report configuration aren't part of this package. |
| Dialogue, streamed evidence and timeouts | `test/jobs.test.js` checks continuation, inherited filters, stopped parents, save/reload, interrupted evidence and single dispatch. `test/search.test.js` checks heartbeat cursors, terminal envelopes, usage, domain checks and full evidence beyond the compact view. Quick has a local deadline; Standard and Deep have no fixed request deadline. Legacy upstream `GET` recovery and the journal format were replaced with local checkpoints and honest interruption. |
| Cancellation, restart, notification and progress | `test/jobs.test.js` checks entry, cancel, wait, reload and notification races. `test/lifecycle-smoke.mjs` kills a native worker mid-stream and verifies persisted evidence, no replay, account mismatch and expiration. Progress uses the native tool surface rather than custom TUI cards; takeover or cancellation of a live worker in another OpenCode server is unsupported. |
| Report permissions and export | `test/jobs.test.js` checks explicit, permission-gated export of a saved result. Start never asks for file-edit permission. Start-time report choices, implicit export and discovery of private predecessor reports are outside the release contract. |

## Publication verification

After the GitHub repository and public npm version are in place, verify `npm view opencode-web-research@0.1.0 version repository.url license` and run `node test/install-smoke.mjs /absolute/path/to/native/opencode --registry` to confirm both tools register in a clean OpenCode 2.6.x instance. Check the OpenDock npm listing, then use the draft above for OpenCode Market. Consider HOL after review and Awesome OpenCode when its submission criteria are met.
