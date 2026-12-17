import https from "node:https"
import http from "node:http"
import { Readable } from "node:stream"

// Raw fetch runtimes impose different default header/body-idle timers. Own the
// transport instead: bound DNS/TCP/TLS establishment, not healthy research time.
export function transport(address, options = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(address)
    const request = (target.protocol === "https:" ? https : http).request(target, {
      method: options.method || "GET", headers: options.headers, signal: options.signal,
    }, response => {
      clearTimeout(connectTimer)
      const status = response.statusCode
      try {
        const noBody = [204, 205, 304].includes(status) || options.method === "HEAD"
        if (noBody) response.resume()
        resolve(new Response(noBody ? null : Readable.toWeb(response), { status, headers: response.headers }))
      } catch (error) {
        response.destroy()
        reject(error)
      }
    })
    const connectTimer = setTimeout(() => request.destroy(Object.assign(new Error("Connection establishment failed"), { code: "CONNECT_TIMEOUT" })), 30_000)
    connectTimer.unref?.()
    request.on("socket", socket => {
      const connected = () => clearTimeout(connectTimer)
      if (!socket.connecting) connected()
      else socket.once(target.protocol === "https:" ? "secureConnect" : "connect", connected)
      socket.setTimeout(0)
    })
    request.on("error", error => { clearTimeout(connectTimer); reject(error) })
    request.end(options.body)
  })
}

export const terminal = new Set(["completed", "failed", "incomplete", "cancelled"])
export function safeError(error, privateValues = []) {
  return Object.fromEntries(["code", "type", "param"].filter(key => typeof error?.[key] === "string"
    && /^[a-zA-Z0-9_.\[\]-]{1,100}$/.test(error[key])
    && !privateValues.some(value => value && error[key].includes(value))).map(key => [key, error[key]]))
}

export async function readHTTPError(response, privateValues) {
  if (!response.body) return
  if (![400, 404, 422].includes(response.status) || !response.headers.get("content-type")?.includes("json")) {
    await response.body.cancel().catch(() => {})
    return
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    void reader.cancel().catch(() => {})
  }, 1_000)
  let size = 0
  let text = ""
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (timedOut) return
      if (done) break
      size += value.byteLength
      if (size > 16_384) return
      text += decoder.decode(value, { stream: true })
    }
    const error = safeError(JSON.parse(text + decoder.decode()).error, privateValues)
    if (Object.keys(error).length) return error
  } catch { /* Provider error bodies are optional and may be malformed. */ }
  finally {
    clearTimeout(timer)
    await reader.cancel().catch(() => {})
  }
}

export function safeUsage(usage) {
  const isCount = value => Number.isSafeInteger(value) && value >= 0
  const counts = Object.fromEntries(["input_tokens", "output_tokens", "total_tokens"]
    .filter(key => isCount(usage?.[key])).map(key => [key, usage[key]]))
  const cached = usage?.input_tokens_details?.cached_tokens
  const reasoning = usage?.output_tokens_details?.reasoning_tokens
  if (isCount(cached)) counts.input_tokens_details = { cached_tokens: cached }
  if (isCount(reasoning)) counts.output_tokens_details = { reasoning_tokens: reasoning }
  if (Object.keys(counts).length) return counts
}

export function initialState() { return { output: [], text: {}, cursor: -1 } }

function mergePart(previous, part) {
  if (part?.type !== "output_text" || previous?.type !== "output_text") return part || previous
  const annotations = new Map()
  for (const annotation of [...(previous.annotations || []), ...(part.annotations || [])]) {
    if (!annotation) continue
    const key = annotation.type === "url_citation"
      ? JSON.stringify([annotation.type, annotation.url, annotation.start_index, annotation.end_index])
      : JSON.stringify(annotation)
    annotations.set(key, annotation)
  }
  return { ...part, text: part.text || previous.text || "", annotations: [...annotations.values()] }
}

