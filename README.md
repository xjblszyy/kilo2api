# kilo2api：Kilo runtime 工具调用桥接

链路：外部 OpenAI 客户端（API key）→ control API → 每账号 Docker 中的 `kilo serve`（provider `kilo`）→ Kilo 网关 `ai-gateway.kilo.ai` → 该 Kilo 账号绑定的 ChatGPT 订阅（BYOK），覆盖 `/v1/chat/completions` 与 `/v1/responses` 的客户端工具调用。设计见 `docs/kilo-runtime-validation-design.md`「工具调用桥接」。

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
| `POST /admin/auth/login` | 独立 Admin Key | 开始 Kilo 设备授权（共享 runtime） |
| `GET /admin/auth/status` | 独立 Admin Key | 查询当前授权任务，不返回 token 或验证码 |
| `GET /admin/account` | 独立 Admin Key | 查询配置状态和模型目录，不返回凭据 |

公网部署必须在反向代理配置 HTTPS；runtime 的 Basic Auth 端口和内部控制接口不应直接对公网开放。Admin Key、Internal Token、Public API Key 必须不同。直接启动 server 时，未显式配置的 Admin Key 和压缩密钥会从 Internal Token 按不同用途 HMAC 派生。实际管理密钥写入本地 `control-data/admin-key`（权限 0600），不会通过 HTTP 返回。默认仅监听宿主机 loopback。

## 多账号控制台

入口：`http://127.0.0.1:8790/console/`。用 `control-data/admin-key` 中的管理密钥登录，浏览器仅在当前标签页的 sessionStorage 保存。现有 API Key 仍然只用于 `/v1`。

