import { createHash } from "node:crypto"

const OPENAI = "https://api.openai.com/v1"
const CODEX = "https://chatgpt.com/backend-api/codex"
const SIWC_METHOD = "chatgpt-token-sharing"
const CODEX_METHODS = new Set(["chatgpt-browser", "chatgpt-headless"])
const RESPONSES_PACKAGES = new Set([
  "@opencode/ai/providers/openai/responses",
  "@opencode/ai/providers/openai",
  "@opencode/ai/providers/openai-compatible/responses",
  "@ai-sdk/openai",
])
const COMPATIBLE_PACKAGE = "@opencode/ai/providers/openai-compatible"
const WIRE_MODEL = /^[\w.-]+(?:[/:][\w.-]+)*$/
const DEPTHS = ["quick", "standard", "deep"]
const LUNA = ["gpt-6-luna", "gpt-5.6-luna"]
const SOL = ["gpt-6.1-sol", "gpt-6.2-sol", "gpt-6-sol", "gpt-5.6-sol"]
const OTHER = ["gpt-6.1-terra", "gpt-5.6-terra", "gpt-6-astra", "gpt-6.2-astra", "gpt-6.3-astra"]
const DEFAULT_MODELS = {
  quick: [...LUNA, ...SOL, ...OTHER],
  standard: [...SOL, ...LUNA, ...OTHER],
  deep: [...SOL, ...OTHER, ...LUNA],
}
const ACCOUNT_HEADERS = ["chatgpt-account-id", "openai-organization", "openai-project"]
const TRANSPORT_HEADERS = ["authorization", "proxy-authorization", "host", "content-length", "transfer-encoding", "content-encoding"]
const CAPABILITY_TTL = 60 * 60 * 1000
const CAPABILITY_LIMIT = 128
const capabilities = new WeakMap()
const capabilityBindings = new WeakMap()
const WEB_SEARCH_ERRORS = new Set(["web_search_not_supported", "unsupported_web_search", "web_search_unsupported"])
const TOOL_ERRORS = new Set(["unsupported_tool", "unsupported_tool_type", "tool_not_supported"])
const WEB_SEARCH_PARAM = /^(?:web_search|tools\.web_search|tools(?:\[0\]|\.0)(?:\.type)?)$/

class ResearchRouteError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

// Only these local preflight decisions may try another provider. Host failures propagate.
class IncompatibleRoute extends ResearchRouteError {}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function providerName(value) {
  return typeof value === "string" && /^[\w.-]+$/.test(value)
}