function mergeItem(previous, item) {
  const merged = { ...previous, ...item }
  if (item.type === "web_search_call" && previous.action) {
    merged.action = { ...previous.action, ...item.action }
    if (Array.isArray(previous.action.sources)) {
      const sources = new Map(previous.action.sources.map(source => [source?.url, source]))
      for (const source of item.action?.sources || []) {
        sources.set(source?.url, { ...sources.get(source?.url), ...source })
      }
      merged.action.sources = [...sources.values()]
    }
  }
  if (item.type === "reasoning" && !item.encrypted_content && previous.encrypted_content) {
    merged.encrypted_content = previous.encrypted_content
  }
  if (item.type === "message" && previous.content && item.content) {
    const length = Math.max(previous.content.length, item.content.length)
    merged.content = Array.from({ length }, (_, index) => mergePart(previous.content[index], item.content[index]))
  }
  return merged
}

function terminalOutput(streamed, output) {
  if (!output.length) return streamed
  const streamedByID = new Map(streamed.filter(item => item.id).map(item => [item.id, item]))
  const merged = output.map(item => {
    const previous = streamedByID.get(item.id)
    if (!previous) return item
    return mergeItem(previous, item)
  })
  const terminalByID = new Map(merged.filter(item => item.id).map(item => [item.id, item]))
  if (streamed.every(item => terminalByID.has(item.id))) return merged
  // Compact terminal envelopes can omit some, rather than all, streamed items.
  return [...streamed.map(item => terminalByID.get(item.id) || item),
    ...merged.filter(item => !streamedByID.has(item.id))]
}

function streamKey(event) {
  return `${event.item_id || `index:${event.output_index || 0}`}:${event.content_index || 0}`
}

function outputWithText(state, base) {
  const output = structuredClone(base)
  const keys = new Set([...Object.keys(state.text), ...Object.keys(state.annotations || {})])
  for (const key of keys) {
    const separator = key.lastIndexOf(":")
    const id = key.slice(0, separator)
    const index = Number(key.slice(separator + 1))
    let item = id.startsWith("index:")
      ? output.find(item => item._key === id) || output[Number(id.slice(6))]
      : output.find(item => item.id === id)
    if (item && item.type !== "message") continue
    if (!item) {
      item = { type: "message", role: "assistant", ...(id.startsWith("index:") ? { _key: id } : { id }) }
      output.push(item)
    }
    item.content ||= []
    const previous = item.content[index]
    const streamed = state.text[key] || ""
    const text = previous?.text && !streamed.startsWith(previous.text) ? previous.text : streamed
    const part = { type: "output_text", text, annotations: Object.values(state.annotations?.[key] || {}).filter(Boolean) }
    item.content[index] = mergePart(previous, part)
  }
  return output
}

