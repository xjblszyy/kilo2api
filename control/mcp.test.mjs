import test from "node:test"
import assert from "node:assert/strict"
import { createMcp } from "./mcp.mjs"

test("reject sanitized collisions and names exceeding the prefixed limit", () => {
  const mcp = createMcp()
  assert.throws(() => mcp.register("c123456", [{ name: "a.b" }, { name: "a_b" }]), /collision/i)
  assert.throws(() => mcp.register("c123456", [{ name: "x".repeat(57) }]), /length|long/i)
})

test("tool calls are answered at once so the model step can finish; release is idempotent", async () => {
  const mcp = createMcp()
  const release = mcp.register("c123456", [{ name: "lookup" }])
  assert.equal((await mcp.handle("c123456", { id: 1, method: "tools/call" })).result.isError, true)
  release()
  release()
  assert.deepEqual((await mcp.handle("c123456", { id: 2, method: "tools/list" })).result.tools, [])
  mcp.register("c123456", [{ name: "replacement" }])
  release()
  assert.equal((await mcp.handle("c123456", { id: 3, method: "tools/list" })).result.tools[0]?.name, "replacement")
})
