#!/usr/bin/env node
import { execFile } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { parseArgs, promisify } from "node:util"
import { profiles } from "./profiles.mjs"

const exec = promisify(execFile)
const benchmarkDirectory = dirname(fileURLToPath(import.meta.url))
const cases = JSON.parse(await readFile(join(benchmarkDirectory, "cases.json")))
const byID = new Map(cases.map(item => [item.id, item]))
const knownModels = ["gpt-6-luna", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.3-astra"]
const { positionals: [command, path], values } = parseArgs({ allowPositionals: true, options: {
  cases: { type: "string" }, models: { type: "string" }, profile: { type: "string", default: "default" },
  depth: { type: "string" }, repeat: { type: "string", default: "1" }, seed: { type: "string", default: "research-1" },
  budget: { type: "string" }, options: { type: "string" }, scores: { type: "string" }, session: { type: "string" },
  server: { type: "string" }, "dry-run": { type: "boolean" },
} })

const api = values.server ? ["--server", values.server, "api"] : ["api"]

function positive(value, name) {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`${name} must be a positive integer`)
  return parsed
}

function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

async function json(path) { return JSON.parse(await readFile(path, "utf8")) }
async function write(path, value, flag = "w") {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag })
}

function caseOrder(selected, seed) {
  const ordered = new Map()
  function add(id, visiting = new Set()) {
    if (ordered.has(id)) return
    if (visiting.has(id) || !byID.has(id)) throw new Error(`Invalid case or cyclic parent: ${id}`)
    const item = byID.get(id)
    if (item.parent) add(item.parent, new Set([...visiting, id]))
    ordered.set(id, item)
  }
  for (const id of selected.toSorted((a, b) => digest([seed, a]).localeCompare(digest([seed, b])))) add(id)
  return [...ordered.values()]
}

async function assertCorpus(directory) {
  const environment = await json(join(directory, "environment.json"))
  if (environment.corpus_sha256 !== digest(cases)) throw new Error("Corpus changed; use its original revision or initialize a new run")
}

async function loadRecords(directory) {
  const entries = await readdir(join(directory, "results"))
  return Promise.all(entries.filter(name => /^[0-9a-f]{64}\.json$/.test(name)).map(name => json(join(directory, "results", name))))
}

async function savedCases(directory) {
  const environment = await json(join(directory, "environment.json"))
  let snapshot = cases
  try { snapshot = await json(join(directory, "cases.snapshot.json")) }
  catch (error) {
    if (error.code !== "ENOENT") throw error
    if (digest(cases) !== environment.corpus_sha256) {
      throw new Error("Corpus snapshot is missing and the checkout does not match the run fingerprint")
    }
    return byID // Older run recorded before corpus snapshots were added.
  }
  if (digest(snapshot) !== environment.corpus_sha256) throw new Error("Saved corpus does not match the run fingerprint")
  return new Map(snapshot.map(item => [item.id, item]))
}

async function activatePlugin(directory, location) {
  // A newly opened location can list the plugin before async setup finishes.
  for (let attempt = 0; attempt < 8; attempt++) {
    const { stdout } = await exec("opencode", [...api, "get", `/api/plugin?${location}`], { cwd: directory, timeout: 30_000 })
    const plugins = JSON.parse(stdout)
    const status = (plugins.data ?? plugins).find(entry => entry.id === "web-research-benchmark")?.state?.status
    if (status === "active") return
    if (status === "failed" || status === "disabled") break
    await delay(500)
  }
  throw new Error("OpenCode did not activate the benchmark plugin")
}

