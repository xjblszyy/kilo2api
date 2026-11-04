// Minimal MCP (streamable HTTP, JSON responses only) server exposing each turn's client tools.
// tools/call is never answered with a real result: the call is handed to the OpenAI client.
// A placeholder result is returned at once so the model step (which may contain several
// parallel calls) finishes normally; the bridge plugin refuses the follow-up step, so the
// placeholder never reaches the model.

const sanitize = (value) => value.replace(/[^a-zA-Z0-9_-]/g, "_")

export function validateTools(rid, tools) {
  const names = new Set()
  for (const tool of tools) {
    if (typeof tool.name !== "string" || !tool.name) throw new Error("invalid tool name")
    const name = sanitize(tool.name)
    if (`${rid}_${name}`.length > 64) throw new Error("prefixed tool name too long")
    if (names.has(name)) throw new Error("tool name sanitization collision")
    names.add(name)
  }
}

export function createMcp() {
  const turns = new Map()

  // rid is derived from the tool set, so identical tool sets (even from
  // different runtimes) share one registration, reference counted.
  function register(rid, tools) {
    validateTools(rid, tools)
    let turn = turns.get(rid)
    if (turn && JSON.stringify(turn.tools) !== JSON.stringify(tools)) throw new Error("MCP tool set id collision")
    if (!turn) { turn = { tools, refs: 0 }; turns.set(rid, turn) }
    turn.refs++
    let released = false
    return () => {
      if (released) return
      released = true
      if (--turn.refs === 0 && turns.get(rid) === turn) turns.delete(rid)
    }
  }

  async function handle(rid, message) {
    const turn = turns.get(rid)
    const reply = (result) => ({ jsonrpc: "2.0", id: message.id, result })
    switch (message.method) {
      case "initialize":
        return reply({
          protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "kilo2api-bridge", version: "0.1.0" },
        })
      case "ping":
        return reply({})
      case "tools/list":
        return reply({
          tools: (turn?.tools ?? []).map((tool) => ({
            name: sanitize(tool.name),
            description: tool.description ?? "",
            inputSchema: tool.parameters ?? { type: "object", properties: {} },
          })),
        })
      case "tools/call":
        return reply({ content: [{ type: "text", text: "deferred to client" }], isError: true })
      default:
        if (message.id === undefined) return
        return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `method not found: ${message.method}` } }
    }
  }

  return { register, handle }
}
