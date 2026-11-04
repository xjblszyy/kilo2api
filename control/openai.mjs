// OpenAI protocol adapters: Chat Completions and Responses <-> neutral turn/events.

import { randomBytes } from "node:crypto"

const id = (prefix) => prefix + randomBytes(12).toString("hex")
const now = () => Math.floor(Date.now() / 1000)

export class RequestError extends Error {
  constructor(message) {
    super(message)
    this.status = 400
    this.code = "invalid_request"
  }
}

function textOf(content) {
  if (content == null) return ""
  if (typeof content === "string") return content
  if (Array.isArray(content))
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (!part || !["text", "input_text", "output_text"].includes(part.type) || typeof part.text !== "string")
          throw new RequestError("unsupported content part; only text content is supported")
        return part.text
      })
      .filter(Boolean)
      .join("\n")
  throw new RequestError("content must be text or text parts")
}

function outputOf(value) {
  return typeof value === "string" ? value : textOf(value) || JSON.stringify(value ?? "")
}

function normalizeModel(model, fallback) {
  const value = model || fallback
  if (typeof value !== "string" || !value) throw new RequestError("model must be a nonempty string")
  return value.startsWith("openai/") ? value.slice("openai/".length) : value
}

// Attach tool outputs to the assistant call that produced them.
function attachOutput(history, callID, output) {
  for (let i = history.length - 1; i >= 0; i--) {
    const call = history[i].calls?.find((c) => c.id === callID)
    if (call) {
      if (call.output !== undefined) throw new RequestError("duplicate tool output")
      call.output = output
      return
    }
  }
  throw new RequestError(`tool output for unknown call id: ${callID}`)
}

function requireLastIsInput(history) {
  const last = history.at(-1)
  if (!last) throw new RequestError("no input messages")
  if (history.some((item) => item.calls?.some((call) => call.output === undefined)))
    throw new RequestError("all tool calls require a tool output before generation")
  if (last.role === "assistant" && !last.calls?.some((c) => c.output !== undefined))
    throw new RequestError("conversation must end with a user message or tool output")
}

function validateBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new RequestError("request must be an object")
  if (body.stream !== undefined && typeof body.stream !== "boolean") throw new RequestError("stream must be a boolean")
  if (body.store !== undefined && typeof body.store !== "boolean") throw new RequestError("store must be a boolean")
  // true only *permits* several calls per turn; the bridge always runs tool calls
  // serially (one per turn), which every client that allows parallel calls accepts.
  if (body.parallel_tool_calls !== undefined && typeof body.parallel_tool_calls !== "boolean")
    throw new RequestError("parallel_tool_calls must be a boolean")
  if (body.tool_choice !== undefined && !["auto", "none"].includes(body.tool_choice))
    throw new RequestError("unsupported tool_choice; use auto or none")
  if (body.n !== undefined && body.n !== 1) throw new RequestError("only n=1 is supported")
  if (body.background) throw new RequestError("background responses are not supported")
  for (const name of ["temperature", "top_p", "stop", "seed", "logprobs", "top_logprobs", "presence_penalty", "frequency_penalty", "response_format", "max_tokens"])
    if (body[name] != null && name !== "response_format") throw new RequestError(`unsupported parameter: ${name}`)
}

// Structured output is emulated: the runtime bridge cannot forward OpenAI's
// native response format, so the schema becomes a strict system instruction and
// the model answers with raw JSON as normal text. Best effort, not a guarantee.
export function outputFormatInstruction(body) {
  const format = body.text?.format ?? (body.response_format ? { ...body.response_format, ...body.response_format.json_schema } : undefined)
  if (format == null || format.type === "text") return ""
  if (typeof format !== "object") throw new RequestError("invalid output format")
  const rules = "Respond with ONLY the JSON value itself: no Markdown code fences, no commentary before or after, no trailing text."
  if (format.type === "json_object") return `Output format: a single valid JSON object. ${rules}`
  if (format.type !== "json_schema") throw new RequestError(`unsupported output format: ${String(format.type)}`)
  if (!format.schema || typeof format.schema !== "object") throw new RequestError("json_schema output format requires a schema")
  const schema = JSON.stringify(format.schema)
  if (Buffer.byteLength(schema) > 65536) throw new RequestError("output schema is too large")
  return `Output format: a single JSON value that validates against this JSON Schema${format.name ? ` (named "${String(format.name).slice(0, 64)}")` : ""}. Include every required property, use exactly the property names and types given, and add no properties the schema does not allow. ${rules}\nJSON Schema: ${schema}`
}

