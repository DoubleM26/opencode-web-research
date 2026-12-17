import { execFile } from "node:child_process"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

// This bounded live comparison uses the operator's already-connected providers.
const [directory, mainModel, ...disablePlugins] = process.argv.slice(2)
const split = mainModel?.indexOf("/") ?? -1
if (!directory || split < 1 || split === mainModel.length - 1) {
  throw new Error("Usage: node benchmark/baseline.mjs <new directory> <provider/model> [plugin ID to disable ...]")
}
const root = resolve(directory)
const here = dirname(fileURLToPath(import.meta.url))
const cases = JSON.parse(await readFile(join(here, "cases.json")))
const exec = promisify(execFile)
const api = process.env.BENCHMARK_SERVER ? ["--server", process.env.BENCHMARK_SERVER, "api"] : ["api"]
const model = { providerID: mainModel.slice(0, split), id: mainModel.slice(split + 1) }
const agent = "search-benchmark"
const blocked = [{ action: "*", resource: "*", effect: "deny" }, { action: "websearch", resource: "*", effect: "allow" }]
const supported = ["builtin-exa", "web-research"]
const only = process.env.BENCHMARK_MODE
if (only && !supported.includes(only)) throw new Error("Unknown BENCHMARK_MODE")
const modes = only ? [only] : supported
const selected = process.env.BENCHMARK_CASE ?? "sqlite-wal"
if (!["sqlite-wal", "sqlite-foreign-keys"].includes(selected)) throw new Error("Unknown BENCHMARK_CASE")
const turns = selected === "sqlite-wal" ? [selected, "sqlite-wal-followup"] : [selected]
const research = process.env.BENCHMARK_RELAYFAST === "1" ? {
  provider: "relayfast-openai", models: { standard: "gpt-6.2-sol" },
  compatibleProviders: [{ provider: "relayfast-openai", baseURL: "https://relay.fast/v1" }],
} : { provider: "openai" }
await mkdir(root, { mode: 0o700 })

for (const mode of modes) {
  const isPlugin = mode === "web-research"
  const cwd = join(root, mode)
  await mkdir(cwd, { mode: 0o700 })
  await writeFile(join(cwd, "opencode.json"), JSON.stringify({
    plugins: [...disablePlugins.map(id => `-${id}`), ...(isPlugin ? [{
      package: process.env.BENCHMARK_PLUGIN_PATH || resolve(here, ".."), options: research,
    }] : [])],
    websearch: { provider: "exa" },
    policies: [
      { action: "mcp.use", resource: "*", effect: "deny" },
      { action: "skill.use", resource: "*", effect: "deny" },
      ...(isPlugin ? [{ action: "websearch.use", resource: "*", effect: "deny" }] : []),
    ],
    agents: { [agent]: { mode: "primary", steps: 5, permissions: blocked, system: [
      "Answer public technical questions in English. Cite primary URLs that directly support claims.",
      "For a fair comparison, pass the user's exact question as the search query without adding hints or rewriting it.",
      isPlugin ? "Use only web_research in standard mode; for a follow-up, reuse the preceding research_id." :
        "Use only the built-in websearch tool; for a follow-up, verify against earlier evidence and search again if necessary.",
    ].join(" ") } },
  }), { mode: 0o600 })
  const location = new URLSearchParams({ "location[directory]": cwd })
  const call = async (method, path, data) => {
    const { stdout } = await exec("opencode", [...api, method, `${path}${path.includes("?") ? "&" : "?"}${location}`,
      ...(data === undefined ? [] : ["--data", JSON.stringify(data)])], { cwd, timeout: 240_000, maxBuffer: 8_000_000 })
    return stdout.trim() ? JSON.parse(stdout).data : undefined
  }
  let plugins = await call("get", "/api/plugin")
  const state = () => plugins.find(plugin => plugin.id === "opencode-web-research")?.state?.status
  for (let attempt = 0; isPlugin && !["active", "failed"].includes(state()) && attempt < 8; attempt++) {
    await delay(500)
    plugins = await call("get", "/api/plugin")
  }
  if (plugins.some(plugin => plugin.source.type !== "builtin" && (!isPlugin || plugin.id !== "opencode-web-research"))) {
    throw new Error("Additional OpenCode plugins detected; pass their IDs to disable them in the benchmark locations")
  }
  if (isPlugin && state() !== "active") {
    throw new Error("The local web research plugin is not active")
  }
  const session = await call("post", "/api/session", { title: `Search benchmark: ${mode}`, agent, model, location: { directory: cwd } })
  const seen = new Set()
  for (const id of turns) {
    const started = performance.now()
    await call("post", `/api/session/${session.id}/prompt`, { text: cases.find(item => item.id === id).query })
    await call("post", `/api/experimental/session/${session.id}/wait`, {})
    const elapsed_ms = Math.round(performance.now() - started)
    const messages = (await call("get", `/api/session/${session.id}/message?type=assistant`)).filter(message => !seen.has(message.id))
    for (const message of messages) seen.add(message.id)
    await writeFile(join(cwd, `${id}.json`), JSON.stringify({ mode, caseID: id, elapsed_ms, messages }, null, 2), { mode: 0o600 })
    const tools = messages.flatMap(message => message.content ?? []).filter(part => part.type === "tool")
    console.log(JSON.stringify({ mode, caseID: id, elapsed_ms, tools: tools.map(({ name, state }) => ({ name, status: state?.status,
      research_status: state?.metadata?.status, searches: state?.metadata?.searches, continued: Boolean(state?.input?.research_id) })) }))
  }
}
