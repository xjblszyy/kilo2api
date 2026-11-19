import test from "node:test"
import assert from "node:assert/strict"
import { createQuotaClient, parseByokModels, parseChatGptStatus, parseChatGptCredential, parseChatGptUsage, parsePricing, parseResetCredits, requestUpstream, tokenOf } from "./quota.mjs"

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
  for (const url of ["https://chatgpt.com/backend-api/conversation", "https://chatgpt.com/backend-api/wham/usage/x", "https://api.kilo.ai/api/profile/../x", "http://api.kilo.ai/api/profile", "https://ai-gateway.kilo.ai/api/v1/responses"])
    assert.throws(() => requestUpstream({ url }), /unsupported upstream URL/)
})

test("proxy test treats auth errors as reachable and 407 as failure", async () => {
  assert.equal((await createQuotaClient({ request: async () => ({ status: 401 }) }).testProxy("http://p:1")).ok, true)
  assert.equal((await createQuotaClient({ request: async () => ({ status: 407 }) }).testProxy("http://p:1")).ok, false)
  assert.equal((await createQuotaClient({ request: async () => { throw new Error("x") } }).testProxy("http://p:1")).ok, false)
})

const jwt = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.SIGNATURE`
const access = (email, exp = Math.floor(Date.now() / 1000) + 86400) => jwt({ iss: "https://auth.openai.com", exp, "https://api.openai.com/auth": { chatgpt_account_id: "acct-real", chatgpt_plan_type: "plus" }, "https://api.openai.com/profile": { email } })

test("ChatGPT credentials parse from sub2api, Codex and bare-token forms using the token's own claims", () => {
  const token = access("me@example.com")
  const forms = [
    { type: "sub2api-data", accounts: [{ credentials: { access_token: token, refresh_token: "rt.PRIVATE", chatgpt_account_id: "authsess_wrong" } }] },
    { tokens: { access_token: token, refresh_token: "rt", account_id: "x" } },
    { openai: { type: "oauth", access: token, refresh: "r", expires: 1 } },
    token,
    JSON.stringify({ access_token: token }),
  ]
  for (const form of forms) {
    const c = parseChatGptCredential(form, { email: "ME@example.com" })
    assert.deepEqual({ ...c, access: c.access === token }, { access: true, accountId: "acct-real", email: "me@example.com", plan: "plus", expires: c.expires })
    assert.ok(!("refresh" in c), "refresh tokens are never kept")
  }
  assert.equal(parseChatGptCredential(token, { email: "other@example.com" }).email, "me@example.com")
  const both = { accounts: [{ access_token: access("first@example.com") }, { access_token: access("linked@example.com") }] }
  assert.equal(parseChatGptCredential(both, { email: "linked@example.com" }).email, "linked@example.com")
  assert.throws(() => parseChatGptCredential(access("me@example.com", 1)), (e) => e.code === "chatgpt_token_expired")
  assert.throws(() => parseChatGptCredential(jwt({ iss: "https://evil.example" })), /auth\.openai\.com/)
})

test("ChatGPT usage keeps 5h/7d windows with remaining percent, credits and plan", () => {
  const u = parseChatGptUsage({ plan_type: "plus", rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 11, limit_window_seconds: 18000, reset_at: 1793789691 }, secondary_window: { used_percent: 18, limit_window_seconds: 604800, reset_after_seconds: 10 } }, credits: { has_credits: false, unlimited: false, balance: "0" } }, 1000)
  assert.deepEqual(u.primary, { usedPercent: 11, remainingPercent: 89, windowSeconds: 18000, resetAt: 1793789691000 })
  assert.deepEqual(u.secondary, { usedPercent: 18, remainingPercent: 82, windowSeconds: 604800, resetAt: 11000 })
  assert.deepEqual(u.credits, { balance: 0, hasCredits: false, unlimited: false })
  assert.equal(u.plan, "plus")
  assert.equal(parseChatGptUsage({ rate_limit: { primary_window: { used_percent: 140 } } }).primary, null)
})

test("pricing keeps OpenAI models' per-token prices under bare ids", () => {
  assert.deepEqual(parsePricing({ data: [{ id: "openai/gpt-x", pricing: { prompt: "0.000002", completion: "0.00001", input_cache_read: "0.0000002" } }, { id: "anthropic/c", pricing: { prompt: "1", completion: "1" } }] }), { "gpt-x": { input: 0.000002, output: 0.00001, cacheRead: 0.0000002 } })
})

test("query uses the imported ChatGPT credential for subscription usage", async () => {
  const seen = []
  const client = createQuotaClient({ request: async ({ url, headers }) => {
    seen.push({ url, headers })
    if (url.endsWith("/wham/usage")) return { status: 200, data: { plan_type: "plus", rate_limit: { primary_window: { used_percent: 30 } } } }
    return { status: 200, data: url.endsWith("/models") ? { data: [] } : {} }
  } })
  const value = await client.query({ auth, chatgpt: { access: "chatgpt-access", accountId: "acct-real" } })
  assert.equal(value.chatgptUsage.primary.remainingPercent, 70)
  assert.deepEqual(seen.find((s) => s.url.endsWith("/wham/usage")).headers.slice(0, 2), ["Authorization: Bearer chatgpt-access", "ChatGPT-Account-Id: acct-real"])
  assert.doesNotMatch(JSON.stringify(value), /chatgpt-access/)
  const rejected = await createQuotaClient({ request: async ({ url }) => url.endsWith("/wham/usage") ? { status: 401 } : { status: 200, data: {} } }).query({ auth, chatgpt: { access: "x", accountId: "y" } })
  assert.equal(rejected.chatgptUsage.error, "credential_rejected")
})

test("reset cards: count and nearest expiry; unknown stays unknown", () => {
  assert.equal(parseResetCredits({}), null)
  assert.deepEqual(parseResetCredits({ available_count: 0 }), { availableCount: 0 })
  const cards = parseResetCredits({ credits: [{ status: "available", expires_at: "2026-11-20T00:00:00Z" }, { status: "available", expires_at: "2026-11-10T00:00:00Z" }, { status: "used", used: true }] })
  assert.equal(cards.availableCount, 2)
  assert.equal(cards.expiresAt, Date.parse("2026-11-10T00:00:00Z"))
})

test("reset checks available cards, consumes with the request id, and reports uncertainty", async () => {
  const chatgpt = { access: "a", accountId: "acct" }
  const calls = []
  const ok = createQuotaClient({ request: async (o) => { calls.push(o); return o.method === "POST" ? { status: 200, data: { windows_reset: 2 } } : { status: 200, data: { available_count: 1 } } } })
  assert.deepEqual(await ok.reset({ chatgpt, requestId: "r1" }), { status: "confirmed", windowsReset: 2, dispatched: true })
  assert.deepEqual(calls.at(-1).body, { redeem_request_id: "r1" })
  assert.equal(calls.at(-1).url, "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume")
  const none = createQuotaClient({ request: async () => ({ status: 200, data: { available_count: 0 } }) })
  await assert.rejects(none.reset({ chatgpt, requestId: "r2" }), (e) => e.code === "reset_unavailable")
  const flaky = createQuotaClient({ request: async (o) => { if (o.method === "POST") throw new Error("network"); return { status: 200, data: { available_count: 1 } } } })
  assert.deepEqual(await flaky.reset({ chatgpt, requestId: "r3" }), { status: "unknown", dispatched: true })
  await assert.rejects(ok.reset({ requestId: "r4" }), (e) => e.code === "chatgpt_credential_required")
})
