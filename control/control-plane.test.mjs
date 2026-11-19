import test from "node:test"
import assert from "node:assert/strict"
import { createControlStore } from "./control-store.mjs"
import { createControlPlane } from "./control-plane.mjs"

function fixture(t, overrides = {}) {
  const store = createControlStore({ file: ":memory:", key: "test-key".repeat(8) })
  t.after(() => store.close())
  const runtimes = {
    status: () => ({ state: "stopped", active: 0 }), busy: () => false,
    start: async () => ({}), stop: async () => {},
    readAuth: async (id) => store.getAccountAuth(id),
    async *runTurn() { yield { type: "text", delta: "OK" }; yield { type: "done", finish: "stop", usage: { input: 2, output: 1 } } },
    ...overrides.runtimes,
  }
  const quota = { query: async () => ({ primary: { usedPercent: 20 }, errors: [], checkedAt: Date.now() }), testProxy: async () => ({ ok: true }), setCredits: async () => ({ status: "confirmed" }), reset: async () => ({ status: "confirmed", windowsReset: 1 }), ...overrides.quota }
  const plane = createControlPlane({ store, runtimes, quota, config: { model: "test", port: 8790, maxConcurrent: 4, thresholdTokens: 0, apiKey: "public-key-example-sensitive", ...overrides.config }, getModels: overrides.getModels, settingsManager: overrides.settingsManager, hidden: overrides.hidden })
  async function request(method, path, body = {}) {
    const res = { writeHead(status) { this.status = status }, end(value) { this.body = JSON.parse(value) } }
    await plane.handle({ method }, res, new URL(path, "http://localhost"), async () => body)
    return res
  }
  return { plane, store, request }
}

