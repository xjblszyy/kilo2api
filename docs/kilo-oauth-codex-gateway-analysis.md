# Kilo OAuth GPT/Codex 请求链路分析

## 范围

本文只分析 KiloCode 的 ChatGPT OAuth/Codex 模式：Kilo 如何通过 OAuth 登录，取得 ChatGPT/Codex access token，并请求 OpenAI 的 Codex backend。

本文不讨论 Kilo AI Gateway、OpenRouter、多供应商路由、Kilo 余额或 Kilo 模型网关。

分析依据：

- KiloCode：`packages/opencode/src/plugin/openai/codex.ts`
- 官方 Codex：`codex-rs/model-provider/src/chatgpt_base_url.rs`、`codex-rs/model-provider-info/src/lib.rs`、`codex-rs/core/src/client.rs`

## 核心结论

Kilo 的 OAuth GPT/Codex 路径不是“先经过 Kilo Gateway 再转发到 ChatGPT”，而是：

```text
Kilo
  -> auth.openai.com OAuth
  -> ChatGPT OAuth access token
  -> chatgpt.com/backend-api/codex/responses
  -> OpenAI ChatGPT/Codex backend
```

Kilo 的主要工作是将 OpenAI SDK 的请求适配为 Codex backend 请求：

- 使用 PKCE 完成 OAuth 登录
- 保存并刷新 OAuth token
- 从 JWT claims 提取 `chatgpt_account_id`
- 注入 `ChatGPT-Account-Id`
- 将标准 OpenAI URL 改写为 Codex URL
- 注入区域/数据驻留请求头
- 可选地使用 Responses WebSocket

## 1. OAuth 登录

Kilo 使用 OpenAI OAuth issuer：

```text
https://auth.openai.com
```

授权端点：

```text
https://auth.openai.com/oauth/authorize
```

换取 token：

```text
https://auth.openai.com/oauth/token
```

授权请求包含：

```text
response_type=code
client_id=<Codex client id>
redirect_uri=<local callback>
scope=openid profile email offline_access
code_challenge=<PKCE challenge>
code_challenge_method=S256
id_token_add_organizations=true
codex_cli_simplified_flow=true
originator=kilo
```

相关代码：

```text
packages/opencode/src/plugin/openai/codex.ts:14-17
packages/opencode/src/plugin/openai/codex.ts:105-118
packages/opencode/src/plugin/openai/codex.ts:134-149
```

### 与官方 Codex 的区别

OAuth issuer 和 Codex backend 是同一套 OpenAI 体系，但 Kilo 使用自己的 OAuth 发起方：

```text
originator=kilo
```

这意味着 Kilo 不是简单复制官方 CLI 的客户端标识，而是以 Kilo 客户端身份发起登录。

## 2. Codex 请求地址

Kilo 的默认 Codex Responses endpoint：

```text
https://chatgpt.com/backend-api/codex/responses
```

官方 Codex 源码也使用同类地址。官方基础地址为：

```text
https://chatgpt.com/backend-api/
```

然后拼接：

```text
codex/responses
```

因此，Kilo 与官方 Codex 在 ChatGPT OAuth 模式下的核心上游不是两个不同网关，而是同一个 Codex backend 家族。

## 3. Authorization 和账户标识

Kilo 为了接管 AI SDK 的请求，会先删除 SDK 可能生成的 Authorization header：

```ts
headers.delete("authorization")
headers.delete("Authorization")
```

然后使用 OAuth access token 重新生成：

```http
Authorization: Bearer <chatgpt access token>
```

如果 JWT 中能提取账户 ID，还会注入：

```http
ChatGPT-Account-Id: <chatgpt account id>
```

账户 ID 的提取顺序：

1. `id_token.chatgpt_account_id`
2. `id_token["https://api.openai.com/auth"].chatgpt_account_id`
3. `id_token.organizations[0].id`
4. 从 access token claims 使用相同顺序兜底

相关代码：

```text
packages/opencode/src/plugin/openai/codex.ts:55-103
packages/opencode/src/plugin/openai/codex.ts:470-554
```

## 4. Token 刷新

发送请求前，Kilo 会检查：

```ts
!currentAuth.access || currentAuth.expires < Date.now()
```

过期时使用 refresh token 请求：

```text
POST https://auth.openai.com/oauth/token
Content-Type: application/x-www-form-urlencoded
```

请求字段：

```text
grant_type=refresh_token
refresh_token=<refresh token>
client_id=<Codex client id>
```

