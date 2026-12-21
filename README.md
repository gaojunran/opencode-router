# opencode-router

一个以 OpenCode 插件为核心、可选附带 OpenChamber 面板和企微渠道适配器的 **worker-first IM Router**。

项目只实现一种工作模式：**worker session 先存在，router session 后挂载**。用户在正在使用的 worker session 里执行 `/router-attach <chat>`，插件会创建一个隐藏归档的 `router` agent session，并把 `群聊 ↔ router ↔ worker` 绑定起来。之后群聊消息进入 router，由 router 作为 IM 边界层决定回复、忽略或转发给 worker；worker 始终是普通 coding session，不感知 IM，也不需要调用任何 router 专用工具。

当前内置的渠道适配器是 **企业微信智能机器人长连接**（`channels/wecom`），支持读取文本/图文混排/语音转文字/图片/文件消息及其引用内容、发送 Markdown 消息、发送文件。

> 旧的 router-first 多 worker 模式（`router_dispatch` / `tasks`）已经删除。

## 工作流

```
群聊消息
  └─> router session（IM 边界层）
        ├─ 直接回复 / 忽略
        └─ router_forward_to_worker(text)
              └─> worker session（普通 coding session）
                    └─ 正常 assistant 回复
                          └─ 插件捕获该轮最终回复
                                └─> synthetic 注入 router: [worker reply] ...
                                      └─> router 整理/总结后的最终文本
                                            └─> outbox (router_reply)
                                                  └─> 渠道适配器发送到群聊
```

- Worker 看到的模型工具列表里没有 `router_forward_to_worker` / `router_send_file`（由 `session.hook("context")` 按 session 移除）。
- Router session 只有 `router_forward_to_worker` 和 `router_send_file` 两个工具：session permissions 为 deny `*` + allow 这两个工具，`execute.before` hook 再做一层拦截。
- Router 与 worker 之间没有直接的模型到模型通道，插件是消息总线和控制面。

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `opencode-plugin/src/index.ts` | OpenCode 插件核心：`router` agent 注册、工具、slash commands、hooks、RPC、事件循环、SQLite 访问 |
| `shared/` | 共享类型、metadata 约定、SQLite schema 与读写函数 |
| `openchamber-extension/panel/` | OpenChamber 右侧面板（SolidJS 编译为 IIFE） |
| `openchamber-extension/service/` | OpenChamber host 进程内的只读 HTTP service，读取 SQLite 并返回 `/bindings` |
| `openchamber-extension/plugin/` | 随扩展分发的插件构建产物与 package 元数据 |
| `channels/wecom/` | 企业微信智能机器人长连接适配器库（由插件内嵌启动；WebSocket 客户端、消息格式化、outbox 投递） |
| `opencode-plugin/dist/` | 独立插件构建产物 |
| `tests/` | Bun 测试：数据库/迁移、扩展 service、插件运行时（mock ctx）、企微适配器 |
| `docs/` | Phase 0–3 的实机验证记录 |

## 安装与使用

### 1. 构建

```bash
bun install
bun run build
bun run typecheck
bun test tests
```

构建会生成：

- `opencode-plugin/dist/index.js`
- `openchamber-extension/plugin/index.js`
- `openchamber-extension/service/main.js`
- `openchamber-extension/panel/main.js`

企微适配器代码会被打包进插件产物，不需要单独构建或启动进程。

### 2. 在 OpenCode 中启用插件

在 OpenCode 配置（例如 `~/.config/opencode/opencode.json`）的 `plugins` 中加入构建后的插件目录或文件，例如：

```json
{
  "plugins": ["/path/to/opencode-router/openchamber-extension/plugin"]
}
```

插件启动后会注册：

- `router` agent：`mode: "primary"`、`hidden: true`，固定 system prompt 和 router 权限；
- 工具 `router_forward_to_worker`、`router_send_file`；
- slash commands `/router-attach`、`/router-detach`；
- RPC 服务 `opencode-router`；
- 事件订阅与 SQLite 数据库。

### 3. 在 worker 中绑定群聊

在任意已存在的 worker session（OpenChamber 或 OpenCode TUI 中均可）输入：

```text
/router-attach <chatId-or-name>
```

