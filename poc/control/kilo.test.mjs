import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { createKilo } from "./kilo.mjs"

async function fixture(t, handler, options = {}) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const kilo = createKilo({ url: `http://127.0.0.1:${server.address().port}`, username: "test", password: "test", ...options })
  t.after(async () => {
    await kilo.stop?.()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  return kilo
}

test("REST errors omit upstream bodies", async (t) => {
  const kilo = await fixture(t, (_req, res) => { res.writeHead(503); res.end("private upstream detail") })
  await assert.rejects(kilo.call("GET", "/bad"), (err) => err.status === 503 && !err.message.includes("private"))
})

test("REST timeout includes response body and caller cancellation", { timeout: 2000 }, async (t) => {
  const kilo = await fixture(t, (_req, res) => { res.writeHead(200); res.flushHeaders() })
  await assert.rejects(kilo.call("GET", "/hang", undefined, { timeoutMs: 30 }), { name: "TimeoutError" })
  const controller = new AbortController()
  const pending = kilo.call("GET", "/hang", undefined, { signal: controller.signal })
  controller.abort(new Error("private cancellation reason"))
  await assert.rejects(pending, (err) => err.name === "AbortError" && !err.message.includes("private"))
})

test("SSE interruption fails listeners and readiness is not stale", { timeout: 4000 }, async (t) => {
  let stream
  let connections = 0
  const kilo = await fixture(t, (_req, res) => {
    connections++
    if (connections > 1) return
    stream = res
    res.writeHead(200, { "content-type": "text/event-stream" }); res.flushHeaders()
  })
  const events = []
  kilo.listen("s", (event) => events.push(event))
  await kilo.start()
  stream.end()
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(events[0]?.type, "session.error")
  assert.equal(events[0]?.properties.error.name, "MessageAbortedError")
  const controller = new AbortController()
  const ready = kilo.start({ signal: controller.signal })
  controller.abort()
  await assert.rejects(ready, { name: "AbortError" })
  await kilo.stop()
  const before = connections
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(connections, before)
})

test("start can be cancelled before readiness and stop rejects pending starts", { timeout: 2000 }, async (t) => {
  const kilo = await fixture(t, () => {})
  const controller = new AbortController()
  const pending = kilo.start({ signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, { name: "AbortError" })
  const next = kilo.start()
  const rejected = assert.rejects(next, { name: "AbortError" })
  await kilo.stop()
  await rejected
})

test("REST default timeout is bounded and malformed JSON is sanitized", { timeout: 2000 }, async (t) => {
  const kilo = await fixture(t, (req, res) => { if (req.url !== "/hang") res.end("private malformed body") }, { timeoutMs: 25 })
  await assert.rejects(kilo.call("GET", "/hang"), { name: "TimeoutError" })
  await assert.rejects(kilo.call("GET", "/json"), (err) => !err.message.includes("private"))
  await assert.rejects(kilo.call("GET", "/json", undefined, { signal: AbortSignal.abort(new Error("private")) }), { name: "AbortError" })
})

test("SSE decodes CRLF across chunks and isolates listeners", { timeout: 2000 }, async (t) => {
  let stream
  const kilo = await fixture(t, (_req, res) => {
    stream = res
    res.writeHead(200, { "content-type": "text/event-stream" }); res.flushHeaders()
  })
  await kilo.start()
  const events = []
  kilo.listen("bad", () => { throw new Error("listener failure") })
  kilo.listen("good", (event) => events.push(event))
  stream.write('data: {"type":"session.idle","properties":{"sessionID":"good"}}\r')
  await new Promise((resolve) => setTimeout(resolve, 10))
  stream.write('\n\r')
  await new Promise((resolve) => setTimeout(resolve, 10))
  stream.write('\n')
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(events[0]?.type, "session.idle")
  stream.end()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(events.at(-1)?.type, "session.error")
})