Kilo 使用单飞式刷新：同一时间多个请求发现 token 过期时，共享一个 `refreshPromise`，避免并发刷新造成 token 状态竞争。

相关代码：

```text
packages/opencode/src/plugin/openai/codex.ts:152-169
packages/opencode/src/plugin/openai/codex.ts:463-515
```

## 5. URL 改写机制

Kilo 的 provider 仍然可以由 OpenAI SDK 生成标准路径：

```text
/v1/responses
/chat/completions
```

在 fetch 包装器中，Kilo 检测到这些路径后统一改写为：

```text
https://chatgpt.com/backend-api/codex/responses
```

伪代码：

```ts
const rewrite =
  pathname.includes("/v1/responses") ||
  pathname.includes("/chat/completions")

const url = rewrite
  ? new URL("https://chatgpt.com/backend-api/codex/responses")
  : originalUrl
```

这是一层客户端适配，不是独立的代理服务。请求从 Kilo 进程直接发往 ChatGPT backend。

## 6. 数据驻留请求头

Kilo 会从 access token claims 中提取：

```text
chatgpt_compute_residency
```

如果值存在且不是 `no_constraint`，则在改写到 Codex endpoint 时加入：

```http
x-openai-internal-codex-residency: <residency>
```

相关代码：

```text
packages/opencode/src/plugin/openai/codex.ts:97-103
packages/opencode/src/plugin/openai/codex.ts:536-545
```

## 7. Streaming 和 WebSocket

基础模式通过 HTTP Responses API 接收流式响应。

Kilo 还支持可选的 Responses WebSocket pool：

```ts
experimentalWebSockets?: boolean
```

启用后，Responses 请求可能通过 WebSocket 发送，而非普通 HTTP fetch。相关实现位于：

```text
packages/opencode/src/plugin/openai/ws-pool.ts
packages/opencode/src/plugin/openai/ws.ts
```

官方 Codex 也支持 Responses WebSocket，并使用类似的 beta header：

```http
OpenAI-Beta: responses_websockets=2026-02-06
```

实现兼容时不能只实现普通 SSE，还应保留 HTTP fallback，并正确处理 WebSocket 生命周期和重连。

## 8. Kilo 对模型列表的额外处理

Kilo 在 ChatGPT OAuth 模式下会重新筛选可见模型，而不是无条件展示全部 OpenAI 模型。

当前代码包含明确允许和禁止的模型集合，例如：

```text
gpt-5.5
gpt-5.3-codex-spark
gpt-5.4
gpt-5.4-mini
gpt-5.1-codex
gpt-5.1-codex-max
gpt-5.1-codex-mini
gpt-5.2-codex
```

同时明确排除：

```text
gpt-5.5-pro
gpt-5.6
```

OAuth 模式下 Kilo 还将模型成本显示为 0：

```ts
cost: {
  input: 0,
  output: 0,
  cache: { read: 0, write: 0 },
}
```

这只是 Kilo 客户端的模型目录和 UI 策略，不等价于 OpenAI 后端取消了额度或计费限制。

相关代码：

```text
packages/opencode/src/plugin/openai/codex.ts:19-33
packages/opencode/src/plugin/openai/codex.ts:403-445
```

## 9. 与官方 Codex 的差异汇总

| 项目 | Kilo OAuth Codex | 官方 Codex |
| --- | --- | --- |
| OAuth issuer | `auth.openai.com` | `auth.openai.com` |
| OAuth 发起方 | `originator=kilo` | 官方 Codex originator |
| Codex endpoint | `chatgpt.com/backend-api/codex/responses` | 同类 Codex backend endpoint |
| 客户端语言 | TypeScript/JavaScript | Rust 为主 |
| 请求构造 | OpenAI SDK + fetch 拦截 | 原生 Codex HTTP/WebSocket 客户端 |
| Token 刷新 | Kilo `refreshCodexAuth` 封装 | 官方 Codex auth 模块 |
| Account ID | 从 JWT claims 解析 | 官方登录状态/认证结构提供 |
| URL 处理 | `/v1/responses` 改写到 Codex endpoint | 直接生成 Codex endpoint |
| 模型可见性 | Kilo 自己过滤 | 官方 Codex 模型目录和策略 |
| WebSocket | 可选实验开关 | 官方 Codex 原生能力 |
| Kilo Gateway | 不参与此链路 | 不适用 |

## 10. 实现兼容清单

