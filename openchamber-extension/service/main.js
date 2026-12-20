// openchamber-extension/service/main.ts
import { timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import http from "node:http";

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
var readSchemaVersion = (db) => {
  try {
    const row = db.prepare("SELECT version FROM schema_version LIMIT 1").get();
    return typeof row?.version === "number" ? row.version : null;
  } catch {
    return null;
  }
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

// openchamber-extension/service/main.ts
var MAX_URL_LENGTH = 4096;
var json = (status, body) => ({ status, body });
var reasonOf = (error) => error instanceof Error ? error.message : String(error);
var authorized = (header, token) => {
  if (!header?.startsWith("Bearer "))
    return false;
  const supplied = Buffer.from(header.slice(7));
  const expected = Buffer.from(token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
};
var schemaInfo = (db) => {
  const dbVersion = db ? readSchemaVersion(db) : null;
  return {
    dbVersion,
    supportedVersion: SCHEMA_VERSION,
    compatible: dbVersion === null || dbVersion === SCHEMA_VERSION
  };
};
var withReadDb = (run) => {
  const path = resolveRouterDbPath();
  if (!existsSync(path))
    return run(null, "database-missing");
  let db = null;
  try {
    db = openRouterDb({ readOnly: true, path });
    return run(db);
  } catch (error) {
    return run(null, `database-open-failed: ${reasonOf(error)}`);
  } finally {
    db?.close();
  }
};
var buildBindingsPayload = () => withReadDb((db, reason) => {
  const observedAt = new Date().toISOString();
  const schema = schemaInfo(db);
  if (!db) {
    return {
      observedAt,
      ready: false,
      reason: reason ?? "database-unavailable",
      schema,
      bindings: []
    };
  }
  if (!schema.compatible) {
    return {
      observedAt,
      ready: false,
      reason: `schema-drift-${schema.dbVersion}-vs-${schema.supportedVersion}`,
      schema,
      bindings: []
    };
  }
  return {
    observedAt,
    ready: true,
    schema,
    bindings: listBindingSummaries(db)
  };
});
var buildTasksPayload = (query) => withReadDb((db, reason) => {
  const observedAt = new Date().toISOString();
  const schema = schemaInfo(db);
  if (!db) {
    return { observedAt, ready: false, reason: reason ?? "database-unavailable", schema, tasks: [] };
  }
  if (!schema.compatible) {
    return {
      observedAt,
      ready: false,
      reason: `schema-drift-${schema.dbVersion}-vs-${schema.supportedVersion}`,
      schema,
      tasks: []
    };
  }
  const bindingId = query.get("bindingId") || undefined;
  const routerSessionId = query.get("routerSessionId") || undefined;
  return { observedAt, ready: true, schema, tasks: listTasks(db, { bindingId, routerSessionId }) };
});
var createRouterService = (token) => {
  if (!token)
    throw new Error("service token is required");
  return http.createServer((request, response) => {
    const send = (reply) => {
      const body = JSON.stringify(reply.body);
      response.writeHead(reply.status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "content-length": Buffer.byteLength(body),
        "x-content-type-options": "nosniff"
      });
      response.end(body);
    };
    try {
      if ((request.url?.length ?? 0) > MAX_URL_LENGTH) {
        send(json(414, { error: "uri-too-long" }));
        return;
      }
      if (!authorized(request.headers.authorization, token)) {
        send(json(401, { error: "unauthorized" }));
        return;
      }
      if (request.method !== "GET") {
        send(json(405, { error: "method-not-allowed" }));
        return;
      }
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/health") {
        send(json(200, { ok: true, schemaVersion: SCHEMA_VERSION }));
        return;
      }
      if (url.pathname === "/bindings") {
        send(json(200, buildBindingsPayload()));
        return;
      }
      if (url.pathname === "/tasks") {
        send(json(200, buildTasksPayload(url.searchParams)));
        return;
      }
      send(json(404, { error: "not-found" }));
    } catch (error) {
      send(json(500, { error: "internal", reason: reasonOf(error) }));
    }
  });
};
var main = () => {
  const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
  const token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? "";
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) {
    throw new Error("OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required");
  }
  const server = createRouterService(token);
  server.listen(port, "127.0.0.1", () => {
    process.stdout.write(`opencode-router service listening on 127.0.0.1:${port}
`);
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
};
var isEntry = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isEntry) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`opencode-router service failed: ${reasonOf(error)}
`);
    process.exitCode = 1;
  }
}
export {
  buildBindingsPayload,
  buildTasksPayload,
  createRouterService
};
