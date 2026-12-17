import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { assertResearchCapability, observeResearchCapability, parseOptions, resolveProviderAuth, resolveResearchAuth } from "../src/router.js"

const OPENAI = "https://api.openai.com/v1"
const CODEX = "https://chatgpt.com/backend-api/codex"
const GATEWAY = "https://research.example/v1"
const RESPONSES = "@opencode/ai/providers/openai/responses"
const COMPATIBLE = "@opencode/ai/providers/openai-compatible/responses"
const CHAT = "@opencode/ai/providers/openai-compatible"
const sessionID = "ses_router_test"
const request = { sessionID }
const optionsForGateway = { compatibleProviders: [{ provider: "gateway", baseURL: GATEWAY }] }
const searchCompleted = { completedSearch: true }
const searchRejected = { statusCode: 400, providerError: { code: "unsupported_tool", param: "tools[0].type" } }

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
const defaultAccess = randomUUID()
const defaultKey = randomUUID()
const access = (methodID, token = defaultAccess, metadata) => ({
  type: "oauth", methodID, access: token, expires: 9999999999999, refresh: randomUUID(), metadata,
})
const key = (value = defaultKey) => ({ type: "key", key: value })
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
  assert.equal(auth.apiKey, defaultAccess)
  const { routing, ...researchAuth } = await resolveResearchAuth(host, options, { ...request, providerID: "openai" })
  assert.deepEqual(researchAuth, { ...auth, model: "gpt-6.1-sol" })
  assert.deepEqual(routing, { mode: "pinned", attempts: [{ route: "primary", provider: "openai", code: "selected",
    model: "gpt-6.1-sol", format: "siwc", capability: "native_default" }] })
  await assert.rejects(resolveResearchAuth(host, options, { ...request, providerID: "missing" }), /missing.*unavailable/)
  assert(!host.calls.some(([call, id]) => call === "session" || id === "other"))
})

test("legacy OAuth pins the Codex origin, uses active account headers and survives token refresh", async () => {
  let token = randomUUID()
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
  assert.equal(first.provider, "openai")
  assert.equal(first.baseURL, CODEX)
  assert.equal(first.format, "chatgpt")
  assert.equal(first.apiKey, token)
  assert.equal(first.model, "gpt-6.1-sol")
  assert.deepEqual(first.headers, { "chatgpt-account-id": "test-account", originator: "opencode", "x-configured": "yes",
    "x-codex-beta-features": "remote_compaction_v2",
  })
  assert.match(first.scopeKey, /^[a-f0-9]{64}$/)
  token = randomUUID()
  method = "chatgpt-headless"
  const refreshed = await resolveProviderAuth(host, {}, "openai")
  assert.equal(refreshed.apiKey, token)
  assert.equal(refreshed.scopeKey, first.scopeKey)
  active = oauth("cred_other")
  assert.notEqual((await resolveProviderAuth(host, {}, "openai")).scopeKey, first.scopeKey)
})

test("direct key auth uses the active integration credential or the provider's configured API key", async () => {
  let current = randomUUID()
  const configuredKey = randomUUID()
  const openai = provider("openai", {
    settings: { baseURL: `${OPENAI}/`, apiKey: configuredKey, organization: "org-test", project: "proj-test" },
    headers: { "X-Configured": "yes", "OpenAI-Project": "proj-header-override" },
  })
  const host = mockHost({ providers: { openai }, models: modelInventory, connection: envKey, credential: () => key(current) })
  const first = await resolveResearchAuth(host, { provider: "openai" }, request)
  assert.equal(first.format, "api")
  assert.equal(first.baseURL, OPENAI)
  assert.equal(first.apiKey, current)
  assert.deepEqual(first.headers, { "openai-organization": "org-test", "openai-project": "proj-header-override", "x-configured": "yes" })
  assert(!host.calls.some(([call]) => call === "session"))
  current = randomUUID()
  assert.notEqual((await resolveProviderAuth(host, {}, "openai")).scopeKey, first.scopeKey)
  openai.headers["OpenAI-Project"] = "different-project"
  const configured = mockHost({ providers: { openai }, models: modelInventory })
  assert.equal((await resolveProviderAuth(configured, {}, "openai")).apiKey, configuredKey)
  assert(!configured.calls.some(([call]) => call === "resolve"))
})

