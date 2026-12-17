import { readdir, readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { searchRequest, searchResult } from "../src/search.js"

const [baseline, directory, limit] = process.argv.slice(2)
if (!baseline || !directory || (limit !== undefined && !/^[1-9]\d*$/.test(limit))) {
  throw new Error("Usage: node benchmark/compact.mjs <trusted legacy search.js> <private legacy account directory> [sample size]")
}
const { searchResult: legacyResult } = await import(pathToFileURL(resolve(baseline)))
const entries = await readdir(directory, { withFileTypes: true })
const jobs = []
for (const entry of entries) {
  if (!entry.isDirectory() || !/^research_[a-f0-9-]+$/.test(entry.name)) continue
  const raw = await readFile(join(directory, entry.name, "job.json"), "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error
  })
  if (!raw) continue
  const job = JSON.parse(raw)
  if (job.status === "completed" && job.state?.final) jobs.push(job)
}

function size({ status, answer, sources, warnings, searches }) {
  return JSON.stringify({ status, answer, sources, warnings, ...(searches?.length ? { searches } : {}) }).length
}
function median(values) {
  values.sort((a, b) => a - b)
  const middle = Math.floor(values.length / 2)
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2
}
const rows = jobs.sort((a, b) => a.createdAt - b.createdAt).slice(0, limit ? Number(limit) : jobs.length).map(job => {
  const result = { ...job.state.final, status: job.state.providerStatus || job.state.final.status }
  const { depth, filters, body } = job.request
  const request = { ...searchRequest({ depth, query: "", model: body.model }), filters, body,
    followUp: Boolean(job.conversation?.parent_research_id) }
  const old = legacyResult(result, job.request)
  const compact = searchResult(result, request)
  const full = searchResult(result, request, { full: true })
  const cited = full.sources.filter(source => source.cited)
  const visible = new Set(compact.sources.filter(source => source.cited).map(source => source.url))
  return { old: size(old), current: size(compact), cited: cited.length,
    retained: cited.filter(source => visible.has(source.url)).length,
    completed: compact.status === "completed", shortened: compact.warnings.some(warning => warning.startsWith("Tool view shortened")) }
})
if (!rows.length) throw new Error("The directory has no completed legacy jobs")
console.log(JSON.stringify({ jobs: rows.length, legacy_median_chars: median(rows.map(row => row.old)),
  compact_median_chars: median(rows.map(row => row.current)), median_paired_reduction_percent: median(rows.map(row => 100 * (1 - row.current / row.old))),
  cited: rows.reduce((sum, row) => sum + row.cited, 0), retained: rows.reduce((sum, row) => sum + row.retained, 0),
  completed: rows.filter(row => row.completed).length, shortened: rows.filter(row => row.shortened).length }, null, 2))
