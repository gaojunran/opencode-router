// opencode-plugin/src/index.ts
import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { basename, resolve as resolve2, sep } from "node:path";

// shared/db.ts
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

// shared/types.ts
var SCHEMA_VERSION = 2;

// shared/db.ts
var SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_version (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bindings (
  id TEXT PRIMARY KEY,
  chat_id TEXT NOT NULL UNIQUE,
  channel TEXT NOT NULL DEFAULT 'local',
  chat_title TEXT,
  router_session_id TEXT NOT NULL UNIQUE,
  worker_session_id TEXT NOT NULL UNIQUE,
  directory TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_active_at INTEGER
);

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

CREATE TABLE IF NOT EXISTS wakes (
  id TEXT PRIMARY KEY,
  binding_id TEXT,
  router_session_id TEXT NOT NULL,
  worker_session_id TEXT,
  text TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  delivered_at INTEGER
);

CREATE INDEX IF NOT EXISTS outbox_status ON outbox(status);
CREATE INDEX IF NOT EXISTS outbox_binding_id ON outbox(binding_id);
CREATE INDEX IF NOT EXISTS wakes_status ON wakes(status);
CREATE INDEX IF NOT EXISTS wakes_binding_id ON wakes(binding_id);
`;
var routerDataDir = () => join(homedir(), ".local/share/opencode-router");
var routerConfigPath = () => join(routerDataDir(), "config.json");
var defaultRouterDbPath = () => join(routerDataDir(), "router.db");
var resolveRouterDbPath = () => {
  const envPath = process.env.OPENCODE_ROUTER_DB;
  if (envPath)
    return resolve(envPath);
  try {
    const parsed = JSON.parse(readFileSync(routerConfigPath(), "utf8"));
    if (typeof parsed.dbPath === "string" && parsed.dbPath.trim())
      return resolve(parsed.dbPath);
  } catch {}
  return defaultRouterDbPath();
};
var persistRouterDbPath = (dbPath) => {
  const absolute = resolve(dbPath);
  try {
    mkdirSync(routerDataDir(), { recursive: true });
    writeFileSync(routerConfigPath(), `${JSON.stringify({ dbPath: absolute }, null, 2)}
`);
  } catch (error) {
    console.error(`[opencode-router] failed to persist database path config: ${error instanceof Error ? error.message : String(error)}`);
  }
};
var tableNames = (db) => {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  return new Set(rows.map((row) => String(row.name)));
};
var migrate = (db) => {
  db.exec("BEGIN IMMEDIATE");
  try {
    const tables = tableNames(db);
    const hasVersionTable = tables.has("schema_version");
    let version = null;
    if (hasVersionTable) {
      const row = db.prepare("SELECT version FROM schema_version ORDER BY rowid DESC LIMIT 1").get();
      if (typeof row?.version === "number")
        version = row.version;
    }
    if (version !== null && version > SCHEMA_VERSION) {
      throw new Error(`router database schema version ${version} is newer than supported version ${SCHEMA_VERSION}`);
    }
    const hasLegacyTables = ["bindings", "outbox", "tasks"].some((name) => tables.has(name));
    if (version === SCHEMA_VERSION) {
      db.exec(SCHEMA_SQL);
    } else if (version !== null || hasLegacyTables || hasVersionTable) {
      db.exec("DROP TABLE IF EXISTS tasks; DROP TABLE IF EXISTS outbox; DROP TABLE IF EXISTS wakes; DROP TABLE IF EXISTS bindings; DROP TABLE IF EXISTS schema_version;");
      db.exec(SCHEMA_SQL);
      db.prepare("INSERT INTO schema_version (id, version) VALUES (1, ?)").run(SCHEMA_VERSION);
    } else {
      db.exec(SCHEMA_SQL);
      db.prepare("INSERT INTO schema_version (id, version) VALUES (1, ?)").run(SCHEMA_VERSION);
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw error;
  }
};
var openRouterDb = (options = {}) => {
  const path = options.path ?? resolveRouterDbPath();
  if (!options.readOnly)
    mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { readOnly: Boolean(options.readOnly) });
  db.exec("PRAGMA busy_timeout = 5000");
  if (!options.readOnly) {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    migrate(db);
  }
  return db;
};
var toBinding = (row) => ({
  id: row.id,
  chatId: row.chat_id,
  channel: row.channel,
  chatTitle: row.chat_title,
  routerSessionId: row.router_session_id,
  workerSessionId: row.worker_session_id,
  directory: row.directory,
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
var getBindingByWorkerSession = (db, workerSessionId) => {
  const row = db.prepare("SELECT * FROM bindings WHERE worker_session_id = ?").get(workerSessionId);
  return row ? toBinding(row) : null;
};
var insertBinding = (db, binding) => {
  db.prepare(`
    INSERT INTO bindings (
      id, chat_id, channel, chat_title, router_session_id, worker_session_id, directory, created_at, updated_at, last_active_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(binding.id, binding.chatId, binding.channel, binding.chatTitle, binding.routerSessionId, binding.workerSessionId, binding.directory, binding.createdAt, binding.updatedAt, binding.lastActiveAt);
};
var deleteBinding = (db, id) => {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM outbox WHERE binding_id = ? AND status = 'pending'").run(id);
    db.prepare("DELETE FROM wakes WHERE binding_id = ?").run(id);
    db.prepare("DELETE FROM bindings WHERE id = ?").run(id);
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw error;
  }
};
var updateBindingLastActive = (db, id, at) => {
  db.prepare("UPDATE bindings SET last_active_at = ?, updated_at = ? WHERE id = ?").run(at, at, id);
};
var updateBindingDirectory = (db, id, directory) => {
  db.prepare("UPDATE bindings SET directory = ?, updated_at = ? WHERE id = ?").run(directory, Date.now(), id);
};
var listBindingSummaries = (db) => {
  const rows = db.prepare(`
    SELECT
      b.*,
      (SELECT COUNT(*) FROM outbox o WHERE o.binding_id = b.id AND o.status = 'pending') AS pending_outbox_count
    FROM bindings b
    ORDER BY b.created_at ASC
  `).all();
  return rows.map((row) => ({
    ...toBinding(row),
    pendingOutboxCount: Number(row.pending_outbox_count)
  }));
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
var drainOutboxRows = (db, limit, ack) => {
  if (!ack)
    return listOutbox(db, { status: "pending" }).slice(0, limit);
  db.exec("BEGIN IMMEDIATE");
  try {
    const rows = listOutbox(db, { status: "pending" }).slice(0, limit);
    const now = Date.now();
    for (const row of rows)
      ackOutbox(db, row.id, now);
    db.exec("COMMIT");
    return rows.map((row) => ({ ...row, status: "delivered", deliveredAt: now }));
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw error;
  }
};
var toWake = (row) => ({
  id: row.id,
  bindingId: row.binding_id,
  routerSessionId: row.router_session_id,
  workerSessionId: row.worker_session_id,
  text: row.text,
  idempotencyKey: row.idempotency_key,
  status: row.status,
  createdAt: row.created_at,
  deliveredAt: row.delivered_at
});
var getWakeByKey = (db, idempotencyKey) => {
  const row = db.prepare("SELECT * FROM wakes WHERE idempotency_key = ?").get(idempotencyKey);
  return row ? toWake(row) : null;
};
var insertWake = (db, row) => {
  const result = db.prepare(`
    INSERT OR IGNORE INTO wakes (id, binding_id, router_session_id, worker_session_id, text, idempotency_key, status, created_at, delivered_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL)
  `).run(row.id, row.bindingId, row.routerSessionId, row.workerSessionId, row.text, row.idempotencyKey, row.createdAt);
  const stored = getWakeByKey(db, row.idempotencyKey);
  if (!stored)
    throw new Error("wake insert failed");
  return { row: stored, inserted: Number(result.changes) > 0 };
};
var markWakeDelivered = (db, id, deliveredAt) => {
  const result = db.prepare("UPDATE wakes SET status = 'delivered', delivered_at = ? WHERE id = ? AND status = 'pending'").run(deliveredAt, id);
  return Number(result.changes) > 0;
};
var listPendingWakes = (db, limit = 100) => {
  const rows = db.prepare("SELECT * FROM wakes WHERE status = 'pending' ORDER BY created_at ASC LIMIT ?").all(limit);
  return rows.map(toWake);
};

// shared/metadata.ts
var isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var readRouterMetadata = (metadata) => {
  if (!isRecord(metadata) || !isRecord(metadata.agentRouter))
    return null;
  const value = metadata.agentRouter;
  if (value.version !== 1 || value.role !== "router")
    return null;
  const result = { version: 1, role: "router" };
  if (typeof value.bindingId === "string")
    result.bindingId = value.bindingId;
  if (typeof value.chatId === "string")
    result.chatId = value.chatId;
  return result;
};

// opencode-plugin/src/index.ts
var PLUGIN_ID = "opencode-router";
var PLUGIN_VERSION = "0.3.0";
var RPC_ID = "opencode-router";
var ROUTER_AGENT_ID = "router";
var ROUTER_TOOL = "router_forward_to_worker";
var ROUTER_SEND_FILE_TOOL = "router_send_file";
var ROUTER_TOOLS = [ROUTER_TOOL, ROUTER_SEND_FILE_TOOL];
var MAX_OUTBOX_FILE_BYTES = 50 * 1024 * 1024;
var ROUTER_PERMISSIONS = [
  { action: "*", resource: "*", effect: "deny" },
  ...ROUTER_TOOLS.map((tool) => ({ action: tool, resource: "*", effect: "allow" }))
];
var ROUTER_SYSTEM_PROMPT = `You are the OpenCode Router: the IM-facing layer for one attached worker session.

You receive group-chat messages as user messages, and worker outputs as synthetic messages beginning with [worker reply], [worker failed], or [worker interrupted].
The worker is a normal coding session: it does not know about IM or any router-specific tool, and it only receives ordinary messages from you.

Your responsibilities:
- Decide what should happen with each group message. You may answer directly, ignore background chatter, or forward work to the attached worker with router_forward_to_worker.
- When forwarding, write a clear, self-contained message for the worker. Do not mention IM internals or ask it to call router tools.
- When a [worker reply] arrives, decide how to present it to the group: summarize or format it to a suitable length and tone. Your final assistant text is what gets sent back to the group as a markdown message.
- If the user asks for a file, or the worker produced a file that should be delivered, call router_send_file with the file path (it must be inside the worker directory). You may also send a short markdown message with your final text.
- When a [worker failed] or [worker interrupted] arrives, explain the failure concisely or stay silent if appropriate.
- Do not implement coding tasks yourself. You only coordinate and communicate.

If nothing should be sent to the group, produce no final text.`;
var DB_SYMBOL = Symbol.for("opencode-router.db");
var globalState = globalThis;
var getDb = () => {
  if (!globalState[DB_SYMBOL]) {
    const path = resolveRouterDbPath();
    persistRouterDbPath(path);
    globalState[DB_SYMBOL] = openRouterDb({ path });
  }
  return globalState[DB_SYMBOL];
};
var errorOf = (error) => error instanceof Error ? error.message : String(error);
var errorText = (error) => {
  if (typeof error === "string" && error.trim())
    return error;
  if (error && typeof error === "object") {
    const record = error;
    if (typeof record.message === "string" && record.message.trim())
      return record.message;
    try {
      const serialized = JSON.stringify(error);
      if (serialized && serialized !== "{}")
        return serialized;
    } catch {
      return String(error);
    }
  }
  return "unknown error";
};
var jsonObject = (properties, required = []) => ({
  type: "object",
  properties,
  ...required.length > 0 ? { required } : {},
  additionalProperties: false
});
var result = (value) => ({
  content: typeof value === "string" ? value : JSON.stringify(value, null, 2)
});
var deterministicMessageId = (prefix, key) => {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 24);
  return `msg_${prefix}_${hash}`;
};
var RPC_DEFINITION = {
  id: RPC_ID,
  methods: {
    health: {
      input: jsonObject({}),
      output: jsonObject({
        ok: { type: "boolean" },
        version: { type: "string" },
        dbPath: { type: "string" },
        schemaVersion: { type: "number" },
        directory: { type: ["string", "null"] }
      }, ["ok"])
    },
    unbind: {
      input: jsonObject({ chatId: { type: "string" }, bindingId: { type: "string" } }),
      output: jsonObject({ ok: { type: "boolean" }, error: { type: "string" } }, ["ok"])
    },
    listBindings: {
      input: jsonObject({}),
      output: jsonObject({ ok: { type: "boolean" }, bindings: { type: "array" } }, ["ok"])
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
      input: jsonObject({ chatId: { type: "string" }, text: { type: "string" }, messageId: { type: "string" } }, ["chatId", "text"]),
      output: jsonObject({
        ok: { type: "boolean" },
        error: { type: "string" },
        bindingId: { type: "string" },
        routerSessionId: { type: "string" },
        workerSessionId: { type: "string" }
      }, ["ok"])
    },
    touch: {
      input: jsonObject({ chatId: { type: "string" } }, ["chatId"]),
      output: jsonObject({ ok: { type: "boolean" }, error: { type: "string" } }, ["ok"])
    }
  },
  events: {}
};
var createRouterRuntime = (ctx) => {
  const db = getDb();
  const roleCache = new Map;
  const executions = new Map;
  const pendingWorkerInputs = new Map;
  const clearSessionState = (sessionID) => {
    executions.delete(sessionID);
    pendingWorkerInputs.delete(sessionID);
  };
  const isRouterSession = async (sessionID) => {
    const cached = roleCache.get(sessionID);
    if (cached !== undefined)
      return cached;
    if (getBindingBySession(db, sessionID)) {
      roleCache.set(sessionID, true);
      return true;
    }
    try {
      const session = await ctx.session.get({ sessionID });
      const isRouter = readRouterMetadata(session.metadata) !== null;
      roleCache.set(sessionID, isRouter);
      return isRouter;
    } catch {
      return getBindingBySession(db, sessionID) !== null;
    }
  };
  const requireRouterBinding = async (sessionID) => {
    if (!await isRouterSession(sessionID))
      throw new Error("router tool is only available in a router session");
    const binding = getBindingBySession(db, sessionID);
    if (!binding)
      throw new Error("router session is not bound to a chat");
    return binding;
  };
  const currentBindingForSession = (sessionID) => getBindingBySession(db, sessionID) ?? getBindingByWorkerSession(db, sessionID);
  const wakeRouter = async (binding, text, idempotencyKey) => {
    const existing = insertWake(db, {
      id: deterministicMessageId("wake", idempotencyKey),
      bindingId: binding.id,
      routerSessionId: binding.routerSessionId,
      workerSessionId: binding.workerSessionId,
      text,
      idempotencyKey,
      createdAt: Date.now()
    }).row;
    if (existing.status === "delivered")
      return true;
    try {
      await ctx.session.synthetic({
        sessionID: existing.routerSessionId,
        text: existing.text,
        id: deterministicMessageId("router_wake", existing.idempotencyKey)
      });
      markWakeDelivered(db, existing.id, Date.now());
      return true;
    } catch (error) {
      console.error(`[opencode-router] failed to wake router ${existing.routerSessionId}: ${errorOf(error)}`);
      return false;
    }
  };
  const flushPendingWakes = async () => {
    for (const wake of listPendingWakes(db, 100)) {
      try {
        await ctx.session.synthetic({
          sessionID: wake.routerSessionId,
          text: wake.text,
          id: deterministicMessageId("router_wake", wake.idempotencyKey)
        });
        markWakeDelivered(db, wake.id, Date.now());
      } catch (error) {
        console.error(`[opencode-router] failed to flush wake ${wake.id}: ${errorOf(error)}`);
      }
    }
  };
  const removeRouterSession = async (routerSessionId) => {
    if (!ctx.session.remove)
      return true;
    try {
      await ctx.session.remove({ sessionID: routerSessionId });
      return true;
    } catch (error) {
      const message = errorOf(error);
      if (/not found/i.test(message))
        return true;
      console.error(`[opencode-router] failed to remove router session ${routerSessionId}: ${message}`);
      return false;
    }
  };
  const detachBinding = async (binding) => {
    clearSessionState(binding.routerSessionId);
    clearSessionState(binding.workerSessionId);
    const removed = await removeRouterSession(binding.routerSessionId);
    if (!removed)
      throw new Error(`router_session_remove_failed: ${binding.routerSessionId}`);
    deleteBinding(db, binding.id);
    roleCache.delete(binding.routerSessionId);
  };
  const cleanupDeletedSession = async (sessionID) => {
    const routerBinding = getBindingBySession(db, sessionID);
    if (routerBinding) {
      clearSessionState(routerBinding.routerSessionId);
      clearSessionState(routerBinding.workerSessionId);
      deleteBinding(db, routerBinding.id);
      roleCache.delete(routerBinding.routerSessionId);
      return;
    }
    const workerBinding = getBindingByWorkerSession(db, sessionID);
    if (workerBinding) {
      clearSessionState(workerBinding.workerSessionId);
      clearSessionState(workerBinding.routerSessionId);
      deleteBinding(db, workerBinding.id);
      roleCache.delete(workerBinding.routerSessionId);
      removeRouterSession(workerBinding.routerSessionId);
      return;
    }
    clearSessionState(sessionID);
    roleCache.delete(sessionID);
  };
  const attachWorkerToChat = async (workerSessionID, rawChat) => {
    const chatId = rawChat.trim();
    if (!chatId)
      throw new Error("usage: /router-attach <chatId-or-name>");
    if (await isRouterSession(workerSessionID))
      throw new Error("cannot attach from a router session");
    const existingChat = getBindingByChat(db, chatId);
    if (existingChat)
      throw new Error(`chat is already bound: ${chatId}`);
    const existingWorker = getBindingByWorkerSession(db, workerSessionID);
    if (existingWorker)
      throw new Error(`worker session is already attached to chat: ${existingWorker.chatId}`);
    let worker;
    try {
      worker = await ctx.session.get({ sessionID: workerSessionID });
    } catch (error) {
      throw new Error(`worker session not found: ${errorOf(error)}`);
    }
    if (readRouterMetadata(worker.metadata))
      throw new Error("router sessions cannot be attached as workers");
    const bindingId = `bind_${randomUUID()}`;
    const now = Date.now();
    const rawDirectory = worker.location?.directory ?? worker.directory ?? ctx.location?.directory ?? null;
    const directory = rawDirectory ? resolve2(rawDirectory) : null;
    const routerMeta = { version: 1, role: "router", bindingId, chatId };
    let router;
    try {
      router = await ctx.session.create({
        title: `Router · ${chatId}`,
        agent: ROUTER_AGENT_ID,
        metadata: { agentRouter: routerMeta },
        permissions: ROUTER_PERMISSIONS,
        ...worker.model ? { model: worker.model } : {}
      });
    } catch (error) {
      throw new Error(`router_session_create_failed: ${errorOf(error)}`);
    }
    try {
      await ctx.session.update({ sessionID: router.id, archived: true });
    } catch (error) {
      roleCache.delete(router.id);
      await removeRouterSession(router.id);
      throw new Error(`router_session_update_failed: ${errorOf(error)}`);
    }
    const binding = {
      id: bindingId,
      chatId,
      channel: "local",
      chatTitle: chatId,
      routerSessionId: router.id,
      workerSessionId: workerSessionID,
      directory,
      createdAt: now,
      updatedAt: now,
      lastActiveAt: now
    };
    try {
      insertBinding(db, binding);
    } catch (error) {
      roleCache.delete(router.id);
      await removeRouterSession(router.id);
      throw new Error(`binding_insert_failed: ${errorOf(error)}`);
    }
    clearSessionState(workerSessionID);
    roleCache.set(router.id, true);
    return binding;
  };
  const detachWorker = async (workerSessionID) => {
    const binding = getBindingByWorkerSession(db, workerSessionID);
    if (!binding)
      throw new Error("this worker session is not attached to any chat");
    await detachBinding(binding);
    return binding;
  };
  const ensureMessage = (state, messageID) => {
    if (!state.order.includes(messageID))
      state.order.push(messageID);
    let parts = state.texts.get(messageID);
    if (!parts) {
      parts = new Map;
      state.texts.set(messageID, parts);
    }
    return parts;
  };
  const textFromState = (state, messageID) => {
    const parts = state.texts.get(messageID);
    if (!parts)
      return "";
    return [...parts.entries()].sort(([a], [b]) => a - b).map(([, value]) => value).join(`
`).trim();
  };
  const textFromContext = (message) => {
    if (!Array.isArray(message.content))
      return "";
    return message.content.filter((entry) => typeof entry === "object" && entry !== null).filter((entry) => entry.type === "text" && typeof entry.text === "string").map((entry) => entry.text).join(`
`).trim();
  };
  const isCompletedAssistant = (message) => message.error === undefined && message.time?.completed !== undefined;
  const resolveFinalAssistants = async (sessionID, state) => {
    const observed = new Set(state.order);
    for (const id of state.texts.keys())
      observed.add(id);
    if (observed.size === 0)
      return [];
    const fallback = () => {
      const ids = state.order.length > 0 ? state.order : [...state.texts.keys()];
      const lastID = ids.at(-1);
      if (!lastID)
        return [];
      return [{ messageID: lastID, text: textFromState(state, lastID) }];
    };
    if (!ctx.session.context)
      return fallback();
    let messages = null;
    try {
      const raw = await ctx.session.context({ sessionID });
      if (Array.isArray(raw))
        messages = raw;
    } catch (error) {
      console.error(`[opencode-router] failed to read context for ${sessionID}: ${errorOf(error)}`);
    }
    if (!messages)
      return fallback();
    const finals = [];
    let last = null;
    let sawObserved = false;
    const flush = () => {
      if (last && typeof last.id === "string" && isCompletedAssistant(last)) {
        finals.push({
          messageID: last.id,
          text: textFromContext(last) || textFromState(state, last.id)
        });
      }
      last = null;
    };
    for (const message of messages) {
      if (!message || typeof message !== "object")
        continue;
      if (message.type === "assistant" && typeof message.id === "string" && observed.has(message.id)) {
        sawObserved = true;
        last = message;
        continue;
      }
      if (message.type === "idle")
        flush();
    }
    flush();
    return sawObserved ? finals : fallback();
  };
  const insertRouterReply = (binding, messageID, text) => {
    insertOutbox(db, {
      id: `out_${randomUUID()}`,
      bindingId: binding.id,
      routerSessionId: binding.routerSessionId,
      kind: "router_reply",
      payload: JSON.stringify({ sessionID: binding.routerSessionId, messageID, text, chatId: binding.chatId }),
      idempotencyKey: `router_reply:${messageID}`,
      createdAt: Date.now()
    });
  };
  const insertRouterFailure = (binding, key, payload) => {
    insertOutbox(db, {
      id: `out_${randomUUID()}`,
      bindingId: binding.id,
      routerSessionId: binding.routerSessionId,
      kind: "router_failed",
      payload: JSON.stringify({ sessionID: binding.routerSessionId, chatId: binding.chatId, ...payload }),
      idempotencyKey: key,
      createdAt: Date.now()
    });
  };
  const handleEvent = async (event) => {
    const data = event.data ?? {};
    if (event.type === "session.metadata.updated") {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : null;
      if (!sessionID)
        return;
      if (Object.prototype.hasOwnProperty.call(data, "metadata")) {
        roleCache.set(sessionID, readRouterMetadata(data.metadata) !== null);
      }
      return;
    }
    if (event.type === "session.moved") {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : null;
      if (!sessionID)
        return;
      const location = data.location;
      const directory = typeof location?.directory === "string" ? location.directory : null;
      if (!directory)
        return;
      const binding = currentBindingForSession(sessionID);
      if (binding)
        updateBindingDirectory(db, binding.id, resolve2(directory));
      return;
    }
    if (event.type === "session.deleted") {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : null;
      if (sessionID)
        await cleanupDeletedSession(sessionID);
      return;
    }
    if (event.type === "session.step.started") {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : null;
      const messageID = typeof data.assistantMessageID === "string" ? data.assistantMessageID : null;
      if (!sessionID || !messageID)
        return;
      const state = executions.get(sessionID);
      if (!state)
        return;
      const binding = currentBindingForSession(sessionID);
      if (!binding || state.bindingId !== binding.id)
        return;
      ensureMessage(state, messageID);
      return;
    }
    if (event.type === "session.text.ended") {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : null;
      const messageID = typeof data.assistantMessageID === "string" ? data.assistantMessageID : null;
      const ordinal = typeof data.ordinal === "number" ? data.ordinal : 0;
      const text = typeof data.text === "string" ? data.text : "";
      if (!sessionID || !messageID)
        return;
      const state = executions.get(sessionID);
      if (!state)
        return;
      const binding = currentBindingForSession(sessionID);
      if (!binding || state.bindingId !== binding.id)
        return;
      const parts = ensureMessage(state, messageID);
      parts.set(ordinal, text);
      return;
    }
    if (event.type === "session.execution.started") {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : null;
      if (!sessionID)
        return;
      const binding = currentBindingForSession(sessionID);
      if (!binding)
        return;
      executions.set(sessionID, { bindingId: binding.id, order: [], texts: new Map });
      return;
    }
    if (event.type !== "session.execution.succeeded" && event.type !== "session.execution.failed" && event.type !== "session.execution.interrupted") {
      return;
    }
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : null;
    if (!sessionID)
      return;
    const state = executions.get(sessionID);
    executions.delete(sessionID);
    if (!state)
      return;
    const routerBinding = getBindingBySession(db, sessionID);
    if (routerBinding) {
      if (state.bindingId !== routerBinding.id)
        return;
      if (event.type === "session.execution.succeeded") {
        const finals = await resolveFinalAssistants(sessionID, state);
        for (const final of finals) {
          const text = final.text.trim();
          if (text)
            insertRouterReply(routerBinding, final.messageID, text);
        }
        return;
      }
      if (event.type === "session.execution.failed") {
        insertRouterFailure(routerBinding, `router_failed:${event.id ?? `${sessionID}:${Date.now()}`}`, {
          error: errorText(data.error)
        });
        return;
      }
      const reason = typeof data.reason === "string" ? data.reason : "unknown";
      insertRouterFailure(routerBinding, `router_interrupted:${event.id ?? `${sessionID}:${Date.now()}`}`, {
        error: `interrupted: ${reason}`,
        reason
      });
      return;
    }
    const workerBinding = getBindingByWorkerSession(db, sessionID);
    if (!workerBinding)
      return;
    if (state.bindingId !== workerBinding.id)
      return;
    if (event.type === "session.execution.succeeded") {
      const finals = await resolveFinalAssistants(sessionID, state);
      const replies = finals.filter((final) => final.text.trim().length > 0);
      const pending = pendingWorkerInputs.get(sessionID) ?? 0;
      pendingWorkerInputs.delete(sessionID);
      if (replies.length > 0) {
        for (const reply of replies) {
          await wakeRouter(workerBinding, `[worker reply]
${reply.text.trim()}`, `worker_reply:${sessionID}:${reply.messageID}`);
        }
      } else if (pending > 0) {
        await wakeRouter(workerBinding, `[worker reply]
(worker finished without a text reply)`, `worker_empty:${sessionID}:${event.id ?? Date.now()}`);
      }
      return;
    }
    pendingWorkerInputs.delete(sessionID);
    if (event.type === "session.execution.failed") {
      await wakeRouter(workerBinding, `[worker failed]
${errorText(data.error)}`, `worker_failed:${sessionID}:${event.id ?? Date.now()}`);
      return;
    }
    const reason = typeof data.reason === "string" ? data.reason : "unknown";
    await wakeRouter(workerBinding, `[worker interrupted]
${reason}`, `worker_interrupted:${sessionID}:${event.id ?? Date.now()}`);
  };
  const startEventLoop = () => {
    const controller = new AbortController;
    const retryTimer = setInterval(() => void flushPendingWakes(), 15000);
    retryTimer.unref?.();
    controller.signal.addEventListener("abort", () => clearInterval(retryTimer), { once: true });
    const types = [
      "session.execution.started",
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
      "session.step.started",
      "session.text.ended",
      "session.metadata.updated",
      "session.deleted",
      "session.moved"
    ];
    (async () => {
      let backoff = 250;
      while (!controller.signal.aborted) {
        try {
          for await (const event of ctx.event.subscribe({ types, signal: controller.signal })) {
            backoff = 250;
            try {
              await handleEvent(event);
            } catch (error) {
              console.error(`[opencode-router] event handler failed for ${event.type}: ${errorOf(error)}`);
            }
          }
          if (controller.signal.aborted)
            break;
          console.error("[opencode-router] event subscription ended; reconnecting");
        } catch (error) {
          if (controller.signal.aborted)
            break;
          console.error(`[opencode-router] event subscription failed: ${errorOf(error)}`);
        }
        await new Promise((resolveSleep) => {
          const timer = setTimeout(resolveSleep, backoff);
          timer.unref?.();
          controller.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            resolveSleep();
          }, { once: true });
        });
        backoff = Math.min(backoff * 2, 5000);
      }
    })();
    return controller;
  };
  const toolDefinitions = [
    {
      name: ROUTER_TOOL,
      description: "Forward a message to the attached worker session. The worker is a normal coding session; send it a clear, self-contained message.",
      options: { codemode: false },
      input: jsonObject({
        text: { type: "string", description: "Message to deliver to the attached worker session." }
      }, ["text"]),
      execute: async (raw, context) => {
        const binding = await requireRouterBinding(context.sessionID);
        const input = raw ?? {};
        const text = typeof input.text === "string" ? input.text.trim() : "";
        if (!text)
          throw new Error("text is required");
        try {
          await ctx.session.prompt({ sessionID: binding.workerSessionId, text });
        } catch (error) {
          throw new Error(`worker_prompt_failed: ${errorOf(error)}`);
        }
        pendingWorkerInputs.set(binding.workerSessionId, (pendingWorkerInputs.get(binding.workerSessionId) ?? 0) + 1);
        updateBindingLastActive(db, binding.id, Date.now());
        return result({ ok: true, workerSessionId: binding.workerSessionId });
      }
    },
    {
      name: ROUTER_SEND_FILE_TOOL,
      description: "Queue a file inside the worker directory to be sent to the bound chat. The channel adapter uploads and delivers it.",
      options: { codemode: false },
      input: jsonObject({
        path: { type: "string", description: "Path to the file, absolute or relative to the worker directory." },
        filename: { type: "string", description: "Optional filename shown in the chat." }
      }, ["path"]),
      execute: async (raw, context) => {
        const binding = await requireRouterBinding(context.sessionID);
        const input = raw ?? {};
        const rawPath = typeof input.path === "string" ? input.path.trim() : "";
        if (!rawPath)
          throw new Error("path is required");
        if (!binding.directory)
          throw new Error("binding has no directory");
        const root = resolve2(binding.directory);
        const target = resolve2(root, rawPath);
        if (target !== root && !target.startsWith(`${root}${sep}`)) {
          throw new Error("file path must be inside the worker directory");
        }
        let size = 0;
        try {
          const stat = statSync(target);
          if (!stat.isFile())
            throw new Error("path is not a file");
          size = stat.size;
        } catch (error) {
          throw new Error(`file_not_found: ${errorOf(error)}`);
        }
        if (size <= 0)
          throw new Error("file is empty");
        if (size > MAX_OUTBOX_FILE_BYTES)
          throw new Error("file too large (max 50MB)");
        const requestedName = typeof input.filename === "string" ? input.filename.trim() : "";
        const filename = requestedName ? basename(requestedName) : basename(target);
        insertOutbox(db, {
          id: `out_${randomUUID()}`,
          bindingId: binding.id,
          routerSessionId: binding.routerSessionId,
          kind: "file",
          payload: JSON.stringify({
            sessionID: binding.routerSessionId,
            chatId: binding.chatId,
            path: target,
            filename,
            size
          }),
          idempotencyKey: `router_file:${randomUUID()}`,
          createdAt: Date.now()
        });
        updateBindingLastActive(db, binding.id, Date.now());
        return result({ ok: true, queued: true, path: target, filename, size });
      }
    }
  ];
  const commandDefinitions = [
    {
      name: "router-attach",
      description: "Attach this worker session to a chat by creating a router session for it.",
      execute: async ({ sessionID, prompt }) => {
        const raw = typeof prompt?.text === "string" ? prompt.text.replace(/^\/router-attach\b\s*/i, "").trim() : "";
        await attachWorkerToChat(sessionID, raw);
      }
    },
    {
      name: "router-detach",
      description: "Detach this worker session from its chat and remove the router session.",
      execute: async ({ sessionID }) => {
        await detachWorker(sessionID);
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
    unbind: async (input) => {
      const bindingId = typeof input.bindingId === "string" ? input.bindingId.trim() : "";
      const chatId = typeof input.chatId === "string" ? input.chatId.trim() : "";
      const binding = bindingId ? getBindingById(db, bindingId) : chatId ? getBindingByChat(db, chatId) : null;
      if (!binding)
        return { ok: false, error: "binding_not_found" };
      try {
        await detachBinding(binding);
      } catch (error) {
        return { ok: false, error: errorOf(error) };
      }
      return { ok: true };
    },
    listBindings: async () => ({ ok: true, bindings: listBindingSummaries(db) }),
    listOutbox: async (input) => ({
      ok: true,
      outbox: listOutbox(db, {
        status: input.status === "pending" || input.status === "delivered" ? input.status : undefined
      })
    }),
    ackOutbox: async (input) => {
      const id = typeof input.id === "string" ? input.id.trim() : "";
      if (!id)
        return { ok: false, error: "id is required" };
      return { ok: true, changed: ackOutbox(db, id, Date.now()) };
    },
    drainOutbox: async (input) => {
      const limit = typeof input.limit === "number" && Number.isFinite(input.limit) && input.limit > 0 ? Math.floor(input.limit) : 100;
      return { ok: true, outbox: drainOutboxRows(db, limit, input.ack === true) };
    },
    inboundMessage: async (input) => {
      const chatId = typeof input.chatId === "string" ? input.chatId.trim() : "";
      const text = typeof input.text === "string" ? input.text.trim() : "";
      const messageId = typeof input.messageId === "string" && input.messageId.trim() ? input.messageId.trim() : undefined;
      if (!chatId || !text)
        return { ok: false, error: "chatId and text are required" };
      const binding = getBindingByChat(db, chatId);
      if (!binding)
        return { ok: false, error: "chat_not_bound" };
      updateBindingLastActive(db, binding.id, Date.now());
      try {
        await ctx.session.prompt({
          sessionID: binding.routerSessionId,
          text,
          ...messageId ? { id: deterministicMessageId("im", messageId) } : {}
        });
      } catch (error) {
        return { ok: false, error: `router_prompt_failed: ${errorOf(error)}` };
      }
      return {
        ok: true,
        bindingId: binding.id,
        routerSessionId: binding.routerSessionId,
        workerSessionId: binding.workerSessionId
      };
    },
    touch: async (input) => {
      const binding = getBindingByChat(db, String(input.chatId ?? "").trim());
      if (!binding)
        return { ok: false, error: "binding_not_found" };
      updateBindingLastActive(db, binding.id, Date.now());
      return { ok: true };
    }
  };
  return {
    toolDefinitions,
    commandDefinitions,
    handlers,
    isRouterSession,
    handleEvent,
    flushPendingWakes,
    startEventLoop
  };
};
var src_default = {
  id: PLUGIN_ID,
  setup: async (ctx) => {
    const runtime = createRouterRuntime(ctx);
    await ctx.agent.transform((editor) => {
      editor.update(ROUTER_AGENT_ID, (config) => {
        config.system = ROUTER_SYSTEM_PROMPT;
        config.description = "OpenCode Router agent: IM-facing layer for one attached worker session.";
        config.mode = "primary";
        config.hidden = true;
        config.permissions = ROUTER_PERMISSIONS;
      });
    });
    await ctx.session.hook("context", async (event) => {
      if (!await runtime.isRouterSession(event.sessionID)) {
        for (const tool of ROUTER_TOOLS)
          delete event.tools[tool];
      }
    });
    await ctx.tool.transform((editor) => {
      for (const tool of runtime.toolDefinitions)
        editor.add(tool);
    });
    await ctx.tool.hook("execute.before", async (event) => {
      const isRouter = await runtime.isRouterSession(event.sessionID);
      if (isRouter) {
        if (!ROUTER_TOOLS.includes(event.tool)) {
          throw new Error(`Router session cannot execute tool "${event.tool}". Use router tools to forward work or send files.`);
        }
        return;
      }
      if (ROUTER_TOOLS.includes(event.tool)) {
        throw new Error(`${event.tool} is only available in a router session`);
      }
    });
    if (ctx.command?.transform) {
      await ctx.command.transform((editor) => {
        for (const command of runtime.commandDefinitions)
          editor.add(command);
      });
    }
    if (ctx.rpc?.register) {
      await ctx.rpc.register(RPC_DEFINITION, runtime.handlers);
    }
    const controller = runtime.startEventLoop();
    runtime.flushPendingWakes();
    return () => {
      controller.abort();
    };
  }
};
export {
  createRouterRuntime,
  src_default as default
};
