import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { continueRequest } from "./conversation.js"
import { consume, initialState, readHTTPError, snapshot, transport } from "./protocol.js"
import { assertResearchCapability, observeResearchCapability } from "./router.js"
import { researchBody, searchRequest, searchResult, usageSummary } from "./search.js"

const researchID = /^research_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const registry = globalThis[Symbol.for("opencode-web-research.services")] ||= new Map()
const day = 86_400_000

function scope(auth) {
  return createHash("sha256").update(JSON.stringify([auth.provider, auth.baseURL, auth.format, auth.scopeKey])).digest("hex")
}

function workerAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

async function atomic(path, content) {
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, content, { mode: 0o600, flag: "wx" })
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
}

function render(job, full = false) {
  const result = searchResult(snapshot(job.state, job.status, job.stopReason), job.request, { full })
  if (job.status === "running") {
    result.status = "running"
    result.warnings = []
  }
  return result
}

function progress(job) {
  const actions = (job.state.final?.output || job.state.output).filter(item => item?.type === "web_search_call")
  const usage = usageSummary(job.state.final?.usage)
  return {
    research_id: job.id,
    title: `${job.request.depth} research · ${job.status}`,
    status: job.status,
    provider: job.provider,
    model: job.request.body.model,
    elapsed_seconds: Math.floor(((job.endedAt || Date.now()) - job.createdAt) / 1000),
    searches: actions.filter(item => item.action?.type === "search" && item.status === "completed").length,
    web_actions: actions.length,
    ...(usage ? { usage } : {}),
  }
}

function output(job, action, offset = 0) {
  const metadata = progress(job)
  const info = { research_id: job.id, status: job.status, provider: job.provider, model: metadata.model }
  if (action === "sources") {
    const result = render(job, true)
    const sources = result.sources.slice(offset, offset + 40)
    return { ...info, sources, total_sources: result.sources.length, warnings: result.warnings,
      ...(offset + sources.length < result.sources.length ? { next_offset: offset + sources.length } : {}) }
  }
  if (job.status === "running") return info
  const result = render(job)
  return { ...info, status: result.status, answer: result.answer, sources: result.sources,
    total_sources: result.research.retrieved_sources,
    ...(result.usage ? { usage: result.usage } : {}),
    ...(job.parentID ? { parent_research_id: job.parentID } : {}),
    warnings: job.persistenceWarning ? [...result.warnings, "Could not save the final checkpoint. The result is held in memory and may be lost if the server stops."] : result.warnings,
    ...(job.stopReason || result.stop_reason ? { stop_reason: job.stopReason || result.stop_reason } : {}),
    ...(result.provider_error ? { provider_error: result.provider_error } : {}) }
}

export class ResearchService {
  constructor({ root, request = transport }) {
    this.root = root
    this.request = request
    this.active = new Map()
    this.unsaved = new Map()
    this.hosts = new Map()
    this.notifying = new Map()
  }

  path(id, file = "job.json") {
    if (!researchID.test(id)) throw new Error("Invalid research_id")
    return join(this.root, id, file)
  }

  async read(id) {
    const entry = this.active.get(id)
    if (entry) return entry.job
    if (this.unsaved.has(id)) return this.unsaved.get(id)
    const raw = await readFile(this.path(id), "utf8").catch(error => {
      if (error.code === "ENOENT") throw new Error("Research not found or expired")
      throw error
    })
    const job = JSON.parse(raw)
    if (job.version !== 1 || job.id !== id) throw new Error("Invalid research checkpoint")
    // A fresh service process cannot resume an OAuth stream. Retain its last evidence.
    if (job.status === "running" && (job.workerPID === process.pid || !workerAlive(job.workerPID))) {
      job.status = "interrupted"
      job.stopReason = "worker_unavailable"
    }
    return job
  }

  async readCurrent(id) {
    const job = await this.read(id)
    if (expired(job)) throw new Error("Research not found or expired")
    return job
  }

  async load(id, authorize) {
    const job = await this.readCurrent(id)
    const auth = await authorize(job.provider)
    if (job.scope !== scope(auth)) throw new Error("Research belongs to a different provider connection or account")
    return { job, auth }
  }

  save(job) {
    return atomic(this.path(job.id), JSON.stringify(job))
  }