如果 `kilo2api` 只实现 Kilo OAuth GPT/Codex 这条路，最小兼容范围应包含：

1. OAuth PKCE 授权、回调和 state 校验
2. `authorization_code` token exchange
3. `refresh_token` token refresh
4. access token 和 refresh token 安全存储
5. JWT claims 中 `chatgpt_account_id` 解析
6. `ChatGPT-Account-Id` header 注入
7. `Authorization: Bearer <access token>` 注入
8. `/v1/responses` 到 `/backend-api/codex/responses` 的 URL 处理
9. `chat/completions` 到 Codex Responses 的兼容转换或明确拒绝
10. Responses SSE 流式转发
11. `x-openai-internal-codex-residency` 条件注入
12. token 过期时的并发刷新保护
13. HTTP fallback
14. 可选 Responses WebSocket 支持

## 11. 一个提示词如何到达 GPT

以用户输入 `请解释这个函数` 为例，Kilo 内部不是直接把这一句话拼到 URL 上，而是经过以下层次：

```text
用户输入
  -> Kilo session/message
  -> LLMRequestPrep.prepare
  -> system + messages + tools + generation params
  -> AI SDK streamText / OpenAI Responses adapter
  -> fetch wrapper
  -> OAuth header、account header、Codex URL
  -> POST /backend-api/codex/responses
```

### 11.1 Kilo 侧的请求准备

`packages/opencode/src/session/llm/request.ts` 会准备：

- system instructions
- 历史 `messages`
- 当前用户消息
- 可用工具定义
- temperature、topP、max output tokens 等 generation 参数
- provider options
- session、agent 和 Kilo 相关 header

工具会先经过权限过滤。对于 OpenAI Responses-family provider，Kilo 会对 function tool 设置：

```json
{"strict": false}
```

这样可以避免 MCP 或动态 schema 因不满足 OpenAI structured outputs 限制而无法注册。

相关代码：

```text
packages/opencode/src/session/llm/request.ts:70-270
```

### 11.2 消息转换

在 native adapter 中，Kilo 将 AI SDK 的消息转换为内部 LLM request：

- `system` 消息单独变成 system parts
- 普通消息变成带 `role` 和 `content` 的 message items
- 文本被转换为 `{ type: "text", text: "..." }`
- 多媒体和其他 content parts 保留对应结构
- 工具名称、描述和 JSON schema 被转换为 tool definitions

相关代码：

```text
packages/opencode/src/session/llm/native-request.ts:102-133
packages/opencode/src/session/llm/native-request.ts:181-193
```

在标准 AI SDK 路径中，最终由 `streamText` 和 OpenAI Responses provider 负责把这些内部数据序列化成 HTTP JSON。实际 wire body 应视模型 provider、AI SDK 版本和是否启用工具而定，不能只根据内部对象名称推断。

### 11.3 请求大致形态

对纯文本、无工具的单轮请求，外层通常会表现为 Responses API 风格：

```json
{
  "model": "gpt-5.x-codex",
  "input": [
    {
      "role": "user",
      "content": [
        { "type": "input_text", "text": "请解释这个函数" }
      ]
    }
  ],
  "stream": true
}
```

实际请求可能还包含：

- system/developer instructions
- 历史 assistant/tool items
- `tools`
- `tool_choice`
- `reasoning`
- `max_output_tokens`
- `store`
- provider-specific options

上面的 JSON 是协议形态示意，不应当作为固定字段清单。不同 AI SDK 版本可能将 system 内容放到 `instructions`，也可能编码成 input item；工具调用和多模态内容也会显著改变 body。

## 12. Kilo 请求与官方 Codex 请求的差异

两者最终都可以到达 Codex Responses endpoint，但“提示词进入请求”的来源不同：

### Kilo

```text
Kilo session history
  -> AI SDK ModelMessage
  -> OpenAI Responses adapter
  -> JSON input/instructions/tools
```

Kilo 通常由自己的 session 层维护历史，然后在每次调用时把当前上下文交给 AI SDK。具体是否发送完整历史、是否压缩历史、是否携带 provider-specific item，要看当前 session、compaction 和 adapter 状态。

### 官方 Codex

```text
Codex thread/turn state
  -> Codex ResponseItem / UserInput
  -> Codex request builder
  -> Responses request
```

官方 Codex 以 thread/turn 为中心维护上下文，除了用户文本，还会处理：

- thread instructions
- developer/managed instructions
- tool 和 MCP 暴露
- assistant 历史 response items
- tool call/result items
- compaction 和增量上下文
- turn、thread、originator 等请求元数据

