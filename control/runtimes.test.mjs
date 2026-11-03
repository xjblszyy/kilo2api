import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, writeFile, stat, rm, access } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import http from "node:http"
import { createRuntimeManager } from "./runtimes.mjs"
import { createAccountAuth } from "./auth.mjs"

const A = "11111111-1111-4111-8111-111111111111"
const B = "22222222-2222-4222-8222-222222222222"
const oauth = { type: "oauth", access: "initial-access", refresh: "initial-refresh", expires: 123 }
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r }); return { promise, resolve } }

async function fixture(t, options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), "kilo-runtimes-test-"))
  const accounts = new Map([A, B].map((id) => [id, { id, authState: "pending" }]))
  const pending = new Map([[A, { ...oauth }], [B, { ...oauth }]])
  const calls = [], clients = [], envs = [], proxies = []
  const store = {
    getAccount: (id) => accounts.get(id),
    updateAccount: (id, patch) => Object.assign(accounts.get(id), patch),
    getAccountAuth: (id) => pending.get(id),
    setAccountAuth: (id, value) => pending.set(id, value),
    getProxy: (id, opts) => { assert.deepEqual(opts, { secret: true }); return proxies.find((p) => p.id === id) },
  }
  const execFile = async (file, args, opts) => {
    assert.equal(file, "docker")
    assert.ok(opts.timeout > 0)
    calls.push(args)
    if (args[0] === "inspect") throw Object.assign(new Error("not found"), { code: 1 })
    if (args[0] === "create") {
      const path = args[args.indexOf("--env-file") + 1]
      assert.equal((await stat(path)).mode & 0o777, 0o600)
      envs.push({ path, text: await readFile(path, "utf8") })
    }
    return { stdout: args[0] === "port" ? "127.0.0.1:49152\n" : "container\n" }
  }
  const manager = createRuntimeManager({
    store, dataDir, contexts: new Map(), mcp: {}, controlURL: "http://host.docker.internal:8790", internalToken: "internal-secret",
    execFile,
    createKilo: (config) => {
      const client = { config, call: async () => ({ healthy: true }), start: async () => {}, stop: async () => {} }
      clients.push(client)
      return client
    },
    createBridge: ({ kilo }) => ({ kilo, async *runTurn() { yield { type: "done" } } }),
    ...options,
  })
  t.after(async () => { await manager.close(); await rm(dataDir, { recursive: true, force: true }) })
  return { manager, dataDir, accounts, pending, calls, clients, envs, proxies, store }
}

test("seeds isolated 0600 auth, consumes pending credentials, and coalesces startup", async (t) => {
  const f = await fixture(t)
  const [a, again, b] = await Promise.all([f.manager.getRuntime(A), f.manager.start(A), f.manager.start(B)])
  assert.equal(a, again)
  assert.notEqual(a.kilo, b.kilo)
  assert.equal(f.calls.filter((c) => c[0] === "create").length, 2)
  for (const id of [A, B]) {
    const path = join(f.dataDir, "runtimes", id, "auth.json")
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { kilo: oauth })
    assert.equal((await stat(path)).mode & 0o777, 0o600)
    assert.equal(f.pending.get(id), null)
    assert.equal(f.accounts.get(id).authState, "ready")
    const args = f.calls.find((c) => c[0] === "create" && c.includes(`kilo2api-${id}`))
    assert.ok(args.includes("127.0.0.1::4096"))
    assert.ok(args.includes(`${join(f.dataDir, "runtimes", id)}:/root/.local/share/kilo`))
    assert.ok(args.includes("kilo2api-runtime:latest"))
  }
  for (const env of f.envs) {
    await assert.rejects(access(env.path))
    assert.match(env.text, /KILO_SERVER_PASSWORD=/)
    assert.ok(!f.calls.flat().join(" ").includes("internal-secret"))
  }
  assert.equal(f.manager.status(A).state, "running")
})

test("timeout settings update future turns without replacing an active iterator", async (t) => {
  const f = await fixture(t, { timeoutMs: 5000, createBridge: ({ timeoutMs }) => ({ async *runTurn() { yield { type: "text", delta: String(timeoutMs) }; yield { type: "done" } } }) })
  const iterator = f.manager.runTurn(A, {})
  assert.equal((await iterator.next()).value.delta, "5000")
  f.manager.configure({ timeoutMs: 10000 })
  const next = await Array.fromAsync(f.manager.runTurn(A, {}))
  assert.equal(next[0].delta, "10000")
  assert.equal((await iterator.next()).value.type, "done")
  await iterator.return()
  assert.throws(() => f.manager.configure({ timeoutMs: -1 }))
})

