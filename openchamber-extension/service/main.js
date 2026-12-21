// openchamber-extension/service/main.ts
import { timingSafeEqual } from "node:crypto";
import { existsSync as existsSync2, realpathSync } from "node:fs";
import http from "node:http";
import { resolve as resolve2 } from "node:path";
import { fileURLToPath } from "node:url";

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
var readSchemaVersion = (db) => {
  try {
    const row = db.prepare("SELECT version FROM schema_version ORDER BY rowid DESC LIMIT 1").get();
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
  workerSessionId: row.worker_session_id,
  directory: row.directory,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  lastActiveAt: row.last_active_at
});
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
    compatible: db !== null && dbVersion === SCHEMA_VERSION
  };
};
var buildBindingsPayload = () => {
  const observedAt = new Date().toISOString();
  const path = resolveRouterDbPath();
  if (!existsSync2(path)) {
    return {
      observedAt,
      ready: false,
      reason: "database-missing",
      schema: schemaInfo(null),
      bindings: []
    };
  }
  let db = null;
  try {
    db = openRouterDb({ readOnly: true, path });
    const schema = schemaInfo(db);
    if (!schema.compatible) {
      return {
        observedAt,
        ready: false,
        reason: schema.dbVersion === null ? "schema-unversioned" : `schema-drift-${schema.dbVersion}-vs-${schema.supportedVersion}`,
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
  } catch (error) {
    return {
      observedAt,
      ready: false,
      reason: `database-query-failed: ${reasonOf(error)}`,
      schema: schemaInfo(db),
      bindings: []
    };
  } finally {
    db?.close();
  }
};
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
var isEntry = () => {
  if (!process.argv[1])
    return false;
  try {
    return realpathSync(resolve2(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};
if (isEntry()) {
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
  createRouterService
};
