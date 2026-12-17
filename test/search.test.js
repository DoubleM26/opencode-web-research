import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { accumulate, consume, initialState, safeUsage, snapshot } from "../src/protocol.js"
import { domains, researchBody, searchRequest, searchResult } from "../src/search.js"

const args = { query: "Research this", model: "gpt-6.1-sol" }
const search = { id: "ws1", type: "web_search_call", status: "completed",
  action: { type: "search", queries: ["fixture"], sources: [{ url: "https://example.org/a", title: "A" }] } }
const message = (text, annotations = []) => ({ id: "msg1", type: "message", content: [{ type: "output_text", text, annotations }] })
const citation = (url, start_index, end_index) => ({ type: "url_citation", url, start_index, end_index })
const final = (text, annotations) => ({ id: "resp_fixture", status: "completed", output: [structuredClone(search), message(text, annotations)] })
const event = (type, values = {}, n) => ({ type, ...values, ...(n === undefined ? {} : { sequence_number: n }) })
const encode = (value, ending = "\n\n") => `data: ${JSON.stringify(value)}${ending}`

test("profiles use the routed model and distinct reasoning and search controls", () => {
  const quick = searchRequest({ ...args, model: "gpt-6-luna", depth: "quick" })
  const standard = searchRequest(args)
  const deep = searchRequest({ ...args, model: "proxy/gpt-6.3-astra", depth: "deep" })
  assert.equal(quick.body.model, "gpt-6-luna")
  assert.equal(standard.depth, "standard")
  assert.equal(deep.body.model, "proxy/gpt-6.3-astra")
  for (const [request, effort] of [[quick, "low"], [standard, "medium"], [deep, "high"]]) {
    assert.equal(request.body.reasoning.effort, effort)
    assert.equal(request.body.tools[0].search_context_size, effort)
    assert.equal(request.body.tool_choice, "required")
    assert.equal(request.preset.timeout, undefined)
  }
  assert.ok(quick.body.max_tool_calls > 1)
  assert.match(quick.body.instructions, /short, cited answer/)
  assert.equal(quick.body.tools[0].return_token_budget, undefined)
  assert.equal(standard.body.tools[0].return_token_budget, undefined)
  assert.equal(deep.body.tools[0].return_token_budget, "unlimited")
  for (const request of [standard, deep]) {
    assert.equal(request.body.max_tool_calls, undefined)
    assert.equal(request.body.max_output_tokens, undefined)
  }
  assert.throws(() => searchRequest({ query: args.query }), /validated research model/)
  assert.throws(() => searchRequest({ ...args, model: "model\n" }), /validated research model/)
  assert.throws(() => searchRequest({ ...args, depth: "__proto__" }), /depth must be/)
})

test("OAuth normalizes user text and replays typed reasoning, assistant messages and web actions", () => {
  const quick = searchRequest({ ...args, depth: "quick" }).body
  const history = [{ role: "user", content: "first" },
    { type: "reasoning", encrypted_content: "opaque" },
    { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "answer" }] },
    search,
    { role: "user", content: [{ type: "input_text", text: "follow-up" }] }]
  const body = { ...quick, input: history, max_output_tokens: 2_000, store: true, stream: false, include: [] }
  const credential = randomUUID()
  for (const format of ["chatgpt", "siwc", "api"]) {
    const request = researchBody(body, { format, apiKey: credential })
    assert.equal(request.store, false)
    assert.equal(request.stream, true)
    assert.deepEqual(request.include, ["reasoning.encrypted_content"])
    assert.equal(request.max_tool_calls, format === "api" ? quick.max_tool_calls : undefined)
    assert.equal(request.max_output_tokens, format === "api" ? 2_000 : undefined)
    assert.deepEqual(request.input.slice(1), history.slice(1))
    assert.deepEqual(request.input[0].content, format === "api" ? "first" : [{ type: "input_text", text: "first" }])
    assert.ok(!JSON.stringify(request).includes(credential))
  }
  assert.deepEqual(researchBody(quick, { format: "siwc" }).input,
    [{ role: "user", content: [{ type: "input_text", text: args.query }] }])
  assert.equal(researchBody(quick, { format: "api" }).input, args.query)
  assert.equal(history[0].content, "first")
  assert.equal(body.store, true)
})

