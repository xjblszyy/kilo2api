# kilo2api PoC：Kilo runtime 工具调用桥接

验证链路：外部 OpenAI 客户端（API key）→ control API → Docker 中的 `kilo serve` → ChatGPT/Codex backend，覆盖 `/v1/chat/completions` 与 `/v1/responses` 的客户端工具调用。设计见 `../docs/kilo-runtime-validation-design.md`「工具调用桥接」。

## 当前网关接口

Node.js 24，SQLite 使用 Node 内置模块；`proxy-chain` 用于认证代理桥接。先执行 `npm ci`。`npm test` 运行无需账号的协议、HTTP、压缩、登录和生命周期测试。

| 接口 | 鉴权 | 用途 |
|---|---|---|
| `GET /health` | 无 | Kilo runtime 可达性，不代表账号或模型调用成功 |
| `GET /v1/models` | 网关 API Key | 已配置 OpenAI provider 的模型目录，不保证每个模型都有账号权限 |
| `POST /v1/chat/completions` | 网关 API Key | Chat JSON / SSE、客户端 function tools |
| `POST /v1/responses` | 网关 API Key | Responses JSON / SSE、工具回填与 `previous_response_id` |
| `POST /v1/responses/compact` | 网关 API Key | 生成本网关可回填的加密摘要，不支持 SSE |
| `GET /admin/auth/methods` | 独立 Admin Key | 查看 Kilo 的 OpenAI 登录方式及原始索引 |
| `POST /admin/auth/login` | 独立 Admin Key | 开始 ChatGPT headless/device OAuth |
| `GET /admin/auth/status` | 独立 Admin Key | 查询当前授权任务，不返回 token 或验证码 |
| `GET /admin/account` | 独立 Admin Key | 查询配置状态和模型目录，不返回凭据 |

公网部署必须在反向代理配置 HTTPS；runtime 的 Basic Auth 端口和内部控制接口不应直接对公网开放。Admin Key、Internal Token、Public API Key 必须不同。直接启动 server 时，未显式配置的 Admin Key 和压缩密钥会从 Internal Token 按不同用途 HMAC 派生。实际管理密钥写入本地 `control-data/admin-key`（权限 0600），不会通过 HTTP 返回。默认仅监听宿主机 loopback。

## 多账号控制台

入口：`http://127.0.0.1:8790/console/`。用 `control-data/admin-key` 中的管理密钥登录，浏览器仅在当前标签页的 sessionStorage 保存。现有 API Key 仍然只用于 `/v1`。