const jwt = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.SIGNATURE`
test("imports Kilo keys, deduplicates by Kilo user and never returns tokens", async (t) => {
  const { request, store } = fixture(t)
  const key = jwt({ kiloUserId: "user-1" }), other = jwt({ kiloUserId: "user-1", nonce: 2 })
  const first = await request("POST", "/admin/control/accounts/import", { data: [key, { key: other }] })
  assert.equal(first.status, 200)
  assert.equal(first.body.imported.length, 1)
  assert.equal(first.body.errors[0].message, "account identity already exists")
  assert.doesNotMatch(JSON.stringify(first.body), /SIGNATURE/)
  assert.deepEqual(store.getAccountAuth(first.body.imported[0].id), { type: "api", key })
})

test("proxy import deduplicates, masks secrets and prevents deleting a bound proxy", async (t) => {
  const { request } = fixture(t)
  const first = await request("POST", "/admin/control/proxies/import", { text: "http://u:SECRET@proxy.test:8080" })
  assert.doesNotMatch(JSON.stringify(first.body), /SECRET/)
  const proxyId = first.body.imported[0].id
  await request("POST", "/admin/control/accounts", { name: "account", proxyId })
  await assert.rejects(request("DELETE", `/admin/control/proxies/${proxyId}`), (err) => err.status === 409)
})

test("quota persists the Kilo snapshot and account email", async (t) => {
  const { request, store } = fixture(t, { quota: { query: async () => ({ provider: "kilo", email: "me@example.com", balance: 0, byok: { connected: true, models: ["test"] }, errors: [], checkedAt: Date.now() }) } })
  const account = store.createAccount({ name: "account" })
  const result = await request("POST", `/admin/control/accounts/${account.id}/quota`)
  assert.deepEqual(result.body.quota.byok, { connected: true, models: ["test"] })
  assert.equal(store.getAccount(account.id).email, "me@example.com")
})

test("credits toggle stays retired; reset needs an imported ChatGPT credential", async (t) => {
  const { request, store } = fixture(t, { quota: { reset: () => assert.fail("must not dispatch"), setCredits: () => assert.fail("must not dispatch") } })
  const account = store.createAccount({ name: "account" })
  await assert.rejects(request("PATCH", `/admin/control/accounts/${account.id}/credits`, { confirm: true, enabled: true, requestId: "test-request-12345678" }), (err) => err.status === 410)
  await assert.rejects(request("POST", `/admin/control/accounts/${account.id}/reset`, { confirm: true, requestId: "test-request-12345678" }), (err) => err.code === "chatgpt_credential_required")
  assert.equal(store.uncertainAction(account.id), null, "no operation is recorded before the credential check")
})

const credentialFor = (store, id, expires = Date.now() + 86400_000) => store.setChatGptAuth(id, { access: "chatgpt-access", accountId: "acct", email: "me@example.com", plan: "plus", expires })

test("reset consumes once per request id with the ChatGPT credential and re-reads quota", async (t) => {
  let resets = 0, seen
  const { request, store } = fixture(t, { quota: { reset: async (options) => { resets++; seen = options; return { status: "confirmed", windowsReset: 2, dispatched: true } } } })
  const account = store.createAccount({ name: "account" })
  credentialFor(store, account.id)
  const path = `/admin/control/accounts/${account.id}/reset`
  await assert.rejects(request("POST", path), (err) => err.status === 400)
  const body = { confirm: true, requestId: "test-request-12345678" }
  const first = await request("POST", path, body)
  await request("POST", path, body)
  assert.equal(resets, 1)
  assert.equal(first.body.windowsReset, 2)
  assert.equal(seen.chatgpt.accountId, "acct")
  assert.equal(seen.requestId, body.requestId)
})

test("an uncertain reset blocks fresh request ids until acknowledged", async (t) => {
  let resets = 0
  const { request, store } = fixture(t, { quota: { reset: async () => { resets++; return { status: "unknown", dispatched: true } } } })
  const account = store.createAccount({ name: "account" })
  credentialFor(store, account.id)
  const path = `/admin/control/accounts/${account.id}/reset`
  await request("POST", path, { confirm: true, requestId: "first-request-12345678" })
  await assert.rejects(request("POST", path, { confirm: true, requestId: "second-request-12345678" }), (err) => err.status === 409)
  assert.equal(resets, 1)
  await request("POST", "/admin/control/actions/first-request-12345678/acknowledge", { confirm: true })
  await request("POST", path, { confirm: true, requestId: "third-request-12345678" })
  assert.equal(resets, 2)
})

test("reset-credits query uses the credential and refuses expired ones", async (t) => {
  const { request, store } = fixture(t, { quota: { resetCredits: async ({ chatgpt }) => ({ availableCount: chatgpt.accountId === "acct" ? 2 : 0, expiresAt: 5, checkedAt: 1 }) } })
  const account = store.createAccount({ name: "account" })
  store.updateAccount(account.id, { quota: { provider: "kilo", chatgptUsage: { plan: "plus" } } })
  await assert.rejects(request("POST", `/admin/control/accounts/${account.id}/reset-credits`), (err) => err.code === "chatgpt_credential_required")
  credentialFor(store, account.id, Date.now() - 1)
  await assert.rejects(request("POST", `/admin/control/accounts/${account.id}/reset-credits`), (err) => err.code === "chatgpt_token_expired")
  credentialFor(store, account.id)
  const result = await request("POST", `/admin/control/accounts/${account.id}/reset-credits`)
  assert.equal(result.body.resetCredits.availableCount, 2)
  assert.equal(store.getAccount(account.id).quota.chatgptUsage.resetCredits.availableCount, 2)
})

test("scheduling skips accounts without a ChatGPT BYOK link for the model", async (t) => {
  const { plane, store } = fixture(t)
  const kilo = (byok) => ({ provider: "kilo", byok, errors: [] })
  const none = store.createAccount({ name: "none", authState: "ready" }); store.updateAccount(none.id, { quota: kilo({ connected: false, models: [] }) })
  const other = store.createAccount({ name: "other", authState: "ready" }); store.updateAccount(other.id, { quota: kilo({ connected: true, models: ["gpt-x"] }) })
  const good = store.createAccount({ name: "good", authState: "ready" }); store.updateAccount(good.id, { quota: kilo({ connected: true, models: ["test"] }) })
  for (let i = 0; i < 3; i++) assert.equal(plane.selectAccount({ model: "test" }).accountId, good.id)
  assert.throws(() => plane.selectAccount({ model: "test" }, none.id), (err) => err.code === "byok_unavailable")
  assert.throws(() => plane.selectAccount({ model: "test" }, other.id), (err) => err.code === "byok_unavailable")
  const unknown = store.createAccount({ name: "unchecked", authState: "ready" })
  assert.equal(plane.selectAccount({ model: "test" }, unknown.id).accountId, unknown.id)
})

test("routing pins account continuations and records usage", async (t) => {
  const { plane, store } = fixture(t)
  const first = store.createAccount({ name: "one", authState: "ready" })
  const second = store.createAccount({ name: "two", authState: "ready" })
  const turn = plane.selectAccount({ model: "test", history: [], tools: [] }, first.id)
  assert.equal(turn.accountId, first.id)
  await Array.fromAsync(plane.runTurn(turn))
  assert.equal(store.listUsage()[0].accountId, first.id)
  assert.equal(store.overview().requestCount, 1)
  assert.throws(() => plane.selectAccount(turn, second.id), (err) => err.status === 409)
  store.updateAccount(first.id, { enabled: false })
  assert.throws(() => plane.selectAccount(turn), (err) => err.status === 409)
})

test("proxy/account mutations cannot race active runtime or authorization", async (t) => {
  const { request, store } = fixture(t, { runtimes: { busy: () => true } })
  const account = store.createAccount({ name: "account" })
  await assert.rejects(request("PATCH", `/admin/control/accounts/${account.id}`, { enabled: false }), (err) => err.status === 409)
})

test("stateless Chat tool output stays on the account which issued its call", async (t) => {
  const { plane, store } = fixture(t, { runtimes: { async *runTurn() { yield { type: "tool_call", id: "native-call", name: "f", arguments: "{}" }; yield { type: "done", finish: "tool_calls" } } } })
  store.createAccount({ name: "one", authState: "ready" })
  const second = store.createAccount({ name: "two", authState: "ready" })
  await Array.fromAsync(plane.runTurn({ accountId: second.id, model: "test", history: [], tools: [] }))
  const resumed = plane.selectAccount({ model: "test", history: [{ role: "assistant", calls: [{ id: "native-call", name: "f", arguments: "{}", output: "ok" }] }], tools: [] })
  assert.equal(resumed.accountId, second.id)
})

test("deleting an account locks scheduling until files and metadata are removed", async (t) => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const { plane, request, store } = fixture(t, { runtimes: { remove: () => gate } })
  const account = store.createAccount({ name: "delete", authState: "ready" })
  const deleting = request("DELETE", `/admin/control/accounts/${account.id}`)
  await new Promise(setImmediate)
  assert.throws(() => plane.selectAccount({ accountId: account.id }), (err) => err.status === 409)
  release()
  await deleting
  assert.equal(store.listAccounts().length, 0)
})

test("confirmed verification bypasses stale cached quota but normal generation does not", async (t) => {
  const { plane, request, store } = fixture(t)
  const account = store.createAccount({ name: "blocked", authState: "ready" })
  store.updateAccount(account.id, { quota: { allowed: false, limitReached: true } })
  assert.throws(() => plane.selectAccount({ accountId: account.id }), (err) => err.status === 429)
  const verified = await request("POST", `/admin/control/accounts/${account.id}/verify`, { confirm: true })
  assert.equal(verified.body.verified, true)
  assert.deepEqual(store.getAccount(account.id).quota, { allowed: null, limitReached: null })
})

test("verification model catalog exposes model IDs without provider secrets", async (t) => {
  const { request } = fixture(t, { getModels: async () => [{ id: "test", name: "Default", key: "PRIVATE" }, { id: "other", name: "Other" }] })
  const res = await request("GET", "/admin/control/models")
  assert.equal(res.status, 200)
  assert.equal(res.body.defaultModel, "test")
  assert.deepEqual(res.body.models.map(({ id, name }) => ({ id, name })), [{ id: "test", name: "Default" }, { id: "other", name: "Other" }])
  assert.doesNotMatch(JSON.stringify(res.body), /PRIVATE/)
})

test("verification forwards selected model and edited prompt and returns response metrics", async (t) => {
  let received
  const { request, store } = fixture(t, { runtimes: { async *runTurn(id, turn) {
    received = turn
    yield { type: "text", delta: "Hello " }
    yield { type: "text", delta: "world" }
    yield { type: "done", finish: "stop", usage: { input: 3, output: 2, reasoning: 1, cache: { read: 5, write: 0 } } }
  } } })
  const account = store.createAccount({ name: "test", authState: "ready" })
  const res = await request("POST", `/admin/control/accounts/${account.id}/verify`, { confirm: true, model: "openai/other", prompt: "edited input" })
  assert.equal(received.model, "other")
  assert.equal(received.history[0].text, "edited input")
  assert.equal(res.body.outputText, "Hello world")
  assert.equal(res.body.model, "other")
  assert.equal(res.body.status, "completed")
  assert.equal(res.body.finishReason, "stop")
  assert.ok(res.body.durationMs >= 0)
  assert.ok(res.body.firstTokenMs >= 0)
  assert.deepEqual(res.body.usage, { inputTokens: 3, outputTokens: 2, totalTokens: 5, reasoningTokens: 1, cacheReadTokens: 5, cacheWriteTokens: 0 })
})

test("verification defaults prompt to hi and rejects invalid form values before inference", async (t) => {
  let calls = 0, prompt
  const { request, store } = fixture(t, { runtimes: { async *runTurn(id, turn) { calls++; prompt = turn.history[0].text; yield { type: "done", finish: "stop" } } } })
  const account = store.createAccount({ name: "test", authState: "ready" })
  const path = `/admin/control/accounts/${account.id}/verify`
  const res = await request("POST", path, { confirm: true })
  assert.equal(prompt, "hi")
  assert.equal(res.body.firstTokenMs, null)
  assert.equal(res.body.usage.inputTokens, null)
  for (const body of [{ confirm: true, prompt: " " }, { confirm: true, prompt: "x".repeat(16001) }, { confirm: true, model: "anthropic/other" }, { confirm: true, model: {} }])
    await assert.rejects(request("POST", path, body), (err) => err.status === 400)
  assert.equal(calls, 1)
})

test("truncated and interrupted verification cannot report success or clear quota", async (t) => {
  for (const terminal of [undefined, { type: "done", finish: "length" }, { type: "error", status: 429, code: "upstream_rate_limited", message: "upstream limit" }]) {
    const { request, store } = fixture(t, { runtimes: { async *runTurn() { yield { type: "text", delta: "partial" }; if (terminal) yield terminal } } })
    const account = store.createAccount({ name: "test", authState: "ready" })
    store.updateAccount(account.id, { quota: { allowed: false } })
    const res = await request("POST", `/admin/control/accounts/${account.id}/verify`, { confirm: true })
    assert.equal(res.body.verified, false)
    assert.equal(res.body.outputText, "partial")
    assert.notEqual(store.getAccount(account.id).quota, null)
    assert.ok(res.body.durationMs >= 0)
    if (!terminal) assert.equal(res.status, 502)
    if (terminal?.type === "error") assert.equal(res.status, 429)
    if (terminal?.finish === "length") assert.equal(res.body.status, "incomplete")
  }
})

test("confirmed deletion cancels a stale authorization lock but never active inference", async (t) => {
  let active = 0, stopped
  const { request, store } = fixture(t, { runtimes: { busy: () => true, status: () => ({ state: "running", active }), stop: async (id, options) => { stopped = options } } })
  const account = store.createAccount({ name: "authorization pending", authState: "ready" })
  active = 1
  await assert.rejects(request("DELETE", `/admin/control/accounts/${account.id}`), (err) => err.status === 409)
  assert.equal(stopped, undefined)
  active = 0
  const deleted = await request("DELETE", `/admin/control/accounts/${account.id}`)
  assert.equal(deleted.body.deleted, true)
  assert.equal(stopped.cancelAuthorization, true)
})

test("settings edits go through the env writer and return effective values", async (t) => {
  const values = { defaultModel: "test", maxConcurrent: 4, maxRunningRuntimes: 8, accountImportLimit: 500 }
  const { request } = fixture(t, { settingsManager: { read: () => values, update: async (patch) => { Object.assign(values, patch); return { settings: { ...values }, updated: Object.keys(patch) } } } })
  const saved = await request("PATCH", "/admin/control/settings", { defaultModel: "other", maxConcurrent: 2, maxRunningRuntimes: 3, accountImportLimit: 10 })
  assert.equal(saved.body.settings.defaultModel, "other")
  const actual = await request("GET", "/admin/control/settings")
  assert.equal(actual.body.defaultModel, "other")
  assert.equal(actual.body.maxConcurrent, 2)
  assert.equal(actual.body.limits.maxRunningRuntimes, 3)
  assert.equal(actual.body.limits.accountImport, 10)
})

test("settings mask the API key while explicit reveal is audited without storing the key", async (t) => {
  const { request, store } = fixture(t)
  const settings = await request("GET", "/admin/control/settings")
  assert.doesNotMatch(JSON.stringify(settings.body), /public-key-example-sensitive/)
  assert.equal(settings.body.apiKeyConfigured, true)
  assert.match(settings.body.apiKeyMasked, /public/)
  assert.equal(settings.body.concurrencyScope, "gateway_all_accounts")
  const key = await request("GET", "/admin/control/api-key")
  assert.equal(key.body.apiKey, "public-key-example-sensitive")
  assert.equal(store.listAudit()[0].action, "api_key.reveal")
  assert.doesNotMatch(JSON.stringify(store.listAudit()), /public-key-example-sensitive/)
})

test("generation concurrency is shared by all accounts including verification", async (t) => {
  const { plane, store } = fixture(t)
  const accounts = [store.createAccount({ name: "one", authState: "ready" }), store.createAccount({ name: "two", authState: "ready" })]
  const active = []
  try {
    for (let i = 0; i < 4; i++) {
      const iterator = plane.runTurn({ accountId: accounts[i % 2].id, model: "test", protocol: "verification", history: [], tools: [] })
      active.push(iterator)
      assert.equal((await iterator.next()).value.type, "text")
    }
    const blocked = await Array.fromAsync(plane.runTurn({ accountId: accounts[1].id, model: "test", history: [], tools: [] }))
    assert.equal(blocked[0].status, 429)
    assert.equal(blocked[0].code, "gateway_busy")
  } finally { for (const iterator of active) await iterator.return() }
  assert.equal(plane.active(accounts[0].id), 0)
})

test("the catalog marks models no account's BYOK link can serve", async (t) => {
  const { request, store } = fixture(t, { getModels: async () => [{ id: "test" }, { id: "both" }, { id: "none" }] })
  assert.deepEqual((await request("GET", "/admin/control/models")).body.models.map((m) => m.usable), [null, null, null])
  const one = store.createAccount({ name: "one", authState: "ready" }), two = store.createAccount({ name: "two", authState: "ready" })
  store.updateAccount(one.id, { quota: { provider: "kilo", byok: { connected: true, models: ["test", "both"] } } })
  store.updateAccount(two.id, { quota: { provider: "kilo", byok: { connected: true, models: ["both"] } } })
  assert.deepEqual((await request("GET", "/admin/control/models")).body.models.map((m) => [m.id, m.usable]), [["test", true], ["both", true], ["none", false]])
})

test("global model selection marks the catalog and rejects disallowed models for every account", async (t) => {
  let generated = 0
  const { plane, request, store } = fixture(t, { config: { allowedModels: ["test"] }, getModels: async () => [{ id: "test", name: "Test" }, { id: "blocked", name: "Blocked" }], runtimes: { async *runTurn() { generated++; yield { type: "done", finish: "stop" } } } })
  const accounts = [store.createAccount({ name: "one", authState: "ready" }), store.createAccount({ name: "two", authState: "ready" })]
  const catalog = await request("GET", "/admin/control/models")
  assert.equal(catalog.body.selectionConfigured, true)
  assert.deepEqual(catalog.body.models.map((m) => [m.id, m.enabled]), [["test", true], ["blocked", false]])
  for (const account of accounts) {
    for (const protocol of ["chat", "responses", "compaction", "verification"]) assert.throws(() => plane.selectAccount({ accountId: account.id, protocol, model: "blocked", quotaProbe: true }), (err) => err.code === "model_not_allowed")
    await assert.rejects(request("POST", `/admin/control/accounts/${account.id}/verify`, { confirm: true, model: "blocked" }), (err) => err.code === "model_not_allowed")
  }
  assert.equal(generated, 0)
  assert.equal(plane.selectAccount({ model: "test" }).model, "test")
})

test("an explicitly empty global model list disables every model", async (t) => {
  const { plane, store } = fixture(t, { config: { allowedModels: [] } })
  store.createAccount({ name: "one", authState: "ready" })
  assert.throws(() => plane.selectAccount({ model: "test" }), (err) => err.code === "model_not_allowed")
})

test("hidden accounts are invisible, unaddressable and never scheduled", async (t) => {
  const hidden = new Set()
  const { plane, request, store } = fixture(t, { hidden })
  const shared = store.createAccount({ name: "shared", authState: "legacy" })
  const real = store.createAccount({ name: "real", authState: "ready" })
  hidden.add(shared.id)
  const list = await request("GET", "/admin/control/accounts")
  assert.deepEqual(list.body.accounts.map((a) => a.id), [real.id])
  assert.equal((await request("GET", "/admin/control/overview")).body.accountCount, 1)
  assert.equal((await request("GET", `/admin/control/accounts/${shared.id}`)).status, 404)
  for (let i = 0; i < 3; i++) assert.equal(plane.selectAccount({ model: "test" }).accountId, real.id)
  assert.throws(() => plane.selectAccount({ model: "test" }, shared.id), (err) => err.status === 404)
})

test("accounts whose ChatGPT plan limit is recorded are skipped until reset", async (t) => {
  const { plane, store } = fixture(t)
  const quota = (usageLimit) => ({ provider: "kilo", byok: { connected: true, models: ["test"] }, chatgpt: { state: "connected", usageLimit }, errors: [] })
  const limited = store.createAccount({ name: "limited", authState: "ready" })
  store.updateAccount(limited.id, { quota: quota({ reachedAt: new Date().toISOString(), resetsAt: new Date(Date.now() + 3600_000).toISOString() }) })
  const recovered = store.createAccount({ name: "recovered", authState: "ready" })
  store.updateAccount(recovered.id, { quota: quota({ reachedAt: new Date(Date.now() - 6 * 3600_000).toISOString(), resetsAt: null }) })
  for (let i = 0; i < 3; i++) assert.equal(plane.selectAccount({ model: "test" }).accountId, recovered.id)
  assert.throws(() => plane.selectAccount({ model: "test" }, limited.id), (err) => err.code === "chatgpt_usage_limit")
  assert.equal(plane.selectAccount({ model: "test", quotaProbe: true }, limited.id).accountId, limited.id)
})

test("an exhausted ChatGPT window from the imported credential pauses scheduling until it resets", async (t) => {
  const { plane, request, store } = fixture(t)
  const usage = (chatgptUsage) => ({ quota: { provider: "kilo", byok: { connected: true, models: ["test"] }, chatgpt: { state: "connected" }, chatgptUsage } })
  const exhausted = store.createAccount({ name: "exhausted", authState: "ready" })
  store.updateAccount(exhausted.id, usage({ primary: { remainingPercent: 0, resetAt: Date.now() + 3600_000 }, secondary: { remainingPercent: 40, resetAt: Date.now() + 86400_000 }, checkedAt: Date.now() }))
  const flagged = store.createAccount({ name: "flagged", authState: "ready" })
  store.updateAccount(flagged.id, usage({ limitReached: true, primary: { remainingPercent: 3 }, checkedAt: Date.now() }))
  const reset = store.createAccount({ name: "reset", authState: "ready" })
  store.updateAccount(reset.id, usage({ primary: { remainingPercent: 0, resetAt: Date.now() - 1000 }, checkedAt: Date.now() - 3600_000 }))
  for (let i = 0; i < 3; i++) assert.equal(plane.selectAccount({ model: "test" }).accountId, reset.id)
  assert.throws(() => plane.selectAccount({ model: "test" }, exhausted.id), (err) => err.code === "chatgpt_usage_limit")
  const views = Object.fromEntries((await request("GET", "/admin/control/accounts")).body.accounts.map((a) => [a.name, a.scheduling]))
  assert.equal(views.exhausted.state, "paused")
  assert.equal(views.exhausted.reason, "chatgpt_usage_limit")
  assert.ok(views.exhausted.until > Date.now())
  assert.equal(views.flagged.state, "paused")
  assert.deepEqual(views.reset, { state: "active" })
})

test("an upstream 429 shows the account as paused, not merely enabled", async (t) => {
  const { request, store } = fixture(t)
  const account = store.createAccount({ name: "a", authState: "ready" })
  store.updateAccount(account.id, { quota: { allowed: false, limitReached: true } })
  const view = (await request("GET", "/admin/control/accounts")).body.accounts[0]
  assert.equal(view.enabled, true)
  assert.deepEqual(view.scheduling, { state: "paused", reason: "account_rate_limited", until: null })
})

test("a quota refresh keeps unexpired per-model parks", async (t) => {
  const { plane, request, store } = fixture(t)
  const account = store.createAccount({ name: "a", authState: "ready" })
  store.updateAccount(account.id, { quota: { modelLimits: { test: Date.now() + 600_000, old: Date.now() - 1000 } } })
  await request("POST", `/admin/control/accounts/${account.id}/quota`)
  assert.deepEqual(Object.keys(store.getAccount(account.id).quota.modelLimits), ["test"])
  assert.throws(() => plane.selectAccount({ model: "test" }), (err) => err.status === 503)
})

test("a ChatGPT credential for another identity imports, is flagged and never pauses scheduling", async (t) => {
  const token = `h.${Buffer.from(JSON.stringify({ iss: "https://auth.openai.com", exp: Math.floor(Date.now() / 1000) + 86400, "https://api.openai.com/auth": { chatgpt_account_id: "acct" }, "https://api.openai.com/profile": { email: "other@example.com" } })).toString("base64url")}.SIG`
  const exhausted = { primary: { remainingPercent: 0, resetAt: Date.now() + 3600_000 }, checkedAt: Date.now() }
  const { plane, request, store } = fixture(t, { quota: { query: async () => ({ provider: "kilo", byok: { connected: true, models: ["test"] }, chatgpt: { state: "connected", email: "linked@example.com" }, chatgptUsage: exhausted, errors: [] }) } })
  const account = store.createAccount({ name: "a", authState: "ready" })
  store.updateAccount(account.id, { quota: { provider: "kilo", chatgpt: { state: "connected", email: "linked@example.com" } } })
  const imported = await request("POST", `/admin/control/accounts/${account.id}/chatgpt`, { data: token })
  assert.equal(imported.status, 200)
  assert.equal(imported.body.account.chatgptCredential.mismatch, true)
  assert.equal(imported.body.account.chatgptCredential.linkedEmail, "linked@example.com")
  assert.equal(store.getAccount(account.id).quota.chatgptUsage.foreign, true)
  assert.deepEqual(imported.body.account.scheduling, { state: "active" })
  assert.equal(plane.selectAccount({ model: "test" }).accountId, account.id)
})

test("usage is paginated newest first with total and clamped page", async (t) => {
  const { request, store } = fixture(t)
  for (let i = 1; i <= 25; i++) store.recordUsage({ protocol: "chat", model: `m${i}`, status: "completed" })
  const first = await request("GET", "/admin/control/usage?page=1&pageSize=10")
  assert.deepEqual([first.body.total, first.body.page, first.body.pageSize, first.body.pages], [25, 1, 10, 3])
  assert.deepEqual(first.body.usage.map((u) => u.model).slice(0, 2), ["m25", "m24"])
  const last = await request("GET", "/admin/control/usage?page=3&pageSize=10")
  assert.deepEqual(last.body.usage.map((u) => u.model), ["m5", "m4", "m3", "m2", "m1"])
  assert.equal((await request("GET", "/admin/control/usage?page=99&pageSize=10")).body.page, 3)
  assert.equal((await request("GET", "/admin/control/usage")).body.pageSize, 20)
  for (const bad of ["pageSize=0", "pageSize=201", "page=0", "page=x"]) await assert.rejects(request("GET", `/admin/control/usage?${bad}`), (err) => err.status === 400)
})

test("a ChatGPT per-model usage limit parks only that model on that account", async (t) => {
  let fail = true
  const { plane, store } = fixture(t, { runtimes: { async *runTurn() {
    if (fail) { yield { type: "error", status: 429, code: "chatgpt_usage_limit", message: "limit" }; return }
    yield { type: "text", delta: "ok" }; yield { type: "done", finish: "stop", usage: {} }
  } } })
  const a = store.createAccount({ name: "a", authState: "ready" })
  for await (const _ of plane.runTurn({ model: "test" })) {}
  fail = false
  assert.ok(store.getAccount(a.id).quota.modelLimits.test > Date.now())
  assert.notEqual(store.getAccount(a.id).quota.limitReached, true)
  assert.throws(() => plane.selectAccount({ model: "test" }), (err) => err.status === 503)
  assert.throws(() => plane.selectAccount({ model: "test" }, a.id), (err) => err.code === "chatgpt_usage_limit")
  assert.equal(plane.selectAccount({ model: "other" }).accountId, a.id)
})

test("ChatGPT credential import is encrypted, summarized and never returned", async (t) => {
  const tokenFor = (email) => `h.${Buffer.from(JSON.stringify({ iss: "https://auth.openai.com", exp: Math.floor(Date.now() / 1000) + 86400, "https://api.openai.com/auth": { chatgpt_account_id: "acct", chatgpt_plan_type: "plus" }, "https://api.openai.com/profile": { email } })).toString("base64url")}.SIGNATURE`
  const token = tokenFor("me@example.com")
  let queried
  const { request, store } = fixture(t, { quota: { query: async (options) => { queried = options; return { provider: "kilo", chatgpt: { state: "connected", email: "me@example.com" }, chatgptUsage: { primary: { remainingPercent: 89 } }, pricing: { test: { input: 0.000002, output: 0.00001, cacheRead: 0.0000002 } }, errors: [] } } } })
  const account = store.createAccount({ name: "a", authState: "ready" })
  store.updateAccount(account.id, { quota: { provider: "kilo", chatgpt: { state: "connected", email: "me@example.com" } } })
  const imported = await request("POST", `/admin/control/accounts/${account.id}/chatgpt`, { data: { type: "sub2api-data", accounts: [{ credentials: { access_token: token, refresh_token: "rt.PRIVATE" } }] } })
  assert.deepEqual({ ...imported.body.account.chatgptCredential, importedAt: 0, expiresAt: 0 }, { imported: true, email: "me@example.com", plan: "plus", expiresAt: 0, expired: false, importedAt: 0, mismatch: false, linkedEmail: "me@example.com" })
  assert.equal(queried.chatgpt.accountId, "acct")
  assert.doesNotMatch(JSON.stringify(imported.body), /SIGNATURE|rt\.PRIVATE/)
  assert.doesNotMatch(JSON.stringify(store.getChatGptAuth(account.id)), /rt\.PRIVATE/)
  store.recordUsage({ accountId: account.id, protocol: "responses", model: "test", status: "completed", inputTokens: 1000, cachedTokens: 600, outputTokens: 100 })
  const view = (await request("GET", "/admin/control/accounts")).body.accounts[0]
  assert.equal(view.cost.last5h.usd, 0.00192)
  assert.equal(view.cost.last7d.requests, 1)
  await request("DELETE", `/admin/control/accounts/${account.id}/chatgpt`)
  assert.equal(store.getChatGptAuth(account.id), null)
})
