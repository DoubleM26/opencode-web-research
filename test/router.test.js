import assert from "node:assert/strict"
import test from "node:test"
import { parseOptions, resolveProviderAuth, resolveResearchAuth } from "../src/router.js"

const OPENAI = "https://api.openai.com/v1"
const CODEX = "https://chatgpt.com/backend-api/codex"
const GATEWAY = "https://research.example/v1"
const RESPONSES = "@opencode/ai/providers/openai/responses"
const COMPATIBLE = "@opencode/ai/providers/openai-compatible/responses"
const CHAT = "@opencode/ai/providers/openai-compatible"
const sessionID = "ses_router_test"
const request = { sessionID }
const optionsForGateway = { compatibleProviders: [{ provider: "gateway", baseURL: GATEWAY }] }

function provider(id, overrides) {
  return { id, package: RESPONSES, activation: "auto", name: id, ...overrides }
}

function model(providerID, id, overrides) {
  return { providerID, id, modelID: id, enabled: true, type: "chat", ...overrides }
}

function mockHost({ selected = "openai", providers = {}, models = [], connection, credential, configuredSession } = {}) {
  const calls = []
  return {
    calls,
    session: { async get(input) {
      calls.push(["session", input.sessionID])
      return configuredSession ? configuredSession() : { model: { providerID: selected, id: "chat-model" } }
    } },
    provider: { async get({ providerID }) {
      calls.push(["provider", providerID])
      if (!providers[providerID]) throw new Error(`Provider not found: ${providerID}`)
      return { location: { directory: "/test" }, data: providers[providerID] }
    } },
    model: { async list() {
      calls.push(["models"])
      return { location: { directory: "/test" }, data: models }
    } },
    integration: { connection: {
      async active(id) {
        calls.push(["active", id])
        return typeof connection === "function" ? connection(id) : connection
      },
      async resolve(active) {
        calls.push(["resolve", active.id ?? active.name])
        return typeof credential === "function" ? credential(active) : credential
      },
    } },
  }
}

const modelInventory = [model("openai", "gpt-6-luna"), model("openai", "gpt-6.1-sol")]
const oauth = (id = "cred_native") => ({ type: "credential", id, method: "oauth", label: "Test account" })
const access = (methodID, token = "fake-oauth-access", metadata) => ({
  type: "oauth", methodID, access: token, expires: 9999999999999, refresh: "fake-refresh", metadata,
})
const key = (value = "fake-api-key") => ({ type: "key", key: value })
const envKey = { type: "env", name: "OPENAI_API_KEY" }

test("parses and validates only the router options", () => {
  assert.deepEqual(parseOptions(), {
    provider: "auto", fallback: "openai", depth: "standard", allowApiKeyFallback: false,
    models: {}, compatibleProviders: [],
  })
  assert.deepEqual(parseOptions({ depth: "deep", fallback: false, ...optionsForGateway, retentionDays: 30 }), {
    provider: "auto", fallback: false, depth: "deep", allowApiKeyFallback: false,
    models: {}, compatibleProviders: optionsForGateway.compatibleProviders,
  })
  for (const invalid of [
    { depth: "fast" }, { fallback: true }, { fallback: "auto" }, { allowApiKeyFallback: "true" },
    { models: { quick: "/luna" } }, { models: { deep: "openai/gpt#fast" } },
    { models: { fast: "gpt" } }, { provider: "openai/chat" },
    { provider: "openai", models: { quick: "gateway/luna" } },
    { compatibleProviders: ["gateway"] },
    ...["https://gateway.example/v1/responses", "https://name:key@gateway.example/v1",
      "https://gateway.example/v1?token=secret", "http://gateway.example/v1"].map(baseURL => ({
      compatibleProviders: [{ provider: "gateway", baseURL }],
    })),
  ]) assert.throws(() => parseOptions(invalid), TypeError)
})

test("selects Luna for quick and Sol for standard/deep from native enabled inventory", async () => {
  const host = mockHost({ providers: { openai: provider("openai") }, models: modelInventory,
    connection: envKey, credential: key() })
  assert.equal((await resolveResearchAuth(host, {}, { ...request, depth: "quick" })).model, "gpt-6-luna")
  assert.equal((await resolveResearchAuth(host, {}, request)).model, "gpt-6.1-sol")
  assert.equal((await resolveResearchAuth(host, { depth: "deep" }, request)).model, "gpt-6.1-sol")
  assert.deepEqual(host.calls.slice(0, 5), [
    ["session", sessionID], ["provider", "openai"], ["models"], ["active", "openai"], ["resolve", "OPENAI_API_KEY"],
  ])
})

