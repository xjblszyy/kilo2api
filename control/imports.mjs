import { RequestError } from "./openai.mjs"

const object = (value) => value && typeof value === "object" && !Array.isArray(value)
function claims(token) {
  try { return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")) }
  catch { return {} }
}
const token = (value) => typeof value === "string" && value.length >= 20 && value.length <= 65536 && !/[\s\0]/.test(value)

// Stable identity of a Kilo token (JWT claim kiloUserId); a hint for dedup and
// display only. Import does not verify the token online.
export function kiloIdentity(auth) {
  const value = auth?.type === "api" ? auth.key : auth?.access
  if (typeof value !== "string") return null
  const id = claims(value).kiloUserId
  return typeof id === "string" && id && id.length <= 200 ? id : null
}

// Accepts Kilo API keys/tokens: plain strings, {key|token|apiKey|kilocodeToken},
// a Kilo auth.json ({"kilo": {type:"api",key} | {type:"oauth",access}}), or arrays of those.
export function normalizeAccountImport(data) {
  let rows = data
  if (typeof data === "string") rows = data.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"))
  else if (object(data)) rows = data.accounts ?? data.items ?? data.data ?? [data]
  if (!Array.isArray(rows) || !rows.length || rows.length > 500) throw new RequestError("import requires 1-500 Kilo keys")
  return rows.map((row, index) => {
    try {
      const source = object(row) ? row.kilo ?? row : row
      let key = typeof source === "string" ? source : source?.type === "oauth" ? source.access : source?.key ?? source?.token ?? source?.apiKey ?? source?.kilocodeToken
      if (!token(key)) throw new RequestError("a Kilo API key or token is required")
      const auth = { type: "api", key }
      const hints = claims(key)
      if (typeof hints.exp === "number" && hints.exp * 1000 <= Date.now()) throw new RequestError("Kilo token has expired")
      const organizationId = object(source) && source.type === "oauth" && typeof source.accountId === "string" ? source.accountId : null
      if (organizationId) Object.assign(auth, { type: "oauth", access: key, refresh: key, expires: Number.isFinite(source.expires) ? source.expires : Date.now() + 365 * 86400_000, accountId: organizationId }), delete auth.key
      const email = object(row) && typeof row.email === "string" ? row.email : ""
      const name = object(row) && typeof row.name === "string" && row.name.trim() ? row.name.trim() : email || `Kilo ${index + 1}`
      return { index, name: name.slice(0, 200), email: email.slice(0, 254), plan: "kilo", identity: kiloIdentity(auth), auth }
    } catch (err) {
      return { index, error: err instanceof RequestError ? err.message : "invalid Kilo credentials" }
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
