import test from "node:test"
import assert from "node:assert/strict"
import { createMcp } from "./mcp.mjs"

test("reject sanitized collisions and names exceeding the prefixed limit", () => {
  const mcp = createMcp()
  assert.throws(() => mcp.register("c123456", [{ name: "a.b" }, { name: "a_b" }]), /collision/i)
  assert.throws(() => mcp.register("c123456", [{ name: "x".repeat(57) }]), /length|long/i)
})

test("release unblocks pending calls and is idempotent", async () => {
  const mcp = createMcp()
  const release = mcp.register("c123456", [{ name: "lookup" }])
  const pending = mcp.handle("c123456", { id: 1, method: "tools/call" })
  release()
  release()
  assert.equal((await pending).result.isError, true)
  assert.deepEqual((await mcp.handle("c123456", { id: 2, method: "tools/list" })).result.tools, [])
  mcp.register("c123456", [{ name: "replacement" }])
  release()
  assert.equal((await mcp.handle("c123456", { id: 3, method: "tools/list" })).result.tools[0]?.name, "replacement")
})
