import { spawn } from "node:child_process"
import { RequestError } from "./openai.mjs"

const base = "https://chatgpt.com/backend-api"
const feature = "can_consume_personal_credits_chatpass"
const appId = "oaiapp_Abz1xcqSQAvvIwtxyemZbXBJ"
const quote = (value) => '"' + String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\n/g, "\\n") + '"'
const paths = ["/wham/usage", "/wham/rate-limit-reset-credits", "/wham/rate-limit-reset-credits/consume", "/settings/user", "/settings/account_user_setting", "/wham/usage/chatpass/apps"]

// Secrets are supplied through curl stdin, never process arguments or stderr.
// curl supplies one transport for HTTP(S) and SOCKS5 without changing account auth.
export function requestUpstream({ method = "GET", path = "/wham/usage", auth, proxy, body, signal, testProxy = false }) {
  if (!paths.includes(path.split("?")[0])) throw new RequestError("unsupported upstream path")
  const lines = [`url = ${quote(base + path)}`, `request = ${quote(method)}`, `proxy = ${quote(proxy ?? "")}`]
  if (!testProxy) {
    lines.push(`header = ${quote("Authorization: Bearer " + auth.access)}`, `header = ${quote("ChatGPT-Account-Id: " + auth.accountId)}`)
  }
  lines.push(`header = ${quote("Accept: application/json")}`)
  if (body !== undefined) lines.push(`header = ${quote("Content-Type: application/json")}`, `data = ${quote(JSON.stringify(body))}`)
  return new Promise((resolve, reject) => {
    const child = spawn("curl", ["--config", "-", "--silent", "--show-error", "--max-time", "20", "--connect-timeout", "8", "--max-filesize", "2097152", "--write-out", "\n%{http_code}"], { stdio: ["pipe", "pipe", "pipe"], signal })
    const chunks = []
    let size = 0, settled = false
    const fail = () => { if (!settled) { settled = true; reject(Object.assign(new RequestError("upstream network request failed"), { status: 502, code: "upstream_unavailable" })) } }
    child.on("error", fail)
    child.stdin.on("error", () => {})
    child.stderr.resume()
    child.stdout.on("data", (chunk) => {
      size += chunk.length
      if (size > 2 * 1024 * 1024) { child.kill(); fail() }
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

export function parseQuotaWindow(value, observedAt = Math.floor(Date.now() / 1000)) {
  if (!value || typeof value.used_percent !== "number" || !Number.isFinite(value.used_percent) || value.used_percent < 0 || value.used_percent > 100) return null
  const resetAt = Number.isFinite(value.reset_at) ? value.reset_at : Number.isFinite(value.reset_after_seconds) ? observedAt + value.reset_after_seconds : null
  return { usedPercent: value.used_percent, windowSeconds: Number.isFinite(value.limit_window_seconds) ? value.limit_window_seconds : null, resetAt }
}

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

export function createQuotaClient({ request = requestUpstream } = {}) {
  function validate(auth) {
    if (auth?.type !== "oauth" || !auth.access || !auth.accountId) throw Object.assign(new RequestError("OAuth account identity is unavailable"), { status: 409, code: "auth_unavailable" })
    if (!Number.isFinite(auth.expires) || auth.expires <= Date.now()) throw Object.assign(new RequestError("access token needs Kilo refresh; send an explicit model request through this account, then query again"), { status: 409, code: "auth_refresh_required" })
  }
  const get = async (options, path) => {
    try { return await request({ ...options, method: "GET", path }) }
    catch { return { status: 0, data: null } }
  }
  const creditsOf = (response) => ({ supported: response.status === 200 && typeof response.data?.settings?.[feature] === "boolean", enabled: response.status === 200 && typeof response.data?.settings?.[feature] === "boolean" ? response.data.settings[feature] : null })

  return {
    async query(options) {
      validate(options.auth)
      const [usage, settings, resets] = await Promise.all([get(options, "/wham/usage"), get(options, "/settings/user"), get(options, "/wham/rate-limit-reset-credits")])
      const rate = usage.status === 200 ? usage.data?.rate_limit : null
      const primary = parseQuotaWindow(rate?.primary_window), secondary = parseQuotaWindow(rate?.secondary_window)
      const balanceData = usage.status === 200 && usage.data?.credits && typeof usage.data.credits === "object" && !Array.isArray(usage.data.credits) ? usage.data.credits : null
      const rawBalance = balanceData?.balance
      const balance = typeof rawBalance === "number" ? rawBalance : typeof rawBalance === "string" && /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(rawBalance) ? Number(rawBalance) : null
      const credits = { ...creditsOf(settings), balance: Number.isFinite(balance) && balance >= 0 ? balance : null, hasCredits: typeof balanceData?.has_credits === "boolean" ? balanceData.has_credits : null, unlimited: typeof balanceData?.unlimited === "boolean" ? balanceData.unlimited : null }
      const resetCredits = resets.status === 200 ? parseResetCredits(resets.data) : null
      const errors = []
      if (!rate || (typeof rate.allowed !== "boolean" && typeof rate.limit_reached !== "boolean")) errors.push({ source: "quota", code: "unavailable", http: usage.status })
      if (!credits.supported) errors.push({ source: "credits", code: "unsupported_or_unavailable", http: settings.status })
      if (!resetCredits) errors.push({ source: "resetCredits", code: "unavailable", http: resets.status })
      return { plan: typeof usage.data?.plan_type === "string" ? usage.data.plan_type : null, allowed: typeof rate?.allowed === "boolean" ? rate.allowed : null, limitReached: typeof rate?.limit_reached === "boolean" ? rate.limit_reached : null, primary, secondary, credits, resetCredits, checkedAt: Date.now(), errors }
    },
    async setCredits(options) {
      validate(options.auth)
      if (typeof options.enabled !== "boolean") throw new RequestError("enabled must be a boolean")
      const current = creditsOf(await get(options, "/settings/user"))
      if (!current.supported) throw Object.assign(new RequestError("credits setting is not supported by this account grant"), { status: 409, code: "credits_unsupported" })
      if (current.enabled === options.enabled) return { status: "confirmed", enabled: options.enabled, dispatched: false }
      if (options.enabled) {
        const apps = await get(options, "/wham/usage/chatpass/apps")
        if (apps.status !== 200 || !apps.data?.items?.some((item) => item.id === appId)) throw Object.assign(new RequestError("Kilo credits application link is not confirmed"), { status: 409, code: "credits_link_required" })
      }
      try {
        const result = await request({ ...options, method: "PATCH", path: `/settings/account_user_setting?feature=${feature}&value=${options.enabled}` })
        if (result.status < 200 || result.status >= 300) return { status: "unknown", dispatched: true }
        const verified = creditsOf(await get(options, "/settings/user"))
        return verified.supported && verified.enabled === options.enabled ? { status: "confirmed", enabled: options.enabled, dispatched: true } : { status: "unknown", dispatched: true }
      } catch { return { status: "unknown", dispatched: true } }
    },
    async reset(options) {
      validate(options.auth)
      const available = await get(options, "/wham/rate-limit-reset-credits")
      const cards = available.status === 200 ? parseResetCredits(available.data) : null
      if (!cards || cards.availableCount < 1) throw Object.assign(new RequestError("available reset credit is not confirmed"), { status: 409, code: "reset_unavailable" })
      try {
        const result = await request({ ...options, method: "POST", path: "/wham/rate-limit-reset-credits/consume", body: { redeem_request_id: options.requestId } })
        if (result.status >= 200 && result.status < 300 && Number.isSafeInteger(result.data?.windows_reset) && result.data.windows_reset >= 0)
          return { status: "confirmed", windowsReset: result.data.windows_reset, dispatched: true }
      } catch { /* A dispatched operation must not be automatically retried. */ }
      return { status: "unknown", dispatched: true }
    },
    async testProxy(proxy) {
      const start = Date.now()
      try {
        const response = await request({ proxy, testProxy: true, method: "GET", path: "/wham/usage" })
        return { ok: response.status >= 200 && response.status < 500 && response.status !== 407, latencyMs: Date.now() - start, http: response.status }
      } catch { return { ok: false, latencyMs: Date.now() - start, error: "proxy connection failed" } }
    },
  }
}
