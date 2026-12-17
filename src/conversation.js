// Replay the actual Responses items, not a summary of an earlier investigation.
// Keep encrypted reasoning, assistant phase, annotations and hosted search items.
export function replayItems(items) {
  return items.map(item => {
    if (!["message", "reasoning", "web_search_call"].includes(item.type)) {
      throw new Error(`Cannot safely replay research item type: ${item.type}`)
    }
    const { created_by, _key, parsed_arguments, ...copy } = structuredClone(item)
    if (Array.isArray(copy.content)) copy.content = copy.content.map(part => {
      const { parsed, ...content } = part
      return content
    })
    return copy
  })
}

export function continueRequest(parent, args, makeRequest) {
  if (parent.status !== "completed" || parent.state.final?.status !== "completed") {
    throw new Error("A dialogue follow-up requires a completed research turn; wait for the running turn or inspect its interrupted materials first")
  }
  const tool = parent.request.body.tools.find(tool => tool.type === "web_search")
  const request = makeRequest({ depth: parent.request.depth,
    allowed_domains: tool.filters?.allowed_domains, blocked_domains: tool.filters?.blocked_domains,
    location: tool.user_location && Object.fromEntries(Object.entries(tool.user_location).filter(([key]) => key !== "type")),
    live_access: tool.external_web_access, ...args })
  const input = parent.request.body.input
  request.body.input = [
    ...(Array.isArray(input) ? structuredClone(input) : [{ role: "user", content: input }]),
    ...replayItems(parent.state.final.output),
    { role: "user", content: request.body.input },
  ]
  request.followUp = true
  return request
}
