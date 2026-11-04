import test from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { parseChat, parseResponses, writeResponses, writeChat, internalToolName } from "./openai.mjs"

const defaults = { model: "test" }
const chat = (extra = {}) => ({ messages: [{ role: "user", content: "hello" }], ...extra })
const response = (extra = {}) => ({ input: "hello", ...extra })

test("rejects unsupported content and tool semantics instead of silently losing input", () => {
  assert.throws(() => parseChat(chat({ messages: [{ role: "user", content: [{ type: "input_audio", input_audio: { data: "x" } }] }] }), defaults), /content/)
  assert.throws(() => parseChat(chat({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "file:///etc/passwd" } }] }] }), defaults), /image/)
  assert.throws(() => parseChat(chat({ tools: [{ type: "web_search" }] }), defaults), /tool/)
  assert.doesNotThrow(() => parseResponses(response({ parallel_tool_calls: true }), defaults, new Map()))
  assert.throws(() => parseResponses(response({ parallel_tool_calls: "yes" }), defaults, new Map()), /parallel_tool_calls/)
  assert.doesNotThrow(() => parseResponses(response({ tool_choice: "required" }), defaults, new Map()))
  assert.throws(() => parseResponses(response({ tool_choice: "sometimes" }), defaults, new Map()), /tool_choice/)
})

test("validates malformed input as client errors", () => {
  for (const body of [null, [], { messages: [null] }, chat({ tools: {} }), chat({ messages: [] })]) {
    assert.throws(() => parseChat(body, defaults), (err) => err.status === 400)
  }
  assert.throws(() => parseResponses({ input: [null] }, defaults, new Map()), (err) => err.status === 400)
})

test("restores gateway compaction items as context and keeps later input", () => {
  const turn = parseResponses({ input: [{ type: "compaction", encrypted_content: "sealed" }, { role: "user", content: "next" }] }, {
    ...defaults, compaction: { open: (value) => { assert.equal(value, "sealed"); return { summary: "prior context" } } },
  }, new Map())
  assert.match(turn.history[0].text, /prior context/)
  assert.equal(turn.history[1].text, "next")
  assert.throws(() => parseResponses({ input: [{ type: "compaction", encrypted_content: "foreign" }] }, defaults, new Map()), /compaction/)
})

test("compact parsing accepts completed assistant tail but normal generation does not", () => {
  const body = { input: [{ role: "user", content: "q" }, { role: "assistant", content: "a" }] }
  assert.throws(() => parseResponses(body, defaults, new Map()), /end/)
  assert.equal(parseResponses(body, { ...defaults, forCompaction: true }, new Map()).history.length, 2)
})

test("maps generation controls and tool_choice none", () => {
  const turn = parseResponses(response({ reasoning: { effort: "high" }, max_output_tokens: 42, tool_choice: "none", tools: [{ type: "function", name: "f", parameters: {} }] }), defaults, new Map())
  assert.deepEqual(turn.generation, { parallelToolCalls: true, reasoningEffort: "high", maxOutputTokens: 42 })
  assert.deepEqual(turn.tools, [])
  assert.equal(parseResponses(response({ parallel_tool_calls: false }), defaults, new Map()).generation.parallelToolCalls, false)
  assert.equal(parseChat(chat(), defaults).generation.parallelToolCalls, true)
})

test("tool results must resolve every pending call before generation", () => {
  const input = [{ type: "function_call", call_id: "a", name: "f", arguments: "{}" }, { type: "function_call", call_id: "b", name: "f", arguments: "{}" }, { type: "function_call_output", call_id: "a", output: "ok" }]
  assert.throws(() => parseResponses({ input }, defaults, new Map()), /tool/)
})

function sink() {
  return { statusCode: 0, headers: {}, body: "", writeHead(status, headers) { this.statusCode = status; this.headers = headers }, write(value) { this.body += value; return true }, end(value = "") { this.body += value } }
}
async function* events(values) { yield* values }

test("store false prevents Responses history retention", async () => {
  const store = new Map()
  const res = sink()
  await writeResponses(events([{ type: "text", delta: "ok" }, { type: "done", finish: "stop" }]), res, { model: "test", turn: { history: [], store: false }, stream: false, store })
  assert.equal(res.statusCode, 200)
  assert.equal(store.size, 0)
})

test("missing terminal generation event cannot become successful response", async () => {
  for (const writer of [writeResponses, writeChat]) {
    const res = sink()
    await writer(events([{ type: "text", delta: "partial" }]), res, { model: "test", turn: { history: [] }, stream: false, store: new Map() })
    assert.equal(res.statusCode, 502)
  }
})

