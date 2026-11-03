import { chromium, expect } from "@playwright/test"
import { readFile, mkdir } from "node:fs/promises"
import { resolve, join } from "node:path"

const base = process.env.KILO2API_TEST_URL ?? "http://127.0.0.1:8790"
const keyFile = process.env.KILO2API_TEST_ADMIN_FILE ?? resolve("control-data/admin-key")
const key = (await readFile(keyFile, "utf8")).trim()
const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome" })
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } })
const page = await context.newPage()
const errors = []
page.on("pageerror", (error) => errors.push(error.message))
try {
  await page.goto(base + "/console/")
  await page.getByLabel("Admin Key").fill(key)
  await page.getByRole("button", { name: "连接工作空间" }).click()
  await expect(page.getByRole("heading", { name: "总览", exact: true })).toBeVisible()
  await expect(page.getByText("正在读取工作空间数据…")).toBeHidden()
  if (process.env.SCREENSHOT_DIR) {
    await mkdir(process.env.SCREENSHOT_DIR, { recursive: true })
    await page.screenshot({ path: join(process.env.SCREENSHOT_DIR, "relay-desktop.png"), fullPage: true })
  }
  await page.locator("nav").getByRole("button", { name: /账号/ }).click()
  await expect(page.getByRole("heading", { name: "账号", exact: true })).toBeVisible()
  await expect(page.getByRole("button", { name: "管理", exact: true }).first()).toBeVisible()
  let quotaIntercepted = 0
  await page.route("**/admin/control/accounts/*/quota", async (route) => {
    quotaIntercepted++
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ quota: { primary: { usedPercent: 20, resetAt: Math.floor(Date.now() / 1000) + 3600 }, secondary: { usedPercent: 10, resetAt: Math.floor(Date.now() / 1000) + 604800 }, credits: { supported: false, enabled: null, balance: 12.5 }, resetCredits: { availableCount: 2, expiresAt: Date.now() + 864000000 }, checkedAt: Date.now(), errors: [] } }) })
  })
  await page.getByRole("button", { name: "查询额度", exact: true }).first().click()
  await expect(page.locator("table").first()).toContainText("剩余重置：2 次")
  await expect(page.locator("table").first()).toContainText("剩余积分：12.5")
  await expect(page.locator("table").first()).toContainText("主窗口重置剩余：")
  expect(quotaIntercepted).toBe(1)
  await page.getByRole("button", { name: "管理", exact: true }).first().click()
  await expect(page.getByRole("dialog")).toBeVisible()
  await expect(page.getByRole("button", { name: "模型验证", exact: true })).toBeVisible()
  await page.route("**/admin/control/models", async (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ defaultModel: "test-a", selectionConfigured: false, models: [{ id: "test-a", name: "Test A", enabled: true }, { id: "test-b", name: "Test B", enabled: true }] }) }), { times: 1 })
  let verificationIntercepted = 0
  await page.route("**/admin/control/accounts/*/verify", async (route) => {
    const input = route.request().postDataJSON()
    expect(input.model).toBe("gpt-ui-check")
    expect(input.prompt).toBe("edited hi")
    expect(input.confirm).toBe(true)
    verificationIntercepted++
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ verified: true, status: "completed", model: input.model, outputText: "UI contract response <script>not executable</script>", durationMs: 1250, firstTokenMs: 220, finishReason: "stop", usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 } }) })
  })
  await page.getByRole("button", { name: "模型验证", exact: true }).click()
  await expect(page.getByLabel("测试内容")).toHaveValue("hi")
  await expect(page.locator("#verify-model-hint")).toContainText("目录返回")
  await expect(page.getByLabel("模型", { exact: true })).toHaveJSProperty("tagName", "SELECT")
  expect(await page.getByLabel("模型", { exact: true }).locator("option").count()).toBeGreaterThan(2)
  await page.getByLabel("模型", { exact: true }).selectOption("__custom__")
  await page.getByLabel("自定义模型 ID", { exact: true }).fill("gpt-ui-check")
  await page.getByLabel("测试内容").fill("edited hi")
  await page.getByRole("checkbox").check()
  await page.getByRole("button", { name: "发送测试", exact: true }).click()
  await expect(page.locator("#verify-result-title")).toHaveText("验证成功")
  await expect(page.locator("#verify-output")).toHaveText("UI contract response <script>not executable</script>")
  await expect(page.locator("#verify-metrics")).toContainText("1.25 s")
  await expect(page.locator("#verify-metrics")).toContainText("220 ms")
  expect(verificationIntercepted).toBe(1)
  await page.getByRole("button", { name: "关闭", exact: true }).click()
  await page.getByRole("button", { name: "管理", exact: true }).first().click()
  // Intercept a destructive request entirely in the test browser. Never spend
  // real reset credits merely to validate the uncertain-result UI contract.
  let resetIntercepted = 0
  await page.route("**/admin/control/accounts/*/reset", async (route) => {
    resetIntercepted++
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ status: "unknown", action: { status: "unknown", requestId: "browser-contract-only" } }) })
  })
  await page.getByRole("button", { name: "重置额度", exact: true }).click()
  await page.getByRole("checkbox").check()
  await page.getByRole("button", { name: "确认执行", exact: true }).click()
  await expect(page.getByRole("heading", { name: "操作结果未确认", exact: true })).toBeVisible()
  expect(resetIntercepted).toBe(1)
  await expect(page.getByText(/不要再次发起消耗操作/)).toBeVisible()
  await page.getByRole("button", { name: "查看操作记录" }).click()
  await expect(page.getByRole("heading", { name: "调用记录", exact: true })).toBeVisible()
  await page.route("**/admin/control/usage", async (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ usage: [{ accountId: "private-internal-account-id", accountName: "可读账号名称", model: "test", protocol: "verification", status: "completed", inputTokens: 2, outputTokens: 3, durationMs: 1250, createdAt: new Date().toISOString() }] }) }))
  await page.getByRole("button", { name: "刷新", exact: true }).click()
  await expect(page.locator("table").first()).toContainText("可读账号名称")
  await expect(page.locator("table").first()).not.toContainText("private-internal-account-id")
  const modelPolicy = { defaultModel: "test-a", selectionConfigured: false, models: [{ id: "test-a", name: "Test A", enabled: true }, { id: "test-b", name: "Test B", enabled: true }] }
  await page.route("**/admin/control/models", async (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(modelPolicy) }))
  let policyWrites = 0
  await page.route("**/admin/control/settings", async (route) => {
    if (route.request().method() !== "PATCH" || !route.request().postDataJSON().allowedModels) return route.continue()
    const patch = route.request().postDataJSON()
    expect(patch.allowedModels).toEqual(["test-a"])
    policyWrites++
    modelPolicy.selectionConfigured = true
    modelPolicy.models.forEach((model) => { model.enabled = patch.allowedModels.includes(model.id) })
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ settings: { allowedModels: patch.allowedModels }, updated: ["allowedModels"] }) })
  })
  await page.locator("nav").getByRole("button", { name: /模型列表/ }).click()
  await expect(page.getByRole("heading", { name: "模型列表", exact: true })).toBeVisible()
  await expect(page.getByRole("checkbox", { name: "启用 Test A", exact: true })).toBeChecked()
  await page.getByRole("checkbox", { name: "启用 Test B", exact: true }).uncheck()
  await page.getByRole("button", { name: "保存启用模型", exact: true }).click()
  await expect(page.getByRole("checkbox", { name: "启用 Test B", exact: true })).not.toBeChecked()
  await expect(page.getByText("当前已启用白名单，未勾选模型会由后端拒绝。")).toBeVisible()
  expect(policyWrites).toBe(1)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole("button", { name: "切换导航" }).click()
  await page.locator("nav").getByRole("button", { name: /设置/ }).click()
  await expect(page.getByRole("heading", { name: "设置", exact: true })).toBeVisible()
  await expect(page.getByText("正在读取工作空间数据…")).toBeHidden()
  const fakeKey = "ui-contract-business-key-not-real"
  await page.route("**/admin/control/api-key", async (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ apiKey: fakeKey }) }))
  await page.getByRole("button", { name: "显示", exact: true }).click()
  await expect(page.locator("#business-api-key")).toHaveText(fakeKey)
  await page.getByRole("button", { name: "隐藏", exact: true }).click()
  await expect(page.locator("#business-api-key")).not.toHaveText(fakeKey)
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (value) => { window.__copiedForTest = value } } }))
  await page.getByRole("button", { name: "复制", exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.__copiedForTest)).toBe(fakeKey)
  const noPageOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
  expect(noPageOverflow).toBe(true)
  if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.SCREENSHOT_DIR, "relay-mobile.png"), fullPage: true })
  const settingsResponse = await page.request.get(base + "/admin/control/settings", { headers: { authorization: `Bearer ${key}` } })
  const effective = await settingsResponse.json()
  let settingsWrites = 0
  await page.route("**/admin/control/settings", async (route) => {
    if (route.request().method() === "PATCH") {
      const patch = route.request().postDataJSON()
      expect(patch.defaultModel).toBe("gpt-ui-config")
      expect(patch.maxConcurrent).toBe(2)
      settingsWrites++
      Object.assign(effective, patch)
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ settings: effective, updated: Object.keys(patch) }) })
    } else await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(effective) })
  })
  await expect(page.getByLabel("默认模型", { exact: true })).toBeEditable()
  await page.getByLabel("默认模型", { exact: true }).fill("gpt-ui-config")
  await page.getByLabel("全局最大并发请求数", { exact: true }).fill("2")
  await page.getByRole("button", { name: "保存并应用", exact: true }).click()
  await expect(page.locator("#settings-form")).toContainText("已回写 .env")
  await expect(page.getByLabel("默认模型", { exact: true })).toHaveValue("gpt-ui-config")
  await expect(page.getByLabel("全局最大并发请求数", { exact: true })).toHaveValue("2")
  expect(settingsWrites).toBe(1)
  await page.getByRole("button", { name: "退出登录" }).click()
  await expect(page.getByRole("heading", { name: "登录控制台", exact: true })).toBeVisible()
  expect(await page.evaluate(() => sessionStorage.getItem("relay.adminKey"))).toBeNull()
  expect(errors).toEqual([])
  console.log("PASS control UI: real login/data, desktop/mobile, mocked destructive-result contract, logout; no real asset mutations")
} finally {
  await context.close()
  await browser.close()
}
