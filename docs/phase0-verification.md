# Phase 0 能力验证记录

- 日期：2026-12-20
- OpenCode：2.6.0（`/home/nebula/.opencode/bin/opencode`）
- OpenChamber：2.10.3
- Node：22.23.0
- 验证环境：隔离的 XDG 目录 `/tmp/opencode/phase0`，独立端口（OpenCode `43111`，OpenChamber `34677`），未触碰用户真实会话与配置。
- 插件测试入口：`/tmp/opencode/phase0/plugin`（通过 `plugins` 配置加载本地路径）。

## 结论摘要

Phase 0 的结论是：**原方案中的 `metadata.hidden: true` 不适合 router session，改用“归档 holder + `ses_aut_` 子 session”隐藏；worker session 改为 root session 保证 sidebar 可见；router 的 worker 汇报统一走插件自己的 outbox + synthetic 唤醒，不依赖 OpenCode 原生 parent 唤醒。**

| 验证项 | 结果 | 对设计的影响 |
| --- | --- | --- |
| OpenCode 插件 API 与 Magic Context 使用的一致 | 通过 | 可直接用 `ctx.agent.transform` / `ctx.tool.register` / `ctx.tool.hook` / `ctx.session.create` / `ctx.session.update` / `ctx.session.synthetic` / `ctx.event.subscribe` / `ctx.storage` |
| `metadata.hidden: true` 隐藏 router 并用面板打开 | 失败 | OpenChamber 从 `/api/session` 过滤掉该 session，`host.openSession` 无法解析；不用于 router session |
| 归档 holder 的子 session 在 sidebar 隐藏 | 通过 | router 作为归档 holder 的 child，不出现在 sidebar 行，但仍在 `/api/session` 中 |
| 深链查看归档 holder 下的 router | 通过（只读） | `?session=ses_...` 可打开并显示完整内容；OpenChamber 将其视为 subagent，composer 显示 “Subagent sessions cannot be prompted.” |
| OpenCode 2.6 是否自动唤醒 parent | 会，且会级联 | 普通 child 完成后 parent 收到 `<background-result kind="subagent">` 并运行一轮；parent 若是归档 holder 也会被唤醒 |
| `ses_aut_` 前缀是否阻止唤醒 parent | 通过 | router 使用 `ses_aut_<uuid>` id 后，worker 完成仍会唤醒 router，但 holder 不再收到消息/不再运行模型 |
| PATCH metadata 是否合并 | 否，整体替换 | 更新 metadata 必须先 GET 再合并，不能只 PATCH 新增字段 |
| worker 作为 router child 的可见性 | 被隐藏 | 归档 holder 的孙级 worker 不出现在 sidebar；worker 应创建为 root session |

## 详细证据

### 1. 插件加载与 API

隔离配置：

```json
{
  "plugins": ["/tmp/opencode/phase0/plugin"],
  "enabled_providers": ["fake"],
  "providers": {
    "fake": {
      "package": "aisdk:@ai-sdk/openai-compatible",
      "settings": { "baseURL": "http://127.0.0.1:43222/v1", "apiKey": "test" },
      "models": { "fake-model": { "name": "fake-model", "limit": { "context": 100000, "output": 10000 } } }
    }
  }
}
```

插件 `setup` 收到的 `ctx` 能力：

```text
["app","location","options","agent","aisdk","command","credential","event","experimental",
 "generate","model","provider","integration","mcp","permission","plugin","reference","rpc",
 "skill","storage","tool","vcs","websearch","worktree","session","shell"]
```

验证到的行为：

- `ctx.agent.transform` 注册的 `phase0-router` agent 出现在 `GET /api/agent`。
- `ctx.tool.register` 注册的工具出现在 router agent 的工具列表。
- `ctx.tool.hook("execute.before")` 对 router session 的 `bash` 调用返回错误并阻断执行。
- `ctx.session.create` / `ctx.session.update` / `ctx.session.synthetic` / `ctx.session.hook("context")` / `ctx.event.subscribe` / `ctx.storage` 均可调用。

### 2. `metadata.hidden: true` 的边界

创建一个 `metadata.hidden: true` 的 session 后：

- `GET /api/session` 返回列表中不包含它（OpenChamber 服务端按 `metadata.hidden === true` 过滤）。
- 因此 OpenChamber 前端全局 session store 中没有它，`host.openSession(sessionId)` 无法从 store 解析。
- 该方案只能依赖外部深链/额外接口，不符合“面板一键打开”的目标。