因此，两者不能简单理解为“同一个 prompt 只换了 Authorization”。上游 endpoint 相近，但请求体的上下文编排、工具协议和会话状态管理都可能不同。

### 重点差异

| 维度 | Kilo OAuth Codex | 官方 Codex |
| --- | --- | --- |
| Prompt 来源 | Kilo session + AI SDK messages | Codex thread/turn state |
| 请求构造 | AI SDK/OpenAI adapter | Codex 原生 request builder |
| 历史上下文 | 由 Kilo session、compaction 和 adapter 组合 | 由 Codex thread、turn、response items 管理 |
| System 指令 | Kilo system message/内部 prompt | Codex instructions、managed/developer instructions |
| 工具 | Kilo 过滤后的 function tools/MCP tools | Codex 原生 tools、MCP、执行环境工具 |
| 状态 | 可能以完整 input items 发送 | 可能使用 Codex thread/response 状态和增量输入 |
| 响应处理 | AI SDK stream 转为 Kilo LLM events | Codex 原生事件流和 turn 状态机 |

## 13. 是否需要抓包

### 不需要抓包即可确认的内容

通过源码已经可以确认：

- OAuth issuer 和 token endpoint
- Codex endpoint
- URL 改写条件
- Authorization 重写逻辑
- `ChatGPT-Account-Id` 注入
- residency header 注入条件
- Kilo 的 prompt、tools、generation 参数准备入口
- Kilo 与官方 Codex 使用的客户端架构差异

### 建议抓包确认的内容

如果目标是实现 `kilo2api` 的高兼容代理，建议至少获取一次脱敏后的真实请求，以确认：

- 最终 JSON 的确切字段名和层级
- system prompt 是 `instructions` 还是 input item
- `input` 中每种 item 的实际 `type`
- 是否发送 `store`、`stream`、`reasoning`
- 工具 schema 的最终序列化形式
- 历史消息是否每次完整重发
- 是否出现 `previous_response_id` 或其他响应关联字段
- 完整请求 header 集合
- SSE event 类型、顺序和 data 格式
- WebSocket 模式下的握手 header 与消息帧

因此结论是：

> 做静态链路分析不需要抓包；做 wire-level 兼容实现，抓包或在 fetch 边界记录脱敏请求是强烈建议的。

### 推荐的低风险观测方式

优先在本地 fetch wrapper 或 OpenAI SDK provider 边界增加临时日志，而不是使用第三方 TLS 中间人。日志只记录：

- URL 和 method
- header 名称，不记录 token 值
- body 中的字段结构、长度和 item type
- 文本内容的 hash 或截断后的脱敏值
- SSE event type，不记录完整敏感输出

如果必须使用抓包工具，应使用测试账号、隔离环境，并对以下信息脱敏：

- `Authorization`
- refresh token
- `ChatGPT-Account-Id`
- 用户 prompt
- 本地路径、代码内容和工具输入

不建议为了验证请求格式而上传真实 OAuth token 或完整会话到第三方抓包服务。

## 14. 边界和风险

- `chatgpt.com/backend-api/codex/responses` 属于 ChatGPT/Codex 产品后端，不是普通公开 OpenAI API 的稳定兼容接口。
- 不应把 ChatGPT OAuth access token 当作 `api.openai.com/v1` API key 使用。
- 不应把 `ChatGPT-Account-Id` 省略后假设所有账户都能正常工作。
- 不应只依赖 access token；需要保存 refresh token 并处理过期和刷新失败。
- JWT claims 的字段结构可能变化，账户 ID 提取应保留多个 fallback。
- Kilo 的模型白名单会随上游版本变化，不能将当前列表视为永久协议。
- URL 改写时应避免把非 Codex 的 OpenAI provider 请求误改写到 ChatGPT backend。
- 由于该后端由 ChatGPT/Codex 产品控制，请求字段、header、限流和模型可用性都可能发生变化。

## 最终判断

Kilo OAuth GPT 的本质是：

> 使用 Kilo 标识完成 OpenAI OAuth，然后在本地将 OpenAI SDK 请求适配为官方 ChatGPT Codex backend 请求。

它不是 Kilo Gateway 代理，也不是普通的 OpenAI API-key 调用。实现重点应放在 OAuth token 生命周期、账户绑定 header、Codex endpoint、Responses 流式协议和官方 Codex 的请求兼容性上。