例如：

```text
/router-attach chat:test:3
```

插件会：

1. 校验 chat 和 worker 未被占用；
2. 创建 `agent: "router"` 的 router session，写入 `metadata.agentRouter`、router 权限，并继承 worker 的 model（如果 worker 已选择 model）；
3. 将 router session 归档（不出现在 sidebar 活跃列表，但保留在全局 session store 中，可从面板打开）；
4. 写入 `bindings` 表。

解除绑定：

```text
/router-detach
```

会删除 router session 与绑定，并清理该绑定未投递的 pending outbox 和 wakes；worker session 保留。

### 4. OpenChamber 面板（可选）

在 OpenChamber 中安装 `openchamber-extension` 目录，并授予 `sessions`、`service`、`opencodePlugin` 能力。右侧面板 **Router sessions** 会：

- 列出群聊名称、channel、目录、router session、worker session、待发送 outbox 数量与最近活跃时间；
- 点击一行通过 `host.openSession(routerSessionId)` 打开已归档的 router session；
- 支持 Refresh；加载中目录切换会由最新请求胜出，错误态会清空旧列表并展示错误信息。

### 5. 企业微信适配器（内嵌在插件中）

适配器源码位于 `channels/wecom`，但**随 OpenCode 插件一起打包并在插件 `setup` 时自动启动**，不需要单独进程，也不需要配置 OpenCode server 地址、密码或端口。适配器直接调用插件 runtime 的 handlers（`inboundMessage` / `handleCommand` / `drainOutbox` / `ackOutbox`），不经过 HTTP RPC。

使用企业微信智能机器人 **API 模式 + 长连接（WebSocket）**，不需要公网回调地址。

配置方式（二选一）：

- 环境变量：`WECOM_BOT_ID`、`WECOM_BOT_SECRET`；可选 `WECOM_WS_URL`、`WECOM_POLL_INTERVAL_MS`、`WECOM_HEARTBEAT_INTERVAL_MS`、`WECOM_REQUEST_TIMEOUT_MS`、`WECOM_BTW_DEFAULT`、`OPENCODE_ROUTER_WECOM_CONFIG`、`OPENCODE_ROUTER_WECOM_DEBUG=1`；
- 配置文件：默认读取 `~/.config/opencode-router/wecom.json`（或 `OPENCODE_ROUTER_WECOM_CONFIG` 指定的路径），格式参考 `channels/wecom/config.example.json`，字段为 `botId`、`secret`、`wsUrl`、`pollIntervalMs`、`heartbeatIntervalMs`、`requestTimeoutMs`、`btwDefault`。

`btwDefault` 默认 `false`。设为 `true` 后，当前绑定的群聊/单聊默认进入 **btw 模式**：普通消息不再交给 router/worker，而是直接按 `/btw <消息>` 的方式 fork worker 做旁支探索；发送 `/main` 可把当前会话切回主 worker 模式（该覆盖按 chat 持久化到 SQLite）。在 btw 模式下发送不带问题的 `/btw` 可切回默认 btw 模式。配置修改后需要重启 OpenCode server 生效。

未配置 `botId` / `secret` 时插件正常运行，不启动企微连接。配置后重启/加载 OpenCode 插件即可。

生命周期：

- OpenCode 的插件 `setup` 是按 location（目录）实例运行的，空闲 location 会在默认 60 分钟后被 OpenCode 回收（`location services evicted`），该实例的 cleanup 会执行。
- 企微适配器因此做成 **OpenCode server 进程级单例**（挂在 `globalThis` 上），不随某个 location 实例的 cleanup 停止；多个 location 加载同一插件时复用同一个 WebSocket 连接，不会重复连接企微。
- 适配器使用最新活跃插件实例的 `ctx.session` 调用（OpenCode 的 Session 服务是全局的，可按 sessionID 定位任意 location 的 session）；location 被回收后适配器保持在线，收到新群消息时会重新唤醒对应 session/location。
- 适配器只在 OpenCode server 进程退出时随进程结束；插件重载会复用已有连接，修改企微配置后需要重启 OpenCode server。

适配器职责：