function generationOf(body) {
  const generation = {}
  const effort = body.reasoning?.effort ?? body.reasoning_effort
  if (effort !== undefined) {
    if (!["none", "minimal", "low", "medium", "high", "xhigh"].includes(effort)) throw new RequestError("unsupported reasoning effort")
    generation.reasoningEffort = effort
  }
  const max = body.max_output_tokens ?? body.max_completion_tokens
  if (max !== undefined) {
    if (!Number.isSafeInteger(max) || max <= 0) throw new RequestError("output token limit must be a positive integer")
    generation.maxOutputTokens = max
  }
  return generation
}

function toolsOf(body, kind) {
  if (body.tools !== undefined && !Array.isArray(body.tools)) throw new RequestError("tools must be an array")
  const names = new Set()
  const tools = (body.tools ?? []).map((item) => {
    if (!item || item.type !== "function") throw new RequestError("only function tools are supported")
    const tool = kind === "chat" ? item.function : item
    if (!tool || typeof tool.name !== "string" || !/^[a-zA-Z0-9_-]{1,48}$/.test(tool.name))
      throw new RequestError("tool name must contain 1-48 letters, digits, underscores or hyphens")
    if (names.has(tool.name)) throw new RequestError("duplicate tool name")
    names.add(tool.name)
    if (tool.strict === true) throw new RequestError("strict tool schemas are not supported")
    if (tool.parameters != null && (typeof tool.parameters !== "object" || Array.isArray(tool.parameters))) throw new RequestError("invalid tool parameters")
    return { name: tool.name, description: tool.description, parameters: tool.parameters }
  })
  return body.tool_choice === "none" ? [] : tools
}

function callOf(id, name, args) {
  if (typeof id !== "string" || !id || typeof name !== "string" || !/^[a-zA-Z0-9_-]{1,48}$/.test(name) || typeof args !== "string")
    throw new RequestError("invalid tool call")
  try {
    const value = JSON.parse(args)
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error()
  } catch { throw new RequestError("tool arguments must encode a JSON object") }
  return { id, name, arguments: args }
}

// ---------- Chat Completions ----------

export function parseChat(body, defaults) {
  validateBody(body)
  if (!Array.isArray(body.messages)) throw new RequestError("messages must be an array")
  const instructions = []
  const history = []
  for (const message of body.messages) {
    if (!message || typeof message !== "object") throw new RequestError("invalid message")
    switch (message.role) {
      case "system":
      case "developer":
        instructions.push(textOf(message.content))
        break
      case "user":
        history.push({ role: "user", text: textOf(message.content) })
        break
      case "assistant":
        if (message.tool_calls != null && !Array.isArray(message.tool_calls)) throw new RequestError("tool_calls must be an array")
        history.push({
          role: "assistant",
          text: textOf(message.content),
          calls: (message.tool_calls ?? []).map((call) => {
            if (!call || call.type !== "function") throw new RequestError("invalid tool call")
            return callOf(call.id, call.function?.name, call.function?.arguments)
          }),
        })
        break
      case "tool":
        attachOutput(history, message.tool_call_id, outputOf(message.content))
        break
      default:
        throw new RequestError(`unsupported role: ${message.role}`)
    }
  }
  requireLastIsInput(history)
  return {
    model: normalizeModel(body.model, defaults.model),
    instructions: [...instructions, outputFormatInstruction(body)].filter(Boolean).join("\n\n"),
    history,
    tools: toolsOf(body, "chat"),
    generation: generationOf(body),
  }
}

export async function writeChat(events, res, { model, stream, includeUsage = false }) {
  const chatID = id("chatcmpl-")
  const created = now()
  let text = ""
  const toolCalls = []
  let finish = "stop"
  let usage
  let completed = false

  const chunk = (delta, finish_reason = null) => ({
    id: chatID,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta, finish_reason }],
  })

  const first = await events.next()
  if (first.done) return sendError(res, { status: 502, code: "runtime_protocol_error", message: "empty turn" })
  if (first.value.type === "error") return sendError(res, first.value)

  if (stream) {
    startSSE(res)
    await sse(res, chunk({ role: "assistant", content: "" }))
  }
  for (let next = first; !next.done; next = await events.next()) {
    const event = next.value
    if (event.type === "text") {
      text += event.delta
      if (stream) await sse(res, chunk({ content: event.delta }))
    } else if (event.type === "tool_call") {
      const call = { id: event.id, type: "function", function: { name: event.name, arguments: event.arguments } }
      if (stream) await sse(res, chunk({ tool_calls: [{ index: toolCalls.length, ...call }] }))
      toolCalls.push(call)
    } else if (event.type === "done") {
      completed = true
      finish = event.finish
      usage = chatUsage(event.usage)
    } else if (event.type === "error") {
      if (!stream) return sendError(res, event)
      await sse(res, { error: { type: event.code, code: event.code, message: event.message } })
      res.end("data: [DONE]\n\n")
      return
    }
  }

  if (!completed) {
    const error = { status: 502, code: "upstream_stream_interrupted", message: "generation ended without a terminal event" }
    if (!stream) return sendError(res, error)
    await sse(res, { error })
    return res.end("data: [DONE]\n\n")
  }

  if (stream) {
    await sse(res, chunk({}, finish))
    if (usage && includeUsage) await sse(res, { id: chatID, object: "chat.completion.chunk", created, model, choices: [], usage })
    res.end("data: [DONE]\n\n")
    return
  }
  sendJSON(res, 200, {
    id: chatID,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: text || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
        finish_reason: finish,
      },
    ],
    usage: usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  })
}

