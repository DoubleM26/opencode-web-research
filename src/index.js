import { Plugin } from "@opencode/plugin"
import { homedir } from "node:os"
import { join } from "node:path"
import { bindResearch } from "./jobs.js"
import { parseOptions, resolveProviderAuth, resolveResearchAuth } from "./router.js"

const researchID = { type: "string", pattern: "^research_[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$" }
const domains = { type: "array", maxItems: 100, items: { type: "string", minLength: 1 } }
const start = { type: "object", additionalProperties: false, required: ["query"], properties: {
  query: { type: "string", minLength: 1, maxLength: 16000, description: "Self-contained question, with dates or versions where relevant" },
  depth: { type: "string", enum: ["quick", "standard", "deep"], description: "Quick for a fact or link, standard for a sourced answer, deep for an investigation" },
  research_id: { ...researchID, description: "Continue a completed research turn with its saved history, provider, and model" },
  background: { type: "boolean", description: "Return the research ID immediately and notify this session when finished" },
  allowed_domains: { ...domains, description: "Restrict results to these domains" },
  blocked_domains: { ...domains, description: "Exclude results from these domains" },
} }
const control = { type: "object", additionalProperties: false, required: ["research_id", "action"], properties: {
  research_id: researchID,
  action: { type: "string", enum: ["status", "wait", "cancel", "sources", "report"] },
  offset: { type: "integer", minimum: 0, description: "Next offset returned by sources; defaults to zero" },
} }

export default Plugin.define({
  id: "opencode-web-research",
  async setup(host) {
    const options = parseOptions(host.options)
    const retentionDays = host.options?.retentionDays ?? 30
    if (!Number.isInteger(retentionDays) || retentionDays < 0) throw new Error("retentionDays must be a non-negative integer")
    const root = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "web-research")
    const binding = bindResearch(host, root)
    const { service } = binding

    async function execute(input, call, action) {
      const context = {
        signal: call.signal, progress: call.progress, sessionID: call.sessionID, location: host.location.directory,
        authorizeReport: path => host.permission.assert({ sessionID: call.sessionID, agent: call.agent,
          action: "edit", resources: [path], save: [path],
          source: { type: "tool", messageID: call.messageID, id: call.id } }),
      }
      if (action && input.action === "cancel") {
        const job = await service.readCurrent(input.research_id)
        if (job.sessionID === context.sessionID && job.location === context.location) {
          const result = await service.cancel(job, context)
          return { content: JSON.stringify(result.content), metadata: result.metadata }
        }
      }
      const found = input.research_id && await service.load(input.research_id,
        providerID => resolveProviderAuth(host, options, providerID))
      let result
      let routing
      if (action) {
        result = await service.control(found.job, input, context)
      } else {
        const depth = input.depth || found?.job.request.depth || options.depth || "standard"
        const auth = found?.auth || await resolveResearchAuth(host, options, { sessionID: call.sessionID, depth })
        routing = auth.routing
        result = await service.start({ ...input, depth }, context, auth, { parent: found?.job, retentionDays })
      }
      return { content: JSON.stringify(result.content), metadata: routing ? { ...result.metadata, routing } : result.metadata }
    }

    try {
      await host.tool.transform(editor => {
        const toolOptions = { permission: "websearch", codemode: false }
        editor.add({ name: "web_research", input: start, options: toolOptions,
          description: "Search the web and return a short answer with cited sources. Use quick for a fact or link, standard for multiple sources, deep to investigate contradictions. Use background for long work. Supply research_id to ask a follow-up on a completed result. Use webfetch for a known URL.",
          execute: (input, call) => execute(input, call, false) })
        editor.add({ name: "web_research_control", input: control, options: toolOptions,
          description: "Get status and results, wait, cancel, list all sources, or export a Markdown report for an existing research ID. These actions do not start a new search. Markdown export requires edit permission.",
          execute: (input, call) => execute(input, call, true) })
      })
    } catch (error) {
      binding.dispose()
      throw error
    }
    return binding.dispose
  },
})
