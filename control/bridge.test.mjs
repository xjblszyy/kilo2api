import test from "node:test"
import assert from "node:assert/strict"
import { createBridge } from "./bridge.mjs"

const turn = { tools: [], history: [], model: "test" }
const never = () => new Promise(() => {})
function fixture(options = {}) {
  const order = []
  let listener
  let rid
  const kilo = {
    call: async (_method, path) => {
      order.push(path)
      if (path === "/session") return { id: "s" }
      if (path === "/mcp") return new Proxy({}, { get: () => ({ status: "connected" }) })
    },
    start: async () => {},
    listen: (_id, fn) => { listener = fn; return () => order.push("unlisten") },
    ...options.kilo,
  }
  const contexts = new Map()
  const bridge = createBridge({ kilo, contexts, mcp: { register: (id) => { rid = id; return () => order.push("release") } }, controlURL: "http://local", timeoutMs: 60, cleanupTimeoutMs: 40, mcpIdleMs: 0, ...options.bridge })
  return { ...bridge, order, contexts, emit: (event) => listener(event), toolName: () => `${rid}_lookup` }
}

test("overall deadline includes setup even with non-cooperative deps", { timeout: 1000 }, async () => {
  const bridge = fixture({ kilo: { start: never } })
  const events = await Array.fromAsync(bridge.runTurn(turn))
  assert.equal(events.at(-1).code, "upstream_timeout")
  assert.equal(bridge.contexts.size, 0)
})

for (const blockedPath of ["/mcp", "/session", "/session/s/prompt_async"]) {
  test(`overall deadline bounds setup at ${blockedPath}`, { timeout: 1000 }, async () => {
    const bridge = fixture({ kilo: { call: async (_method, path, body) => {
      if (path === blockedPath) return never()
      if (path === "/mcp") return { [body.name]: { status: "connected" } }
      if (path === "/session") return { id: "s" }
    } } })
    const events = await Array.fromAsync(bridge.runTurn({ ...turn, tools: [{ name: "lookup" }] }))
    assert.equal(events.at(-1).code, "upstream_timeout")
    assert.equal(bridge.contexts.size, 0)
    assert.ok(bridge.order.includes("release"))
  })
}

test("cancellation wakes blocked iteration and abort precedes MCP release", { timeout: 1000 }, async () => {
  const bridge = fixture()
  const controller = new AbortController()
  const pending = Array.fromAsync(bridge.runTurn({ ...turn, tools: [{ name: "lookup" }] }, { signal: controller.signal }))
  await new Promise((resolve) => setTimeout(resolve, 15))
  controller.abort(new Error("private reason"))
  const events = await pending
  assert.equal(events.at(-1).code, "request_aborted")
  assert.ok(bridge.order.indexOf("/session/s/abort") < bridge.order.indexOf("release"))
  assert.ok(bridge.order.indexOf("release") < bridge.order.indexOf("/session/s"))
  assert.equal(bridge.contexts.size, 0)
})

test("cancellation stops draining already queued generation events", { timeout: 1000 }, async () => {
  const bridge = fixture()
  const controller = new AbortController()
  const iterator = bridge.runTurn(turn, { signal: controller.signal })
  const first = iterator.next()
  await new Promise((resolve) => setTimeout(resolve, 5))
  for (const text of ["a", "ab"]) bridge.emit({ type: "message.part.updated", properties: { part: { id: "p", type: "text", text } } })
  assert.equal((await first).value.type, "text")
  controller.abort()
  assert.equal((await iterator.next()).value.code, "request_aborted")
  await iterator.next()
})

test("cleanup is bounded when abort hangs", { timeout: 1000 }, async () => {
  const bridge = fixture({ kilo: { call: async (_method, path) => path === "/session" ? { id: "s" } : never() } })
  const events = await Array.fromAsync(bridge.runTurn(turn))
  assert.equal(events.at(-1).code, "upstream_timeout")
  assert.equal(bridge.contexts.size, 0)
})

