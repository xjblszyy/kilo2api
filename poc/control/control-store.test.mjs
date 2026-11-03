import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { createControlStore } from "./control-store.mjs"

const key = "test-only-key-".repeat(4)
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "control-store-"))
  const file = join(dir, "private", "control.sqlite")
  let store = createControlStore({ file, key })
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  return { file, get store() { return store }, reopen(otherKey = key) { store.close(); store = createControlStore({ file, key: otherKey }); return store } }
}
const invalid = (err) => err.status === 400 && err.code === "invalid_request"
const missing = (err) => err.status === 404 && err.code === "not_found"
const conflict = (err) => err.status === 409

test("requires a strong explicit key and private filesystem permissions", (t) => {
  for (const bad of [undefined, "short", Buffer.alloc(32)]) assert.throws(() => createControlStore({ file: ":memory:", key: bad }), invalid)
  const f = fixture(t)
  assert.equal(statSync(dirname(f.file)).mode & 0o777, 0o700)
  assert.equal(statSync(f.file).mode & 0o777, 0o600)
})

test("account CRUD whitelists metadata, persists quotas and removes encrypted auth", (t) => {
  const f = fixture(t)
  const a = f.store.createAccount({ name: "Personal", email: "test@example.test", accessToken: "DO_NOT_STORE" })
  assert.deepEqual({ ...a, id: "id", createdAt: "date", updatedAt: "date" }, { id: "id", name: "Personal", email: "test@example.test", plan: null, proxyId: null, enabled: true, authState: "pending", identityHash: null, quota: null, quotaCheckedAt: null, lastError: null, createdAt: "date", updatedAt: "date" })
  f.store.setAccountAuth(a.id, { refresh: "FAKE_REFRESH_SECRET", access: "FAKE_ACCESS_SECRET" })
  const updated = f.store.updateAccount(a.id, { name: "Work", quota: { remaining: 17, windows: [1, 2] }, enabled: false, accessToken: "DO_NOT_STORE" })
  assert.equal(updated.name, "Work")
  assert.equal(updated.enabled, false)
  assert.equal(updated.accessToken, undefined)
  const store = f.reopen()
  assert.deepEqual(store.getAccount(a.id).quota, { remaining: 17, windows: [1, 2] })
  assert.deepEqual(store.getAccountAuth(a.id), { refresh: "FAKE_REFRESH_SECRET", access: "FAKE_ACCESS_SECRET" })
  assert.doesNotMatch(JSON.stringify(store.listAccounts()), /SECRET|DO_NOT_STORE/)
  assert.doesNotMatch(readFileSync(f.file).toString(), /FAKE_REFRESH_SECRET|FAKE_ACCESS_SECRET|DO_NOT_STORE/)
  store.setAccountAuth(a.id, null)
  assert.equal(store.getAccountAuth(a.id), null)
  store.setAccountAuth(a.id, { token: "FAKE_AGAIN" })
  store.deleteAccount(a.id)
  assert.equal(store.listAccounts().length, 0)
  assert.throws(() => store.getAccountAuth(a.id), missing)
  assert.throws(() => store.getAccount(a.id), missing)
  assert.throws(() => store.updateAccount(a.id, {}), missing)
  assert.throws(() => store.deleteAccount(a.id), missing)
})

test("tool affinity persists across store reopen and expires safely", (t) => {
  const f = fixture(t)
  const account = f.store.createAccount({ name: "Pinned" })
  f.store.setAffinity("call_1", account.id)
  assert.equal(f.reopen().getAffinity("call_1"), account.id)
  assert.equal(f.store.getAffinity("unknown"), null)
})

