import { spawn } from "node:child_process"
import { RequestError } from "./openai.mjs"
import { fromRuntimeModel } from "./provider.mjs"

// Read-only Kilo account endpoints. Inference never goes through here; it runs
// in the account's Kilo runtime via the `kilo` provider (ai-gateway.kilo.ai).
const CHATGPT = "https://chatgpt.com/backend-api"
const allowed = (url) => [`${CHATGPT}/wham/usage`, `${CHATGPT}/wham/rate-limit-reset-credits`, `${CHATGPT}/wham/rate-limit-reset-credits/consume`].includes(url) ||
  /^https:\/\/api\.kilo\.ai\/api\/profile(\/balance)?$/.test(url) ||
  /^https:\/\/api\.kilo\.ai\/api\/trpc\/openAiChatGpt\.status\?input=[A-Za-z0-9%._~-]{1,300}$/.test(url) ||
  /^https:\/\/ai-gateway\.kilo\.ai\/api\/v1\/(organizations\/[\w-]{1,100}\/)?models$/.test(url)
const quote = (value) => '"' + String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\n/g, "\\n") + '"'

export const tokenOf = (auth) => auth?.type === "api" ? auth.key : auth?.type === "oauth" ? auth.access : null
export const organizationOf = (auth) => auth?.type === "oauth" && typeof auth.accountId === "string" && auth.accountId ? auth.accountId : null

// Secrets are supplied through curl stdin, never process arguments or stderr.
// curl gives one transport for HTTP(S) and SOCKS5 proxies.
export function requestUpstream({ url, method = "GET", body, token, organizationId, headers = [], proxy, signal }) {
  if (typeof url !== "string" || !allowed(url)) throw new RequestError("unsupported upstream URL")
  if (!["GET", "POST"].includes(method)) throw new RequestError("unsupported upstream method")
  const lines = [`url = ${quote(url)}`, `request = ${quote(method)}`, `proxy = ${quote(proxy ?? "")}`, `header = ${quote("Accept: application/json")}`]
  if (body !== undefined) lines.push(`header = ${quote("Content-Type: application/json")}`, `data = ${quote(JSON.stringify(body))}`)
  if (token) lines.push(`header = ${quote("Authorization: Bearer " + token)}`)
  if (organizationId) lines.push(`header = ${quote("X-KiloCode-OrganizationId: " + organizationId)}`)
  for (const header of headers) lines.push(`header = ${quote(header)}`)
  return new Promise((resolve, reject) => {
    const child = spawn("curl", ["--config", "-", "--silent", "--show-error", "--max-time", "20", "--connect-timeout", "8", "--max-filesize", "8388608", "--write-out", "\n%{http_code}"], { stdio: ["pipe", "pipe", "pipe"], signal })
    const chunks = []
    let size = 0, settled = false
    const fail = () => { if (!settled) { settled = true; reject(Object.assign(new RequestError("upstream network request failed"), { status: 502, code: "upstream_unavailable" })) } }
    child.on("error", fail)
    child.stdin.on("error", () => {})
    child.stderr.resume()
    child.stdout.on("data", (chunk) => {
      size += chunk.length
      if (size > 8 * 1024 * 1024) { child.kill(); fail() }
      else chunks.push(chunk)
    })
    child.on("close", (code) => {
      if (settled) return
      if (code !== 0) return fail()
      settled = true
      const output = Buffer.concat(chunks).toString("utf8")
      const boundary = output.lastIndexOf("\n")
      const status = Number(output.slice(boundary + 1))
      let data = null
      try { data = JSON.parse(output.slice(0, boundary)) } catch { /* Non-JSON is unknown, never success evidence. */ }
      resolve({ status, data })
    })
    child.stdin.end(lines.join("\n") + "\n")
  })
}

// Models the gateway would serve through this account's linked ChatGPT
// subscription (BYOK). Kilo tags them per caller; untagged models bill Kilo credits.
export function parseByokModels(data) {
  const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : null
  if (!list) return null
  return list.filter((m) => m && typeof m.id === "string" && m.id.startsWith("openai/") && m.hasUserByokAvailable === true).map((m) => fromRuntimeModel(m.id))
}

const iso = (value) => typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null

