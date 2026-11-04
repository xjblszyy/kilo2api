import { DatabaseSync } from "node:sqlite"
import { createHash, randomBytes, randomUUID, createCipheriv, createDecipheriv } from "node:crypto"
import { mkdirSync, chmodSync, openSync, closeSync } from "node:fs"
import { dirname, resolve } from "node:path"

function fail(status, code, message) { throw Object.assign(new Error(message), { status, code }) }
const invalid = () => fail(400, "invalid_request", "Invalid control store input")
const missing = () => fail(404, "not_found", "Record not found")
const conflict = () => fail(409, "conflict", "Record conflicts with existing state")
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
function text(value, max = 256, nullable = false) {
  if (nullable && value === null) return value
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u001f]/.test(value)) invalid()
  return value
}
function json(value, max = 131072) {
  try {
    const result = JSON.stringify(value, (_key, item) => {
      if (item === undefined || typeof item === "function" || typeof item === "symbol" || typeof item === "bigint" || (typeof item === "number" && !Number.isFinite(item))) invalid()
      return item
    })
    if (!result || Buffer.byteLength(result) > max) invalid()
    return result
  } catch { invalid() }
}
function limit(value = 100) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 1000) invalid()
  return value
}
function count(value = 0) {
  if (!Number.isSafeInteger(value) || value < 0) invalid()
  return value
}
function proxyUrl(value) {
  text(value, 8192)
  try {
    const url = new URL(value)
    if (!["http:", "https:", "socks:", "socks5:", "socks5h:", "socks4:"].includes(url.protocol) || !url.hostname || url.search || url.hash || (url.pathname && url.pathname !== "/")) invalid()
    return url
  } catch { invalid() }
}