  async start(args, context, auth, { parent, retentionDays = 30 } = {}) {
    if (parent && parent.scope !== scope(auth)) throw new Error("Research connection changed")
    const input = { ...args, model: parent?.request.body.model || auth.model }
    assertResearchCapability(auth, input.model)
    const request = parent ? continueRequest(parent, input, searchRequest) : searchRequest(input)
    void this.maintain(context.location).catch(() => {})
    const id = `research_${randomUUID()}`
    const job = {
      version: 1, id, provider: auth.provider, scope: scope(auth), request,
      sessionID: context.sessionID, location: context.location,
      state: initialState(), status: "running", workerPID: process.pid, createdAt: Date.now(),
      retentionDays, ...(parent ? { parentID: parent.id } : {}), notify: args.background === true,
    }
    context.signal?.throwIfAborted()
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const directory = join(this.root, id)
    await mkdir(directory, { mode: 0o700 })
    const controller = new AbortController()
    const entry = { job, controller, waiters: 0 }
    this.active.set(id, entry)
    const initialized = this.save(job).then(() => {
      context.signal?.throwIfAborted()
    }).catch(async error => {
      await rm(directory, { recursive: true, force: true }).catch(() => {})
      throw error
    })

    const stop = () => controller.abort("user_cancelled")
    entry.done = initialized.then(() => {
      if (!args.background) {
        if (context.signal?.aborted) stop()
        else context.signal?.addEventListener("abort", stop, { once: true })
      }
      return this.run(job, auth, controller)
    }).finally(() => {
      context.signal?.removeEventListener("abort", stop)
      entry.settled = true
      if (!entry.waiters) this.active.delete(id)
    })
    // Detached producers must not leak unhandled rejections to the OpenCode server.
    void entry.done.then(() => this.deliver(job)).catch(() => {})
    await initialized
    if (args.background) return { content: output(job), metadata: progress(job) }
    return this.wait(job, context, { ownsStream: true })
  }

  async run(job, auth, controller) {
    const signal = controller.signal
    const deadline = job.request.depth === "quick"
      ? setTimeout(() => controller.abort("quick_deadline"), 30_000) : undefined
    deadline?.unref()
    const cancellation = setInterval(() => {
      readFile(this.path(job.id, "cancel")).then(() => controller.abort("user_cancelled"), () => {})
    }, 1000)
    cancellation.unref()
    let statusCode
    const privateValues = [auth.apiKey, ...Object.entries(auth.headers ?? {})
      .filter(([name]) => /auth|key|secret|token|cookie/i.test(name)).map(([, value]) => value)]
    try {
      const headers = new Headers(auth.headers)
      headers.set("Authorization", `Bearer ${auth.apiKey}`)
      headers.set("Content-Type", "application/json")
      signal.throwIfAborted()
      const response = await this.request(`${auth.baseURL}/responses`, {
        method: "POST", headers: Object.fromEntries(headers), signal,
        body: JSON.stringify(researchBody(job.request.body, auth)),
      })
      if (!response.ok) {
        statusCode = response.status
        const error = await readHTTPError(response, privateValues)
        if (error) job.state.final = { status: "failed", output: job.state.output, error }
        job.status = "failed"
        job.stopReason = `http_${response.status}`
        return
      }
      if (!response.body) {
        job.status = "interrupted"
        job.stopReason = "missing_response_body"
        return
      }
      let lastSaved = 0
      await consume(response, { signal, state: job.state, forceSSE: auth.format !== "api", privateValues,
        event: async event => {
          if (!job.state.final && (event.type === "response.output_item.done" || Date.now() - lastSaved >= 1000)) {
            await this.save(job)
            lastSaved = Date.now()
          }
        },
      })
      job.status = job.state.final?.status || "interrupted"
      if (job.status === "completed" && render(job, true).status !== "completed") {
        job.status = "incomplete"
        job.stopReason = "missing_synthesis_search_or_filter_violation"
        job.state.final.status = "incomplete"
      }
      if (!job.state.final) job.stopReason = "missing_completion_event"
    } catch (error) {
      job.status = signal.aborted && signal.reason !== "quick_deadline" ? "cancelled" : "interrupted"
      job.stopReason = signal.aborted ? (signal.reason === "quick_deadline" ? "quick_deadline" : "user_cancelled")
        : error?.code === "CONNECT_TIMEOUT" ? "connect_timeout" : "stream_or_storage_interrupted"
    } finally {
      clearTimeout(deadline)
      clearInterval(cancellation)
      observeResearchCapability(auth, job.request.body.model, { completedSearch: progress(job).searches > 0,
        providerError: job.state.final?.error, statusCode })
      job.endedAt = Date.now()
      await this.saveTerminal(job)
    }
  }

  async saveTerminal(job) {
    try {
      if (job.persistenceWarning) {
        const { persistenceWarning, ...checkpoint } = job
        await this.save(checkpoint)
        delete job.persistenceWarning
      } else {
        await this.save(job)
      }
      this.unsaved.delete(job.id)
    } catch {
      job.persistenceWarning = true
      this.unsaved.set(job.id, job)
    }
  }