test("SIWC omits unsupported Responses fields without weakening web search controls", () => {
  const unsupported = { background: true, conversation: "id", max_tool_calls: 4, max_output_tokens: 1000,
    metadata: {}, moderation: {}, multi_agent: true, previous_response_id: "resp", prompt: {},
    prompt_cache_retention: "24h", safety_identifier: "id", temperature: 1, top_logprobs: 1, top_p: 1, truncation: "auto", user: "id" }
  const { body } = searchRequest({ ...args, depth: "deep", blocked_domains: ["sub.example.org"], live_access: false })
  const request = researchBody({ ...body, ...unsupported }, { format: "siwc" })
  for (const key of Object.keys(unsupported)) assert.ok(!Object.hasOwn(request, key), key)
  assert.deepEqual(request.tools, body.tools)
  assert.equal(request.tool_choice, "required")
  assert.deepEqual(request.include, body.include)
})

test("domain validation is strict and preserves IDN, unique domains, and subdomain exclusions", () => {
  assert.deepEqual(domains([" EXAMPLE.ORG.", "example.org", "bücher.de"]), ["example.org", "xn--bcher-kva.de"])
  for (const invalid of ["https://example.org", "example.org/a", "example.org:80", "www.*.org", "example.-org", "example.org?x", "example%2eorg"]) {
    assert.throws(() => domains([invalid]), /require hostnames/, invalid)
  }
  assert.throws(() => searchRequest({ ...args, allowed_domains: ["docs.example.org"], blocked_domains: ["example.org"] }), /both allowed and blocked/)
  assert.throws(() => searchRequest({ ...args, location: { timezone: "bad/timezone" } }), /IANA timezone/)
  const request = searchRequest({ ...args, allowed_domains: ["example.org"], blocked_domains: ["ads.example.org"],
    live_access: false, location: { city: "London", country: "GB", timezone: "Europe/London" } })
  assert.equal(request.body.tools[0].external_web_access, false)
  assert.equal(request.body.tools[0].user_location.type, "approximate")
  assert.equal(searchResult(final("Proof"), request).status, "completed")

  const violation = final("Proof [1]", [citation("https://ads.example.org./source", 6, 9)])
  violation.output.splice(1, 0, { type: "web_search_call", status: "completed", action: { type: "open_page", url: "https://example.org.evil.test/" } })
  assert.equal(searchResult(violation, request).status, "incomplete")
  assert.match(searchResult(violation, request).warnings.join("\n"), /example\.org\.evil\.test, ads\.example\.org/)
  const unsafe = final("Proof")
  unsafe.output[0].action.sources = [{ url: "https://user:fixture-secret@example.org/" }]
  const result = searchResult(unsafe, request, { full: true })
  assert.equal(result.status, "incomplete")
  assert.doesNotMatch(JSON.stringify(result), /fixture-secret/)
})

test("only a completed search action with a synthesis can mark research completed", () => {
  const request = searchRequest(args)
  for (const action of ["open_page", "find_in_page", undefined]) {
    const result = final("Unverified answer")
    result.output[0].action.type = action
    const report = searchResult(result, request)
    assert.equal(report.status, "incomplete")
    assert.ok(report.warnings.some(warning => warning.startsWith("No completed web search")))
  }
  const noAnswer = searchResult({ status: "completed", output: [search] }, request)
  assert.equal(noAnswer.status, "incomplete")
  assert.ok(noAnswer.warnings.some(warning => warning.startsWith("No final synthesis")))
  const noQueries = final("Answer")
  delete noQueries.output[0].action.queries
  assert.equal(searchResult(noQueries, request).status, "completed")
})

