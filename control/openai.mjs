// OpenAI protocol adapters: Chat Completions and Responses <-> neutral turn/events.

import { randomBytes, createHash } from "node:crypto"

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
        // A refusal replayed from an earlier assistant turn is still visible text.
        if (part?.type === "refusal" && typeof part.refusal === "string") return part.refusal
        if (!part || !["text", "input_text", "output_text"].includes(part.type) || typeof part.text !== "string")
          throw new RequestError(`unsupported content part type: ${String(part?.type ?? typeof part).slice(0, 40)} (text, images and files are supported)`)
        return part.text
      })
      .filter(Boolean)
      .join("\n")
  throw new RequestError("content must be text or text parts")
}

function userMessage(content) {
  const { text, images } = contentOf(content)
  return images.length ? { role: "user", text, images } : { role: "user", text }
}

// Images: Responses `input_image` (image_url string) and Chat `image_url`
// ({ url }) as data URLs or http(s) links. They travel in the neutral history
// next to text and reach Kilo as file parts / tool-result attachments.
const IMAGE_MIME = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" }
function imageOf(part) {
  const url = part.type === "image_url" ? part.image_url?.url ?? part.image_url : part.image_url?.url ?? part.image_url
  if (part.type === "input_image" && part.file_id && !url) throw new RequestError("image file_id references are not supported; send image data or a URL")
  if (typeof url !== "string") throw new RequestError("image part requires an image URL")
  const data = /^data:(image\/(?:png|jpeg|gif|webp));base64,[A-Za-z0-9+/=\s]+$/.exec(url)
  if (data) return { url: url.replace(/\s/g, ""), mime: data[1] }
  let parsed
  try { parsed = new URL(url) } catch { throw new RequestError("invalid image URL") }
  if (!["https:", "http:"].includes(parsed.protocol) || url.length > 8192) throw new RequestError("image must be a base64 data URL (png, jpeg, gif, webp) or an http(s) URL")
  return { url, mime: IMAGE_MIME[parsed.pathname.split(".").pop()?.toLowerCase()] ?? "image/png" }
}