test("pinned research and auth-only lookup ignore the session and use the same account binding", async () => {
  const host = mockHost({ providers: { openai: provider("openai") }, models: modelInventory,
    connection: oauth(), credential: access("chatgpt-token-sharing", undefined, { clientID: "client-1" }) })
  const options = { provider: "other", fallback: "other" }
  const auth = await resolveProviderAuth(host, options, "openai")
  assert.deepEqual(host.calls, [["provider", "openai"], ["active", "openai"], ["resolve", "cred_native"]])
  assert.equal(auth.format, "siwc")
  assert.equal(auth.baseURL, OPENAI)
  assert.equal(auth.apiKey, "fake-oauth-access")
  assert.deepEqual(await resolveResearchAuth(host, options, { ...request, providerID: "openai" }), {
    ...auth, model: "gpt-6.1-sol",
  })
  await assert.rejects(resolveResearchAuth(host, options, { ...request, providerID: "missing" }), /missing.*unavailable/)
  assert(!host.calls.some(([call, id]) => call === "session" || id === "other"))
})

test("legacy OAuth pins the Codex origin, uses active account headers and survives token refresh", async () => {
  let token = "fake-token-1"
  let active = oauth()
  let method = "chatgpt-browser"
  const host = mockHost({
    providers: { openai: provider("openai", { settings: { baseURL: CODEX }, headers: {
      "ChatGPT-Account-Id": "stale-account", Originator: "ignored", "X-Configured": "yes",
      Authorization: "Bearer never-return-this", Host: "not-the-research-host.example",
    } }) },
    models: [model("openai", "gpt-6.1-sol", { settings: { baseURL: OPENAI } })],
    connection: () => active, credential: () => access(method, token, { accountID: "test-account" }),
  })
  const first = await resolveResearchAuth(host, {}, request)
  assert.deepEqual({ ...first, scopeKey: undefined }, {
    provider: "openai", baseURL: CODEX, format: "chatgpt", apiKey: token, model: "gpt-6.1-sol",
    headers: { "chatgpt-account-id": "test-account", originator: "opencode", "x-configured": "yes",
      "x-codex-beta-features": "remote_compaction_v2" }, scopeKey: undefined,
  })
  assert.match(first.scopeKey, /^[a-f0-9]{64}$/)
  token = "fake-refreshed-token"
  method = "chatgpt-headless"
  const refreshed = await resolveProviderAuth(host, {}, "openai")
  assert.equal(refreshed.apiKey, token)
  assert.equal(refreshed.scopeKey, first.scopeKey)
  active = oauth("cred_other")
  assert.notEqual((await resolveProviderAuth(host, {}, "openai")).scopeKey, first.scopeKey)
})

test("direct key auth uses the active integration credential or the provider's configured API key", async () => {
  let current = "fake-env-key"
  const openai = provider("openai", {
    settings: { baseURL: `${OPENAI}/`, apiKey: "fake-configured-key", organization: "org-test", project: "proj-test" },
    headers: { "X-Configured": "yes", "OpenAI-Project": "proj-header-override" },
  })
  const host = mockHost({ providers: { openai }, models: modelInventory, connection: envKey, credential: () => key(current) })
  const first = await resolveResearchAuth(host, { provider: "openai" }, request)
  assert.equal(first.format, "api")
  assert.equal(first.baseURL, OPENAI)
  assert.equal(first.apiKey, current)
  assert.deepEqual(first.headers, { "openai-organization": "org-test", "openai-project": "proj-header-override", "x-configured": "yes" })
  assert(!host.calls.some(([call]) => call === "session"))
  current = "fake-rotated-key"
  assert.notEqual((await resolveProviderAuth(host, {}, "openai")).scopeKey, first.scopeKey)
  openai.headers["OpenAI-Project"] = "different-project"
  const configured = mockHost({ providers: { openai }, models: modelInventory })
  assert.equal((await resolveProviderAuth(configured, {}, "openai")).apiKey, "fake-configured-key")
  assert(!configured.calls.some(([call]) => call === "resolve"))
})

test("falls back only after preflight incompatibility and requires opt-in for key billing", async () => {
  const providers = { openai: provider("openai"), other: provider("other", { package: "@opencode/ai/providers/anthropic" }) }
  for (const selected of ["other", "missing", undefined]) {
    const host = mockHost({ selected, providers, models: modelInventory,
      ...(selected === undefined && { configuredSession: () => ({}) }), connection: envKey, credential: key() })
    await assert.rejects(resolveResearchAuth(host, {}, request), /allowApiKeyFallback: true/)
    assert(!host.calls.some(([call]) => call === "resolve"))
    assert.equal((await resolveResearchAuth(host, { allowApiKeyFallback: true }, request)).provider, "openai")
  }
  const host = mockHost({ selected: "other", providers, models: modelInventory,
    connection: oauth(), credential: access("chatgpt-token-sharing") })
  assert.equal((await resolveResearchAuth(host, { provider: "other" }, request)).format, "siwc")
  await assert.rejects(resolveResearchAuth(host, { fallback: false }, request), /Responses-compatible package/)
})