test("cleanup still attempts delete and disconnect after a hung abort", { timeout: 1000 }, async () => {
  const paths = []
  const bridge = fixture({ kilo: { call: async (_method, path, body) => {
    paths.push(path)
    if (path === "/mcp") return { [body.name]: { status: "connected" } }
    if (path === "/session") return { id: "s" }
    if (path.endsWith("/abort")) return never()
  } } })
  await Array.fromAsync(bridge.runTurn({ ...turn, tools: [{ name: "lookup" }] }))
  assert.ok(paths.includes("/session/s"))
  assert.ok(paths.some((path) => path.endsWith("/disconnect")))
})

test("already cancelled turn performs no setup", async () => {
  const bridge = fixture()
  const events = await Array.fromAsync(bridge.runTurn(turn, { signal: AbortSignal.abort() }))
  assert.equal(events[0].code, "request_aborted")
  assert.deepEqual(bridge.order, [])
})

test("tool validation fails before runtime setup", async () => {
  const bridge = fixture()
  const events = await Array.fromAsync(bridge.runTurn({ ...turn, tools: [{ name: "a.b" }, { name: "a_b" }] }))
  assert.equal(events[0].type, "error")
  assert.deepEqual(bridge.order, [])
})

test("setup receives cancellation signal and preserves generation context", { timeout: 1000 }, async () => {
  let requestSignal
  const bridge = fixture({ kilo: { call: async (_method, path, _body, options) => {
    requestSignal = options.signal
    if (path === "/session") return { id: "s" }
  } } })
  const controller = new AbortController()
  const generation = { maxOutputTokens: 20 }
  const pending = Array.fromAsync(bridge.runTurn({ ...turn, generation }, { signal: controller.signal }))
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(bridge.contexts.get("s").generation, generation)
  const activeSignal = requestSignal
  controller.abort()
  await pending
  assert.equal(activeSignal.aborted, true)
})

test("events arriving as iteration resumes cannot lose the wakeup", { timeout: 1000 }, async () => {
  for (let depth = 0; depth < 8; depth++) {
    const bridge = fixture()
    const iterator = bridge.runTurn(turn)
    const first = iterator.next()
    await new Promise((resolve) => setTimeout(resolve, 5))
    bridge.emit({ type: "message.part.updated", properties: { part: { id: "p", type: "text", text: "hello" } } })
    assert.equal((await first).value.type, "text")
    const emit = (left) => left ? queueMicrotask(() => emit(left - 1)) : bridge.emit({ type: "message.updated", properties: { info: { role: "assistant", time: { completed: 1 }, finish: "stop" } } })
    const next = iterator.next()
    emit(depth)
    assert.equal((await next).value.type, "done", `microtask depth ${depth}`)
    await iterator.next()
  }
})

test("every call of a tool step is returned and the step finish ends the turn with usage", { timeout: 1000 }, async () => {
  const bridge = fixture()
  const iterator = bridge.runTurn({ ...turn, tools: [{ name: "lookup" }] })
  const first = iterator.next()
  await new Promise((resolve) => setTimeout(resolve, 10))
  const part = (callID, status) => ({ type: "message.part.updated", properties: { part: { id: `p-${callID}`, messageID: "a1", type: "tool", callID, tool: bridge.toolName(), state: { status, input: { q: callID } } } } })
  bridge.emit(part("one", "pending"))
  bridge.emit(part("one", "running"))
  bridge.emit(part("two", "pending"))
  bridge.emit(part("two", "completed"))
  bridge.emit(part("one", "completed"))
  const usage = { input: 120, output: 30, reasoning: 5, cache: { read: 0, write: 0 } }
  bridge.emit({ type: "message.updated", properties: { info: { id: "a1", role: "assistant", finish: "tool-calls", tokens: usage, time: { created: 1, completed: 2 } } } })
  const events = [(await first).value]
  for (let next = await iterator.next(); !next.done; next = await iterator.next()) events.push(next.value)
  assert.deepEqual(events.map((e) => e.type === "tool_call" ? `${e.type}:${e.id}:${e.arguments}` : e.type), ['tool_call:one:{"q":"one"}', 'tool_call:two:{"q":"two"}', "done"])
  assert.deepEqual(events.at(-1), { type: "done", finish: "tool_calls", usage })
  assert.ok(bridge.order.indexOf("/session/s/abort") < bridge.order.indexOf("release"))
})

