# Phase 2 实现与验收记录

- 日期：2026-12-20
- 目标：router 工具、worker root session 创建、`router_report` / outbox、synthetic 唤醒 router、任务状态、router 工具拦截。
- 环境：隔离的 OpenCode 2.6.0 + OpenChamber 2.10.3，fake OpenAI-compatible provider（支持脚本化 tool call），独立端口与 HOME（`/tmp/opencode/phase2`）。

## 实现内容

### Router 工具

插件通过 `ctx.tool.transform` 注册以下工具，全部设置 `options: { codemode: false }`，让 build agent 直接看到工具，而不是折叠进 Code Mode 的 `execute` 工具：

- `router_dispatch`：创建 worker root session（不设 `parentID`），写入 `tasks` 表，调用 `ctx.session.prompt` 发送初始任务。
- `router_list_tasks`：列出当前 router session 的任务。
- `router_send_to_task`：向已有 worker 发送 follow-up；已完成/失败的任务重新置为 `running`，已取消任务拒绝。
- `router_cancel_task`：调用 `ctx.session.interrupt` 中断 worker，任务状态置为 `cancelled`；终态任务返回 `changed: false`。
- `router_report`（worker 使用）：worker 上报 `progress` / `blocked` / `done` / `failed` 和摘要。

工具执行前都会检查调用者角色：router 工具只允许 router session 调用，`router_report` 只允许 worker session 调用。

### 权限与工具拦截

- router agent 的 permissions：先 deny `*`，再显式 allow 4 个 router 工具。
- `bind` 时同时写入 session 级 `permissions`（同样的 deny + allow 规则），并把原有 permissions 序列化保存到 `bindings.previous_permissions`；`unbind` 恢复原 permissions。
- `ctx.tool.hook("execute.before")` 对 router session 拦截所有非 router 工具（`shell`、`edit`、`write`、`read`、`subagent` 等）；对非 router session 拦截 router 管理工具；对非 worker session 拦截 `router_report`。即使 session 级 permissions 被用户全局规则覆盖，hook 仍然生效。

### Worker session 与 metadata

`router_dispatch` 创建 worker 时：

```json
{
  "title": "Task: <title>",
  "agent": "build",
  "metadata": {
    "agentRouter": {
      "version": 1,
      "role": "worker",
      "routerSessionId": "ses_...",
      "taskId": "task_...",
      "bindingId": "bind_..."
    }
  }
}
```

worker 不设 `parentID`，作为 root session 出现在 OpenChamber sidebar；用户长期关注的是 worker，而不是归档的 router。

### Report / Outbox / 唤醒

- `router_report` 先更新 `tasks.status`，再以幂等键写入 `outbox`：
  - `done` / `failed`：`task_report:<taskId>:<status>:<messageID>`（同一 assistant message 重试去重，follow-up 新 message 产生新报告）。
  - `progress` / `blocked`：`task_report:<taskId>:<status>:<reportId>`。
- 落库后调用 `ctx.session.synthetic({ sessionID: routerSessionId, text })` 唤醒 router；实测对归档的 router session 同样生效。
- 兜底：订阅 `session.execution.succeeded` / `session.execution.failed`。如果 worker 完成时任务仍为 `running`（没有调用 `router_report`），写入 `worker_finished` outbox（幂等键包含 event id，避免 follow-up 重复完成时被旧键去重）并 synthetic 唤醒 router。
- Router 回复：订阅 `session.text.ended`，过滤出绑定为 router 的 session，将每段文本以 `router_reply:<messageID>:<ordinal>` 写入 outbox，供渠道适配器发送。
- Router/worker session metadata 变化通过 `session.metadata.updated` 同步角色缓存；事件处理只处理当前插件 location 对应 directory 的绑定，避免多 location 插件实例重复处理。

### RPC 扩展

Phase 2 新增：

- `inboundMessage({ chatId, text })`：模拟群消息入口，查找绑定并向 router session 发 prompt。
- `listOutbox({ status? })`
- `ackOutbox({ id })`
- `drainOutbox({ limit?, ack? })`

`listBindings` / `listTasks` / `bind` / `unbind` / `health` / `touch` 保持兼容。

### SQLite

- `bindings` 新增 `previous_permissions TEXT`（启动时检测旧库并 `ALTER TABLE` 迁移）。
- 补齐 `getTaskById`、`getTaskByWorkerSession`、`insertTask`、`updateTaskStatus`、`insertOutbox`（`INSERT OR IGNORE` 幂等）、`getOutboxByKey`、`ackOutbox`。

## 实测验收

### 1. Router 工具可见性与权限

给已绑定 session 发送模拟群消息 `DISPATCH_TASK` 后，fake provider 记录的 router 请求工具列表只有：

```text
["router_cancel_task","router_dispatch","router_list_tasks","router_send_to_task"]
```

说明 router agent 的权限规则和 session 级 permissions 生效。

### 2. 主链路：dispatch → worker → router_report → router 汇总 → outbox

发送：

```text
inboundMessage { chatId: "chat:test:2", text: "DISPATCH_TASK please handle this again" }
```

fake provider 依次收到：

