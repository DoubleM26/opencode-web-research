import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { ResearchService } from "../src/jobs.js"

const auth = { provider: "openai", baseURL: "https://api.openai.com/v1", format: "api",
  apiKey: "do-not-store-this-token", scopeKey: "account-a", model: "gpt-6.1-sol" }
const context = { sessionID: "session-a", location: "/project" }
const citation = "https://example.org/docs"
const items = [
  { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "reasoning-ciphertext" },
  { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", sources: [{ type: "url", url: citation }] } },
  { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [
    { type: "output_text", text: "A sourced answer.", annotations: [{ type: "url_citation", url: citation, title: "Documentation", start_index: 0, end_index: 16 }] },
  ] },
]

function event(type, data) {
  return `data: ${JSON.stringify({ type, ...data })}\n\n`
}

const completed = event("response.completed", { response: { id: "resp_1", status: "completed", output: items,
  usage: { input_tokens: 50, output_tokens: 20, total_tokens: 70 } } })
const sse = body => new Response(body, { headers: { "content-type": "text/event-stream" } })

async function fixture(t, respond = () => sse(completed)) {
  const root = await mkdtemp(join(tmpdir(), "web-research-jobs-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const requests = []
  const request = (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) })
    return respond(init)
  }
  return { root, request, requests, jobs: new ResearchService({ root, request }) }
}

test("continuation after reload replays saved items, stays on the same account/model, and never saves credentials", async t => {
  const { root, request, requests, jobs } = await fixture(t)
  const first = await jobs.start({ query: "First question", allowed_domains: ["example.org"] }, context, auth)
  assert.equal(first.content.status, "completed")
  assert.match(first.content.answer, /^A sourced answer\./)
  assert.equal(first.content.total_sources, 1)
  const id = first.content.research_id
  const raw = await readFile(jobs.path(id), "utf8")
  assert.ok(!raw.includes(auth.apiKey))
  assert.equal((await stat(jobs.path(id))).mode & 0o777, 0o600)
  assert.equal(first.metadata.usage.total_tokens, 70)

  const reloaded = new ResearchService({ root, request })
  await assert.rejects(reloaded.load(id, async () => ({ ...auth, scopeKey: "account-b" })), /different provider connection/)
  const { job: parent } = await reloaded.load(id, async () => ({ ...auth, apiKey: "refreshed-token" }))
  const next = await reloaded.start({ query: "Second question" }, context, { ...auth, model: "a-different-model" }, { parent })
  assert.equal(next.content.parent_research_id, id)
  assert.equal(requests.length, 2)
  assert.equal(requests[1].body.model, auth.model)
  assert.equal(requests[1].body.store, false)
  assert.equal(requests[1].body.input.find(item => item.type === "reasoning").encrypted_content, "reasoning-ciphertext")
  assert.deepEqual(requests[1].body.tools[0].filters.allowed_domains, ["example.org"])
})

test("background status, wait and source listing share one POST and a waiter suppresses the notification", async t => {
  const { promise, resolve } = Promise.withResolvers()
  const { jobs, requests } = await fixture(t, () => promise)
  const notifications = []
  jobs.hosts.set(context.location, { session: { synthetic: async input => notifications.push(input) } })
  const first = await jobs.start({ query: "Background", background: true }, context, auth)
  const { job } = await jobs.load(first.content.research_id, async () => auth)
  assert.equal((await jobs.control(job, { action: "status" }, context)).content.status, "running")
  const waiting = jobs.control(job, { action: "wait" }, context)
  resolve(sse(completed))
  assert.equal((await waiting).content.status, "completed")
  const listed = await jobs.control(job, { action: "sources" }, context)
  assert.equal(listed.content.sources[0].url, citation)
  assert.equal(requests.length, 1)
  assert.equal(notifications.length, 0)
})

test("background completion survives plugin reload and notifies with one stable message identity", async t => {
  const { promise, resolve } = Promise.withResolvers()
  const { jobs } = await fixture(t, () => promise)
  const started = await jobs.start({ query: "Background", background: true }, context, auth)
  const id = started.content.research_id
  const done = jobs.active.get(id).done
  resolve(sse(completed))
  await done
  const notices = []
  jobs.hosts.set(context.location, { session: { synthetic: async input => notices.push(input) } })
  await jobs.maintain(context.location)
  await jobs.maintain(context.location)
  assert.equal(notices.length, 1)
  assert.equal(notices[0].sessionID, context.sessionID)
  assert.equal(notices[0].id, `msg_${id.slice(9).replaceAll("-", "")}`)
})

