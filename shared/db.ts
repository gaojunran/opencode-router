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
  type TaskRow,
  type TaskStatus,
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
    db.exec(SCHEMA_SQL);
    const bindingColumns = db.prepare('PRAGMA table_info(bindings)').all() as unknown as Array<{ name: string }>;
    if (!bindingColumns.some((column) => column.name === 'previous_permissions')) {
      db.exec('ALTER TABLE bindings ADD COLUMN previous_permissions TEXT');
    }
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
  directory: string | null;
  was_archived: number;
  previous_permissions: string | null;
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
  directory: row.directory,
  wasArchived: row.was_archived === 1,
  previousPermissions: row.previous_permissions ?? null,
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

export const insertBinding = (db: DatabaseSync, binding: BindingRow): void => {
  db.prepare(`
    INSERT INTO bindings (
      id, chat_id, channel, chat_title, router_session_id, directory, was_archived, previous_permissions, created_at, updated_at, last_active_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    binding.id,
    binding.chatId,
    binding.channel,
    binding.chatTitle,
    binding.routerSessionId,
    binding.directory,
    binding.wasArchived ? 1 : 0,
    binding.previousPermissions,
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
      (SELECT COUNT(*) FROM tasks t WHERE t.binding_id = b.id AND t.status = 'running') AS active_task_count,
      (SELECT COUNT(*) FROM outbox o WHERE o.binding_id = b.id AND o.status = 'pending') AS pending_outbox_count
    FROM bindings b
    ORDER BY b.created_at ASC
  `).all() as unknown as Array<BindingDbRow & { active_task_count: number; pending_outbox_count: number }>;
  return rows.map((row) => ({
    ...toBinding(row),
    activeTaskCount: Number(row.active_task_count),
    pendingOutboxCount: Number(row.pending_outbox_count),
  }));
};

type TaskDbRow = {
  id: string;
  binding_id: string;
  router_session_id: string;
  worker_session_id: string;
  title: string;
  status: string;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
};

const toTask = (row: TaskDbRow): TaskRow => ({
  id: row.id,
  bindingId: row.binding_id,
  routerSessionId: row.router_session_id,
  workerSessionId: row.worker_session_id,
  title: row.title,
  status: row.status as TaskStatus,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  completedAt: row.completed_at,
});

export const listTasks = (db: DatabaseSync, filter: { bindingId?: string; routerSessionId?: string } = {}): TaskRow[] => {
  const clauses: string[] = [];
  const values: string[] = [];
  if (filter.bindingId) {
    clauses.push('binding_id = ?');
    values.push(filter.bindingId);
  }
  if (filter.routerSessionId) {
    clauses.push('router_session_id = ?');
    values.push(filter.routerSessionId);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(`SELECT * FROM tasks ${where} ORDER BY created_at ASC`).all(...values) as unknown as TaskDbRow[];
  return rows.map(toTask);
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

export const getTaskById = (db: DatabaseSync, id: string): TaskRow | null => {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as unknown as TaskDbRow | undefined;
  return row ? toTask(row) : null;
};

export const getTaskByWorkerSession = (db: DatabaseSync, workerSessionId: string): TaskRow | null => {
  const row = db.prepare('SELECT * FROM tasks WHERE worker_session_id = ?').get(workerSessionId) as unknown as TaskDbRow | undefined;
  return row ? toTask(row) : null;
};

export const insertTask = (db: DatabaseSync, task: TaskRow): void => {
  db.prepare(`
    INSERT INTO tasks (id, binding_id, router_session_id, worker_session_id, title, status, created_at, updated_at, completed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    task.id,
    task.bindingId,
    task.routerSessionId,
    task.workerSessionId,
    task.title,
    task.status,
    task.createdAt,
    task.updatedAt,
    task.completedAt,
  );
};

export const updateTaskStatus = (db: DatabaseSync, id: string, status: TaskStatus, updatedAt: number): void => {
  const completedAt = status === 'running' ? null : updatedAt;
  db.prepare('UPDATE tasks SET status = ?, updated_at = ?, completed_at = ? WHERE id = ?').run(status, updatedAt, completedAt, id);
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
