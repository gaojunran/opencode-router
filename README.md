# opencode-router

一个以 OpenCode 插件为核心、可选附带 OpenChamber 面板的 **worker-first IM Router**。

项目只实现一种工作模式：**worker session 先存在，router session 后挂载**。用户在正在使用的 worker session 里执行 `/router-attach <chat>`，插件会创建一个隐藏归档的 `router` agent session，并把 `群聊 ↔ router ↔ worker` 绑定起来。之后群聊消息进入 router，由 router 作为 IM 边界层决定回复、忽略或转发给 worker；worker 始终是普通 coding session，不感知 IM，也不需要调用任何 router 专用工具。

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

- Worker 看到的模型工具列表里没有 `router_forward_to_worker`（由 `session.hook("context")` 按 session 移除）。
- Router session 只有 `router_forward_to_worker` 一个工具：session permissions 为 deny `*` + allow 该工具，`execute.before` hook 再做一层拦截。
- Router 与 worker 之间没有直接的模型到模型通道，插件是消息总线和控制面。

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `opencode-plugin/src/index.ts` | OpenCode 插件核心：`router` agent 注册、工具、slash commands、hooks、RPC、事件循环、SQLite 访问 |
| `shared/` | 共享类型、metadata 约定、SQLite schema 与读写函数 |
| `openchamber-extension/panel/` | OpenChamber 右侧面板（SolidJS 编译为 IIFE） |
| `openchamber-extension/service/` | OpenChamber host 进程内的只读 HTTP service，读取 SQLite 并返回 `/bindings` |
| `openchamber-extension/plugin/` | 随扩展分发的插件构建产物与 package 元数据 |
| `opencode-plugin/dist/` | 独立插件构建产物 |
| `tests/` | Bun 测试：数据库/迁移、扩展 service、插件运行时（mock ctx） |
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

### 2. 在 OpenCode 中启用插件

在 OpenCode 配置（例如 `~/.config/opencode/opencode.json`）的 `plugins` 中加入构建后的插件目录或文件，例如：

```json
{
  "plugins": ["/path/to/opencode-router/openchamber-extension/plugin"]
}
```

插件启动后会注册：

- `router` agent：`mode: "primary"`、`hidden: true`，固定 system prompt 和 router 权限；
- 工具 `router_forward_to_worker`；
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

## RPC 接口

插件通过 `opencode-router` RPC 暴露控制面（供渠道适配器和工具调用；OpenChamber service 只读 SQLite，不经过 RPC）：

| 方法 | 输入 | 说明 |
| --- | --- | --- |
| `health` | `{}` | 返回插件版本、数据库路径、schema 版本、当前目录 |
| `inboundMessage` | `{ chatId, text, messageId? }` | 群消息进入绑定的 router session；`messageId` 会转换为确定性的 `msg_im_<hash>` 传给 `session.prompt`，重试同一 `messageId` 不会重复入队 |
| `touch` | `{ chatId }` | 更新绑定最近活跃时间 |
| `listBindings` | `{}` | 列出绑定及 pending outbox 数量 |
| `unbind` | `{ bindingId? , chatId? }` | 解除绑定并移除 router session；优先 `bindingId`，否则使用 `chatId` |
| `listOutbox` | `{ status? }` | 查询 outbox（`pending` / `delivered`） |
| `drainOutbox` | `{ limit?, ack? }` | 读取 pending outbox；`ack: true` 会在事务中标记 delivered 并返回已更新行。推荐先 `ack: false` 读取，渠道发送成功后再调用 `ackOutbox`，避免发送失败丢消息 |
| `ackOutbox` | `{ id }` | 将指定 outbox 标记为 delivered |

## 通信与事件机制

### Router → Worker

`router_forward_to_worker({ text })` 工具执行时：

1. 校验调用 session 是 router session 且存在绑定；
2. 调用 `ctx.session.prompt({ sessionID: workerSessionId, text })`；
3. 记录一次 pending forward，用于 worker 无文本结束时决定是否注入占位提示。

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
- Router 成功：每个有文本的最终回复写入 outbox，`kind: "router_reply"`，幂等键 `router_reply:<messageID>`，payload 含 `{ sessionID, messageID, text, chatId }`；没有文本的 turn 不产生群消息；
- Router 失败/中断：写入 `kind: "router_failed"` 的 outbox 记录（幂等键 `router_failed:<eventID>` / `router_interrupted:<eventID>`），payload 含 `{ sessionID, chatId, error }`。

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

SQLite 使用 WAL；插件是唯一写者，OpenChamber service 以只读方式打开。Schema 版本为 2：

- `schema_version`：单行版本记录（新库使用 `id = 1` 约束）；
- `bindings`：`chat_id`、`router_session_id`、`worker_session_id` 唯一，保存目录、创建/更新时间等；
- `outbox`：待发送群消息，`idempotency_key` 唯一；
- `wakes`：待注入 router 的 synthetic 唤醒记录，`idempotency_key` 唯一。

迁移规则：

- 空库或缺失版本记录的旧表：按新库初始化/重建；
- v1 router-first 库：丢弃已删除的 `tasks` 和旧表，重建 v2 schema；
- 数据库版本高于插件支持版本：抛出明确错误并保留原数据，不做破坏性删除；
- 迁移在 `BEGIN IMMEDIATE` 事务内完成，避免多进程并发打开时互相删表；
- `deleteBinding` 在同一事务中清理该绑定的 pending outbox 和 wakes，已 delivered 的历史行保留。

## 已知限制

- 还没有内置真实 IM 渠道适配器；`inboundMessage` / `drainOutbox` / `ackOutbox` 目前通过插件 RPC 暴露，需要渠道层自行接入。
- `/router-attach` 成功后暂时没有在 worker UI 中显示显式确认消息。
- Router session 使用归档隐藏：不出现在 sidebar 活跃列表，但仍会出现在 OpenChamber 的 Archive 页面。
- Worker 使用 OpenCode 默认 `build` agent。
- Router agent ID 固定为 `router`，暂不开放外部自定义；如果用户在 OpenCode 配置中定义了同名 `router` agent，配置加载顺序可能覆盖插件定义。
- Router 回复目前仅写入 outbox，未实现已读回执或渠道消息编辑/撤回。

## 验证记录

- `docs/phase0-verification.md`：隐藏/归档 session、metadata、权限与工具隔离能力验证
- `docs/phase1-verification.md`：绑定、扩展 service 与 OpenChamber 面板验证
- `docs/phase2-verification.md`：早期 router-first 模式验证（该模式已删除，仅作历史记录）
- `docs/phase3-verification.md`：worker-first 模式实机验证

当前测试：`bun test tests` 共 22 个用例，覆盖数据库与迁移、扩展 service、插件运行时（attach/detach、事件状态机、outbox/wakes、RPC、hooks 角色隔离）。
