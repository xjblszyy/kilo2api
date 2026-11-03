import test from "node:test"
import assert from "node:assert/strict"
import { createAccountAuth } from "./auth.mjs"

const methods = { kilo: [{ type: "api", label: "API key" }, { type: "oauth", label: "Kilo Gateway (Device Authorization)" }] }
function sink() { return { writeHead(status) { this.status = status }, end(body) { this.body = JSON.parse(body) } } }
const request = async (auth, method, path, body = {}) => {
  const res = sink()
  await auth.handle({ method }, res, new URL(path, "http://localhost"), async () => body)
  return res
}

test("device login preserves original method index and invokes callback once", async () => {
  const calls = []
  let finish
  const auth = createAccountAuth({ kilo: { call: async (method, path, body) => {
    calls.push({ method, path, body })
    if (path === "/provider/auth") return methods
    if (path.endsWith("/authorize")) return { url: "https://app.kilo.ai/device-auth?code=TEST", method: "auto", instructions: "Open it and enter code: POLL-SECRET" }
    if (path.endsWith("/callback")) return await new Promise((resolve) => { finish = resolve })
    return { connected: ["kilo"], all: [{ id: "kilo", key: "SECRET", models: { test: {} } }] }
  } } })
  const login = await request(auth, "POST", "/admin/auth/login")
  assert.equal(login.status, 202)
  assert.equal(login.body.method, 1)
  assert.equal(login.body.userCode, "TEST")
  assert.doesNotMatch(JSON.stringify(login.body), /POLL-SECRET/)
  assert.equal(auth.busy, true)
  await assert.rejects(request(auth, "POST", "/admin/auth/login"), (err) => err.status === 409)
  assert.equal(calls.filter((c) => c.path.endsWith("/callback")).length, 1)
  finish(true)
  await new Promise(setImmediate)
  assert.equal(auth.busy, false)
  const status = await request(auth, "GET", "/admin/auth/status")
  assert.equal(status.body.status, "completed")
  const account = await request(auth, "GET", "/admin/account")
  assert.deepEqual(account.body.models, ["test"])
  assert.doesNotMatch(JSON.stringify(account.body), /SECRET/)
})

test("account changes cannot interrupt active inference", async () => {
  const auth = createAccountAuth({ kilo: { call() { throw new Error("must not call") } }, isBusy: () => true })
  await assert.rejects(request(auth, "POST", "/admin/auth/login"), (err) => err.status === 409)
})

test("failed callback is sanitized and requires runtime recovery", async () => {
  const auth = createAccountAuth({ kilo: { call: async (method, path) => {
    if (path === "/provider/auth") return methods
    if (path.endsWith("/authorize")) return { url: "https://app.kilo.ai/device-auth?code=TEST", method: "auto", instructions: "code" }
    throw new Error("secret upstream data")
  } } })
  await request(auth, "POST", "/admin/auth/login")
  await new Promise(setImmediate)
  const status = await request(auth, "GET", "/admin/auth/status")
  assert.equal(status.body.status, "restart_required")
  assert.doesNotMatch(JSON.stringify(status.body), /secret upstream/)
  assert.equal(auth.busy, true)
})

test("non-device auth methods are rejected before starting authorization", async () => {
  const auth = createAccountAuth({ kilo: { call: async () => methods } })
  for (const method of [0, 2, -1, "1"]) await assert.rejects(request(auth, "POST", "/admin/auth/login", { method }), (err) => err.status === 400)
  assert.equal(auth.busy, false)
})

test("authorization URLs outside kilo.ai are refused", async () => {
  for (const url of ["https://auth.openai.com/codex/device", "https://kilo.ai.evil.example/x", "http://app.kilo.ai/x"]) {
    const auth = createAccountAuth({ kilo: { call: async (method, path) => path === "/provider/auth" ? methods : { url, method: "auto", instructions: "code" } } })
    await assert.rejects(request(auth, "POST", "/admin/auth/login"), (err) => err.status === 502)
  }
})