test("network interruption keeps partial evidence and never repeats a create", async t => {
  const partial = event("response.output_item.done", { output_index: 0, item: items[1] })
  const { jobs, requests } = await fixture(t, () => sse(partial))
  const result = await jobs.start({ query: "Interrupted" }, context, auth)
  assert.equal(result.content.status, "interrupted")
  assert.equal(result.metadata.usage, undefined)
  const { job } = await jobs.load(result.content.research_id, async () => auth)
  const listed = await jobs.control(job, { action: "sources" }, context)
  assert.equal(listed.content.sources[0].url, citation)
  assert.equal(requests.length, 1)
  await assert.rejects(jobs.start({ query: "Cannot follow up" }, context, auth, { parent: job }), /completed research turn/)
})

test("an HTTP error terminates the run without exposing the body or retrying", async t => {
  const { jobs, requests } = await fixture(t, () => new Response("PRIVATE UPSTREAM ERROR", { status: 429 }))
  const result = await jobs.start({ query: "Do not retry" }, context, auth)
  assert.equal(result.content.status, "failed")
  assert.equal(result.content.stop_reason, "http_429")
  assert.ok(!JSON.stringify(result).includes("PRIVATE UPSTREAM ERROR"))
  assert.equal(requests.length, 1)
})

test("cancelling an existing detached job aborts the stream without sending another request", async t => {
  const { jobs, requests } = await fixture(t, ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true })
  }))
  const started = await jobs.start({ query: "Cancel", background: true }, context, auth)
  const { job } = await jobs.load(started.content.research_id, async () => auth)
  const cancelled = await jobs.control(job, { action: "cancel" }, context)
  assert.equal(cancelled.content.status, "cancelled")
  assert.equal(requests.length, 1)
})

test("aborting while saving the initial checkpoint prevents dispatch in both execution modes", async t => {
  const { jobs, requests } = await fixture(t)
  const save = jobs.save.bind(jobs)
  for (const background of [false, true]) {
    const controller = new AbortController()
    jobs.save = async job => {
      await save(job)
      controller.abort()
    }
    await assert.rejects(jobs.start({ query: "Aborted before send", background }, { ...context, signal: controller.signal }, auth), { name: "AbortError" })
  }
  assert.equal(requests.length, 0)
})

test("terminal checkpoint failure preserves the result and retries without a second POST", async t => {
  const { jobs, requests } = await fixture(t)
  const save = jobs.save.bind(jobs)
  let failSave = true
  jobs.save = job => {
    if (failSave && job.endedAt) throw new Error("fixture disk failure")
    return save(job)
  }
  const first = await jobs.start({ query: "A result must survive disk failure" }, context, auth)
  const id = first.content.research_id
  assert.equal(first.content.status, "completed")
  assert.match(first.content.warnings.join(" "), /held in memory/)
  assert.equal((await jobs.read(id)).status, "completed")
  failSave = false
  await jobs.maintain(context.location)
  assert.equal(JSON.parse(await readFile(jobs.path(id), "utf8")).status, "completed")
  const status = await jobs.control(await jobs.read(id), { action: "status" }, context)
  assert.doesNotMatch(status.content.warnings.join(" "), /held in memory/)
  assert.equal(requests.length, 1)
})

test("maintenance cannot publish a premature interruption while a background job starts", async t => {
  const { jobs } = await fixture(t)
  const save = jobs.save.bind(jobs)
  const checkpoint = Promise.withResolvers()
  const release = Promise.withResolvers()
  jobs.save = async job => {
    await save(job)
    if (job.status === "running") {
      checkpoint.resolve()
      await release.promise
    }
  }
  const notices = []
  jobs.hosts.set(context.location, { session: { synthetic: async input => notices.push(input) } })
  const starting = jobs.start({ query: "Background initialization", background: true }, context, auth)
  await checkpoint.promise
  try {
    await jobs.maintain(context.location)
    assert.deepEqual(notices, [])
  } finally {
    release.resolve()
  }
  const first = await starting
  const id = first.content.research_id
  await jobs.active.get(id).done
  await jobs.maintain(context.location)
  assert.equal((await jobs.read(id)).status, "completed")
  assert.equal(notices.length, 1)
  assert.equal(notices[0].description, "Web research completed")
})

test("exporting saved research checks edit permission before writing a separate Markdown file", async t => {
  const { jobs, requests } = await fixture(t)
  const first = await jobs.start({ query: "Report" }, context, auth)
  const { job } = await jobs.load(first.content.research_id, async () => auth)
  const args = { action: "report" }
  await assert.rejects(jobs.control(job, args, { ...context, authorizeReport: () => { throw new Error("denied") } }), /denied/)
  await assert.rejects(stat(jobs.path(job.id, "answer.md")), { code: "ENOENT" })
  const report = await jobs.control(job, args, { ...context, authorizeReport: async () => {} })
  assert.match(await readFile(report.content.report, "utf8"), /https:\/\/example\.org\/docs/)
  assert.equal(requests.length, 1)
})