test("SSE Responses has ordered events and exactly one successful terminal", async () => {
  const res = sink()
  await writeResponses(events([{ type: "text", delta: "ok" }, { type: "done", finish: "stop" }]), res, { model: "test", turn: { history: [] }, stream: true, store: new Map() })
  const frames = res.body.split("\n\n").filter(Boolean).map((frame) => JSON.parse(frame.split("\n").find((line) => line.startsWith("data:")).slice(5)))
  assert.deepEqual(frames.map((f) => f.sequence_number), frames.map((_, i) => i))
  assert.equal(frames.at(-1).type, "response.completed")
})

test("output limit is incomplete, not a completed response", async () => {
  const res = sink()
  await writeResponses(events([{ type: "text", delta: "partial" }, { type: "done", finish: "length" }]), res, { model: "test", turn: { history: [] }, stream: false, store: new Map() })
  const value = JSON.parse(res.body)
  assert.equal(value.status, "incomplete")
  assert.equal(value.incomplete_details.reason, "max_output_tokens")
})

test("SSE output waits for writable drain and disconnect breaks blocked writes", async () => {
  const res = Object.assign(new EventEmitter(), sink())
  let writes = 0
  res.write = function(value) {
    this.body += value
    if (++writes === 1) { setImmediate(() => this.emit("drain")); return false }
    return true
  }
  await writeChat(events([{ type: "text", delta: "ok" }, { type: "done", finish: "stop" }]), res, { model: "test", stream: true })
  assert.equal(res.listenerCount("drain"), 0)
  const disconnected = Object.assign(new EventEmitter(), sink())
  disconnected.write = () => { setImmediate(() => disconnected.emit("close")); return false }
  await assert.rejects(writeChat(events([{ type: "text", delta: "ok" }]), disconnected, { model: "test", stream: true }), /closed/)
})

test("continuation retains input developer messages but not top-level instructions", async () => {
  const store = new Map()
  const turn = parseResponses({ instructions: "only this turn", input: [{ role: "developer", content: "persistent constraint" }, { role: "user", content: "q" }] }, defaults, store)
  const res = sink()
  await writeResponses(events([{ type: "text", delta: "a" }, { type: "done", finish: "stop" }]), res, { model: "test", turn, stream: false, store })
  const next = parseResponses({ previous_response_id: JSON.parse(res.body).id, input: "next" }, defaults, store)
  assert.match(next.instructions, /persistent constraint/)
  assert.doesNotMatch(next.instructions, /only this turn/)
})

test("malformed tool history is a client error, never silently repaired", () => {
  for (const tool_calls of ["invalid", [null], [{ id: "a", type: "function", function: { name: "f", arguments: "not json" } }]]) {
    assert.throws(() => parseChat(chat({ messages: [{ role: "assistant", tool_calls }, { role: "user", content: "hi" }] }), defaults), (err) => err.status === 400)
  }
  assert.throws(() => parseResponses({ input: [{ type: "function_call", call_id: "a", name: "f", arguments: "[]" }, { type: "function_call_output", call_id: "a", output: "ok" }] }, defaults, new Map()), (err) => err.status === 400)
})

test("Responses continuation restores account affinity", async () => {
  const store = new Map(), res = sink()
  await writeResponses(events([{ type: "text", delta: "ok" }, { type: "done", finish: "stop" }]), res, { model: "test", turn: { accountId: "account-a", history: [] }, store })
  const next = parseResponses({ previous_response_id: JSON.parse(res.body).id, input: "next" }, defaults, store)
  assert.equal(next.accountId, "account-a")
})

test("structured output formats become strict JSON instructions instead of errors", () => {
  const schema = { type: "object", properties: { title: { type: "string" } }, required: ["title"], additionalProperties: false }
  const r = parseResponses(response({ instructions: "base", text: { format: { type: "json_schema", name: "thread_title", schema, strict: true } } }), defaults, new Map())
  assert.match(r.instructions, /^base\n\n/)
  assert.match(r.instructions, /thread_title/)
  assert.ok(r.instructions.includes(JSON.stringify(schema)))
  assert.match(r.instructions, /no Markdown code fences/)
  assert.equal(parseResponses(response({ text: { format: { type: "text" }, verbosity: "low" } }), defaults, new Map()).instructions, "")
  assert.match(parseChat(chat({ response_format: { type: "json_object" } }), defaults).instructions, /single valid JSON object/)
  assert.ok(parseChat(chat({ response_format: { type: "json_schema", json_schema: { name: "x", schema } } }), defaults).instructions.includes(JSON.stringify(schema)))
  assert.throws(() => parseResponses(response({ text: { format: { type: "grammar" } } }), defaults, new Map()), /unsupported output format/)
  assert.throws(() => parseResponses(response({ text: { format: { type: "json_schema" } } }), defaults, new Map()), /requires a schema/)
})