test("never overwrites refreshed auth and never resurrects consumed credentials", async (t) => {
  const f = await fixture(t)
  await f.manager.start(A)
  await f.manager.stop(A)
  const path = join(f.dataDir, "runtimes", A, "auth.json")
  const refreshed = { ...oauth, access: "refreshed", refresh: "rotated" }
  await writeFile(path, JSON.stringify({ kilo: refreshed }))
  f.pending.set(A, oauth)
  assert.deepEqual(await f.manager.readAuth(A), refreshed)
  await f.manager.start(A)
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { kilo: refreshed })
  await f.manager.stop(A)
  await rm(path)
  await assert.rejects(f.manager.start(A), /auth.*missing/i)
  assert.equal(f.manager.status(A).state, "error")
})

test("leases refuse stop and inference holds a lease through generator cleanup", async (t) => {
  const cleanup = deferred()
  const f = await fixture(t, { createBridge: () => ({ async *runTurn() { try { yield { type: "text", delta: "x" } } finally { await cleanup.promise } } }) })
  const lease = f.manager.acquire(A)
  assert.equal(f.manager.busy(A), true)
  await assert.rejects(f.manager.stop(A), { status: 409 })
  await assert.rejects(f.manager.stop(A, { cancelAuthorization: true }), { status: 409 })
  lease()
  lease()
  const iterator = f.manager.runTurn(A, {})
  assert.equal((await iterator.next()).value.delta, "x")
  const returning = iterator.return()
  assert.equal(f.manager.status(A).active, 1)
  await assert.rejects(f.manager.stop(A), { status: 409 })
  await assert.rejects(f.manager.stop(A, { cancelAuthorization: true }), { status: 409 })
  cleanup.resolve()
  await returning
  assert.equal(f.manager.busy(A), false)
  await f.manager.stop(A)
  assert.equal(f.manager.status(A).state, "stopped")
})

test("rejects unsafe IDs before filesystem or Docker work", async (t) => {
  const f = await fixture(t)
  await assert.rejects(f.manager.start("../../escape"), /account/i)
  assert.equal(f.calls.length, 0)
})

for (const protocol of ["http", "https", "socks5"]) {
  test(`authenticates the Docker-facing bridge for ${protocol} upstream proxies`, async (t) => {
    let config, closed = 0
    const f = await fixture(t, { createProxyServer: async (options) => {
      config = options
      return { port: 43210, listen: async () => {}, close: async (force) => { assert.equal(force, true); closed++ } }
    } })
    f.accounts.get(A).proxyId = "proxy-a"
    const url = `${protocol}://upstream-user:upstream-secret@proxy.example:1080`
    f.proxies.push({ id: "proxy-a", url })
    await f.manager.start(A)
    assert.equal(config.host, "0.0.0.0")
    assert.equal(config.port, 0)
    const unauthenticated = config.prepareRequestFunction({ username: "", password: "" })
    assert.equal(unauthenticated.requestAuthentication, true)
    assert.equal(unauthenticated.upstreamProxyUrl, undefined)
    const proxyURL = new URL(f.envs[0].text.match(/^HTTP_PROXY=(.+)$/m)[1])
    assert.equal(proxyURL.hostname, "host.docker.internal")
    assert.equal(proxyURL.port, "43210")
    assert.ok(proxyURL.password.length >= 32)
    assert.equal(config.prepareRequestFunction({ username: proxyURL.username, password: proxyURL.password }).upstreamProxyUrl, new URL(url).href)
    assert.equal(config.prepareRequestFunction({ username: proxyURL.username, password: "wrong" }).requestAuthentication, true)
    assert.ok(f.envs[0].text.includes(`HTTPS_PROXY=${proxyURL.href}`))
    assert.ok(!f.envs[0].text.includes("upstream-secret"))
    const lease = f.manager.acquire(A)
    await assert.rejects(f.manager.stop(A), { status: 409 })
    assert.equal(closed, 0)
    lease()
    await f.manager.stop(A)
    assert.equal(closed, 1)
  })
}

