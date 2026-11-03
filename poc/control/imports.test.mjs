import test from "node:test"
import assert from "node:assert/strict"
import { normalizeAccountImport, parseProxyImport } from "./imports.mjs"

const token = (claims) => `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`
test("normalizes Kilo and official Codex credentials without asserting JWT trust", () => {
  const access = token({ exp: 2000000000, email: "test@example.com", "https://api.openai.com/auth": { chatgpt_account_id: "workspace" } })
  for (const data of [{ tokens: { access_token: access, refresh_token: "refresh" } }, { openai: { type: "oauth", access, refresh: "refresh", expires: 2000000000000, accountId: "workspace" } }]) {
    const [account] = normalizeAccountImport(data)
    assert.equal(account.auth.type, "oauth")
    assert.equal(account.auth.accountId, "workspace")
    assert.equal(account.auth.expires, 2000000000000)
    assert.equal(account.email, "test@example.com")
  }
})

test("batch normalization reports per-row errors without echoing secrets", () => {
  const values = normalizeAccountImport({ accounts: [{ name: "one", access_token: "access", account_id: "id" }, { refresh_token: "PRIVATE" }] })
  assert.equal(values[0].name, "one")
  assert.equal(values[1].error, "account identity is missing")
  assert.doesNotMatch(JSON.stringify(values[1]), /PRIVATE/)
})

test("proxy import handles URL and host port username password formats", () => {
  const result = parseProxyImport("# comment\nhttp://localhost:7897\n127.0.0.1:1080:user:p:a:ss\nsocks5://u:p@host.test:1080\nfile:///tmp/secret\nhttp://localhost:7897")
  assert.equal(result.imported.length, 3)
  assert.match(result.imported[1].url, /user:p%3Aa%3Ass/)
  assert.match(result.imported[2].url, /^socks5h:/)
  assert.equal(result.errors.length, 1)
  assert.doesNotMatch(JSON.stringify(result.errors), /secret/)
})
