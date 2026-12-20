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
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  lastActiveAt: row.last_active_at
});
var listBindings = (db) => {
  const rows = db.prepare("SELECT * FROM bindings ORDER BY created_at ASC").all();
  return rows.map(toBinding);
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
      id, chat_id, channel, chat_title, router_session_id, directory, was_archived, created_at, updated_at, last_active_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(binding.id, binding.chatId, binding.channel, binding.chatTitle, binding.routerSessionId, binding.directory, binding.wasArchived ? 1 : 0, binding.createdAt, binding.updatedAt, binding.lastActiveAt);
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
var PLUGIN_VERSION = "0.1.0";
var RPC_ID = "opencode-router";
var ROUTER_AGENT_ID = "router";
var ROUTER_SYSTEM_PROMPT = `You are the OpenCode Router. Your job is to route group-chat messages to coding-agent worker sessions and summarize their results.

Do not implement tasks yourself. Use the router tools to dispatch work, check tasks, send follow-ups, or cancel work. Keep replies concise and suitable for the originating chat.`;
var DB_SYMBOL = Symbol.for("opencode-router.db");
var globalState = globalThis;
var getDb = () => {
  if (!globalState[DB_SYMBOL]) {
    globalState[DB_SYMBOL] = openRouterDb();
  }
  return globalState[DB_SYMBOL];
};
var jsonObject = (properties, required = []) => ({
  type: "object",
  properties,
  ...required.length > 0 ? { required } : {},
  additionalProperties: true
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
    touch: {
      input: jsonObject({ chatId: { type: "string" } }, ["chatId"]),
      output: jsonObject({ ok: { type: "boolean" }, error: { type: "string" } }, ["ok"])
    }
  },
  events: {}
};
var errorOf = (error) => error instanceof Error ? error.message : String(error);
var bindSession = async (ctx, input) => {
  const chatId = input.chatId?.trim();
  const sessionId = input.sessionId?.trim();
  if (!chatId || !sessionId)
    return { ok: false, error: "chatId and sessionId are required" };
  const db = getDb();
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
    createdAt: now,
    updatedAt: now,
    lastActiveAt: now
  };
  try {
    await ctx.session.update({
      sessionID: sessionId,
      metadata,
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
      ...wasArchived ? {} : { archived: false }
    }).catch(() => {
      return;
    });
    return { ok: false, error: `binding_insert_failed: ${errorOf(error)}` };
  }
  return { ok: true, binding };
};
var unbindSession = async (ctx, input) => {
  const db = getDb();
  const binding = input.bindingId ? listBindings(db).find((item) => item.id === input.bindingId) ?? null : input.chatId ? getBindingByChat(db, input.chatId) : null;
  if (!binding)
    return { ok: false, error: "binding_not_found" };
  let session = null;
  try {
    session = await ctx.session.get({ sessionID: binding.routerSessionId });
  } catch {
    session = null;
  }
  if (session) {
    try {
      await ctx.session.update({
        sessionID: binding.routerSessionId,
        metadata: withoutRouterMetadata(session.metadata),
        ...binding.wasArchived ? {} : { archived: false }
      });
    } catch (error) {
      return { ok: false, error: `session_update_failed: ${errorOf(error)}` };
    }
  }
  deleteBinding(db, binding.id);
  return { ok: true, removed: binding };
};
var handlers = (ctx) => ({
  health: async () => ({
    ok: true,
    version: PLUGIN_VERSION,
    dbPath: resolveRouterDbPath(),
    schemaVersion: SCHEMA_VERSION,
    directory: ctx.location?.directory ?? null
  }),
  bind: async (input) => bindSession(ctx, {
    chatId: String(input.chatId ?? ""),
    sessionId: String(input.sessionId ?? ""),
    channel: typeof input.channel === "string" ? input.channel : undefined,
    chatTitle: typeof input.chatTitle === "string" ? input.chatTitle : undefined
  }),
  unbind: async (input) => unbindSession(ctx, {
    chatId: typeof input.chatId === "string" ? input.chatId : undefined,
    bindingId: typeof input.bindingId === "string" ? input.bindingId : undefined
  }),
  listBindings: async () => ({ ok: true, bindings: listBindingSummaries(getDb()) }),
  listTasks: async (input) => ({
    ok: true,
    tasks: listTasks(getDb(), {
      bindingId: typeof input.bindingId === "string" ? input.bindingId : undefined,
      routerSessionId: typeof input.routerSessionId === "string" ? input.routerSessionId : undefined
    })
  }),
  touch: async (input) => {
    const binding = getBindingByChat(getDb(), String(input.chatId ?? ""));
    if (!binding)
      return { ok: false, error: "binding_not_found" };
    updateBindingLastActive(getDb(), binding.id, Date.now());
    return { ok: true };
  }
});
var src_default = {
  id: PLUGIN_ID,
  setup: async (ctx) => {
    getDb();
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
        config.permissions = [{ action: "*", resource: "*", effect: "deny" }];
      });
    });
    if (ctx.rpc?.register) {
      await ctx.rpc.register(RPC_DEFINITION, handlers(ctx));
    }
    return () => {
      return;
    };
  }
};
export {
  src_default as default
};
