import http from "node:http"
import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import { pathToFileURL, fileURLToPath } from "node:url"
import { readFile, writeFile, mkdir, chmod, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createKilo } from "./kilo.mjs"
import { createMcp } from "./mcp.mjs"
import { createBridge } from "./bridge.mjs"
import { createResponseStore } from "./state.mjs"
import { createAccountAuth } from "./auth.mjs"
import { RequestError, parseChat, parseResponses, sendError, sendJSON, writeChat, writeResponses } from "./openai.mjs"
import { PROVIDER, isByokFamily, fromRuntimeModel } from "./provider.mjs"
import { kiloIdentity } from "./imports.mjs"

// Kilo gateway catalog, narrowed to OpenAI models (the only ones a linked
// ChatGPT subscription can serve) and exposed under bare IDs.
async function catalog(kilo) {
  const providers = await kilo.call("GET", "/provider")
  const provider = providers.all?.find((item) => item.id === PROVIDER)
  return Object.entries(provider?.models ?? {}).filter(([id]) => isByokFamily(id)).map(([id, value]) => ({ id: fromRuntimeModel(id), name: value.name ?? id }))
}

export function readConfig(env = process.env) {
  const required = (name) => {
    if (!env[name]) throw new Error(`missing env ${name}`)
    return env[name]
  }
  const integer = (name, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) => {
    const value = Number(env[name] ?? fallback)
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`invalid ${name}`)
    return value
  }
  let allowedModels = null
  if (env.KILO2API_ALLOWED_MODELS !== undefined) {
    try {
      const models = JSON.parse(env.KILO2API_ALLOWED_MODELS)
      if (!Array.isArray(models) || models.length > 500) throw new Error()
      allowedModels = [...new Set(models.map((model) => {
        if (typeof model !== "string") throw new Error()
        const id = model.replace(/^openai\//, "")
        if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(id)) throw new Error()
        return id
      }))]
    } catch { throw new Error("invalid KILO2API_ALLOWED_MODELS") }
  }
  const config = {
    apiKey: required("KILO2API_API_KEY"),
    internalToken: required("KILO2API_INTERNAL_TOKEN"),
    kiloPassword: required("KILO_SERVER_PASSWORD"),
    adminKey: env.KILO2API_ADMIN_KEY,
    compactionKey: env.KILO2API_COMPACTION_KEY,
    port: integer("PORT", 8790, 0, 65535),
    host: env.HOST ?? "127.0.0.1",
    kiloURL: env.KILO_URL ?? "http://127.0.0.1:4096",
    controlURL: env.KILO2API_CONTROL_URL ?? "http://host.docker.internal:8790",
    model: (env.KILO2API_DEFAULT_MODEL ?? "gpt-6.1-terra").replace(/^openai\//, ""),
    allowedModels,
    // Base64 screenshots make agent requests large; 32 MiB leaves room for several.
    maxBody: integer("KILO2API_MAX_BODY_BYTES", 32 * 1024 * 1024),
    maxConcurrent: integer("KILO2API_MAX_CONCURRENT", 4, 1, 256),
    timeoutMs: integer("KILO2API_TIMEOUT_MS", 300_000, 1000, 1_800_000),
    // Default 800000 (UTF-8 bytes, roughly 200k-400k real tokens): well before the
    // ~1.02M-token point where Kilo's own auto-compaction would trigger, to keep
    // every re-sent history (and ChatGPT plan usage) bounded. Needs a compaction key.
    thresholdTokens: integer("KILO2API_COMPACTION_THRESHOLD_TOKENS", env.KILO2API_COMPACTION_KEY ? 800_000 : 0, 0, 2_000_000),
    retainMessages: integer("KILO2API_COMPACTION_RETAIN_MESSAGES", 6, 1, 1000),
    maxRunningRuntimes: integer("KILO2API_MAX_RUNNING_RUNTIMES", 8, 1, 64),
    accountImportLimit: integer("KILO2API_IMPORT_MAX_ACCOUNTS", 500, 1, 500),
    envFile: resolve(env.KILO2API_ENV_FILE ?? fileURLToPath(new URL("../.env", import.meta.url))),
    stateMaxEntries: integer("KILO2API_STATE_MAX_ENTRIES", 1000),
    stateMaxBytes: integer("KILO2API_STATE_MAX_BYTES", 64 * 1024 * 1024),
    stateTtlMs: integer("KILO2API_STATE_TTL_MS", 3_600_000),
    controlDir: resolve(env.KILO2API_CONTROL_DIR ?? fileURLToPath(new URL("../control-data", import.meta.url))),
    runtimeImage: env.KILO2API_RUNTIME_IMAGE ?? "kilo2api-runtime:latest",
  }
  const secrets = [config.apiKey, config.internalToken, config.adminKey].filter(Boolean)
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(config.model)) throw new Error("invalid KILO2API_DEFAULT_MODEL")
  if (config.allowedModels?.length && !config.allowedModels.includes(config.model)) config.model = config.allowedModels[0]
  if (new Set(secrets).size !== secrets.length) throw new Error("public, internal and admin keys must be distinct")
  if (config.compactionKey && Buffer.byteLength(config.compactionKey) < 32) throw new Error("KILO2API_COMPACTION_KEY must be at least 32 bytes")
  if (config.thresholdTokens && !config.compactionKey) throw new Error("automatic compaction requires KILO2API_COMPACTION_KEY")
  for (const value of [config.kiloURL, config.controlURL]) {
    const url = new URL(value)
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new Error("invalid runtime/control URL")
  }
  return config
}