test("proxy secrets are encrypted and masked, references are validated", (t) => {
  const f = fixture(t), s = f.store
  const raw = "http://FAKE_PROXY_USER:FAKE_PROXY_PASSWORD@127.0.0.1:8080"
  const p = s.createProxy({ name: "Local", url: raw })
  assert.equal(p.hasCredentials, true)
  assert.equal(p.lastCheck, null)
  assert.doesNotMatch(JSON.stringify(p), /FAKE_PROXY/)
  assert.equal(s.getProxy(p.id, { secret: true }).url, raw)
  assert.doesNotMatch(JSON.stringify(s.listProxies()), /FAKE_PROXY/)
  assert.throws(() => s.createAccount({ name: "bad", proxyId: "missing" }), invalid)
  const a = s.createAccount({ name: "valid", proxyId: p.id })
  assert.throws(() => s.updateAccount(a.id, { proxyId: "missing" }), invalid)
  assert.throws(() => s.deleteProxy(p.id), conflict)
  s.updateProxy(p.id, { name: "Renamed", lastCheck: { ok: true }, url: "socks5://localhost:9000" })
  assert.equal(s.getProxy(p.id).hasCredentials, false)
  assert.deepEqual(s.getProxy(p.id).lastCheck, { ok: true })
  s.updateAccount(a.id, { proxyId: null })
  assert.doesNotMatch(readFileSync(f.file).toString(), /FAKE_PROXY_USER|FAKE_PROXY_PASSWORD/)
  s.deleteProxy(p.id)
  assert.throws(() => s.getProxy(p.id), missing)
  assert.throws(() => s.deleteProxy(p.id), missing)
  assert.throws(() => s.createProxy({ name: "bad", url: "not-a-url" }), invalid)
})

test("wrong-key decrypt failures are generic and expose neither data nor ciphertext", (t) => {
  const f = fixture(t)
  const a = f.store.createAccount({ name: "test" })
  f.store.setAccountAuth(a.id, { token: "FAKE_SECRET" })
  const s = f.reopen("different-test-key-".repeat(3))
  assert.throws(() => s.getAccountAuth(a.id), (err) => err.message === "Unable to decrypt stored secret" && !err.cause)
  assert.equal(s.getAccount(a.id).name, "test")
})

test("action claims are persistent, immutable in identity and idempotent", (t) => {
  const f = fixture(t), a = f.store.createAccount({ name: "test" })
  const input = { requestId: "request-1", accountId: a.id, action: "quota" }
  const first = f.store.beginAction(input)
  assert.equal(first.created, true)
  assert.equal(first.record.status, "pending")
  assert.deepEqual(f.store.beginAction(input), { created: false, record: first.record })
  assert.throws(() => f.store.beginAction({ ...input, action: "login" }), conflict)
  assert.throws(() => f.store.beginAction({ ...input, accountId: "other" }), conflict)
  const done = f.store.finishAction(input.requestId, { status: "completed", result: { ok: true } })
  assert.deepEqual(done.result, { ok: true })
  const s = f.reopen()
  assert.deepEqual(s.getAction(input.requestId), done)
  assert.deepEqual(s.beginAction(input), { created: false, record: done })
  assert.deepEqual(s.finishAction(input.requestId, { status: "failed", result: null }), done)
  assert.throws(() => s.getAction("absent"), missing)
  assert.throws(() => s.finishAction("absent", { status: "completed" }), missing)
  s.deleteAccount(a.id)
  assert.equal(s.getAction(input.requestId).accountId, a.id)
})