// Codex 0.15x: tools arrive in an additional_tools item, in namespaces, mixing
// JSON function tools and freeform custom tools.
const codexInput = (...rest) => [
  { type: "additional_tools", tools: [
    { type: "namespace", name: "functions", tools: [
      { type: "custom", name: "exec", description: "run", format: { type: "grammar", syntax: "lark", definition: "start: /.+/" } },
      { type: "function", name: "wait", parameters: { type: "object", properties: {} }, strict: false },
    ] },
    { type: "namespace", name: "clock", tools: [{ type: "function", name: "sleep", parameters: { type: "object", properties: {} } }] },
    { type: "web_search" },
  ] },
  { type: "message", role: "user", content: [{ type: "input_text", text: "list files" }] },
  ...rest,
]

test("additional_tools namespaces and custom tools become runtime function tools", () => {
  const turn = parseResponses({ input: codexInput(), tool_choice: "required", parallel_tool_calls: true }, defaults, new Map())
  assert.deepEqual(turn.tools.map((t) => t.name), ["exec", "wait", "clock__sleep"])
  assert.deepEqual(turn.tools[0].parameters.required, ["input"])
  assert.match(turn.tools[0].description, /lark grammar:\nstart: \/\.\+\//)
  assert.deepEqual(turn.toolRegistry.get("clock__sleep"), { kind: "function", name: "sleep", namespace: "clock" })
  assert.deepEqual(turn.toolRegistry.get("exec"), { kind: "custom", name: "exec", namespace: "functions" })
  assert.equal(internalToolName("x".repeat(40), "y".repeat(40)).length, 56)
})

test("custom and namespaced call history replays; reasoning and hosted records are skipped", () => {
  const turn = parseResponses({ input: codexInput(
    { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "gAAAA-foreign" },
    { type: "custom_tool_call", call_id: "c1", name: "exec", namespace: "functions", input: "ls -la" },
    { type: "custom_tool_call_output", call_id: "c1", output: "a.txt" },
    { type: "function_call", call_id: "c2", name: "sleep", namespace: "clock", arguments: "{}" },
    { type: "function_call_output", call_id: "c2", output: "slept" },
    { type: "web_search_call", id: "ws_1", status: "completed" },
  ) }, defaults, new Map())
  const calls = turn.history.flatMap((m) => m.calls ?? [])
  assert.deepEqual(calls.map((c) => [c.name, c.arguments, c.output]), [["exec", '{"input":"ls -la"}', "a.txt"], ["clock__sleep", "{}", "slept"]])
})

test("tool calls return in the declared shape: custom_tool_call input and restored namespace", async () => {
  const turn = parseResponses({ input: codexInput() }, defaults, new Map())
  const run = async (stream) => {
    const res = sink()
    await writeResponses(events([{ type: "tool_call", id: "call_x", name: "exec", arguments: JSON.stringify({ input: "ls -la" }) }, { type: "tool_call", id: "call_y", name: "clock__sleep", arguments: "{}" }, { type: "done", finish: "tool_calls" }]), res, { model: "test", turn, stream, store: new Map() })
    return res.body
  }
  const output = JSON.parse(await run(false)).output
  assert.deepEqual(output.map(({ id, ...rest }) => rest), [
    { type: "custom_tool_call", status: "completed", call_id: "call_x", name: "exec", namespace: "functions", input: "ls -la" },
    { type: "function_call", status: "completed", call_id: "call_y", name: "sleep", namespace: "clock", arguments: "{}" },
  ])
  const frames = (await run(true)).split("\n\n").filter(Boolean).map((f) => JSON.parse(f.split("\n").find((l) => l.startsWith("data:")).slice(5)))
  const types = frames.map((f) => f.type)
  assert.ok(types.includes("response.custom_tool_call_input.delta") && types.includes("response.custom_tool_call_input.done"))
  assert.equal(frames.find((f) => f.type === "response.custom_tool_call_input.done").input, "ls -la")
  assert.equal(frames.find((f) => f.type === "response.output_item.added" && f.item.type === "custom_tool_call").item.input, "")
})

const PNG = "data:image/png;base64,iVBORw0KGgo="
test("images in user messages and tool outputs are carried, not rejected", () => {
  const r = parseResponses({ input: [
    { role: "user", content: [{ type: "input_text", text: "what is this?" }, { type: "input_image", image_url: PNG, detail: "auto" }] },
    { type: "function_call", call_id: "v1", name: "view_image", arguments: "{}" },
    { type: "function_call_output", call_id: "v1", output: [{ type: "input_image", image_url: "https://example.com/shot.jpg" }, { type: "input_text", text: "screenshot" }] },
  ] }, defaults, new Map())
  assert.deepEqual(r.history[0], { role: "user", text: "what is this?", images: [{ url: PNG, mime: "image/png" }] })
  assert.deepEqual(r.history[1].calls[0].images, [{ url: "https://example.com/shot.jpg", mime: "image/jpeg" }])
  assert.equal(r.history[1].calls[0].output, "screenshot")
  const c = parseChat(chat({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: PNG } }] }] }), defaults)
  assert.deepEqual(c.history[0].images, [{ url: PNG, mime: "image/png" }])
  assert.throws(() => parseResponses({ input: [{ role: "user", content: [{ type: "input_image", file_id: "file_1" }] }] }, defaults, new Map()), /file_id/)
})

