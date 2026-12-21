// opencode-plugin/src/index.ts
import { createHash as createHash2, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { basename as basename2, resolve as resolve2, sep } from "node:path";

// shared/db.ts
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

// shared/types.ts
var SCHEMA_VERSION = 3;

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

CREATE TABLE IF NOT EXISTS chat_modes (
  chat_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL CHECK (mode IN ('normal', 'btw')),
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS outbox_status ON outbox(status);
CREATE INDEX IF NOT EXISTS outbox_binding_id ON outbox(binding_id);
CREATE INDEX IF NOT EXISTS wakes_status ON wakes(status);
CREATE INDEX IF NOT EXISTS wakes_binding_id ON wakes(binding_id);
`;
var routerDataDir = () => join(process.env.HOME || homedir(), ".local/share/opencode-router");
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
    } else if (version === 2) {
      db.exec(SCHEMA_SQL);
      db.prepare("UPDATE schema_version SET version = ? WHERE id = 1").run(SCHEMA_VERSION);
    } else if (version !== null || hasLegacyTables || hasVersionTable) {
      db.exec("DROP TABLE IF EXISTS tasks; DROP TABLE IF EXISTS outbox; DROP TABLE IF EXISTS wakes; DROP TABLE IF EXISTS bindings; DROP TABLE IF EXISTS chat_modes; DROP TABLE IF EXISTS schema_version;");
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
    db.prepare("DELETE FROM chat_modes WHERE chat_id = (SELECT chat_id FROM bindings WHERE id = ?)").run(id);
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
var getChatMode = (db, chatId) => {
  const row = db.prepare("SELECT mode FROM chat_modes WHERE chat_id = ?").get(chatId);
  return row?.mode === "normal" || row?.mode === "btw" ? row.mode : null;
};
var setChatMode = (db, chatId, mode) => {
  db.prepare(`
    INSERT INTO chat_modes (chat_id, mode, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(chat_id) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at
  `).run(chatId, mode, Date.now());
};
var deleteChatMode = (db, chatId) => {
  db.prepare("DELETE FROM chat_modes WHERE chat_id = ?").run(chatId);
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

// channels/wecom/src/format.ts
var isRecord2 = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var textOf = (value) => {
  if (!isRecord2(value))
    return "";
  return typeof value.content === "string" ? value.content.trim() : "";
};
var formatMixed = (value) => {
  if (!isRecord2(value) || !Array.isArray(value.msg_item))
    return "";
  const parts = [];
  for (const item of value.msg_item) {
    if (!isRecord2(item))
      continue;
    if (item.msgtype === "text") {
      const text = textOf(item.text);
      if (text)
        parts.push(text);
    } else if (item.msgtype === "image") {
      parts.push("[图片]");
    }
  }
  return parts.join(`
`).trim();
};
var fileLabel = (value) => {
  if (!isRecord2(value))
    return "[文件]";
  const name = value.filename ?? value.file_name ?? value.name;
  return typeof name === "string" && name.trim() ? `[文件: ${name.trim()}]` : "[文件]";
};
var formatQuoteContent = (quote) => {
  if (!isRecord2(quote))
    return null;
  const msgtype = typeof quote.msgtype === "string" ? quote.msgtype : "unknown";
  let content = "";
  switch (msgtype) {
    case "text":
      content = textOf(quote.text);
      break;
    case "mixed":
      content = formatMixed(quote.mixed);
      break;
    case "voice":
      content = textOf(quote.voice);
      break;
    case "image":
      content = "[图片]";
      break;
    case "file":
      content = fileLabel(quote.file);
      break;
    case "video":
      content = "[视频]";
      break;
    default:
      content = `[${msgtype}消息]`;
  }
  return content.trim() || `[${msgtype}消息]`;
};
var formatMainContent = (body) => {
  const msgtype = typeof body.msgtype === "string" ? body.msgtype : "unknown";
  let content = "";
  switch (msgtype) {
    case "text":
      content = textOf(body.text);
      break;
    case "mixed":
      content = formatMixed(body.mixed);
      break;
    case "voice":
      content = textOf(body.voice);
      break;
    case "image":
      content = "[图片]";
      break;
    case "file":
      content = fileLabel(body.file);
      break;
    case "video":
      content = "[视频]";
      break;
    default:
      content = `[${msgtype}消息]`;
  }
  return content.trim() || `[${msgtype}消息]`;
};
var formatWecomInbound = (body) => {
  if (!isRecord2(body))
    return null;
  const from = isRecord2(body.from) && typeof body.from.userid === "string" ? body.from.userid : null;
  const chatId = typeof body.chatid === "string" && body.chatid.trim() ? body.chatid.trim() : from;
  if (!chatId)
    return null;
  const messageId = typeof body.msgid === "string" && body.msgid.trim() ? body.msgid.trim() : `${chatId}:${Date.now()}`;
  const main = formatMainContent(body);
  const quoteText = formatQuoteContent(body.quote);
  const text = quoteText ? `[引用消息]
${quoteText}

${main}` : main;
  return {
    chatId,
    messageId,
    text,
    msgtype: typeof body.msgtype === "string" ? body.msgtype : "unknown",
    from,
    chattype: typeof body.chattype === "string" ? body.chattype : null,
    quoteText
  };
};

// channels/wecom/src/adapter.ts
var CHAT_COMMAND_RE = /^(?:@.*?\s+)?(\/(?:attach|detach|status|help|btw|main))(?=\s|$)/i;
var extractChatCommand = (text) => {
  const trimmed = text.trim();
  const match = trimmed.match(CHAT_COMMAND_RE);
  if (!match)
    return null;
  const command = match[1].toLowerCase();
  const args = trimmed.slice(match[0].length).trim();
  return args ? `${command} ${args}` : command;
};
var isPermanentFileError = (error) => {
  const message = error instanceof Error ? error.message : String(error);
  return /ENOENT|EISDIR|file is empty|file too large|not a file/i.test(message);
};
var isPermanentSendError = (error) => {
  const message = error instanceof Error ? error.message : String(error);
  return /invalid chatid|93006/i.test(message);
};
var createWecomAdapter = (options) => {
  const { client, rpc, logger } = options;
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  const maxPerPoll = options.maxPerPoll ?? 20;
  let stopped = true;
  let polling = false;
  let pollTimer = null;
  let unsubscribe = null;
  let lastPollError = null;
  const ack = async (row) => {
    try {
      const result = await rpc.ackOutbox({ id: row.id });
      if (!result.ok)
        logger.warn(`failed to ack outbox ${row.id}: ${result.error ?? "unknown error"}`);
    } catch (error) {
      logger.error(`failed to ack outbox ${row.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const deliverRow = async (row) => {
    let payload;
    try {
      const parsed = JSON.parse(row.payload);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error("payload is not an object");
      payload = parsed;
    } catch (error) {
      logger.error(`outbox ${row.id} has invalid payload: ${error instanceof Error ? error.message : String(error)}`);
      await ack(row);
      return;
    }
    const chatId = typeof payload.chatId === "string" ? payload.chatId.trim() : "";
    if (!chatId) {
      logger.error(`outbox ${row.id} (${row.kind}) has no chatId; dropping`);
      await ack(row);
      return;
    }
    if (row.kind === "router_reply") {
      const text = typeof payload.text === "string" ? payload.text.trim() : "";
      if (!text) {
        await ack(row);
        return;
      }
      try {
        await client.sendMarkdown(chatId, text);
        await ack(row);
      } catch (error) {
        if (isPermanentSendError(error)) {
          logger.error(`permanent markdown delivery failure for outbox ${row.id}: ${error instanceof Error ? error.message : String(error)}`);
          await ack(row);
          return;
        }
        throw error;
      }
      return;
    }
    if (row.kind === "router_failed") {
      const message = typeof payload.error === "string" && payload.error.trim() ? payload.error.trim() : "unknown error";
      try {
        await client.sendMarkdown(chatId, `**Router error**
${message}`);
        await ack(row);
      } catch (error) {
        if (isPermanentSendError(error)) {
          logger.error(`permanent error-notice delivery failure for outbox ${row.id}: ${error instanceof Error ? error.message : String(error)}`);
          await ack(row);
          return;
        }
        throw error;
      }
      return;
    }
    if (row.kind === "file") {
      const filePath = typeof payload.path === "string" ? payload.path : "";
      const filename = typeof payload.filename === "string" && payload.filename.trim() ? payload.filename.trim() : undefined;
      if (!filePath) {
        logger.error(`outbox ${row.id} file payload has no path; dropping`);
        await ack(row);
        return;
      }
      try {
        await client.sendFile(chatId, filePath, filename);
        await ack(row);
      } catch (error) {
        if (isPermanentFileError(error)) {
          const message = error instanceof Error ? error.message : String(error);
          logger.error(`permanent file delivery failure for outbox ${row.id}: ${message}`);
          try {
            await client.sendMarkdown(chatId, `**File send failed**
${filename ?? filePath}: ${message}`);
          } catch (noticeError) {
            logger.warn(`failed to send file error notice: ${noticeError instanceof Error ? noticeError.message : String(noticeError)}`);
          }
          await ack(row);
          return;
        }
        if (isPermanentSendError(error)) {
          logger.error(`permanent file send failure for outbox ${row.id}: ${error instanceof Error ? error.message : String(error)}`);
          await ack(row);
          return;
        }
        throw error;
      }
      return;
    }
    logger.warn(`unknown outbox kind ${row.kind} (${row.id}); dropping`);
    await ack(row);
  };
  const processOutboxOnce = async () => {
    if (polling)
      return 0;
    polling = true;
    let processed = 0;
    try {
      const result = await rpc.drainOutbox({ limit: maxPerPoll, ack: false });
      lastPollError = null;
      for (const row of result.outbox ?? []) {
        if (stopped)
          break;
        processed++;
        try {
          await deliverRow(row);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          logger.warn(`outbox ${row.id} (${row.kind}) delivery failed, will retry: ${message}`);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== lastPollError) {
        lastPollError = message;
        logger.warn(`outbox poll failed: ${message}`);
      }
    } finally {
      polling = false;
    }
    return processed;
  };
  const schedulePoll = () => {
    if (stopped)
      return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      processOutboxOnce().finally(() => schedulePoll());
    }, pollIntervalMs);
  };
  const handleFrame = async (frame) => {
    if (frame.cmd !== "aibot_msg_callback")
      return;
    const inbound = formatWecomInbound(frame.body);
    if (!inbound) {
      logger.warn("received message without chatId/userid; ignoring");
      return;
    }
    logger.info(`message chat=${inbound.chatId} type=${inbound.msgtype} msgid=${inbound.messageId} from=${inbound.from ?? "unknown"}`);
    logger.debug?.(`message text chat=${inbound.chatId} ${JSON.stringify(inbound.text.slice(0, 300))}`);
    const command = extractChatCommand(inbound.text);
    if (command) {
      logger.info(`command chat=${inbound.chatId} text=${JSON.stringify(command.slice(0, 100))}`);
      try {
        const result = await rpc.handleCommand({
          chatId: inbound.chatId,
          text: command,
          messageId: inbound.messageId
        });
        const reply = result.reply?.trim() || (result.ok ? "" : `命令执行失败：${result.error ?? "unknown error"}`);
        if (reply) {
          try {
            await client.sendMarkdown(inbound.chatId, reply);
          } catch (error) {
            logger.error(`failed to send command reply: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      } catch (error) {
        logger.error(`failed to handle chat command: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    try {
      const result = await rpc.inboundMessage({
        chatId: inbound.chatId,
        text: inbound.text,
        messageId: inbound.messageId
      });
      if (!result.ok) {
        if (result.error === "chat_not_bound") {
          logger.warn(`chat ${inbound.chatId} is not bound; run /router-attach ${inbound.chatId} in a worker session`);
        } else {
          logger.warn(`inboundMessage failed for chat ${inbound.chatId}: ${result.error ?? "unknown error"}`);
        }
      } else if (result.btw) {
        logger.info(`btw fork chat=${inbound.chatId} session=${result.forkSessionId ?? "unknown"}`);
      }
    } catch (error) {
      logger.error(`failed to forward inbound message: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const start = () => {
    if (!stopped)
      return;
    stopped = false;
    unsubscribe = client.onMessage((frame) => {
      handleFrame(frame);
    });
    client.connect();
    schedulePoll();
  };
  const stop = () => {
    stopped = true;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    unsubscribe?.();
    unsubscribe = null;
    client.disconnect();
  };
  return {
    start,
    stop,
    processOutboxOnce,
    handleFrame
  };
};

// channels/wecom/src/config.ts
import { existsSync as existsSync2, readFileSync as readFileSync2 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join as join2 } from "node:path";
var DEFAULT_WS_URL = "wss://openws.work.weixin.qq.com";
var defaultWecomConfigPath = () => {
  const base = process.env.XDG_CONFIG_HOME || join2(homedir2(), ".config");
  return join2(base, "opencode-router", "wecom.json");
};
var readConfigFile = (path) => {
  if (!existsSync2(path))
    return {};
  try {
    const parsed = JSON.parse(readFileSync2(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    throw new Error(`failed to read WeCom config ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
};
var pickString = (value, fallback = "") => typeof value === "string" ? value.trim() : fallback;
var pickPositiveNumber = (value, fallback) => {
  const numeric = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : fallback;
};
var pickBoolean = (value, fallback) => {
  if (typeof value === "boolean")
    return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(normalized))
      return true;
    if (["0", "false", "no", "off"].includes(normalized))
      return false;
  }
  return fallback;
};
var loadWecomConfig = (env = process.env) => {
  const configPath = pickString(env.OPENCODE_ROUTER_WECOM_CONFIG) || defaultWecomConfigPath();
  const file = readConfigFile(configPath);
  const botId = pickString(env.WECOM_BOT_ID) || pickString(file.botId);
  const secret = pickString(env.WECOM_BOT_SECRET) || pickString(file.secret);
  if (!botId && !secret)
    return null;
  if (!botId || !secret) {
    throw new Error(`missing WeCom botId or secret (check WECOM_BOT_ID/WECOM_BOT_SECRET or ${configPath})`);
  }
  const rawBtwDefault = typeof env.WECOM_BTW_DEFAULT === "string" && env.WECOM_BTW_DEFAULT.trim() ? env.WECOM_BTW_DEFAULT : file.btwDefault;
  return {
    botId,
    secret,
    wsUrl: pickString(env.WECOM_WS_URL) || pickString(file.wsUrl) || DEFAULT_WS_URL,
    pollIntervalMs: pickPositiveNumber(env.WECOM_POLL_INTERVAL_MS ?? file.pollIntervalMs, 1000),
    heartbeatIntervalMs: pickPositiveNumber(env.WECOM_HEARTBEAT_INTERVAL_MS ?? file.heartbeatIntervalMs, 30000),
    requestTimeoutMs: pickPositiveNumber(env.WECOM_REQUEST_TIMEOUT_MS ?? file.requestTimeoutMs, 1e4),
    btwDefault: pickBoolean(rawBtwDefault, false)
  };
};

// channels/wecom/src/ws-client.ts
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
var MAX_MEDIA_BYTES = 50 * 1024 * 1024;
var CHUNK_SIZE = 512 * 1024;
var MAX_MARKDOWN_BYTES = 20000;
var genReqId = (prefix) => `${prefix}_${Date.now()}_${randomBytes(4).toString("hex")}`;
var splitUtf8 = (text, maxBytes = MAX_MARKDOWN_BYTES) => {
  if (Buffer.byteLength(text, "utf8") <= maxBytes)
    return text ? [text] : [];
  const chunks = [];
  let current = "";
  let currentBytes = 0;
  for (const char of text) {
    const bytes = Buffer.byteLength(char, "utf8");
    if (current && currentBytes + bytes > maxBytes) {
      chunks.push(current);
      current = char;
      currentBytes = bytes;
    } else {
      current += char;
      currentBytes += bytes;
    }
  }
  if (current)
    chunks.push(current);
  return chunks;
};
var defaultLogger = {
  info: (message) => console.log(`[wecom] ${message}`),
  warn: (message) => console.warn(`[wecom] ${message}`),
  error: (message) => console.error(`[wecom] ${message}`),
  debug: () => {}
};

class WeComWsClient {
  botId;
  secret;
  wsUrl;
  heartbeatIntervalMs;
  requestTimeoutMs;
  logger;
  ws = null;
  authenticated = false;
  manualClose = false;
  reconnectAttempts = 0;
  reconnectTimer = null;
  heartbeatTimer = null;
  missedPongs = 0;
  pending = new Map;
  authWaiters = [];
  messageHandlers = new Set;
  constructor(options) {
    this.botId = options.botId;
    this.secret = options.secret;
    this.wsUrl = options.wsUrl ?? "wss://openws.work.weixin.qq.com";
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 1e4;
    this.logger = options.logger ?? defaultLogger;
  }
  get isAuthenticated() {
    return this.authenticated;
  }
  onMessage(handler) {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }
  waitUntilAuthenticated(timeoutMs = 1e4) {
    if (this.authenticated)
      return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.authWaiters.findIndex((waiter) => waiter.resolve === resolve);
        if (index >= 0)
          this.authWaiters.splice(index, 1);
        reject(new Error("WeCom authentication timed out"));
      }, timeoutMs);
      this.authWaiters.push({ resolve, reject, timer });
    });
  }
  connect() {
    this.manualClose = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    this.logger.info(`connecting to ${this.wsUrl}`);
    let ws;
    try {
      ws = new WebSocket(this.wsUrl);
    } catch (error) {
      this.logger.error(`failed to create WebSocket: ${error instanceof Error ? error.message : String(error)}`);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.addEventListener("open", () => {
      if (this.ws !== ws)
        return;
      this.logger.info("WebSocket connected, authenticating");
      this.authenticate(ws);
    });
    ws.addEventListener("message", (event) => {
      if (this.ws !== ws)
        return;
      this.handleRawMessage(event.data);
    });
    ws.addEventListener("close", (event) => {
      if (this.ws !== ws)
        return;
      const reason = event.reason || `code ${event.code}`;
      this.handleClose(reason);
    });
    ws.addEventListener("error", () => {
      if (this.ws !== ws)
        return;
      this.logger.error("WebSocket error");
    });
  }
  disconnect() {
    this.manualClose = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopHeartbeat();
    this.authenticated = false;
    this.rejectAllPending(new Error("WeCom client disconnected"));
    this.rejectAuthWaiters(new Error("WeCom client disconnected"));
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {}
  }
  async sendMarkdown(chatId, content) {
    const chunks = splitUtf8(content.trim(), MAX_MARKDOWN_BYTES);
    if (chunks.length === 0)
      return;
    for (const chunk of chunks) {
      await this.sendMessage(chatId, { msgtype: "markdown", markdown: { content: chunk } });
    }
  }
  async sendMessage(chatId, body) {
    await this.sendRequest("aibot_send_msg", { chatid: chatId, ...body }, "aibot_send_msg");
  }
  async uploadMedia(buffer, options) {
    if (buffer.length <= 0)
      throw new Error("file is empty");
    if (buffer.length > MAX_MEDIA_BYTES)
      throw new Error("file too large (max 50MB)");
    const totalChunks = Math.ceil(buffer.length / CHUNK_SIZE);
    if (totalChunks > 100)
      throw new Error("file too large (max 100 chunks)");
    const md5 = createHash("md5").update(buffer).digest("hex");
    const initFrame = await this.sendRequest("aibot_upload_media_init", {
      type: options.type,
      filename: options.filename,
      total_size: buffer.length,
      total_chunks: totalChunks,
      md5
    }, "aibot_upload_media_init");
    const uploadId = initFrame.body?.upload_id;
    if (typeof uploadId !== "string" || !uploadId)
      throw new Error("upload init failed: missing upload_id");
    for (let index = 0;index < totalChunks; index++) {
      const start = index * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, buffer.length);
      const base64Data = buffer.subarray(start, end).toString("base64");
      let lastError;
      for (let attempt = 0;attempt < 3; attempt++) {
        try {
          await this.sendRequest("aibot_upload_media_chunk", { upload_id: uploadId, chunk_index: index, base64_data: base64Data }, "aibot_upload_media_chunk");
          lastError = undefined;
          break;
        } catch (error) {
          lastError = error;
          if (attempt < 2)
            await new Promise((resolveWait) => setTimeout(resolveWait, 300 * (attempt + 1)));
        }
      }
      if (lastError !== undefined) {
        throw new Error(`upload chunk ${index} failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
      }
    }
    const finishFrame = await this.sendRequest("aibot_upload_media_finish", { upload_id: uploadId }, "aibot_upload_media_finish");
    const mediaId = finishFrame.body?.media_id;
    if (typeof mediaId !== "string" || !mediaId)
      throw new Error("upload finish failed: missing media_id");
    return mediaId;
  }
  async sendFile(chatId, filePath, filename) {
    const buffer = await readFile(filePath);
    if (buffer.length <= 0)
      throw new Error("file is empty");
    if (buffer.length > MAX_MEDIA_BYTES)
      throw new Error("file too large (max 50MB)");
    const displayName = filename?.trim() || basename(filePath);
    const mediaId = await this.uploadMedia(buffer, { type: "file", filename: displayName });
    await this.sendMessage(chatId, { msgtype: "file", file: { media_id: mediaId } });
    this.logger.info(`sent file ${displayName} (${buffer.length} bytes) to ${chatId}`);
  }
  async authenticate(ws) {
    try {
      await this.sendRequest("aibot_subscribe", { bot_id: this.botId, secret: this.secret }, "aibot_subscribe", false);
      if (this.ws !== ws)
        return;
      this.authenticated = true;
      this.reconnectAttempts = 0;
      this.missedPongs = 0;
      this.logger.info("authenticated");
      this.startHeartbeat();
      this.resolveAuthWaiters();
    } catch (error) {
      if (this.ws !== ws)
        return;
      this.logger.error(`authentication failed: ${error instanceof Error ? error.message : String(error)}`);
      try {
        ws.close();
      } catch {}
    }
  }
  handleRawMessage(data) {
    try {
      const raw = typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
      const frame = JSON.parse(raw);
      this.handleFrame(frame);
    } catch (error) {
      this.logger.error(`failed to parse WebSocket frame: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  handleFrame(frame) {
    if (frame.cmd === "aibot_msg_callback") {
      for (const handler of this.messageHandlers) {
        try {
          handler(frame);
        } catch (error) {
          this.logger.error(`message handler failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return;
    }
    if (frame.cmd === "aibot_event_callback") {
      const eventType = frame.body?.event?.eventtype;
      if (eventType === "disconnected_event") {
        this.logger.warn("server disconnected this connection (new connection established)");
        this.manualClose = true;
        this.stopHeartbeat();
        this.authenticated = false;
        this.rejectAllPending(new Error("WeCom server disconnected: new connection established"));
        this.rejectAuthWaiters(new Error("WeCom server disconnected"));
        const ws = this.ws;
        this.ws = null;
        try {
          ws?.close();
        } catch {}
        return;
      }
      this.logger.debug?.(`event ${String(eventType ?? "unknown")}`);
      return;
    }
    const reqId = frame.headers?.req_id;
    if (!reqId) {
      this.logger.debug?.("received frame without req_id");
      return;
    }
    const pending = this.pending.get(reqId);
    if (!pending) {
      this.logger.debug?.(`received response for unknown req_id ${reqId}`);
      return;
    }
    clearTimeout(pending.timer);
    this.pending.delete(reqId);
    if (typeof frame.errcode === "number" && frame.errcode !== 0) {
      pending.reject(new Error(`WeCom error ${frame.errcode}: ${frame.errmsg ?? "unknown error"}`));
      return;
    }
    pending.resolve(frame);
  }
  sendRequest(cmd, body, prefix, requireAuth = true) {
    if (requireAuth && !this.authenticated) {
      return Promise.reject(new Error("WeCom client is not authenticated"));
    }
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("WeCom WebSocket is not connected"));
    }
    const reqId = genReqId(prefix);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`WeCom ${cmd} timed out after ${this.requestTimeoutMs}ms`));
      }, this.requestTimeoutMs);
      this.pending.set(reqId, { resolve, reject, timer });
      const frame = {
        cmd,
        headers: { req_id: reqId },
        ...body === undefined ? {} : { body }
      };
      try {
        ws.send(JSON.stringify(frame));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }
  startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.missedPongs >= 2) {
        this.logger.warn("no heartbeat ack received; reconnecting");
        this.stopHeartbeat();
        try {
          this.ws?.close();
        } catch {}
        return;
      }
      this.missedPongs++;
      this.sendRequest("ping", undefined, "ping").then(() => {
        this.missedPongs = 0;
      }).catch((error) => {
        this.logger.debug?.(`heartbeat failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, this.heartbeatIntervalMs);
  }
  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
  handleClose(reason) {
    this.logger.warn(`WebSocket closed: ${reason}`);
    this.authenticated = false;
    this.stopHeartbeat();
    this.ws = null;
    this.rejectAllPending(new Error(`WeCom connection closed: ${reason}`));
    this.rejectAuthWaiters(new Error(`WeCom connection closed: ${reason}`));
    if (!this.manualClose)
      this.scheduleReconnect();
  }
  scheduleReconnect() {
    const delay = Math.min(1000 * 2 ** this.reconnectAttempts, 30000);
    this.reconnectAttempts++;
    this.logger.warn(`reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manualClose)
        this.connect();
    }, delay);
  }
  rejectAllPending(error) {
    for (const [reqId, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(reqId);
    }
  }
  resolveAuthWaiters() {
    for (const waiter of this.authWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
  }
  rejectAuthWaiters(error) {
    for (const waiter of this.authWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }
}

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

You receive group-chat messages as user messages, and worker outputs as synthetic messages beginning with [worker reply], [worker failed], or [worker interrupted]. A /btw side question runs in a forked worker session and comes back as [btw reply], [btw failed], or [btw interrupted].
The worker is a normal coding session: it does not know about IM or any router-specific tool, and it only receives ordinary messages from you.

Your responsibilities:
- Decide what should happen with each group message. You may answer directly, ignore background chatter, or forward work to the attached worker with router_forward_to_worker.
- When forwarding, write a clear, self-contained message for the worker. Do not mention IM internals or ask it to call router tools.
- When a [worker reply] arrives, decide how to present it to the group: summarize or format it to a suitable length and tone. Your final assistant text is what gets sent back to the group as a markdown message.
- When a [btw reply] arrives, present the side session's answer to the group concisely. Do not forward it to the worker.
- If the user asks for a file, or the worker produced a file that should be delivered, call router_send_file with the file path (it must be inside the worker directory). You may also send a short markdown message with your final text.
- When a [worker failed], [worker interrupted], [btw failed], or [btw interrupted] arrives, explain the failure concisely or stay silent if appropriate.
- Do not implement coding tasks yourself. You only coordinate and communicate.

If nothing should be sent to the group, produce no final text.`;
var DB_SYMBOL = Symbol.for("opencode-router.db");
var globalState = globalThis;
var WECOM_RUNTIME_SYMBOL = Symbol.for("opencode-router.wecom");
var wecomState = () => {
  const host = globalThis;
  if (!host[WECOM_RUNTIME_SYMBOL]) {
    host[WECOM_RUNTIME_SYMBOL] = { adapter: null, ctx: null, runtime: null };
  }
  return host[WECOM_RUNTIME_SYMBOL];
};
var stopEmbeddedWecomForTests = () => {
  const state = wecomState();
  state.adapter?.stop();
  state.adapter = null;
  state.ctx = null;
  state.runtime = null;
};
var stripHarnessTag = (text) => text.trim().replace(/^§\d+§\s*/, "").trim();
var getDb = () => {
  const path = resolveRouterDbPath();
  const raw = globalState[DB_SYMBOL];
  const current = raw && "db" in raw ? raw : undefined;
  const currentDb = current?.db ?? raw;
  if (!current || current.path !== path) {
    try {
      currentDb?.close();
    } catch {}
    persistRouterDbPath(path);
    globalState[DB_SYMBOL] = { path, db: openRouterDb({ path }) };
  }
  return globalState[DB_SYMBOL].db;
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
  const hash = createHash2("sha256").update(key).digest("hex").slice(0, 24);
  return `msg_${prefix}_${hash}`;
};
var readCliFlag = (name) => {
  const args = process.argv.slice(2);
  for (let index = 0;index < args.length; index++) {
    const arg = args[index];
    if (arg === `--${name}`)
      return args[index + 1] ?? null;
    if (arg.startsWith(`--${name}=`))
      return arg.slice(name.length + 3);
  }
  return null;
};
var resolveOpenCodeBaseUrl = () => {
  const explicit = process.env.OPENCODE_SERVER_URL?.trim();
  if (explicit)
    return explicit.replace(/\/+$/, "");
  const rawPort = readCliFlag("port") ?? process.env.OPENCODE_SERVER_PORT ?? "4096";
  const rawHost = readCliFlag("hostname") ?? process.env.OPENCODE_SERVER_HOSTNAME ?? "127.0.0.1";
  const host = rawHost === "0.0.0.0" ? "127.0.0.1" : rawHost === "::" || rawHost === "[::]" ? "[::1]" : rawHost.includes(":") && !rawHost.startsWith("[") ? `[${rawHost}]` : rawHost;
  return `http://${host}:${rawPort}`;
};
var forkSessionViaHttp = async (sessionID) => {
  const password = process.env.OPENCODE_PASSWORD || process.env.OPENCODE_SERVER_PASSWORD || "";
  const headers = { "content-type": "application/json" };
  if (password)
    headers.authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const response = await fetch(`${resolveOpenCodeBaseUrl()}/api/session/${encodeURIComponent(sessionID)}/fork`, {
    method: "POST",
    headers,
    body: "{}",
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`session fork failed (${response.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`);
  }
  const payload = await response.json();
  if (!payload.data?.id)
    throw new Error("session fork returned no session id");
  return payload.data;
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
        workerSessionId: { type: "string" },
        btw: { type: "boolean" },
        forkSessionId: { type: "string" }
      }, ["ok"])
    },
    handleCommand: {
      input: jsonObject({ chatId: { type: "string" }, text: { type: "string" }, messageId: { type: "string" } }, ["chatId", "text"]),
      output: jsonObject({ ok: { type: "boolean" }, reply: { type: "string" }, error: { type: "string" } }, ["ok"])
    },
    touch: {
      input: jsonObject({ chatId: { type: "string" } }, ["chatId"]),
      output: jsonObject({ ok: { type: "boolean" }, error: { type: "string" } }, ["ok"])
    }
  },
  events: {}
};
var createRouterRuntime = (ctx, options = {}) => {
  const db = getDb();
  const btwDefault = options.btwDefault === true;
  const roleCache = new Map;
  const executions = new Map;
  const pendingWorkerInputs = new Map;
  const btwSessions = new Map;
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
  const sessionBindingForEvent = (sessionID) => currentBindingForSession(sessionID) ?? btwSessions.get(sessionID)?.binding ?? null;
  const forkWorkerSession = async (sessionID) => {
    if (typeof ctx.session.fork === "function")
      return await ctx.session.fork({ sessionID });
    return await forkSessionViaHttp(sessionID);
  };
  const effectiveChatMode = (chatId) => getChatMode(db, chatId) ?? (btwDefault ? "btw" : "normal");
  const setChatModeOverride = (chatId, mode) => {
    if (mode === (btwDefault ? "btw" : "normal"))
      deleteChatMode(db, chatId);
    else
      setChatMode(db, chatId, mode);
  };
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
  const removeForkSession = async (sessionID) => {
    if (!ctx.session.remove)
      return;
    try {
      await ctx.session.remove({ sessionID });
    } catch (error) {
      const message = errorOf(error);
      if (!/not found/i.test(message))
        console.error(`[opencode-router] failed to remove btw session ${sessionID}: ${message}`);
    }
  };
  const cleanupBtwSessionsForBinding = async (bindingId) => {
    for (const [sessionID, btw] of [...btwSessions]) {
      if (btw.binding.id !== bindingId)
        continue;
      btwSessions.delete(sessionID);
      clearSessionState(sessionID);
      await removeForkSession(sessionID);
    }
  };
  const runBtw = async (binding, question, messageId) => {
    let fork;
    try {
      fork = await forkWorkerSession(binding.workerSessionId);
    } catch (error) {
      return { ok: false, error: `btw_fork_failed: ${errorOf(error)}` };
    }
    try {
      await ctx.session.update({ sessionID: fork.id, archived: true });
    } catch (error) {
      await removeForkSession(fork.id);
      return { ok: false, error: `btw_archive_failed: ${errorOf(error)}` };
    }
    const btw = { binding, pending: false };
    btwSessions.set(fork.id, btw);
    try {
      await ctx.session.prompt({
        sessionID: fork.id,
        text: question,
        ...messageId ? { id: deterministicMessageId("btw", messageId) } : {}
      });
      btw.pending = true;
    } catch (error) {
      btwSessions.delete(fork.id);
      await removeForkSession(fork.id);
      return { ok: false, error: `btw_prompt_failed: ${errorOf(error)}` };
    }
    updateBindingLastActive(db, binding.id, Date.now());
    return { ok: true, forkSessionId: fork.id };
  };
  const detachBinding = async (binding) => {
    clearSessionState(binding.routerSessionId);
    clearSessionState(binding.workerSessionId);
    await cleanupBtwSessionsForBinding(binding.id);
    const removed = await removeRouterSession(binding.routerSessionId);
    if (!removed)
      throw new Error(`router_session_remove_failed: ${binding.routerSessionId}`);
    deleteBinding(db, binding.id);
    roleCache.delete(binding.routerSessionId);
  };
  const cleanupDeletedSession = async (sessionID) => {
    if (btwSessions.has(sessionID)) {
      btwSessions.delete(sessionID);
      clearSessionState(sessionID);
      return;
    }
    const routerBinding = getBindingBySession(db, sessionID);
    if (routerBinding) {
      clearSessionState(routerBinding.routerSessionId);
      clearSessionState(routerBinding.workerSessionId);
      await cleanupBtwSessionsForBinding(routerBinding.id);
      deleteBinding(db, routerBinding.id);
      roleCache.delete(routerBinding.routerSessionId);
      return;
    }
    const workerBinding = getBindingByWorkerSession(db, sessionID);
    if (workerBinding) {
      clearSessionState(workerBinding.workerSessionId);
      clearSessionState(workerBinding.routerSessionId);
      await cleanupBtwSessionsForBinding(workerBinding.id);
      deleteBinding(db, workerBinding.id);
      roleCache.delete(workerBinding.routerSessionId);
      removeRouterSession(workerBinding.routerSessionId);
      return;
    }
    clearSessionState(sessionID);
    roleCache.delete(sessionID);
  };
  const attachWorkerToChat = async (workerSessionID, rawChat, channel = "local") => {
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
      channel,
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
      payload: JSON.stringify({ sessionID: binding.routerSessionId, messageID, text: stripHarnessTag(text), chatId: binding.chatId }),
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
      const binding = sessionBindingForEvent(sessionID);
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
      const binding = sessionBindingForEvent(sessionID);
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
      const binding = sessionBindingForEvent(sessionID);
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
          const text = stripHarnessTag(final.text);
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
    const btw = btwSessions.get(sessionID);
    if (btw) {
      if (state.bindingId !== btw.binding.id)
        return;
      btwSessions.delete(sessionID);
      if (event.type === "session.execution.succeeded") {
        const finals = await resolveFinalAssistants(sessionID, state);
        const cleanedReplies = finals.map((reply) => ({ ...reply, text: stripHarnessTag(reply.text) })).filter((reply) => reply.text.length > 0);
        if (cleanedReplies.length > 0) {
          for (const reply of cleanedReplies) {
            await wakeRouter(btw.binding, `[btw reply]
${reply.text}`, `btw_reply:${sessionID}:${reply.messageID}`);
          }
        } else if (btw.pending) {
          await wakeRouter(btw.binding, `[btw reply]
(btw finished without a text reply)`, `btw_empty:${sessionID}:${event.id ?? Date.now()}`);
        }
      } else if (event.type === "session.execution.failed") {
        await wakeRouter(btw.binding, `[btw failed]
${errorText(data.error)}`, `btw_failed:${sessionID}:${event.id ?? Date.now()}`);
      } else {
        const reason = typeof data.reason === "string" ? data.reason : "unknown";
        await wakeRouter(btw.binding, `[btw interrupted]
${reason}`, `btw_interrupted:${sessionID}:${event.id ?? Date.now()}`);
      }
      await removeForkSession(sessionID);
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
      const cleanedReplies = replies.map((reply) => ({ ...reply, text: stripHarnessTag(reply.text) })).filter((reply) => reply.text.length > 0);
      if (cleanedReplies.length > 0) {
        for (const reply of cleanedReplies) {
          await wakeRouter(workerBinding, `[worker reply]
${reply.text}`, `worker_reply:${sessionID}:${reply.messageID}`);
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
        const filename = requestedName ? basename2(requestedName) : basename2(target);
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
      if (effectiveChatMode(chatId) === "btw") {
        const btw = await runBtw(binding, text, messageId);
        if (!btw.ok)
          return { ok: false, error: btw.error };
        return {
          ok: true,
          bindingId: binding.id,
          routerSessionId: binding.routerSessionId,
          workerSessionId: binding.workerSessionId,
          btw: true,
          forkSessionId: btw.forkSessionId
        };
      }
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
    handleCommand: async (input) => {
      const chatId = typeof input.chatId === "string" ? input.chatId.trim() : "";
      const text = typeof input.text === "string" ? input.text.trim() : "";
      const messageId = typeof input.messageId === "string" && input.messageId.trim() ? input.messageId.trim() : undefined;
      if (!chatId || !text)
        return { ok: false, error: "chatId and text are required", reply: "命令格式错误。" };
      const match = text.match(/^(\/\S+)(?:\s+([\s\S]*))?$/);
      const command = (match?.[1] ?? "").toLowerCase();
      const argsText = (match?.[2] ?? "").trim();
      const args = argsText ? argsText.split(/\s+/) : [];
      if (command === "/help") {
        return {
          ok: true,
          reply: [
            "**Router 命令**",
            "- `/attach ses_xxx` 绑定当前会话到一个 OpenCode session",
            "- `/detach` 解除当前会话绑定（保留 worker session）",
            "- `/status` 查看当前绑定状态",
            "- `/btw <question>` 即时 fork 当前 worker 做旁支探索，不向主 worker 追加消息",
            "- `/main` 回到主 worker 模式（当 btwDefault=true 时退出默认 btw 模式）",
            "- `/help` 显示本帮助"
          ].join(`
`)
        };
      }
      if (command === "/btw") {
        const question = argsText;
        const binding = getBindingByChat(db, chatId);
        if (!binding)
          return { ok: false, error: "chat_not_bound", reply: "当前会话还没有绑定任何 worker session。" };
        if (!question) {
          if (!btwDefault)
            return { ok: false, error: "usage: /btw <question>", reply: "用法：`/btw <问题>`" };
          setChatModeOverride(chatId, "btw");
          return { ok: true, reply: "已切换为默认 btw 模式：后续消息会 fork worker 做旁支探索，发送 /main 回到主 worker 模式。" };
        }
        const btw = await runBtw(binding, question, messageId);
        if (!btw.ok)
          return { ok: false, error: btw.error, reply: `fork worker 失败：${btw.error}` };
        return { ok: true, reply: `正在 fork worker 进行旁支探索（fork session: ${btw.forkSessionId}），完成后返回结果。` };
      }
      if (command === "/main") {
        const binding = getBindingByChat(db, chatId);
        if (!binding)
          return { ok: false, error: "chat_not_bound", reply: "当前会话还没有绑定任何 worker session。" };
        setChatModeOverride(chatId, "normal");
        updateBindingLastActive(db, binding.id, Date.now());
        return { ok: true, reply: "已切换回主 worker 模式：后续消息会正常交给 worker。" };
      }
      if (command === "/attach") {
        const sessionID = args.join(" ").trim();
        if (!sessionID)
          return { ok: false, error: "usage: /attach <sessionId>", reply: "用法：`/attach ses_xxx`" };
        const existing = getBindingByChat(db, chatId);
        if (existing) {
          return {
            ok: false,
            error: "chat_already_bound",
            reply: `当前会话已绑定到 worker session ${existing.workerSessionId}，先发送 /detach 解绑。`
          };
        }
        try {
          const binding = await attachWorkerToChat(sessionID, chatId, "wecom");
          return {
            ok: true,
            reply: `已绑定当前会话到 worker session ${binding.workerSessionId}（router session: ${binding.routerSessionId}）。`
          };
        } catch (error) {
          return { ok: false, error: errorOf(error), reply: `绑定失败：${errorOf(error)}` };
        }
      }
      if (command === "/detach") {
        const binding = getBindingByChat(db, chatId);
        if (!binding)
          return { ok: false, error: "chat_not_bound", reply: "当前会话还没有绑定任何 worker session。" };
        try {
          await detachBinding(binding);
          return { ok: true, reply: `已解除绑定，worker session ${binding.workerSessionId} 保留。` };
        } catch (error) {
          return { ok: false, error: errorOf(error), reply: `解绑失败：${errorOf(error)}` };
        }
      }
      if (command === "/status") {
        const binding = getBindingByChat(db, chatId);
        if (!binding) {
          return { ok: true, reply: "当前会话未绑定。发送 /attach ses_xxx 绑定一个 OpenCode session。" };
        }
        const pendingOutboxCount = listBindingSummaries(db).find((item) => item.id === binding.id)?.pendingOutboxCount ?? 0;
        const mode = effectiveChatMode(chatId);
        return {
          ok: true,
          reply: [
            "**当前会话绑定**",
            `- worker session: ${binding.workerSessionId}`,
            `- router session: ${binding.routerSessionId}`,
            `- 目录: ${binding.directory ?? "未知"}`,
            `- 模式: ${mode === "btw" ? "btw（默认 fork worker，/main 切回）" : "main（主 worker）"}`,
            `- 待发送消息: ${pendingOutboxCount}`
          ].join(`
`)
        };
      }
      return { ok: false, error: "unknown_command", reply: "未知命令，发送 /help 查看可用命令。" };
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
var createEmbeddedWecomRpc = () => ({
  inboundMessage: async (input) => {
    const runtime = wecomState().runtime;
    if (!runtime)
      return { ok: false, error: "plugin_not_ready" };
    return await runtime.handlers.inboundMessage(input);
  },
  drainOutbox: async (input = {}) => {
    const runtime = wecomState().runtime;
    if (!runtime)
      return { ok: false, outbox: [] };
    return await runtime.handlers.drainOutbox(input);
  },
  ackOutbox: async (input) => {
    const runtime = wecomState().runtime;
    if (!runtime)
      return { ok: false, error: "plugin_not_ready" };
    return await runtime.handlers.ackOutbox(input);
  },
  handleCommand: async (input) => {
    const runtime = wecomState().runtime;
    if (!runtime)
      return { ok: false, error: "plugin_not_ready", reply: "Router 插件尚未就绪，请稍后重试。" };
    return await runtime.handlers.handleCommand(input);
  }
});
var startEmbeddedWecom = (ctx, runtime, wecomConfig) => {
  const state = wecomState();
  state.ctx = ctx;
  state.runtime = runtime;
  if (state.adapter)
    return;
  try {
    if (!wecomConfig)
      return;
    const wecomLogger = {
      info: (message) => console.log(`[opencode-router:wecom] ${message}`),
      warn: (message) => console.warn(`[opencode-router:wecom] ${message}`),
      error: (message) => console.error(`[opencode-router:wecom] ${message}`),
      debug: process.env.OPENCODE_ROUTER_WECOM_DEBUG === "1" ? (message) => console.debug(`[opencode-router:wecom] ${message}`) : undefined
    };
    const client = new WeComWsClient({
      botId: wecomConfig.botId,
      secret: wecomConfig.secret,
      wsUrl: wecomConfig.wsUrl,
      heartbeatIntervalMs: wecomConfig.heartbeatIntervalMs,
      requestTimeoutMs: wecomConfig.requestTimeoutMs,
      logger: wecomLogger
    });
    const adapter = createWecomAdapter({
      client,
      rpc: createEmbeddedWecomRpc(),
      logger: wecomLogger,
      pollIntervalMs: wecomConfig.pollIntervalMs
    });
    state.adapter = adapter;
    adapter.start();
    wecomLogger.info(`adapter started for bot ${wecomConfig.botId.slice(0, 8)}…`);
  } catch (error) {
    console.error(`[opencode-router] failed to start WeCom adapter: ${errorOf(error)}`);
  }
};
var src_default = {
  id: PLUGIN_ID,
  setup: async (ctx) => {
    let wecomConfig = null;
    try {
      wecomConfig = loadWecomConfig();
    } catch (error) {
      console.error(`[opencode-router] failed to load WeCom config: ${errorOf(error)}`);
    }
    const runtime = createRouterRuntime(ctx, { btwDefault: wecomConfig?.btwDefault ?? false });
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
    startEmbeddedWecom(ctx, runtime, wecomConfig);
    return () => {
      controller.abort();
    };
  }
};
export {
  createRouterRuntime,
  src_default as default,
  forkSessionViaHttp,
  stopEmbeddedWecomForTests
};
