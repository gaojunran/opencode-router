import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  SCHEMA_VERSION,
  type BindingRow,
  type BindingSummary,
  type ChatMode,
  type OutboxRow,
  type OutboxStatus,
  type WakeRow,
} from './types.ts';

const SCHEMA_SQL = `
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

const routerDataDir = (): string => join(process.env.HOME || homedir(), '.local/share/opencode-router');
const routerConfigPath = (): string => join(routerDataDir(), 'config.json');
const defaultRouterDbPath = (): string => join(routerDataDir(), 'router.db');

export const resolveRouterDbPath = (): string => {
  const envPath = process.env.OPENCODE_ROUTER_DB;
  if (envPath) return resolve(envPath);
  try {
    const parsed = JSON.parse(readFileSync(routerConfigPath(), 'utf8')) as { dbPath?: unknown };
    if (typeof parsed.dbPath === 'string' && parsed.dbPath.trim()) return resolve(parsed.dbPath);
  } catch {
    // No shared config yet; fall through to the default path.
  }
  return defaultRouterDbPath();
};

export const persistRouterDbPath = (dbPath: string): void => {
  const absolute = resolve(dbPath);
  try {
    mkdirSync(routerDataDir(), { recursive: true });
    writeFileSync(routerConfigPath(), `${JSON.stringify({ dbPath: absolute }, null, 2)}\n`);
  } catch (error) {
    console.error(`[opencode-router] failed to persist database path config: ${error instanceof Error ? error.message : String(error)}`);
  }
};

const tableNames = (db: DatabaseSync): Set<string> => {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name?: unknown }>;
  return new Set(rows.map((row) => String(row.name)));
};

const migrate = (db: DatabaseSync): void => {
  db.exec('BEGIN IMMEDIATE');
  try {
    const tables = tableNames(db);
    const hasVersionTable = tables.has('schema_version');
    let version: number | null = null;
    if (hasVersionTable) {
      const row = db.prepare('SELECT version FROM schema_version ORDER BY rowid DESC LIMIT 1').get() as { version?: unknown } | undefined;
      if (typeof row?.version === 'number') version = row.version;
    }

    if (version !== null && version > SCHEMA_VERSION) {
      throw new Error(`router database schema version ${version} is newer than supported version ${SCHEMA_VERSION}`);
    }

    const hasLegacyTables = ['bindings', 'outbox', 'tasks'].some((name) => tables.has(name));
    if (version === SCHEMA_VERSION) {
      db.exec(SCHEMA_SQL);
    } else if (version === 2) {
      db.exec(SCHEMA_SQL);
      db.prepare('UPDATE schema_version SET version = ? WHERE id = 1').run(SCHEMA_VERSION);
    } else if (version !== null || hasLegacyTables || hasVersionTable) {
      // v1 router-first databases and unversioned legacy tables are intentionally discarded.
      db.exec('DROP TABLE IF EXISTS tasks; DROP TABLE IF EXISTS outbox; DROP TABLE IF EXISTS wakes; DROP TABLE IF EXISTS bindings; DROP TABLE IF EXISTS chat_modes; DROP TABLE IF EXISTS schema_version;');
      db.exec(SCHEMA_SQL);
      db.prepare('INSERT INTO schema_version (id, version) VALUES (1, ?)').run(SCHEMA_VERSION);
    } else {
      db.exec(SCHEMA_SQL);
      db.prepare('INSERT INTO schema_version (id, version) VALUES (1, ?)').run(SCHEMA_VERSION);
    }
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Keep the original migration error.
    }
    throw error;
  }
};

export const openRouterDb = (options: { readOnly?: boolean; path?: string } = {}): DatabaseSync => {
  const path = options.path ?? resolveRouterDbPath();
  if (!options.readOnly) mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { readOnly: Boolean(options.readOnly) });
  db.exec('PRAGMA busy_timeout = 5000');
  if (!options.readOnly) {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    migrate(db);
  }
  return db;
};

export const readSchemaVersion = (db: DatabaseSync): number | null => {
  try {
    const row = db.prepare('SELECT version FROM schema_version ORDER BY rowid DESC LIMIT 1').get() as { version?: unknown } | undefined;
    return typeof row?.version === 'number' ? row.version : null;
  } catch {
    return null;
  }
};

type BindingDbRow = {
  id: string;
  chat_id: string;
  channel: string;
  chat_title: string | null;
  router_session_id: string;
  worker_session_id: string;
  directory: string | null;
  created_at: number;
  updated_at: number;
  last_active_at: number | null;
};

const toBinding = (row: BindingDbRow): BindingRow => ({
  id: row.id,
  chatId: row.chat_id,
  channel: row.channel,
  chatTitle: row.chat_title,
  routerSessionId: row.router_session_id,
  workerSessionId: row.worker_session_id,
  directory: row.directory,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  lastActiveAt: row.last_active_at,
});

export const listBindings = (db: DatabaseSync): BindingRow[] => {
  const rows = db.prepare('SELECT * FROM bindings ORDER BY created_at ASC').all() as unknown as BindingDbRow[];
  return rows.map(toBinding);
};

export const getBindingById = (db: DatabaseSync, id: string): BindingRow | null => {
  const row = db.prepare('SELECT * FROM bindings WHERE id = ?').get(id) as unknown as BindingDbRow | undefined;
  return row ? toBinding(row) : null;
};

export const getBindingByChat = (db: DatabaseSync, chatId: string): BindingRow | null => {
  const row = db.prepare('SELECT * FROM bindings WHERE chat_id = ?').get(chatId) as unknown as BindingDbRow | undefined;
  return row ? toBinding(row) : null;
};

export const getBindingBySession = (db: DatabaseSync, routerSessionId: string): BindingRow | null => {
  const row = db.prepare('SELECT * FROM bindings WHERE router_session_id = ?').get(routerSessionId) as unknown as BindingDbRow | undefined;
  return row ? toBinding(row) : null;
};

export const getBindingByWorkerSession = (db: DatabaseSync, workerSessionId: string): BindingRow | null => {
  const row = db.prepare('SELECT * FROM bindings WHERE worker_session_id = ?').get(workerSessionId) as unknown as BindingDbRow | undefined;
  return row ? toBinding(row) : null;
};

export const insertBinding = (db: DatabaseSync, binding: BindingRow): void => {
  db.prepare(`
    INSERT INTO bindings (
      id, chat_id, channel, chat_title, router_session_id, worker_session_id, directory, created_at, updated_at, last_active_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    binding.id,
    binding.chatId,
    binding.channel,
    binding.chatTitle,
    binding.routerSessionId,
    binding.workerSessionId,
    binding.directory,
    binding.createdAt,
    binding.updatedAt,
    binding.lastActiveAt,
  );
};

