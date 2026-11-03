import test from "node:test"
import assert from "node:assert/strict"
import { createQuotaClient, parseQuotaWindow, parseResetCredits } from "./quota.mjs"

test("quota windows distinguish unknown from zero and preserve upstream resets", () => {
  assert.equal(parseQuotaWindow({}), null)
  assert.deepEqual(parseQuotaWindow({ used_percent: 0, limit_window_seconds: 18000, reset_at: 2000000000 }), { usedPercent: 0, windowSeconds: 18000, resetAt: 2000000000 })
  assert.equal(parseQuotaWindow({ used_percent: 101 }), null)
  assert.equal(parseResetCredits({}), null)
  assert.deepEqual(parseResetCredits({ available_count: 0 }), { availableCount: 0 })
})

const auth = { type: "oauth", access: "secret-access", accountId: "account", expires: Date.now() + 600000 }
test("quota queries produce only safe normalized fields", async () => {
  const client = createQuotaClient({ request: async ({ path }) => ({ status: 200, data: path.endsWith("/usage") ? { plan_type: "plus", rate_limit: { allowed: true, primary_window: { used_percent: 25, reset_at: 2000000000 } }, secret: "PRIVATE" } : path.endsWith("/user") ? { settings: { can_consume_personal_credits_chatpass: false } } : { available_count: 2 } }) })
  const value = await client.query({ auth })
  assert.equal(value.primary.usedPercent, 25)
  assert.equal(value.secondary, null)
  assert.equal(value.credits.enabled, false)
  assert.equal(value.resetCredits.availableCount, 2)
  assert.doesNotMatch(JSON.stringify(value), /PRIVATE|secret-access/)
})

test("unavailable and malformed upstream data remain unknown", async () => {
  const value = await createQuotaClient({ request: async () => ({ status: 403, data: { token: "PRIVATE" } }) }).query({ auth })
  assert.equal(value.primary, null)
  assert.equal(value.resetCredits, null)
  assert.equal(value.credits.supported, false)
  assert.ok(value.errors.length > 0)
  assert.doesNotMatch(JSON.stringify(value), /PRIVATE/)
})

async function queryCredits(credits, { usageStatus = 200, settingsStatus = 200 } = {}) {
  return (await createQuotaClient({ request: async ({ method, path }) => {
    assert.equal(method, "GET")
    if (path === "/wham/usage") return { status: usageStatus, data: { rate_limit: { allowed: true }, credits } }
    if (path === "/settings/user") return { status: settingsStatus, data: { settings: { can_consume_personal_credits_chatpass: false }, credits: { balance: 999 } } }
    return { status: 200, data: { available_count: 2 } }
  } }).query({ auth })).credits
}

test("balance evidence is independent of the credits spending switch", async () => {
  assert.deepEqual(await queryCredits({ balance: "12.50", has_credits: true, unlimited: false, secret: "PRIVATE", currency: "USD" }), {
    supported: true, enabled: false, balance: 12.5, hasCredits: true, unlimited: false,
  })
  assert.deepEqual(await queryCredits({ balance: "0", has_credits: false, unlimited: false }, { settingsStatus: 403 }), {
    supported: false, enabled: null, balance: 0, hasCredits: false, unlimited: false,
  })
})

test("balance accepts only finite nonnegative numbers and strict numeric strings", async () => {
  for (const [balance, expected] of [[0, 0], [3.25, 3.25], ["0", 0], ["3.25", 3.25], ["1e2", 100], ["1e-2", 0.01]]) {
    assert.equal((await queryCredits({ balance })).balance, expected)
  }
  for (const balance of [null, undefined, false, true, "", " ", " 1", "1 ", "0x10", "12 credits", "NaN", "Infinity", "1e999", "-1", -1, NaN, Infinity, {}, []]) {
    assert.equal((await queryCredits({ balance })).balance, null, String(balance))
  }
})

test("unknown credit schema never manufactures balances or boolean flags", async () => {
  for (const credits of [undefined, null, [], "0", {}, { has_credits: false }, { balance: {}, has_credits: "false", unlimited: 1 }]) {
    const value = await queryCredits(credits)
    assert.equal(value.balance, null)
    assert.equal(value.hasCredits, credits?.has_credits === false ? false : null)
    assert.equal(value.unlimited, null)
  }
  assert.deepEqual(await queryCredits({ balance: 10, has_credits: true, unlimited: true }, { usageStatus: 403 }), {
    supported: true, enabled: false, balance: null, hasCredits: null, unlimited: null,
  })
  assert.equal((await queryCredits({ unlimited: true })).balance, null)
  assert.equal((await queryCredits({ unlimited: true })).unlimited, true)
})

