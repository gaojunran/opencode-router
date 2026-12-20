// opencode-plugin/src/index.ts
import { randomUUID } from "node:crypto";

// shared/db.ts
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// shared/types.ts
var SCHEMA_VERSION = 1;

// shared/db.ts
var SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bindings (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL UNIQUE,
  channel TEXT NOT NULL DEFAULT 'local',
  chat_title TEXT,
  router_session_id TEXT NOT NULL UNIQUE,
  directory TEXT,
  was_archived INTEGER NOT NULL DEFAULT 0,
  previous_permissions TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_active_at INTEGER
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  binding_id TEXT NOT NULL,
  router_session_id TEXT NOT NULL,
  worker_session_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE INDEX IF NOT EXISTS tasks_binding_id ON tasks(binding_id);
CREATE INDEX IF NOT EXISTS tasks_router_session_id ON tasks(router_session_id);

CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  binding_id TEXT,
  router_session_id TEXT,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  delivered_at INTEGER
);

CREATE INDEX IF NOT EXISTS outbox_status ON outbox(status);
CREATE INDEX IF NOT EXISTS outbox_binding_id ON outbox(binding_id);
`;
var resolveRouterDbPath = () => process.env.OPENCODE_ROUTER_DB || join(homedir(), ".local/share/opencode-router/router.db");
var openRouterDb = (options = {}) => {
  const path = options.path ?? resolveRouterDbPath();
  if (!options.readOnly)
    mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { readOnly: Boolean(options.readOnly) });
  db.exec("PRAGMA busy_timeout = 5000");
  if (!options.readOnly) {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(SCHEMA_SQL);
    const bindingColumns = db.prepare("PRAGMA table_info(bindings)").all();
    if (!bindingColumns.some((column) => column.name === "previous_permissions")) {
      db.exec("ALTER TABLE bindings ADD COLUMN previous_permissions TEXT");
    }
    const row = db.prepare("SELECT version FROM schema_version LIMIT 1").get();
    if (!row) {
      db.prepare("INSERT INTO schema_version (version) VALUES (?)").run(SCHEMA_VERSION);
    }
  }
  return db;
};
var toBinding = (row) => ({
  id: row.id,
  chatId: row.chat_id,
  channel: row.channel,
  chatTitle: row.chat_title,
  routerSessionId: row.router_session_id,
  directory: row.directory,
  wasArchived: row.was_archived === 1,
  previousPermissions: row.previous_permissions ?? null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  lastActiveAt: row.last_active_at
});
var getBindingById = (db, id) => {
  const row = db.prepare("SELECT * FROM bindings WHERE id = ?").get(id);
  return row ? toBinding(row) : null;
};
var getBindingByChat = (db, chatId) => {
  const row = db.prepare("SELECT * FROM bindings WHERE chat_id = ?").get(chatId);
  return row ? toBinding(row) : null;
};
var getBindingBySession = (db, routerSessionId) => {
  const row = db.prepare("SELECT * FROM bindings WHERE router_session_id = ?").get(routerSessionId);
  return row ? toBinding(row) : null;
};
var insertBinding = (db, binding) => {
  db.prepare(`
    INSERT INTO bindings (
      id, chat_id, channel, chat_title, router_session_id, directory, was_archived, previous_permissions, created_at, updated_at, last_active_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(binding.id, binding.chatId, binding.channel, binding.chatTitle, binding.routerSessionId, binding.directory, binding.wasArchived ? 1 : 0, binding.previousPermissions, binding.createdAt, binding.updatedAt, binding.lastActiveAt);
};
var deleteBinding = (db, id) => {
  db.prepare("DELETE FROM bindings WHERE id = ?").run(id);
};
var updateBindingLastActive = (db, id, at) => {
  db.prepare("UPDATE bindings SET last_active_at = ?, updated_at = ? WHERE id = ?").run(at, at, id);
};
var listBindingSummaries = (db) => {
  const rows = db.prepare(`
    SELECT
      b.*,
      (SELECT COUNT(*) FROM tasks t WHERE t.binding_id = b.id AND t.status = 'running') AS active_task_count,
      (SELECT COUNT(*) FROM outbox o WHERE o.binding_id = b.id AND o.status = 'pending') AS pending_outbox_count
    FROM bindings b
    ORDER BY b.created_at ASC
  `).all();
  return rows.map((row) => ({
    ...toBinding(row),
    activeTaskCount: Number(row.active_task_count),
    pendingOutboxCount: Number(row.pending_outbox_count)
  }));
};
var toTask = (row) => ({
  id: row.id,
  bindingId: row.binding_id,
  routerSessionId: row.router_session_id,
  workerSessionId: row.worker_session_id,
  title: row.title,
  status: row.status,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  completedAt: row.completed_at
});
var listTasks = (db, filter = {}) => {
  const clauses = [];
  const values = [];
  if (filter.bindingId) {
    clauses.push("binding_id = ?");
    values.push(filter.bindingId);
  }
  if (filter.routerSessionId) {
    clauses.push("router_session_id = ?");
    values.push(filter.routerSessionId);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db.prepare(`SELECT * FROM tasks ${where} ORDER BY created_at ASC`).all(...values);
  return rows.map(toTask);
};
var getTaskById = (db, id) => {
  const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
  return row ? toTask(row) : null;
};
var getTaskByWorkerSession = (db, workerSessionId) => {
  const row = db.prepare("SELECT * FROM tasks WHERE worker_session_id = ?").get(workerSessionId);
  return row ? toTask(row) : null;
};
var insertTask = (db, task) => {
  db.prepare(`
    INSERT INTO tasks (id, binding_id, router_session_id, worker_session_id, title, status, created_at, updated_at, completed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(task.id, task.bindingId, task.routerSessionId, task.workerSessionId, task.title, task.status, task.createdAt, task.updatedAt, task.completedAt);
};
var updateTaskStatus = (db, id, status, updatedAt) => {
  const completedAt = status === "running" ? null : updatedAt;
  db.prepare("UPDATE tasks SET status = ?, updated_at = ?, completed_at = ? WHERE id = ?").run(status, updatedAt, completedAt, id);
};
var toOutbox = (row) => ({
  id: row.id,
  bindingId: row.binding_id,
  routerSessionId: row.router_session_id,
  kind: row.kind,
  payload: row.payload,
  idempotencyKey: row.idempotency_key,
  status: row.status,
  createdAt: row.created_at,
  deliveredAt: row.delivered_at
});
var getOutboxByKey = (db, idempotencyKey) => {
  const row = db.prepare("SELECT * FROM outbox WHERE idempotency_key = ?").get(idempotencyKey);
  return row ? toOutbox(row) : null;
};
var insertOutbox = (db, row) => {
  const result = db.prepare(`
    INSERT OR IGNORE INTO outbox (id, binding_id, router_session_id, kind, payload, idempotency_key, status, created_at, delivered_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL)
  `).run(row.id, row.bindingId, row.routerSessionId, row.kind, row.payload, row.idempotencyKey, row.createdAt);
  const stored = getOutboxByKey(db, row.idempotencyKey);
  if (!stored)
    throw new Error("outbox insert failed");
  return { row: stored, inserted: Number(result.changes) > 0 };
};
var ackOutbox = (db, id, deliveredAt) => {
  const result = db.prepare("UPDATE outbox SET status = 'delivered', delivered_at = ? WHERE id = ? AND status = 'pending'").run(deliveredAt, id);
  return Number(result.changes) > 0;
};
var listOutbox = (db, filter = {}) => {
  const rows = filter.status ? db.prepare("SELECT * FROM outbox WHERE status = ? ORDER BY created_at ASC").all(filter.status) : db.prepare("SELECT * FROM outbox ORDER BY created_at ASC").all();
  return rows.map(toOutbox);
};

// shared/metadata.ts
var isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var readRouterMetadata = (metadata) => {
  if (!isRecord(metadata) || !isRecord(metadata.agentRouter))
    return null;
  const value = metadata.agentRouter;
  if (value.version !== 1)
    return null;
  if (value.role !== "router" && value.role !== "worker")
    return null;
  const result = { version: 1, role: value.role };
  if (typeof value.bindingId === "string")
    result.bindingId = value.bindingId;
  if (typeof value.chatId === "string")
    result.chatId = value.chatId;
  if (typeof value.routerSessionId === "string")
    result.routerSessionId = value.routerSessionId;
  if (typeof value.taskId === "string")
    result.taskId = value.taskId;
  return result;
};
var withRouterMetadata = (metadata, router) => ({
  ...isRecord(metadata) ? metadata : {},
  agentRouter: router
});
var withoutRouterMetadata = (metadata) => {
  const next = { ...isRecord(metadata) ? metadata : {} };
  delete next.agentRouter;
  return next;
};

// opencode-plugin/src/index.ts
var PLUGIN_ID = "opencode-router";
var PLUGIN_VERSION = "0.2.0";
var RPC_ID = "opencode-router";
var ROUTER_AGENT_ID = "router";
var DEFAULT_WORKER_AGENT = "build";
var ROUTER_TOOL_NAMES = new Set([
  "router_dispatch",
  "router_list_tasks",
  "router_send_to_task",
  "router_cancel_task"
]);
var WORKER_REPORT_TOOL = "router_report";
var ROUTER_PERMISSIONS = [
  { action: "*", resource: "*", effect: "deny" },
  ...[...ROUTER_TOOL_NAMES].map((action) => ({ action, resource: "*", effect: "allow" }))
];
var ROUTER_SYSTEM_PROMPT = `You are the OpenCode Router. Your job is to route group-chat messages to coding-agent worker sessions and summarize their results.

Do not implement tasks yourself. Use the router tools to dispatch work, check tasks, send follow-ups, or cancel work. Keep replies concise and suitable for the originating chat.

Available tools:
- router_dispatch: create a worker session for a task and send it the initial prompt.
- router_list_tasks: list tasks owned by this router and their current status.
- router_send_to_task: send a follow-up message to an existing worker.
- router_cancel_task: interrupt a running worker and cancel its task.

Workers report back with router_report, and their reports arrive as synthetic messages. When a worker reports, summarize the useful result for the user instead of repeating the raw report verbatim.`;
var DB_SYMBOL = Symbol.for("opencode-router.db");
var globalState = globalThis;
var getDb = () => {
  if (!globalState[DB_SYMBOL]) {
    globalState[DB_SYMBOL] = openRouterDb();
  }
  return globalState[DB_SYMBOL];
};
var errorOf = (error) => error instanceof Error ? error.message : String(error);
var jsonObject = (properties, required = []) => ({
  type: "object",
  properties,
  ...required.length > 0 ? { required } : {},
  additionalProperties: false
});
var result = (value) => ({
  content: typeof value === "string" ? value : JSON.stringify(value, null, 2)
});
var RPC_DEFINITION = {
  id: RPC_ID,
  methods: {
    health: {
      input: jsonObject({}),
      output: jsonObject({ ok: { type: "boolean" }, version: { type: "string" }, dbPath: { type: "string" }, schemaVersion: { type: "number" } }, ["ok"])
    },
    bind: {
      input: jsonObject({
        chatId: { type: "string" },
        sessionId: { type: "string" },
        channel: { type: "string" },
        chatTitle: { type: "string" }
      }, ["chatId", "sessionId"]),
      output: jsonObject({ ok: { type: "boolean" }, error: { type: "string" }, binding: { type: "object" } }, ["ok"])
    },
    unbind: {
      input: jsonObject({ chatId: { type: "string" }, bindingId: { type: "string" } }),
      output: jsonObject({ ok: { type: "boolean" }, error: { type: "string" } }, ["ok"])
    },
    listBindings: {
      input: jsonObject({}),
      output: jsonObject({ ok: { type: "boolean" }, bindings: { type: "array" } }, ["ok"])
    },
    listTasks: {
      input: jsonObject({ bindingId: { type: "string" }, routerSessionId: { type: "string" } }),
      output: jsonObject({ ok: { type: "boolean" }, tasks: { type: "array" } }, ["ok"])
    },
    listOutbox: {
      input: jsonObject({ status: { type: "string" } }),
      output: jsonObject({ ok: { type: "boolean" }, outbox: { type: "array" } }, ["ok"])
    },
    ackOutbox: {
      input: jsonObject({ id: { type: "string" } }, ["id"]),
      output: jsonObject({ ok: { type: "boolean" }, changed: { type: "boolean" }, error: { type: "string" } }, ["ok"])
    },
    drainOutbox: {
      input: jsonObject({ limit: { type: "number" }, ack: { type: "boolean" } }),
      output: jsonObject({ ok: { type: "boolean" }, outbox: { type: "array" } }, ["ok"])
    },
    inboundMessage: {
      input: jsonObject({ chatId: { type: "string" }, text: { type: "string" } }, ["chatId", "text"]),
      output: jsonObject({ ok: { type: "boolean" }, error: { type: "string" }, bindingId: { type: "string" }, routerSessionId: { type: "string" } }, ["ok"])
    },
    touch: {
      input: jsonObject({ chatId: { type: "string" } }, ["chatId"]),
      output: jsonObject({ ok: { type: "boolean" }, error: { type: "string" } }, ["ok"])
    }
  },
  events: {}
};
var createRuntime = (ctx) => {
  const db = getDb();
  const roleCache = new Map;
  const ownsDirectory = (directory) => {
    const current = ctx.location?.directory;
    if (!directory || !current)
      return true;
    return directory === current;
  };
  const roleOf = async (sessionID) => {
    if (roleCache.has(sessionID))
      return roleCache.get(sessionID) ?? null;
    try {
      const session = await ctx.session.get({ sessionID });
      const role = readRouterMetadata(session.metadata)?.role ?? null;
      roleCache.set(sessionID, role);
      return role;
    } catch {
      return null;
    }
  };
  const requireRouter = async (sessionID) => {
    if (await roleOf(sessionID) !== "router")
      throw new Error("router tool is only available in a router session");
    const binding = getBindingBySession(db, sessionID);
    if (!binding)
      throw new Error("router session is not bound to a chat");
    return binding;
  };
  const requireRouterTask = async (sessionID, taskId) => {
    await requireRouter(sessionID);
    const task = getTaskById(db, taskId);
    if (!task || task.routerSessionId !== sessionID)
      throw new Error(`task not found: ${taskId}`);
    return task;
  };
  const wakeRouter = async (routerSessionId, text) => {
    try {
      await ctx.session.synthetic({ sessionID: routerSessionId, text });
      return true;
    } catch (error) {
      console.error(`[opencode-router] failed to wake router ${routerSessionId}: ${errorOf(error)}`);
      return false;
    }
  };
  const reportText = (input) => `[opencode-router report]
taskId: ${input.taskId}
workerSessionId: ${input.workerSessionId}
status: ${input.status}
summary:
${input.summary}`;
  const handleEvent = async (event) => {
    const data = event.data ?? {};
    if (event.type === "session.metadata.updated") {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : null;
      if (!sessionID)
        return;
      const role = readRouterMetadata(data.metadata)?.role ?? null;
      if (role)
        roleCache.set(sessionID, role);
      else
        roleCache.delete(sessionID);
      return;
    }
    if (event.type === "session.text.ended") {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : null;
      const messageID = typeof data.assistantMessageID === "string" ? data.assistantMessageID : null;
      const ordinal = typeof data.ordinal === "number" ? data.ordinal : 0;
      const text = typeof data.text === "string" ? data.text : "";
      if (!sessionID || !messageID || !text.trim())
        return;
      const binding = getBindingBySession(db, sessionID);
      if (!binding || !ownsDirectory(binding.directory))
        return;
      const createdAt = Date.now();
      insertOutbox(db, {
        id: `out_${randomUUID()}`,
        bindingId: binding.id,
        routerSessionId: sessionID,
        kind: "router_reply",
        payload: JSON.stringify({ sessionID, messageID, ordinal, text }),
        idempotencyKey: `router_reply:${messageID}:${ordinal}`,
        createdAt
      });
      return;
    }
    if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed") {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : null;
      if (!sessionID)
        return;
      const task = getTaskByWorkerSession(db, sessionID);
      if (!task || task.status !== "running")
        return;
      const binding = getBindingById(db, task.bindingId);
      if (!binding || !ownsDirectory(binding.directory))
        return;
      const succeeded = event.type === "session.execution.succeeded";
      const status = succeeded ? "completed" : "failed";
      const now = Date.now();
      updateTaskStatus(db, task.id, status, now);
      const summary = succeeded ? "Worker execution finished without calling router_report." : `Worker execution failed: ${errorOf(data.error)}`;
      const reportId = `rep_${randomUUID()}`;
      const { inserted } = insertOutbox(db, {
        id: reportId,
        bindingId: task.bindingId,
        routerSessionId: task.routerSessionId,
        kind: "worker_finished",
        payload: JSON.stringify({ reportId, taskId: task.id, workerSessionId: sessionID, routerSessionId: task.routerSessionId, status, summary }),
        idempotencyKey: `worker_finished:${task.id}:${status}:${event.id ?? now}`,
        createdAt: now
      });
      if (inserted) {
        await wakeRouter(task.routerSessionId, reportText({
          taskId: task.id,
          workerSessionId: sessionID,
          status: "done_without_report",
          summary
        }));
      }
    }
  };
  const startEventLoop = () => {
    const controller = new AbortController;
    (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.text.ended", "session.execution.succeeded", "session.execution.failed", "session.metadata.updated"],
          signal: controller.signal
        })) {
          await handleEvent(event);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          console.error(`[opencode-router] event subscription ended: ${errorOf(error)}`);
        }
      }
    })();
    return controller;
  };
  const bindSession = async (input) => {
    const chatId = input.chatId?.trim();
    const sessionId = input.sessionId?.trim();
    if (!chatId || !sessionId)
      return { ok: false, error: "chatId and sessionId are required" };
    const existingChat = getBindingByChat(db, chatId);
    if (existingChat)
      return { ok: false, error: "chat_already_bound", binding: existingChat };
    let session;
    try {
      session = await ctx.session.get({ sessionID: sessionId });
    } catch (error) {
      return { ok: false, error: `session_not_found: ${errorOf(error)}` };
    }
    const existingSession = getBindingBySession(db, sessionId);
    if (existingSession)
      return { ok: false, error: "session_already_bound", binding: existingSession };
    const currentMeta = readRouterMetadata(session.metadata);
    if (currentMeta?.role === "worker")
      return { ok: false, error: "session_is_worker" };
    const bindingId = `bind_${randomUUID()}`;
    const now = Date.now();
    const wasArchived = Boolean(session.time?.archived);
    const previousPermissions = Array.isArray(session.permissions) ? JSON.stringify(session.permissions) : null;
    const routerMeta = { version: 1, role: "router", bindingId, chatId };
    const metadata = withRouterMetadata(session.metadata, routerMeta);
    const binding = {
      id: bindingId,
      chatId,
      channel: input.channel?.trim() || "local",
      chatTitle: input.chatTitle?.trim() || session.title || null,
      routerSessionId: sessionId,
      directory: session.location?.directory ?? session.directory ?? ctx.location?.directory ?? null,
      wasArchived,
      previousPermissions,
      createdAt: now,
      updatedAt: now,
      lastActiveAt: now
    };
    try {
      await ctx.session.update({
        sessionID: sessionId,
        metadata,
        permissions: ROUTER_PERMISSIONS,
        ...wasArchived ? {} : { archived: true }
      });
    } catch (error) {
      return { ok: false, error: `session_update_failed: ${errorOf(error)}` };
    }
    try {
      insertBinding(db, binding);
    } catch (error) {
      await ctx.session.update({
        sessionID: sessionId,
        metadata: session.metadata ?? {},
        permissions: session.permissions ?? [],
        ...wasArchived ? {} : { archived: false }
      }).catch(() => {
        return;
      });
      return { ok: false, error: `binding_insert_failed: ${errorOf(error)}` };
    }
    roleCache.set(sessionId, "router");
    return { ok: true, binding };
  };
  const unbindSession = async (input) => {
    const binding = input.bindingId ? getBindingById(db, input.bindingId) : input.chatId ? getBindingByChat(db, input.chatId) : null;
    if (!binding)
      return { ok: false, error: "binding_not_found" };
    let session = null;
    try {
      session = await ctx.session.get({ sessionID: binding.routerSessionId });
    } catch {
      session = null;
    }
    if (session) {
      let previousPermissions = [];
      if (binding.previousPermissions) {
        try {
          const parsed = JSON.parse(binding.previousPermissions);
          if (Array.isArray(parsed))
            previousPermissions = parsed;
        } catch {
          previousPermissions = [];
        }
      }
      try {
        await ctx.session.update({
          sessionID: binding.routerSessionId,
          metadata: withoutRouterMetadata(session.metadata),
          permissions: previousPermissions,
          ...binding.wasArchived ? {} : { archived: false }
        });
      } catch (error) {
        return { ok: false, error: `session_update_failed: ${errorOf(error)}` };
      }
    }
    deleteBinding(db, binding.id);
    roleCache.delete(binding.routerSessionId);
    return { ok: true, removed: binding };
  };
  const toolDefinitions = [
    {
      name: "router_dispatch",
      description: "Create a worker session for a task and send it the initial prompt. Use this instead of doing the work yourself.",
      options: { codemode: false },
      input: jsonObject({
        title: { type: "string", description: "Short task title for the worker session." },
        prompt: { type: "string", description: "Complete task prompt for the worker." },
        agent: { type: "string", description: "Optional worker agent id. Defaults to build." }
      }, ["title", "prompt"]),
      execute: async (raw, context) => {
        const binding = await requireRouter(context.sessionID);
        const input = raw ?? {};
        const title = typeof input.title === "string" ? input.title.trim() : "";
        const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
        if (!title || !prompt)
          throw new Error("title and prompt are required");
        const workerAgent = typeof input.agent === "string" && input.agent.trim() ? input.agent.trim() : DEFAULT_WORKER_AGENT;
        const taskId = `task_${randomUUID()}`;
        const now = Date.now();
        const metadata = {
          version: 1,
          role: "worker",
          routerSessionId: context.sessionID,
          taskId,
          bindingId: binding.id
        };
        let worker;
        try {
          worker = await ctx.session.create({
            title: `Task: ${title}`,
            agent: workerAgent,
            metadata: { agentRouter: metadata }
          });
        } catch (error) {
          throw new Error(`worker_create_failed: ${errorOf(error)}`);
        }
        roleCache.set(worker.id, "worker");
        const task = {
          id: taskId,
          bindingId: binding.id,
          routerSessionId: context.sessionID,
          workerSessionId: worker.id,
          title,
          status: "running",
          createdAt: now,
          updatedAt: now,
          completedAt: null
        };
        insertTask(db, task);
        updateBindingLastActive(db, binding.id, now);
        try {
          await ctx.session.prompt({ sessionID: worker.id, text: prompt });
        } catch (error) {
          updateTaskStatus(db, taskId, "failed", Date.now());
          throw new Error(`worker_prompt_failed: ${errorOf(error)}`);
        }
        return result({ ok: true, taskId, workerSessionId: worker.id, status: "running" });
      }
    },
    {
      name: "router_list_tasks",
      description: "List tasks owned by this router session with their worker session ids and statuses.",
      options: { codemode: false },
      input: jsonObject({}),
      execute: async (_raw, context) => {
        await requireRouter(context.sessionID);
        return result({ ok: true, tasks: listTasks(db, { routerSessionId: context.sessionID }) });
      }
    },
    {
      name: "router_send_to_task",
      description: "Send a follow-up message to an existing worker session for a task owned by this router.",
      options: { codemode: false },
      input: jsonObject({
        taskId: { type: "string" },
        message: { type: "string" }
      }, ["taskId", "message"]),
      execute: async (raw, context) => {
        const input = raw ?? {};
        const taskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
        const message = typeof input.message === "string" ? input.message.trim() : "";
        if (!taskId || !message)
          throw new Error("taskId and message are required");
        const task = await requireRouterTask(context.sessionID, taskId);
        if (task.status === "cancelled")
          throw new Error(`task is cancelled: ${taskId}`);
        try {
          await ctx.session.prompt({ sessionID: task.workerSessionId, text: message });
        } catch (error) {
          throw new Error(`worker_prompt_failed: ${errorOf(error)}`);
        }
        const now = Date.now();
        if (task.status !== "running")
          updateTaskStatus(db, taskId, "running", now);
        const binding = getBindingById(db, task.bindingId);
        if (binding)
          updateBindingLastActive(db, binding.id, now);
        return result({ ok: true, taskId, workerSessionId: task.workerSessionId, status: "running" });
      }
    },
    {
      name: "router_cancel_task",
      description: "Interrupt a running worker and mark its task cancelled.",
      options: { codemode: false },
      input: jsonObject({ taskId: { type: "string" } }, ["taskId"]),
      execute: async (raw, context) => {
        const input = raw ?? {};
        const taskId = typeof input.taskId === "string" ? input.taskId.trim() : "";
        if (!taskId)
          throw new Error("taskId is required");
        const task = await requireRouterTask(context.sessionID, taskId);
        if (task.status !== "running") {
          return result({ ok: true, taskId, workerSessionId: task.workerSessionId, status: task.status, changed: false });
        }
        try {
          await ctx.session.interrupt({ sessionID: task.workerSessionId, resume: false });
        } catch (error) {
          throw new Error(`worker_interrupt_failed: ${errorOf(error)}`);
        }
        const now = Date.now();
        updateTaskStatus(db, taskId, "cancelled", now);
        const binding = getBindingById(db, task.bindingId);
        if (binding)
          updateBindingLastActive(db, binding.id, now);
        return result({ ok: true, taskId, workerSessionId: task.workerSessionId, status: "cancelled", changed: true });
      }
    },
    {
      name: WORKER_REPORT_TOOL,
      description: "Report progress, a blocker, completion, or failure for this worker task to the router.",
      options: { codemode: false },
      input: jsonObject({
        status: { type: "string", enum: ["progress", "blocked", "done", "failed"] },
        summary: { type: "string", description: "Concise report for the router and user." }
      }, ["status", "summary"]),
      execute: async (raw, context) => {
        const role = await roleOf(context.sessionID);
        if (role !== "worker")
          throw new Error("router_report is only available in a worker session");
        const input = raw ?? {};
        const status = typeof input.status === "string" ? input.status : "";
        const summary = typeof input.summary === "string" ? input.summary.trim() : "";
        if (!["progress", "blocked", "done", "failed"].includes(status))
          throw new Error("status must be progress, blocked, done, or failed");
        if (!summary)
          throw new Error("summary is required");
        const session = await ctx.session.get({ sessionID: context.sessionID });
        const meta = readRouterMetadata(session.metadata);
        const taskId = meta?.taskId;
        if (!taskId)
          throw new Error("worker session has no task metadata");
        const task = getTaskById(db, taskId);
        if (!task || task.workerSessionId !== context.sessionID)
          throw new Error(`task not found for worker: ${taskId}`);
        const now = Date.now();
        const nextStatus = status === "done" ? "completed" : status === "failed" ? "failed" : "running";
        updateTaskStatus(db, task.id, nextStatus, now);
        const reportId = `rep_${randomUUID()}`;
        const idempotencyKey = status === "done" || status === "failed" ? `task_report:${task.id}:${status}:${context.messageID ?? reportId}` : `task_report:${task.id}:${status}:${reportId}`;
        const { row, inserted } = insertOutbox(db, {
          id: reportId,
          bindingId: task.bindingId,
          routerSessionId: task.routerSessionId,
          kind: "task_report",
          payload: JSON.stringify({
            reportId,
            taskId: task.id,
            workerSessionId: context.sessionID,
            routerSessionId: task.routerSessionId,
            status,
            summary
          }),
          idempotencyKey,
          createdAt: now
        });
        const binding = getBindingById(db, task.bindingId);
        if (binding)
          updateBindingLastActive(db, binding.id, now);
        const woken = inserted ? await wakeRouter(task.routerSessionId, reportText({
          taskId: task.id,
          workerSessionId: context.sessionID,
          status,
          summary
        })) : false;
        return result({ ok: true, reportId: row.id, taskStatus: nextStatus, duplicate: !inserted, woken });
      }
    }
  ];
  const handlers = {
    health: async () => ({
      ok: true,
      version: PLUGIN_VERSION,
      dbPath: resolveRouterDbPath(),
      schemaVersion: SCHEMA_VERSION,
      directory: ctx.location?.directory ?? null
    }),
    bind: async (input) => bindSession({
      chatId: String(input.chatId ?? ""),
      sessionId: String(input.sessionId ?? ""),
      channel: typeof input.channel === "string" ? input.channel : undefined,
      chatTitle: typeof input.chatTitle === "string" ? input.chatTitle : undefined
    }),
    unbind: async (input) => unbindSession({
      chatId: typeof input.chatId === "string" ? input.chatId : undefined,
      bindingId: typeof input.bindingId === "string" ? input.bindingId : undefined
    }),
    listBindings: async () => ({ ok: true, bindings: listBindingSummaries(db) }),
    listTasks: async (input) => ({
      ok: true,
      tasks: listTasks(db, {
        bindingId: typeof input.bindingId === "string" ? input.bindingId : undefined,
        routerSessionId: typeof input.routerSessionId === "string" ? input.routerSessionId : undefined
      })
    }),
    listOutbox: async (input) => ({
      ok: true,
      outbox: listOutbox(db, {
        status: input.status === "pending" || input.status === "delivered" ? input.status : undefined
      })
    }),
    ackOutbox: async (input) => {
      const id = typeof input.id === "string" ? input.id : "";
      if (!id)
        return { ok: false, error: "id is required" };
      return { ok: true, changed: ackOutbox(db, id, Date.now()) };
    },
    drainOutbox: async (input) => {
      const limit = typeof input.limit === "number" && Number.isFinite(input.limit) && input.limit > 0 ? Math.floor(input.limit) : 100;
      const rows = listOutbox(db, { status: "pending" }).slice(0, limit);
      if (input.ack === true) {
        const now = Date.now();
        for (const row of rows)
          ackOutbox(db, row.id, now);
      }
      return { ok: true, outbox: rows };
    },
    inboundMessage: async (input) => {
      const chatId = typeof input.chatId === "string" ? input.chatId.trim() : "";
      const text = typeof input.text === "string" ? input.text.trim() : "";
      if (!chatId || !text)
        return { ok: false, error: "chatId and text are required" };
      const binding = getBindingByChat(db, chatId);
      if (!binding)
        return { ok: false, error: "chat_not_bound" };
      updateBindingLastActive(db, binding.id, Date.now());
      try {
        await ctx.session.prompt({ sessionID: binding.routerSessionId, text });
      } catch (error) {
        return { ok: false, error: `router_prompt_failed: ${errorOf(error)}` };
      }
      return { ok: true, bindingId: binding.id, routerSessionId: binding.routerSessionId };
    },
    touch: async (input) => {
      const binding = getBindingByChat(db, String(input.chatId ?? ""));
      if (!binding)
        return { ok: false, error: "binding_not_found" };
      updateBindingLastActive(db, binding.id, Date.now());
      return { ok: true };
    }
  };
  return { db, roleCache, ownsDirectory, roleOf, toolDefinitions, handlers, startEventLoop };
};
var src_default = {
  id: PLUGIN_ID,
  setup: async (ctx) => {
    const runtime = createRuntime(ctx);
    await ctx.agent.transform((editor) => {
      editor.update(ROUTER_AGENT_ID, (config) => {
        config.system = ROUTER_SYSTEM_PROMPT;
        config.description = "OpenCode Router agent: routes group-chat messages to worker sessions.";
        config.mode = "primary";
        config.hidden = true;
        config.request = {
          ...typeof config.request === "object" && config.request !== null ? config.request : {},
          settings: {},
          headers: {},
          body: {}
        };
        config.permissions = ROUTER_PERMISSIONS;
      });
    });
    await ctx.tool.transform((editor) => {
      for (const tool of runtime.toolDefinitions)
        editor.add(tool);
    });
    await ctx.tool.hook("execute.before", async (event) => {
      const role = await runtime.roleOf(event.sessionID);
      if (role === "router") {
        if (!ROUTER_TOOL_NAMES.has(event.tool)) {
          throw new Error(`Router session cannot execute tool "${event.tool}". Use router tools to dispatch or manage tasks.`);
        }
        return;
      }
      if (event.tool === WORKER_REPORT_TOOL) {
        if (role !== "worker")
          throw new Error("router_report is only available in a worker session");
        return;
      }
      if (event.tool.startsWith("router_")) {
        throw new Error(`Router tool "${event.tool}" is only available in a router session.`);
      }
    });
    if (ctx.rpc?.register) {
      await ctx.rpc.register(RPC_DEFINITION, runtime.handlers);
    }
    const controller = runtime.startEventLoop();
    return () => {
      controller.abort();
    };
  }
};
export {
  src_default as default
};
