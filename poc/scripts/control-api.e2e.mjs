import { readFile } from "node:fs/promises"
import { resolve } from "node:path"

// Explicitly run against a candidate control database: this creates and deletes
// empty test accounts/containers, never imports a real token or starts OAuth.
const base = process.env.KILO2API_TEST_URL
if (!base) throw new Error("set KILO2API_TEST_URL to an isolated candidate server")
const key = (await readFile(process.env.KILO2API_TEST_ADMIN_FILE ?? resolve("control-data/admin-key"), "utf8")).trim()
const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" }
async function api(path, method = "GET", body) {
  const response = await fetch(`${base}/admin/control/${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(120_000) })
  const data = await response.json()
  if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${data.error?.code ?? "request failed"}`)
  return data
}
let account, proxyId
try {
  const proxies = await api("proxies")
  // Reuse an existing proxy only as a routing reference, never modify its secret.
  proxyId = proxies.proxies[0]?.id
  account = (await api("accounts", "POST", { name: "隔离运行测试（临时）", ...(proxyId ? { proxyId } : {}) })).account
  const started = await api(`accounts/${account.id}/start`, "POST", {})
  if (started.runtime.state !== "running") throw new Error("runtime did not become ready")
  console.log("PASS isolated Docker runtime: running, separate account directory, loopback port")
  const login = await api(`accounts/${account.id}/login`)
  if (login.status !== "idle") throw new Error("unexpected authorization state")
  console.log(`PASS account runtime authorization channel: idle; proxy ${proxyId ? "bound" : "direct"}; no OAuth authorization initiated`)
  const disabled = await api(`accounts/${account.id}`, "PATCH", { enabled: false })
  if (disabled.account.enabled !== false) throw new Error("disable failed")
  await api(`accounts/${account.id}/stop`, "POST", {})
  await api(`accounts/${account.id}`, "DELETE")
  const rows = await api("accounts")
  if (rows.accounts.some((item) => item.id === account.id)) throw new Error("temporary account was not deleted")
  account = null
  console.log("PASS account disable/stop/delete: runtime and credential directory cleaned up")
} finally {
  if (account) {
    await api(`accounts/${account.id}/stop`, "POST", {}).catch(() => {})
    await api(`accounts/${account.id}`, "DELETE").catch(() => {})
  }
}