- 连接 `wss://openws.work.weixin.qq.com`（可用 `wsUrl` 覆盖），发送 `aibot_subscribe` 认证，30 秒心跳，断线指数退避重连；
- 接收 `aibot_msg_callback`：群聊使用 `chatid`，单聊使用 `from.userid` 作为 `chatId`；以 `/attach`、`/detach`、`/status`、`/btw`、`/main`、`/help` 开头的消息（群聊中可带前置 `@机器人` 提及，如 `@junran 的小助手 /attach ses_xxx`）会先剥离提及，再交给插件 runtime 的 `handleCommand`，直接以 Markdown 回复；其他消息文本（含引用内容）交给 `inboundMessage`；`msgid` 作为幂等 `messageId`；
- 读取消息类型：文本、图文混排（文本 + 图片占位）、语音转文字、图片/文件/视频占位；引用支持 `text` / `mixed` / `voice` / `image` / `file` / `video`；
- 轮询插件 runtime 的 `drainOutbox`：`router_reply` 通过 `aibot_send_msg` 发送 Markdown 消息（超过 20KB 按 UTF-8 自动分段）；`router_failed` 发送错误 Markdown；`file` 读取文件、三步分片上传临时素材并发送 `file` 消息；发送成功后 `ackOutbox`；
- 失败处理：网络/上传等临时错误不 ack，下次轮询重试；文件不存在/为空/超限等永久错误发送错误提示后 ack。

双向绑定：

- **OpenCode 侧**：在 worker session 中执行 `/router-attach <企微chatid>`；
- **企微侧**：在群聊/单聊中发送 `/attach <sessionId>`（例如 `/attach ses_xxx`），插件会为这个 worker session 创建隐藏归档的 router session 并建立同样的绑定；
- 企微侧还支持：
  - `/detach`：解除当前会话绑定，删除 router session，保留 worker session；
  - `/status`：查看当前绑定的 worker session、router session、目录、当前模式和待发送 outbox 数量；
  - `/btw <question>`：即时 fork 当前绑定的 worker，把问题发给 fork 而不是主 worker；fork 继承 worker 的历史，适合做只读探索等不影响项目进度的旁支问题；fork 完成后自动删除，答案通过 router 整理后发回群聊；当 `btwDefault=true` 时，`/btw` 不带问题可切回默认 btw 模式；
  - `/main`：切回主 worker 模式，后续普通消息重新交给 router/worker（当 `btwDefault=true` 时用于退出默认 btw 模式）；
  - `/help`：显示命令帮助。

企微侧斜杠命令不会进入 router 模型，而是由适配器识别后直接调用插件 runtime 处理并回复 Markdown。群聊的 `chatid` 可在插件日志中看到（`[opencode-router:wecom] message chat=...`）。

## RPC 接口

插件通过 `opencode-router` RPC 暴露控制面（供外部调用方/工具调用；内嵌企微适配器直接调用同一插件 runtime 的 handlers，OpenChamber service 只读 SQLite，均不经过 HTTP RPC）：

| 方法 | 输入 | 说明 |
| --- | --- | --- |
| `health` | `{}` | 返回插件版本、数据库路径、schema 版本、当前目录 |
| `inboundMessage` | `{ chatId, text, messageId? }` | 群消息进入绑定的 router session；`messageId` 会转换为确定性的 `msg_im_<hash>` 传给 `session.prompt`，重试同一 `messageId` 不会重复入队 |
| `handleCommand` | `{ chatId, text, messageId? }` | 处理企微侧斜杠命令 `/attach` / `/detach` / `/status` / `/btw` / `/main` / `/help`，返回 `{ ok, reply?, error? }` |
| `touch` | `{ chatId }` | 更新绑定最近活跃时间 |
| `listBindings` | `{}` | 列出绑定及 pending outbox 数量 |
| `unbind` | `{ bindingId? , chatId? }` | 解除绑定并移除 router session；优先 `bindingId`，否则使用 `chatId` |
| `listOutbox` | `{ status? }` | 查询 outbox（`pending` / `delivered`），包含 `router_reply`、`router_failed`、`file` 类型 |
| `drainOutbox` | `{ limit?, ack? }` | 读取 pending outbox；`ack: true` 会在事务中标记 delivered 并返回已更新行。推荐先 `ack: false` 读取，渠道发送成功后再调用 `ackOutbox`，避免发送失败丢消息 |
| `ackOutbox` | `{ id }` | 将指定 outbox 标记为 delivered |

