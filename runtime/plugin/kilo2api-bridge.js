// kilo2api bridge plugin.
// This dedicated runtime requires control API context before each LLM call.
// Never fall back to the coding-agent prompt when context cannot be retrieved.

const base = process.env.KILO2API_CONTROL_URL
const token = process.env.KILO2API_INTERNAL_TOKEN

async function lookup(sessionID) {
  if (!sessionID) return
  if (!base || !token) throw new Error("bridge context unavailable")
  const res = await fetch(`${base}/internal/ctx/${sessionID}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(5000),
  }).catch(() => { throw new Error("bridge context unavailable") })
  if (!res.ok) throw new Error("bridge context unavailable")
  return res.json()
}

// Build Kilo MessageV2 objects from the neutral history the control API sends:
//   { role: "user", text }
//   { role: "assistant", text?, calls?: [{ id, name, input, output }] }
// The real user message Kilo created is used as a template so required fields stay valid.
function build(history, template) {
  const sessionID = template.info.sessionID
  const now = Date.now()
  return history.map((item, i) => {
    const messageID = `${template.info.id}_h${String(i).padStart(4, "0")}`
    const part = (n, extra) => ({ id: `${messageID}_p${n}`, sessionID, messageID, ...extra })
    // Images become Kilo file parts (user) or tool-result attachments; Kilo
    // forwards both to OpenAI models as image input.
    const file = (n, image, k) => part(n, { type: "file", mime: image.mime, url: image.url, filename: image.filename ?? `image-${k + 1}` })
    if (item.role === "user") {
      return {
        info: { ...template.info, id: messageID },
        parts: [
          part(0, { type: "text", text: item.text || (item.images?.length ? "(image)" : " ") }),
          ...(item.images ?? []).map((image, k) => file(`i${k}`, image, k)),
          // Kilo appends an <environment_details> block (container cwd /workspace,
          // timestamp) to user messages that lack one. It misleads clients' agents
          // about their working directory and changes every request's prefix, which
          // defeats prompt caching. This ignored placeholder suppresses it and is
          // never sent to the model.
          part("env", { type: "text", text: "<environment_details></environment_details>", synthetic: true, ignored: true }),
        ],
      }
    }
    const parts = []
    if (item.text) parts.push(part(0, { type: "text", text: item.text }))
    for (const [n, call] of (item.calls ?? []).entries()) {
      parts.push(
        part(n + 1, {
          type: "tool",
          callID: call.id,
          tool: call.name,
          state: {
            status: "completed",
            input: call.input ?? {},
            output: call.output ?? "",
            ...(call.images?.length ? { attachments: call.images.map((image, k) => file(`${n + 1}a${k}`, image, k)) } : {}),
            title: call.name,
            metadata: {},
            time: { start: now, end: now },
          },
        }),
      )
    }
    return {
      info: {
        id: messageID,
        sessionID,
        role: "assistant",
        parentID: template.info.id,
        // A provider/model that never matches the live model, so Kilo drops stale provider metadata.
        providerID: "kilo2api",
        modelID: "history",
        mode: "build",
        agent: "build",
        path: { cwd: "/workspace", root: "/workspace" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: now, completed: now },
        finish: call_finish(item),
      },
      parts,
    }
  })
}

function call_finish(item) {
  return item.calls?.length ? "tool-calls" : "stop"
}

export const Kilo2ApiBridge = async () => ({
  "experimental.chat.system.transform": async (input, output) => {
    const ctx = await lookup(input.sessionID)
    if (!ctx) return
    output.system.splice(0, output.system.length, ctx.instructions || "You are a helpful assistant.")
  },
  "experimental.chat.messages.transform": async (_input, output) => {
    const template = output.messages.find((m) => m.info.role === "user")
    if (!template) return
    // A bridge turn is exactly one model step. After a tool step Kilo would
    // continue with placeholder tool results; stop before any request is sent.
    if (output.messages.some((m) => m.info.role === "assistant"))
      throw new Error("kilo2api: turn complete; tool calls are executed by the client")
    const ctx = await lookup(template.info.sessionID)
    if (!ctx) return
    output.messages.splice(0, output.messages.length, ...build(ctx.history, template))
  },
  "chat.params": async (input, output) => {
    const ctx = await lookup(input.sessionID)
    if (!ctx) return
    output.options.parallelToolCalls = ctx.generation?.parallelToolCalls === true
    // Kilo's gateway provider reads OpenRouter-shaped options and maps
    // reasoning.effort to OpenAI's reasoning effort; reasoningEffort is ignored.
    if (ctx.generation?.reasoningEffort !== undefined)
      output.options.reasoning = { ...output.options.reasoning, effort: ctx.generation.reasoningEffort, ...(ctx.generation.reasoningEffort === "none" ? {} : { enabled: true }) }
    if (ctx.generation?.maxOutputTokens !== undefined) output.maxOutputTokens = ctx.generation.maxOutputTokens
  },
  // The gateway sets prompt_cache_key from the task id header (Kilo sends the
  // per-request session id); a stable per-conversation id lets caching hit.
  "chat.headers": async (input, output) => {
    const ctx = await lookup(input.sessionID)
    if (ctx?.cacheKey) output.headers["X-KILOCODE-TASKID"] = ctx.cacheKey
  },
})
