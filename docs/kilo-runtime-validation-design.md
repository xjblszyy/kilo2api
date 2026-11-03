# Kilo OAuth Runtime 技术验证设计

## 目标

验证单个 Docker 容器内运行官方 Kilo headless server 的可行性：

```text
统一 API -> Kilo runtime container -> kilo serve -> ChatGPT/Codex backend
```

第一阶段只验证单账号、单容器、单请求和流式响应，不实现多账号调度、账号池、集群和复杂面板。

## 已确认事实

- Kilo 支持 `kilo serve` headless server。
- Kilo server 支持 hostname、port 和 `KILO_SERVER_PASSWORD`。
- Kilo 内部使用 session/prompt API，而不是直接提供 OpenAI `/v1/responses`。
- Kilo 的 ChatGPT OAuth/Codex 请求最终使用 `https://chatgpt.com/backend-api/codex/responses`。
- Kilo 自己处理 OAuth token、refresh token、账户 ID和 Codex 请求适配。
- 外部统一 API 需要将 OpenAI Responses 请求转换为 Kilo session prompt 请求，再将 Kilo 事件流转换为 OpenAI Responses SSE。

## 目标架构

```text
Client
  |
  | POST /v1/responses
  v
kilo2api control API
  | API key validation
  | runtime health check
  | session mapping
  v
Kilo runtime container
  | kilo serve --hostname 0.0.0.0 --port 4096
  | isolated HOME and OAuth state
  v
ChatGPT/Codex backend
```

## 组件

### Control API

第一阶段职责：

- 暴露 `POST /v1/responses`
- 校验内部测试 API key
- 选择唯一 runtime
- 创建或复用 Kilo session
- 调用 Kilo session/message API
- 转换并转发流式事件
- 暴露 `/health`
- 不记录 OAuth token 和完整 prompt

### Kilo runtime

每个账号独立一个容器和 HOME 目录：

```text
runtime-data/account-001/
  config/
  auth/
  sessions/
```

容器内运行：

```bash
kilo serve --hostname 0.0.0.0 --port 4096
```

第一阶段只允许控制 API 访问 runtime，不直接暴露到公网。

### Session adapter

适配方向：

```text
OpenAI Responses input
  -> Kilo session/message payload
  -> Kilo event stream
  -> OpenAI Responses SSE
```

第一阶段优先支持纯文本输入和文本流式输出。客户端工具调用需要额外的桥接机制，见“工具调用桥接”，作为阶段 1.5 验证。多模态、跨账号迁移和复杂 `previous_response_id` 语义暂不纳入首个验证。

## 外部 API

```http
POST /v1/responses
Authorization: Bearer <test-api-key>
Content-Type: application/json
```

最小请求：

```json
{
  "model": "gpt-5.x-codex",
  "input": "请回复 OK",
  "stream": true,
  "max_output_tokens": 32
}
```

最小成功标准：

- HTTP 200
- `Content-Type: text/event-stream`
- 至少一个文本增量事件
- 一个完成事件
- 上游错误能转换成稳定的 API 错误

## Runtime API

Kilo headless server 的服务路由以源码生成的 OpenAPI 为准。验证程序启动后先探测：

- health/status endpoint
- session 创建 endpoint
- `POST /session/{sessionID}/message`
- event stream endpoint

不要假设 Kilo runtime 直接支持 `/v1/responses`。如果 Kilo 版本的 session API 路由有变化，adapter 只修改内部协议，不改变外部 API。

## 工具调用桥接

### 问题

Kilo CLI 中 OAuth GPT 账号的工具调用正常，说明 Codex backend 能产生 function call、Kilo 能解析和回填。但那些是 Kilo 内置工具（bash、read、edit 等），由 Kilo 在服务端执行。

标准 OpenAI 协议的工具调用语义不同：

```text
客户端每次请求传入 tools[] schema
  -> 模型返回 function_call（call_id）
  -> 服务端停止，把调用交还客户端
  -> 客户端执行，下次请求携带 tool 结果
  -> 模型继续
```

