import { spawn } from "node:child_process"
import { RequestError } from "./openai.mjs"
import { fromRuntimeModel } from "./provider.mjs"

// Read-only Kilo account endpoints. Inference never goes through here; it runs
// in the account's Kilo runtime via the `kilo` provider (ai-gateway.kilo.ai).
const allowed = (url) => /^https:\/\/api\.kilo\.ai\/api\/profile(\/balance)?$/.test(url) ||
  /^https:\/\/api\.kilo\.ai\/api\/trpc\/openAiChatGpt\.status\?input=[A-Za-z0-9%._~-]{1,300}$/.test(url) ||
  /^https:\/\/ai-gateway\.kilo\.ai\/api\/v1\/(organizations\/[\w-]{1,100}\/)?models$/.test(url)
const quote = (value) => '"' + String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\n/g, "\\n") + '"'

export const tokenOf = (auth) => auth?.type === "api" ? auth.key : auth?.type === "oauth" ? auth.access : null
export const organizationOf = (auth) => auth?.type === "oauth" && typeof auth.accountId === "string" && auth.accountId ? auth.accountId : null

// Secrets are supplied through curl stdin, never process arguments or stderr.
// curl gives one transport for HTTP(S) and SOCKS5 proxies.
export function requestUpstream({ url, token, organizationId, proxy, signal }) {
  if (typeof url !== "string" || !allowed(url)) throw new RequestError("unsupported upstream URL")
  const lines = [`url = ${quote(url)}`, `request = "GET"`, `proxy = ${quote(proxy ?? "")}`, `header = ${quote("Accept: application/json")}`]
  if (token) lines.push(`header = ${quote("Authorization: Bearer " + token)}`)
  if (organizationId) lines.push(`header = ${quote("X-KiloCode-OrganizationId: " + organizationId)}`)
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

export function createQuotaClient({ request = requestUpstream } = {}) {
  const get = async (options, url) => {
    try { return await request({ ...options, url }) }
    catch { return { status: 0, data: null } }
  }
  return {
    async query({ auth, proxy }) {
      const token = tokenOf(auth)
      if (!token) throw Object.assign(new RequestError("Kilo account credentials are unavailable"), { status: 409, code: "auth_unavailable" })
      const organizationId = organizationOf(auth)
      const options = { token, organizationId, proxy }
      // An org-scoped login only uses that org's ChatGPT connection, never the personal one.
      const modelsURL = organizationId && /^[\w-]{1,100}$/.test(organizationId) ? `https://ai-gateway.kilo.ai/api/v1/organizations/${organizationId}/models` : organizationId ? null : "https://ai-gateway.kilo.ai/api/v1/models"
      const statusInput = encodeURIComponent(JSON.stringify({ json: organizationId ? { organizationId } : {} }))
      const [profile, balance, models, chatgptStatus] = await Promise.all([
        get(options, "https://api.kilo.ai/api/profile"),
        get(options, "https://api.kilo.ai/api/profile/balance"),
        modelsURL ? get(options, modelsURL) : Promise.resolve({ status: 0, data: null }),
        get(options, `https://api.kilo.ai/api/trpc/openAiChatGpt.status?input=${statusInput}`),
      ])
      const chatgpt = chatgptStatus.status === 200 ? parseChatGptStatus(chatgptStatus.data) : null
      const errors = []
      if (profile.status === 401 || profile.status === 403) errors.push({ source: "profile", code: "unauthorized", http: profile.status })
      else if (profile.status !== 200) errors.push({ source: "profile", code: "unavailable", http: profile.status })
      const amount = balance.status === 200 ? balance.data?.balance : null
      if (typeof amount !== "number") errors.push({ source: "balance", code: "unavailable", http: balance.status })
      const byokModels = models.status === 200 ? parseByokModels(models.data) : null
      if (!byokModels) errors.push({ source: "byok", code: modelsURL ? "unavailable" : "organization_unsupported", http: models.status })
      if (!chatgpt) errors.push({ source: "chatgpt", code: "unavailable", http: chatgptStatus.status })
      const email = profile.status === 200 ? profile.data?.user?.email ?? profile.data?.email : null
      return {
        provider: "kilo",
        email: typeof email === "string" ? email.slice(0, 254) : null,
        balance: typeof amount === "number" && Number.isFinite(amount) ? amount : null,
        byok: byokModels ? { connected: byokModels.length > 0 && chatgpt?.state !== "error" && chatgpt?.state !== "disconnected", models: byokModels } : null,
        chatgpt,
        authInvalid: profile.status === 401 || profile.status === 403,
        allowed: null,
        limitReached: null,
        checkedAt: Date.now(),
        errors,
      }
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