async function attempt(directory, location, nonce, specimen, parentID) {
  const key = digest(specimen)
  const file = join(directory, "results", `${key}.json`)
  const record = { ...specimen, blind: randomBytes(12).toString("hex"), started_at: new Date().toISOString(), status: "attempted" }
  // Reserve before dispatch. After a crash or ambiguous timeout an existing record is never retried.
  await write(file, record, "wx")
  try {
    const { model, depth, caseID, profile } = specimen
    const { stdout } = await exec("opencode", [...api, "post", `/api/rpc/web-research-benchmark/run?${location}`, "--data", JSON.stringify({ input: {
      caseID, nonce, depth, profile, ...(model === "default" ? {} : { model }), ...(parentID ? { parentID } : {}),
      ...(values.session ? { sessionID: values.session } : {}),
    } })], { cwd: directory, timeout: 600_000, maxBuffer: 8_000_000 })
    record.result = JSON.parse(stdout).output
    record.status = record.result.status
  } catch (error) {
    let code
    try { code = JSON.parse(error.stdout)._tag } catch { /* No structured API response. */ }
    record.status = "runner_error"
    record.error = code || (error.killed ? "command_timeout_or_cancelled" : "invalid_or_missing_result")
  }
  const temporary = `${file}.tmp`
  await write(temporary, record)
  await rename(temporary, file)
  return record
}

async function run(directory) {
  const models = values.models?.split(",") ?? ["default"]
  if (models.some(model => !knownModels.includes(model) && model !== "default")) throw new Error("Unknown research model")
  if (values.depth && !["quick", "standard", "deep"].includes(values.depth)) throw new Error("Unknown depth")
  if (!Object.hasOwn(profiles, values.profile)) throw new Error("Unknown profile")
  const ordered = caseOrder(values.cases?.split(",") ?? cases.map(item => item.id), values.seed)
  const repeats = positive(values.repeat, "--repeat")
  const schedule = []
  for (let repeat = 1; repeat <= repeats; repeat++) {
    for (const item of ordered) {
      const order = [...new Set(models)].sort((a, b) => digest([values.seed, item.id, repeat, a]).localeCompare(digest([values.seed, item.id, repeat, b])))
      for (const model of order) schedule.push({ caseID: item.id, repeat, model, depth: values.depth ?? item.depth,
        profile: values.profile, seed: values.seed })
    }
  }
  if (values["dry-run"]) {
    console.log(JSON.stringify({ turns: schedule.length, schedule }, null, 2))
    return
  }
  const budget = positive(values.budget, "--budget")
  await assertCorpus(directory)
  const config = await json(join(directory, "opencode.json"))
  const nonce = config.plugins.find(plugin => plugin.package === benchmarkDirectory)?.options.nonce
  if (!nonce) throw new Error("This folder does not contain the benchmark launch configuration")
  const done = new Map((await loadRecords(directory)).map(({ caseID, repeat, model, depth, profile, seed, ...record }) =>
    [digest({ caseID, repeat, model, depth, profile, seed }), record]))
  if (schedule.filter(specimen => !done.has(digest(specimen))).length > budget) throw new Error("New turns exceed --budget; choose fewer cases, models or repeats")
  const location = new URLSearchParams({ "location[directory]": directory })
  await activatePlugin(directory, location)
  for (const specimen of schedule) {
    const key = digest(specimen)
    if (done.has(key)) continue
    const { caseID } = specimen
    const item = byID.get(caseID)
    const parent = item.parent && done.get(digest({ ...specimen, caseID: item.parent, depth: values.depth ?? byID.get(item.parent).depth }))
    if (item.parent && parent?.status !== "completed") {
      console.log(JSON.stringify({ ...specimen, status: "skipped_parent" }))
      continue
    }
    const record = await attempt(directory, location, nonce, specimen, parent?.result?.research_id)
    done.set(key, record)
    const { result } = record
    console.log(JSON.stringify({ ...specimen, status: record.status, ...(record.error ? { error: record.error } : {}),
      stop_reason: result?.stop_reason, elapsed_ms: result?.elapsed_ms, provider: result?.provider,
      model: result?.model ?? specimen.model, searches: result?.searches, tokens: result?.usage?.total_tokens ?? null }))
    if (result?.stop_reason === "http_429") throw new Error("Provider rate limited the benchmark; remaining runs were not dispatched")
  }
}

async function review(directory) {
  const sourceCases = await savedCases(directory)
  const records = (await loadRecords(directory)).filter(row => row.result?.answer)
  const items = records.toSorted((a, b) => a.blind.localeCompare(b.blind)).map(row => {
    const { query, checks, reference, additionalReferences } = sourceCases.get(row.caseID)
    return { id: row.blind, case: row.caseID, query, checks, reference, additionalReferences, answer: row.result.answer,
      cited: [...new Set((row.result.sources ?? []).filter(source => source.cited).map(source => source.url))] }
  })
  console.log(JSON.stringify(items, null, 2))
}