结论：**不用于 router session**；如果未来需要隐藏一次性 helper，可作为 OpenChamber 专用可选手段。

### 3. 归档 holder + 子 session

创建流程（隔离环境实测）：

1. 创建普通 root session 作为 holder（`title: "phase0 holder2"`）。
2. `PATCH /api/session/{holderId}`，`{"archived": true}`。
3. 创建 router session：
   - `id: "ses_aut_<uuid>"`
   - `parentID: holderId`
   - `agent: "phase0-router"`
   - 自己的 metadata（`agentRouter` 命名空间）
4. 创建 worker session（测试中先作为 router 的 child）。

验证结果：

- `GET /api/session` 中 **包含** router session（`phase0 router2`）与 holder；因此 OpenChamber 前端全局 store 可以加载到 router，面板 `host.openSession(routerId)` 有可解析的实体（源码路径：`openGuestSession` 查 `getAllSyncSessionMap()` / `useGlobalSessionsStore.entityById`）。
- 无头 Chromium 实际渲染 OpenChamber 页面，sidebar DOM 中只有 root session（`phase0 metadata test`）；router 只出现在顶部当前会话标签中，**没有出现在 sidebar 的 `data-session-row` 列表里**。
- 直接访问 `/?session=ses_aut_23f78326-7bb3-4308-972a-563398b0c8bb` 可以打开 router，显示其消息与子任务；由于带 `parentID`，OpenChamber 显示 “Subagent sessions cannot be prompted.”，输入框不可用。
- holder 自身是顶层 archived session，只会在 Archive 页面出现；不要删除 holder（会级联影响 child），也不要恢复它（router 会重新出现在 sidebar）。

结论：**router session 使用归档 holder 作为 parent，id 使用 `ses_aut_<uuid>`，不设置 `metadata.hidden`。**

### 4. OpenCode 2.6 的 parent 唤醒行为

用 fake provider 实测普通 id 子 session：

1. 创建 holder → router（普通 `ses_...` id）→ child worker。
2. 给 worker 发送 prompt `PARENT_WAKE_PROBE`。
3. worker 完成文本为 `CHILD_DONE`。
4. router 的 `/message` 出现 synthetic 消息：

```text
<background-result kind="subagent" sessionID="ses_d6c767c6effeTTtT3ifrNeiXPJ" state="completed" description="phase0 prompt child">
CHILD_DONE
</background-result>
```

5. router 随后自动运行了一轮模型调用（fake log 中可见 system prompt 为 router 的请求）。
6. router 完成后，holder 也收到同类 synthetic 消息并运行了一轮（fake log 中出现第三轮 build agent 请求）。

OpenCode dev 源码对应逻辑：

- `packages/core/src/session/execution/subagent-report.ts` 的 `deliverReport` 通过 `deps.inbox.admit({ item: { type: "synthetic", ... }, delivery: "steer", wake: true })` 并 `deps.poke(parentID)` 唤醒 parent。
- `packages/schema/src/automation.ts` 的 `Automation.isRunSession(sessionID)` 判断 `sessionID.startsWith("ses_aut_")`；`subagent-report.ts` 中 `reportEligible` 对 `Automation.isRunSession(sessionID)` 为 false，并在 `prepare` 中提前返回 quiet 结果。

实测 `ses_aut_` 效果：

- 创建 router2，id 为 `ses_aut_23f78326-7bb3-4308-972a-563398b0c8bb`，parent 为归档 holder2。
- 创建 worker2 作为 router2 child，发送 `PARENT_WAKE_PROBE`。
- router2 收到 `<background-result ...>` 并运行一轮；**holder2 的 `/message` 为空，fake log 中也没有 holder2 的模型请求**。

结论：

- router session 使用 `ses_aut_<uuid>` id，避免 router 完成时唤醒 holder。
- worker 不依赖原生 parent 汇报：worker 将是 root session，插件通过自己的 `router_report` 工具 + outbox + synthetic message 唤醒 router。

### 5. metadata 更新语义

对 session 执行：

```text
PATCH /api/session/{id}  {"metadata":{"added":2}}
```

结果：原有 metadata 字段（`keep`、`nested`）全部消失，只剩 `{"added":2}`。

