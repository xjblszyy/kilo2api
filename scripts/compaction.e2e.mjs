// End-to-end check of /v1/responses/compact and replaying its compaction item.
// Usage: KILO2API_URL=... KILO2API_API_KEY=... node scripts/compaction.e2e.mjs

const base = process.env.KILO2API_URL ?? "http://127.0.0.1:8790"
const key = process.env.KILO2API_API_KEY
const model = process.env.KILO2API_TEST_MODEL ?? "gpt-6.1-terra"
const codeword = "BLUE-FALCON-42"

const weatherTool = {
  type: "function",
  name: "get_weather",
  description: "Get the current weather for a city.",
  parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false },
}

async function call(path, body) {
  const started = performance.now()
  const res = await fetch(base + path, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) })
  const data = await res.json().catch(() => ({}))
  return { status: res.status, data, seconds: ((performance.now() - started) / 1000).toFixed(1) }
}
const text = (response) => response.output?.filter((item) => item.type === "message").flatMap((item) => item.content).map((part) => part.text ?? "").join("") ?? ""
const results = []
const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`) }

// A finished conversation with a fact and a completed tool round.
const history = [
  { role: "user", content: `记住：我的项目代号是 ${codeword}。只回复“好的”。` },
  { role: "assistant", content: "好的" },
  { role: "user", content: "巴黎现在天气怎样？必须调用 get_weather。" },
  { type: "function_call", call_id: "call_hist_paris", name: "get_weather", arguments: JSON.stringify({ city: "Paris" }) },
  { type: "function_call_output", call_id: "call_hist_paris", output: JSON.stringify({ city: "Paris", temp_c: 17, condition: "light rain" }) },
  { role: "assistant", content: "巴黎现在 17°C，小雨。" },
]

const compacted = await call("/v1/responses/compact", { model, input: history })
const item = compacted.data.output?.find((entry) => entry.type === "compaction")
check("compact", compacted.status === 200 && /^v1\./.test(item?.encrypted_content ?? ""), `(${compacted.seconds}s) http=${compacted.status} items=${compacted.data.output?.map((entry) => entry.type).join(",")} usage=${JSON.stringify(compacted.data.usage)}${compacted.status !== 200 ? " " + JSON.stringify(compacted.data) : ""}`)
if (!item) process.exit(1)

const recall = await call("/v1/responses", { model, store: false, input: [item, { role: "user", content: "根据之前的对话：我的项目代号是什么？巴黎当时多少度？一句话回答。" }] })
const recallText = text(recall.data)
check("recall-after-compact", recall.status === 200 && recallText.includes(codeword) && recallText.includes("17"), `(${recall.seconds}s) answer=${JSON.stringify(recallText)}`)

const toolTurn = await call("/v1/responses", { model, store: false, tools: [weatherTool], parallel_tool_calls: false, input: [item, { role: "user", content: "现在查一下伦敦的天气，必须调用 get_weather。" }] })
const fc = toolTurn.data.output?.find((entry) => entry.type === "function_call")
check("tool-call-after-compact", toolTurn.status === 200 && fc?.name === "get_weather" && /london|伦敦/i.test(fc?.arguments ?? ""), `(${toolTurn.seconds}s) call=${fc ? `${fc.name}(${fc.arguments})` : JSON.stringify(toolTurn.data).slice(0, 200)}`)
if (fc) {
  const final = await call("/v1/responses", { model, store: false, tools: [weatherTool], parallel_tool_calls: false, input: [item, { role: "user", content: "现在查一下伦敦的天气，必须调用 get_weather。" }, fc, { type: "function_call_output", call_id: fc.call_id, output: JSON.stringify({ city: "London", temp_c: 11, condition: "cloudy" }) }, { role: "user", content: "顺便再说一下我的项目代号。" }] })
  const finalText = text(final.data)
  check("tool-result-after-compact", final.status === 200 && finalText.includes("11") && finalText.includes(codeword), `(${final.seconds}s) answer=${JSON.stringify(finalText)}`)
}

const tampered = await call("/v1/responses", { model, store: false, input: [{ ...item, encrypted_content: item.encrypted_content.slice(0, -4) + "AAAA" }, { role: "user", content: "hi" }] })
check("tampered-rejected", tampered.status === 400, `http=${tampered.status} ${JSON.stringify(tampered.data.error?.message ?? tampered.data)}`)

process.exit(results.every(Boolean) ? 0 : 1)