export function createControlStore(options = {}) {
  if (!object(options)) invalid()
  let { file, key } = options
  if (typeof key !== "string" || key.length < 32) invalid()
  text(file, 4096)
  const encryptionKey = createHash("sha256").update(key).digest()
  if (file !== ":memory:") {
    file = resolve(file)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    chmodSync(dirname(file), 0o700)
    const fd = openSync(file, "a", 0o600)
    try { chmodSync(file, 0o600) } finally { closeSync(fd) }
  }
  const db = new DatabaseSync(file)
  db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA busy_timeout=5000;
    PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS proxies(id TEXT PRIMARY KEY, data TEXT NOT NULL, secret TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY, proxy_id TEXT REFERENCES proxies(id) ON DELETE RESTRICT, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS account_auth(account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE, secret TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS chatgpt_auth(account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE, secret TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS usage(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS audit(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS actions(request_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, action TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS affinity(key TEXT PRIMARY KEY, account_id TEXT NOT NULL, expires INTEGER NOT NULL);
  `)
  let closed = false
  const now = () => new Date().toISOString()
  function encrypt(value, context) {
    const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", encryptionKey, iv)
    cipher.setAAD(Buffer.from(`control-store:v1:${context}`))
    const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64")
  }
  function decrypt(value, context) {
    try {
      const bytes = Buffer.from(value, "base64")
      const decipher = createDecipheriv("aes-256-gcm", encryptionKey, bytes.subarray(0, 12))
      decipher.setAAD(Buffer.from(`control-store:v1:${context}`))
      decipher.setAuthTag(bytes.subarray(12, 28))
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8")
    } catch { fail(500, "decryption_failed", "Unable to decrypt stored secret") }
  }
  function transaction(fn) {
    db.exec("BEGIN IMMEDIATE")
    try { const result = fn(); db.exec("COMMIT"); return result }
    catch (err) { db.exec("ROLLBACK"); throw err }
  }
  function row(table, id, column = "id") {
    text(id)
    const found = db.prepare(`SELECT * FROM ${table} WHERE ${column}=?`).get(id)
    if (!found) missing()
    return found
  }
  function recent(table, value, offset = 0) {
    if (!Number.isSafeInteger(offset) || offset < 0) invalid()
    return db.prepare(`SELECT data FROM ${table} ORDER BY rowid DESC LIMIT ? OFFSET ?`).all(limit(value), offset).map((r) => JSON.parse(r.data))
  }
  function accountFields(input, base = {}) {
    if (!object(input)) invalid()
    const result = { ...base }
    for (const name of ["name", "email", "plan", "proxyId", "enabled", "authState", "identityHash", "quota", "quotaCheckedAt", "lastError"]) {
      if (!Object.hasOwn(input, name)) continue
      const value = input[name]
      if (name === "enabled") { if (typeof value !== "boolean") invalid() }
      else if (name === "quota") json(value)
      else text(value, name === "lastError" ? 2048 : 256, !["name", "authState"].includes(name))
      if (name === "proxyId" && value !== null && !db.prepare("SELECT id FROM proxies WHERE id=?").get(value)) invalid()
      result[name] = value
    }
    return result
  }
  function proxyPublic(found, secret = false) {
    const data = JSON.parse(found.data), raw = decrypt(found.secret, `proxy:${found.id}`), url = new URL(raw)
    const hasCredentials = !!(url.username || url.password)
    if (url.username) url.username = "***"
    if (url.password) url.password = "***"
    return { ...data, url: secret ? raw : url.toString(), hasCredentials }
  }
  function append(table, data) {
    const record = { id: randomUUID(), ...data, createdAt: now() }
    const encoded = json(record)
    db.prepare(`INSERT INTO ${table}(id,data) VALUES(?,?)`).run(record.id, encoded)
    return JSON.parse(encoded)
  }
  const store = {
    listAccounts() { return db.prepare("SELECT data FROM accounts ORDER BY rowid").all().map((r) => JSON.parse(r.data)) },
    getAccount(id) { return JSON.parse(row("accounts", id).data) },
    setAffinity(key, accountId) {
      text(key, 512); row("accounts", accountId)
      db.prepare("DELETE FROM affinity WHERE expires<=?").run(Date.now())
      const existing = db.prepare("SELECT account_id FROM affinity WHERE key=?").get(key)
      if (existing && existing.account_id !== accountId) conflict()
      db.prepare("INSERT INTO affinity(key,account_id,expires) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET expires=excluded.expires").run(key, accountId, Date.now() + 7 * 86400000)
      db.prepare("DELETE FROM affinity WHERE key IN (SELECT key FROM affinity ORDER BY expires DESC LIMIT -1 OFFSET 100000)").run()
    },
    getAffinity(key) {
      text(key, 512)
      return db.prepare("SELECT account_id FROM affinity WHERE key=? AND expires>?").get(key, Date.now())?.account_id ?? null
    },
    createAccount(input) {
      return transaction(() => {
        const stamp = now()
        const record = accountFields(input, { id: randomUUID(), name: null, email: null, plan: null, proxyId: null, enabled: true, authState: "pending", identityHash: null, quota: null, quotaCheckedAt: null, lastError: null, createdAt: stamp, updatedAt: stamp })
        text(record.name)
        // Creation accepts only initial metadata, never imported authentication or quota state.
        record.quota = null; record.quotaCheckedAt = null; record.lastError = null
        db.prepare("INSERT INTO accounts(id,proxy_id,data) VALUES(?,?,?)").run(record.id, record.proxyId, json(record))
        return record
      })
    },
    updateAccount(id, patch) {
      return transaction(() => {
        const record = accountFields(patch, store.getAccount(id))
        record.updatedAt = now()
        db.prepare("UPDATE accounts SET proxy_id=?,data=? WHERE id=?").run(record.proxyId, json(record), id)
        return JSON.parse(json(record))
      })
    },
    deleteAccount(id) {
      return transaction(() => {
        const account = JSON.parse(row("accounts", id).data)
        // Backfill records written before name snapshots were introduced.
        db.prepare("UPDATE usage SET data=json_set(data,'$.accountName',?) WHERE json_extract(data,'$.accountId')=? AND json_extract(data,'$.accountName') IS NULL").run(account.name, id)
        db.prepare("DELETE FROM accounts WHERE id=?").run(id)
      })
    },
    setAccountAuth(id, auth) {
      row("accounts", id)
      if (auth === null) { db.prepare("DELETE FROM account_auth WHERE account_id=?").run(id); return }
      if (!object(auth)) invalid()
      const encoded = encrypt(json(auth, 1048576), `auth:${id}`)
      db.prepare("INSERT INTO account_auth(account_id,secret) VALUES(?,?) ON CONFLICT(account_id) DO UPDATE SET secret=excluded.secret").run(id, encoded)
    },
    getAccountAuth(id) {
      row("accounts", id)
      const found = db.prepare("SELECT secret FROM account_auth WHERE account_id=?").get(id)
      return found ? JSON.parse(decrypt(found.secret, `auth:${id}`)) : null
    },
    // Read-only ChatGPT credentials used only to show subscription usage; never
    // used for inference and never returned by the API.
    setChatGptAuth(id, auth) {
      row("accounts", id)
      if (auth === null) { db.prepare("DELETE FROM chatgpt_auth WHERE account_id=?").run(id); return }
      if (!object(auth)) invalid()
      db.prepare("INSERT INTO chatgpt_auth(account_id,secret) VALUES(?,?) ON CONFLICT(account_id) DO UPDATE SET secret=excluded.secret").run(id, encrypt(json(auth, 65536), `chatgpt:${id}`))
    },
    getChatGptAuth(id) {
      row("accounts", id)
      const found = db.prepare("SELECT secret FROM chatgpt_auth WHERE account_id=?").get(id)
      return found ? JSON.parse(decrypt(found.secret, `chatgpt:${id}`)) : null
    },
    // Token totals per model for one account since an ISO timestamp.
    usageByModelSince(accountId, since) {
      text(accountId, 256); text(since, 64)
      return db.prepare(`SELECT json_extract(data,'$.model') AS model,
        COALESCE(SUM(json_extract(data,'$.inputTokens')),0) AS inputTokens,
        COALESCE(SUM(json_extract(data,'$.cachedTokens')),0) AS cachedTokens,
        COALESCE(SUM(json_extract(data,'$.outputTokens')),0) AS outputTokens,
        COUNT(*) AS requests
        FROM usage WHERE json_extract(data,'$.accountId')=? AND json_extract(data,'$.createdAt')>=? GROUP BY model`).all(accountId, since)
    },
    createProxy(input) {
      if (!object(input)) invalid()
      text(input.name); proxyUrl(input.url)
      const stamp = now(), record = { id: randomUUID(), name: input.name, createdAt: stamp, updatedAt: stamp, lastCheck: null }
      db.prepare("INSERT INTO proxies(id,data,secret) VALUES(?,?,?)").run(record.id, json(record), encrypt(input.url, `proxy:${record.id}`))
      return store.getProxy(record.id)
    },
    getProxy(id, { secret = false } = {}) { return proxyPublic(row("proxies", id), secret === true) },
    listProxies() { return db.prepare("SELECT * FROM proxies ORDER BY rowid").all().map((r) => proxyPublic(r)) },
    updateProxy(id, patch) {
      if (!object(patch)) invalid()
      return transaction(() => {
        const found = row("proxies", id), record = JSON.parse(found.data)
        if (Object.hasOwn(patch, "name")) record.name = text(patch.name)
        if (Object.hasOwn(patch, "lastCheck")) { json(patch.lastCheck); record.lastCheck = patch.lastCheck }
        if (Object.hasOwn(patch, "url")) { proxyUrl(patch.url); found.secret = encrypt(patch.url, `proxy:${id}`) }
        record.updatedAt = now()
        db.prepare("UPDATE proxies SET data=?,secret=? WHERE id=?").run(json(record), found.secret, id)
        return store.getProxy(id)
      })
    },
    deleteProxy(id) {
      return transaction(() => {
        row("proxies", id)
        if (db.prepare("SELECT id FROM accounts WHERE proxy_id=? LIMIT 1").get(id)) conflict()
        db.prepare("DELETE FROM proxies WHERE id=?").run(id)
      })
    },
    recordUsage(input) {
      if (!object(input)) invalid()
      const { accountId = null, protocol, model, status, inputTokens = 0, outputTokens = 0, cachedTokens = 0, durationMs = 0, errorCode = null } = input
      text(accountId, 256, true); text(protocol, 64); text(model, 256)
      if (!(typeof status === "string" || Number.isSafeInteger(status))) invalid()
      if (typeof status === "string") text(status, 64)
      if (errorCode !== null && (typeof errorCode !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(errorCode))) invalid()
      const account = accountId ? db.prepare("SELECT data FROM accounts WHERE id=?").get(accountId) : null
      const accountName = account ? JSON.parse(account.data).name : null
      return append("usage", { accountId, accountName, protocol, model, status, inputTokens: count(inputTokens), outputTokens: count(outputTokens), cachedTokens: count(cachedTokens), durationMs: count(durationMs), errorCode })
    },
    countUsage() { return db.prepare("SELECT COUNT(*) AS count FROM usage").get().count },
    listUsage(options = {}) {
      if (!object(options)) invalid()
      const accounts = new Map(store.listAccounts().map((account) => [account.id, account.name]))
      return recent("usage", options.limit, options.offset).map((record) => ({ ...record, accountName: accounts.get(record.accountId) ?? record.accountName ?? (record.accountId ? "已删除账号" : "未关联账号"), accountDeleted: Boolean(record.accountId && !accounts.has(record.accountId)) }))
    },
    overview() {
      const accounts = store.listAccounts()
      const totals = db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(json_extract(data,'$.inputTokens')),0) AS input, COALESCE(SUM(json_extract(data,'$.outputTokens')),0) AS output FROM usage").get()
      return { accountCount: accounts.length, enabledAccountCount: accounts.filter((a) => a.enabled).length, proxyCount: db.prepare("SELECT COUNT(*) AS count FROM proxies").get().count, requestCount: totals.count, inputTokens: totals.input, outputTokens: totals.output }
    },
    audit(input) {
      if (!object(input)) invalid()
      const { accountId = null, action, status, details = null } = input
      text(accountId, 256, true); text(action, 128); text(status, 64); json(details)
      // Details and action results are explicitly caller-safe metadata, not credential inputs.
      return append("audit", { accountId, action, status, details })
    },
    listAudit(options = {}) { if (!object(options)) invalid(); return recent("audit", options.limit) },
    beginAction(input) {
      if (!object(input)) invalid()
      const { requestId, accountId, action } = input
      text(requestId); text(accountId); text(action, 128)
      return transaction(() => {
        const existing = db.prepare("SELECT * FROM actions WHERE request_id=?").get(requestId)
        if (existing) {
          if (existing.account_id !== accountId || existing.action !== action) conflict()
          return { created: false, record: JSON.parse(existing.data) }
        }
        row("accounts", accountId)
        const stamp = now(), record = { requestId, accountId, action, status: "pending", result: null, createdAt: stamp, updatedAt: stamp }
        db.prepare("INSERT INTO actions(request_id,account_id,action,data) VALUES(?,?,?,?)").run(requestId, accountId, action, json(record))
        return { created: true, record }
      })
    },
    getAction(requestId) { return JSON.parse(row("actions", requestId, "request_id").data) },
    listActions(options = {}) { if (!object(options)) invalid(); return recent("actions", options.limit) },
    uncertainAction(accountId) {
      text(accountId)
      const found = db.prepare("SELECT data FROM actions WHERE account_id=? AND json_extract(data,'$.status') IN ('pending','unknown') ORDER BY rowid DESC LIMIT 1").get(accountId)
      return found ? JSON.parse(found.data) : null
    },
    acknowledgeAction(requestId) {
      const record = store.getAction(requestId)
      if (!["pending", "unknown"].includes(record.status)) conflict()
      record.status = "acknowledged"; record.updatedAt = now()
      db.prepare("UPDATE actions SET data=? WHERE request_id=?").run(json(record), requestId)
      return record
    },
    finishAction(requestId, input) {
      return transaction(() => {
        const record = store.getAction(requestId)
        if (record.status !== "pending") return record
        if (!object(input)) invalid()
        text(input.status, 64)
        if (input.status === "pending") invalid()
        record.status = input.status; record.result = input.result ?? null; record.updatedAt = now()
        db.prepare("UPDATE actions SET data=? WHERE request_id=?").run(json(record), requestId)
        return JSON.parse(json(record))
      })
    },
    close() { if (!closed) { db.close(); encryptionKey.fill(0); closed = true } },
  }
  return store
}