结论：**PATCH metadata 是整体替换**。所有 metadata 更新必须 `GET session` → 合并 `metadata` → `PATCH`，并尽量串行化同一 session 的更新。

### 6. worker session 可见性

worker2 作为 router2 的 child（router2 又是归档 holder2 的 child）时：

- OpenChamber sidebar 没有 worker2 行；
- 只有打开 router2 时才在 “Subagents” 区域看到 worker2。

结论：**worker session 创建为 root session（不设 `parentID`）**，在 metadata 中记录 `agentRouter.role = "worker"`、`routerSessionId`、`taskId`。这样 worker 稳定出现在 sidebar，用户长期 focus 的仍是 worker；router ↔ worker 关系由插件元数据和 OpenChamber 面板展示。

## 修订后的设计决策

1. **router session**
   - 每个工作目录一个归档 holder（metadata `agentRouter.role = "holder"`）。
   - router session 是 holder 的 child，id 使用 `ses_aut_<uuid>`，agent 为插件注册的 `router` agent，metadata 使用独立命名空间 `agentRouter`。
   - 不使用 `metadata.hidden`。
   - 面板点击条目通过 `host.openSession(routerId)` 打开；深链 `?session=...` 作为 fallback。
2. **worker session**
   - root session，metadata 记录 router/task 关系。
   - 通过插件工具 `router_report` 写入 outbox，再由插件 synthetic message 唤醒 router。
3. **metadata**
   - 只用 `agentRouter` 命名空间，不碰 `metadata.openchamber.*`。
   - 更新采用读-合并-写。
4. **工具约束**
   - router agent 的 system prompt + `tool.hook("execute.before")` 拦截执行工具；session 级 permissions 作为第二层兜底。
5. **OpenChamber 面板**
   - 通过扩展 host service 读取插件 SQLite 的绑定/任务列表（插件单写、扩展只读），不依赖 `host.listSessions` 枚举 router。
   - 点击调用 `host.openSession`；Phase 1 实测真实面板路径。

## 风险与待验证项

- `ses_aut_` 前缀是 OpenCode 的内部约定（`Automation.isRunSession`），不是公开插件 API；升级 OpenCode 后需回归“router 完成不唤醒 holder”。若未来失效，退路是让 holder 使用静默 agent，或接受一次 holder turn 并拦截其模型调用。
- 归档 holder 会出现在 Archive 页面；插件需要复用 holder、避免重复创建，且文档要提醒不要恢复/删除 holder。
- router session 在 OpenChamber 中作为 subagent 打开时是只读的（不能直接输入）；如果后续需要“直接接管 router”，需要额外的解除隐藏/独立入口设计。
- 本轮在 OpenChamber 2.10.3 验证了 sidebar 与深链；OpenChamber 升级后需重新验证 `useSessionGrouping` / `isHiddenSubsession` 行为。
- OpenCode TUI / Desktop 对归档 holder 子 session 的显示未在本轮验证；核心插件不依赖 OpenChamber 隐藏逻辑，OpenChamber 隐藏属于附加体验。

## 验证产物

- `/tmp/opencode/phase0/plugin`：测试插件
- `/tmp/opencode/phase0/fake-openai.mjs`：fake OpenAI-compatible provider
- `/tmp/opencode/phase0/server.log`、`/tmp/opencode/phase0/fake.log`、`/tmp/opencode/phase0/plugin.log`：运行日志
- `/tmp/opencode/phase0/oc-sessions.json`：OpenChamber `/api/session` 实测结果
- `/tmp/opencode/phase0/dom.html`、CDP 脚本：无头浏览器验证记录

## Phase 1 修订说明

Phase 1 实现“绑定已有 session”时发现 `PATCH /api/session/{id}` 不能修改 `parentID` 或 session id，因此已有 session 无法变成归档 holder 的 `ses_aut_` 子 session。最终方案改为直接归档 router session（`archived: true`）：sidebar 不显示、仍在全局 store 中、`host.openSession` 可打开、解绑恢复；代价是它会出现在 OpenChamber 的 Archive 页面。详见 `docs/phase1-verification.md`。

## 下一步

Phase 1 已完成，进入 Phase 2：router 工具、worker root session、`router_report` / outbox、synthetic 唤醒 router、任务状态与工具拦截。