- 总览、账号、代理、调用记录/审计及接入设置均读取真实后端数据，没有预置演示账号或假额度。
- 左侧“模型列表”展示完整目录。保存勾选项后成为所有账号共享的白名单，同时过滤 `/v1/models` 并在 Chat、Responses、compact 和模型验证入口强制校验。未配置白名单时默认全部放行；显式空数组禁用全部模型，不会恢复为全选。禁用当前默认模型会自动选择第一个启用项，并一起回写 `.env`；重启读取时也保持有效默认值。
- **账号即 Kilo 账号。** 添加账号会创建独立 Kilo Docker runtime 并发起 Kilo 设备授权：控制台给出 `app.kilo.ai/device-auth?code=XXXX-XXXX` 链接（可复制），在 Kilo 页面核对设备码并批准，得到的 Kilo token 只保存在该账号的 runtime 目录。轮询用的设备码不会返回给页面。默认最多同时运行 8 个账号 runtime，可在设置页修改。
- **BYOK 绑定在 Kilo 官网完成。** 每个 Kilo 账号需在 <https://app.kilo.ai/byok> 用 “Sign in with ChatGPT” 绑定 ChatGPT 订阅（CLI 没有对应入口）。之后 Kilo 网关对 `openai/*` 模型的 Responses 请求经该订阅提供，不扣 Kilo 余额。
- 也可导入 Kilo API Key：每行一个，或 `{"key": ...}`、Kilo `auth.json`（`{"kilo": {...}}`）及其数组；按 token 中的 `kiloUserId` 去重。导入只校验格式，不代表在线有效，导入后点“查询状态”确认。
- 支持批量导入 HTTP/HTTPS/SOCKS5 代理 URL 或 `host:port:user:password`。代理密码在数据库加密、列表脱敏；绑定账号后经带随机认证的 HTTP 桥接供容器使用。不绑定代理的新增账号使用直连。原服务的部署出口单独展示为代理记录。
- “查询状态”读取 Kilo 资料（邮箱）、Kilo 余额（`/api/profile/balance`）和带该账号 token 的网关模型目录；目录中被 Kilo 标记 `hasUserByokAvailable` 的 `openai/*` 模型即为可经 ChatGPT BYOK 提供的模型。授权完成后会自动查询一次。
- **防止误扣余额：** Kilo 网关没有“只走 BYOK”的开关，不符合条件的请求会静默改扣 Kilo 余额。因此调度会跳过最近一次查询显示“未绑定 BYOK”或请求模型不在其 BYOK 列表中的账号（指定账号时返回 `409 byok_unavailable`）；从未查询过的账号不受限制。模型目录只暴露 OpenAI 模型。ChatGPT 订阅自身用尽时，Kilo 原样返回 429，不会改扣余额。
- 原 ChatGPT 额度窗口、credits 开关和重置卡操作不适用于 Kilo 账号，已下线（接口返回 `410`）。
- 模型验证支持从真实目录选择或手动输入模型 ID、编辑默认 `hi` 的测试内容；结果显示完整文本、服务端总耗时、首个文本片段耗时、往返耗时和 runtime 上报的 Token 用量。截断或中断不会显示为验证成功。
- 账号列表展示 BYOK 绑定状态、可用模型数和 Kilo 余额；缺失字段显示未知。调用记录显示账号名称，删除后保留名称快照。
- 删除新账号会取消遗留的设备授权并清理对应 runtime；仍然拒绝删除有活跃推理的账号，不会自动终止真实请求。
- 设置页默认读取环境配置，支持编辑默认模型、并发数、超时、压缩阈值/保留消息数、运行容器上限和导入上限。保存仅原子回写 `.env` 的对应字段并用于后续请求；已有请求、其他配置及密钥不受影响。Base URL 为监听地址派生值，监听端口和密钥仍由部署管理。
- 并发数是所有账号共享的模型生成上限，包含对外对话、压缩摘要和管理页模型验证，不是每账号各一份；额度查询不计入模型并发。设置页默认掩码回显业务 API Key，显式“显示/复制”才通过 Admin Key 鉴权接口返回完整值；该接口禁止缓存且审计不记录密钥本身，完整值不写入浏览器存储。
- 外部请求可用 `X-Kilo-Account-Id` 指定账号。Responses 的 `previous_response_id`、网关生成的工具调用和 `prompt_cache_key` 维护账号绑定；冲突时拒绝，不悄悄换号。普通无标识的独立新请求按活跃数和最近使用选择账号。
- 共享 runtime（compose 中的 `kilo2api-runtime`）提供模型目录和健康检查，并作为兼容账号展示。它只有在 `runtime-data/kilo/auth.json` 含 `kilo` 凭据时才作为账号显示并参与调度；否则在控制台隐藏（列表、总览、按 ID 访问均不可见），只负责模型目录和健康检查。

元数据保存在 `control-data/control.sqlite`，代理及待导入凭据采用 AES-GCM 加密；默认密钥从 Internal Token 独立派生，可用 `KILO2API_CONTROL_KEY` 显式设置。不要随意更换该密钥。导入凭据首次写入账号 runtime 后清除数据库中的初始副本，后续刷新以 runtime 文件为准。`control-data/runtimes/<id>/auth.json` 是 Kilo 必需的明文凭据文件，目录 0700 / 文件 0600；应将整个数据目录和原始密钥安全备份，必要时使用磁盘加密。数据库备份不等于完整凭据备份。

浏览器测试：`npm run test:ui`；默认读取本地管理密钥，实际访问控制台，对状态查询等请求做浏览器内拦截。隔离 Docker 测试：设置 `KILO2API_TEST_URL` 与 `KILO2API_TEST_ADMIN_FILE` 后执行 `npm run test:control`，只创建/删除无凭据的临时账号，不能对正在使用的账号执行。

### 授权说明

推荐在控制台“添加账号”中完成 Kilo 设备授权。返回 `202` 后网关只启动一次 Kilo callback 轮询，最多等待十分钟；批准在 Kilo 页面完成，不提交给网关。授权失败或超时后状态为 `restart_required`，需停止并重启该账号 runtime 后再授权，避免未结束的轮询与新任务竞争。

Kilo token 不经公网 API 返回，有效期约 5 年，没有刷新流程；撤销后“查询状态”会显示 Key 无效。不要将同一账号认证目录同时交给多个独立 runtime。`/admin/account` 的 `configured` 仅表示 provider 已加载，`verified:false` 表示没有代替用户发起真实模型调用。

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

