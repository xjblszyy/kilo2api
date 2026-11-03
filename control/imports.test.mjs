import test from "node:test"
import assert from "node:assert/strict"
import { normalizeAccountImport, parseProxyImport, kiloIdentity } from "./imports.mjs"

const token = (claims) => `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`
test("normalizes Kilo keys, auth.json records and key lists without asserting JWT trust", () => {
  const key = token({ kiloUserId: "user-1", exp: 2000000000 })
  const forms = [key, { key }, { token: key }, { kilo: { type: "api", key } }, { kilo: { type: "oauth", access: key, refresh: key, expires: 1 } }]
  for (const data of forms) {
    const [account] = normalizeAccountImport(Array.isArray(data) ? data : typeof data === "string" ? data : [data])
    assert.equal(account.identity, "user-1")
    assert.equal(account.auth.type, "api")
    assert.equal(account.auth.key, key)
  }
  const [org] = normalizeAccountImport([{ kilo: { type: "oauth", access: key, refresh: key, expires: 5, accountId: "org-1" } }])
  assert.deepEqual(org.auth, { type: "oauth", access: key, refresh: key, expires: 5, accountId: "org-1" })
  assert.equal(normalizeAccountImport(`# keys\n${key}\n\n${key}`).length, 2)
  assert.equal(kiloIdentity({ type: "api", key: "not-a-jwt-but-long-enough" }), null)
})

test("batch normalization reports per-row errors without echoing secrets", () => {
  const expired = token({ kiloUserId: "u", exp: 1 })
  const values = normalizeAccountImport({ accounts: [{ name: "one", key: token({ kiloUserId: "u" }) }, { refresh_token: "PRIVATE" }, { key: expired }] })
  assert.equal(values[0].name, "one")
  assert.equal(values[1].error, "a Kilo API key or token is required")
  assert.equal(values[2].error, "Kilo token has expired")
  assert.doesNotMatch(JSON.stringify(values.slice(1)), /PRIVATE|signature/)
})

test("proxy import handles URL and host port username password formats", () => {
  const result = parseProxyImport("# comment\nhttp://localhost:7897\n127.0.0.1:1080:user:p:a:ss\nsocks5://u:p@host.test:1080\nfile:///tmp/secret\nhttp://localhost:7897")
  assert.equal(result.imported.length, 3)
  assert.match(result.imported[1].url, /user:p%3Aa%3Ass/)
  assert.match(result.imported[2].url, /^socks5h:/)
  assert.equal(result.errors.length, 1)
  assert.doesNotMatch(JSON.stringify(result.errors), /secret/)
})