- 总览、账号、代理、调用记录/审计及接入设置均读取真实后端数据，没有预置演示账号或假额度。
- 左侧“模型列表”展示完整目录。保存勾选项后成为所有账号共享的白名单，同时过滤 `/v1/models` 并在 Chat、Responses、compact 和模型验证入口强制校验。未配置白名单时默认全部放行；显式空数组禁用全部模型，不会恢复为全选。禁用当前默认模型会自动选择第一个启用项，并一起回写 `.env`；重启读取时也保持有效默认值。
- 添加账号可创建独立 Kilo Docker runtime，并生成 headless/device 授权链接。设备码由用户在 OpenAI 页面输入；手动查询授权进度。默认最多同时运行 8 个新账号 runtime，可在设置页修改。
- 支持导入 Kilo `openai` OAuth 对象、Codex `tokens` 对象以及账号数组；按 workspace 身份去重。导入仅表示格式接收，不表示在线认证或刷新已验证。
- 支持批量导入 HTTP/HTTPS/SOCKS5 代理 URL 或 `host:port:user:password`。代理密码在数据库加密、列表脱敏；绑定账号后经带随机认证的 HTTP 桥接供容器使用。不绑定代理的新增账号使用直连。原服务的部署出口单独展示为代理记录。
- 额度查询读取 Codex 后端实际窗口、重置时间和重置卡，不是 ChatGPT 全产品统一额度，也不是 Kilo 余额。私有接口可能变化或返回 403；未知保持未知，不填零。
- 积分操作是账号个人 credits 开关；重置操作会消耗已有重置权益。必须二次确认、持久化 requestId，并记录审计。模糊响应标记 `unknown`，阻止新请求 ID 再次消耗；只有在官方页面人工核实后才能在调用记录中解除本地保护锁。
- OAuth 刷新仍由各自 Kilo 独占。若只读额度查询提示 token 待刷新，可显式点击“模型验证”，发起一次小型实际模型请求，然后重新查询额度；这会消耗少量模型额度。模型验证可绕过过期的本地额度缓存，但不能绕过上游限制。
- 模型验证支持从真实目录选择或手动输入模型 ID、编辑默认 `hi` 的测试内容；结果显示完整文本、服务端总耗时、首个文本片段耗时、往返耗时和 runtime 上报的 Token 用量。截断或中断不会显示为验证成功。
- 账号列表提供“查询额度”，展示实际剩余重置次数、窗口重置倒计时、重置权益到期时间及积分余额。积分余额独立于 credits 使用开关；缺失字段显示未知。调用记录显示账号名称，删除后保留名称快照。
- 删除新账号会取消遗留的设备授权并清理对应 runtime；仍然拒绝删除有活跃推理的账号，不会自动终止真实请求。
- 设置页默认读取环境配置，支持编辑默认模型、并发数、超时、压缩阈值/保留消息数、运行容器上限和导入上限。保存仅原子回写 `.env` 的对应字段并用于后续请求；已有请求、其他配置及密钥不受影响。Base URL 为监听地址派生值，监听端口和密钥仍由部署管理。
- 并发数是所有账号共享的模型生成上限，包含对外对话、压缩摘要和管理页模型验证，不是每账号各一份；额度查询不计入模型并发。设置页默认掩码回显业务 API Key，显式“显示/复制”才通过 Admin Key 鉴权接口返回完整值；该接口禁止缓存且审计不记录密钥本身，完整值不写入浏览器存储。
- 外部请求可用 `X-Kilo-Account-Id` 指定账号。Responses 的 `previous_response_id`、网关生成的工具调用和 `prompt_cache_key` 维护账号绑定；冲突时拒绝，不悄悄换号。普通无标识的独立新请求按活跃数和最近使用选择账号。
- 原单账号 runtime 作为兼容账号展示，可禁用调度、验证和查询额度；其代理/启停由部署配置管理，不能从 UI 删除或重新授权。添加新账号可使用完整隔离管理流程。

元数据保存在 `control-data/control.sqlite`，代理及待导入凭据采用 AES-GCM 加密；默认密钥从 Internal Token 独立派生，可用 `KILO2API_CONTROL_KEY` 显式设置。不要随意更换该密钥。导入凭据首次写入账号 runtime 后清除数据库中的初始副本，后续刷新以 runtime 文件为准。`control-data/runtimes/<id>/auth.json` 是 Kilo 必需的明文凭据文件，目录 0700 / 文件 0600；应将整个数据目录和原始密钥安全备份，必要时使用磁盘加密。数据库备份不等于完整凭据备份。

浏览器测试：`npm run test:ui`；默认读取本地管理密钥，实际访问控制台，但对重置消耗请求做浏览器内拦截，不使用真实权益。隔离 Docker 测试：设置 `KILO2API_TEST_URL` 与 `KILO2API_TEST_ADMIN_FILE` 后执行 `npm run test:control`，只创建/删除无凭据的临时账号，不能对正在使用的账号执行。

### 登录自己的 ChatGPT 账号

不必复制已有 CLI 的凭据。使用 `.env.example` 的字段配置自己的独立密钥；不要直接使用示例占位值。保留 `runtime-data/kilo` 挂载目录，供 Kilo 自行保存及刷新 OAuth 凭据。

```bash
# runtime 和 control API 启动后，向管理接口发起登录。
curl http://127.0.0.1:8790/admin/auth/login \
  -H "Authorization: Bearer $KILO2API_ADMIN_KEY" \
  -H 'Content-Type: application/json' -d '{}'

# 在返回的 OpenAI url 页面输入 instructions 中的验证码，然后查询状态。
curl http://127.0.0.1:8790/admin/auth/status \
  -H "Authorization: Bearer $KILO2API_ADMIN_KEY"
```

返回 `202` 后网关只启动一次 Kilo callback 请求，最多等待十分钟。验证码输入在 OpenAI 页面，不提交给网关 callback。登录过程中推理返回 `409`；有活跃推理时不能开始登录。授权失败或超时后，状态为 `restart_required`，需重启 runtime 和网关再授权，避免 Kilo 未结束的 device 轮询与新任务竞争。不要在授权进行中单独重启网关。