Kilo prompt API 不支持按请求传入工具 schema：`PromptInput.tools` 只是 `Record<string, boolean>` 开关，且已标记 deprecated（`packages/opencode/src/session/prompt.ts`）。因此需要桥接，而不是简单的协议转换。

### 可用扩展点

以下基于 Kilo main 分支源码，实施前需按锁定版本复核：

| 需求 | 扩展点 | 源码位置 |
|---|---|---|
| 按请求暴露客户端工具 schema | 运行时注册 MCP server：`POST /mcp`，`POST /mcp/:name/disconnect` | `server/routes/instance/httpapi/groups/mcp.ts` |
| 只让模型看到本次请求的工具 | 创建 session 时传 `permission` 规则；`deny *` 的工具不会发给模型 | `session/llm/request.ts` `resolveTools`，`permission/index.ts` `disabled` |
| 注入客户端完整历史 | 插件 hook `experimental.chat.messages.transform`，每步 LLM 调用前触发，可整体替换消息，`info.sessionID` 可定位上下文 | `session/prompt.ts` |
| 替换 Kilo system prompt | 插件 hook `experimental.chat.system.transform`，带 `sessionID` | `session/llm/request.ts` |
| 调整模型参数 | 插件 hook `chat.params`，带 `sessionID` | `plugin/src/index.ts` |

completed 状态的 tool part 会被转换成 `tool-call` + `tool-result`，并保留 `callID`（`session/message-v2.ts`），因此注入的历史对模型而言就是标准的 function_call / function_call_output。

### 方案：无状态桥接

每个客户端请求使用一个新的 Kilo session，最多执行一次 LLM 调用。模型发起工具调用后立即把调用交还客户端并中止 Kilo；客户端下一次请求携带完整历史，由插件注入新 session。

这样不需要跨 HTTP 请求挂起 Kilo agent loop，与 Chat Completions 客户端每次发送完整历史的用法一致。

```text
Client (/v1/chat/completions 或 /v1/responses，带 tools[] 和历史)
  |
  v
control API
  1. 归一化为内部格式 {instructions, messages[], tools[]}
  2. 启动本次请求的 MCP endpoint，暴露 tools[]
     POST /mcp {name: "<rid>", type: "remote", url: "http://control/mcp/<rid>"}
  3. 创建 session，permission: [deny *, allow <rid>_*]
  4. 按 sessionID 保存 {instructions, messages, conversationID}，供插件读取
  5. 先订阅 event stream，再 prompt_async 发送占位 text part
  |
  v
Kilo runtime + kilo2api-bridge 插件
  - system.transform    -> 替换为客户端 instructions
  - messages.transform  -> 用客户端历史整体替换 msgs
  - chat.params         -> parallelToolCalls=false, promptCacheKey=conversationID
  |
  v event stream
control API
  - text delta          -> content delta
  - tool part（input 完整）-> tool_call，finish_reason=tool_calls
                          -> POST /session/:id/abort
                          -> MCP tools/call 返回 deferred 错误（模型不会看到）
  - 正常结束            -> finish_reason=stop，usage 从 assistant tokens 映射
  - 清理：断开 MCP，删除 session
```

### 插件

runtime 内只增加一个插件文件，通过 Kilo 配置的 `plugin` 加载。只改写 control API 登记过的 session，不影响其他使用方式：

```ts
import type { Plugin } from "@kilocode/plugin"

export const Kilo2ApiBridge: Plugin = async () => {
  const base = process.env.KILO2API_CONTROL_URL
  const ctx = async (sessionID?: string) => {
    if (!sessionID) return
    const res = await fetch(`${base}/internal/ctx/${sessionID}`)
    return res.ok ? res.json() : undefined
  }
  return {
    "experimental.chat.system.transform": async (input, output) => {
      const c = await ctx(input.sessionID)
      if (!c) return
      output.system.splice(0, output.system.length, c.instructions ?? "")
    },
    "experimental.chat.messages.transform": async (_input, output) => {
      const c = await ctx(output.messages[0]?.info.sessionID)
      if (!c) return
      output.messages.splice(0, output.messages.length, ...c.messages)
    },
    "chat.params": async (input, output) => {
      const c = await ctx(input.sessionID)
      if (!c) return
      output.options.parallelToolCalls = false
      output.options.promptCacheKey = c.conversationID
    },
  }
}
```

