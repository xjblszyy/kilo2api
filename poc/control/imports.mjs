import { RequestError } from "./openai.mjs"

const object = (value) => value && typeof value === "object" && !Array.isArray(value)
function claims(token) {
  try { return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")) }
  catch { return {} }
}
const credential = (value) => {
  if (value == null || value === "") return ""
  if (typeof value !== "string" || value.length > 65536 || /[\r\n\0]/.test(value)) throw new RequestError("invalid OAuth credential")
  return value
}

// JWT claims are hints for display/routing only. Import does not verify an account.
export function normalizeAccountImport(data) {
  let rows = data
  if (object(data)) rows = data.accounts ?? data.items ?? data.data ?? [data]
  if (!Array.isArray(rows) || !rows.length || rows.length > 500) throw new RequestError("import requires 1-500 account objects")
  return rows.map((row, index) => {
    try {
      if (!object(row)) throw new RequestError("invalid account object")
      const source = row.openai ?? row.tokens ?? row.credentials ?? row
      if (!object(source)) throw new RequestError("invalid credential object")
      const access = credential(source.access ?? source.access_token ?? row.access_token)
      const refresh = credential(source.refresh ?? source.refresh_token ?? row.refresh_token)
      if (!access && !refresh) throw new RequestError("OAuth access or refresh token is required")
      const hints = claims(access)
      const idHints = claims(source.id_token ?? row.id_token ?? "")
      const identity = hints["https://api.openai.com/auth"] ?? idHints["https://api.openai.com/auth"] ?? {}
      const accountId = source.accountId ?? source.account_id ?? source.chatgpt_account_id ?? row.account_id ?? row.chatgpt_account_id ?? identity.chatgpt_account_id
      if (typeof accountId !== "string" || !accountId.trim() || accountId.length > 200 || /[\r\n\0]/.test(accountId)) throw new RequestError("account identity is missing")
      let expires = source.expires ?? source.expires_at ?? row.expires_at ?? hints.exp
      if (typeof expires === "string") expires = /^\d+$/.test(expires) ? Number(expires) : Date.parse(expires)
      if (!Number.isFinite(expires) || expires < 0) expires = 0
      if (expires && expires < 1e12) expires *= 1000
      const email = typeof row.email === "string" ? row.email : String(hints.email ?? idHints.email ?? "")
      const name = typeof row.name === "string" && row.name.trim() ? row.name.trim() : email || `GPT ${index + 1}`
      return { index, name: name.slice(0, 200), email: email.slice(0, 254), plan: String(row.plan_type ?? identity.chatgpt_plan_type ?? "unknown").slice(0, 80), auth: { type: "oauth", access, refresh, expires, accountId } }
    } catch (err) {
      return { index, error: err instanceof RequestError ? err.message : "invalid account credentials" }
    }
  })
}

export function normalizeProxy(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 4096 || /[\r\n\0]/.test(value)) throw new RequestError("invalid proxy")
  let text = value.trim()
  if (!text.includes("://")) {
    const [host, port, username, ...password] = text.split(":")
    if (!host || !/^\d+$/.test(port ?? "")) throw new RequestError("invalid proxy format")
    text = `http://${username !== undefined ? `${encodeURIComponent(username)}:${encodeURIComponent(password.join(":"))}@` : ""}${host}:${port}`
  }
  let url
  try { url = new URL(text) } catch { throw new RequestError("invalid proxy URL") }
  if (!["http:", "https:", "socks5:", "socks5h:"].includes(url.protocol) || !url.hostname || (url.pathname && url.pathname !== "/") || url.search || url.hash)
    throw new RequestError("unsupported proxy URL")
  if (url.protocol === "socks5:") text = "socks5h:" + url.href.slice("socks5:".length)
  else text = url.href
  return text.replace(/\/$/, "")
}

export function parseProxyImport(text) {
  if (typeof text !== "string" || Buffer.byteLength(text) > 1024 * 1024) throw new RequestError("proxy import must be text under 1 MiB")
  const imported = [], errors = [], seen = new Set()
  const rows = text.split(/\r?\n/)
  if (rows.length > 10000) throw new RequestError("too many proxy lines")
  rows.forEach((line, index) => {
    if (!line.trim() || line.trim().startsWith("#")) return
    try {
      const url = normalizeProxy(line)
      if (!seen.has(url)) { imported.push({ name: `Proxy ${imported.length + 1}`, url }); seen.add(url) }
    } catch { errors.push({ index: index + 1, message: "invalid or unsupported proxy format" }) }
  })
  return { imported, errors }
}