// Kilo's own record of the linked ChatGPT subscription. Kilo never learns the
// remaining allowance; it only records when OpenAI answered with a plan
// usage-limit 429 (and the reset time when OpenAI reported one).
export function parseChatGptStatus(data) {
  const value = data?.result?.data?.json ?? data?.result?.data
  if (!value || !["connected", "disconnected", "error"].includes(value.state)) return null
  const limit = value.usageLimit && iso(value.usageLimit.reachedAt) ? { reachedAt: iso(value.usageLimit.reachedAt), resetsAt: iso(value.usageLimit.resetsAt), code: typeof value.usageLimit.code === "string" ? value.usageLimit.code.slice(0, 120) : null } : null
  return {
    state: value.state,
    email: typeof value.email === "string" ? value.email.slice(0, 254) : null,
    connectedAt: iso(value.connectedAt),
    ...(value.state === "error" && typeof value.errorMessage === "string" ? { errorMessage: value.errorMessage.slice(0, 300) } : {}),
    usageLimit: limit,
  }
}

// ---------- ChatGPT subscription usage (read-only, with an imported credential) ----------

const jwtClaims = (token) => {
  try { return JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8")) } catch { return null }
}

// Accepts a sub2api export, Codex auth.json, a Kilo/opencode `openai` auth
// record, or a bare access token. Identity comes from the token's own claims
// (export files sometimes carry a session id in the account-id field).
export function parseChatGptCredential(data, { email } = {}) {
  let value = data
  if (typeof value === "string") {
    const trimmed = value.trim()
    try { value = JSON.parse(trimmed) } catch { value = { access_token: trimmed } }
  }
  if (!value || typeof value !== "object") throw new RequestError("无法识别的 ChatGPT 凭证格式")
  const candidates = Array.isArray(value.accounts) ? value.accounts : Array.isArray(value) ? value : [value]
  const forms = candidates.map((item) => item?.credentials ?? item?.tokens ?? item?.openai ?? item)
  const parsed = forms.map((form) => {
    const access = form?.access_token ?? form?.access ?? form?.accessToken
    if (typeof access !== "string" || access.length > 16384) return null
    const claims = jwtClaims(access)
    const auth = claims?.["https://api.openai.com/auth"]
    if (!claims || claims.iss !== "https://auth.openai.com" || typeof auth?.chatgpt_account_id !== "string") return null
    const profile = claims["https://api.openai.com/profile"] ?? {}
    return {
      access,
      accountId: auth.chatgpt_account_id,
      email: typeof profile.email === "string" ? profile.email : typeof form.email === "string" ? form.email : null,
      plan: typeof auth.chatgpt_plan_type === "string" ? auth.chatgpt_plan_type : null,
      expires: Number.isFinite(claims.exp) ? claims.exp * 1000 : null,
    }
  }).filter(Boolean)
  if (!parsed.length) throw new RequestError("未找到有效的 ChatGPT access token（需由 auth.openai.com 签发）")
  const match = email ? parsed.find((item) => item.email?.toLowerCase() === email.toLowerCase()) : parsed[0]
  if (!match) throw Object.assign(new RequestError(`凭证中的 ChatGPT 账号与该 Kilo 账号绑定的 ${email} 不一致`), { status: 409, code: "chatgpt_identity_mismatch" })
  if (match.expires && match.expires <= Date.now()) throw Object.assign(new RequestError("ChatGPT access token 已过期，请导出新的凭证"), { status: 409, code: "chatgpt_token_expired" })
  return match
}

const percent = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null
function windowOf(value, observedAt) {
  const used = percent(value?.used_percent)
  if (used === null) return null
  const resetAt = Number.isFinite(value.reset_at) ? value.reset_at * 1000 : Number.isFinite(value.reset_after_seconds) ? observedAt + value.reset_after_seconds * 1000 : null
  return { usedPercent: used, remainingPercent: 100 - used, windowSeconds: Number.isFinite(value.limit_window_seconds) ? value.limit_window_seconds : null, resetAt }
}

export function parseChatGptUsage(data, observedAt = Date.now()) {
  const rate = data?.rate_limit
  const credits = data?.credits && typeof data.credits === "object" ? data.credits : null
  const balance = typeof credits?.balance === "number" ? credits.balance : typeof credits?.balance === "string" && /^\d+(\.\d+)?$/.test(credits.balance) ? Number(credits.balance) : null
  return {
    plan: typeof data?.plan_type === "string" ? data.plan_type : null,
    allowed: typeof rate?.allowed === "boolean" ? rate.allowed : null,
    limitReached: typeof rate?.limit_reached === "boolean" ? rate.limit_reached : null,
    primary: windowOf(rate?.primary_window, observedAt),
    secondary: windowOf(rate?.secondary_window, observedAt),
    credits: credits ? { balance, hasCredits: typeof credits.has_credits === "boolean" ? credits.has_credits : null, unlimited: typeof credits.unlimited === "boolean" ? credits.unlimited : null } : null,
    checkedAt: observedAt,
  }
}

// Codex rate-limit reset cards (count and nearest expiry).
function cardExpiry(value) {
  let timestamp
  if (typeof value === "number" && Number.isFinite(value) && value > 0) timestamp = value < 1e12 ? value * 1000 : value
  else if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) {
    const [year, month, day] = value.slice(0, 10).split("-").map(Number)
    if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null
    timestamp = Date.parse(value)
  }
  return Number.isFinite(timestamp) && Number.isFinite(new Date(timestamp).getTime()) ? timestamp : null
}

