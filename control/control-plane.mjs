import { createHash } from "node:crypto"
import { RequestError, sendJSON, sendError } from "./openai.mjs"
import { normalizeAccountImport, parseProxyImport, kiloIdentity } from "./imports.mjs"
import { totalInputTokens } from "./openai.mjs"
import { parseChatGptCredential } from "./quota.mjs"

const failure = (status, code, message) => Object.assign(new RequestError(message), { status, code })
const identityHash = (id) => createHash("sha256").update(id).digest("hex")
const object = (body) => {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new RequestError("request must be an object")
  return body
}

// `hidden` lists accounts that are not real managed accounts for this deployment
// (the shared runtime without Kilo credentials): invisible and never scheduled.
export function createControlPlane({ store, runtimes, quota, config, defaultProxy, getModels, settingsManager, hidden = new Set() }) {
  const visible = () => store.listAccounts().filter((account) => !hidden.has(account.id))
  const locks = new Set()
  const live = new Map()
  const lastUsed = new Map()
  // USD value of what this account consumed, at the gateway's official
  // per-token API prices (BYOK traffic itself is billed to the subscription).
  const costSince = (account, ms) => {
    const pricing = account.quota?.pricing
    if (!pricing) return null
    let usd = 0, requests = 0, unpriced = 0
    for (const row of store.usageByModelSince(account.id, new Date(Date.now() - ms).toISOString())) {
      requests += row.requests
      const price = pricing[row.model]
      if (!price) { unpriced += row.requests; continue }
      const cached = Math.min(row.cachedTokens, row.inputTokens)
      usd += (row.inputTokens - cached) * price.input + cached * price.cacheRead + row.outputTokens * price.output
    }
    return { usd: Math.round(usd * 1e6) / 1e6, requests, unpriced }
  }
  const sameIdentity = (a, b) => !a || !b || a.toLowerCase() === b.toLowerCase()
  const chatgptView = (account) => {
    const auth = store.getChatGptAuth(account.id), linked = account.quota?.chatgpt?.email
    return auth ? { imported: true, email: auth.email, plan: auth.plan, expiresAt: auth.expires, expired: Boolean(auth.expires && auth.expires <= Date.now()), importedAt: auth.importedAt, mismatch: !sameIdentity(auth.email, linked), linkedEmail: linked ?? null } : { imported: false }
  }
  // Why an account is out of rotation for every model, and when it returns
  // (until: null means only a quota refresh or a verified request clears it).
  const pauseOf = (account) => {
    const q = account.quota, now = Date.now()
    if (!q) return null
    if (q.allowed === false || q.limitReached === true) return { code: "account_rate_limited", until: null }
    // Kilo passes a ChatGPT plan-limit 429 through and records it; skip such
    // accounts until OpenAI's reset time (or Kilo's 5-hour notice window).
    const limit = q.chatgpt?.usageLimit
    if (limit) {
      const until = limit.resetsAt ? Date.parse(limit.resetsAt) : Date.parse(limit.reachedAt) + 5 * 3600_000
      if (Number.isFinite(until) && until > now) return { code: "chatgpt_usage_limit", until }
    }
    // The imported ChatGPT credential reports the subscription windows directly;
    // without a reset time, re-admit traffic 15 minutes after the reading. A
    // credential for another ChatGPT account says nothing about this one.
    const usage = q.chatgptUsage
    if (usage && !usage.error && !usage.foreign) {
      const exhausted = [usage.primary, usage.secondary].filter((w) => typeof w?.remainingPercent === "number" && w.remainingPercent <= 0)
      if (exhausted.length || usage.limitReached === true || usage.allowed === false) {
        const resets = exhausted.map((w) => w.resetAt).filter(Number.isFinite)
        const until = resets.length ? Math.max(...resets) : (usage.checkedAt ?? 0) + 15 * 60_000
        if (until > now) return { code: "chatgpt_usage_limit", until }
      }
    }
    return null
  }
  const authorized = (account) => ["ready", "imported", "legacy"].includes(account.authState)
  const scheduling = (account) => {
    if (!account.enabled) return { state: "disabled" }
    if (!authorized(account)) return { state: "paused", reason: "unauthorized", until: null }
    if (account.quota?.provider === "kilo" && account.quota.byok && !account.quota.byok.connected) return { state: "paused", reason: "byok_unavailable", until: null }
    const pause = pauseOf(account)
    return pause ? { state: "paused", reason: pause.code, until: pause.until } : { state: "active" }
  }
  const accountView = (account) => ({ ...account, scheduling: scheduling(account), runtime: runtimes.status(account.id), chatgptCredential: chatgptView(account), cost: { last5h: costSince(account, 5 * 3600_000), last7d: costSince(account, 7 * 86400_000) } })
  const assertIdle = (id) => {
    if (locks.has(id) || runtimes.busy(id) || (live.get(id) ?? 0) > 0) throw failure(409, "account_busy", "account has active requests or authorization")
  }
  const exclusive = async (id, work, { cancelAuthorization = false } = {}) => {
    if (cancelAuthorization) {
      if (locks.has(id) || (live.get(id) ?? 0) > 0 || runtimes.status(id).active > 0) throw failure(409, "account_busy", "账号正在执行请求，请等待完成后再删除")
    } else assertIdle(id)
    locks.add(id)
    try { return await work() } finally { locks.delete(id) }
  }
  const authOptions = async (account) => ({ auth: await runtimes.readAuth(account.id), proxy: account.proxyId ? store.getProxy(account.proxyId, { secret: true }).url : defaultProxy })

  function selectAccount(turn, requestedId) {
    const model = typeof turn.model === "string" ? turn.model.replace(/^openai\//, "") : config.model
    if (Array.isArray(config.allowedModels) && !config.allowedModels.includes(model)) throw failure(400, "model_not_allowed", "该模型未在全局模型列表中启用")
    turn = { ...turn, model }
    const previous = new Set()
    if (turn.accountId) previous.add(turn.accountId)
    if (turn.conversationID) { const bound = store.getAffinity(`conversation:${turn.conversationID}`); if (bound) previous.add(bound) }
    for (const item of turn.history ?? []) for (const call of item.calls ?? []) {
      const bound = store.getAffinity(`tool:${call.id}`)
      if (bound) previous.add(bound)
    }
    if (previous.size > 1) throw failure(409, "account_affinity_conflict", "conversation contains bindings to different accounts")
    if (previous.size) turn = { ...turn, accountId: [...previous][0] }
    if (requestedId !== undefined && (typeof requestedId !== "string" || requestedId.length > 100)) throw new RequestError("invalid requested account")
    if (turn.accountId && requestedId && turn.accountId !== requestedId) throw failure(409, "account_affinity_conflict", "continuation is pinned to its original account")
    const id = turn.accountId ?? requestedId
    // A Kilo request that is not BYOK-eligible silently bills Kilo credits and
    // there is no gateway flag to forbid that. Refuse accounts whose last check
    // shows no ChatGPT link, or that cannot serve this model through it.
    const byokReady = (account) => account.quota?.provider !== "kilo" || !account.quota.byok || (account.quota.byok.connected && account.quota.byok.models.includes(model))
    const modelLimited = (account) => (account.quota?.modelLimits?.[model] ?? 0) > Date.now()
    const available = (account) => account.enabled && authorized(account) && !locks.has(account.id) && !(runtimes.busy(account.id) && !(runtimes.status(account.id).active > 0))
    if (id) {
      if (hidden.has(id)) throw failure(404, "account_not_found", "account not found")
      const account = store.getAccount(id)
      if (!available(account)) throw failure(409, "account_unavailable", "the pinned account is disabled, busy or not authorized")
      const pause = turn.quotaProbe ? null : pauseOf(account)
      if (pause?.code === "account_rate_limited") throw failure(429, "account_rate_limited", "the pinned account is quota limited; refresh its quota before retrying")
      if (pause) throw failure(429, "chatgpt_usage_limit", "该账号绑定的 ChatGPT 套餐额度已用尽，请等待重置")
      if (!turn.quotaProbe && modelLimited(account)) throw failure(429, "chatgpt_usage_limit", `该账号的 ChatGPT 套餐中 ${model} 的额度已用尽，请换用其他模型或等待重置`)
      if (!byokReady(account)) throw failure(409, "byok_unavailable", "该账号未绑定 ChatGPT BYOK，或该模型不能经 BYOK 提供；为避免消耗 Kilo 余额已拒绝")
      return { ...turn, accountId: account.id }
    }
    const accounts = visible().filter((account) => available(account) && byokReady(account) && !pauseOf(account) && !modelLimited(account))
    accounts.sort((a, b) => (live.get(a.id) ?? 0) - (live.get(b.id) ?? 0) || (lastUsed.get(a.id) ?? 0) - (lastUsed.get(b.id) ?? 0))
    if (!accounts.length) throw failure(503, "no_available_account", "no enabled authorized account is available")
    return { ...turn, accountId: accounts[0].id }
  }

  async function refreshQuota(id) {
    const chatgpt = store.getChatGptAuth(id)
    let query = await quota.query({ ...await authOptions(store.getAccount(id)), ...(chatgpt && !(chatgpt.expires && chatgpt.expires <= Date.now()) ? { chatgpt } : {}) })
    if (query.chatgptUsage && chatgpt && !sameIdentity(chatgpt.email, query.chatgpt?.email)) query = { ...query, chatgptUsage: { ...query.chatgptUsage, foreign: true } }
    // Per-model parks come from live 429s that no status endpoint reports.
    const parked = Object.entries(store.getAccount(id).quota?.modelLimits ?? {}).filter(([, until]) => until > Date.now())
    const snapshot = parked.length ? { ...query, modelLimits: Object.fromEntries(parked) } : query
    store.updateAccount(id, { quota: snapshot, quotaCheckedAt: new Date().toISOString(), plan: "kilo", ...(snapshot.email ? { email: snapshot.email } : {}), ...(snapshot.authInvalid ? { lastError: "kilo_token_invalid" } : {}) })
    return snapshot
  }

  async function* runTurn(input, options = {}) {
    if ([...live.values()].reduce((sum, count) => sum + count, 0) >= config.maxConcurrent) {
      yield { type: "error", status: 429, code: "gateway_busy", message: "所有账号共享的模型并发上限已达到，请稍后重试" }
      return
    }
    const turn = selectAccount(input)
    const id = turn.accountId, started = Date.now()
    live.set(id, (live.get(id) ?? 0) + 1)
    lastUsed.set(id, started)
    if (turn.conversationID) store.setAffinity(`conversation:${turn.conversationID}`, id)
    let status = "cancelled", tokens, errorCode = null
    try {
      for await (const event of runtimes.runTurn(id, turn, options)) {
        if (event.type === "tool_call") store.setAffinity(`tool:${event.id}`, id)
        if (event.type === "done") { status = event.finish === "length" ? "incomplete" : "completed"; tokens = event.usage }
        if (event.type === "error") {
          status = "failed"; errorCode = event.code
          const account = store.getAccount(id)
          if (event.code === "chatgpt_usage_limit") {
            // ChatGPT subscription-sharing limits are per model and can reset within
            // minutes (no reset time is reported): park only this model on this
            // account for 15 minutes, then let traffic probe it again.
            const modelLimits = { ...(account.quota?.modelLimits ?? {}), [turn.model]: Date.now() + 15 * 60_000 }
            store.updateAccount(id, { quota: { ...(account.quota ?? {}), modelLimits }, lastError: `chatgpt_usage_limit:${turn.model}` })
          } else if (event.status === 429) {
            store.updateAccount(id, { quota: { ...(account.quota ?? {}), allowed: false, limitReached: true }, lastError: "upstream_rate_limited" })
          }
        }
        yield event
      }
    } catch (err) {
      status = "failed"; errorCode = "account_runtime_failed"
      yield { type: "error", status: err.status >= 400 && err.status < 600 ? err.status : 502, code: errorCode, message: "account runtime request failed" }
    } finally {
      live.set(id, Math.max(0, (live.get(id) ?? 1) - 1))
      store.recordUsage({ accountId: id, protocol: turn.protocol ?? "responses", model: turn.model, status, inputTokens: Math.max(0, Math.trunc(totalInputTokens(tokens))), cachedTokens: Math.max(0, Math.trunc(tokens?.cache?.read ?? 0)), outputTokens: Math.max(0, Math.trunc(tokens?.output ?? 0)), durationMs: Date.now() - started, errorCode })
    }
  }

  async function handle(req, res, url, readJSON) {
    const path = url.pathname.replace(/\/$/, ""), method = req.method
    const root = "/admin/control"
    if (method === "GET" && path === `${root}/overview`) {
      const accounts = visible()
      return sendJSON(res, 200, { ...store.overview(), accountCount: accounts.length, enabledAccountCount: accounts.filter((a) => a.enabled).length })
    }
    if (method === "GET" && path === `${root}/models`) {
      const catalog = getModels ? await getModels() : [{ id: config.model, name: config.model }]
      // usable: some account's linked ChatGPT can serve it (null when no account reports BYOK models).
      const reported = visible().map((account) => account.quota?.byok?.models).filter(Array.isArray)
      const byok = reported.length ? new Set(reported.flat()) : null
      const usable = (id) => byok ? byok.has(id) : null
      const models = catalog.filter((model) => typeof model.id === "string").map((model) => ({ id: model.id, name: typeof model.name === "string" ? model.name : model.id, enabled: !Array.isArray(config.allowedModels) || config.allowedModels.includes(model.id), available: true, usable: usable(model.id) }))
      for (const id of config.allowedModels ?? []) if (!models.some((model) => model.id === id)) models.push({ id, name: id, enabled: true, available: false, usable: usable(id) })
      return sendJSON(res, 200, { defaultModel: config.model, selectionConfigured: Array.isArray(config.allowedModels), models })
    }
    if (method === "GET" && path === `${root}/accounts`) return sendJSON(res, 200, { accounts: visible().map(accountView) })
    if (method === "GET" && path === `${root}/proxies`) return sendJSON(res, 200, { proxies: store.listProxies() })
    if (method === "GET" && path === `${root}/usage`) {
      const int = (name, fallback, max) => {
        const raw = url.searchParams.get(name)
        if (raw === null || raw === "") return fallback
        const value = Number(raw)
        if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new RequestError(`${name} must be an integer between 1 and ${max}`)
        return value
      }
      const pageSize = int("pageSize", 20, 200), total = store.countUsage()
      const pages = Math.max(1, Math.ceil(total / pageSize))
      const page = Math.min(int("page", 1, 1_000_000), pages)
      return sendJSON(res, 200, { usage: store.listUsage({ limit: pageSize, offset: (page - 1) * pageSize }), total, page, pageSize, pages })
    }
    if (method === "GET" && path === `${root}/audit`) return sendJSON(res, 200, { audit: store.listAudit() })
    if (method === "GET" && path === `${root}/actions`) return sendJSON(res, 200, { actions: store.listActions() })
    const acknowledgement = path.match(/^\/admin\/control\/actions\/([\w-]+)\/acknowledge$/)
    if (method === "POST" && acknowledgement) {
      const body = object(await readJSON(req))
      if (body.confirm !== true) throw new RequestError("manual acknowledgement requires confirm=true")
      const action = store.getAction(acknowledgement[1])
      assertIdle(action.accountId)
      const record = store.acknowledgeAction(action.requestId)
      store.audit({ accountId: action.accountId, action: "operation.manually_acknowledged", status: "completed", details: { requestId: action.requestId } })
      return sendJSON(res, 200, { action: record })
    }
    if (method === "GET" && path === `${root}/settings`) {
      const values = settingsManager?.read() ?? { defaultModel: config.model, maxConcurrent: config.maxConcurrent, timeoutMs: config.timeoutMs, autoCompactionThreshold: config.thresholdTokens, retainMessages: config.retainMessages, maxRunningRuntimes: config.maxRunningRuntimes ?? 8, accountImportLimit: config.accountImportLimit ?? 500 }
      return sendJSON(res, 200, { baseURL: `http://127.0.0.1:${config.port}/v1`, ...values, limits: { maxRunningRuntimes: values.maxRunningRuntimes, accountImport: values.accountImportLimit }, legacyAvailable: visible().some((a) => a.authState === "legacy"), editable: Boolean(settingsManager), persistence: ".env", concurrencyScope: "gateway_all_accounts", apiKeyConfigured: Boolean(config.apiKey), apiKeyMasked: config.apiKey ? config.apiKey.length >= 12 ? `${config.apiKey.slice(0, 6)}...${config.apiKey.slice(-4)}` : "********" : null })
    }
    if (method === "GET" && path === `${root}/api-key`) {
      if (!config.apiKey) throw failure(503, "api_key_unavailable", "API Key 未配置")
      store.audit({ action: "api_key.reveal", status: "completed" })
      res.setHeader?.("cache-control", "no-store")
      return sendJSON(res, 200, { apiKey: config.apiKey })
    }
    if (method === "PATCH" && path === `${root}/settings`) {
      if (!settingsManager) throw failure(503, "settings_unavailable", "settings persistence is not configured")
      const saved = await settingsManager.update(object(await readJSON(req)))
      store.audit({ action: "settings.update", status: "completed", details: { fields: saved.updated } })
      return sendJSON(res, 200, saved)
    }

    if (method === "POST" && path === `${root}/accounts`) {
      const body = object(await readJSON(req))
      const account = store.createAccount({ name: body.name, proxyId: body.proxyId || null })
      store.audit({ accountId: account.id, action: "account.create", status: "completed" })
      return sendJSON(res, 201, { account: accountView(account) })
    }
    if (method === "POST" && path === `${root}/accounts/import`) {
      const body = object(await readJSON(req))
      if (body.proxyId) store.getProxy(body.proxyId)
      const imported = [], errors = []
      const known = new Set(store.listAccounts().map((a) => a.identityHash).filter(Boolean))
      const rows = normalizeAccountImport(body.data)
      if (rows.length > (config.accountImportLimit ?? 500)) throw new RequestError("account import exceeds the configured batch limit")
      for (const row of rows) {
        if (row.error) { errors.push({ index: row.index, message: row.error }); continue }
        const hash = identityHash(row.identity ?? row.auth.key ?? row.auth.access)
        if (known.has(hash)) { errors.push({ index: row.index, message: "account identity already exists" }); continue }
        const account = store.createAccount({ name: row.name, email: row.email || null, plan: row.plan, proxyId: body.proxyId || null, authState: "imported", identityHash: hash })
        try { store.setAccountAuth(account.id, row.auth) }
        catch { store.deleteAccount(account.id); throw failure(500, "credential_storage_failed", "unable to store account credentials") }
        known.add(hash); imported.push(accountView(account))
        store.audit({ accountId: account.id, action: "account.import", status: "completed" })
      }
      // Check BYOK state in the background so new accounts are not scheduled blind.
      for (const account of imported) refreshQuota(account.id).catch(() => {})
      return sendJSON(res, 200, { imported, errors })
    }
    if (method === "POST" && path === `${root}/proxies/import`) {
      const body = object(await readJSON(req)), result = parseProxyImport(body.text)
      const known = new Set(store.listProxies().map((p) => store.getProxy(p.id, { secret: true }).url.replace(/\/$/, "")))
      const imported = []
      for (const proxy of result.imported) {
        if (known.has(proxy.url)) continue
        imported.push(store.createProxy(proxy)); known.add(proxy.url)
      }
      store.audit({ action: "proxy.import", status: "completed", details: { count: imported.length, errors: result.errors.length } })
      return sendJSON(res, 200, { imported, errors: result.errors })
    }

    const proxyMatch = path.match(/^\/admin\/control\/proxies\/([\w-]+)(?:\/(test))?$/)
    if (proxyMatch) {
      const id = proxyMatch[1]
      store.getProxy(id)
      if (method === "DELETE" && !proxyMatch[2]) { store.deleteProxy(id); store.audit({ action: "proxy.delete", status: "completed" }); return sendJSON(res, 200, { deleted: true }) }
      if (method === "POST" && proxyMatch[2] === "test") {
        const check = await quota.testProxy(store.getProxy(id, { secret: true }).url)
        store.updateProxy(id, { lastCheck: { ...check, checkedAt: Date.now() } })
        return sendJSON(res, 200, { check })
      }
    }

    const match = path.match(/^\/admin\/control\/accounts\/([\w-]+)(?:\/(login|quota|credits|reset|reset-credits|start|stop|verify|chatgpt))?$/)
    if (!match) return sendError(res, { status: 404, code: "not_found", message: "not found" })
    const [, id, action] = match
    if (hidden.has(id)) return sendError(res, { status: 404, code: "account_not_found", message: "account not found" })
    const account = store.getAccount(id)
    if (method === "PATCH" && !action) {
      const body = object(await readJSON(req))
      return exclusive(id, async () => {
      const patch = {}
      for (const key of ["name", "enabled", "proxyId"]) if (Object.hasOwn(body, key)) patch[key] = body[key]
      if (Object.hasOwn(patch, "proxyId") && patch.proxyId !== account.proxyId) {
        if (account.authState === "legacy") throw failure(409, "legacy_runtime", "the existing runtime proxy is configured by deployment; create a managed account to bind a proxy")
        if (patch.proxyId) store.getProxy(patch.proxyId)
        await runtimes.stop(id)
      }
      const updated = store.updateAccount(id, patch)
      store.audit({ accountId: id, action: "account.update", status: "completed" })
      return sendJSON(res, 200, { account: accountView(updated) })
      })
    }
    if (method === "DELETE" && !action) {
      return exclusive(id, async () => {
      if (account.authState === "legacy") throw failure(409, "legacy_runtime", "disable the existing runtime account instead of deleting it")
      await runtimes.stop(id, { cancelAuthorization: true })
      await runtimes.remove?.(id)
      store.deleteAccount(id)
      store.audit({ accountId: id, action: "account.delete", status: "completed" })
      return sendJSON(res, 200, { deleted: true })
      }, { cancelAuthorization: true })
    }
    if (method === "GET" && !action) return sendJSON(res, 200, { account: accountView(account) })
    if (action === "login") {
      if (account.authState === "legacy") throw failure(409, "legacy_runtime", "create a new managed account for device authorization")
      if (!["GET", "POST"].includes(method)) throw new RequestError("unsupported method")
      if (method === "POST") { assertIdle(id); locks.add(id) }
      try {
      const auth = await runtimes.authController(id)
      const output = { writeHead(status) { this.status = status }, end(body) { this.body = JSON.parse(body) } }
      await auth.handle({ method }, output, new URL(method === "GET" ? "/admin/auth/status" : "/admin/auth/login", "http://localhost"), () => readJSON(req))
      if (output.body.status === "completed") {
        const credentials = await runtimes.readAuth(id)
        const patch = { authState: "ready", lastError: null }
        const identity = kiloIdentity(credentials)
        if (identity) patch.identityHash = identityHash(identity)
        store.updateAccount(id, patch)
        // Populate BYOK status right away so scheduling knows whether this account is usable.
        if (!store.getAccount(id).quotaCheckedAt) refreshQuota(id).catch(() => {})
      }
      return sendJSON(res, output.status, output.body)
      } finally { if (method === "POST") locks.delete(id) }
    }
    if (method === "POST" && ["start", "stop"].includes(action)) {
      return exclusive(id, async () => {
      if (action === "start") await runtimes.start(id)
      else await runtimes.stop(id)
      store.audit({ accountId: id, action: `runtime.${action}`, status: "completed" })
      return sendJSON(res, 200, { runtime: runtimes.status(id) })
      })
    }
    if (method === "POST" && action === "verify") {
      const body = object(await readJSON(req))
      if (body.confirm !== true) throw new RequestError("model verification consumes account quota and requires confirm=true")
      let model = body.model ?? config.model
      if (typeof model !== "string") throw new RequestError("model must be a string")
      model = model.trim().replace(/^openai\//, "")
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/.test(model)) throw new RequestError("invalid OpenAI model ID")
      const prompt = body.prompt ?? "hi"
      if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 16000) throw new RequestError("prompt must contain 1-16000 characters")
      const turn = selectAccount({ accountId: id, quotaProbe: true, protocol: "verification", model, instructions: "", tools: [], history: [{ role: "user", text: prompt }] })
      const started = performance.now(), controller = new AbortController()
      const cancel = () => controller.abort()
      const timer = setTimeout(() => controller.abort(new DOMException("verification timed out", "TimeoutError")), config.timeoutMs ?? 300_000)
      timer.unref()
      req.once?.("aborted", cancel)
      res.once?.("close", cancel)
      let outputText = "", firstTokenMs = null, finishReason = null, tokens, error, httpStatus = 200
      try {
        for await (const event of runTurn(turn, { signal: controller.signal })) {
          if (event.type === "text" && event.delta) {
            if (firstTokenMs === null) firstTokenMs = Math.round(performance.now() - started)
            outputText += event.delta
            if (Buffer.byteLength(outputText) > 1024 * 1024) { error = { code: "verification_output_limit", message: "verification output exceeded 1 MiB" }; httpStatus = 502; break }
          }
          if (event.type === "done") { finishReason = event.finish; tokens = event.usage }
          if (event.type === "error") { error = { code: event.code, message: event.message }; httpStatus = event.status >= 400 && event.status <= 599 ? event.status : 502; break }
          if (event.type === "tool_call") { error = { code: "unexpected_tool_call", message: "model verification does not allow tools" }; httpStatus = 502; break }
        }
      } finally {
        clearTimeout(timer)
        controller.abort()
        req.off?.("aborted", cancel)
        res.off?.("close", cancel)
      }
      if (!error && !["stop", "length", "content_filter"].includes(finishReason)) {
        error = { code: "upstream_stream_interrupted", message: "verification ended without a terminal generation event" }; httpStatus = 502
      }
      const verified = !error && finishReason === "stop"
      // A real success clears a stale rate-limit marker but keeps the BYOK snapshot.
      if (verified) { const current = store.getAccount(id).quota; store.updateAccount(id, { lastError: null, quota: current ? { ...current, allowed: null, limitReached: null } : null }) }
      const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null
      const inputTokens = count(tokens?.input), outputTokens = count(tokens?.output)
      if (res.destroyed) return
      return sendJSON(res, httpStatus, { verified, status: error ? "failed" : verified ? "completed" : "incomplete", accountId: id, model, prompt, outputText, finishReason, durationMs: Math.round(performance.now() - started), firstTokenMs, usage: { inputTokens, outputTokens, totalTokens: inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null, reasoningTokens: count(tokens?.reasoning), cacheReadTokens: count(tokens?.cache?.read), cacheWriteTokens: count(tokens?.cache?.write) }, ...(error ? { error } : {}) })
    }
    if (method === "POST" && action === "quota") {
      if (locks.has(id)) throw failure(409, "account_busy", "account mutation is active")
      return sendJSON(res, 200, { quota: await refreshQuota(id) })
    }
    if (action === "credits") throw failure(410, "unsupported_for_kilo", "Kilo 账号不支持 ChatGPT Credits 开关")
    // Reset cards are read and consumed with the account's imported ChatGPT credential.
    const chatgptFor = () => {
      const credential = store.getChatGptAuth(id)
      if (!credential) throw failure(409, "chatgpt_credential_required", "请先导入该账号的 ChatGPT 凭证")
      if (credential.expires && credential.expires <= Date.now()) throw failure(409, "chatgpt_token_expired", "ChatGPT 凭证已过期，请重新导入")
      return credential
    }
    if (action === "reset-credits" && method === "POST") {
      const resetCredits = await quota.resetCredits({ ...await authOptions(account), chatgpt: chatgptFor() })
      const current = store.getAccount(id).quota
      if (current?.chatgptUsage && !current.chatgptUsage.error) store.updateAccount(id, { quota: { ...current, chatgptUsage: { ...current.chatgptUsage, resetCredits } } })
      return sendJSON(res, 200, { resetCredits })
    }
    if (action === "chatgpt") {
      if (method === "DELETE") {
        store.setChatGptAuth(id, null)
        if (account.quota) store.updateAccount(id, { quota: { ...account.quota, chatgptUsage: null } })
        store.audit({ accountId: id, action: "chatgpt_credential.delete", status: "completed" })
        return sendJSON(res, 200, { account: accountView(store.getAccount(id)) })
      }
      if (method !== "POST") throw new RequestError("unsupported method")
      const body = object(await readJSON(req))
      const linked = account.quota?.chatgpt?.email ?? undefined
      const credential = parseChatGptCredential(body.data, { email: linked })
      store.setChatGptAuth(id, { ...credential, importedAt: Date.now() })
      store.audit({ accountId: id, action: "chatgpt_credential.import", status: "completed", details: { email: credential.email, plan: credential.plan, mismatch: !sameIdentity(credential.email, linked) } })
      try { await refreshQuota(id) } catch { /* imported; status refresh can be retried */ }
      return sendJSON(res, 200, { account: accountView(store.getAccount(id)) })
    }
    if ((method === "PATCH" && action === "credits") || (method === "POST" && action === "reset")) {
      const body = object(await readJSON(req))
      if (body.confirm !== true || typeof body.requestId !== "string" || !/^[a-zA-Z0-9_-]{16,100}$/.test(body.requestId)) throw new RequestError("operation requires confirm=true and a unique requestId")
      if (action === "credits" && typeof body.enabled !== "boolean") throw new RequestError("enabled must be a boolean")
      if (action === "reset") chatgptFor() // fail before recording an operation
      const actionName = action === "credits" ? `credits:${body.enabled}` : "reset"
      const uncertain = store.uncertainAction(id)
      if (uncertain && uncertain.requestId !== body.requestId) throw failure(409, "operation_unconfirmed", "an earlier account operation has an uncertain result; verify it externally and acknowledge its record before starting another")
      const existing = store.beginAction({ requestId: body.requestId, accountId: id, action: actionName })
      if (!existing.created) return sendJSON(res, 200, { ...existing.record.result, action: existing.record, status: existing.record.status })
      try { assertIdle(id) }
      catch (err) { store.finishAction(body.requestId, { status: "failed", result: { code: "account_busy" } }); throw err }
      locks.add(id)
      try {
        const options = { ...await authOptions(account), enabled: body.enabled, requestId: body.requestId, ...(action === "reset" ? { chatgpt: chatgptFor() } : {}) }
        const result = action === "credits" ? await quota.setCredits(options) : await quota.reset(options)
        const record = store.finishAction(body.requestId, { status: result.status, result })
        store.audit({ accountId: id, action: actionName, status: result.status, details: { requestId: body.requestId } })
        // Never show pre-mutation quota as fresh: re-read it (keeps the Kilo/BYOK snapshot).
        await refreshQuota(id).catch(() => store.updateAccount(id, { quota: { ...(store.getAccount(id).quota ?? {}), chatgptUsage: null } }))
        return sendJSON(res, 200, { ...result, action: record })
      } catch (err) {
        store.finishAction(body.requestId, { status: "failed", result: { code: /^[a-z_]+$/.test(err.code ?? "") ? err.code : "operation_failed" } })
        store.audit({ accountId: id, action: actionName, status: "failed" })
        throw err
      } finally { locks.delete(id) }
    }
    return sendError(res, { status: 405, code: "method_not_allowed", message: "unsupported method" })
  }

  return { handle, selectAccount, runTurn, busy: (id) => locks.has(id) || (live.get(id) ?? 0) > 0, active: (id) => live.get(id) ?? 0 }
}