export function accumulate(state, event, privateValues) {
  if (!event || typeof event.type !== "string") throw new Error("Invalid event")
  const validPart = part => part && typeof part.type === "string" && (part.type !== "output_text" || (
    (part.text === undefined || typeof part.text === "string") &&
    (part.annotations === undefined || Array.isArray(part.annotations))))
  const validItem = item => item && typeof item.type === "string" &&
    (item.type !== "message" || item.content === undefined || (Array.isArray(item.content) && item.content.every(validPart))) &&
    (item.type !== "web_search_call" || item.action?.sources === undefined || Array.isArray(item.action.sources))
  if (event.item !== undefined && !validItem(event.item)) throw new Error("Invalid output item")
  if (event.response?.output !== undefined && (!Array.isArray(event.response.output) || !event.response.output.every(validItem))) {
    throw new Error("Invalid output items")
  }
  if (event.type === "response.content_part.done" && !validPart(event.part)) throw new Error("Invalid content part")
  if ((event.type === "response.output_text.delta" && typeof event.delta !== "string") ||
    (event.type === "response.output_text.done" && typeof event.text !== "string")) throw new Error("Invalid streamed text")
  // Bound array-backed positions before recording any part of the event.
  for (const key of ["output_index", "content_index", "annotation_index"]) {
    const value = event[key]
    if (value !== undefined && (!Number.isInteger(value) || value < 0 || value > 65_535)) {
      throw new Error(`Invalid event ${key}`)
    }
  }
  if (event.item_id !== undefined && typeof event.item_id !== "string") throw new Error("Invalid item ID")
  if (/keepalive|heartbeat/.test(event.type)) return false
  const sequence = event.sequence_number
  if (Number.isInteger(sequence) && sequence <= state.cursor) return false
  if (Number.isInteger(sequence)) state.cursor = sequence
  state.lastEvent = event.type
  state.responseID ||= event.response?.id
  if (event.response?.status) state.providerStatus = event.response.status
  if (typeof event.response?.background === "boolean") state.background = event.response.background
  if (Array.isArray(event.response?.output) && !terminal.has(event.response.status)) {
    for (const item of event.response.output) {
      const index = state.output.findIndex(previous => previous.id && previous.id === item.id)
      if (index < 0) state.output.push(item)
      else state.output[index] = mergeItem(state.output[index], item)
    }
  }
  if (event.item) {
    const key = event.item.id || `index:${event.output_index}`
    const i = state.output.findIndex(item => (item.id || item._key) === key)
    const item = { ...event.item, ...(!event.item.id ? { _key: key } : {}) }
    if (i === -1) state.output.push(item)
    else state.output[i] = mergeItem(state.output[i], item)
  }
  if (event.type === "response.output_text.delta") {
    const key = streamKey(event)
    state.text[key] = (state.text[key] || "") + (event.delta || "")
  }
  if (event.type === "response.output_text.done") {
    const key = streamKey(event)
    state.text[key] = event.text || ""
  }
  if (event.type === "response.content_part.done" && event.part?.type === "output_text") {
    const item = state.output.find(item => item.id === event.item_id)
    if (item) {
      const index = event.content_index || 0
      item.content ||= []
      item.content[index] = mergePart(item.content[index], event.part)
    }
  }
  if (event.type === "response.output_text.annotation.added" && event.annotation) {
    state.annotations ||= {}
    const key = streamKey(event)
    state.annotations[key] ||= {}
    state.annotations[key][event.annotation_index || 0] = event.annotation
  }
  if (event.response && terminal.has(event.response.status)) {
    const response = event.response
    const usage = safeUsage(response.usage)
    state.final = { id: response.id, status: response.status,
      output: outputWithText(state, terminalOutput(state.output, response.output || [])),
      ...(response.incomplete_details ? { incomplete_details: { reason: /^[\w.-]{1,100}$/.test(response.incomplete_details.reason) ? response.incomplete_details.reason : "provider_incomplete" } } : {}),
      ...(response.error ? { error: safeError(response.error, privateValues) } : {}),
      ...(usage ? { usage } : {}) }
    state.output = state.final.output
  }
  if (event.type === "error") {
    state.final = { status: "failed", output: state.output, error: safeError(event.error || event, privateValues) }
  }
  return true
}

export function snapshot(state, status = "interrupted", reason = "missing_completion_event") {
  if (state.final?.status === "completed") return state.final
  const output = outputWithText(state, state.final?.output || state.output)
  return state.final ? { ...state.final, output } : { id: state.responseID, status, output, incomplete_details: { reason } }
}

export async function consume(response, { signal, state, event: onEvent, activity = () => {}, forceSSE = false, privateValues }) {
  if (!forceSSE && !response.headers.get("content-type")?.includes("text/event-stream")) {
    const result = await response.json()
    const event = { type: `response.${result.status || "in_progress"}`, response: result }
    accumulate(state, event, privateValues); await onEvent(event)
    return
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  async function frame(text) {
    const data = text.split(/\r?\n/).filter(line => line.startsWith("data:"))
      .map(line => line.slice(5).replace(/^ /, "")).join("\n")
    if (!data || data === "[DONE]") return
    const event = JSON.parse(data)
    if (accumulate(state, event, privateValues)) await onEvent(event)
  }
  const abort = () => { void reader.cancel().catch(() => {}) }
  signal?.addEventListener("abort", abort, { once: true })
  try {
    while (!state.final) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      if (value?.length) activity()
      buffer += decoder.decode(value, { stream: !done })
      let match
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        await frame(buffer.slice(0, match.index))
        buffer = buffer.slice(match.index + match[0].length)
        if (state.final) break
      }
      if (state.final) break
      if (done) { if (buffer.trim()) await frame(buffer); break }
      if (buffer.length > 16_000_000) throw Object.assign(new Error("Malformed oversized SSE frame"), { code: "FRAME_TOO_LARGE" })
    }
  } finally {
    signal?.removeEventListener("abort", abort)
    await reader.cancel().catch(() => {})
  }
}