test("compact views retain every citation, warnings and source count; full views retain all actions and sources", () => {
  const request = searchRequest({ ...args, depth: "quick" })
  const text = `Early answer [a].\n\n${"X".repeat(8_000)} Later citation [z].`
  const result = final(text, [citation("https://example.org/a?utm_source=test", 13, 16),
    citation("https://example.org/z(1)", text.length - 4, text.length - 1), citation("https://example.org/no-offsets")])
  result.output[0].action.sources.push(...Array.from({ length: 600 }, (_, i) => ({
    url: `https://example.org/${i}`, title: "T".repeat(300),
  })))
  result.output.splice(1, 0, { type: "web_search_call", status: "completed", action: { type: "find_in_page", url: "https://example.org/other", pattern: "clue" } })
  const compact = searchResult(result, request)
  const full = searchResult(result, request, { full: true })
  assert.equal(compact.status, "completed")
  assert.equal(full.sources.length, 604)
  assert.equal(full.sources[1].title.length, 300)
  assert.equal(compact.research.retrieved_sources, full.sources.length)
  assert.deepEqual(compact.sources.map(source => source.url), ["https://example.org/a", "https://example.org/z(1)", "https://example.org/no-offsets"])
  assert.match(compact.answer, /Early answer \[1\]\(https:\/\/example\.org\/a\)\./)
  assert.match(compact.answer, /Sources: \[603\]\(https:\/\/example\.org\/z%281%29\) \[604\]\(https:\/\/example\.org\/no-offsets\)/)
  assert.match(full.answer, /Later citation \[603\]\(https:\/\/example\.org\/z%281%29\)/)
  assert.ok(compact.answer.length < full.answer.length)
  assert.ok(compact.warnings.some(warning => warning.startsWith("Tool view shortened")))
  assert.deepEqual(compact.searches, [])
  assert.deepEqual(full.searches, [{ type: "search", status: "completed", queries: ["fixture"] },
    { type: "find_in_page", status: "completed", url: "https://example.org/other", pattern: "clue" }])
})

test("a link crossing the compact answer bound stays intact", () => {
  const request = searchRequest({ ...args, depth: "quick" })
  const text = "X".repeat(request.preset.answerLimit - 16) + " [official source](https://example.org/a_(balanced))"
  assert.equal(searchResult(final(text), request).answer, text)
  const reference = `Read [the source][ref].\n\n${"X".repeat(8_000)}\n\n[ref]: https://example.org/a`
  assert.equal(searchResult(final(reference), request).answer, "Read [the source][ref].\n\n[ref]: https://example.org/a")
})

test("a cited page explicitly requested by name can be verified without a search query", () => {
  const result = final("Answer from the official page.", [citation("https://example.org/guide.html#proof")])
  result.output[0].action = { type: "open_page", url: "https://example.org/guide.html" }
  const request = searchRequest({ ...args, query: "Verify the result in (example.org/guide.html)." })
  const report = searchResult(result, request)
  assert.equal(report.status, "completed")
  assert.ok(report.warnings.some(warning => warning.includes("without running a search query")))
  assert.equal(searchResult(result, searchRequest({ ...args, query: "Read example.org/another.html." })).status, "incomplete")
  result.output[1].content[0].annotations[0].url = "https://elsewhere.example.org/guide.html"
  assert.equal(searchResult(result, request).status, "incomplete")
})

test("page-only research verifies each requested URL, including roots and balanced paths", () => {
  const root = "https://example.org/"
  const guide = "https://example.org/Guide_(API)"
  const query = `Compare <${root}> with [the guide](${guide}).`
  const result = final("Answer from the official pages.", [citation(root), citation(guide)])
  result.output[0].action = { type: "open_page", url: root }
  const request = searchRequest({ ...args, query })
  assert.equal(searchResult(result, request).status, "incomplete")
  result.output.push({ type: "web_search_call", status: "completed", action: { type: "open_page", url: guide } })
  assert.equal(searchResult(result, request).status, "completed")
  assert.equal(searchResult(result, searchRequest({ ...args, query: "Read example.org and Guide_(API)" })).status, "incomplete")
})

