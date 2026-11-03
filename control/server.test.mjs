import test from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import net from "node:net"
import { createGateway, readConfig } from "./server.mjs"
import { createCompaction } from "./compaction.mjs"

const config = { apiKey: "public-test-key", internalToken: "internal-test-key", adminKey: "admin-test-key", model: "test", maxBody: 4096, maxConcurrent: 2, timeoutMs: 2000 }
async function fixture(t, options = {}) {
  const calls = []
  const kilo = { call: async (method, path, body) => { calls.push({ method, path, body }); return path === "/provider" ? { connected: ["kilo"], all: [{ id: "kilo", models: { "openai/test": { id: "openai/test" }, "anthropic/claude-x": { id: "anthropic/claude-x" } } }] } : { healthy: true } } }
  const turns = []
  const bridge = { async *runTurn(turn) { turns.push(turn); yield { type: "text", delta: "hello" }; yield { type: "done", finish: "stop" } } }
  const compaction = { open: () => ({ summary: "saved" }), prepare: async (turn) => turn, compact: async (turn) => { turns.push(turn); return { object: "response.compaction", output: [{ type: "compaction", encrypted_content: "sealed" }] } } }
  const gateway = createGateway({ config, kilo, bridge, compaction, ...options })
  gateway.server.listen(0, "127.0.0.1")
  await once(gateway.server, "listening")
  t.after(async () => { gateway.server.closeAllConnections(); await new Promise((resolve) => gateway.server.close(resolve)) })
  const url = `http://127.0.0.1:${gateway.server.address().port}`
  const request = (path, body, key = config.apiKey) => fetch(url + path, { method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { request, calls, turns, url }
}

test("public API requires gateway key; models only exposes model IDs", async (t) => {
  const { request } = await fixture(t)
  assert.equal((await request("/v1/models", undefined, "wrong")).status, 401)
  const res = await request("/v1/models")
  assert.equal(res.status, 200)
  assert.deepEqual((await res.json()).data.map((m) => m.id), ["test"])
})

test("Chat, Responses and compact route through the bridge", async (t) => {
  const { request, turns } = await fixture(t)
  for (const [path, body] of [["/v1/chat/completions", { messages: [{ role: "user", content: "hi" }] }], ["/v1/responses", { input: "hi", store: false }], ["/v1/responses/compact", { input: [{ role: "assistant", content: "previous answer" }] }]]) {
    const res = await request(path, body)
    assert.equal(res.status, 200, await res.text())
  }
  assert.equal(turns.length, 3)
})

test("SSE routes send actual event stream", async (t) => {
  const { request } = await fixture(t)
  const res = await request("/v1/responses", { input: "hi", stream: true })
  assert.match(res.headers.get("content-type"), /text\/event-stream/)
  assert.match(await res.text(), /response.completed/)
})

test("errors do not expose upstream exception contents", async (t) => {
  const { request } = await fixture(t, { bridge: { async *runTurn() { throw new Error("secret-token-in-upstream-error") } } })
  const res = await request("/v1/responses", { input: "hi" })
  assert.equal(res.status, 500)
  assert.doesNotMatch(await res.text(), /secret-token/)
})

test("client disconnect aborts upstream turn", async (t) => {
  let signal
  const { url } = await fixture(t, { bridge: { async *runTurn(turn, options) {
    signal = options.signal
    yield { type: "text", delta: "started" }
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))
  } } })
  const controller = new AbortController()
  const res = await fetch(url + "/v1/responses", { method: "POST", signal: controller.signal, headers: { authorization: `Bearer ${config.apiKey}`, "content-type": "application/json" }, body: JSON.stringify({ input: "hi", stream: true }) })
  await res.body.getReader().read()
  controller.abort()
  if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }))
  assert.equal(signal.aborted, true)
})

test("configuration requires independent secrets and valid bounds", () => {
  assert.throws(() => readConfig({}), /KILO2API_API_KEY/)
  assert.throws(() => readConfig({ KILO2API_API_KEY: "same", KILO2API_INTERNAL_TOKEN: "same", KILO_SERVER_PASSWORD: "pw" }), /distinct/)
  assert.throws(() => readConfig({ KILO2API_API_KEY: "public", KILO2API_INTERNAL_TOKEN: "internal", KILO_SERVER_PASSWORD: "pw", PORT: "bad" }), /PORT/)
})

