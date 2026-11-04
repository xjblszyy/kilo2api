import { PROVIDER, toRuntimeModel } from "./provider.mjs"
// One client request = one Kilo turn.
//
// Neutral conversation format shared by the OpenAI adapters:
//   history: [{ role: "user", text } | { role: "assistant", text?, calls?: [{ id, name, arguments, output }] }]
//   tools:   [{ name, description, parameters }]
// runTurn yields neutral events:
//   { type: "text", delta } | { type: "tool_call", id, name, arguments } |
//   { type: "done", finish: "stop" | "tool_calls", usage } | { type: "error", status, code, message }

import { createHash } from "node:crypto"
import { validateTools } from "./mcp.mjs"

const sanitize = (value) => value.replace(/[^a-zA-Z0-9_-]/g, "_")
const MAX_TRANSIENT_RETRIES = 2

export function createBridge({ kilo, contexts, mcp, controlURL, internalToken, timeoutMs = 300_000, cleanupTimeoutMs = 1000, maxQueueBytes = 4 * 1024 * 1024, mcpIdleMs = 10 * 60_000 }) {
  if (![timeoutMs, cleanupTimeoutMs].every((value) => Number.isFinite(value) && value > 0))
    throw new RangeError("invalid bridge timeout")
  if (!Number.isSafeInteger(maxQueueBytes) || maxQueueBytes <= 0) throw new RangeError("invalid event queue limit")

  // Prompt caching needs a byte-identical prefix, and tool definitions are part
  // of it. Tool names carry the MCP server id, so that id is derived from the
  // tool set: the same tools always get the same names. Turns with the same
  // tool set share one Kilo MCP connection, kept for a while after the last use.
  const servers = new Map()
  const closing = new Map()
  async function acquireServer(rid, tools, call) {
    let entry = servers.get(rid)
    if (!entry) {
      entry = { refs: 0, release: mcp.register(rid, tools) }
      servers.set(rid, entry)
    }
    entry.refs++
    clearTimeout(entry.idle)
    entry.connected ??= (async () => {
      await closing.get(rid) // a previous disconnect of this id must finish first
      const status = await call("POST", "/mcp", {
        name: rid,
        config: { type: "remote", url: `${controlURL}/mcp/${rid}`, headers: { authorization: `Bearer ${internalToken}` }, oauth: false, timeout: timeoutMs },
      })
      if (status?.[rid]?.status !== "connected") throw new Error("bridge MCP not connected")
    })()
    try { await entry.connected }
    catch (err) { entry.connected = undefined; releaseServer(rid); throw err }
  }
  function releaseServer(rid) {
    const entry = servers.get(rid)
    if (!entry || --entry.refs > 0) return
    const close = () => {
      if (entry.refs > 0 || servers.get(rid) !== entry) return
      servers.delete(rid)
      entry.release()
      if (!entry.connected) return
      const pending = kilo.call("POST", `/mcp/${rid}/disconnect`, undefined, { timeoutMs: cleanupTimeoutMs }).catch(() => {})
        .finally(() => { if (closing.get(rid) === pending) closing.delete(rid) })
      closing.set(rid, pending)
    }
    if (mcpIdleMs === 0) return close()
    entry.idle = setTimeout(close, mcpIdleMs)
    entry.idle.unref?.()
  }

  async function* runTurn(turn, { signal } = {}) {
    const controller = new AbortController()
    const abort = () => controller.abort(new DOMException("turn cancelled", signal?.reason?.name === "TimeoutError" ? "TimeoutError" : "AbortError"))
    signal?.addEventListener("abort", abort, { once: true })
    if (signal?.aborted) abort()
    const timer = setTimeout(() => controller.abort(new DOMException("turn timed out", "TimeoutError")), timeoutMs)
    const options = { signal: controller.signal, timeoutMs }
    const call = (method, path, body) => bounded(() => kilo.call(method, path, body, options), controller.signal)
    const rid = "t" + createHash("sha256").update(JSON.stringify(turn.tools)).digest("hex").slice(0, 6)
    const toKilo = new Map()
    const toClient = new Map()
    const queue = []
    let queueBytes = 0
    let wake
    const push = (event) => {
      if (controller.signal.aborted) return
      const bytes = Buffer.byteLength(JSON.stringify(event))
      if (queueBytes + bytes > maxQueueBytes) {
        controller.abort(Object.assign(new Error("event queue limit exceeded"), { name: "BufferOverflowError" }))
        wake?.()
        return
      }
      queueBytes += bytes
      queue.push({ event, bytes })
      wake?.()
    }

    let sessionID
    let stop = () => {}
    let release = () => {}
    try {
      if (controller.signal.aborted) throw controller.signal.reason
      validateTools(rid, turn.tools)
      for (const tool of turn.tools) {
        const kiloName = `${rid}_${sanitize(tool.name)}`
        toKilo.set(tool.name, kiloName)
        toClient.set(kiloName, tool.name)
      }
      if (turn.tools.length) {
        try { await acquireServer(rid, turn.tools, call) }
        catch (err) {
          if (controller.signal.aborted) throw controller.signal.reason
          yield { type: "error", status: 502, code: "runtime_protocol_error", message: "bridge MCP not connected" }
          return
        }
        release = () => releaseServer(rid)
      }

      const session = await call("POST", "/session", {
        title: `kilo2api ${rid}`,
        permission: [
          { permission: "*", pattern: "*", action: "deny" },
          ...(turn.tools.length ? [{ permission: `${rid}_*`, pattern: "*", action: "allow" }] : []),
        ],
      })
      sessionID = session.id

      contexts.set(sessionID, {
        // Kilo's gateway derives prompt_cache_key from the task id header, so a
        // stable per-conversation value is what lets upstream prompt caching hit.
        cacheKey: turn.conversationID ?? "k2a-" + createHash("sha256").update(JSON.stringify([turn.model, turn.instructions, turn.tools])).digest("hex").slice(0, 32),
        instructions: turn.instructions,
        generation: turn.generation,
        conversationID: turn.conversationID,
        history: turn.history.map((item) =>
          item.role !== "assistant"
            ? item
            : {
                ...item,
                calls: item.calls?.map((call) => ({
                  id: call.id,
                  name: toKilo.get(call.name) ?? `${rid}_${sanitize(call.name)}`,
                  input: parseArguments(call.arguments),
                  output: call.output ?? "",
                  ...(call.images?.length ? { images: call.images } : {}),
                })),
              },
        ),
      })

      stop = kilo.listen(sessionID, translate(push, toClient))
      await bounded(() => kilo.start({ signal: controller.signal }), controller.signal)
      await call("POST", `/session/${sessionID}/prompt_async`, {
        model: { providerID: PROVIDER, modelID: toRuntimeModel(turn.model) },
        // Placeholder only: the bridge plugin replaces the whole history before the LLM call.
        parts: [{ type: "text", text: "(kilo2api)" }],
      })

      for (;;) {
        if (controller.signal.aborted) throw controller.signal.reason
        while (queue.length) {
          if (controller.signal.aborted) throw controller.signal.reason
          const { event, bytes } = queue.shift()
          queueBytes -= bytes
          yield event
          if (event.type === "done" || event.type === "error") return
        }
        try {
          await bounded(() => new Promise((resolve) => {
            wake = resolve
            if (queue.length) resolve()
          }), controller.signal)
        } finally {
          wake = undefined
        }
      }
    } catch (err) {
      const reason = controller.signal.aborted ? controller.signal.reason : err
      if (reason?.name === "BufferOverflowError")
        yield { type: "error", status: 502, code: "upstream_buffer_overflow", message: "client consumption exceeded event buffer limit" }
      else if (reason?.name === "TimeoutError")
        yield { type: "error", status: 504, code: "upstream_timeout", message: "turn timed out" }
      else if (reason?.name === "AbortError")
        yield { type: "error", status: 499, code: "request_aborted", message: "turn cancelled" }
      else
        yield { type: "error", status: 502, code: "runtime_protocol_error", message: "Kilo turn failed" }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
      controller.abort()
      stop()
      // Never unblock deferred MCP calls while the runtime can still advance the turn.
      const stepTimeoutMs = cleanupTimeoutMs / Math.max(1, sessionID ? 2 : 0)
      const clean = async (method, path) => {
        const cleanup = new AbortController()
        const cleanupTimer = setTimeout(() => cleanup.abort(), stepTimeoutMs)
        try {
          await bounded(
            () => kilo.call(method, path, undefined, { signal: cleanup.signal, timeoutMs: stepTimeoutMs }),
            cleanup.signal,
          )
        } catch {
          // Cleanup is best effort, with a reserved budget for each later step.
        } finally {
          clearTimeout(cleanupTimer)
          cleanup.abort()
        }
      }
      if (sessionID) await clean("POST", `/session/${sessionID}/abort`)
      release()
      if (sessionID) {
        contexts.delete(sessionID)
        await clean("DELETE", `/session/${sessionID}`)
      }
    }
  }

  return { runTurn }
}