test("page-only research distinguishes explicitly requested schemes and hosts", () => {
  const canonical = "https://example.org/a"
  for (const other of ["http://example.org/a", "https://www.example.org/a"]) {
    const result = final("Answer from the official pages.", [citation(canonical)])
    result.output[0].action = { type: "open_page", url: canonical }
    const request = searchRequest({ ...args, query: `Compare ${canonical} with ${other}.` })
    const followUp = { ...request, followUp: true, body: { ...request.body, input: [
      { role: "user", content: "What is documented at https://example.org/earlier?" },
      { role: "user", content: request.body.input },
    ] } }
    assert.equal(searchResult(result, request).status, "incomplete")
    assert.equal(searchResult(result, followUp).status, "incomplete")
    result.output.push({ type: "web_search_call", status: "completed", action: { type: "open_page", url: other } })
    assert.equal(searchResult(result, request).status, "incomplete")
    assert.equal(searchResult(result, followUp).status, "incomplete")
    result.output[1].content[0].annotations.push(citation(other))
    assert.equal(searchResult(result, request).status, "completed")
    assert.equal(searchResult(result, followUp).status, "completed")
  }
})

test("SSE handles split CRLF, EOF tail, heartbeat cursor and duplicate replay", async () => {
  const state = initialState()
  const text = [encode(event("response.created", { response: { id: "resp_fixture", status: "in_progress" } }, 0), "\r\n\r\n"),
    encode(event("keepalive", {}, 900)), encode(event("response.output_text.delta", { delta: "hello" }, 1)),
    encode(event("response.output_text.delta", { delta: "hello" }, 1)),
    encode(event("response.completed", { response: final("final") }, 2), "")].join("")
  const chunks = [...new TextEncoder().encode(text)]
  await consume(new Response(new ReadableStream({ pull(controller) {
    if (chunks.length) controller.enqueue(new Uint8Array([chunks.shift()]))
    else controller.close()
  } }), { headers: { "content-type": "text/event-stream" } }), { state, event: async () => {} })
  assert.equal(state.cursor, 2)
  assert.equal(state.text["index:0:0"], "hello")
  assert.equal(snapshot(state).output[1].content[0].text, "final")
})

test("compact terminal SSE envelopes keep streamed evidence and sanitized usage and finish without EOF", async () => {
  const state = initialState()
  const reasoning = { id: "r1", type: "reasoning", encrypted_content: "opaque" }
  const credential = randomUUID()
  const usage = { input_tokens: 30, output_tokens: 20, total_tokens: 50,
    input_tokens_details: { cached_tokens: 0, secret: credential }, output_tokens_details: { reasoning_tokens: 3 },
    api_key: credential }
  const response = { ...final("done"), output: [message("done")], usage }
  const events = [event("response.output_item.done", { item: reasoning }), event("response.output_item.done", { item: search }),
    event("response.completed", { response })]
  let cancelled = false
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(events.map(entry => encode(entry)).join(""))) },
    cancel() { cancelled = true } })
  await consume(new Response(stream), { state, event: async () => {}, forceSSE: true })
  assert.ok(cancelled)
  assert.deepEqual(snapshot(state).output, [reasoning, search, message("done")])
  assert.deepEqual(snapshot(state).usage, safeUsage(usage))
  assert.ok(!JSON.stringify(state).includes(credential))
  const report = searchResult(snapshot(state), searchRequest(args))
  assert.equal(report.status, "completed")
  assert.deepEqual(report.usage, { input_tokens: 30, output_tokens: 20, total_tokens: 50, cached_input_tokens: 0, reasoning_tokens: 3 })
  assert.doesNotMatch(JSON.stringify(report), /opaque/)
  assert.ok(!JSON.stringify(report).includes(credential))
})

test("the JSON fallback preserves provided usage and does not invent missing counters", async () => {
  const state = initialState()
  const response = { ...final("done"), status: "incomplete", incomplete_details: { reason: "max_output_tokens" },
    usage: { output_tokens: 0, input_tokens: "30", total_tokens: -1, output_tokens_details: { reasoning_tokens: null } } }
  await consume(Response.json(response), { state, event: async () => {} })
  assert.deepEqual(snapshot(state).usage, { output_tokens: 0 })
  assert.deepEqual(searchResult(snapshot(state), searchRequest(args)).usage, { output_tokens: 0 })
  assert.equal(searchResult(final("done"), searchRequest(args)).usage, undefined)
})

