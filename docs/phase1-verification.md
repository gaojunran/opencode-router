# Phase 1 实现与验收记录

- 日期：2026-12-20
- 目标：仓库脚手架、SQLite schema、绑定/解绑、隐藏 router session、OpenChamber 扩展 panel 列表与打开。
- 环境：隔离的 OpenCode 2.6.0 + OpenChamber 2.10.3，fake OpenAI-compatible provider，独立端口与 HOME（`/tmp/opencode/phase1`）。

## 实现内容

### 仓库结构

```text
shared/
  types.ts        # schema 版本、Binding/Task/Outbox 类型、API payload 类型
  metadata.ts     # agentRouter metadata 读取/合并/移除
  db.ts           # SQLite schema、读写函数、默认数据库路径
opencode-plugin/
  src/index.ts    # OpenCode 插件：router agent、绑定 RPC、SQLite 写入
  dist/index.js   # 构建产物
openchamber-extension/
  package.json    # OpenChamber 扩展 manifest（panel + host service + opencodePlugin）
  panel/          # 原生 TS + @openchamber/sdk/ui 的 Router sessions 面板
  service/        # 只读 SQLite 的 host service（/health、/bindings、/tasks）
  plugin/         # 随扩展分发的 OpenCode 插件构建产物
tests/
  db.test.ts
  service.test.ts
```

根目录使用 Bun 构建（`bun run build`），`bun run typecheck` 通过，`bun test tests` 3 个测试通过。

### 隐藏 router session 的最终方案

Phase 0 最初计划使用“归档 holder + `ses_aut_` 子 session”。Phase 1 在实现“绑定已有 session”时发现：

- OpenCode `PATCH /api/session/{id}` 只接受 `title` / `metadata` / `permissions` / `archived`，**不能修改 `parentID`，也不能修改 session id**。
- 因此已有 session 无法变成归档 holder 的子 session，也无法改名为 `ses_aut_` 前缀。
- 改为**直接归档 router session**（`archived: true`）：
  - OpenChamber 侧边栏不显示归档的 root session（实测 `data-session-row` 中没有它）。
  - 归档 session 仍在 OpenChamber 全局 session store 的 `archivedSessions` / `entityById` 中，因此 `host.openSession(sessionId)` 可以直接打开。
  - 打开后 session 内容与 composer 正常显示（不再受 “Subagent sessions cannot be prompted.” 限制）。
  - 解绑时恢复为未归档，侧边栏重新出现。
- 代价：归档 router session 会出现在 OpenChamber 的 **Archive 页面**（不会出现在 sidebar 的普通会话列表）。面板是它的主要入口；如果未来要求 Archive 页面也不可见，可以只为“新建 router session”启用 Phase 0 的 holder + `ses_aut_` 方案，已有 session 绑定仍只能归档。

### metadata 约定

只使用独立命名空间，不修改 OpenChamber 字段：

```json
{
  "agentRouter": {
    "version": 1,
    "role": "router",
    "bindingId": "bind_...",
    "chatId": "..."
  }
}
```

`bind` 使用读-合并-写（OpenCode PATCH metadata 会整体替换），保留 session 原有 metadata 字段；`unbind` 只删除 `agentRouter` 并恢复绑定前的归档状态。

### SQLite schema（v1）

数据库默认路径：`~/.local/share/opencode-router/router.db`（可用 `OPENCODE_ROUTER_DB` 覆盖）。

- `schema_version`
- `bindings`：`chat_id` 唯一、`router_session_id` 唯一、`directory`、`was_archived`、时间戳
- `tasks`：预留给 Phase 2（`binding_id`、`worker_session_id`、状态等）
- `outbox`：预留给 Phase 2（`idempotency_key` 唯一、pending/delivered）

插件是唯一写入者；OpenChamber 扩展 service 以 `readOnly: true` 打开数据库，只提供 `GET /health`、`GET /bindings`、`GET /tasks`，并校验 Bearer token。schema 版本不匹配时返回 `compatible: false` 和 `schema-drift-*`，面板显示错误而不是空数据。

### 插件控制 RPC

插件通过 `ctx.rpc.register` 注册 `opencode-router`，可用 OpenCode HTTP API 调用：

