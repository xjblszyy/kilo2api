import { execFile as execFileCallback } from "node:child_process"
import { promisify } from "node:util"
import { randomBytes } from "node:crypto"
import { mkdir, open, readFile, chmod, unlink, access } from "node:fs/promises"
import { resolve, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { createKilo as defaultKilo } from "./kilo.mjs"
import { createBridge as defaultBridge } from "./bridge.mjs"
import { createAccountAuth as defaultAccountAuth } from "./auth.mjs"
import { PROVIDER } from "./provider.mjs"

const defaultExecFile = promisify(execFileCallback)
const defaultProxyServer = async (options) => {
  const { Server } = await import("proxy-chain")
  return new Server(options)
}
const conflict = () => Object.assign(new Error("account runtime is busy"), { status: 409, code: "account_busy" })
const cancelled = (signal) => new DOMException("runtime operation cancelled", signal?.reason?.name === "TimeoutError" ? "TimeoutError" : "AbortError")

// Bound even injected operations which ignore AbortSignal. Never forward child output.
function bounded(operation, signal) {
  let abort
  return new Promise((resolve, reject) => {
    abort = () => reject(cancelled(signal))
    if (signal.aborted) return abort()
    signal.addEventListener("abort", abort, { once: true })
    Promise.resolve().then(() => {
      signal.throwIfAborted()
      return operation()
    }).then(resolve, reject)
  }).finally(() => signal.removeEventListener("abort", abort))
}

// Kilo account credentials in the runtime's auth.json under "kilo": either the
// device-flow oauth record (access = long-lived Kilo token) or an imported API key.
function credential(value) {
  if (value?.type === "api") return typeof value.key === "string" && value.key.length > 0
  return value?.type === "oauth" && typeof value.access === "string" && value.access.length > 0
}

export function createRuntimeManager({
  store, dataDir, image = "kilo2api-runtime:latest", controlURL, internalToken, contexts, mcp, timeoutMs = 300_000,
  execFile = defaultExecFile, createKilo = defaultKilo, createBridge = defaultBridge,
  createAccountAuth = defaultAccountAuth, commandTimeoutMs = 30_000, cleanupTimeoutMs = 5000, pollMs = 100,
  createProxyServer = defaultProxyServer, defaultProxy,
}) {
  for (const n of [timeoutMs, commandTimeoutMs, cleanupTimeoutMs, pollMs]) {
    if (!Number.isFinite(n) || n <= 0) throw new RangeError("invalid runtime timeout")
  }
  const entries = new Map()
  let closed = false
  let closing

  function entry(id) {
    if (typeof id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) || !store.getAccount(id))
      throw Object.assign(new Error("account not found or invalid account ID"), { status: 404, code: "account_not_found" })
    if (!entries.has(id)) entries.set(id, {
      id, name: `kilo2api-${id}`, dir: resolve(dataDir, "runtimes", id),
      marker: resolve(dataDir, "runtimes", `.${id}.provisioned`), state: "stopped", active: 0, turns: new Set(),
    })
    return entries.get(id)
  }

  async function docker(args, signal) {
    try {
      return await bounded(() => execFile("docker", args, { signal, timeout: commandTimeoutMs, maxBuffer: 64 * 1024, encoding: "utf8" }), signal)
    } catch (err) {
      if (signal.aborted) throw cancelled(signal)
      throw Object.assign(new Error("Docker runtime operation failed"), { dockerCode: err.code })
    }
  }

  async function seed(e) {
    await mkdir(e.dir, { recursive: true, mode: 0o700 })
    await chmod(e.dir, 0o700)
    const path = join(e.dir, "auth.json")
    let exists = true
    try { await access(path) } catch (err) { if (err.code !== "ENOENT") throw err; exists = false }
    if (!exists) {
      let provisioned = e.provisioned === true
      try { await access(e.marker); provisioned = true } catch (err) { if (err.code !== "ENOENT") throw err }
      if (provisioned) throw new Error("runtime auth file missing after provisioning")
      const auth = store.getAccountAuth(e.id)
      if (auth != null && !credential(auth)) throw new Error("invalid pending runtime auth")
      // Exclusive creation is essential: Kilo owns this file after the initial seed.
      let file
      try {
        file = await open(path, "wx", 0o600)
        await file.writeFile(JSON.stringify(auth ? { [PROVIDER]: auth } : {}))
        await file.sync()
      } catch (err) {
        if (err.code !== "EEXIST") throw err
      } finally { await file?.close() }
    }
    await chmod(path, 0o600)
    const auth = JSON.parse(await readFile(path, "utf8"))[PROVIDER]
    // Keep the tombstone outside the data mount so deleting a provisioned
    // account directory cannot silently turn stale pending auth into a new seed.
    const marker = await open(e.marker, "a", 0o600)
    await marker.close()
    e.provisioned = true
    store.setAccountAuth(e.id, null)
    if (credential(auth)) store.updateAccount(e.id, { authState: "ready" })
  }

  async function cleanup(e) {
    const signal = AbortSignal.timeout(cleanupTimeoutMs)
    const steps = []
    if (e.creating) {
      // A timed out create may have succeeded in the daemon. Verify ownership
      // before removing anything, including on this recovery path.
      try {
        const result = await docker(["inspect", "--format", '{{index .Config.Labels "kilo2api.account"}}', e.name], signal)
        if (result.stdout.trim() === e.id) e.owned = true
        e.creating = false
      } catch (err) { if (err.dockerCode === 1) e.creating = false }
    }
    if (e.runtime) steps.push(bounded(() => e.runtime.kilo.stop(), signal).then(() => { e.runtime = undefined }))
    if (e.owned) steps.push(docker(["rm", "--force", e.name], signal).then(() => { e.owned = false }))
    if (e.proxy) steps.push(bounded(() => e.proxy.close(true), signal).then(() => { e.proxy = undefined }))
    const results = await Promise.allSettled(steps)
    e.auth = undefined
    if (e.creating || results.some((r) => r.status === "rejected")) throw new Error("runtime cleanup failed")
  }

  async function proxyEnvironment(e, signal) {
    const proxyId = store.getAccount(e.id).proxyId
    const raw = proxyId ? store.getProxy(proxyId, { secret: true }).url : defaultProxy
    if (!raw) return ""
    const upstream = new URL(raw)
    if (!["http:", "https:", "socks5:", "socks5h:"].includes(upstream.protocol)) throw new Error("invalid account proxy")
    const username = randomBytes(16).toString("hex")
    const password = randomBytes(32).toString("hex")
    e.proxy = await bounded(async () => {
      const server = await createProxyServer({
        host: "0.0.0.0", port: 0, verbose: false,
        prepareRequestFunction: (credentials) => credentials.username === username && credentials.password === password
          ? { requestAuthentication: false, upstreamProxyUrl: upstream.href }
          : { requestAuthentication: true },
      })
      if (signal.aborted) { await server.close(true); throw cancelled(signal) }
      return server
    }, signal)
    await bounded(() => e.proxy.listen(), signal)
    if (!Number.isInteger(e.proxy.port) || e.proxy.port < 1 || e.proxy.port > 65535) throw new Error("invalid bridge port")
    const url = `http://${username}:${password}@host.docker.internal:${e.proxy.port}/`
    return `HTTP_PROXY=${url}\nHTTPS_PROXY=${url}\nhttp_proxy=${url}\nhttps_proxy=${url}\nNO_PROXY=localhost,127.0.0.1,host.docker.internal\nno_proxy=localhost,127.0.0.1,host.docker.internal\n`
  }

  async function launch(e, signal) {
    try {
      if (e.runtime || e.owned || e.proxy || e.creating) await cleanup(e)
      await seed(e)
      const proxyEnv = await proxyEnvironment(e, signal)
      let existing
      try { existing = await docker(["inspect", "--format", '{{index .Config.Labels "kilo2api.account"}}', e.name], signal) }
      catch (err) { if (err.dockerCode !== 1) throw err }
      if (existing) {
        if (existing.stdout.trim() !== e.id) throw new Error("runtime container name is already in use")
        e.owned = true
        await docker(["rm", "--force", e.name], signal)
        e.owned = false
      }
      const password = randomBytes(32).toString("hex")
      const envPath = join(e.dir, `.env-${randomBytes(12).toString("hex")}`)
      try {
        const file = await open(envPath, "wx", 0o600)
        try {
          if (/[\r\n]/.test(internalToken ?? "") || /[\r\n]/.test(controlURL ?? "")) throw new Error("invalid runtime environment")
          await file.writeFile(`KILO_SERVER_USERNAME=kilo\nKILO_SERVER_PASSWORD=${password}\nKILO2API_CONTROL_URL=${controlURL ?? ""}\nKILO2API_INTERNAL_TOKEN=${internalToken ?? ""}\n${proxyEnv}`)
        } finally { await file.close() }
        e.creating = true
        await docker(["create", "--name", e.name, "--label", `kilo2api.account=${e.id}`, "--publish", "127.0.0.1::4096", "--volume", `${e.dir}:/root/.local/share/kilo`, "--add-host", "host.docker.internal:host-gateway", "--env-file", envPath, image], signal)
        e.owned = true
        e.creating = false
      } finally { await unlink(envPath).catch((err) => { if (err.code !== "ENOENT") throw err }) }
      await docker(["start", e.name], signal)
      const { stdout } = await docker(["port", e.name, "4096/tcp"], signal)
      const match = /^127\.0\.0\.1:(\d+)\s*$/.exec(stdout)
      if (!match || Number(match[1]) < 1 || Number(match[1]) > 65535) throw new Error("invalid runtime port mapping")
      const kilo = createKilo({ url: `http://127.0.0.1:${match[1]}`, username: "kilo", password, timeoutMs })
      e.runtime = { kilo, bridge: createBridge({ kilo, contexts, mcp, controlURL, internalToken, timeoutMs }) }
      for (;;) {
        try { await bounded(() => kilo.call("GET", "/global/health", undefined, { signal, timeoutMs }), signal); break }
        catch { if (signal.aborted) throw cancelled(signal); await delay(pollMs, undefined, { signal }) }
      }
      await bounded(() => kilo.start({ signal }), signal)
      e.state = "running"
      const runtime = e.runtime
      const stale = () => closed || !!e.stopping || e.runtime !== runtime || e.state !== "running"
      e.auth = createAccountAuth({
        kilo: { async call(method, path, body, options = {}) {
          if (stale()) throw conflict()
          // Stop bounds even a client which ignores cancellation; late callback
          // results must not synchronize credentials into a deleted account.
          const combined = options.signal ? AbortSignal.any([signal, options.signal]) : signal
          const result = await bounded(() => kilo.call(method, path, body, { ...options, signal: combined }), combined)
          if (stale()) throw conflict()
          if (method === "POST" && path === `/provider/${PROVIDER}/oauth/callback` && result === true) await readAuth(e.id, { signal: combined })
          return result
        } },
        isBusy: () => stale() || e.active > 0,
      })
      return e.runtime
    } catch (err) {
      await cleanup(e).catch(() => {})
      e.state = "error"
      e.error = err.message === "runtime auth file missing after provisioning" ? err.message : "runtime startup failed"
      if (signal.aborted) throw cancelled(signal)
      throw new Error(e.error)
    }
  }

  async function getRuntime(id, { signal } = {}) {
    if (closed) throw new Error("runtime manager is closed")
    if (signal?.aborted) throw cancelled(signal)
    const e = entry(id)
    if (e.stopping) throw conflict()
    if (e.state === "running") return e.runtime
    if (!e.starting) {
      e.state = "starting"
      e.error = undefined
      e.controller = new AbortController()
      const timer = setTimeout(() => e.controller.abort(new DOMException("startup timed out", "TimeoutError")), timeoutMs)
      e.starting = launch(e, e.controller.signal).finally(() => { clearTimeout(timer); e.starting = undefined })
    }
    return signal ? bounded(() => e.starting, signal) : e.starting
  }

  function acquire(id) {
    const e = entry(id)
    if (closed || e.stopping || e.auth?.busy) throw conflict()
    e.active++
    let released = false
    return () => { if (!released) { released = true; e.active-- } }
  }

  async function stop(id, options = {}) {
    const e = entry(id)
    if (e.active > 0 || (e.auth?.busy && options.cancelAuthorization !== true)) throw conflict()
    if (e.stopping) return e.stopping
    e.stopping = (async () => {
      e.controller?.abort()
      await e.starting?.catch(() => {})
      try { await cleanup(e); e.state = "stopped"; e.error = undefined }
      catch { e.state = "error"; e.error = "runtime cleanup failed"; throw new Error(e.error) }
    })().finally(() => { e.stopping = undefined })
    return e.stopping
  }

  async function readAuth(id, { signal } = {}) {
    const e = entry(id)
    try {
      const auth = JSON.parse(await readFile(join(e.dir, "auth.json"), "utf8"))[PROVIDER]
      if (!credential(auth)) return null
      await chmod(join(e.dir, "auth.json"), 0o600)
      signal?.throwIfAborted()
      store.updateAccount(id, { authState: "ready" })
      return auth
    } catch { throw new Error("runtime auth file unavailable or invalid") }
  }

  return {
    getRuntime, start: getRuntime, stop, acquire,
    configure({ timeoutMs: value }) {
      if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) throw new RangeError("invalid runtime timeout")
      const replacements = [...entries.values()].filter((e) => e.runtime).map((e) => [e, createBridge({ kilo: e.runtime.kilo, contexts, mcp, controlURL, internalToken, timeoutMs: value })])
      timeoutMs = value
      for (const [e, bridge] of replacements) e.runtime.bridge = bridge
    },
    busy(id) { const e = entry(id); return e.active > 0 || !!e.auth?.busy },
    status(id) { const e = entry(id); return { state: e.state, active: e.active, ...(e.error ? { error: e.error } : {}) } },
    async *runTurn(id, turn, { signal } = {}) {
      const release = acquire(id)
      const e = entry(id)
      const controller = new AbortController()
      e.turns.add(controller)
      const deadline = AbortSignal.timeout(timeoutMs)
      const combined = AbortSignal.any([controller.signal, deadline, ...(signal ? [signal] : [])])
      try {
        const { bridge } = await getRuntime(id, { signal: combined })
        yield* bridge.runTurn(turn, { signal: combined })
      } finally { e.turns.delete(controller); release() }
    },
    async authController(id) { await getRuntime(id); return entry(id).auth },
    readAuth,
    close() {
      if (!closing) {
        closed = true
        closing = Promise.allSettled([...entries.values()].map(async (e) => {
          for (const controller of e.turns) controller.abort()
          e.controller?.abort()
          await e.starting?.catch(() => {})
          await e.stopping?.catch(() => {})
          try { await cleanup(e); e.state = "stopped" }
          catch { e.state = "error"; e.error = "runtime cleanup failed" }
        })).then(() => {})
      }
      return closing
    },
  }
}