`/internal/ctx` 只在 runtime 私有网络内可访问。

### 消息转换

输入方向：

| OpenAI 输入 | Kilo MessageV2 |
|---|---|
| `system` / `developer` / `instructions` | 经 system.transform 注入，不进入 msgs |
| `user`（文本、图片） | user message：TextPart / FilePart |
| `assistant.content` + `tool_calls[]` | assistant message：TextPart + 每个调用一个 ToolPart（`callID` = 客户端 id，`tool` = 带前缀名，`input` = 解析后的 arguments） |
| `tool`（`tool_call_id`, `content`） | 回填对应 ToolPart 的 `state: {status: "completed", output}` |
| Responses `previous_response_id` | control API 自行保存历史，按 id 还原完整 messages |

输出方向：

| Kilo 事件 | OpenAI 输出 |
|---|---|
| text part delta | Chat：`delta.content`；Responses：`response.output_text.delta` |
| tool part（pending/running，input 完整） | Chat：`delta.tool_calls`；Responses：`function_call` item |
| assistant message 完成 | `finish_reason` / `response.completed`，附 usage |
| session error | 首字节前返回 HTTP 错误；流开始后发送错误事件并关闭 |

工具名映射：MCP 工具名为 `sanitize(server) + "_" + sanitize(name)`，输出时必须通过映射表还原客户端原始名称，不能靠字符串截取。注意前缀会占用 OpenAI 工具名 64 字符上限。

### 限制

- 并行工具调用：Kilo 收到工具调用即执行，所有工具返回后该步才结束，难以判断一轮内的调用总数。阶段 1.5 用 `parallelToolCalls=false` 规避，后续可通过 MCP 挂起 + 去抖支持。
- `tool_choice`：仅支持 `auto`。Kilo 只在 structured output 时设置 `toolChoice`，`required` 或指定工具无法透传。`strict` 同样不透传。
- 推理上下文：每轮新 session，上一轮 encrypted reasoning 不会延续，质量略受影响。
- prompt cache：必须用 `promptCacheKey` 固定为会话 ID，否则每轮 cache miss，增加额度消耗。
- 版本依赖：两个 hook 均为 `experimental.`，必须锁定 Kilo 版本，升级前回归测试。

### 备选：有状态挂起

MCP `tools/call` 保持打开，直到客户端下一次请求携带结果再返回，Kilo loop 继续执行。优点是保留推理上下文；缺点是需要 sticky 路由、超时清理，客户端改写历史时失效。阶段 1.5 不采用。

### 待 PoC 验证

PoC 结果（`poc/`，Kilo 7.8.18，gpt-6.1-terra，2026-10-28）：

- [x] 手工构造的 MessageV2 info 能通过 `toModelMessages`，历史中的 tool call/result 被模型正确使用。
- [x] tools/call 挂起到 turn 结束再中止 session，不产生额外 LLM 调用。
- [x] 替换 system prompt 后，Codex backend 接受任意 `instructions`。
- [ ] `chat.params` 的 `parallelToolCalls` / `promptCacheKey` 透传未单独验证。
- [x] `POST /mcp` 注册后工具在本次 prompt 中立即可见。
- [x] 插件改写后模型只看到客户端工具，内置工具不可见。

PoC 新发现：

- 上游额度耗尽时 Kilo 静默退避重试（`session.status` 为 `retry`），control API 必须对额度类错误立即返回 429。
- 上游过载等临时错误同样表现为 `retry`，应允许少量重试。
- 断开的 MCP server 以 `disabled` 状态残留，需要定期重启 runtime 或改为固定 MCP server。
- 容器内需要显式配置出网代理，否则流式响应可能被中断。
- 创建 session 时必须传 `title`，否则 Kilo 会额外发起一次标题生成调用。

