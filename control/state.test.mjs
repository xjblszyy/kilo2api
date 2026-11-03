import test from "node:test"
import assert from "node:assert/strict"
import { createResponseStore } from "./state.mjs"

test("response state is cloned, bounded and expires", () => {
  let now = 0
  const store = createResponseStore({ maxEntries: 2, maxBytes: 1024, ttlMs: 10, now: () => now })
  const value = { history: ["a"] }
  store.set("a", value)
  value.history.push("mutated")
  assert.deepEqual(store.get("a").history, ["a"])
  store.get("a").history.push("mutated")
  assert.deepEqual(store.get("a").history, ["a"])
  store.set("b", {})
  store.set("c", {})
  assert.equal(store.get("a"), undefined)
  now = 11
  assert.equal(store.get("c"), undefined)
  assert.equal(store.size, 0)
})

test("oversized state is not retained and total bytes remain bounded", () => {
  const store = createResponseStore({ maxEntries: 10, maxBytes: 20, ttlMs: 1000 })
  assert.equal(store.set("large", { value: "x".repeat(100) }), false)
  store.set("a", { a: "12345" })
  store.set("b", { b: "12345" })
  assert.equal(store.size, 1)
})