test("deadline releases a concurrency slot blocked by a non-reading SSE client", { timeout: 2000 }, async (t) => {
  const { url } = await fixture(t, { config: { ...config, timeoutMs: 40, maxConcurrent: 1 }, bridge: { async *runTurn() { yield { type: "text", delta: "x".repeat(16 * 1024 * 1024) }; yield { type: "done", finish: "stop" } } } })
  const socket = net.connect(Number(new URL(url).port), "127.0.0.1")
  t.after(() => socket.destroy())
  await once(socket, "connect")
  const body = JSON.stringify({ input: "hi", stream: true })
  socket.write(`POST /v1/responses HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${config.apiKey}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
  await new Promise((resolve) => setTimeout(resolve, 180))
  // If the first slot was not released, a one-slot gateway rejects this call.
  const res = await fetch(url + "/v1/responses", { method: "POST", headers: { authorization: `Bearer ${config.apiKey}`, "content-type": "application/json" }, body: JSON.stringify({ input: "hi" }) })
  assert.notEqual(res.status, 429)
  await res.body.cancel()
})

test("real compact service roundtrips through HTTP and authenticates replay state", async (t) => {
  const compaction = createCompaction({ key: "local-test-key".repeat(4), runTurn: async function* () { yield { type: "text", delta: "The user's project code is BLUE-42." }; yield { type: "done", finish: "stop" } } })
  const { request, turns } = await fixture(t, { compaction })
  const compactRes = await request("/v1/responses/compact", { input: [{ role: "developer", content: "remain concise" }, { role: "user", content: "project BLUE-42" }, { role: "assistant", content: "noted" }] })
  assert.equal(compactRes.status, 200)
  const compact = await compactRes.json()
  assert.equal(compact.object, "response.compaction")
  const continued = await request("/v1/responses", { input: [...compact.output, { role: "user", content: "what project?" }] })
  assert.equal(continued.status, 200)
  assert.match(turns[0].history[0].text, /BLUE-42/)
  assert.match(turns[0].instructions, /remain concise/)
  compact.output.find((item) => item.type === "compaction").encrypted_content = "v1.invalid"
  const invalid = await request("/v1/responses", { input: [...compact.output, { role: "user", content: "next" }] })
  assert.equal(invalid.status, 400)
})

test("control routes use admin key and console serves no credentials", async (t) => {
  const control = { handle(req, res) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ managed: true })) } }
  const { request, url } = await fixture(t, { control })
  assert.equal((await request("/admin/control/overview", undefined, config.apiKey)).status, 401)
  const admin = await request("/admin/control/overview", undefined, config.adminKey)
  assert.equal(admin.status, 200)
  assert.equal((await admin.json()).managed, true)
  const page = await fetch(url + "/console/")
  assert.equal(page.status, 200)
  assert.match(page.headers.get("content-type"), /text\/html/)
  assert.doesNotMatch(await page.text(), new RegExp(config.adminKey))
  assert.equal((await fetch(url + "/console/control-data/admin-key")).status, 404)
})

test("public model list and cold config respect the global allowlist including empty selection", async (t) => {
  const { request, turns } = await fixture(t, { config: { ...config, allowedModels: [] } })
  const res = await request("/v1/models")
  assert.deepEqual((await res.json()).data, [])
  for (const [path, body] of [["/v1/chat/completions", { messages: [{ role: "user", content: "hi" }] }], ["/v1/responses", { input: "hi" }], ["/v1/responses/compact", { input: "hi" }]]) {
    const blocked = await request(path, body)
    assert.equal(blocked.status, 400)
    assert.equal((await blocked.json()).error.code, "model_not_allowed")
  }
  assert.equal(turns.length, 0)
  const env = { KILO2API_API_KEY: "public", KILO2API_INTERNAL_TOKEN: "internal", KILO_SERVER_PASSWORD: "pw", KILO2API_ALLOWED_MODELS: '["openai/test","other","test"]' }
  assert.deepEqual(readConfig(env).allowedModels, ["test", "other"])
  assert.equal(readConfig(env).model, "test")
  assert.equal(readConfig({ ...env, KILO2API_DEFAULT_MODEL: "blocked" }).model, "test")
  assert.equal(readConfig({ ...env, KILO2API_DEFAULT_MODEL: "openai/other" }).model, "other")
  assert.deepEqual(readConfig({ ...env, KILO2API_ALLOWED_MODELS: "[]" }).allowedModels, [])
  assert.equal(readConfig({ ...env, KILO2API_ALLOWED_MODELS: undefined }).allowedModels, null)
  assert.throws(() => readConfig({ ...env, KILO2API_ALLOWED_MODELS: "not-json" }), /KILO2API_ALLOWED_MODELS/)
})

test("automatic compaction defaults to 800000 only when a compaction key exists", () => {
  const env = { KILO2API_API_KEY: "public", KILO2API_INTERNAL_TOKEN: "internal", KILO_SERVER_PASSWORD: "pw" }
  assert.equal(readConfig(env).thresholdTokens, 0)
  assert.equal(readConfig({ ...env, KILO2API_COMPACTION_KEY: "k".repeat(32) }).thresholdTokens, 800000)
  assert.equal(readConfig({ ...env, KILO2API_COMPACTION_KEY: "k".repeat(32), KILO2API_COMPACTION_THRESHOLD_TOKENS: "0" }).thresholdTokens, 0)
})