const digest = (value) => createHash("sha256").update(value).digest()
const bearer = (req, expected) => {
  if (!expected) return false
  const header = req.headers.authorization ?? ""
  return timingSafeEqual(digest(header.startsWith("Bearer ") ? header.slice(7) : ""), digest(expected))
}

export function createGateway({ config, kilo, bridge, compaction, contexts = new Map(), mcp = createMcp(), store = createResponseStore({ maxEntries: config.stateMaxEntries, maxBytes: config.stateMaxBytes, ttlMs: config.stateTtlMs }), auth, control }) {
  let active = 0
  const controllers = new Set()

  async function readJSON(req) {
    let size = 0
    const chunks = []
    for await (const chunk of req) {
      size += chunk.length
      if (size > config.maxBody) throw Object.assign(new RequestError("request body too large"), { status: 413 })
      chunks.push(chunk)
    }
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") }
    catch { throw new RequestError("invalid JSON body") }
  }

  async function handleOpenAI(req, res, kind) {
    if (auth?.busy) return sendError(res, { status: 409, code: "account_authorizing", message: "account authorization is active; retry after completion" })
    if (active >= config.maxConcurrent) return sendError(res, { status: 429, code: "gateway_busy", message: "gateway concurrency limit reached" })
    active++
    const controller = new AbortController()
    let reading = true
    controllers.add(controller)
    const cancel = () => { if (!res.writableEnded) controller.abort() }
    req.once("aborted", cancel)
    res.once("close", cancel)
    const stopBlockedIO = () => { if (reading || res.headersSent) res.destroy() }
    controller.signal.addEventListener("abort", stopBlockedIO)
    const timer = setTimeout(() => controller.abort(new DOMException("request timed out", "TimeoutError")), config.timeoutMs)
    timer.unref()
    let events
    try {
      const body = await readJSON(req)
      reading = false
      const defaults = { model: config.model, compaction, forCompaction: kind === "compact" }
      let turn = kind === "chat" ? parseChat(body, defaults) : parseResponses(body, defaults, store)
      if (Array.isArray(config.allowedModels) && !config.allowedModels.includes(turn.model)) throw Object.assign(new RequestError("该模型未在全局模型列表中启用"), { code: "model_not_allowed" })
      turn.protocol = kind
      turn.conversationID = typeof body.prompt_cache_key === "string" ? body.prompt_cache_key : undefined
      if (turn.conversationID?.length > 200) throw new RequestError("prompt_cache_key is too long")
      if (bridge.selectAccount) turn = bridge.selectAccount(turn, req.headers["x-kilo-account-id"])
      if (kind === "compact") {
        if (body.stream) throw new RequestError("compact does not support streaming")
        if (!compaction) throw Object.assign(new RequestError("compaction is not configured"), { status: 503 })
        return sendJSON(res, 200, await compaction.compact(turn, { signal: controller.signal }))
      }
      if (compaction) turn = await compaction.prepare(turn, { signal: controller.signal })
      controller.signal.throwIfAborted()
      events = bridge.runTurn(turn, { signal: controller.signal })
      const options = { model: turn.model, stream: !!body.stream, turn, store, includeUsage: !!body.stream_options?.include_usage }
      if (kind === "chat") await writeChat(events, res, options)
      else await writeResponses(events, res, options)
    } finally {
      clearTimeout(timer)
      controller.signal.removeEventListener("abort", stopBlockedIO)
      controller.abort()
      await events?.return()
      req.off("aborted", cancel)
      res.off("close", cancel)
      controllers.delete(controller)
      active--
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost")
    try {
      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/console")) {
        res.writeHead(302, { location: "/console/" }); return res.end()
      }
      const consolePolicy = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'"
      // Model-generated HTML preview: inline/CDN scripts and styles may run, but
      // it is framed only by the console, sandboxed to an opaque origin, and
      // cannot make network requests (no exfiltration of anything it renders).
      const previewPolicy = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' https:; style-src 'unsafe-inline' https:; img-src data: blob: https:; font-src data: https:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'"
      const assets = { "/console/": ["index.html", "text/html; charset=utf-8", consolePolicy], "/console/app.js": ["app.js", "text/javascript; charset=utf-8", consolePolicy], "/console/style.css": ["style.css", "text/css; charset=utf-8", consolePolicy], "/console/preview.html": ["preview.html", "text/html; charset=utf-8", previewPolicy] }
      if (req.method === "GET" && assets[url.pathname]) {
        const [file, type, policy] = assets[url.pathname]
        const body = await readFile(new URL(`../ui/${file}`, import.meta.url))
        res.writeHead(200, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": policy, "referrer-policy": "no-referrer" })
        return res.end(body)
      }
      if (url.pathname === "/health" && req.method === "GET") {
        const ok = await kilo.call("GET", "/global/health").then(() => true, () => false)
        return sendJSON(res, ok ? 200 : 503, { status: ok ? "ok" : "runtime_unavailable" })
      }

      if (url.pathname.startsWith("/admin/")) {
        if (!config.adminKey || (!auth && !control)) return sendError(res, { status: 404, code: "not_found", message: "admin API is disabled" })
        if (!bearer(req, config.adminKey)) return sendError(res, { status: 401, code: "unauthorized", message: "invalid admin key" })
        if (url.pathname.startsWith("/admin/control/") && control) return await control.handle(req, res, url, readJSON)
        if (auth) return await auth.handle(req, res, url, readJSON)
        return sendError(res, { status: 404, code: "not_found", message: "not found" })
      }

      if (url.pathname.startsWith("/internal/") || url.pathname.startsWith("/mcp/")) {
        if (!bearer(req, config.internalToken)) return sendError(res, { status: 401, code: "unauthorized", message: "unauthorized" })
        const ctxMatch = url.pathname.match(/^\/internal\/ctx\/([\w-]+)$/)
        if (ctxMatch && req.method === "GET") {
          const ctx = contexts.get(ctxMatch[1])
          return ctx ? sendJSON(res, 200, ctx) : sendError(res, { status: 404, code: "not_found", message: "no context" })
        }
        const mcpMatch = url.pathname.match(/^\/mcp\/([\w-]+)$/)
        if (mcpMatch) {
          if (req.method === "DELETE") return sendJSON(res, 200, {})
          if (req.method !== "POST") return sendError(res, { status: 405, code: "method_not_allowed", message: "use POST" })
          const message = await readJSON(req)
          const batch = Array.isArray(message) ? message : [message]
          if (!batch.length || batch.some((m) => !m || typeof m !== "object" || typeof m.method !== "string")) throw new RequestError("invalid JSON-RPC request")
          const replies = (await Promise.all(batch.map((m) => mcp.handle(mcpMatch[1], m)))).filter(Boolean)
          if (!replies.length) { res.writeHead(202); return res.end() }
          return sendJSON(res, 200, Array.isArray(message) ? replies : replies[0])
        }
        return sendError(res, { status: 404, code: "not_found", message: "not found" })
      }

      if (url.pathname.startsWith("/v1/")) {
        if (!bearer(req, config.apiKey)) return sendError(res, { status: 401, code: "invalid_api_key", message: "invalid API key" })
        if (url.pathname === "/v1/models" && req.method === "GET") {
          const models = (await catalog(kilo)).map((m) => m.id).filter((id) => !Array.isArray(config.allowedModels) || config.allowedModels.includes(id))
          return sendJSON(res, 200, { object: "list", data: models.map((id) => ({ id, object: "model", created: 0, owned_by: "openai" })) })
        }
        const routes = { "/v1/chat/completions": "chat", "/v1/responses": "responses", "/v1/responses/compact": "compact" }
        if (routes[url.pathname] && req.method === "POST") return await handleOpenAI(req, res, routes[url.pathname])
      }
      sendError(res, { status: 404, code: "not_found", message: "not found" })
    } catch (err) {
      if (res.destroyed) return
      if (res.headersSent) return res.end()
      const safe = Number.isInteger(err.status) && err.status >= 400 && err.status <= 599 && typeof err.code === "string"
      const aborted = err.name === "AbortError" || err.name === "TimeoutError"
      sendError(res, { status: aborted ? 504 : safe ? err.status : 500, code: aborted ? "request_timeout" : safe ? err.code : "internal_error", message: aborted ? "request cancelled or timed out" : safe ? err.message : "gateway request failed" })
    }
  })
  server.requestTimeout = 30_000
  server.headersTimeout = 15_000
  return { server, get active() { return active }, abortAll() { for (const controller of controllers) controller.abort() } }
}