  async wait(job, context, { ownsStream = false } = {}) {
    const entry = this.active.get(job.id)
    if (!entry) {
      while (job.status === "running") {
        await delay(500, undefined, { signal: context.signal })
        job = await this.read(job.id)
      }
      return { content: output(job), metadata: progress(job) }
    }
    entry.waiters++
    // A manual wait replaces the detached completion notification if it finishes normally.
    let rejectWait
    const stopped = new Promise((_, reject) => { rejectWait = reject })
    const onStop = () => rejectWait(context.signal.reason)
    if (!ownsStream) {
      if (context.signal?.aborted) onStop()
      else context.signal?.addEventListener("abort", onStop, { once: true })
    }
    let updating
    const update = () => {
      updating ||= Promise.resolve().then(() => context.progress?.(progress(job)))
        .catch(() => {}).finally(() => { updating = undefined })
    }
    update()
    const timer = setInterval(update, 2000)
    try {
      // No extra provider request is ever needed to attach to an active run.
      await Promise.race([entry.done, stopped])
      if (!ownsStream) context.signal?.throwIfAborted()
      if (job.notify) {
        job.notify = false
        await this.saveTerminal(job)
      }
    } finally {
      clearInterval(timer)
      entry.waiters--
      if (entry.settled && !entry.waiters) {
        this.active.delete(job.id)
        void this.deliver(job).catch(() => {})
      }
      context.signal?.removeEventListener("abort", onStop)
      await updating
    }
    return { content: output(job), metadata: progress(job) }
  }

  async control(job, { action, offset }, context) {
    if (action === "wait") return this.wait(job, context)
    if (action === "cancel") return this.cancel(job, context)
    if (action === "report") {
      if (job.status === "running") throw new Error("Wait for this research before exporting a report")
      const path = this.path(job.id, "answer.md")
      if (await stat(path).then(file => file.isFile(), () => false)) {
        return { content: { research_id: job.id, status: job.status, report: path }, metadata: progress(job) }
      }
      await context.authorizeReport(path)
      const result = render(job, true)
      const links = result.sources.map(source => `- <${source.url.replaceAll(">", "%3E")}>`).join("\n")
      await atomic(path, `# Web research ${job.id}\n\nStatus: ${result.status}\n\n${result.answer || "No synthesis received."}\n\n## Sources\n\n${links}\n`)
      return { content: { research_id: job.id, status: result.status, report: path }, metadata: progress(job) }
    }
    return { content: output(job, action, offset), metadata: progress(job) }
  }

  async cancel(job, context) {
    if (job.status === "running") {
      const entry = this.active.get(job.id)
      if (entry) entry.controller.abort("user_cancelled")
      else await atomic(this.path(job.id, "cancel"), "cancel\n")
      const result = await this.wait(job, context)
      job = await this.read(result.content.research_id)
    }
    return { content: { research_id: job.id, status: job.status }, metadata: { title: `Web research · ${job.status}` } }
  }

  async deliver(job) {
    if (!job.notify || job.notified || !job.sessionID || this.active.get(job.id)?.waiters || this.notifying.has(job.id)) return
    const host = this.hosts.get(job.location)
    if (!host) return
    const sending = (async () => {
      // OpenCode deduplicates a synthetic message by ID, including after reload.
      await host.session.synthetic({ sessionID: job.sessionID, id: `msg_${job.id.slice(9).replaceAll("-", "")}`,
        description: `Web research ${job.status}`, resume: true,
        text: `Web research ${job.id} stopped (${job.status}). Read it with web_research_control using action "status". This does not start another search.` })
      job.notified = true
      await this.saveTerminal(job)
    })()
    this.notifying.set(job.id, sending)
    try { await sending } finally { this.notifying.delete(job.id) }
  }

  async maintain(location) {
    for (const job of this.unsaved.values()) {
      if (this.active.has(job.id) || this.notifying.has(job.id)) continue
      if (expired(job)) this.unsaved.delete(job.id)
      else await this.saveTerminal(job)
    }
    for (const entry of await readdir(this.root, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || !researchID.test(entry.name) || this.active.has(entry.name) || this.notifying.has(entry.name)) continue
      try {
        const job = await this.read(entry.name)
        if (job.status === "running") continue
        if (expired(job)) {
          await rm(join(this.root, entry.name), { recursive: true, force: true })
        } else if (location === undefined || job.location === location) {
          await this.deliver(job)
        }
      } catch { /* One unreadable checkpoint must not block the other jobs. */ }
    }
  }
}

function expired(job) {
  return job.status !== "running" && job.retentionDays > 0 && Date.now() - (job.endedAt || job.createdAt) >= job.retentionDays * day
}

export function bindResearch(host, root) {
  let service = registry.get(root)
  if (!service) {
    service = new ResearchService({ root })
    registry.set(root, service)
    const cleanup = setInterval(() => void service.maintain().catch(() => {}), 3_600_000)
    cleanup.unref()
  }
  const location = host.location.directory
  service.hosts.set(location, host)
  void service.maintain(location).catch(() => {})
  return { service, dispose() { if (service.hosts.get(location) === host) service.hosts.delete(location) } }
}