自动压缩由 `KILO2API_COMPACTION_THRESHOLD_TOKENS` 控制，默认 `800000`（设有压缩密钥时；`0` 关闭）。该值按字节估算，约相当于 20 万～40 万真实 tokens，远早于 Kilo 原生在约 102 万 tokens（105 万上下文减 3.2 万预留输出）才触发的兜底压缩，用于控制每次重发的历史长度和 ChatGPT 套餐消耗。阈值使用每个序列化 UTF-8 字节按一个 token 加固定开销的保守估算，不是精确 tokenizer；需按模型和负载调节。只摘要旧的已完成历史，保留近期消息及工具链；保留内容或摘要本身仍超限时明确报错，不截断。Kilo 内部自动压缩已在配置关闭，避免额外代理循环。

这里的 `0` 是本网关的关闭标记，并非 Kilo CLI 默认参数。Kilo 7.8.18 的 `compaction.auto` 省略时仍启用上下文上限安全压缩；`threshold_percent` 默认为未设置，配置有效百分比后才启用提前的经济阈值判断，并跳过正在继续的工具链。安全检查按模型 input/context 上限扣除输出或预留预算计算，不是固定消息条数；默认最多保留最近 2 轮，保留预算在 2,000-15,000 tokens 范围。原生普通 prune 需要显式 true，压缩后的清理则默认执行，除非 prune=false。当前网关按请求隔离 session、由插件注入外部完整历史，因此原生 auto/prune 均显式关闭，不能声称网关字节阈值与原生策略等价。未进行主动或显式压缩的长历史仍可能触达上游限制。