test("falls back only after preflight incompatibility and requires opt-in for key billing", async () => {
  const providers = { openai: provider("openai"), other: provider("other", { package: "@opencode/ai/providers/anthropic" }) }
  for (const selected of ["other", "missing", undefined]) {
    const host = mockHost({ selected, providers, models: modelInventory,
      ...(selected === undefined && { configuredSession: () => ({}) }), connection: envKey, credential: key() })
    await assert.rejects(resolveResearchAuth(host, {}, request), error => {
      assert.match(error.message, /allowApiKeyFallback: true/)
      assert.equal(error.code, "api_key_fallback_disallowed")
      assert.equal(error.routing.attempts.length, 2)
      assert.deepEqual(error.routing.attempts[1], { route: "fallback", provider: "openai", code: "api_key_fallback_disallowed" })
      return true
    })
    assert(!host.calls.some(([call]) => call === "resolve"))
    assert.equal((await resolveResearchAuth(host, { allowApiKeyFallback: true }, request)).provider, "openai")
  }
  const host = mockHost({ selected: "other", providers, models: modelInventory,
    connection: oauth(), credential: access("chatgpt-token-sharing") })
  const auth = await resolveResearchAuth(host, {}, request)
  assert.deepEqual(auth.routing, { mode: "auto", attempts: [
    { route: "primary", provider: "other", code: "unsupported_provider_package" },
    { route: "fallback", provider: "openai", code: "selected", model: "gpt-6.1-sol", format: "siwc", capability: "native_default" },
  ] })
  await assert.rejects(resolveResearchAuth(host, { fallback: false }, request), /Responses-compatible package/)
})

test("concrete provider options are strict even when an authenticated fallback and key opt-in exist", async () => {
  const host = mockHost({ providers: { openai: provider("openai") }, models: modelInventory,
    connection: envKey, credential: key() })
  const options = { provider: "missing", fallback: "openai", allowApiKeyFallback: true }
  await assert.rejects(resolveResearchAuth(host, options, request), error => {
    assert.deepEqual(error.routing, { mode: "pinned", attempts: [
      { route: "primary", provider: "missing", code: "provider_unavailable" },
    ] })
    return true
  })
  assert.deepEqual(host.calls, [["provider", "missing"]])
})

test("does not fall back after host errors or a failed active credential", async () => {
  const providers = { openai: provider("openai"), gateway: provider("gateway", { package: COMPATIBLE, settings: { baseURL: GATEWAY } }) }
  const models = [...modelInventory, model("gateway", "gpt-6.1-sol")]
  const sensitive = "fake-key-from-host-error"
  const authError = new Error(`fake refresh failed with ${sensitive}`)
  for (const [opts, code] of [
    [{ credential: () => { throw authError } }, "credential_resolution_failed"],
    [{ credential: undefined }, "credential_resolution_failed"],
    [{ connection: { ...envKey, status: { status: "needs_auth" } } }, "needs_auth"],
    [{ connection: () => { throw authError } }, "connection_lookup_failed"],
    [{ connection: undefined }, "missing_credential"],
    [{ configuredSession: () => { throw authError } }, "session_lookup_failed"],
  ]) {
    const host = mockHost({ selected: "gateway", providers, models, connection: envKey, ...opts })
    await assert.rejects(resolveResearchAuth(host, { ...optionsForGateway, allowApiKeyFallback: true }, request), error => {
      assert.equal(error.code, code)
      assert.equal(error.cause, undefined)
      assert(!error.stack.includes(sensitive))
      assert(!JSON.stringify(error).includes(sensitive))
      return true
    })
    assert(!host.calls.some(([call, id]) => call === "provider" && id === "openai"))
  }
  const host = mockHost({ providers: { openai: provider("openai") } })
  host.model.list = async () => { throw authError }
  await assert.rejects(resolveResearchAuth(host, optionsForGateway, request), { code: "model_lookup_failed" })

  host.provider.get = async () => { throw authError }
  await assert.rejects(resolveResearchAuth(host, optionsForGateway, request), { code: "provider_lookup_failed" })
  await assert.rejects(resolveProviderAuth(host, optionsForGateway, "openai"), { code: "provider_lookup_failed" })
})