test("startup failure removes env secrets, closes proxy, and redacts child output", async (t) => {
  let closed = 0
  const f = await fixture(t, {
    execFile: async (file, args) => { throw Object.assign(new Error("LEAK access refresh password"), { code: args[0] === "inspect" ? 1 : 2, stderr: "LEAK" }) },
    createProxyServer: async () => ({ port: 43210, listen: async () => {}, close: async () => { closed++ } }),
  })
  f.accounts.get(A).proxyId = "p"
  f.proxies.push({ id: "p", url: "http://user:secret@upstream:8080" })
  await assert.rejects(f.manager.start(A), (err) => !JSON.stringify(err).includes("LEAK") && !err.message.includes("LEAK"))
  assert.equal(closed, 1)
  assert.deepEqual(f.manager.status(A), { state: "error", active: 0, error: "runtime startup failed" })
  const { readdir } = await import("node:fs/promises")
  assert.equal((await readdir(join(f.dataDir, "runtimes", A))).some((p) => p.startsWith(".env-")), false)
})

test("startup deadline bounds uncooperative readiness and close remains bounded", async (t) => {
  const f = await fixture(t, { timeoutMs: 40, cleanupTimeoutMs: 30, createKilo: () => ({ call: () => new Promise(() => {}), stop: () => new Promise(() => {}) }) })
  const keepAlive = setTimeout(() => {}, 1000)
  try {
    await assert.rejects(f.manager.start(A), { name: "TimeoutError" })
    assert.equal(f.manager.status(A).state, "error")
    await f.manager.close()
    await assert.rejects(f.manager.start(A), /closed/)
  } finally { clearTimeout(keepAlive) }
})

test("aborting a waiting turn releases its lease without cancelling another startup waiter", async (t) => {
  const ready = deferred()
  const f = await fixture(t, { createKilo: () => ({ call: () => ready.promise, start: async () => {}, stop: async () => {} }) })
  const signal = new AbortController()
  const iterator = f.manager.runTurn(A, {}, { signal: signal.signal })
  const next = iterator.next()
  const other = f.manager.start(A)
  signal.abort(new Error("SECRET"))
  await assert.rejects(next, (err) => err.name === "AbortError" && !err.message.includes("SECRET"))
  assert.equal(f.manager.status(A).active, 0)
  ready.resolve({ healthy: true })
  await other
  assert.equal(f.manager.status(A).state, "running")
})

test("auth controllers are per-instance, block inference and stop, and reject stale login", async (t) => {
  const auths = []
  const f = await fixture(t, { createAccountAuth: (config) => {
    const auth = { config, busy: false }
    auths.push(auth)
    return auth
  } })
  const auth = await f.manager.authController(A)
  assert.equal(auth, await f.manager.authController(A))
  assert.notEqual(auth, await f.manager.authController(B))
  const lease = f.manager.acquire(A)
  assert.equal(auth.config.isBusy(), true)
  lease()
  auth.busy = true
  assert.equal(f.manager.busy(A), true)
  assert.throws(() => f.manager.acquire(A), { status: 409 })
  await assert.rejects(f.manager.stop(A), { status: 409 })
  auth.busy = false
  await f.manager.stop(A)
  await f.manager.start(A)
  assert.equal(auth.config.isBusy(), true)
  await assert.rejects(async () => auth.config.kilo.call("POST", "/provider/kilo/oauth/callback"), { status: 409 })
})

test("accounts without imported auth can provision a login runtime without marking auth ready", async (t) => {
  const f = await fixture(t)
  f.pending.set(A, null)
  await f.manager.start(A)
  assert.equal(await f.manager.readAuth(A), null)
  assert.notEqual(f.accounts.get(A).authState, "ready")
})