// Also bound injected dependencies which do not cooperate with AbortSignal.
function bounded(operation, signal) {
  let abort
  return new Promise((resolve, reject) => {
    abort = () => reject(signal.reason)
    if (signal.aborted) return abort()
    signal.addEventListener("abort", abort, { once: true })
    Promise.resolve().then(() => {
      if (signal.aborted) throw signal.reason
      return operation()
    }).then(resolve, reject)
  }).finally(() => signal.removeEventListener("abort", abort))
}

function parseArguments(value) {
  if (value && typeof value === "object") return value
  try {
    return JSON.parse(value || "{}")
  } catch {
    return { _raw: String(value) }
  }
}

// Map Kilo session events for one session onto neutral events.
function translate(push, toClient) {
  const userMessages = new Set()
  const partTypes = new Map()
  const emitted = new Map()
  const calls = new Set()
  let finished = false

  const finish = (event) => {
    if (finished) return
    finished = true
    push(event)
  }

  const emitText = (partID, text) => {
    const sent = emitted.get(partID) ?? 0
    if (text.length > sent) {
      push({ type: "text", delta: text.slice(sent) })
      emitted.set(partID, text.length)
    }
  }

  return (event) => {
    if (finished) return
    const p = event.properties ?? {}
    switch (event.type) {
      case "message.updated": {
        const info = p.info
        if (info.role === "user") {
          userMessages.add(info.id)
          return
        }
        if (info.error) return finish(errorEvent(info.error))
        // The step that emitted tool calls is complete: every call of the step has
        // been seen, and Kilo reports the step's usage here.
        if (info.time?.completed && info.finish === "tool-calls") {
          if (!calls.size) return finish({ type: "error", status: 502, code: "runtime_protocol_error", message: "tool step finished without tool calls" })
          return finish({ type: "done", finish: "tool_calls", usage: info.tokens })
        }
        if (info.time?.completed && info.finish && info.finish !== "tool-calls") {
          const mapped = { stop: "stop", "end-turn": "stop", length: "length", "content-filter": "content_filter" }[info.finish]
          if (!mapped) return finish({ type: "error", status: 502, code: "runtime_protocol_error", message: "unsupported runtime finish reason" })
          return finish({ type: "done", finish: mapped, usage: info.tokens })
        }
        return
      }
      case "message.part.delta": {
        if (userMessages.has(p.messageID) || p.field !== "text") return
        if (partTypes.get(p.partID) !== "text") return
        push({ type: "text", delta: p.delta })
        emitted.set(p.partID, (emitted.get(p.partID) ?? 0) + p.delta.length)
        return
      }
      case "message.part.updated": {
        const part = p.part
        if (userMessages.has(part.messageID)) return
        partTypes.set(part.id, part.type)
        if (part.type === "text" && typeof part.text === "string") return emitText(part.id, part.text)
        if (part.type !== "tool" || calls.has(part.callID)) return
        if (part.state?.status === "pending") return
        const name = toClient.get(part.tool)
        if (!name) return finish({ type: "error", status: 502, code: "runtime_protocol_error", message: "model called an unknown tool" })
        calls.add(part.callID)
        // Several calls may follow in the same step; the turn ends on the step's finish.
        return push({ type: "tool_call", id: part.callID, name, arguments: JSON.stringify(part.state?.input ?? {}) })
      }
      case "session.status": {
        if (p.status?.type !== "retry") return
        // Kilo retries silently with growing backoff. Quota errors will not recover within a
        // request, so fail fast; let transient errors (overload, resets) retry a couple of times.
        const limited = /usage limit|rate limit|too many/i.test(p.status.message ?? "")
        if (!limited && p.status.attempt <= MAX_TRANSIENT_RETRIES) return
        return finish({
          type: "error",
          status: limited ? 429 : 502,
          code: limited ? "upstream_rate_limited" : "upstream_connection_failed",
          message: limited ? "upstream rate or usage limit reached" : "upstream retry limit reached",
        })
      }
      case "session.error":
        return finish(errorEvent(p.error))
      case "session.idle":
        return finish({ type: "error", status: 502, code: "upstream_stream_interrupted", message: "runtime became idle without a terminal generation event" })
    }
  }
}

function errorEvent(error) {
  const status = error?.data?.statusCode
  // Pass the upstream reason through (bounded, single line) so client errors
  // such as an unsupported parameter are diagnosable; it carries no credentials.
  const detail = typeof error?.data?.message === "string" ? error.data.message.replace(/\s+/g, " ").slice(0, 300) : ""
  const message = detail ? `upstream request failed: ${detail}` : "upstream request failed"
  // OpenAI's subscription-sharing limit (per model) arrives with various status
  // codes; it is a usage limit, not a malformed request.
  if (/subscription sharing usage limit|usage limit/i.test(detail)) return { type: "error", status: 429, code: "chatgpt_usage_limit", message }
  if (error?.name === "ProviderAuthError" || status === 401 || status === 403)
    return { type: "error", status: 401, code: "upstream_auth_failed", message }
  if (status === 429) return { type: "error", status: 429, code: "upstream_rate_limited", message }
  if (status === 400) return { type: "error", status: 400, code: "invalid_request", message }
  if (error?.name === "MessageAbortedError") return { type: "error", status: 502, code: "upstream_stream_interrupted", message }
  return { type: "error", status: 502, code: status ? "upstream_error" : "runtime_protocol_error", message }
}