OAuth token 不经公网 API 返回。刷新由单个 Kilo runtime 管理；不要将同一账号认证目录同时交给多个独立 runtime 刷新。`/admin/account` 的 `configured` 仅表示 provider 已加载，`verified:false` 明确表示没有代替用户发起真实模型调用。

### 客户端配置

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8790/v1", api_key="your-gateway-key")
result = client.responses.create(
    model="gpt-6.1-terra",
    input="用一句话介绍自己",
    parallel_tool_calls=False,
)
print(result.output_text)
```

工具由客户端执行，网关只返回调用和接收执行结果，不执行客户端代码。Kilo 内置工具仍默认 deny。`reasoning.effort` / Chat `reasoning_effort`、`max_output_tokens` / Chat `max_completion_tokens` 会转发给 Kilo；最终模型是否接受这些选项由上游决定。

### 上下文压缩与状态

设置固定的 `KILO2API_COMPACTION_KEY`（至少 32 字节）才能使用 compact；缺失时接口返回 `503`。输出为 `response.compaction`，其 `output` 包含 `type:compaction` 和 `encrypted_content`，后续可与新消息一起作为 Responses `input` 回填。同一密钥可跨网关重启恢复压缩项；密钥轮换后旧项不可用。

这是 AES-GCM 密封的本地摘要协议，不是 OpenAI 原生加密状态，不能交给官方服务或其他网关解密；外来、损坏状态会报错，不会静默丢弃。摘要必须得到明确正常结束且无工具调用，失败或截断不会返回成功压缩项。摘要可能有损，并额外消耗一次模型调用和账号额度。

自动压缩由 `KILO2API_COMPACTION_THRESHOLD_TOKENS` 开启，默认 `0` 关闭。阈值使用每个序列化 UTF-8 字节按一个 token 加固定开销的保守估算，不是精确 tokenizer；需按模型和负载调节。只摘要旧的已完成历史，保留近期消息及工具链；保留内容或摘要本身仍超限时明确报错，不截断。Kilo 内部自动压缩已在配置关闭，避免额外代理循环。

这里的 `0` 是本网关的关闭标记，并非 Kilo CLI 默认参数。Kilo 7.8.18 的 `compaction.auto` 省略时仍启用上下文上限安全压缩；`threshold_percent` 默认为未设置，配置有效百分比后才启用提前的经济阈值判断，并跳过正在继续的工具链。安全检查按模型 input/context 上限扣除输出或预留预算计算，不是固定消息条数；默认最多保留最近 2 轮，保留预算在 2,000-15,000 tokens 范围。原生普通 prune 需要显式 true，压缩后的清理则默认执行，除非 prune=false。当前网关按请求隔离 session、由插件注入外部完整历史，因此原生 auto/prune 均显式关闭，不能声称网关字节阈值与原生策略等价。未进行主动或显式压缩的长历史仍可能触达上游限制。

对应源码：[原生预算计算](https://github.com/Kilo-Org/kilocode/blob/v7.8.18/packages/opencode/src/session/overflow.ts)、[提前触发策略](https://github.com/Kilo-Org/kilocode/blob/v7.8.18/packages/opencode/src/kilocode/session/overflow.ts)、[摘要与保留策略](https://github.com/Kilo-Org/kilocode/blob/v7.8.18/packages/opencode/src/session/compaction.ts)。

`previous_response_id` 历史仅在本进程内保存，受 TTL、条数和总字节限制；重启或淘汰后返回未知 ID 错误。`store:false` 不保存当前响应。对于重启恢复，客户端应自行保存完整历史或使用固定密钥的 compact 项。

### 当前兼容边界

- `parallel_tool_calls:true` 明确返回 `400`，目前仅串行工具；工具参数在完整调用出现后发送，不是上游参数逐 token 透传。
- `tool_choice` 支持 `auto` / `none`；强制工具选择、strict schema、非 function 工具暂不支持。
- 仅支持文本内容；图片、音频、官方加密 reasoning、结构化输出和部分采样参数会明确拒绝。
- 不支持 Responses background、WebSocket、远端 response 检索/删除，也未证明与官方 Codex 客户端完全等价。
- 工具轮次在 Kilo step 完成前中止，usage 仍可能缺失/为 0；断开的 MCP 配置仍可能在 runtime 内残留为 disabled。
- 流式支持背压和客户端断连取消；事件订阅丢失时当前请求失败，不静默重连后伪造完整输出。

## 结构

```text
runtime/                 Kilo runtime 镜像
  Dockerfile             debian:bookworm-slim + Kilo linux 预编译二进制
  kilo.jsonc             默认 deny 全部内置工具；注册 gpt-6.1-terra
  plugin/kilo2api-bridge.js   替换 system / 历史，关闭并行工具调用