test("does not fall back after host errors or a failed active credential", async () => {
  const providers = { openai: provider("openai"), gateway: provider("gateway", { package: COMPATIBLE, settings: { baseURL: GATEWAY } }) }
  const models = [...modelInventory, model("gateway", "gpt-6.1-sol")]
  const authError = new Error("fake refresh failed")
  for (const [opts, failure] of [
    [{ credential: () => { throw authError } }, error => error === authError],
    [{ credential: undefined }, /Could not resolve/],
    [{ connection: { ...envKey, status: { status: "needs_auth" } } }, /needs authentication/],
    [{ connection: undefined }, /No usable credential/],
    [{ configuredSession: () => { throw authError } }, error => error === authError],
  ]) {
    const host = mockHost({ selected: "gateway", providers, models, connection: envKey, ...opts })
    await assert.rejects(resolveResearchAuth(host, { ...optionsForGateway, allowApiKeyFallback: true }, request), failure)
    assert(!host.calls.some(([call, id]) => call === "provider" && id === "openai"))
  }
  const host = mockHost()
  host.provider.get = async () => { throw authError }
  await assert.rejects(resolveResearchAuth(host, optionsForGateway, request), error => error === authError)
})

test("compatible providers need a matching endpoint and Responses package, even with a qualified override", async () => {
  const gateway = provider("gateway", { package: CHAT, integrationID: "shared-gateway",
    settings: { baseURL: `${GATEWAY}/` }, headers: { "X-Tenant": "tenant-test" } })
  const host = mockHost({ selected: "other", providers: { gateway },
    models: [model("gateway", "catalog-alias", { modelID: "vendor/hosted-search", package: COMPATIBLE })],
    connection: { type: "credential", id: "cred_gateway", method: "key", label: "Test gateway" }, credential: key() })
  const options = { ...optionsForGateway, models: { standard: "gateway/catalog-alias" }, fallback: false }
  const auth = await resolveResearchAuth(host, options, request)
  assert.equal(auth.provider, "gateway")
  assert.equal(auth.model, "vendor/hosted-search")
  assert.equal(auth.baseURL, GATEWAY)
  assert.equal(auth.format, "api")
  assert.deepEqual(auth.headers, { "x-tenant": "tenant-test" })
  assert(!host.calls.some(([call]) => call === "session"))
  assert(host.calls.some(([call, id]) => call === "active" && id === "shared-gateway"))

  await assert.rejects(resolveResearchAuth(host, { ...options, compatibleProviders: [] }, request), /explicit compatibleProviders pin/)
  gateway.settings.baseURL = "https://replacement.example/v1"
  await assert.rejects(resolveProviderAuth(host, options, "gateway"), /explicit compatibleProviders pin/)
  gateway.settings.baseURL = GATEWAY
  const chatHost = mockHost({ providers: { gateway }, models: [model("gateway", "catalog-alias")], connection: envKey, credential: key() })
  await assert.rejects(resolveResearchAuth(chatHost, options, request), /no enabled compatible Responses model/)
})

test("OAuth and OpenCode's ChatGPT token env alias cannot be used by a pinned gateway", async () => {
  for (const providerID of ["gateway", "openai"]) {
    const providers = { [providerID]: provider(providerID, { settings: { baseURL: GATEWAY }, package: COMPATIBLE }) }
    const options = { compatibleProviders: [{ provider: providerID, baseURL: GATEWAY }] }
    for (const connection of [oauth(), { type: "env", name: "CHATGPT_ACCESS_TOKEN" }]) {
      const host = mockHost({ providers, connection, credential: access("chatgpt-token-sharing") })
      await assert.rejects(resolveProviderAuth(host, options, providerID), /unsupported by this research route/)
      assert(!host.calls.some(([call]) => call === "resolve"))
    }
  }
})

test("a qualified primary override does not change the model on a configured fallback", async () => {
  const host = mockHost({
    providers: { gateway: provider("gateway", { package: COMPATIBLE, settings: { baseURL: GATEWAY, apiKey: "fake-config-key" } }) },
    models: [model("gateway", "gpt-6-luna")],
  })
  const options = { ...optionsForGateway, models: { quick: "missing/custom-model" },
    fallback: "gateway", allowApiKeyFallback: true, depth: "quick" }
  const result = await resolveResearchAuth(host, options, request)
  assert.equal(result.model, "gpt-6-luna")
  assert.equal(result.provider, "gateway")
  assert.deepEqual(host.calls, [["provider", "missing"], ["provider", "gateway"], ["models"], ["active", "gateway"]])
})

test("uses a known compatible alternative and ignores tools=true as proof of hosted web search", async () => {
  const host = mockHost({ providers: { openai: provider("openai") },
    models: [
      model("openai", "gpt-6.1-sol", { enabled: false }),
      model("openai", "gpt-6.2-sol", { package: "@opencode/ai/providers/openai/chat" }),
      model("openai", "gpt-6-sol", { settings: { baseURL: GATEWAY } }),
      model("openai", "unverified-model", { capabilities: { tools: true } }),
      model("openai", "luna-alias", { modelID: "gpt-6-luna", capabilities: { tools: false } }),
    ], connection: envKey, credential: key(),
  })
  assert.equal((await resolveResearchAuth(host, {}, request)).model, "gpt-6-luna")
  await assert.rejects(resolveResearchAuth(host, { models: { standard: "gpt-6-sol" } }, request), /no enabled compatible Responses model/)
  assert.equal((await resolveResearchAuth(host, { models: { standard: "unverified-model" } }, request)).model, "unverified-model")
})