function percentile(input, q) {
  const items = input.filter(Number.isFinite).sort((a, b) => a - b)
  return items.length ? items[Math.ceil(q * items.length) - 1] : null
}

async function summary(directory) {
  const scores = new Map(values.scores ? (await json(resolve(values.scores))).map(row => [row.id, row]) : [])
  const sourceCases = scores.size ? await savedCases(directory) : undefined
  const groups = new Map()
  for (const row of await loadRecords(directory)) {
    const key = JSON.stringify([row.result?.provider ?? "unknown", row.result?.model ?? row.model, row.depth, row.profile])
    const group = groups.get(key) ?? []
    group.push(row)
    groups.set(key, group)
  }
  console.log(JSON.stringify([...groups].map(([key, group]) => {
    const [provider, model, depth, profile] = JSON.parse(key)
    const timed = group.map(row => row.result?.elapsed_ms)
    const tokens = group.map(row => row.result?.usage?.total_tokens)
    const sizes = group.map(row => row.result?.answer?.length)
    const graded = group.filter(row => scores.has(row.blind))
    const facts = graded.flatMap(row => {
      const score = scores.get(row.blind)
      if (!Array.isArray(score.checks) || score.checks.length !== sourceCases.get(row.caseID).checks.length ||
        score.checks.some(mark => !["correct", "missing", "wrong"].includes(mark))) throw new Error(`Invalid checks for blind ID ${row.blind}`)
      return score.checks
    })
    const citations = graded.flatMap(row => {
      const links = new Set((row.result.sources ?? []).filter(source => source.cited).map(source => source.url))
      const score = scores.get(row.blind)
      if (!Array.isArray(score.citations) || score.citations.length !== links.size ||
        score.citations.some(mark => !["supports", "partial", "unsupported", "unreachable"].includes(mark))) throw new Error(`Invalid citations for blind ID ${row.blind}`)
      return score.citations
    })
    return { provider, model, depth, profile, attempts: group.length,
      completed: group.filter(row => row.status === "completed").length,
      statuses: Object.fromEntries([...new Set(group.map(row => row.status))].map(status => [status, group.filter(row => row.status === status).length])),
      p50_ms: percentile(timed, 0.5), p95_ms: percentile(timed, 0.95), p50_tokens: percentile(tokens, 0.5),
      p95_tokens: percentile(tokens, 0.95), usage_observations: tokens.filter(Number.isFinite).length, graded: graded.length,
      p50_answer_characters: percentile(sizes, 0.5), p95_answer_characters: percentile(sizes, 0.95),
      facts: Object.fromEntries(["correct", "missing", "wrong"].map(mark => [mark, facts.filter(fact => fact === mark).length])),
      citations: Object.fromEntries(["supports", "partial", "unsupported", "unreachable"].map(mark => [mark, citations.filter(citation => citation === mark).length])) }
  }), null, 2))
}

async function main() {
  if (!path) throw new Error("Usage: node benchmark/run.mjs <init|run|review|summary> <directory> [options]")
  const directory = resolve(path)
  if (command === "init") {
    const options = values.options ? await json(resolve(values.options)) : {}
    await mkdir(directory, { mode: 0o700 })
    await mkdir(join(directory, "results"), { mode: 0o700 })
    await write(join(directory, "opencode.json"), { plugins: ["-web-research", "-opencode-web-research", {
      package: benchmarkDirectory, options: { ...options, nonce: randomBytes(16).toString("hex") },
    }] }, "wx")
    const { stdout } = await exec("opencode", ["--version"])
    await write(join(directory, "cases.snapshot.json"), cases, "wx")
    await write(join(directory, "environment.json"), { opencode: stdout.trim(), node: process.version,
      corpus_sha256: digest(cases), created_at: new Date().toISOString() }, "wx")
  } else if (command === "run") await run(directory)
  else if (command === "review") await review(directory)
  else if (command === "summary") await summary(directory)
  else throw new Error(`Unknown benchmark command: ${command}`)
}

try { await main() } catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
