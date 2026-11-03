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
    assert.equal(output.options.reasoningEffort, "high")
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
