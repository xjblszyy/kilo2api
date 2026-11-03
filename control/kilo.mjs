// Kilo runtime client: authenticated REST calls plus a single shared event stream
// fanned out to per-session listeners.

export function createKilo({ url, username, password, timeoutMs: defaultTimeoutMs = 30_000 }) {
  const auth = "Basic " + Buffer.from(`${username}:${password}`).toString("base64")
  const listeners = new Map()
  const waiters = new Set()
  let controller
  let task
  let ready = false

  async function call(method, path, body, { signal, timeoutMs = defaultTimeoutMs } = {}) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError("invalid Kilo timeout")
    const request = new AbortController()
    const abort = () => request.abort(new DOMException("Kilo request cancelled", "AbortError"))
    signal?.addEventListener("abort", abort, { once: true })
    if (signal?.aborted) abort()
    const timer = setTimeout(() => request.abort(new DOMException("Kilo request timed out", "TimeoutError")), timeoutMs)
    try {
      const res = await fetch(url + path, {
        method,
        signal: request.signal,
        headers: { authorization: auth, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      if (!res.ok) {
        await res.body?.cancel()
        throw Object.assign(new Error(`Kilo HTTP ${res.status}`), { status: res.status })
      }
      const text = await res.text()
      try { return text ? JSON.parse(text) : undefined }
      catch { throw new Error("Kilo returned invalid JSON") }
    } catch (err) {
      if (request.signal.aborted) throw request.signal.reason
      if (err.status) throw err
      throw new Error("Kilo request failed")
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
    }
  }

  function failListeners() {
    for (const [sessionID, fn] of [...listeners]) {
      try {
        fn({ type: "session.error", properties: { sessionID, error: { name: "MessageAbortedError", data: { message: "Kilo event stream interrupted" } } } })
      } catch { /* One listener must not prevent notification of the others. */ }
    }
  }

  // Keep one /event subscription open and reconnect on failure.
  async function pump(signal) {
    while (!signal.aborted) {
      try {
        const res = await fetch(url + "/event", { signal, headers: { authorization: auth, accept: "text/event-stream" } })
        if (!res.ok) throw new Error(`event stream status ${res.status}`)
        if (!res.body || !res.headers.get("content-type")?.includes("text/event-stream")) {
          await res.body?.cancel()
          throw new Error("invalid event stream")
        }
        ready = true
        for (const resolve of [...waiters]) resolve()
        const decoder = new TextDecoder()
        let buffer = ""
        for await (const chunk of res.body) {
          buffer = (buffer + decoder.decode(chunk, { stream: true })).replace(/\r\n/g, "\n")
          let index
          while ((index = buffer.indexOf("\n\n")) >= 0) {
            const frame = buffer.slice(0, index)
            buffer = buffer.slice(index + 2)
            const data = frame
              .split("\n")
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trimStart())
              .join("\n")
            if (!data) continue
            let event
            try {
              event = JSON.parse(data)
            } catch {
              continue
            }
            const sessionID = event.properties?.sessionID
            if (process.env.KILO2API_DEBUG && sessionID && listeners.has(sessionID))
              console.log(`[event] ${new Date().toISOString()} ${event.type} ${event.properties?.status?.type ?? event.properties?.part?.type ?? event.properties?.info?.role ?? ""}`)
            const fn = sessionID && listeners.get(sessionID)
            if (fn) {
              try { fn(event) } catch { /* Isolate listeners from the shared pump. */ }
            }
          }
        }
      } catch {
        // Never expose upstream error text or silently resume an active generation.
      } finally {
        ready = false
        failListeners()
      }
      if (!signal.aborted) await new Promise((resolve) => {
        const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve() }
        const timer = setTimeout(done, 1000)
        signal.addEventListener("abort", done, { once: true })
      })
    }
  }

  function start({ signal } = {}) {
    if (signal?.aborted) return Promise.reject(new DOMException("Kilo start cancelled", "AbortError"))
    if (!task) {
      controller = new AbortController()
      task = pump(controller.signal)
    }
    if (ready) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const finish = (error) => {
        waiters.delete(finish)
        signal?.removeEventListener("abort", abort)
        error ? reject(error) : resolve()
      }
      const abort = () => finish(new DOMException("Kilo start cancelled", "AbortError"))
      waiters.add(finish)
      signal?.addEventListener("abort", abort, { once: true })
    })
  }

  async function stop() {
    controller?.abort()
    ready = false
    for (const finish of [...waiters]) finish(new DOMException("Kilo stopped", "AbortError"))
    await task
    task = undefined
    controller = undefined
  }

  return {
    start,
    stop,
    call,
    listen(sessionID, fn) {
      listeners.set(sessionID, fn)
      return () => listeners.delete(sessionID)
    },
  }
}
