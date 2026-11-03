import test from "node:test"
import assert from "node:assert/strict"
import { createQuotaClient, parseByokModels, parseChatGptStatus, requestUpstream, tokenOf } from "./quota.mjs"

const auth = { type: "api", key: "secret-kilo-key" }
const models = { data: [
  { id: "openai/gpt-6.1-sol", hasUserByokAvailable: true },
  { id: "openai/gpt-6.1-sol-pro" },
  { id: "anthropic/claude-x", hasUserByokAvailable: true },
] }

test("BYOK models are OpenAI models the gateway tags for this caller", () => {
  assert.deepEqual(parseByokModels(models), ["gpt-6.1-sol"])
  assert.deepEqual(parseByokModels({ data: [] }), [])
  assert.equal(parseByokModels({ nope: 1 }), null)
})

test("token comes from api key or device-flow oauth access", () => {
  assert.equal(tokenOf(auth), "secret-kilo-key")
  assert.equal(tokenOf({ type: "oauth", access: "a", refresh: "a", expires: 1 }), "a")
  assert.equal(tokenOf({ type: "oauth" }), undefined)
  assert.equal(tokenOf(null), null)
})

test("query reports profile, balance and BYOK state without leaking secrets", async () => {
  const seen = []
  const client = createQuotaClient({ request: async ({ url, token, organizationId }) => {
    seen.push({ url, token, organizationId })
    if (url.endsWith("/profile")) return { status: 200, data: { user: { email: "me@example.com" }, secret: "PRIVATE" } }
    if (url.endsWith("/balance")) return { status: 200, data: { balance: 3.5 } }
    if (url.includes("/trpc/openAiChatGpt.status")) return { status: 200, data: { result: { data: { state: "connected", email: "gpt@example.com", subject: "PRIVATE-SUBJECT", connectedAt: "2026-11-03T10:45:24.192Z" } } } }
    return { status: 200, data: models }
  } })
  const value = await client.query({ auth, proxy: "http://127.0.0.1:1" })
  assert.equal(value.provider, "kilo")
  assert.equal(value.email, "me@example.com")
  assert.equal(value.balance, 3.5)
  assert.deepEqual(value.byok, { connected: true, models: ["gpt-6.1-sol"] })
  assert.deepEqual(value.chatgpt, { state: "connected", email: "gpt@example.com", connectedAt: "2026-11-03T10:45:24.192Z", usageLimit: null })
  assert.deepEqual(value.errors, [])
  assert.ok(seen.some((s) => s.url === "https://api.kilo.ai/api/trpc/openAiChatGpt.status?input=" + encodeURIComponent('{"json":{}}')))
  assert.ok(seen.every((s) => s.token === "secret-kilo-key" && !s.organizationId))
  assert.ok(seen.some((s) => s.url === "https://ai-gateway.kilo.ai/api/v1/models"))
  assert.doesNotMatch(JSON.stringify(value), /PRIVATE|secret-kilo-key/)
})

test("ChatGPT status keeps state, identity and recorded plan limit only", () => {
  assert.equal(parseChatGptStatus({ result: { data: { state: "weird" } } }), null)
  assert.equal(parseChatGptStatus(null), null)
  assert.deepEqual(parseChatGptStatus({ result: { data: { json: { state: "connected", usageLimit: { reachedAt: "2026-11-03T10:00:00Z", resetsAt: null, code: "usage_limit_reached" } } } } }).usageLimit, { reachedAt: "2026-11-03T10:00:00.000Z", resetsAt: null, code: "usage_limit_reached" })
  assert.equal(parseChatGptStatus({ result: { data: { state: "error", errorMessage: "reconnect" } } }).errorMessage, "reconnect")
})

test("a ChatGPT connection in error state is not BYOK-ready even if models are tagged", async () => {
  const client = createQuotaClient({ request: async ({ url }) => url.includes("/trpc/") ? { status: 200, data: { result: { data: { state: "error" } } } } : { status: 200, data: url.endsWith("/models") ? models : {} } })
  assert.equal((await client.query({ auth })).byok.connected, false)
})

test("org-scoped logins check that org's model tags", async () => {
  const urls = []
  const client = createQuotaClient({ request: async ({ url, organizationId }) => { urls.push([url, organizationId]); return { status: 200, data: url.endsWith("/models") ? { data: [] } : {} } } })
  const value = await client.query({ auth: { type: "oauth", access: "t", refresh: "t", expires: 1, accountId: "org-1" } })
  assert.ok(urls.some(([url, org]) => url === "https://ai-gateway.kilo.ai/api/v1/organizations/org-1/models" && org === "org-1"))
  assert.deepEqual(value.byok, { connected: false, models: [] })
})

test("invalid tokens and unreachable endpoints stay unknown, never success", async () => {
  const value = await createQuotaClient({ request: async () => ({ status: 401, data: { token: "PRIVATE" } }) }).query({ auth })
  assert.equal(value.authInvalid, true)
  assert.equal(value.balance, null)
  assert.equal(value.byok, null)
  assert.ok(value.errors.some((e) => e.code === "unauthorized"))
  const down = await createQuotaClient({ request: async () => { throw new Error("down") } }).query({ auth })
  assert.equal(down.byok, null)
  assert.doesNotMatch(JSON.stringify(value), /PRIVATE/)
})

test("missing credentials are rejected before any request", async () => {
  await assert.rejects(createQuotaClient({ request: () => assert.fail("no request") }).query({ auth: null }), (err) => err.status === 409)
})

test("upstream requests are restricted to the read-only Kilo endpoints", () => {
  for (const url of ["https://chatgpt.com/backend-api/wham/usage", "https://api.kilo.ai/api/profile/../x", "http://api.kilo.ai/api/profile", "https://ai-gateway.kilo.ai/api/v1/responses"])
    assert.throws(() => requestUpstream({ url }), /unsupported upstream URL/)
})

test("proxy test treats auth errors as reachable and 407 as failure", async () => {
  assert.equal((await createQuotaClient({ request: async () => ({ status: 401 }) }).testProxy("http://p:1")).ok, true)
  assert.equal((await createQuotaClient({ request: async () => ({ status: 407 }) }).testProxy("http://p:1")).ok, false)
  assert.equal((await createQuotaClient({ request: async () => { throw new Error("x") } }).testProxy("http://p:1")).ok, false)
})