control/                 control API（Node 24，无依赖）
  server.mjs             路由、API key 鉴权、内部 token 鉴权、脱敏日志
  bridge.mjs             一次请求 = 一个 Kilo turn；事件翻译与清理
  mcp.mjs                按请求暴露客户端工具的 MCP endpoint
  openai.mjs             Chat Completions / Responses 协议转换
scripts/
  vendor-kilo.sh         下载 Kilo linux 二进制到 runtime/vendor
  start-control.sh       在宿主机启动 control API
  probe-runtime.sh       绕过 control API 直接探测 runtime
  e2e.mjs                端到端用例
runtime-data/kilo/       runtime 的 Kilo 数据目录（auth.json），不入库
.env                     密钥与端口，不入库
```

## 运行

```bash
# 1. 预置 OAuth 状态（来自本机已登录的 Kilo CLI）
mkdir -p runtime-data/kilo && cp ~/.local/share/kilo/auth.json runtime-data/kilo/

# 2. .env
cat > .env <<EOF
KILO_SERVER_PASSWORD=$(openssl rand -hex 16)
KILO2API_INTERNAL_TOKEN=$(openssl rand -hex 16)
KILO2API_API_KEY=sk-poc-$(openssl rand -hex 12)
PORT=8790
KILO2API_CONTROL_URL=http://host.docker.internal:8790
RUNTIME_HTTPS_PROXY=http://host.docker.internal:7897   # 宿主机代理，不需要可留空
EOF

# 3. 启动
scripts/vendor-kilo.sh
docker compose up -d --build
scripts/start-control.sh            # 另开终端；KILO2API_DEBUG=1 可打印事件时序

# 4. 验证
set -a; . ./.env; set +a
node scripts/e2e.mjs                # chat chat-stream responses responses-stream safety
```

## 历史验证结果（2026-10-28，Kilo 7.8.18，gpt-6.1-terra）

| 用例 | 结果 | 说明 |
|---|---|---|
| chat | PASS | tool_calls → tool 结果 → 最终回答 |
| chat-stream | PASS | `delta.tool_calls`、`finish_reason=tool_calls`、文本流式 |
| responses | PASS | `function_call` → `previous_response_id` + `function_call_output` |
| responses-stream | PASS | 完整 Responses 事件序列，客户端自带完整历史 |
| safety | PASS | 模型报告可用工具为 NONE，无法调用 bash |

另外确认：
- 每个客户端请求只产生一次上游 LLM 调用，拿到工具调用后 Kilo 不会继续下一步。
- `call_id` 为模型原生 id，往返一致。
- 客户端 system 完全替换 Kilo prompt（纯文本请求 prompt_tokens ≈ 373）。
- 请求结束后 session 已删除。

## 历史 PoC 问题记录

以下为原 PoC 记录，不等于当前代码已经重新通过真实上游验收。当前离线验证使用 `npm test`，真实上游验收使用 `scripts/e2e.mjs`，需要自行启动与本代码匹配的 runtime/control API。

- 断开的 MCP server 以 `disabled` 状态残留在 runtime 中，每个带工具的请求一条。
- 工具调用轮次 usage 为 0（turn 在 step 结束前被中止）。
- 原客户端中途断开无法及时中止的问题已补充 signal 与离线回归测试，仍需真实上游验证。
- 并行工具调用（`parallelToolCalls=false`）与 `promptCacheKey` 透传未单独验证。
- 容器重启后首个请求有约 10 秒初始化延迟；容器内访问 models.dev / npm 失败（不影响请求）。
- 容器直连 chatgpt.com 时流式响应会被掐断，需要走宿主机代理（`RUNTIME_HTTPS_PROXY`）。
- control API 状态（上下文、Responses 历史）只在内存中。