1. router 请求，返回 `router_dispatch({ title: "Fake task", prompt: "CALL_ROUTER_REPORT" })`。
2. router 在工具结果后回复 `Dispatched the fake task and the worker completed it.`。
3. worker 请求，工具列表包含 `router_report`，返回 `router_report({ status: "done", summary: "Implemented the fake task." })`。
4. worker 在工具结果后回复 `Worker finished via router_report.`。
5. router 收到 synthetic 消息：

```text
[opencode-router report]
taskId: task_71b77e83-...
workerSessionId: ses_d6c6a7db9ffe...
status: done
summary:
Implemented the fake task.
```

6. router 回复 `Worker reported completion: implemented the fake task.`。

结果：

- `tasks` 表任务状态变为 `completed`，`completedAt` 已写入。
- `outbox` 中出现 `task_report`（幂等键 `task_report:<taskId>:done:<messageID>`）和 `router_reply`（幂等键 `router_reply:<messageID>:0`）。
- 该任务没有产生 `worker_finished` 兜底记录（因为 `router_report` 已把任务置为 `completed`）。

### 3. 兜底：worker 未调用 router_report

首次测试时 `router_report` 被折叠进 Code Mode，worker 模型请求的工具列表没有 `router_report`，fake provider 直接返回文本后 worker 结束。此时插件通过 `session.execution.succeeded` 兜底：

- 任务自动置为 `completed`；
- `outbox` 出现 `worker_finished`（kind `worker_finished`，摘要说明 worker 未调用 `router_report`）；
- router 收到 synthetic 兜底报告并生成 `router_reply`。

修复方式：给所有插件工具加 `options: { codemode: false }`，worker 请求的工具列表重新出现 `router_report`，主链路走通。

### 4. 多任务与取消

- 先完成两个普通任务，再发送 `DISPATCH_SLOW` 创建慢任务（fake provider 延迟 4 秒）。
- 慢任务处于 `running` 时发送 `CANCEL_TASK:<taskId>`；router 调用 `router_cancel_task`。
- 结果：慢任务状态变为 `cancelled`，worker 被 `ctx.session.interrupt` 中断，没有产生 `worker_finished` 或错误汇总。
- `listTasks` 同时返回 4 个任务（3 个 completed + 1 个 cancelled）。

### 5. Follow-up

对已完成任务发送 `SEND_TASK:<taskId>:FOLLOW_UP ...`：

- router 调用 `router_send_to_task`，worker 收到 `FOLLOW_UP ...` prompt 并运行。
- 任务先重新置为 `running`，worker 未调用 `router_report`，随后由 `session.execution.succeeded` 兜底重新置为 `completed` 并唤醒 router。
- 连续两次 follow-up 都能产生新的 `worker_finished`（幂等键包含 event id）和新的 `router_reply`，不会因旧幂等键丢失报告。

### 6. 工具拦截（即使 permissions 被覆盖）

把 router session 的 session permissions 通过 API 改成 `[{ "action": "*", "resource": "*", "effect": "allow" }]`，再发送 `TRY_SHELL`，fake provider 返回 `shell` 工具调用：

```json
{"command":"echo SHOULD_NOT_RUN > /tmp/opencode/phase2/shell-ran"}
```

结果：

- `/tmp/opencode/phase2/shell-ran` 不存在。
- router session 的消息中出现错误 `Router session cannot execute tool ...`，随后 router 正常回复 `Shell attempt finished.`。

说明 `execute.before` hook 在 permissions 被覆盖时仍能阻断执行工具。

### 7. OpenChamber 面板与扩展 service（Phase 2 数据）

- 安装 `opencode-router` 0.2.0 扩展并批准 `sessions`、`service`、`opencodePlugin` 后，host service `/bindings` 返回绑定、`activeTaskCount`、`pendingOutboxCount`；`/tasks` 返回任务列表。
- 无头 Chromium 打开 “Router sessions” 面板显示：

```text
Router sessions
Refresh
Phase 2 group
local · /tmp/opencode/phase2/project
15 pending
```

- 点击条目打开 `/?session=ses_d6c6b0cacffe...`，页面显示 router 会话历史（包含 `Router dispatch`、worker 报告后的汇总等）；sidebar 中可以看到 `Task: Fake task`、`Task: Slow task` 等 worker session，router session 不出现在 sidebar 普通列表。

### 8. 自动化检查

- `bun run build` 通过。
- `bun run typecheck` 通过。
- `bun test tests`：3 个测试通过（含 outbox 幂等、ack、任务状态、service `/bindings` 与 `/tasks`）。

## 已知限制与后续

- worker 使用默认 `build` agent；由于 build agent 权限是 allow `*`，worker 模型请求的工具列表里也会出现 router 管理工具（`router_cancel_task` 等），但 `execute.before` hook 会拒绝非 router session 调用它们。后续可以注册专用 worker agent 或在 agent transform 里隐藏这些工具，进一步减少模型误调用。
- `router_cancel_task` 只中断 worker，不删除 worker session；保留 session 供用户查看现场。
- router session 是归档的 root session，会出现在 OpenChamber 的 Archive 页面（sidebar 不可见）；这是 Phase 1 的已知取舍。
- outbox 目前没有渠道适配器消费，`pendingOutboxCount` 会持续累积；Phase 3 接入渠道后通过 `drainOutbox` / `ackOutbox` 投递并确认。
- Phase 3 将接入一个真实 IM 渠道，实现 `/attach`、`/detach`、`/peek`、入站去重和 outbox 投递。