test("files, refusals and unknown parts: inline text, attach PDFs, name what is unsupported", () => {
  const b64 = (t) => Buffer.from(t).toString("base64")
  const r = parseResponses({ input: [
    { role: "user", content: [{ type: "input_text", text: "read these" }, { type: "input_file", filename: "notes.md", file_data: `data:text/markdown;base64,${b64("# hi")}` }, { type: "input_file", filename: "spec.pdf", file_data: b64("%PDF-1.4") }] },
    { role: "assistant", content: [{ type: "refusal", refusal: "I can't help with that." }] },
    { role: "user", content: "ok" },
  ] }, defaults, new Map())
  assert.equal(r.history[0].text, "read these\n--- notes.md ---\n# hi")
  assert.deepEqual(r.history[0].images, [{ url: `data:application/pdf;base64,${b64("%PDF-1.4")}`, mime: "application/pdf", filename: "spec.pdf" }])
  assert.equal(r.history[1].text, "I can't help with that.")
  const c = parseChat(chat({ messages: [{ role: "user", content: [{ type: "file", file: { filename: "a.txt", file_data: b64("plain") } }] }] }), defaults)
  assert.equal(c.history[0].text, "--- a.txt ---\nplain")
  assert.throws(() => parseResponses({ input: [{ role: "user", content: [{ type: "input_file", file_id: "file_1", filename: "x.pdf" }] }] }, defaults, new Map()), /inline as file_data/)
  assert.throws(() => parseResponses({ input: [{ role: "user", content: [{ type: "input_audio" }] }] }, defaults, new Map()), /unsupported content part type: input_audio/)
  assert.throws(() => parseResponses({ input: [{ role: "user", content: [{ type: "input_file", filename: "a.zip", file_data: "data:application/zip;base64,UEs=" }] }] }, defaults, new Map()), /unsupported file type/)
})

test("Codex multi-agent: agent_message becomes readable input; encrypted markers are stripped; redeclared tools merge", () => {
  const spawn = { type: "function", name: "spawn_agent", parameters: { type: "object", properties: { message: { type: "string", encrypted: true }, nested: { type: "object", properties: { x: { type: "string", encrypted: true } } } } } }
  const r = parseResponses({ input: [
    { type: "additional_tools", tools: [{ type: "namespace", name: "functions", tools: [spawn] }] },
    { type: "additional_tools", tools: [{ type: "namespace", name: "functions", tools: [spawn] }] },
    { type: "agent_message", id: "amsg_1", author: "/root", recipient: "/root/count_alpha", content: [{ type: "input_text", text: "Message Type: NEW_TASK\nPayload:\n" }, { type: "encrypted_content", encrypted_content: "Count the lines of alpha.txt" }] },
  ] }, defaults, new Map())
  assert.equal(r.tools.length, 1)
  assert.doesNotMatch(JSON.stringify(r.tools), /encrypted/)
  assert.equal(r.history.at(-1).role, "user")
  assert.equal(r.history.at(-1).text, "[Agent message from /root to /root/count_alpha]\nMessage Type: NEW_TASK\nPayload:\nCount the lines of alpha.txt")
  const sealed = parseResponses({ input: [{ type: "agent_message", author: "/root", recipient: "/root/a", content: [{ type: "encrypted_content", encrypted_content: "gAAAAA" + "x".repeat(60) }] }] }, defaults, new Map())
  assert.match(sealed.history[0].text, /not readable/)
})

test("empty optional tool arguments are dropped; required ones are kept", async () => {
  const turn = parseResponses({ input: [{ type: "additional_tools", tools: [{ type: "namespace", name: "functions", tools: [{ type: "function", name: "spawn_agent", parameters: { type: "object", properties: { message: { type: "string" }, reasoning_effort: { type: "string" }, task_name: { type: "string" } }, required: ["message", "task_name"] } }] }] }, { role: "user", content: "go" }] }, defaults, new Map())
  const res = sink()
  await writeResponses(events([{ type: "tool_call", id: "c", name: "spawn_agent", arguments: JSON.stringify({ message: "count", reasoning_effort: "", task_name: "" }) }, { type: "done", finish: "tool_calls" }]), res, { model: "test", turn, stream: false, store: new Map() })
  assert.deepEqual(JSON.parse(JSON.parse(res.body).output[0].arguments), { message: "count", task_name: "" })
})
