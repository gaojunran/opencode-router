import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  SCHEMA_VERSION,
  type BindingRow,
  type BindingSummary,
  type OutboxRow,
  type OutboxStatus,
} from './types.ts';

const SCHEMA_SQL = `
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

export const resolveRouterDbPath = (): string =>
  process.env.OPENCODE_ROUTER_DB || join(homedir(), '.local/share/opencode-router/router.db');

export const openRouterDb = (options: { readOnly?: boolean; path?: string } = {}): DatabaseSync => {
  const path = options.path ?? resolveRouterDbPath();
  if (!options.readOnly) mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { readOnly: Boolean(options.readOnly) });
  db.exec('PRAGMA busy_timeout = 5000');
  if (!options.readOnly) {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    const previous = (() => {
      try {
        return db.prepare('SELECT version FROM schema_version LIMIT 1').get() as { version?: number } | undefined;
      } catch {
        return undefined;
      }
    })();
    if (previous?.version !== undefined && previous.version !== SCHEMA_VERSION) {
      // The v1 router-first tables (tasks, old bindings) are intentionally discarded.
      db.exec('DROP TABLE IF EXISTS tasks; DROP TABLE IF EXISTS outbox; DROP TABLE IF EXISTS bindings; DROP TABLE IF EXISTS schema_version;');
    }
    db.exec(SCHEMA_SQL);
    const row = db.prepare('SELECT version FROM schema_version LIMIT 1').get() as { version?: number } | undefined;
    if (!row) {
      db.prepare('INSERT INTO schema_version (version) VALUES (?)').run(SCHEMA_VERSION);
    }
  }
  return db;
};

export const readSchemaVersion = (db: DatabaseSync): number | null => {
  try {
    const row = db.prepare('SELECT version FROM schema_version LIMIT 1').get() as { version?: number } | undefined;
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
  db.prepare('DELETE FROM bindings WHERE id = ?').run(id);
};

export const updateBindingLastActive = (db: DatabaseSync, id: string, at: number): void => {
  db.prepare('UPDATE bindings SET last_active_at = ?, updated_at = ? WHERE id = ?').run(at, at, id);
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