export function parseResetCredits(value) {
  if (!value || typeof value !== "object") return null
  const wrappers = ["credits", "rate_limit_reset_credits", "items", "data"].map((key) => value[key])
  const containers = [value, ...wrappers.filter((item) => item && typeof item === "object" && !Array.isArray(item))]
  const counted = containers.find((item) => Object.hasOwn(item, "available_count"))
  const count = counted?.available_count
  if (counted && (!Number.isSafeInteger(count) || count < 0)) return null
  const items = [value, ...wrappers, ...containers.map((item) => item.credits)].find(Array.isArray)
  const validItems = items && items.every((item) => item && typeof item === "object" && !Array.isArray(item))
  if (!validItems && !counted) return null
  const available = validItems ? items.filter((item) => {
    const type = item.reset_type ?? item.resetType
    return (item.used === undefined || item.used === false) &&
      (item.status === undefined || typeof item.status === "string" && item.status.toLowerCase() === "available") &&
      (type === undefined || typeof type === "string" && ["codex_rate_limits", "rate_limit_reset_credit"].includes(type.toLowerCase()))
  }) : []
  const result = { availableCount: counted ? count : available.length }
  const expiries = available.map((item) => cardExpiry(item.expires_at ?? item.expiresAt)).filter((expiry) => expiry !== null)
  if (result.availableCount > 0 && expiries.length) {
    result.expiresAt = expiries.reduce((nearest, expiry) => Math.min(nearest, expiry))
    result.expiries = expiries
  }
  return result
}


// Official per-token prices of the OpenAI models from the gateway catalog.
export function parsePricing(data) {
  const list = Array.isArray(data?.data) ? data.data : []
  const price = (value) => { const n = Number(value); return Number.isFinite(n) && n >= 0 ? n : null }
  const result = {}
  for (const model of list) {
    if (typeof model?.id !== "string" || !model.id.startsWith("openai/") || !model.pricing) continue
    const p = model.pricing, input = price(p.prompt), output = price(p.completion)
    if (input === null || output === null) continue
    result[fromRuntimeModel(model.id)] = { input, output, cacheRead: price(p.input_cache_read) ?? input }
  }
  return result
}

const chatgptHeadersOf = (chatgpt) => {
  if (!chatgpt?.access || !chatgpt.accountId) throw Object.assign(new RequestError("请先导入该账号的 ChatGPT 凭证"), { status: 409, code: "chatgpt_credential_required" })
  return [`Authorization: Bearer ${chatgpt.access}`, `ChatGPT-Account-Id: ${chatgpt.accountId}`, "User-Agent: codex_cli_rs/0.50.0"]
}

