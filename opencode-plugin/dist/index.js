// opencode-plugin/src/index.ts
import { randomUUID } from "node:crypto";

// shared/db.ts
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// shared/types.ts
var SCHEMA_VERSION = 2;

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
    const previous = (() => {
      try {
        return db.prepare("SELECT version FROM schema_version LIMIT 1").get();
      } catch {
        return;
      }
    })();
    if (previous?.version !== undefined && previous.version !== SCHEMA_VERSION) {
      db.exec("DROP TABLE IF EXISTS tasks; DROP TABLE IF EXISTS outbox; DROP TABLE IF EXISTS bindings; DROP TABLE IF EXISTS schema_version;");
    }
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
  db.prepare("DELETE FROM bindings WHERE id = ?").run(id);
};
var updateBindingLastActive = (db, id, at) => {
  db.prepare("UPDATE bindings SET last_active_at = ?, updated_at = ? WHERE id = ?").run(at, at, id);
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
var ROUTER_PERMISSIONS = [
  { action: "*", resource: "*", effect: "deny" },
  { action: ROUTER_TOOL, resource: "*", effect: "allow" }
];
var ROUTER_SYSTEM_PROMPT = `You are the OpenCode Router: the IM-facing layer for one attached worker session.

You receive group-chat messages as user messages, and worker outputs as synthetic messages beginning with [worker reply] or [worker failed].
The worker is a normal coding session: it does not know about IM or any router-specific tool, and it only receives ordinary messages from you.

Your responsibilities:
- Decide what should happen with each group message. You may answer directly, ignore background chatter, or forward work to the attached worker with router_forward_to_worker.
- When forwarding, write a clear, self-contained message for the worker. Do not mention IM internals or ask it to call router tools.
- When a [worker reply] arrives, decide how to present it to the group: summarize or format it to a suitable length and tone. Your final assistant text is what gets sent back to the group.
- When a [worker failed] arrives, explain the failure concisely or stay silent if appropriate.
- Do not implement coding tasks yourself. You only coordinate and communicate.

If nothing should be sent to the group, produce no final text.`;
var DB_SYMBOL = Symbol.for("opencode-router.db");
var globalState = globalThis;
var getDb = () => {
  if (!globalState[DB_SYMBOL]) {
    globalState[DB_SYMBOL] = openRouterDb();
  }
  return globalState[DB_SYMBOL];
};
var errorOf = (error) => error instanceof Error ? error.message : String(error);
var errorText = (error) => {
  if (typeof error === "string")
    return error;
  if (error && typeof error === "object") {
    const record = error;
    if (typeof record.message === "string")
      return record.message;
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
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
var RPC_DEFINITION = {
  id: RPC_ID,
  methods: {
    health: {
      input: jsonObject({}),
      output: jsonObject({ ok: { type: "boolean" }, version: { type: "string" }, dbPath: { type: "string" }, schemaVersion: { type: "number" } }, ["ok"])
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
      input: jsonObject({ chatId: { type: "string" }, text: { type: "string" } }, ["chatId", "text"]),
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
var createRuntime = (ctx) => {
  const db = getDb();
  const roleCache = new Map;
  const ownsDirectory = (directory) => {
    const current = ctx.location?.directory;
    if (!directory || !current)
      return true;
    return directory === current;
  };
  const isRouterSession = async (sessionID) => {
    if (roleCache.has(sessionID))
      return roleCache.get(sessionID) === true;
    try {
      const session = await ctx.session.get({ sessionID });
      const isRouter = readRouterMetadata(session.metadata) !== null;
      roleCache.set(sessionID, isRouter);
      return isRouter;
    } catch {
      return false;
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
  const wakeRouter = async (routerSessionId, text) => {
    try {
      await ctx.session.synthetic({ sessionID: routerSessionId, text });
      return true;
    } catch (error) {
      console.error(`[opencode-router] failed to wake router ${routerSessionId}: ${errorOf(error)}`);
      return false;
    }
  };
  const removeRouterSession = async (routerSessionId) => {
    if (!ctx.session.remove)
      return;
    try {
      await ctx.session.remove({ sessionID: routerSessionId });
    } catch (error) {
      console.error(`[opencode-router] failed to remove router session ${routerSessionId}: ${errorOf(error)}`);
    }
  };
  const detachBinding = async (binding) => {
    deleteBinding(db, binding.id);
    roleCache.delete(binding.routerSessionId);
    await removeRouterSession(binding.routerSessionId);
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
    const directory = worker.location?.directory ?? worker.directory ?? ctx.location?.directory ?? null;
    const routerMeta = { version: 1, role: "router", bindingId, chatId };
    let router;
    try {
      router = await ctx.session.create({
        title: `Router · ${chatId}`,
        agent: ROUTER_AGENT_ID,
        metadata: { agentRouter: routerMeta }
      });
    } catch (error) {
      throw new Error(`router_session_create_failed: ${errorOf(error)}`);
    }
    try {
      await ctx.session.update({
        sessionID: router.id,
        archived: true,
        permissions: ROUTER_PERMISSIONS
      });
    } catch (error) {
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
      await removeRouterSession(router.id);
      throw new Error(`binding_insert_failed: ${errorOf(error)}`);
    }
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
  const textBuffers = new Map;
  const rememberText = (sessionID, messageID, ordinal, text) => {
    let buffer = textBuffers.get(sessionID);
    if (!buffer || buffer.messageID !== messageID) {
      buffer = { messageID, parts: new Map };
      textBuffers.set(sessionID, buffer);
    }
    buffer.parts.set(ordinal, text);
  };
  const takeFinalText = (sessionID) => {
    const buffer = textBuffers.get(sessionID);
    if (!buffer)
      return { messageID: null, text: "" };
    textBuffers.delete(sessionID);
    const text = [...buffer.parts.entries()].sort(([a], [b]) => a - b).map(([, value]) => value).join(`
`).trim();
    return { messageID: buffer.messageID, text };
  };
  const handleEvent = async (event) => {
    const data = event.data ?? {};
    if (event.type === "session.metadata.updated") {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : null;
      if (!sessionID)
        return;
      roleCache.set(sessionID, readRouterMetadata(data.metadata) !== null);
      return;
    }
    if (event.type === "session.text.ended") {
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : null;
      const messageID = typeof data.assistantMessageID === "string" ? data.assistantMessageID : null;
      const ordinal = typeof data.ordinal === "number" ? data.ordinal : 0;
      const text = typeof data.text === "string" ? data.text : "";
      if (!sessionID || !messageID || !text)
        return;
      if (!getBindingBySession(db, sessionID) && !getBindingByWorkerSession(db, sessionID))
        return;
      rememberText(sessionID, messageID, ordinal, text);
      return;
    }
    if (event.type !== "session.execution.succeeded" && event.type !== "session.execution.failed")
      return;
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : null;
    if (!sessionID)
      return;
    const routerBinding = getBindingBySession(db, sessionID);
    if (routerBinding && ownsDirectory(routerBinding.directory)) {
      const { messageID, text } = takeFinalText(sessionID);
      if (event.type !== "session.execution.succeeded" || !messageID || !text)
        return;
      insertOutbox(db, {
        id: `out_${randomUUID()}`,
        bindingId: routerBinding.id,
        routerSessionId: sessionID,
        kind: "router_reply",
        payload: JSON.stringify({ sessionID, messageID, text }),
        idempotencyKey: `router_reply:${messageID}`,
        createdAt: Date.now()
      });
      return;
    }
    const workerBinding = getBindingByWorkerSession(db, sessionID);
    if (!workerBinding || !ownsDirectory(workerBinding.directory))
      return;
    if (event.type === "session.execution.succeeded") {
      const { text } = takeFinalText(sessionID);
      await wakeRouter(workerBinding.routerSessionId, `[worker reply]
${text || "(worker finished without a text reply)"}`);
      return;
    }
    takeFinalText(sessionID);
    await wakeRouter(workerBinding.routerSessionId, `[worker failed]
${errorText(data.error)}`);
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
        updateBindingLastActive(db, binding.id, Date.now());
        return result({ ok: true, workerSessionId: binding.workerSessionId });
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
      const binding = typeof input.bindingId === "string" ? getBindingById(db, input.bindingId) : typeof input.chatId === "string" ? getBindingByChat(db, input.chatId) : null;
      if (!binding)
        return { ok: false, error: "binding_not_found" };
      await detachBinding(binding);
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
      return {
        ok: true,
        bindingId: binding.id,
        routerSessionId: binding.routerSessionId,
        workerSessionId: binding.workerSessionId
      };
    },
    touch: async (input) => {
      const binding = getBindingByChat(db, String(input.chatId ?? ""));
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
    startEventLoop
  };
};
var src_default = {
  id: PLUGIN_ID,
  setup: async (ctx) => {
    const runtime = createRuntime(ctx);
    await ctx.agent.transform((editor) => {
      editor.update(ROUTER_AGENT_ID, (config) => {
        config.system = ROUTER_SYSTEM_PROMPT;
        config.description = "OpenCode Router agent: IM-facing layer for one attached worker session.";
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
    await ctx.session.hook("context", async (event) => {
      if (!await runtime.isRouterSession(event.sessionID)) {
        delete event.tools[ROUTER_TOOL];
      }
    });
    await ctx.tool.transform((editor) => {
      for (const tool of runtime.toolDefinitions)
        editor.add(tool);
    });
    await ctx.tool.hook("execute.before", async (event) => {
      const isRouter = await runtime.isRouterSession(event.sessionID);
      if (isRouter) {
        if (event.tool !== ROUTER_TOOL) {
          throw new Error(`Router session cannot execute tool "${event.tool}". Use ${ROUTER_TOOL} to forward work to the attached worker.`);
        }
        return;
      }
      if (event.tool === ROUTER_TOOL) {
        throw new Error(`${ROUTER_TOOL} is only available in a router session`);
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
    return () => {
      controller.abort();
    };
  }
};
export {
  src_default as default
};
