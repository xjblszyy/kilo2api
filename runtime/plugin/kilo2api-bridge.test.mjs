import test from "node:test"
import assert from "node:assert/strict"

test("bridge plugin forwards supported generation controls and fails closed on lookup failure", async () => {
  const original = globalThis.fetch
  process.env.KILO2API_CONTROL_URL = "http://control.test"
  process.env.KILO2API_INTERNAL_TOKEN = "test"
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ instructions: "system", generation: { reasoningEffort: "high", maxOutputTokens: 42 } }))
    const { Kilo2ApiBridge } = await import("./kilo2api-bridge.js")
    const hooks = await Kilo2ApiBridge()
    const output = { options: {} }
    await hooks["chat.params"]({ sessionID: "session" }, output)
    assert.deepEqual(output.options.reasoning, { effort: "high", enabled: true })
    assert.equal(output.maxOutputTokens, 42)
    globalThis.fetch = async () => new Response("unavailable", { status: 503 })
    await assert.rejects(hooks["experimental.chat.system.transform"]({ sessionID: "session" }, { system: ["default"] }), /context/)
    globalThis.fetch = async () => new Response("missing", { status: 404 })
    await assert.rejects(hooks["experimental.chat.system.transform"]({ sessionID: "session" }, { system: ["default"] }), /context/)
  } finally {
    globalThis.fetch = original
    delete process.env.KILO2API_CONTROL_URL
    delete process.env.KILO2API_INTERNAL_TOKEN
  }
})

test("bridge plugin turns images into user file parts and tool-result attachments", async () => {
  const original = globalThis.fetch
  process.env.KILO2API_CONTROL_URL = "http://control.test"
  process.env.KILO2API_INTERNAL_TOKEN = "test"
  const PNG = "data:image/png;base64,iVBORw0KGgo="
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ history: [
      { role: "user", text: "", images: [{ url: PNG, mime: "image/png" }] },
      { role: "assistant", text: "", calls: [{ id: "c1", name: "view", input: {}, output: "shot", images: [{ url: PNG, mime: "image/png" }] }] },
    ] }))
    const { Kilo2ApiBridge } = await import("./kilo2api-bridge.js")
    const hooks = await Kilo2ApiBridge()
    const template = { info: { id: "m", sessionID: "s", role: "user" }, parts: [] }
    const output = { messages: [template] }
    await hooks["experimental.chat.messages.transform"]({}, output)
    const [user, assistant] = output.messages
    assert.deepEqual(user.parts.map((p) => p.type), ["text", "file", "text"])
    assert.deepEqual({ synthetic: user.parts[2].synthetic, ignored: user.parts[2].ignored, starts: user.parts[2].text.startsWith("<environment_details>") }, { synthetic: true, ignored: true, starts: true })
    assert.equal(user.parts[0].text, "(image)")
    assert.deepEqual({ mime: user.parts[1].mime, url: user.parts[1].url }, { mime: "image/png", url: PNG })
    const attachment = assistant.parts[0].state.attachments[0]
    assert.deepEqual({ type: attachment.type, mime: attachment.mime, url: attachment.url }, { type: "file", mime: "image/png", url: PNG })
    assert.equal(new Set([...user.parts, attachment].map((p) => p.id)).size, 4)
  } finally {
    globalThis.fetch = original
    delete process.env.KILO2API_CONTROL_URL
    delete process.env.KILO2API_INTERNAL_TOKEN
  }
})

test("bridge plugin allows parallel calls on request and refuses any follow-up step", async () => {
  const original = globalThis.fetch
  process.env.KILO2API_CONTROL_URL = "http://control.test"
  process.env.KILO2API_INTERNAL_TOKEN = "test"
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ history: [{ role: "user", text: "q" }], generation: { parallelToolCalls: true } }))
    const { Kilo2ApiBridge } = await import("./kilo2api-bridge.js")
    const hooks = await Kilo2ApiBridge()
    const params = { options: {} }
    await hooks["chat.params"]({ sessionID: "s" }, params)
    assert.equal(params.options.parallelToolCalls, true)
    const user = { info: { id: "m", sessionID: "s", role: "user" }, parts: [] }
    await hooks["experimental.chat.messages.transform"]({}, { messages: [user] })
    await assert.rejects(hooks["experimental.chat.messages.transform"]({}, { messages: [user, { info: { id: "a", sessionID: "s", role: "assistant" }, parts: [] }] }), /turn complete/)
  } finally {
    globalThis.fetch = original
    delete process.env.KILO2API_CONTROL_URL
    delete process.env.KILO2API_INTERNAL_TOKEN
  }
})

test("bridge plugin pins the gateway task id to the conversation cache key", async () => {
  const original = globalThis.fetch
  process.env.KILO2API_CONTROL_URL = "http://control.test"
  process.env.KILO2API_INTERNAL_TOKEN = "test"
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ cacheKey: "conv-123" }))
    const { Kilo2ApiBridge } = await import("./kilo2api-bridge.js")
    const hooks = await Kilo2ApiBridge()
    const output = { headers: {} }
    await hooks["chat.headers"]({ sessionID: "s" }, output)
    assert.deepEqual(output.headers, { "X-KILOCODE-TASKID": "conv-123" })
  } finally {
    globalThis.fetch = original
    delete process.env.KILO2API_CONTROL_URL
    delete process.env.KILO2API_INTERNAL_TOKEN
  }
})