test("usage and audit retain only explicit fields, are recent and feed overview", (t) => {
  const { store: s } = fixture(t)
  const a = s.createAccount({ name: "one" })
  s.createAccount({ name: "two", enabled: false })
  s.createProxy({ name: "proxy", url: "http://localhost:8000" })
  s.recordUsage({ accountId: a.id, protocol: "responses", model: "model/test", status: 200, inputTokens: 7, outputTokens: 3, durationMs: 25, token: "IGNORED_SECRET" })
  const latest = s.recordUsage({ accountId: a.id, protocol: "chat", model: "test", status: 500, errorCode: "upstream_error" })
  assert.equal(s.listUsage({ limit: 1 })[0].id, latest.id)
  assert.doesNotMatch(JSON.stringify(s.listUsage()), /IGNORED_SECRET/)
  assert.deepEqual(s.overview(), { accountCount: 2, enabledAccountCount: 1, proxyCount: 1, requestCount: 2, inputTokens: 7, outputTokens: 3 })
  const audit = s.audit({ accountId: a.id, action: "quota", status: "completed", details: { source: "runtime" }, token: "IGNORED_SECRET" })
  assert.deepEqual(s.listAudit()[0], audit)
  assert.deepEqual(audit.details, { source: "runtime" })
  s.deleteAccount(a.id)
  assert.equal(s.listUsage().length, 2)
  assert.equal(s.listAudit().length, 1)
  for (const limit of [0, -1, 1001, 1.5, "2", Infinity]) {
    assert.throws(() => s.listUsage({ limit }), invalid)
    assert.throws(() => s.listAudit({ limit }), invalid)
  }
  assert.throws(() => s.recordUsage({ protocol: "chat", model: "test", status: 200, inputTokens: -1 }), invalid)
})

test("usage shows current account name and retains a safe snapshot after deletion", (t) => {
  const { store } = fixture(t)
  const account = store.createAccount({ name: "Original" })
  store.recordUsage({ accountId: account.id, protocol: "chat", model: "test", status: "completed" })
  assert.equal(store.listUsage()[0].accountName, "Original")
  store.updateAccount(account.id, { name: "Renamed" })
  assert.equal(store.listUsage()[0].accountName, "Renamed")
  store.deleteAccount(account.id)
  assert.equal(store.listUsage()[0].accountName, "Original")
  assert.equal(store.listUsage()[0].accountDeleted, true)
  store.recordUsage({ accountId: "legacy-missing-id", protocol: "chat", model: "test", status: "completed" })
  assert.equal(store.listUsage()[0].accountName, "已删除账号")
})

test("malformed fields and non-JSON quota are safe input errors", (t) => {
  const { store: s } = fixture(t)
  for (const input of [{}, { name: "" }, { name: "x", enabled: "true" }, { name: "x", authState: {} }]) assert.throws(() => s.createAccount(input), invalid)
  const a = s.createAccount({ name: "x" }), circular = {}; circular.self = circular
  for (const quota of [circular, 1n, { value: Infinity }, { value: undefined }]) assert.throws(() => s.updateAccount(a.id, { quota }), invalid)
  assert.throws(() => s.setAccountAuth(a.id, "token"), invalid)
  for (const options of [null, [], "bad", 3]) {
    assert.throws(() => s.listUsage(options), invalid)
    assert.throws(() => s.listAudit(options), invalid)
  }
  assert.throws(() => createControlStore(null), invalid)
})

test("independent SQLite connections share atomic claims and encrypted proxy persistence", (t) => {
  const f = fixture(t), s = f.store
  const p = s.createProxy({ name: "shared", url: "https://FAKE_USER:FAKE_PASSWORD@localhost:8080" })
  const a = s.createAccount({ name: "legacy", authState: "legacy", proxyId: p.id })
  const other = createControlStore({ file: f.file, key })
  t.after(() => other.close())
  const input = { requestId: "shared-request", accountId: a.id, action: "refresh" }
  assert.equal(s.beginAction(input).created, true)
  assert.equal(other.beginAction(input).created, false)
  assert.throws(() => other.deleteProxy(p.id), conflict)
  assert.equal(other.getProxy(p.id, { secret: true }).url, "https://FAKE_USER:FAKE_PASSWORD@localhost:8080")
  assert.doesNotMatch(other.getProxy(p.id).url, /FAKE_USER|FAKE_PASSWORD/)
  other.finishAction(input.requestId, { status: "completed", result: { ok: true } })
  assert.equal(s.getAction(input.requestId).status, "completed")
})