test("partial text annotations survive a failed terminal envelope", () => {
  const state = initialState()
  accumulate(state, event("response.output_text.delta", { item_id: "msg", delta: "Fact [1]" }, 0))
  accumulate(state, event("response.output_text.annotation.added", { item_id: "msg", annotation_index: 0,
    annotation: citation("https://example.org/a", 5, 8) }, 1))
  accumulate(state, event("response.failed", { response: { status: "failed", output: [], error: { code: "server_error", message: "fixture-secret" } } }, 2))
  const result = searchResult(snapshot(state), searchRequest(args))
  assert.equal(result.answer, "Fact [1](https://example.org/a)")
  assert.deepEqual(result.provider_error, { code: "server_error" })
  assert.doesNotMatch(JSON.stringify(state), /fixture-secret/)
})

test("terminal envelopes preserve annotations already streamed on the final message", () => {
  const state = initialState()
  const annotation = citation("https://example.org/a", 5, 8)
  accumulate(state, event("response.output_text.delta", { item_id: message("").id, delta: "Fact [1]" }))
  accumulate(state, event("response.output_text.annotation.added", { item_id: message("").id, annotation }))
  accumulate(state, event("response.completed", { response: final("Fact [1]") }))
  const result = searchResult(snapshot(state), searchRequest(args))
  assert.equal(result.answer, "Fact [1](https://example.org/a)")
  assert.equal(result.sources.length, 1)
})

test("empty terminal fields cannot hide streamed sources or erase encrypted reasoning", () => {
  const state = initialState()
  const reasoning = { type: "reasoning", id: "r1", encrypted_content: "opaque" }
  const searched = { ...search, action: { ...search.action, sources: [{ url: "https://blocked.example.org/" }] } }
  accumulate(state, event("response.output_item.done", { item: reasoning }))
  accumulate(state, event("response.output_item.done", { item: searched }))
  accumulate(state, event("response.completed", { response: {
    status: "completed", output: [
      { ...reasoning, encrypted_content: null },
      { ...searched, action: { ...search.action, sources: [] } },
      message("A synthesis"),
    ],
  } }))
  const result = snapshot(state)
  assert.equal(result.output[0].encrypted_content, "opaque")
  const report = searchResult(result, searchRequest({ ...args, blocked_domains: ["blocked.example.org"] }))
  assert.equal(report.status, "incomplete")
  assert.match(report.warnings.join(" "), /blocked\.example\.org/)
})

test("commentary does not satisfy synthesis or suppress newer interrupted content", () => {
  const commentary = { ...message("I will search now"), id: "intro", phase: "commentary" }
  const request = searchRequest(args)
  assert.equal(searchResult({ status: "completed", output: [commentary, search] }, request).status, "incomplete")
  const state = initialState()
  accumulate(state, event("response.output_item.done", { item: commentary }))
  accumulate(state, event("response.output_text.delta", { item_id: "answer", delta: "First finding" }))
  const result = searchResult(snapshot(state), request)
  assert.equal(result.answer, "First finding")
  assert.equal(result.status, "interrupted")
})

test("a follow-up can complete by checking an existing page without a new search", () => {
  const response = final("Verified on the same page")
  response.output[0].action = { type: "find_in_page", url: "https://example.org/docs" }
  const request = searchRequest(args)
  assert.equal(searchResult(response, request).status, "incomplete")
  const result = searchResult(response, { ...request, followUp: true })
  assert.equal(result.status, "completed")
  assert.match(result.warnings.join(" "), /without running a new web search/)
})

test("an oversized answer and citation list are bounded in the tool view", () => {
  const text = `See [source](https://example.org/private-note).\n\n\`\`\`text\n${"x".repeat(100_000)}\n\`\`\``
  const request = searchRequest({ ...args, depth: "quick" })
  const response = final(text, Array.from({ length: 300 }, (_, i) => citation(`https://example.org/${i}?long=${"a".repeat(120)}`)))
  const compact = searchResult(response, request)
  assert.ok(JSON.stringify(compact).length < 15_000)
  assert.ok(compact.sources.length < 300)
  assert.equal(searchResult(response, request, { full: true }).sources.filter(source => source.cited).length, 300)
})