```text
POST /api/rpc/opencode-router/<method>?directory=<project-dir>
{ "input": { ... } }
```

Phase 1 方法：`health`、`bind`、`unbind`、`listBindings`、`listTasks`、`touch`。HTTP 路由会把返回值包成 `{"output": ...}`。

### OpenChamber 面板

- `contributes.capabilities: ["sessions"]`（`host.openSession` 需要 `sessions` 能力，缺少时会报 “The user has not allowed this capability for the extension.”）。
- `contributes.opencodePlugin: "plugin"` 随扩展携带插件；安装扩展后 OpenChamber 会把插件目录加入其管理的 OpenCode 配置（外接 OpenCode 时需要把该插件目录加入 OpenCode 配置，或在面板外单独安装插件）。
- 面板读取 host service `/bindings`，列出群聊标题、渠道、目录、运行中任务数/pending 数；点击条目调用 `host.openSession(routerSessionId)`。

## 实测验收

### 1. 插件加载

- `GET /api/plugin?directory=/tmp/opencode/phase1/project` 返回 `opencode-router`，`state.status = active`。
- `GET /api/agent` 返回隐藏的 `router` agent。
- `POST /api/rpc/opencode-router/health?directory=/tmp/opencode/phase1/project` 返回：

```json
{"output":{"ok":true,"version":"0.1.0","dbPath":"/tmp/opencode/phase1/home/.local/share/opencode-router/router.db","schemaVersion":1,"directory":"/tmp/opencode/phase1/project"}}
```

### 2. 绑定已有 session

创建普通 session `ses_d6c6fd654ffeHP6zg1XRKMkH40`（metadata 含 `existingField: "keep-me"`），调用 `bind`：

```json
{"input":{"chatId":"chat:test:1","sessionId":"ses_d6c6fd654ffeHP6zg1XRKMkH40","channel":"local","chatTitle":"Test group"}}
```

结果：

- 返回 `ok: true`，生成 `bind_59843dcb-...`。
- 再读 session：`time.archived` 已设置；metadata 为 `{"existingField":"keep-me","agentRouter":{"version":1,"role":"router","bindingId":"...","chatId":"chat:test:1"}}`，原有字段保留。
- OpenChamber `/api/session` 仍包含该 session，但 sidebar DOM 的 `[data-session-row]` 中没有它（`[]`）。

### 3. 面板列出并打开

- OpenChamber 安装扩展（`POST /api/guests` path 指向 `openchamber-extension`）成功；capabilities 请求为 `sessions`、`service`、`opencodePlugin`，批准后 host service 启动。
- `POST /api/guests/opencode-router/service/request` `GET /bindings` 返回该绑定。
- 无头 Chromium 打开 “Router sessions” 面板，面板文本显示：

```text
Router sessions
Refresh
Test group
local · /tmp/opencode/phase1/project
```

- 点击该条目后，主页面 URL 变为 `http://127.0.0.1:34678/?session=ses_d6c6fd654ffeHP6zg1XRKMkH40`，页面显示 “Phase 1 bind target”，说明 `host.openSession` 成功打开归档 router session；此时 sidebar 仍无该 session 行。

### 4. 解绑恢复

调用 `unbind`（`chatId: "chat:test:1"`）后：

- session 的 `agentRouter` 被移除，`existingField` 保留，`archived` 恢复为未归档。
- `/api/rpc/.../listBindings` 返回 `[]`；service `/bindings` 返回空数组。
- 刷新 OpenChamber 后 `[data-session-row]` 重新出现 `ses_d6c6fd654ffeHP6zg1XRKMkH40`（标题 “Phase 1 bind target”）。

## 已知限制与后续

- router session 会在 OpenChamber Archive 页面出现；sidebar 不显示。Archive 页面隐藏方案留待后续按需决定。
- 归档 session 打开后 composer 可用，但直接向 router session 发消息的行为未在本阶段验证（预期可用于调试/接管）。
- OpenCode TUI / Desktop 的 sidebar 行为未在本阶段验证；Phase 1 验收基于 OpenChamber 2.10.3。
- Phase 2 将补齐：router 工具、worker root session 创建、`router_report` / outbox、synthetic 唤醒 router、任务状态、router 工具拦截。