async function main() {
  const derive = (purpose) => createHmac("sha256", process.env.KILO2API_INTERNAL_TOKEN).update(`kilo2api/local/${purpose}/v1`).digest("hex")
  if (process.env.KILO2API_INTERNAL_TOKEN) {
    process.env.KILO2API_ADMIN_KEY ||= derive("admin")
    process.env.KILO2API_COMPACTION_KEY ||= derive("compaction")
  }
  const config = readConfig()
  const kilo = createKilo({ url: config.kiloURL, username: "kilo", password: config.kiloPassword })
  const contexts = new Map()
  const mcp = createMcp()
  let legacyBridge = createBridge({ kilo, contexts, mcp, controlURL: config.controlURL, internalToken: config.internalToken, timeoutMs: config.timeoutMs })
  const { createControlStore } = await import("./control-store.mjs")
  const { createRuntimeManager } = await import("./runtimes.mjs")
  const { createControlPlane } = await import("./control-plane.mjs")
  const { createQuotaClient } = await import("./quota.mjs")
  const database = createControlStore({ file: join(config.controlDir, "control.sqlite"), key: process.env.KILO2API_CONTROL_KEY || derive("control-store") })
  await mkdir(config.controlDir, { recursive: true, mode: 0o700 })
  await writeFile(join(config.controlDir, "admin-key"), config.adminKey, { mode: 0o600 })
  await chmod(join(config.controlDir, "admin-key"), 0o600)
  const legacyFile = fileURLToPath(new URL("../runtime-data/kilo/auth.json", import.meta.url))
  const legacyCredentials = async () => {
    try { return JSON.parse(await readFile(legacyFile, "utf8"))[PROVIDER] ?? null }
    catch { throw Object.assign(new RequestError("existing runtime credentials are unavailable"), { status: 409, code: "auth_unavailable" }) }
  }
  let legacy = database.listAccounts().find((a) => a.authState === "legacy")
  if (!legacy) {
    const credentials = await legacyCredentials().catch(() => null)
    const identity = kiloIdentity(credentials)
    legacy = database.createAccount({ name: "共享 Kilo runtime 账号", authState: "legacy", ...(identity ? { identityHash: createHash("sha256").update(identity).digest("hex") } : {}) })
  }
  // The shared runtime only serves traffic when it holds Kilo credentials;
  // without them it would fail every request, so keep it out of scheduling.
  const legacyReady = Boolean(await legacyCredentials().catch(() => null))
  if (legacy.enabled && !legacyReady) {
    legacy = database.updateAccount(legacy.id, { enabled: false, lastError: "shared runtime has no Kilo credentials (runtime-data/kilo/auth.json)" })
    console.warn("kilo2api: shared runtime account disabled: no Kilo credentials in runtime-data/kilo/auth.json")
  }
  let defaultProxy = process.env.RUNTIME_HTTPS_PROXY || undefined
  if (defaultProxy) { const proxy = new URL(defaultProxy); if (proxy.hostname === "host.docker.internal") proxy.hostname = "127.0.0.1"; defaultProxy = proxy.href }
  // Surface the deployment's real egress in the proxy pool; unbound managed
  // accounts mean direct egress, exactly as the UI's selector promises.
  let deploymentProxyId = null
  if (defaultProxy) {
    const found = database.listProxies().find((p) => database.getProxy(p.id, { secret: true }).url === defaultProxy)
    deploymentProxyId = (found ?? database.createProxy({ name: "原服务部署出口", url: defaultProxy })).id
  }
  if (legacy.proxyId !== deploymentProxyId) legacy = database.updateAccount(legacy.id, { proxyId: deploymentProxyId })
  const manager = createRuntimeManager({ store: database, dataDir: config.controlDir, image: config.runtimeImage, controlURL: config.controlURL, internalToken: config.internalToken, contexts, mcp, timeoutMs: config.timeoutMs })
  let control
  let gateway
  const auth = createAccountAuth({ kilo, isBusy: () => gateway.active > 0 })
  const admission = (id) => {
    if (["running", "starting"].includes(manager.status(id).state)) return
    const running = database.listAccounts().filter((a) => a.id !== legacy.id && ["running", "starting"].includes(manager.status(a.id).state)).length
    if (running >= config.maxRunningRuntimes) throw Object.assign(new RequestError("runtime limit reached; stop an idle account runtime first"), { status: 409, code: "runtime_limit" })
  }
  const runtimes = {
    status: (id) => id === legacy.id ? { state: "running", active: control?.active(id) ?? 0 } : manager.status(id),
    busy: (id) => id === legacy.id ? auth.busy || (control?.active(id) ?? 0) > 0 : manager.busy(id) || manager.status(id).state === "starting",
    async start(id, options) { if (id === legacy.id) return { kilo, bridge: legacyBridge }; admission(id); return manager.start(id, options) },
    async stop(id, options) { if (id === legacy.id) throw Object.assign(new RequestError("existing runtime lifecycle is managed by deployment"), { status: 409, code: "legacy_runtime" }); return manager.stop(id, options) },
    async remove(id) { if (id !== legacy.id) await rm(join(config.controlDir, "runtimes", id), { recursive: true, force: true }) },
    async authController(id) { admission(id); return manager.authController(id) },
    async readAuth(id) { if (id === legacy.id) return legacyCredentials(); const pending = database.getAccountAuth(id); return pending ?? manager.readAuth(id) },
    async *runTurn(id, turn, options) {
      if (id === legacy.id) { yield* legacyBridge.runTurn(turn, options); return }
      admission(id)
      yield* manager.runTurn(id, turn, options)
    },
  }
  const { createCompaction } = await import("./compaction.mjs")
  const { createSettingsManager } = await import("./settings.mjs")
  let compaction
  const settingsManager = createSettingsManager({ config, envFile: config.envFile, onApply: (patch) => {
    const next = { ...config, ...patch }
    const nextBridge = createBridge({ kilo, contexts, mcp, controlURL: config.controlURL, internalToken: config.internalToken, timeoutMs: next.timeoutMs })
    const nextCompaction = createCompaction({ key: next.compactionKey, runTurn: control.runTurn, thresholdTokens: next.thresholdTokens, retainMessages: next.retainMessages })
    if (patch.timeoutMs !== undefined) manager.configure({ timeoutMs: next.timeoutMs })
    legacyBridge = nextBridge
    Object.assign(compaction, nextCompaction)
  } })
  // Without Kilo credentials the shared runtime only serves the catalog and health
  // checks; it is not an account, so the console does not list it.
  control = createControlPlane({ store: database, runtimes, quota: createQuotaClient(), config, settingsManager, hidden: new Set(legacyReady ? [] : [legacy.id]), getModels: async () => {
    return catalog(kilo)
  } })
  const bridge = control
  compaction = createCompaction({ key: config.compactionKey, runTurn: bridge.runTurn, thresholdTokens: config.thresholdTokens, retainMessages: config.retainMessages })
  gateway = createGateway({ config, kilo, bridge, compaction, contexts, mcp, auth, control })
  gateway.server.listen(config.port, config.host, () => console.log(`kilo2api listening on http://${config.host}:${gateway.server.address().port}`))
  const shutdown = () => {
    gateway.abortAll()
    gateway.server.close(async () => { await manager.close(); await kilo.stop(); database.close(); process.exitCode = 0 })
    setTimeout(() => { gateway.server.closeAllConnections(); void manager.close(); void kilo.stop() }, 5000).unref()
  }
  process.once("SIGTERM", shutdown)
  process.once("SIGINT", shutdown)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { console.error("gateway startup failed; check configuration and runtime availability"); process.exitCode = 1 })
}