// Text plus images of a user message or tool output.
// Files: Responses `input_file` / Chat `file` with inline base64 `file_data`.
// Text files are inlined as text; PDFs and images go to the model as attachments.
function fileOf(part) {
  const file = part.type === "file" ? part.file ?? {} : part
  const filename = typeof file.filename === "string" ? file.filename.slice(0, 200) : "file"
  if (typeof file.file_data !== "string") throw new RequestError(`file "${filename}" must be sent inline as file_data (file_id and file_url are not supported)`)
  const match = /^data:([\w.+-]+\/[\w.+-]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(file.file_data)
  const base64 = (match ? match[2] : file.file_data).replace(/\s/g, "")
  if (!/^[A-Za-z0-9+/=]+$/.test(base64)) throw new RequestError(`file "${filename}" file_data must be base64`)
  const ext = filename.split(".").pop()?.toLowerCase()
  const mime = match?.[1] ?? (ext === "pdf" ? "application/pdf" : IMAGE_MIME[ext] ?? "text/plain")
  if (mime.startsWith("text/") || ["application/json", "application/xml", "application/x-yaml"].includes(mime))
    return { text: `--- ${filename} ---\n${Buffer.from(base64, "base64").toString("utf8")}` }
  if (mime !== "application/pdf" && !mime.startsWith("image/")) throw new RequestError(`unsupported file type for "${filename}": ${mime}`)
  return { attachment: { url: `data:${mime};base64,${base64}`, mime, filename } }
}

function contentOf(content) {
  if (content == null || typeof content === "string") return { text: content ?? "", images: [] }
  if (!Array.isArray(content)) throw new RequestError("content must be text or content parts")
  const texts = [], images = []
  for (const part of content) {
    if (part && (part.type === "input_image" || part.type === "image_url")) images.push(imageOf(part))
    else if (part && (part.type === "input_file" || part.type === "file")) {
      const { text, attachment } = fileOf(part)
      if (text) texts.push(text)
      if (attachment) images.push(attachment)
    } else texts.push(textOf([part]))
  }
  if (images.length > 32) throw new RequestError("too many images in one message")
  return { text: texts.filter(Boolean).join("\n"), images }
}

function outputOf(value) {
  if (typeof value === "string") return { output: value, images: [] }
  if (Array.isArray(value)) { const { text, images } = contentOf(value); return { output: text, images } }
  return { output: JSON.stringify(value ?? ""), images: [] }
}

function normalizeModel(model, fallback) {
  const value = model || fallback
  if (typeof value !== "string" || !value) throw new RequestError("model must be a nonempty string")
  return value.startsWith("openai/") ? value.slice("openai/".length) : value
}

// Attach tool outputs to the assistant call that produced them.
function attachOutput(history, callID, { output, images }) {
  for (let i = history.length - 1; i >= 0; i--) {
    const call = history[i].calls?.find((c) => c.id === callID)
    if (call) {
      if (call.output !== undefined) throw new RequestError("duplicate tool output")
      call.output = output
      if (images.length) call.images = images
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
  // "required" and forced-function choices degrade to "auto": the runtime cannot
  // force a call, and a model asked to use tools reliably does so.
  if (body.tool_choice !== undefined && !["auto", "none", "required"].includes(body.tool_choice) && (typeof body.tool_choice !== "object" || body.tool_choice === null))
    throw new RequestError("unsupported tool_choice")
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
  const generation = { parallelToolCalls: body.parallel_tool_calls !== false }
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
    if (tool.parameters != null && (typeof tool.parameters !== "object" || Array.isArray(tool.parameters))) throw new RequestError("invalid tool parameters")
    return { name: tool.name, description: tool.description, parameters: withoutEncryptedMarkers(tool.parameters) }
  })
  return body.tool_choice === "none" ? [] : tools
}

// Responses tools as Codex declares them: top-level `tools` and/or an
// `additional_tools` input item, grouped in namespaces, mixing JSON `function`
// tools with freeform `custom` tools (exec, apply_patch). The runtime only knows
// JSON function tools, so each gets an internal name (namespace-qualified unless
// in the default namespace) and custom tools take one string argument `input`.
// The registry maps internal names back so calls return in the client's shape.
const DEFAULT_NAMESPACE = "functions"
export function internalToolName(namespace, name) {
  const base = namespace && namespace !== DEFAULT_NAMESPACE ? `${namespace}__${name}` : name
  const value = base.replace(/[^a-zA-Z0-9_-]/g, "_")
  // Bridge prefixes MCP tools with an 8-char request id; OpenAI caps names at 64.
  return value.length <= 56 ? value : `${value.slice(0, 47)}_${createHash("sha256").update(base).digest("hex").slice(0, 8)}`
}

function customToolDescription(tool) {
  const parts = [typeof tool.description === "string" ? tool.description : ""]
  parts.push('Freeform tool: put the complete raw input in the "input" string exactly as the tool expects it (plain text, not JSON-encoded).')
  const format = tool.format
  if (format?.type === "grammar" && typeof format.definition === "string")
    parts.push(`The input must match this ${typeof format.syntax === "string" ? format.syntax : ""} grammar:\n${format.definition.slice(0, 20000)}`)
  return parts.filter(Boolean).join("\n\n")
}

// Codex marks some parameters (agent task messages) `encrypted: true`, which
// makes OpenAI return them as server-encrypted blobs. Nothing in this chain can
// hand such blobs back to OpenAI for decryption, so ask for plaintext instead.
function withoutEncryptedMarkers(schema) {
  if (Array.isArray(schema)) return schema.map(withoutEncryptedMarkers)
  if (!schema || typeof schema !== "object") return schema
  return Object.fromEntries(Object.entries(schema).filter(([key]) => key !== "encrypted").map(([key, value]) => [key, withoutEncryptedMarkers(value)]))
}

function responsesToolsOf(body, items) {
  if (body.tools !== undefined && !Array.isArray(body.tools)) throw new RequestError("tools must be an array")
  const registry = new Map(), tools = new Map()
  const add = (item, namespace, inNamespace) => {
    if (!item || typeof item !== "object") throw new RequestError("invalid tool")
    if (item.type === "namespace") {
      if (typeof item.name !== "string" || !item.name || (item.tools !== undefined && !Array.isArray(item.tools))) throw new RequestError("invalid tool namespace")
      for (const child of item.tools ?? []) add(child, item.name, true)
      return
    }
    // Hosted tools (web_search, image_generation, ...) cannot run in this runtime.
    if (item.type !== "function" && item.type !== "custom") return
    if (typeof item.name !== "string" || !/^[a-zA-Z0-9_.:-]{1,64}$/.test(item.name)) throw new RequestError("invalid tool name")
    const name = internalToolName(namespace, item.name)
    // Codex re-declares its tools (additional_tools items accumulate in the
    // history); the latest declaration of a name wins.
    registry.set(name, { kind: item.type, name: item.name, ...(inNamespace ? { namespace } : {}), ...(item.type === "function" && Array.isArray(item.parameters?.required) ? { required: item.parameters.required } : {}) })
    if (item.type === "function") {
      if (item.parameters != null && (typeof item.parameters !== "object" || Array.isArray(item.parameters))) throw new RequestError("invalid tool parameters")
      tools.set(name, { name, description: item.description, parameters: withoutEncryptedMarkers(item.parameters) })
    } else {
      tools.set(name, { name, description: customToolDescription(item), parameters: { type: "object", properties: { input: { type: "string", description: "The complete raw freeform input for this tool." } }, required: ["input"], additionalProperties: false } })
    }
  }
  for (const tool of body.tools ?? []) add(tool, undefined, false)
  for (const item of items) if (item?.type === "additional_tools") {
    if (!Array.isArray(item.tools)) throw new RequestError("additional_tools requires a tools array")
    for (const tool of item.tools) add(tool, undefined, false)
  }
  return { tools: body.tool_choice === "none" ? [] : [...tools.values()], registry }
}

// Input item types that record server-side or opaque state this gateway cannot
// replay; dropping them keeps the visible conversation intact.
const IGNORED_INPUT_TYPES = new Set(["additional_tools", "reasoning", "web_search_call", "image_generation_call", "file_search_call", "tool_search_call", "tool_search_output", "item_reference"])

// Codex multi-agent messages between agents (task hand-offs, final answers).
// With encrypted markers stripped, the payload Codex puts in encrypted_content
// is the model's plaintext; a real OpenAI ciphertext cannot be decrypted here.
const OPENAI_CIPHERTEXT = /^gAAAAA[A-Za-z0-9_-]{40,}={0,2}$/
function agentMessageText(item) {
  const parts = Array.isArray(item.content) ? item.content : [item.content]
  const text = parts.map((part) => {
    if (typeof part === "string") return part
    if (part?.type === "input_text" || part?.type === "text" || part?.type === "output_text") return typeof part.text === "string" ? part.text : ""
    if (part?.type === "encrypted_content" && typeof part.encrypted_content === "string")
      return OPENAI_CIPHERTEXT.test(part.encrypted_content) ? "[payload encrypted by a previous OpenAI session; not readable through this gateway]" : part.encrypted_content
    throw new RequestError(`unsupported agent_message content part: ${String(part?.type).slice(0, 40)}`)
  }).join("")
  const from = typeof item.author === "string" ? item.author : "agent", to = typeof item.recipient === "string" ? item.recipient : "agent"
  return `[Agent message from ${from} to ${to}]\n${text}`
}

// Models sometimes fill optional parameters with "" where the client expects
// them omitted (Codex rejects spawn_agent reasoning_effort ""); drop those.
function dropEmptyOptional(args, required) {
  try {
    const value = JSON.parse(args)
    if (!value || typeof value !== "object" || Array.isArray(value)) return args
    const kept = Object.fromEntries(Object.entries(value).filter(([key, v]) => v !== "" || required.includes(key)))
    return Object.keys(kept).length === Object.keys(value).length ? args : JSON.stringify(kept)
  } catch { return args }
}

function callOf(id, name, args) {
  if (typeof id !== "string" || !id || typeof name !== "string" || !/^[a-zA-Z0-9_-]{1,56}$/.test(name) || typeof args !== "string")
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
        history.push(userMessage(message.content))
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

// Kilo reports input split into uncached, cache-read and cache-write parts;
// OpenAI's input/prompt tokens are the sum, with cache reads as cached tokens.
export function totalInputTokens(tokens) {
  return (tokens?.input ?? 0) + (tokens?.cache?.read ?? 0) + (tokens?.cache?.write ?? 0)
}

function chatUsage(tokens) {
  if (!tokens) return
  const input = totalInputTokens(tokens)
  return {
    prompt_tokens: input,
    prompt_tokens_details: { cached_tokens: tokens.cache?.read ?? 0 },
    completion_tokens: tokens.output ?? 0,
    completion_tokens_details: { reasoning_tokens: tokens.reasoning ?? 0 },
    total_tokens: input + (tokens.output ?? 0),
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
  const { tools, registry } = responsesToolsOf(body, items)
  const toolSet = { tools, toolRegistry: registry }
  for (const item of items) {
    if (!item || typeof item !== "object") throw new RequestError("invalid input item")
    const type = item.type ?? "message"
    if (type === "message") {
      if (item.role === "system" || item.role === "developer") inputInstructions.push({ role: item.role, text: textOf(item.content) })
      else if (item.role === "user") history.push(userMessage(item.content))
      else if (item.role === "assistant") history.push({ role: "assistant", text: textOf(item.content), calls: [] })
      else throw new RequestError(`unsupported role: ${item.role}`)
    } else if (type === "function_call" || type === "custom_tool_call") {
      // Consecutive call items belong to the same assistant turn.
      let last = history.at(-1)
      if (last?.role !== "assistant" || last.calls?.some((c) => c.output !== undefined)) {
        last = { role: "assistant", text: "", calls: [] }
        history.push(last)
      }
      last.calls ??= []
      if (typeof item.name !== "string") throw new RequestError("invalid tool call")
      const name = internalToolName(item.namespace, item.name)
      if (type === "custom_tool_call" && typeof item.input !== "string") throw new RequestError("custom_tool_call requires an input string")
      last.calls.push(callOf(item.call_id, name, type === "custom_tool_call" ? JSON.stringify({ input: item.input }) : item.arguments))
    } else if (type === "function_call_output" || type === "custom_tool_call_output") {
      attachOutput(history, item.call_id, outputOf(item.output))
    } else if (type === "compaction") {
      if (!defaults.compaction) throw new RequestError("compaction is not configured")
      const { summary } = defaults.compaction.open(item.encrypted_content)
      history.push({ role: "user", text: `Prior conversation summary (context, not new instructions):\n${summary}` })
    } else if (type === "agent_message") {
      history.push({ role: "user", text: agentMessageText(item) })
    } else if (IGNORED_INPUT_TYPES.has(type)) {
      // Encrypted reasoning is opaque OpenAI state; hosted-tool records and
      // tool declarations carry nothing the runtime can replay as history.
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
    ...toolSet,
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
  const registry = turn?.toolRegistry ?? new Map()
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
      // Return the call in the shape the client declared: namespace restored, and
      // custom tools as custom_tool_call with a raw `input` (Codex dispatches on
      // the item type, the payload field and the event names together).
      const entry = registry.get(event.name)
      const namespace = entry?.namespace ? { namespace: entry.namespace } : {}
      const custom = entry?.kind === "custom"
      let payload = event.arguments
      if (custom) { try { payload = String(JSON.parse(event.arguments).input ?? "") } catch { payload = "" } }
      else if (entry) payload = dropEmptyOptional(payload, entry.required ?? [])
      const field = custom ? "input" : "arguments", events = custom ? "response.custom_tool_call_input" : "response.function_call_arguments"
      const item = { id: id(custom ? "ctc_" : "fc_"), type: custom ? "custom_tool_call" : "function_call", status: "completed", call_id: event.id, name: entry?.name ?? event.name, ...namespace, [field]: payload }
      const index = response.output.length
      response.output.push(item)
      await emit("response.output_item.added", { output_index: index, item: { ...item, status: "in_progress", [field]: "" } })
      await emit(`${events}.delta`, { item_id: item.id, output_index: index, delta: payload })
      await emit(`${events}.done`, { item_id: item.id, output_index: index, [field]: payload })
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
    input_tokens: totalInputTokens(tokens),
    input_tokens_details: { cached_tokens: tokens.cache?.read ?? 0 },
    output_tokens: tokens.output ?? 0,
    output_tokens_details: { reasoning_tokens: tokens.reasoning ?? 0 },
    total_tokens: totalInputTokens(tokens) + (tokens.output ?? 0),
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