export const deleteBinding = (db: DatabaseSync, id: string): void => {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("DELETE FROM outbox WHERE binding_id = ? AND status = 'pending'").run(id);
    db.prepare('DELETE FROM wakes WHERE binding_id = ?').run(id);
    db.prepare('DELETE FROM chat_modes WHERE chat_id = (SELECT chat_id FROM bindings WHERE id = ?)').run(id);
    db.prepare('DELETE FROM bindings WHERE id = ?').run(id);
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Keep the original delete error.
    }
    throw error;
  }
};

export const updateBindingLastActive = (db: DatabaseSync, id: string, at: number): void => {
  db.prepare('UPDATE bindings SET last_active_at = ?, updated_at = ? WHERE id = ?').run(at, at, id);
};

export const updateBindingDirectory = (db: DatabaseSync, id: string, directory: string): void => {
  db.prepare('UPDATE bindings SET directory = ?, updated_at = ? WHERE id = ?').run(directory, Date.now(), id);
};

export const getChatMode = (db: DatabaseSync, chatId: string): ChatMode | null => {
  const row = db.prepare('SELECT mode FROM chat_modes WHERE chat_id = ?').get(chatId) as { mode?: unknown } | undefined;
  return row?.mode === 'normal' || row?.mode === 'btw' ? row.mode : null;
};

export const setChatMode = (db: DatabaseSync, chatId: string, mode: ChatMode): void => {
  db.prepare(`
    INSERT INTO chat_modes (chat_id, mode, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(chat_id) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at
  `).run(chatId, mode, Date.now());
};

export const deleteChatMode = (db: DatabaseSync, chatId: string): void => {
  db.prepare('DELETE FROM chat_modes WHERE chat_id = ?').run(chatId);
};

export const listBindingSummaries = (db: DatabaseSync): BindingSummary[] => {
  const rows = db.prepare(`
    SELECT
      b.*,
      (SELECT COUNT(*) FROM outbox o WHERE o.binding_id = b.id AND o.status = 'pending') AS pending_outbox_count
    FROM bindings b
    ORDER BY b.created_at ASC
  `).all() as unknown as Array<BindingDbRow & { pending_outbox_count: number }>;
  return rows.map((row) => ({
    ...toBinding(row),
    pendingOutboxCount: Number(row.pending_outbox_count),
  }));
};

type OutboxDbRow = {
  id: string;
  binding_id: string | null;
  router_session_id: string | null;
  kind: string;
  payload: string;
  idempotency_key: string;
  status: string;
  created_at: number;
  delivered_at: number | null;
};

const toOutbox = (row: OutboxDbRow): OutboxRow => ({
  id: row.id,
  bindingId: row.binding_id,
  routerSessionId: row.router_session_id,
  kind: row.kind,
  payload: row.payload,
  idempotencyKey: row.idempotency_key,
  status: row.status as OutboxStatus,
  createdAt: row.created_at,
  deliveredAt: row.delivered_at,
});