export function createQuotaClient({ request = requestUpstream } = {}) {
  const get = async (options, url) => {
    try { return await request({ ...options, url }) }
    catch { return { status: 0, data: null } }
  }
  return {
    async query({ auth, proxy, chatgpt }) {
      const token = tokenOf(auth)
      if (!token) throw Object.assign(new RequestError("Kilo account credentials are unavailable"), { status: 409, code: "auth_unavailable" })
      const organizationId = organizationOf(auth)
      const options = { token, organizationId, proxy }
      // An org-scoped login only uses that org's ChatGPT connection, never the personal one.
      const modelsURL = organizationId && /^[\w-]{1,100}$/.test(organizationId) ? `https://ai-gateway.kilo.ai/api/v1/organizations/${organizationId}/models` : organizationId ? null : "https://ai-gateway.kilo.ai/api/v1/models"
      const statusInput = encodeURIComponent(JSON.stringify({ json: organizationId ? { organizationId } : {} }))
      // Subscription usage needs the account's own ChatGPT credential (imported, read-only).
      const chatgptHeaders = chatgpt?.access ? [`Authorization: Bearer ${chatgpt.access}`, `ChatGPT-Account-Id: ${chatgpt.accountId}`, "User-Agent: codex_cli_rs/0.50.0"] : null
      const [profile, balance, models, chatgptStatus, usage, resets] = await Promise.all([
        get(options, "https://api.kilo.ai/api/profile"),
        get(options, "https://api.kilo.ai/api/profile/balance"),
        modelsURL ? get(options, modelsURL) : Promise.resolve({ status: 0, data: null }),
        get(options, `https://api.kilo.ai/api/trpc/openAiChatGpt.status?input=${statusInput}`),
        chatgptHeaders ? get({ proxy, headers: chatgptHeaders }, `${CHATGPT}/wham/usage`) : Promise.resolve(null),
        chatgptHeaders ? get({ proxy, headers: chatgptHeaders }, `${CHATGPT}/wham/rate-limit-reset-credits`) : Promise.resolve(null),
      ]) 
      const errors = []
      let chatgptUsage = null
      if (usage?.status === 200) chatgptUsage = { ...parseChatGptUsage(usage.data), resetCredits: resets?.status === 200 ? parseResetCredits(resets.data) : null }
      else if (usage) {
        chatgptUsage = { error: usage.status === 401 || usage.status === 403 ? "credential_rejected" : "unavailable", http: usage.status, checkedAt: Date.now() }
        errors.push({ source: "chatgpt_usage", code: chatgptUsage.error, http: usage.status })
      }
      const kiloChatgpt = chatgptStatus.status === 200 ? parseChatGptStatus(chatgptStatus.data) : null
      if (profile.status === 401 || profile.status === 403) errors.push({ source: "profile", code: "unauthorized", http: profile.status })
      else if (profile.status !== 200) errors.push({ source: "profile", code: "unavailable", http: profile.status })
      const amount = balance.status === 200 ? balance.data?.balance : null
      if (typeof amount !== "number") errors.push({ source: "balance", code: "unavailable", http: balance.status })
      const byokModels = models.status === 200 ? parseByokModels(models.data) : null
      if (!byokModels) errors.push({ source: "byok", code: modelsURL ? "unavailable" : "organization_unsupported", http: models.status })
      if (!kiloChatgpt) errors.push({ source: "chatgpt", code: "unavailable", http: chatgptStatus.status })
      const email = profile.status === 200 ? profile.data?.user?.email ?? profile.data?.email : null
      return {
        provider: "kilo",
        email: typeof email === "string" ? email.slice(0, 254) : null,
        balance: typeof amount === "number" && Number.isFinite(amount) ? amount : null,
        byok: byokModels ? { connected: byokModels.length > 0 && kiloChatgpt?.state !== "error" && kiloChatgpt?.state !== "disconnected", models: byokModels } : null,
        chatgpt: kiloChatgpt,
        chatgptUsage,
        pricing: models.status === 200 ? parsePricing(models.data) : null,
        authInvalid: profile.status === 401 || profile.status === 403,
        allowed: null,
        limitReached: null,
        checkedAt: Date.now(),
        errors,
      }
    },
    // Reset cards need the account's imported ChatGPT credential.
    async resetCredits({ chatgpt, proxy }) {
      const response = await get({ proxy, headers: chatgptHeadersOf(chatgpt) }, `${CHATGPT}/wham/rate-limit-reset-credits`)
      if (response.status === 401 || response.status === 403) throw Object.assign(new RequestError("ChatGPT 凭证被拒绝，请重新导入"), { status: 409, code: "chatgpt_credential_rejected" })
      const cards = response.status === 200 ? parseResetCredits(response.data) : null
      if (!cards) throw Object.assign(new RequestError("重置次数查询失败，请稍后重试"), { status: 502, code: "reset_credits_unavailable" })
      return { ...cards, checkedAt: Date.now() }
    },
    async reset({ chatgpt, proxy, requestId }) {
      const headers = chatgptHeadersOf(chatgpt)
      const available = await get({ proxy, headers }, `${CHATGPT}/wham/rate-limit-reset-credits`)
      const cards = available.status === 200 ? parseResetCredits(available.data) : null
      if (!cards || cards.availableCount < 1) throw Object.assign(new RequestError("没有确认可用的重置次数"), { status: 409, code: "reset_unavailable" })
      try {
        const result = await request({ proxy, headers, method: "POST", url: `${CHATGPT}/wham/rate-limit-reset-credits/consume`, body: { redeem_request_id: requestId } })
        if (result.status >= 200 && result.status < 300 && Number.isSafeInteger(result.data?.windows_reset) && result.data.windows_reset >= 0)
          return { status: "confirmed", windowsReset: result.data.windows_reset, dispatched: true }
      } catch { /* A dispatched consumption must never be retried automatically. */ }
      return { status: "unknown", dispatched: true }
    },
    async testProxy(proxy) {
      const start = Date.now()
      try {
        const response = await request({ proxy, url: "https://api.kilo.ai/api/profile" })
        return { ok: response.status >= 200 && response.status < 500 && response.status !== 407, latencyMs: Date.now() - start, http: response.status }
      } catch { return { ok: false, latencyMs: Date.now() - start, error: "proxy connection failed" } }
    },
  }
}