for (const outcome of ["success", "failure"]) {
  test(`authorization cancellation bounds pending callback and ignores late ${outcome}`, { timeout: 2000 }, async (t) => {
    const entered = deferred()
    let finish, fail, config, callbackSignal, stops = 0, proxyCloses = 0
    const callback = new Promise((resolve, reject) => { finish = resolve; fail = reject })
    const f = await fixture(t, {
      createKilo: () => ({
        start: async () => {}, stop: async () => { stops++ },
        call: async (method, path, body, options) => {
          if (path === "/provider/auth") return { kilo: [{ type: "oauth", label: "Kilo Gateway (Device Authorization)" }] }
          if (path.endsWith("/authorize")) return { method: "auto", url: "https://app.kilo.ai/device-auth?code=TEST", instructions: "Enter test code" }
          if (path.endsWith("/callback")) { callbackSignal = options?.signal; entered.resolve(); return callback }
          return { healthy: true }
        },
      }),
      createAccountAuth: (options) => { config = options; return createAccountAuth(options) },
      createProxyServer: async () => ({ port: 43210, listen: async () => {}, close: async () => { proxyCloses++ } }),
    })
    f.pending.set(A, null)
    f.accounts.get(A).proxyId = "p"
    f.proxies.push({ id: "p", url: "http://upstream:8080" })
    const auth = await f.manager.authController(A)
    const response = { writeHead(status) { this.status = status }, end(body) { this.body = JSON.parse(body) } }
    await auth.handle({ method: "POST" }, response, new URL("http://localhost/admin/auth/login"), async () => ({}))
    await entered.promise
    assert.equal(response.status, 202)
    assert.equal(auth.busy, true)
    await assert.rejects(f.manager.stop(A), { status: 409 })
    await assert.rejects(f.manager.stop(A, { cancelAuthorization: "true" }), { status: 409 })
    await f.manager.stop(A, { cancelAuthorization: true })
    assert.equal(f.manager.status(A).state, "stopped")
    assert.equal(f.manager.busy(A), false)
    assert.equal(stops, 1)
    assert.equal(proxyCloses, 1)
    assert.ok(f.calls.some((args) => args[0] === "rm" && args.at(-1) === `kilo2api-${A}`))
    assert.equal(callbackSignal?.aborted, true)
    await new Promise(setImmediate)
    await auth.handle({ method: "GET" }, response, new URL("http://localhost/admin/auth/status"))
    assert.equal(response.body.status, "restart_required")
    assert.equal(config.isBusy(), true)
    await assert.rejects(config.kilo.call("GET", "/provider/auth"), { status: 409 })
    await assert.rejects(auth.handle({ method: "POST" }, response, new URL("http://localhost/admin/auth/login"), async () => ({})), { status: 409 })
    const path = join(f.dataDir, "runtimes", A, "auth.json")
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {})
    // Simulate parent removal after stop, with a stale credential file left behind.
    await writeFile(path, JSON.stringify({ kilo: oauth }))
    let lateUpdates = 0
    f.store.updateAccount = () => { lateUpdates++ }
    f.accounts.delete(A)
    if (outcome === "success") finish(true)
    else fail(new Error("late upstream failure"))
    await new Promise(setImmediate)
    assert.equal(lateUpdates, 0)
    await auth.handle({ method: "GET" }, response, new URL("http://localhost/admin/auth/status"))
    assert.equal(response.body.status, "restart_required")
  })
}

test("never removes a container not labeled for this account", async (t) => {
  const calls = []
  const f = await fixture(t, { execFile: async (file, args) => { calls.push(args); return { stdout: "someone-else\n" } } })
  await assert.rejects(f.manager.start(A), /startup failed/)
  assert.deepEqual(calls.map((c) => c[0]), ["inspect"])
})

test("missing the entire provisioned directory cannot revive pending initial credentials", async (t) => {
  const f = await fixture(t)
  await f.manager.start(A)
  await f.manager.stop(A)
  f.pending.set(A, oauth)
  await rm(join(f.dataDir, "runtimes", A), { recursive: true })
  await assert.rejects(f.manager.start(A), /auth.*missing/i)
  assert.deepEqual(f.pending.get(A), oauth)
})

test("a create command with an uncertain outcome cleans up only its labeled container", async (t) => {
  const calls = []
  let created = false
  const f = await fixture(t, { execFile: async (file, args) => {
    calls.push(args)
    if (args[0] === "inspect") {
      if (created) return { stdout: A }
      throw Object.assign(new Error("absent"), { code: 1 })
    }
    if (args[0] === "create") { created = true; throw new Error("lost Docker response SECRET") }
    return { stdout: "" }
  } })
  await assert.rejects(f.manager.start(A), /startup failed/)
  assert.equal(calls.filter((c) => c[0] === "rm").length, 1)
})

test("successful login callback reads runtime-owned credentials and marks account ready", async (t) => {
  let config
  let f
  f = await fixture(t, {
    createKilo: () => ({
      start: async () => {}, stop: async () => {},
      call: async (method, path) => {
        if (path.endsWith("/callback")) {
          await writeFile(join(f.dataDir, "runtimes", A, "auth.json"), JSON.stringify({ kilo: { ...oauth, access: "login-access" } }))
          return true
        }
        return { healthy: true }
      },
    }),
    createAccountAuth: (options) => { config = options; return { busy: false } },
  })
  f.pending.set(A, null)
  await f.manager.authController(A)
  assert.equal(await config.kilo.call("POST", "/provider/kilo/oauth/callback", {}), true)
  assert.equal(f.accounts.get(A).authState, "ready")
  assert.equal((await f.manager.readAuth(A)).access, "login-access")
})