test("a tool step finish without any call is a protocol error", { timeout: 1000 }, async () => {
  const bridge = fixture()
  const iterator = bridge.runTurn({ ...turn, tools: [{ name: "lookup" }] })
  const first = iterator.next()
  await new Promise((resolve) => setTimeout(resolve, 10))
  bridge.emit({ type: "message.updated", properties: { info: { id: "a1", role: "assistant", finish: "tool-calls", time: { completed: 2 } } } })
  assert.equal((await first).value.code, "runtime_protocol_error")
})

test("truncated finish is preserved and idle alone cannot mean success", async () => {
  for (const finish of ["length", "content-filter", undefined]) {
    const bridge = fixture()
    const iterator = bridge.runTurn(turn)
    const pending = iterator.next()
    await new Promise((resolve) => setTimeout(resolve, 5))
    bridge.emit(finish ? { type: "message.updated", properties: { info: { role: "assistant", time: { completed: 1 }, finish } } } : { type: "session.idle", properties: {} })
    const event = (await pending).value
    assert.equal(event.type, finish ? "done" : "error")
    if (finish) assert.equal(event.finish, finish === "content-filter" ? "content_filter" : finish)
    await iterator.return()
  }
})

test("slow consumers cannot accumulate an unbounded event queue", async () => {
  const bridge = fixture({ bridge: { maxQueueBytes: 256 } })
  const iterator = bridge.runTurn(turn)
  const pending = iterator.next()
  await new Promise((resolve) => setTimeout(resolve, 5))
  bridge.emit({ type: "message.part.updated", properties: { part: { id: "p", type: "text", text: "a" } } })
  assert.equal((await pending).value.type, "text")
  bridge.emit({ type: "message.part.updated", properties: { part: { id: "p", type: "text", text: "a".repeat(1000) } } })
  assert.equal((await iterator.next()).value.code, "upstream_buffer_overflow")
  await iterator.return()
})

test("tool names are stable per tool set and a shared MCP connection is reused, then closed when idle", { timeout: 2000 }, async () => {
  const calls = []
  const registered = []
  let listener
  const kilo = {
    call: async (method, path, body) => { calls.push(path); if (path === "/session") return { id: `s${calls.length}` }; if (path === "/mcp") return { [body.name]: { status: "connected" } } },
    start: async () => {},
    listen: (_id, fn) => { listener = fn; return () => {} },
  }
  const contexts = new Map(), seen = []
  const bridge = createBridge({ kilo, contexts, mcp: { register: (id) => { registered.push(id); return () => registered.push(`released:${id}`) } }, controlURL: "http://local", timeoutMs: 200, cleanupTimeoutMs: 40, mcpIdleMs: 30 })
  const tools = [{ name: "lookup", parameters: { type: "object" } }]
  for (let i = 0; i < 2; i++) {
    const it = bridge.runTurn({ ...turn, tools, instructions: "same" })
    const first = it.next()
    await new Promise((r) => setTimeout(r, 5))
    const [ctx] = [...contexts.values()]
    seen.push(ctx.cacheKey)
    listener({ type: "message.updated", properties: { info: { id: "a", role: "assistant", finish: "stop", time: { completed: 1 } } } })
    await first; for (let n = await it.next(); !n.done; n = await it.next());
  }
  assert.equal(calls.filter((p) => p === "/mcp").length, 1, "second turn reuses the connection")
  assert.equal(registered.length, 1)
  assert.match(registered[0], /^t[0-9a-f]{6}$/)
  assert.equal(seen[0], seen[1], "cache key is stable without a client key")
  await new Promise((r) => setTimeout(r, 80))
  assert.ok(calls.includes(`/mcp/${registered[0]}/disconnect`), "idle connection is closed")
  assert.deepEqual(registered.slice(1), [`released:${registered[0]}`])
})

test("subscription sharing usage limit maps to 429 with the upstream reason", { timeout: 1000 }, async () => {
  const bridge = fixture()
  const it = bridge.runTurn(turn)
  const first = it.next()
  await new Promise((r) => setTimeout(r, 5))
  bridge.emit({ type: "session.error", properties: { error: { name: "APIError", data: { statusCode: 400, message: "The ChatGPT user has reached their Subscription Sharing usage limit." } } } })
  const event = (await first).value
  assert.deepEqual([event.status, event.code], [429, "chatgpt_usage_limit"])
  assert.match(event.message, /Subscription Sharing usage limit/)
})