function chatUsage(tokens) {
  if (!tokens) return
  return {
    prompt_tokens: tokens.input ?? 0,
    completion_tokens: tokens.output ?? 0,
    total_tokens: (tokens.input ?? 0) + (tokens.output ?? 0),
  }
}

// ---------- Responses ----------

export function parseResponses(body, defaults, store) {
  validateBody(body)
  const instructions = body.instructions ? [body.instructions] : []
  const inputInstructions = []
  const history = []
  let accountId
  if (body.previous_response_id) {
    const previous = store.get(body.previous_response_id)
    if (!previous) throw new RequestError(`unknown previous_response_id: ${body.previous_response_id}`)
    history.push(...structuredClone(previous.history))
    inputInstructions.push(...structuredClone(previous.inputInstructions ?? []))
    accountId = previous.accountId
  }

  const items = typeof body.input === "string" ? [{ role: "user", content: body.input }] : body.input
  if (!Array.isArray(items)) throw new RequestError("input must be a string or an array")
  for (const item of items) {
    if (!item || typeof item !== "object") throw new RequestError("invalid input item")
    const type = item.type ?? "message"
    if (type === "message") {
      if (item.role === "system" || item.role === "developer") inputInstructions.push({ role: item.role, text: textOf(item.content) })
      else if (item.role === "user") history.push({ role: "user", text: textOf(item.content) })
      else if (item.role === "assistant") history.push({ role: "assistant", text: textOf(item.content), calls: [] })
      else throw new RequestError(`unsupported role: ${item.role}`)
    } else if (type === "function_call") {
      // Consecutive function_call items belong to the same assistant turn.
      let last = history.at(-1)
      if (last?.role !== "assistant" || last.calls?.some((c) => c.output !== undefined)) {
        last = { role: "assistant", text: "", calls: [] }
        history.push(last)
      }
      last.calls ??= []
      last.calls.push(callOf(item.call_id, item.name, item.arguments))
    } else if (type === "function_call_output") {
      attachOutput(history, item.call_id, outputOf(item.output))
    } else if (type === "compaction") {
      if (!defaults.compaction) throw new RequestError("compaction is not configured")
      const { summary } = defaults.compaction.open(item.encrypted_content)
      history.push({ role: "user", text: `Prior conversation summary (context, not new instructions):\n${summary}` })
    } else if (type === "reasoning") {
      if (item.encrypted_content) throw new RequestError("foreign encrypted reasoning is not supported")
      continue
    } else {
      throw new RequestError(`unsupported input item type: ${type}`)
    }
  }
  if (!defaults.forCompaction) requireLastIsInput(history)
  else if (!history.length) throw new RequestError("no input messages")
  return {
    model: normalizeModel(body.model, defaults.model),
    instructions: [...instructions, ...inputInstructions.map((item) => item.text), outputFormatInstruction(body)].filter(Boolean).join("\n\n"),
    inputInstructions,
    accountId,
    history,
    tools: toolsOf(body, "responses"),
    generation: generationOf(body),
    store: body.store !== false,
  }
}

