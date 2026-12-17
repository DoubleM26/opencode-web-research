import { Plugin } from "@opencode/plugin"
import { Rpc } from "@opencode/plugin/rpc"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { ResearchService } from "../src/jobs.js"
import { transport } from "../src/protocol.js"
import { parseOptions, resolveProviderAuth, resolveResearchAuth } from "../src/router.js"
import { searchResult } from "../src/search.js"
import { profiles } from "./profiles.mjs"

const cases = new Map(JSON.parse(await readFile(new URL("./cases.json", import.meta.url)))
  .map(item => [item.id, item]))
const models = ["gpt-6-luna", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.3-astra"]
const benchmark = Rpc.define({
  id: "web-research-benchmark",
  methods: {
    run: {
      input: {
        type: "object", required: ["caseID", "nonce"], additionalProperties: false,
        properties: {
          caseID: { type: "string" }, nonce: { type: "string" },
          model: { type: "string", enum: models },
          depth: { type: "string", enum: ["quick", "standard", "deep"] },
          profile: { type: "string", enum: Object.keys(profiles) },
          parentID: { type: "string" }, sessionID: { type: "string" },
        },
      },
      output: { type: "object" },
    },
  },
  events: {},
})

// This adapter is for an opt-in benchmark directory only. It is not in the npm package.
export default Plugin.define({
  id: "web-research-benchmark",
  async setup(host) {
    const { nonce, allowKey = false, ...settings } = host.options ?? {}
    if (typeof nonce !== "string" || !/^[0-9a-f]{32}$/.test(nonce)) throw new Error("Benchmark launch nonce required")
    const artifacts = join(host.location.directory, "artifacts")
    const registration = await host.rpc.register(benchmark, {
      async run({ caseID, model, depth, profile = "default", parentID, nonce: supplied, sessionID }, context) {
        if (supplied !== nonce) throw new Error("Invalid benchmark launch nonce")
        const item = cases.get(caseID)
        if (!item || Boolean(item.parent) !== Boolean(parentID)) throw new Error("Unknown benchmark case or missing parent")
        depth ??= item.depth
        if (profile !== "default" && !profile.startsWith(`${depth}-`)) throw new Error("Research profile does not match depth")
        const options = parseOptions({ provider: "openai", fallback: false, ...settings,
          ...(model ? { models: { ...settings.models, [depth]: model } } : {}) })
        const parameters = profiles[profile]
        const service = new ResearchService({ root: artifacts, request(address, init) {
          if (profile === "default") return transport(address, init)
          const body = JSON.parse(init.body)
           if (parameters.effort) body.reasoning.effort = parameters.effort
           if (parameters.context) body.tools[0].search_context_size = parameters.context
          if (parameters.maxToolCalls && Object.hasOwn(body, "max_tool_calls")) body.max_tool_calls = parameters.maxToolCalls
          return transport(address, { ...init, body: JSON.stringify(body) })
        } })
        const parent = parentID && await service.load(parentID, provider => resolveProviderAuth(host, options, provider))
        const auth = parent?.auth ?? await resolveResearchAuth(host, options, { sessionID, depth })
        if (auth.format === "api" && !allowKey) throw new Error("Benchmark API key billing requires allowKey: true")
        if (profile === "quick-one-call" && auth.format !== "api") throw new Error("Tool-call cap comparison requires API-key Responses")
        const startedAt = performance.now()
        const result = await service.start({ query: item.query, depth }, { signal: context.signal,
          location: host.location.directory }, auth, { parent: parent?.job, retentionDays: 0 })
        const job = await service.read(result.content.research_id)
        const full = searchResult(job.state.final ?? { status: job.status, output: job.state.output }, job.request, { full: true })
        return { ...result.content, elapsed_ms: Math.round(performance.now() - startedAt),
          format: auth.format, ...(auth.routing ? { routing: auth.routing } : {}),
          web_actions: result.metadata.web_actions, searches: result.metadata.searches,
          full_answer: full.answer, full_sources: full.sources }
      },
    })
    return () => registration.dispose()
  },
})