对应源码：[原生预算计算](https://github.com/Kilo-Org/kilocode/blob/v7.8.18/packages/opencode/src/session/overflow.ts)、[提前触发策略](https://github.com/Kilo-Org/kilocode/blob/v7.8.18/packages/opencode/src/kilocode/session/overflow.ts)、[摘要与保留策略](https://github.com/Kilo-Org/kilocode/blob/v7.8.18/packages/opencode/src/session/compaction.ts)。

`previous_response_id` 历史仅在本进程内保存，受 TTL、条数和总字节限制；重启或淘汰后返回未知 ID 错误。`store:false` 不保存当前响应。对于重启恢复，客户端应自行保存完整历史或使用固定密钥的 compact 项。

### 当前兼容边界

- 并行工具调用：`parallel_tool_calls` 未设或为 `true` 时，模型可在一轮中发起多个工具调用，全部一次性返回给客户端；设为 `false` 则每轮最多一个。实现上 MCP 立即返回占位结果让模型这一步正常结束（因此工具轮次也有真实 token 用量），桥接插件拒绝 Kilo 随后的续写步骤，占位结果不会被模型看到；工具参数在完整调用出现后发送，不是上游参数逐 token 透传。
- 工具：支持 function 工具，以及 Codex 风格的 `additional_tools` 输入项、`namespace` 分组和 freeform `custom` 工具（如 `exec`、`apply_patch`）。custom 工具对模型表现为带单个字符串参数 `input` 的函数，返回时还原为 `custom_tool_call`；命名空间工具返回时带回 `namespace`。`tool_choice` 的 `required` 或指定函数按 `auto` 处理；`strict` 被忽略（schema 仍下发）。web_search 等托管工具无法在 runtime 执行，会被跳过；输入中的加密 `reasoning` 和托管工具记录也会被忽略。
- 支持文本和图片内容：用户消息与工具结果中的图片（Responses `input_image`、Chat `image_url`，base64 data URL 或 http(s) 链接）以 Kilo 文件附件传给模型；文件附件（Responses `input_file`、Chat `file`，需内联 base64 `file_data`）：文本类文件直接展开为文本，PDF 和图片作为附件传给模型；不支持 `file_id` / `file_url` 引用和音频。请求体上限默认 32MB（`KILO2API_MAX_BODY_BYTES`）。音频、官方加密 reasoning、部分采样参数会明确拒绝。结构化输出（Responses `text.format` / Chat `response_format` 的 `json_schema`、`json_object`）以系统指令模拟：要求模型只输出符合 schema 的原始 JSON，尽力而为，不提供 OpenAI 原生的严格保证。
- 不支持 Responses background、WebSocket、远端 response 检索/删除，也未证明与官方 Codex 客户端完全等价。
断开的 MCP 配置仍可能在 runtime 内残留为 disabled。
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
ui/                      管理控制台静态页面
scripts/
  init-env.sh            生成带随机密钥的 .env
  vendor-kilo.sh         下载 Kilo linux 二进制到 runtime/vendor
  start-control.sh       在宿主机启动 control API
  probe-runtime.sh       绕过 control API 直接探测 runtime
  e2e.mjs                端到端用例
runtime-data/kilo/       runtime 的 Kilo 数据目录（auth.json），不入库
.env                     密钥与端口，不入库
control-data/            控制面数据库、管理密钥、各账号 runtime 凭据，不入库
Makefile                 部署与运维命令
```

## 部署（Makefile）

依赖：Node.js ≥ 24、npm、Docker（含 compose 插件）、openssl。`make help` 查看全部命令。

```bash
git clone git@github.com:xjblszyy/kilo2api.git && cd kilo2api
make setup     # 检查环境；生成带随机密钥的 .env；npm ci；下载 Kilo 二进制；构建 kilo2api-runtime:latest
make up        # 启动共享 runtime 容器 + 后台启动 control API（pid/日志在 .run/）
make status    # 进程与容器状态；make logs 跟踪日志；make health 检查 runtime 连通
```

**容器方式（可选）：** `make container-up` 会把 control API 也作为容器运行（`deploy/control/Dockerfile`）。它使用 host 网络，挂载 `/var/run/docker.sock` 来创建账号 runtime，并把仓库按宿主机原路径挂载，保证账号目录的 bind mount 能被宿主机 Docker 正确解析。更新用 `make container-deploy`，日志用 `make container-logs`。宿主机不需要安装 Node。注意：挂载 Docker socket 等同授予该容器宿主机 root 权限。两种方式二选一，不要和 `make start` 或 systemd 同时运行。

更新代码：`make deploy`（`git pull --ff-only` → `npm ci` → 重建镜像 → 重启）。需要开机自启时执行 `make install-systemd`，之后改用 `sudo systemctl restart kilo2api` / `journalctl -u kilo2api -f`，不要再混用 `make start/stop`。

管理密钥写在 `control-data/admin-key`。`control-data/`、`runtime-data/` 和 `.env` 是全部运行状态（含凭据），不入库，迁移或备份时要一起处理。

**Linux 服务器注意：**

- runtime 容器通过 `host.docker.internal` 回调 control API。Linux 上它会解析为 docker0 网关（通常 `172.17.0.1`），所以 `make env` 在 Linux 下会把 `HOST` 设为该地址，而不是 `127.0.0.1`。此时控制台地址为 `http://172.17.0.1:8790/console/`，外部访问请用 SSH 隧道或 HTTPS 反向代理。
- 启用了 ufw/firewalld 时，需放行 Docker 网段访问宿主机 8790 端口，以及账号代理桥接使用的随机端口，例如 `ufw allow from 172.16.0.0/12`。
- 服务器能直连 chatgpt.com 时 `RUNTIME_HTTPS_PROXY` 留空，否则填写出口代理。
- 共享 runtime（兼容账号）需要 `runtime-data/kilo/auth.json`。未预置时它会自动禁用调度，直接用「添加账号」做 Kilo 设备授权即可。

### 手动运行（开发调试）

```bash
scripts/init-env.sh                 # 或手动按 .env.example 填写
scripts/vendor-kilo.sh
docker compose up -d --build
scripts/start-control.sh            # 前台运行；KILO2API_DEBUG=1 可打印事件时序

# 真实上游端到端验证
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