test("reset cards retain nearest validated expiry with an authoritative count", () => {
  const first = Date.parse("2026-11-30T19:25:16.412146Z")
  const second = Date.parse("2026-12-01T23:10:50.015008Z")
  assert.deepEqual(parseResetCredits({ available_count: 2, credits: [
    { expires_at: "2026-12-01T23:10:50.015008Z", status: "available", reset_type: "codex_rate_limits", secret: "PRIVATE" },
    { expires_at: "2026-11-30T19:25:16.412146Z", status: "available", reset_type: "codex_rate_limits" },
    { expires_at: "2026-01-01", status: "used" },
  ] }), { availableCount: 2, expiresAt: first, expiries: [second, first] })
})

test("reset card arrays and nested wrapper aliases filter unavailable cards", () => {
  const items = [
    { resetType: "CODEX_RATE_LIMITS", status: "AVAILABLE", expiresAt: "2026-12-01" },
    { reset_type: "rate_limit_reset_credit", expires_at: 2000000000 },
    { expires_at: 2000000000000 },
    { status: "used", expires_at: "2026-01-01" },
    { status: "expired", expires_at: "2026-01-01" },
    { used: true, expires_at: "2026-01-01" },
    { reset_type: "other", expires_at: "2026-01-01" },
    { status: 1, expires_at: "2026-01-01" },
    { reset_type: {}, expires_at: "2026-01-01" },
  ]
  const expected = { availableCount: 3, expiresAt: Date.parse("2026-12-01"), expiries: [Date.parse("2026-12-01"), 2000000000000, 2000000000000] }
  assert.deepEqual(parseResetCredits(items), expected)
  for (const key of ["credits", "rate_limit_reset_credits", "items", "data"]) {
    assert.deepEqual(parseResetCredits({ [key]: items }), expected)
    assert.deepEqual(parseResetCredits({ [key]: { credits: items } }), expected)
    assert.deepEqual(parseResetCredits({ [key]: { credits: [] } }), { availableCount: 0 })
  }
})

test("missing or malformed card expiry does not fabricate a timestamp or balance count", () => {
  for (const expires_at of [undefined, null, true, {}, [], "not-a-date", "12", "2026-02-30", -1, 0, Infinity, 1e100]) {
    assert.deepEqual(parseResetCredits({ credits: [{ expires_at }] }), { availableCount: 1 })
  }
  for (const value of [{ credits: { balance: "0" } }, { data: { credits: { balance: 1 } } }, { credits: [null] }, { credits: [[]] }, { available_count: null, credits: [] }, { available_count: "2" }, { available_count: -1 }]) {
    assert.equal(parseResetCredits(value), null)
  }
  assert.deepEqual(parseResetCredits({ available_count: 0, credits: [{ expires_at: "2026-12-01" }] }), { availableCount: 0 })
  assert.deepEqual(parseResetCredits({ available_count: 2 }), { availableCount: 2 })
})

test("credits mutation is at most once and must be verified", async () => {
  const calls = []
  let enabled = false
  const client = createQuotaClient({ request: async (input) => {
    calls.push(input)
    if (input.method === "PATCH") { enabled = true; return { status: 200, data: {} } }
    return { status: 200, data: input.path.endsWith("/apps") ? { items: [{ id: "oaiapp_Abz1xcqSQAvvIwtxyemZbXBJ" }] } : { settings: { can_consume_personal_credits_chatpass: enabled } } }
  } })
  const result = await client.setCredits({ auth, enabled: true })
  assert.equal(result.status, "confirmed")
  assert.equal(calls.filter((c) => c.method === "PATCH").length, 1)
  assert.match(calls.find((c) => c.method === "PATCH").path, /feature=can_consume_personal_credits_chatpass/)
})

test("reset uses stable idempotency id and ambiguous result is never retried", async () => {
  let writes = 0
  const client = createQuotaClient({ request: async (input) => {
    if (input.method === "POST") { writes++; assert.equal(input.body.redeem_request_id, "request-id"); return { status: 200, data: {} } }
    return { status: 200, data: { available_count: 1 } }
  } })
  const result = await client.reset({ auth, requestId: "request-id" })
  assert.equal(writes, 1)
  assert.equal(result.status, "unknown")
})

test("expired auth cannot invoke a second refresh owner or mutate upstream", async () => {
  const client = createQuotaClient({ request: async () => { throw new Error("must not run") } })
  await assert.rejects(client.query({ auth: { ...auth, expires: 1 } }), (err) => err.code === "auth_refresh_required")
})