test("compatible providers need a matching endpoint and Responses package, even with a qualified override", async () => {
  const gateway = provider("gateway", { package: CHAT, integrationID: "shared-gateway",
    settings: { baseURL: `${GATEWAY}/` }, headers: { "X-Tenant": "tenant-test" } })
  const host = mockHost({ selected: "other", providers: { gateway },
    models: [model("gateway", "catalog-alias@latest", { modelID: "vendor/hosted-search", package: COMPATIBLE })],
    connection: { type: "credential", id: "cred_gateway", method: "key", label: "Test gateway" }, credential: key() })
  const options = { ...optionsForGateway, models: { standard: "gateway/catalog-alias@latest" }, fallback: false }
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
  const chatHost = mockHost({ providers: { gateway }, models: [model("gateway", "catalog-alias@latest")], connection: envKey, credential: key() })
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
    providers: { gateway: provider("gateway", { package: COMPATIBLE, settings: { baseURL: GATEWAY, apiKey: randomUUID() } }) },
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

test("only a coded hosted search rejection changes selection for a later request", async () => {
  const host = mockHost({ providers: { openai: provider("openai") }, models: modelInventory,
    connection: oauth(), credential: access("chatgpt-token-sharing") })
  const auth = await resolveResearchAuth(host, {}, request)
  for (const evidence of [
    {},
    { completedSearch: false },
    { statusCode: 400, providerError: { message: "Web search not supported" } },
    { statusCode: 400, providerError: { code: "unsupported_value", param: "tools[0].type" } },
    { statusCode: 400, providerError: { code: "unsupported_tool", param: "tools[0].filters" } },
    { statusCode: 404, providerError: { code: "model_not_found" } },
    ...[401, 403, 429, 500].map(statusCode => ({ statusCode, providerError: { code: "unsupported_web_search" } })),
  ]) {
    assert.equal(observeResearchCapability(auth, auth.model, evidence), undefined)
  }
  assert.equal((await resolveResearchAuth(host, {}, request)).model, "gpt-6.1-sol")
  assert.equal(observeResearchCapability(auth, auth.model, searchRejected), "unsupported")
  assert.equal((await resolveResearchAuth(host, {}, request)).model, "gpt-6-luna")
  const storedAuth = await resolveProviderAuth(host, {}, "openai")
  assert.throws(() => assertResearchCapability(storedAuth, auth.model), { code: "hosted_search_unsupported" })
  assert.doesNotThrow(() => assertResearchCapability(storedAuth, "gpt-6-luna"))
  await assert.rejects(resolveResearchAuth(host, { models: { standard: auth.model } }, request), {
    code: "hosted_search_unsupported",
  })

  assert.equal(observeResearchCapability(auth, auth.model, searchCompleted), "supported")
  assert.equal(observeResearchCapability(auth, auth.model, {}), undefined)
  const confirmed = await resolveResearchAuth(host, {}, request)
  assert.equal(confirmed.model, auth.model)
  assert.equal(confirmed.routing.attempts[0].capability, "observed")
})

test("a cached rejected custom model only permits fallback on a separate auto request", async () => {
  const gateway = provider("gateway", { package: COMPATIBLE, settings: { baseURL: GATEWAY } })
  const host = mockHost({ selected: "gateway", providers: { gateway, openai: provider("openai") },
    models: [...modelInventory, model("gateway", "gpt-6.1-sol")],
    connection: id => id === "gateway" ? envKey : oauth(),
    credential: connection => connection.type === "env" ? key() : access("chatgpt-token-sharing"),
  })
  const auth = await resolveResearchAuth(host, optionsForGateway, request)
  assert.equal(auth.routing.attempts[0].capability, "configured")
  assert.equal(observeResearchCapability(auth, auth.model, { providerError: { code: "web_search_not_supported" } }), "unsupported")
  assert(!host.calls.some(([call, id]) => call === "provider" && id === "openai"))

  const next = await resolveResearchAuth(host, optionsForGateway, request)
  assert.deepEqual(next.routing.attempts, [
    { route: "primary", provider: "gateway", code: "hosted_search_unsupported" },
    { route: "fallback", provider: "openai", code: "selected", model: "gpt-6.1-sol", format: "siwc", capability: "native_default" },
  ])
  await assert.rejects(resolveResearchAuth(host, { ...optionsForGateway, provider: "gateway" }, request), {
    code: "hosted_search_unsupported",
  })
  observeResearchCapability(auth, auth.model, searchCompleted)
  await assert.rejects(resolveResearchAuth(host, { fallback: false }, request), { code: "untrusted_endpoint" })
})

test("capability evidence is isolated across hosts, key rotations, credentials, endpoints, headers, and wire models", async () => {
  const options = { ...optionsForGateway, provider: "gateway", models: { standard: "search-model" } }
  const providerInfo = provider("gateway", { package: COMPATIBLE, settings: { baseURL: GATEWAY }, headers: { "X-Tenant": "one" } })
  const catalog = model("gateway", "search-model", { modelID: "vendor/model" })
  let credential = key()
  let connection = { type: "credential", id: "cred_one", method: "key" }
  const fixture = { providers: { gateway: providerInfo }, models: [catalog], connection: () => connection, credential: () => credential }
  const host = mockHost(fixture)
  const first = await resolveResearchAuth(host, options, request)
  observeResearchCapability(first, first.model, searchCompleted)
  const capability = async (h = host, o = options) => (await resolveResearchAuth(h, o, request)).routing.attempts[0].capability
  assert.equal(await capability(), "observed")
  assert.equal(await capability(mockHost(fixture)), "configured")

  credential = key("changed-key")
  assert.equal(await capability(), "configured")
  credential = key()
  connection = { ...connection, id: "same-key-other-connection" }
  assert.equal(await capability(), "configured")
  connection = { ...connection, id: "cred_one" }
  providerInfo.headers["X-Tenant"] = "two"
  assert.equal(await capability(), "configured")
  providerInfo.headers["X-Tenant"] = "one"
  catalog.modelID = "vendor/another-model"
  assert.equal(await capability(), "configured")
  catalog.modelID = "vendor/model"
  providerInfo.settings.baseURL = "https://replacement.example/v1"
  const changed = { ...options, compatibleProviders: [{ provider: "gateway", baseURL: providerInfo.settings.baseURL }] }
  assert.equal(await capability(host, changed), "configured")
})

test("OAuth refresh keeps evidence but a different account does not inherit it", async () => {
  for (const methodID of ["chatgpt-browser", "chatgpt-token-sharing"]) {
    let token = randomUUID()
    let accountID = "account-a"
    let accountField = "accountID"
    const host = mockHost({ providers: { openai: provider("openai") }, models: modelInventory, connection: oauth(),
      credential: () => access(methodID, token, { [accountField]: accountID }) })
    const first = await resolveResearchAuth(host, {}, request)
    observeResearchCapability(first, first.model, searchCompleted)
    token = randomUUID()
    accountField = "accountId"
    assert.equal((await resolveResearchAuth(host, {}, request)).routing.attempts[0].capability, "observed")
    assert.equal((await resolveProviderAuth(host, {}, "openai")).scopeKey, first.scopeKey)
    accountID = "account-b"
    assert.equal((await resolveResearchAuth(host, {}, request)).routing.attempts[0].capability, "native_default")
    assert.notEqual((await resolveProviderAuth(host, {}, "openai")).scopeKey, first.scopeKey)
  }
})

test("capability observations expire after one hour and are bounded per host", async t => {
  let now = 0
  t.mock.method(Date, "now", () => now)
  const host = mockHost({ providers: { openai: provider("openai") }, models: modelInventory, connection: envKey, credential: key() })
  const first = await resolveResearchAuth(host, {}, request)
  observeResearchCapability(first, first.model, searchRejected)
  now = 3_600_000 - 1
  assert.equal((await resolveResearchAuth(host, {}, request)).model, "gpt-6-luna")
  now++
  assert.equal((await resolveResearchAuth(host, {}, request)).model, first.model)

  observeResearchCapability(first, first.model, searchCompleted)
  for (let i = 0; i < 127; i++) observeResearchCapability(first, `wire-${i}`, searchCompleted)
  assert.equal((await resolveResearchAuth(host, {}, request)).routing.attempts[0].capability, "observed")
  observeResearchCapability(first, "wire-127", searchCompleted)
  assert.equal((await resolveResearchAuth(host, {}, request)).routing.attempts[0].capability, "native_default")
})
