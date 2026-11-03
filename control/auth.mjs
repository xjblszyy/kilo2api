import { randomUUID } from "node:crypto"
import { RequestError, sendJSON, sendError } from "./openai.mjs"
import { PROVIDER } from "./provider.mjs"

// Kilo account device authorization: the operator approves the code on kilo.ai.
const deviceMethod = (m) => m?.type === "oauth"
const kiloHost = (host) => host === "kilo.ai" || host.endsWith(".kilo.ai")

// Kilo's pending authorization is per provider, not per HTTP client. Only one
// device flow may own this runtime, and account changes must not race inference.
export function createAccountAuth({ kilo, isBusy = () => false, timeoutMs = 600_000 }) {
  let job = { status: "idle" }
  let busy = false
  const conflict = () => Object.assign(new RequestError("account authorization or inference is already active"), { status: 409 })
  return {
    get busy() { return busy },
    async handle(req, res, url, readJSON) {
      if (req.method === "GET" && url.pathname === "/admin/auth/status") return sendJSON(res, 200, job)
      if (req.method === "GET" && url.pathname === "/admin/auth/methods") {
        const methods = (await kilo.call("GET", "/provider/auth"))[PROVIDER] ?? []
        return sendJSON(res, 200, { provider: PROVIDER, methods: methods.map((m, index) => ({ index, type: m.type, label: m.label, supported: deviceMethod(m) })) })
      }
      if (req.method === "GET" && url.pathname === "/admin/account") {
        const data = await kilo.call("GET", "/provider")
        const provider = data.all?.find((p) => p.id === PROVIDER)
        return sendJSON(res, 200, { provider: PROVIDER, configured: data.connected?.includes(PROVIDER) ?? false, verified: false, models: Object.keys(provider?.models ?? {}) })
      }
      if (req.method !== "POST" || url.pathname !== "/admin/auth/login") return sendError(res, { status: 404, code: "not_found", message: "not found" })
      if (busy || isBusy()) throw conflict()
      // Acquire before reading the body: another request must not slip into the
      // gap between method discovery and Kilo's provider-scoped authorize call.
      busy = true
      job = { id: randomUUID(), status: "authorizing", created_at: Math.floor(Date.now() / 1000) }
      let started = false
      try {
        const body = await readJSON(req)
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new RequestError("request must be an object")
        const methods = (await kilo.call("GET", "/provider/auth"))[PROVIDER] ?? []
        const method = body.method ?? methods.findIndex(deviceMethod)
        if (!Number.isSafeInteger(method) || method < 0 || !deviceMethod(methods[method]))
          throw new RequestError("select the Kilo device authorization method")
        started = true
        const authorization = await kilo.call("POST", `/provider/${PROVIDER}/oauth/authorize`, { method }, { timeoutMs: 30_000 })
        if (!authorization || authorization.method !== "auto" || typeof authorization.url !== "string" || typeof authorization.instructions !== "string") throw new Error("unexpected authorization response")
        const authURL = new URL(authorization.url)
        if (authURL.protocol !== "https:" || !kiloHost(authURL.hostname) || authURL.username || authURL.password) throw new Error("unexpected authorization URL")
        job = { ...job, status: "pending", method }
        // Headless callback begins upstream polling; it is NOT a status check.
        // On timeout/failure the runtime may still be polling. Keep it locked
        // until the operator restarts both services, rather than starting a rival.
        Promise.resolve().then(() => kilo.call("POST", `/provider/${PROVIDER}/oauth/callback`, { method }, { timeoutMs })).then((result) => {
          if (result !== true) throw new Error("authorization failed")
          job = { ...job, status: "completed" }
          busy = false
        }).catch(() => {
          job = { ...job, status: "restart_required", error: "authorization did not complete; restart runtime and gateway before retrying" }
        })
        // Kilo's instructions embed the polling device code, which can claim the
        // token once approved; only the human-facing code from the URL is shown.
        const userCode = authURL.searchParams.get("code")
        const instructions = userCode ? `打开链接，确认 Kilo 页面显示的设备码为 ${userCode}，然后批准授权。` : "打开链接并在 Kilo 页面批准授权。"
        return sendJSON(res, 202, { ...job, url: authURL.href, instructions, userCode, completion_mode: authorization.method })
      } catch (err) {
        job = { ...job, status: started ? "restart_required" : "failed" }
        if (!started) busy = false
        if (err instanceof RequestError) throw err
        throw Object.assign(new RequestError("account authorization failed; check runtime and retry after recovery"), { status: 502 })
      }
    },
  }
}
