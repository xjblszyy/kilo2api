import { randomUUID } from "node:crypto"
import { RequestError, sendJSON, sendError } from "./openai.mjs"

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
        const methods = (await kilo.call("GET", "/provider/auth")).openai ?? []
        return sendJSON(res, 200, { provider: "openai", methods: methods.map((m, index) => ({ index, type: m.type, label: m.label, supported: m.type === "oauth" && /headless/i.test(m.label) })) })
      }
      if (req.method === "GET" && url.pathname === "/admin/account") {
        const data = await kilo.call("GET", "/provider")
        const provider = data.all?.find((p) => p.id === "openai")
        return sendJSON(res, 200, { provider: "openai", configured: data.connected?.includes("openai") ?? false, verified: false, models: Object.keys(provider?.models ?? {}) })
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
        const methods = (await kilo.call("GET", "/provider/auth")).openai ?? []
        const method = body.method ?? methods.findIndex((m) => m.type === "oauth" && /headless/i.test(m.label))
        if (!Number.isSafeInteger(method) || method < 0 || methods[method]?.type !== "oauth" || !/headless/i.test(methods[method].label))
          throw new RequestError("select the ChatGPT headless OAuth method")
        started = true
        const authorization = await kilo.call("POST", "/provider/openai/oauth/authorize", { method }, { timeoutMs: 30_000 })
        if (!authorization || authorization.method !== "auto" || typeof authorization.url !== "string" || typeof authorization.instructions !== "string") throw new Error("unexpected authorization response")
        const authURL = new URL(authorization.url)
        if (authURL.protocol !== "https:" || authURL.hostname !== "auth.openai.com" || authURL.username || authURL.password) throw new Error("unexpected authorization URL")
        job = { ...job, status: "pending", method }
        // Headless callback begins upstream polling; it is NOT a status check.
        // On timeout/failure the runtime may still be polling. Keep it locked
        // until the operator restarts both services, rather than starting a rival.
        Promise.resolve().then(() => kilo.call("POST", "/provider/openai/oauth/callback", { method }, { timeoutMs })).then((result) => {
          if (result !== true) throw new Error("authorization failed")
          job = { ...job, status: "completed" }
          busy = false
        }).catch(() => {
          job = { ...job, status: "restart_required", error: "authorization did not complete; restart runtime and gateway before retrying" }
        })
        return sendJSON(res, 202, { ...job, url: authorization.url, instructions: authorization.instructions, completion_mode: authorization.method })
      } catch (err) {
        job = { ...job, status: started ? "restart_required" : "failed" }
        if (!started) busy = false
        if (err instanceof RequestError) throw err
        throw Object.assign(new RequestError("account authorization failed; check runtime and retry after recovery"), { status: 502 })
      }
    },
  }
}
