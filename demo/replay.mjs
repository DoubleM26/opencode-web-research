import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ResearchService } from "../src/jobs.js"

// Synthetic Responses stream, processed by the same service as the OpenCode tools.
const wal = "https://www.sqlite.org/wal.html"
const answer = "SQLite WAL allows readers and a writer to proceed concurrently [1]."
const citationStart = answer.indexOf("[1]")
const response = {
  id: "resp_demo", status: "completed", output: [
    { id: "search_demo", type: "web_search_call", status: "completed", action: {
      type: "search", queries: ["SQLite WAL concurrency"], sources: [
        { url: wal, title: "SQLite Write-Ahead Logging" },
        { url: "https://www.sqlite.org/isolation.html", title: "Isolation in SQLite" },
      ],
    } },
    { id: "message_demo", type: "message", role: "assistant", content: [
      { type: "output_text", text: answer, annotations: [
        { type: "url_citation", url: wal, start_index: citationStart, end_index: citationStart + "[1]".length },
      ] },
    ] },
  ],
}

const root = await mkdtemp(join(tmpdir(), "web-research-demo-"))
const context = { sessionID: "demo-session", location: root }
const auth = { provider: "demo", baseURL: "https://example.invalid/v1", model: "fixture-model",
  format: "api", apiKey: "offline-placeholder", scopeKey: "demo-account" }
const fixture = Promise.withResolvers()
let requests = 0
const jobs = new ResearchService({ root, request: () => {
  requests++
  return fixture.promise
} })

try {
  const { content: started } = await jobs.start({ query: "Can SQLite WAL readers and a writer run concurrently?",
    depth: "deep", background: true }, context, auth)
  console.log(`start: ${started.status}`)
  const { job } = await jobs.load(started.research_id, async () => auth)
  const waiting = jobs.control(job, { action: "wait" }, context)
  const event = JSON.stringify({ type: "response.completed", response })
  fixture.resolve(new Response(`data: ${event}\n\n`, { headers: { "content-type": "text/event-stream" } }))
  const { content: result } = await waiting
  const { content: list } = await jobs.control(job, { action: "sources" }, context)
  console.log(`wait: ${result.status}`)
  console.log(result.answer)
  console.log(`sources: ${result.sources.filter(source => source.cited).length} cited in the answer, ${list.total_sources} retrieved in total`)
  console.log(`fixture requests: ${requests}`)
} finally {
  await rm(root, { recursive: true, force: true })
}