test("close aborts active turns and cleans every managed runtime without touching legacy containers", async (t) => {
  let observedAbort = false
  const entered = deferred()
  const f = await fixture(t, { createBridge: () => ({ async *runTurn(turn, { signal }) {
    entered.resolve()
    await new Promise((resolve) => signal.addEventListener("abort", () => { observedAbort = true; resolve() }, { once: true }))
    yield { type: "error" }
  } }) })
  await f.manager.start(B)
  const iterator = f.manager.runTurn(A, {})
  const next = iterator.next()
  await entered.promise
  await f.manager.close()
  assert.equal(observedAbort, true)
  await next
  await iterator.return()
  assert.equal(f.manager.status(A).active, 0)
  assert.deepEqual(new Set(f.calls.filter((c) => c[0] === "rm").map((c) => c.at(-1))), new Set([`kilo2api-${A}`, `kilo2api-${B}`]))
})

test("real proxy-chain bridge rejects unauthenticated traffic and forwards authenticated traffic", async (t) => {
  const upstream = http.createServer((req, res) => {
    assert.equal(req.url, "http://target.invalid/resource")
    assert.equal(req.headers["proxy-authorization"], `Basic ${Buffer.from("upstream:secret").toString("base64")}`)
    res.end("proxied")
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => new Promise((resolve) => upstream.close(resolve)))
  const f = await fixture(t)
  f.accounts.get(A).proxyId = "p"
  f.proxies.push({ id: "p", url: `http://upstream:secret@127.0.0.1:${upstream.address().port}` })
  await f.manager.start(A)
  const proxy = new URL(f.envs[0].text.match(/^HTTP_PROXY=(.+)$/m)[1])
  const request = (authorization) => new Promise((resolve, reject) => {
    const req = http.get({ hostname: "127.0.0.1", port: proxy.port, path: "http://target.invalid/resource", headers: authorization ? { "proxy-authorization": authorization } : {} }, (res) => {
      let body = ""
      res.on("data", (chunk) => { body += chunk })
      res.on("end", () => resolve({ status: res.statusCode, body }))
    })
    req.on("error", reject)
    req.setTimeout(1000, () => req.destroy(new Error("test proxy request timeout")))
  })
  assert.equal((await request()).status, 407)
  assert.equal((await request(`Basic ${Buffer.from(`${proxy.username}:wrong`).toString("base64")}`)).status, 407)
  assert.deepEqual(await request(`Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}`), { status: 200, body: "proxied" })
})

test("startup cancellation is finite and stop can cancel a readiness wait", async (t) => {
  const entered = deferred()
  const f = await fixture(t, { createKilo: () => ({ call: () => { entered.resolve(); return new Promise(() => {}) }, stop: async () => {} }) })
  const starting = f.manager.start(A)
  const rejection = assert.rejects(starting, { name: "AbortError" })
  await entered.promise
  await f.manager.stop(A)
  await rejection
  assert.equal(f.manager.status(A).state, "stopped")
})

test("proxy selection remains fixed until an idle runtime is explicitly stopped", async (t) => {
  let creations = 0
  const f = await fixture(t, { createProxyServer: async () => {
    creations++
    return { port: 43210, listen: async () => {}, close: async () => {} }
  } })
  f.accounts.get(A).proxyId = "p"
  f.proxies.push({ id: "p", url: "http://upstream:8080" })
  const first = await f.manager.start(A)
  const lease = f.manager.acquire(A)
  f.accounts.get(A).proxyId = null
  assert.equal(await f.manager.start(A), first)
  assert.equal(creations, 1)
  lease()
  await f.manager.stop(A)
  await f.manager.start(A)
  assert.equal(creations, 1)
  assert.ok(!f.envs.at(-1).text.includes("HTTP_PROXY"))
})

test("failed cleanup is retried before a new runtime or proxy is created", async (t) => {
  let closes = 0, creations = 0, refuse = true
  const f = await fixture(t, { createProxyServer: async () => {
    creations++
    return { port: 43210, listen: async () => {}, close: async () => { closes++; if (refuse) throw new Error("private cleanup detail") } }
  } })
  f.accounts.get(A).proxyId = "p"
  f.proxies.push({ id: "p", url: "http://upstream:8080" })
  await f.manager.start(A)
  await assert.rejects(f.manager.stop(A), /cleanup failed/)
  await assert.rejects(f.manager.start(A), /startup failed/)
  assert.equal(creations, 1)
  refuse = false
  await f.manager.start(A)
  assert.equal(creations, 2)
  assert.ok(closes >= 3)
})