原待验证项：
- 手工构造的 MessageV2 info（providerID、modelID、time 等）能否通过 `toModelMessages`。
- abort session 时 MCP `tools/call` 能否干净结束，不产生额外 LLM 调用。
- 替换 system prompt 后，Codex backend 是否接受任意 `instructions`。
- `chat.params` 的 `options` 是否透传到 openai provider 的 `parallelToolCalls` 和 `promptCacheKey`。
- `POST /mcp` 注册后工具是否在下一次 prompt 中立即可见。
- 插件改写后 Kilo 是否仍注入额外上下文（memory、editor context、AGENTS.md instructions）。

### 验收标准

- 一次完整往返：请求带 `tools` -> 返回 `tool_calls` -> 第二次请求带 tool 结果 -> 返回最终文本。
- 返回的工具名、`call_id`、arguments 与客户端定义一致。
- 模型看不到也调用不到任何 Kilo 内置工具。
- 每个客户端请求最多一次上游 LLM 调用。
- 请求结束后 MCP server 和 session 均已清理。

## 认证和状态

第一阶段使用单个预置 OAuth 状态目录验证，不在控制 API 中实现完整 OAuth 登录页面。

要求：

- OAuth 状态只挂载到单个 runtime
- runtime 使用独立 HOME
- refresh token 不写入请求日志
- 容器重启后验证认证状态是否仍可用
- 认证缺失时 health 返回不可用原因，但不泄露 token 内容

后续面板导入时再增加加密 credential store 和安全注入流程。

## 健康检查

分为三层：

1. 容器层：容器运行、进程存在、端口可连接。
2. Kilo 层：headless server 返回健康状态，session API 可访问。
3. 上游层：使用最小测试请求确认 OAuth 和 Codex backend 可用。

上游探测默认关闭，避免测试请求消耗账号额度。

## 错误处理

第一阶段至少区分：

- runtime 未启动：`503 runtime_unavailable`
- runtime 未认证：`401 runtime_unauthorized`
- 请求格式错误：`400 invalid_request`
- Kilo session 错误：`502 runtime_protocol_error`
- 上游认证失败：`401 upstream_auth_failed`
- 上游限流：`429 upstream_rate_limited`
- 上游连接失败：`502 upstream_connection_failed`
- 流中断：`502 upstream_stream_interrupted`

不得把 token、refresh token、完整上游错误 body 或完整 prompt 写入日志。

## 安全边界

- runtime 端口绑定 loopback 或私有 Docker network。
- 不允许客户端自定义 upstream URL。
- 不转发客户端提供的 Authorization 到 ChatGPT backend。
- 由 Kilo runtime 自己管理 OAuth Authorization。
- 通过 session permission 禁用全部 Kilo 内置工具（bash、edit、read、webfetch 等），防止客户端 prompt 在容器内执行命令。
- 限制请求体大小。
- 对日志中的 prompt 做截断或 hash。
- 测试账号和生产账号分离。

## 分阶段实施

### 阶段 1：单容器验证

- Dockerfile/compose
- Kilo headless server 启动
- runtime health probe
- 单个预置 OAuth HOME
- `/v1/responses` 文本请求
- Kilo session 转发
- SSE 转换
- 脱敏日志

### 阶段 1.5：工具调用桥接

- kilo2api-bridge 插件
- control API 内置 MCP endpoint
- `/v1/chat/completions` 与 `/v1/responses` 工具调用转换
- 历史注入与工具名映射
- 一次完整 function call 往返

### 阶段 2：认证导入

- 面板导入 OAuth 信息
- 加密存储
- runtime 注入和刷新
- 认证状态检测

### 阶段 3：多 runtime

- 多账号容器
- sticky session
- 基础轮询
- cooldown 和 failover

### 阶段 4：vm2api 调度能力

- 账号池
- 队列
- 配额门禁
- 熔断
- 用量探测
- Docker/远程节点

## 验证结论

只有在阶段 1 成功后，才引入 vm2api 的调度系统。第一阶段的关键不是并发，而是确认以下链路真实可用：

```text
OAuth state
  -> Docker Kilo runtime
  -> kilo serve
  -> Kilo session API
  -> ChatGPT Codex
  -> SSE
  -> /v1/responses
```