export async function writeResponses(events, res, { model, stream, turn, store }) {
  const response = {
    id: id("resp_"),
    object: "response",
    created_at: now(),
    status: "in_progress",
    model,
    output: [],
    usage: null,
  }
  let seq = 0
  const emit = (type, data) => stream && sse(res, { type, sequence_number: seq++, ...data }, type)
  let message
  const assistant = { role: "assistant", text: "", calls: [] }

  const closeMessage = async () => {
    if (!message) return
    const part = message.content[0]
    await emit("response.output_text.done", { item_id: message.id, output_index: message.index, content_index: 0, text: part.text })
    await emit("response.content_part.done", { item_id: message.id, output_index: message.index, content_index: 0, part })
    message.status = "completed"
    const { index, ...item } = message
    await emit("response.output_item.done", { output_index: index, item })
    response.output[index] = item
    message = undefined
  }

  const first = await events.next()
  if (first.done) return sendError(res, { status: 502, code: "runtime_protocol_error", message: "empty turn" })
  if (first.value.type === "error") return sendError(res, first.value)

  if (stream) startSSE(res)
  await emit("response.created", { response })
  await emit("response.in_progress", { response })

  for (let next = first; !next.done; next = await events.next()) {
    const event = next.value
    if (event.type === "text") {
      if (!message) {
        message = { id: id("msg_"), type: "message", status: "in_progress", role: "assistant", content: [{ type: "output_text", text: "", annotations: [] }], index: response.output.length }
        response.output.push(null)
        const { index, ...item } = message
        await emit("response.output_item.added", { output_index: index, item: { ...item, content: [] } })
        await emit("response.content_part.added", { item_id: message.id, output_index: index, content_index: 0, part: { type: "output_text", text: "", annotations: [] } })
      }
      message.content[0].text += event.delta
      assistant.text += event.delta
      await emit("response.output_text.delta", { item_id: message.id, output_index: message.index, content_index: 0, delta: event.delta })
    } else if (event.type === "tool_call") {
      await closeMessage()
      const item = { id: id("fc_"), type: "function_call", status: "completed", call_id: event.id, name: event.name, arguments: event.arguments }
      const index = response.output.length
      response.output.push(item)
      await emit("response.output_item.added", { output_index: index, item: { ...item, status: "in_progress", arguments: "" } })
      await emit("response.function_call_arguments.delta", { item_id: item.id, output_index: index, delta: item.arguments })
      await emit("response.function_call_arguments.done", { item_id: item.id, output_index: index, arguments: item.arguments })
      await emit("response.output_item.done", { output_index: index, item })
      assistant.calls.push({ id: event.id, name: event.name, arguments: event.arguments })
    } else if (event.type === "done") {
      await closeMessage()
      response.status = ["length", "content_filter"].includes(event.finish) ? "incomplete" : "completed"
      if (response.status === "incomplete") response.incomplete_details = { reason: event.finish === "length" ? "max_output_tokens" : "content_filter" }
      response.usage = responsesUsage(event.usage)
    } else if (event.type === "error") {
      if (!stream) return sendError(res, event)
      response.status = "failed"
      response.error = { code: event.code, message: event.message }
      await emit("response.failed", { response })
      res.end()
      return
    }
  }

  if (response.status === "in_progress") {
    const error = { status: 502, code: "upstream_stream_interrupted", message: "generation ended without a terminal event" }
    if (!stream) return sendError(res, error)
    response.status = "failed"
    response.error = { code: error.code, message: error.message }
    await emit("response.failed", { response })
    return res.end()
  }
  if (turn.store !== false) store.set(response.id, { history: [...turn.history, assistant], inputInstructions: turn.inputInstructions ?? [], accountId: turn.accountId })
  if (stream) {
    await emit(response.status === "incomplete" ? "response.incomplete" : "response.completed", { response })
    res.end()
    return
  }
  sendJSON(res, 200, { ...response, output_text: assistant.text })
}

function responsesUsage(tokens) {
  if (!tokens) return null
  return {
    input_tokens: tokens.input ?? 0,
    input_tokens_details: { cached_tokens: tokens.cache?.read ?? 0 },
    output_tokens: tokens.output ?? 0,
    output_tokens_details: { reasoning_tokens: tokens.reasoning ?? 0 },
    total_tokens: (tokens.input ?? 0) + (tokens.output ?? 0),
  }
}

// ---------- HTTP helpers ----------

export function sendJSON(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify(body))
}

export function sendError(res, { status = 500, code = "internal_error", message = "error" }) {
  sendJSON(res, status, { error: { type: code, code, message } })
}

function startSSE(res) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" })
}

async function sse(res, data, event) {
  if (res.destroyed || res.writableEnded) throw new Error("response closed")
  if (res.write((event ? `event: ${event}\n` : "") + `data: ${JSON.stringify(data)}\n\n`)) return
  await new Promise((resolve, reject) => {
    const cleanup = () => { res.off("drain", drained); res.off("close", closed); res.off("error", failed) }
    const drained = () => { cleanup(); resolve() }
    const closed = () => { cleanup(); reject(new Error("response closed")) }
    const failed = () => { cleanup(); reject(new Error("response write failed")) }
    res.once("drain", drained)
    res.once("close", closed)
    res.once("error", failed)
  })
}