function modelRef(value) {
  if (typeof value !== "string" || !value || /[\s#]/.test(value)) return undefined
  const slash = value.indexOf("/")
  if (slash === -1) return { id: value }
  const providerID = value.slice(0, slash)
  const id = value.slice(slash + 1)
  if (providerName(providerID) && id) return { providerID, id }
}

function baseURL(value) {
  if (typeof value !== "string" || /[\s?#\\]/.test(value) || !/^https?:\/\/[^/]/i.test(value)) return undefined
  const url = URL.parse(value)
  if (!url || url.username || url.password) return undefined
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return undefined
  const path = url.pathname.replace(/\/+$/, "")
  if (path.endsWith("/responses") || path.endsWith("/chat/completions")) return undefined
  return url.origin + path
}

/**
 * provider: "auto" (session provider) or a strict provider pin.
 * Auto fallback: "openai", another provider ID, or false. Key fallback requires allowApiKeyFallback: true.
 * depth: "standard" by default; models: optional quick/standard/deep model IDs or "provider/model" refs.
 * An unqualified override applies to every route. A qualified override chooses the primary provider
 * in auto mode and only applies to that provider. An explicit model asserts hosted web search support.
 * compatibleProviders: [{ provider: "gateway", baseURL: "https://gateway.example/v1" }].
 * A pin asserts support for this plugin's Responses requests, including hosted web_search. Use a
 * Responses model package (e.g. @opencode/ai/providers/openai-compatible/responses) in OpenCode.
 */
export function parseOptions(raw = {}) {
  if (!object(raw)) throw new TypeError("Research options must be an object")
  const { provider = "auto", fallback = "openai", allowApiKeyFallback = false, depth = "standard",
    models = {}, compatibleProviders = [] } = raw
  if (!providerName(provider)) throw new TypeError("provider must be 'auto' or a provider ID")
  if (fallback !== false && (!providerName(fallback) || fallback === "auto")) {
    throw new TypeError("fallback must be false or a provider ID")
  }
  if (typeof allowApiKeyFallback !== "boolean") throw new TypeError("allowApiKeyFallback must be a boolean")
  if (!DEPTHS.includes(depth)) throw new TypeError("depth must be quick, standard, or deep")
  if (!object(models)) throw new TypeError("models must be an object keyed by depth")
  for (const [name, value] of Object.entries(models)) {
    const ref = modelRef(value)
    if (!DEPTHS.includes(name) || !ref || ref.providerID === "auto") {
      throw new TypeError("models must map quick, standard, or deep to a model ID or 'provider/model'")
    }
    if (ref.providerID && provider !== "auto" && ref.providerID !== provider) {
      throw new TypeError(`models.${name} must use the fixed provider '${provider}'`)
    }
  }
  if (!Array.isArray(compatibleProviders)) throw new TypeError("compatibleProviders must be an array of provider pins")
  const pins = compatibleProviders.map(entry => {
    const url = object(entry) && baseURL(entry.baseURL)
    if (!url || !providerName(entry.provider) || entry.provider === "auto") {
      throw new TypeError("Each compatibleProviders entry must have a provider ID and HTTPS or loopback HTTP baseURL")
    }
    return { provider: entry.provider, baseURL: url }
  })
  return { provider, fallback, allowApiKeyFallback, depth, models: { ...models }, compatibleProviders: pins }
}

async function getProvider(host, options, providerID) {
  let response
  try {
    response = await host.provider.get({ providerID })
  } catch (error) {
    // The 2.6 plugin host throws this exact plain error; the HTTP API has a tagged error.
    if (error?.message !== `Provider not found: ${providerID}` &&
      !(error?._tag === "ProviderNotFoundError" && error.providerID === providerID)) {
      throw new ResearchRouteError("provider_lookup_failed", `OpenCode could not look up provider '${providerID}'`)
    }
  }
  const provider = response?.data ?? response
  if (!provider || provider.activation === "disabled") {
    throw new IncompatibleRoute("provider_unavailable", `Provider '${providerID}' is unavailable`)
  }
  if (provider.id !== providerID) {
    throw new ResearchRouteError("invalid_provider", `OpenCode returned an unexpected provider for '${providerID}'`)
  }
  if (!RESPONSES_PACKAGES.has(provider.package) && provider.package !== COMPATIBLE_PACKAGE) {
    throw new IncompatibleRoute("unsupported_provider_package", `Provider '${providerID}' does not use an OpenAI Responses-compatible package`)
  }
  const settings = provider.settings ?? {}
  if (provider.experimental?.identity || settings.tls || Object.keys(settings.queryParams ?? {}).length) {
    throw new IncompatibleRoute("unsupported_connection_settings", `Provider '${providerID}' needs unsupported connection settings`)
  }
  const integrationID = provider.integrationID ?? providerID
  const configuredURL = baseURL(settings.baseURL)
  const native = providerID === "openai" && integrationID === "openai" &&
    (settings.baseURL === undefined || configuredURL === OPENAI || configuredURL === CODEX)
  if (!native && (!configuredURL || !options.compatibleProviders.some(pin =>
    pin.provider === providerID && pin.baseURL === configuredURL))) {
    throw new IncompatibleRoute("untrusted_endpoint", `Provider '${providerID}' needs an explicit compatibleProviders pin for its configured Responses base URL`)
  }
  return { provider, settings, integrationID, configuredURL, native }
}

function requestHeaders(raw, settings, native) {
  const headers = new Headers()
  try {
    if (native) {
      if (typeof settings.organization === "string") headers.set("openai-organization", settings.organization)
      if (typeof settings.project === "string") headers.set("openai-project", settings.project)
    }
    for (const [name, value] of Object.entries(raw ?? {})) {
      if (!TRANSPORT_HEADERS.includes(name.toLowerCase())) headers.set(name, value)
    }
  } catch {
    // Header validation errors can contain the configured value.
    throw new ResearchRouteError("invalid_headers", "Invalid configured headers for research")
  }
  return headers
}

function usableSecret(value) {
  return typeof value === "string" && value.length > 0 && !/[^\x21-\x7e]/.test(value)
}

function hash(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

async function authenticate(host, route, allowKey) {
  const { provider, settings, integrationID, configuredURL, native } = route
  let connection
  try {
    connection = await host.integration.connection.active(integrationID)
  } catch {
    throw new ResearchRouteError("connection_lookup_failed", `OpenCode could not look up the active connection for provider '${provider.id}'`)
  }
  if (connection?.status?.status === "needs_auth") {
    throw new ResearchRouteError("needs_auth", `Provider '${provider.id}' needs authentication in OpenCode`)
  }
  if (connection?.method === "external" || (!native && connection?.method === "oauth") ||
    connection?.name === "CHATGPT_ACCESS_TOKEN") {
    throw new IncompatibleRoute("unsupported_connection", `Provider '${provider.id}' uses a connection unsupported by this research route`)
  }
  const keyDisallowed = () => new ResearchRouteError("api_key_fallback_disallowed",
    `Fallback to provider '${provider.id}' would use API-key billing; set allowApiKeyFallback: true to allow it`)
  if (!allowKey && (connection?.type === "env" || connection?.method === "key" ||
    (!connection && usableSecret(settings.apiKey)))) throw keyDisallowed()

  let credential
  if (connection) {
    try {
      credential = await host.integration.connection.resolve(connection)
    } catch {
      // The host may include provider response bodies or credentials in a refresh failure.
    }
    if (!credential) {
      throw new ResearchRouteError("credential_resolution_failed", `Could not resolve the active credential for provider '${provider.id}'`)
    }
  }
  const headers = requestHeaders(provider.headers, settings, native)
  let format = "api"
  let endpoint = configuredURL ?? OPENAI
  let apiKey
  let binding
  const oauthAccount = credential?.type === "oauth" ? credential.metadata?.accountID ?? credential.metadata?.accountId : undefined

  if (credential?.type === "oauth") {
    if (!native || connection.type !== "credential" || !connection.id || connection.experimental?.identity) {
      throw new IncompatibleRoute("unsupported_oauth_credential", `Provider '${provider.id}' cannot use this OAuth credential for research`)
    }
    if (CODEX_METHODS.has(credential.methodID)) {
      format = "chatgpt"
      endpoint = CODEX
      headers.set("originator", "opencode")
      if (!headers.has("x-codex-beta-features")) headers.set("x-codex-beta-features", "remote_compaction_v2")
      if (typeof oauthAccount === "string") {
        try {
          headers.set("chatgpt-account-id", oauthAccount)
        } catch {
          throw new ResearchRouteError("invalid_oauth_account", `Provider '${provider.id}' returned an invalid ChatGPT account header`)
        }
      }
    } else if (credential.methodID === SIWC_METHOD && endpoint === OPENAI) {
      format = "siwc"
      headers.delete("chatgpt-account-id")
    } else {
      throw new IncompatibleRoute("unsupported_oauth_method", `Provider '${provider.id}' has no supported OAuth Responses endpoint for its active method`)
    }
    apiKey = credential.access
    // Stable across refreshes; never derive an OAuth binding from access or refresh tokens.
    binding = [connection.id, credential.metadata?.clientID]
    if (format === "siwc" && typeof oauthAccount === "string") binding.push(oauthAccount)
  } else {
    if (credential && credential.type !== "key") {
      throw new IncompatibleRoute("unsupported_credential_type", `Provider '${provider.id}' needs a supported credential type`)
    }
    if (endpoint === CODEX) {
      throw new IncompatibleRoute("unsupported_key_endpoint", `Provider '${provider.id}' cannot use an API key on the Codex endpoint`)
    }
    headers.delete("chatgpt-account-id")
    apiKey = credential ? credential.key : settings.apiKey
    // A variable name is not an account identity: replacing its key must invalidate old scopes.
    binding = apiKey
  }
  if (!usableSecret(apiKey)) {
    throw new ResearchRouteError("missing_credential", `No usable credential for provider '${provider.id}'; connect it in OpenCode`)
  }
  if (format === "api" && !allowKey) throw keyDisallowed()

  const account = native ? ACCOUNT_HEADERS.map(name => headers.get(name)) : [...headers]
  const scopeKey = hash([provider.id, integrationID, endpoint, format, binding, account])
  // Keep persisted research scopes stable, but bind capability evidence to the full current connection.
  const connectionKey = hash([scopeKey, connection?.type, connection?.id, connection?.name, oauthAccount, [...headers]])
  const auth = { provider: provider.id, baseURL: endpoint, apiKey, headers: Object.fromEntries(headers), scopeKey, format }
  capabilityBindings.set(auth, { host, connectionKey })
  return auth
}

/** Resolve current auth for a stored provider, without consulting session selection or the model inventory. */
export async function resolveProviderAuth(host, options, providerID) {
  if (!providerName(providerID) || providerID === "auto") throw new TypeError("providerID must be a provider ID")
  const parsed = parseOptions(options)
  try {
    const route = await getProvider(host, parsed, providerID)
    return await authenticate(host, route, true)
  } catch (error) {
    if (error instanceof ResearchRouteError) throw error
    throw new ResearchRouteError("route_lookup_failed", `OpenCode could not inspect provider '${providerID}'`)
  }
}

function matchesRoute(model, route, auth) {
  const settings = model.settings ?? {}
  const endpoint = baseURL(settings.baseURL)
  if (settings.baseURL !== undefined && endpoint !== auth.baseURL &&
    !(auth.format === "chatgpt" && endpoint === OPENAI)) return false
  if (settings.tls || Object.keys(settings.queryParams ?? {}).length) return false
  if (settings.apiKey !== undefined && settings.apiKey !== route.settings.apiKey) return false
  // A lookup must use the same account and route without needing a particular model to remain enabled.
  const headers = requestHeaders({ ...route.provider.headers, ...model.headers },
    { ...route.settings, ...settings }, route.native)
  const providerHeaders = requestHeaders(route.provider.headers, route.settings, route.native)
  const relevant = route.native ? ACCOUNT_HEADERS : new Set([...headers.keys(), ...providerHeaders.keys()])
  return [...relevant].every(name => headers.get(name) === providerHeaders.get(name))
}

function capabilityKey(connectionKey, model) {
  return JSON.stringify([connectionKey, model])
}

function hostedSearchCapability(auth, model) {
  const binding = capabilityBindings.get(auth)
  if (!binding) return
  const entries = capabilities.get(binding.host)
  const key = capabilityKey(binding.connectionKey, model)
  const entry = entries?.get(key)
  if (entry?.expires > Date.now()) return entry.status
  if (entry) entries.delete(key)
}

function rejectsHostedSearch(error, statusCode) {
  // Auth, quota, unavailable models and endpoint errors don't prove lack of hosted search.
  if (!object(error) || (statusCode !== undefined && statusCode !== 400 && statusCode !== 422)) return false
  if (WEB_SEARCH_ERRORS.has(error.code)) return true
  return TOOL_ERRORS.has(error.code) && typeof error.param === "string" && WEB_SEARCH_PARAM.test(error.param)
}

/** Accept only current-request Responses evidence. Pass the original, in-memory auth object. */
export function observeResearchCapability(auth, model, { completedSearch, providerError, statusCode } = {}) {
  const binding = capabilityBindings.get(auth)
  if (!binding || typeof model !== "string" || !WIRE_MODEL.test(model)) return
  const status = completedSearch === true ? "supported" : rejectsHostedSearch(providerError, statusCode) ? "unsupported" : undefined
  if (!status) return

  const { host, connectionKey } = binding
  const key = capabilityKey(connectionKey, model)
  let entries = capabilities.get(host)
  if (!entries) capabilities.set(host, entries = new Map())
  entries.delete(key)
  entries.set(key, { status, expires: Date.now() + CAPABILITY_TTL })
  if (entries.size > CAPABILITY_LIMIT) entries.delete(entries.keys().next().value)
  return status
}

function incompatibleHostedSearch(provider, model) {
  return new IncompatibleRoute("hosted_search_unsupported",
    `Provider '${provider}' recently rejected hosted web_search for model '${model}' on this connection`)
}

/** Preflight for a stored model. Keep stored result/control lookups independent of capability evidence. */
export function assertResearchCapability(auth, model) {
  if (hostedSearchCapability(auth, model) === "unsupported") throw incompatibleHostedSearch(auth.provider, model)
}

/** Resolve a provider and model before any Responses request. Explicit provider IDs never fall back. */
export async function resolveResearchAuth(host, rawOptions, { sessionID, depth, providerID } = {}) {
  const options = parseOptions(rawOptions)
  depth ??= options.depth
  if (!DEPTHS.includes(depth)) throw new TypeError("depth must be quick, standard, or deep")
  if (providerID !== undefined && (!providerName(providerID) || providerID === "auto")) {
    throw new TypeError("providerID must be a provider ID")
  }
  const ref = modelRef(options.models[depth])
  const pinned = providerID ?? (options.provider === "auto" ? undefined : options.provider)
  const routing = { mode: pinned ? "pinned" : "auto", attempts: [] }
  let selected = pinned ?? ref?.providerID
  if (!selected) {
    try {
      const response = await host.session.get({ sessionID })
      selected = (response?.data ?? response)?.model?.providerID
      if (selected !== undefined && !providerName(selected)) throw new Error()
    } catch {
      routing.attempts.push({ route: "primary", code: "session_lookup_failed" })
      throw Object.assign(new ResearchRouteError("session_lookup_failed", "OpenCode could not read this session's selected provider"), { routing })
    }
  }
  const fallback = !pinned && options.fallback !== selected && options.fallback
  let inventory

  async function resolve(id, allowKey) {
    if (!id) throw new IncompatibleRoute("no_selected_provider", "This session has no selected provider")
    const route = await getProvider(host, options, id)
    if (!inventory) {
      let response
      try {
        response = await host.model.list()
      } catch {
        throw new ResearchRouteError("model_lookup_failed", "OpenCode could not load the model inventory")
      }
      inventory = response?.data ?? response
      if (!Array.isArray(inventory)) {
        throw new ResearchRouteError("invalid_model_inventory", "OpenCode returned an invalid model inventory")
      }
    }
    const requested = (!ref?.providerID || ref.providerID === id) ? ref?.id : undefined
    const available = inventory.filter(model => model?.providerID === id && model.enabled &&
      typeof model.modelID === "string" && WIRE_MODEL.test(model.modelID) &&
      (model.type ?? "chat") === "chat" && RESPONSES_PACKAGES.has(model.package ?? route.provider.package))
    const candidates = requested
      ? available.filter(model => model.id === requested)
      : DEFAULT_MODELS[depth].flatMap(slug => available.filter(model => model.modelID === slug && !model.experimental?.speed))
    const unavailable = () => new IncompatibleRoute("no_compatible_model", requested
      ? `Provider '${id}' has no enabled compatible Responses model for the models.${depth} override`
      : `Provider '${id}' has no enabled research model for '${depth}'; configure models.${depth} if it offers another hosted web search model`)
    if (!candidates.length) throw unavailable()
    const auth = await authenticate(host, route, allowKey)
    let rejected
    for (const candidate of candidates) {
      if (!matchesRoute(candidate, route, auth)) continue
      const observed = hostedSearchCapability(auth, candidate.modelID)
      if (observed === "unsupported") {
        rejected ??= candidate.modelID
        continue
      }
      const capability = observed === "supported" ? "observed" : route.native && !requested ? "native_default" : "configured"
      auth.model = candidate.modelID
      return { auth, capability }
    }
    throw rejected ? incompatibleHostedSearch(id, rejected) : unavailable()
  }

  async function attempt(route, provider, allowKey) {
    const details = { route, ...(provider && { provider }) }
    try {
      const { auth, capability } = await resolve(provider, allowKey)
      routing.attempts.push({ ...details, code: "selected", model: auth.model, format: auth.format, capability })
      auth.routing = routing
      return auth
    } catch (error) {
      const safe = error instanceof ResearchRouteError ? error : new ResearchRouteError(
        "route_lookup_failed", `OpenCode could not inspect ${provider ? `provider '${provider}'` : "the selected provider"}`)
      routing.attempts.push({ ...details, code: safe.code })
      throw Object.assign(safe, { routing })
    }
  }

  try {
    return await attempt("primary", selected, true)
  } catch (error) {
    if (!fallback || !(error instanceof IncompatibleRoute)) throw error
    try {
      return await attempt("fallback", fallback, options.allowApiKeyFallback)
    } catch (cause) {
      cause.message = `${error.message}; fallback '${fallback}': ${cause.message}`
      throw cause
    }
  }
}