export const getOutboxByKey = (db: DatabaseSync, idempotencyKey: string): OutboxRow | null => {
  const row = db.prepare('SELECT * FROM outbox WHERE idempotency_key = ?').get(idempotencyKey) as unknown as OutboxDbRow | undefined;
  return row ? toOutbox(row) : null;
};

export const insertOutbox = (db: DatabaseSync, row: Omit<OutboxRow, 'status' | 'deliveredAt'>): { row: OutboxRow; inserted: boolean } => {
  const result = db.prepare(`
    INSERT OR IGNORE INTO outbox (id, binding_id, router_session_id, kind, payload, idempotency_key, status, created_at, delivered_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL)
  `).run(row.id, row.bindingId, row.routerSessionId, row.kind, row.payload, row.idempotencyKey, row.createdAt);
  const stored = getOutboxByKey(db, row.idempotencyKey);
  if (!stored) throw new Error('outbox insert failed');
  return { row: stored, inserted: Number(result.changes) > 0 };
};

export const ackOutbox = (db: DatabaseSync, id: string, deliveredAt: number): boolean => {
  const result = db.prepare("UPDATE outbox SET status = 'delivered', delivered_at = ? WHERE id = ? AND status = 'pending'").run(deliveredAt, id);
  return Number(result.changes) > 0;
};

export const listOutbox = (db: DatabaseSync, filter: { status?: OutboxStatus } = {}): OutboxRow[] => {
  const rows = filter.status
    ? db.prepare('SELECT * FROM outbox WHERE status = ? ORDER BY created_at ASC').all(filter.status) as unknown as OutboxDbRow[]
    : db.prepare('SELECT * FROM outbox ORDER BY created_at ASC').all() as unknown as OutboxDbRow[];
  return rows.map(toOutbox);
};

export const drainOutboxRows = (db: DatabaseSync, limit: number, ack: boolean): OutboxRow[] => {
  if (!ack) return listOutbox(db, { status: 'pending' }).slice(0, limit);
  db.exec('BEGIN IMMEDIATE');
  try {
    const rows = listOutbox(db, { status: 'pending' }).slice(0, limit);
    const now = Date.now();
    for (const row of rows) ackOutbox(db, row.id, now);
    db.exec('COMMIT');
    return rows.map((row) => ({ ...row, status: 'delivered' as const, deliveredAt: now }));
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Keep the original drain error.
    }
    throw error;
  }
};

type WakeDbRow = {
  id: string;
  binding_id: string | null;
  router_session_id: string;
  worker_session_id: string | null;
  text: string;
  idempotency_key: string;
  status: string;
  created_at: number;
  delivered_at: number | null;
};

const toWake = (row: WakeDbRow): WakeRow => ({
  id: row.id,
  bindingId: row.binding_id,
  routerSessionId: row.router_session_id,
  workerSessionId: row.worker_session_id,
  text: row.text,
  idempotencyKey: row.idempotency_key,
  status: row.status as OutboxStatus,
  createdAt: row.created_at,
  deliveredAt: row.delivered_at,
});

export const getWakeByKey = (db: DatabaseSync, idempotencyKey: string): WakeRow | null => {
  const row = db.prepare('SELECT * FROM wakes WHERE idempotency_key = ?').get(idempotencyKey) as unknown as WakeDbRow | undefined;
  return row ? toWake(row) : null;
};

export const insertWake = (
  db: DatabaseSync,
  row: Omit<WakeRow, 'status' | 'deliveredAt'>,
): { row: WakeRow; inserted: boolean } => {
  const result = db.prepare(`
    INSERT OR IGNORE INTO wakes (id, binding_id, router_session_id, worker_session_id, text, idempotency_key, status, created_at, delivered_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL)
  `).run(row.id, row.bindingId, row.routerSessionId, row.workerSessionId, row.text, row.idempotencyKey, row.createdAt);
  const stored = getWakeByKey(db, row.idempotencyKey);
  if (!stored) throw new Error('wake insert failed');
  return { row: stored, inserted: Number(result.changes) > 0 };
};

export const markWakeDelivered = (db: DatabaseSync, id: string, deliveredAt: number): boolean => {
  const result = db.prepare("UPDATE wakes SET status = 'delivered', delivered_at = ? WHERE id = ? AND status = 'pending'").run(deliveredAt, id);
  return Number(result.changes) > 0;
};

export const listPendingWakes = (db: DatabaseSync, limit = 100): WakeRow[] => {
  const rows = db.prepare("SELECT * FROM wakes WHERE status = 'pending' ORDER BY created_at ASC LIMIT ?").all(limit) as unknown as WakeDbRow[];
  return rows.map(toWake);
};

export const deletePendingWakesForRouter = (db: DatabaseSync, routerSessionId: string): void => {
  db.prepare("DELETE FROM wakes WHERE router_session_id = ? AND status = 'pending'").run(routerSessionId);
};

export const getDefaultRouterDbPath = defaultRouterDbPath;
export const getRouterConfigPath = routerConfigPath;
export const hasRouterConfig = (): boolean => existsSync(routerConfigPath());