## 通信与事件机制

### Router → Worker / 文件

`router_forward_to_worker({ text })` 工具执行时：

1. 校验调用 session 是 router session 且存在绑定；
2. 调用 `ctx.session.prompt({ sessionID: workerSessionId, text })`；
3. 记录一次 pending forward，用于 worker 无文本结束时决定是否注入占位提示。

`router_send_file({ path, filename? })` 工具执行时：

1. 校验 router session 与绑定，解析并限制路径在 `binding.directory` 内；
2. 校验文件存在、非空、不超过 50MB；
3. 写入 outbox，`kind: "file"`，payload 含 `{ sessionID, chatId, path, filename, size }`，由渠道适配器上传并发送。

### Worker → Router

插件订阅 OpenCode 事件：

- `session.execution.started`
- `session.execution.succeeded` / `session.execution.failed` / `session.execution.interrupted`
- `session.step.started`
- `session.text.ended`
- `session.metadata.updated`
- `session.deleted`
- `session.moved`

每次 execution 结束时，插件通过 `ctx.session.context({ sessionID })` 读取会话消息，按 OpenCode 的 **idle 边界**选择该 execution 内每个 turn 的最后一条 completed、无 error 的 assistant 消息（中间工具调用叙述不会被当作最终回复）：

- Worker 成功：对每个有文本的最终回复调用 `ctx.session.synthetic({ sessionID: routerSessionId, text: "[worker reply]\n...", id: 确定性 msg id })`；
- Worker 成功但没有文本且此前有 router forward：注入 `[worker reply]\n(worker finished without a text reply)`；
- Worker 成功且没有文本、也没有 pending forward（例如手动 compaction 等控制类执行）：不唤醒 router；
- Worker 失败/中断：注入 `[worker failed]\n<error>` 或 `[worker interrupted]\n<reason>`；
- `/btw` fork（显式命令，或 `btwDefault=true` 且当前 chat 为 btw 模式时的普通入站消息）：创建并归档 fork 后向其 prompt 问题；fork execution 结束时同样按 idle 边界提取最终回复，注入 `[btw reply]\n...`（失败/中断为 `[btw failed]` / `[btw interrupted]`），随后删除 fork session；主 worker 不接收任何消息；
- Router 成功：每个有文本的最终回复写入 outbox，`kind: "router_reply"`，幂等键 `router_reply:<messageID>`，payload 含 `{ sessionID, messageID, text, chatId }`；没有文本的 turn 不产生群消息；
- Router 失败/中断：写入 `kind: "router_failed"` 的 outbox 记录（幂等键 `router_failed:<eventID>` / `router_interrupted:<eventID>`），payload 含 `{ sessionID, chatId, error }`；
- Router 发文件：`router_send_file` 写入 `kind: "file"` 的 outbox 记录，由渠道适配器上传并发送。

### 唤醒持久化与幂等

Worker 唤醒 router 的 synthetic 消息先写入 `wakes` 表（按 `idempotencyKey` 唯一），再调用 `session.synthetic` 并带上确定性 `id`。如果 synthetic 失败，wake 保持 pending，插件启动时以及每 15 秒重试一次；成功后标记 delivered。重复事件、重复调用和 detach/reattach 场景由 execution 的 bindingId 归属校验与幂等键共同防护。

### 事件循环

单个事件处理异常会被捕获并记录，不会终止整个订阅；订阅流异常或结束时以退避方式重连。插件卸载时通过 `AbortController` 取消订阅和重试定时器。

### 会话生命周期

- 删除 worker 或 router session（`session.deleted`）：清理绑定、pending outbox、wakes 和内存状态；worker 被删除时会尝试清理对应 router session；
- 会话移动（`session.moved`）：更新绑定中的目录信息；
- Detach/attach：清理执行状态和 role 缓存，旧 execution 的迟到事件不会归属到新绑定。

## 数据库

默认数据库路径：

```text
~/.local/share/opencode-router/router.db
```

解析顺序：

1. 环境变量 `OPENCODE_ROUTER_DB`（解析为绝对路径）；
2. `~/.local/share/opencode-router/config.json` 中的 `dbPath`；
3. 默认路径。

插件启动时会把实际使用的绝对路径写入 `config.json`，这样 OpenChamber host 启动只读 service 时即使没有继承 `OPENCODE_ROUTER_DB`，也能读取同一个数据库。

SQLite 使用 WAL；插件是唯一写者，OpenChamber service 以只读方式打开。Schema 版本为 3：

- `schema_version`：单行版本记录（新库使用 `id = 1` 约束）；
- `bindings`：`chat_id`、`router_session_id`、`worker_session_id` 唯一，保存目录、创建/更新时间等；
- `outbox`：待发送群消息，`idempotency_key` 唯一；
- `wakes`：待注入 router 的 synthetic 唤醒记录，`idempotency_key` 唯一；
- `chat_modes`：每个 `chat_id` 的模式覆盖（`normal` / `btw`）；未覆盖时使用配置 `btwDefault`；解绑时随 binding 一起清理。

迁移规则：

- 空库或缺失版本记录的旧表：按新库初始化/重建；
- v1 router-first 库：丢弃已删除的 `tasks` 和旧表，重建当前 schema；
- v2 库：原地 `CREATE TABLE IF NOT EXISTS` 补齐 `chat_modes` 并把版本更新为 3，保留已有 bindings/outbox/wakes；
- 数据库版本高于插件支持版本：抛出明确错误并保留原数据，不做破坏性删除；
- 迁移在 `BEGIN IMMEDIATE` 事务内完成，避免多进程并发打开时互相删表；
- `deleteBinding` 在同一事务中清理该绑定的 pending outbox 和 wakes，已 delivered 的历史行保留。

## 已知限制

- 目前只内置企业微信渠道适配器（`channels/wecom`），且只支持长连接 WebSocket 模式；没有流式输出，回复以一次性 Markdown 消息发送（不是 `template_card` 模板卡片）。
- 企微适配器读取消息时不会下载/解密入站图片、文件、视频，只以占位文本传给 router；引用内容支持文本/图文混排/语音/图片/文件占位。
- `/router-attach` 成功后暂时没有在 worker UI 中显示显式确认消息。
- Router session 使用归档隐藏：不出现在 sidebar 活跃列表，但仍会出现在 OpenChamber 的 Archive 页面。
- Worker 使用 OpenCode 默认 `build` agent。
- `/btw` 在 OpenCode 2.6 插件 API 未暴露 `session.fork`，因此通过 server 进程的本地 HTTP `POST /api/session/:id/fork` 创建 fork；需要进程环境中有 `OPENCODE_SERVER_PASSWORD` / `OPENCODE_PASSWORD`，并能从 `--port` 或默认 `4096` 确定监听端口。fork 继承 worker 的 agent、model 和权限，只读探索等约束由使用方式决定。
- Router agent ID 固定为 `router`，暂不开放外部自定义；如果用户在 OpenCode 配置中定义了同名 `router` agent，配置加载顺序可能覆盖插件定义。
- Router 回复目前仅写入 outbox，未实现已读回执或渠道消息编辑/撤回。

## 验证记录

- `docs/phase0-verification.md`：隐藏/归档 session、metadata、权限与工具隔离能力验证
- `docs/phase1-verification.md`：绑定、扩展 service 与 OpenChamber 面板验证
- `docs/phase2-verification.md`：早期 router-first 模式验证（该模式已删除，仅作历史记录）
- `docs/phase3-verification.md`：worker-first 模式实机验证

当前测试：`bun test tests` 共 41 个用例，覆盖数据库与迁移（含 v2→v3）、扩展 service、插件运行时（attach/detach、事件状态机、outbox/wakes、RPC、hooks 角色隔离、文件 outbox、`/btw` fork 流程、`btwDefault` 与 `/main` 模式切换、企微侧斜杠命令）、企微消息格式化与配置解析、outbox 投递、WebSocket 认证/发送/上传与回调分发，以及插件内嵌企微适配器的配置启动、入站引用转发、斜杠命令路由（含 @机器人 提及剥离）和 outbox Markdown 投递。
