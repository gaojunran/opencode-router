import { afterEach, describe, expect, test } from 'bun:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ackOutbox,
  deleteBinding,
  deleteChatMode,
  drainOutboxRows,
  getBindingByChat,
  getBindingByWorkerSession,
  getChatMode,
  getOutboxByKey,
  getWakeByKey,
  insertBinding,
  insertOutbox,
  insertWake,
  listBindingSummaries,
  listOutbox,
  listPendingWakes,
  markWakeDelivered,
  openRouterDb,
  readSchemaVersion,
  setChatMode,
  updateBindingDirectory,
} from '../shared/db.ts';
import { readRouterMetadata, withRouterMetadata, withoutRouterMetadata } from '../shared/metadata.ts';
import { SCHEMA_VERSION, type BindingRow } from '../shared/types.ts';

const dirs: string[] = [];
const tempDb = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'opencode-router-test-'));
  dirs.push(dir);
  return join(dir, 'router.db');
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const binding = (id: string, chatId: string, routerSessionId: string, workerSessionId: string): BindingRow => ({
  id,
  chatId,
  channel: 'test',
  chatTitle: 'Test group',
  routerSessionId,
  workerSessionId,
  directory: '/tmp/project',
  createdAt: 1000,
  updatedAt: 1000,
  lastActiveAt: 1000,
});

describe('router database', () => {
  test('creates schema and persists bindings and outbox', () => {
    const db = openRouterDb({ path: tempDb() });
    expect(readSchemaVersion(db)).toBe(SCHEMA_VERSION);

    insertBinding(db, binding('bind_1', 'chat:1', 'ses_router', 'ses_worker'));
    expect(getBindingByChat(db, 'chat:1')?.routerSessionId).toBe('ses_router');
    expect(getBindingByWorkerSession(db, 'ses_worker')?.chatId).toBe('chat:1');
    updateBindingDirectory(db, 'bind_1', '/tmp/moved');
    expect(getBindingByChat(db, 'chat:1')?.directory).toBe('/tmp/moved');

    const firstOutbox = insertOutbox(db, {
      id: 'out_1',
      bindingId: 'bind_1',
      routerSessionId: 'ses_router',
      kind: 'router_reply',
      payload: '{}',
      idempotencyKey: 'router_reply:msg_1',
      createdAt: 1000,
    });
    expect(firstOutbox.inserted).toBe(true);
    const duplicateOutbox = insertOutbox(db, {
      id: 'out_2',
      bindingId: 'bind_1',
      routerSessionId: 'ses_router',
      kind: 'router_reply',
      payload: '{}',
      idempotencyKey: 'router_reply:msg_1',
      createdAt: 1001,
    });
    expect(duplicateOutbox.inserted).toBe(false);
    expect(duplicateOutbox.row.id).toBe('out_1');

    const summaries = listBindingSummaries(db);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.pendingOutboxCount).toBe(1);
    expect(summaries[0]?.workerSessionId).toBe('ses_worker');

    expect(getOutboxByKey(db, 'router_reply:msg_1')?.status).toBe('pending');
    expect(ackOutbox(db, 'out_1', 3000)).toBe(true);
    expect(ackOutbox(db, 'out_1', 3001)).toBe(false);
    expect(listOutbox(db, { status: 'pending' })).toEqual([]);
    expect(listOutbox(db, { status: 'delivered' })[0]?.deliveredAt).toBe(3000);

    db.close();
  });

  test('deleteBinding removes pending outbox and wakes but keeps delivered rows', () => {
    const db = openRouterDb({ path: tempDb() });
    insertBinding(db, binding('bind_1', 'chat:1', 'ses_router', 'ses_worker'));
    insertOutbox(db, {
      id: 'out_pending',
      bindingId: 'bind_1',
      routerSessionId: 'ses_router',
      kind: 'router_reply',
      payload: '{}',
      idempotencyKey: 'router_reply:msg_pending',
      createdAt: 1000,
    });
    insertOutbox(db, {
      id: 'out_delivered',
      bindingId: 'bind_1',
      routerSessionId: 'ses_router',
      kind: 'router_reply',
      payload: '{}',
      idempotencyKey: 'router_reply:msg_delivered',
      createdAt: 1000,
    });
    ackOutbox(db, 'out_delivered', 2000);
    insertWake(db, {
      id: 'wake_1',
      bindingId: 'bind_1',
      routerSessionId: 'ses_router',
      workerSessionId: 'ses_worker',
      text: '[worker reply]\nhi',
      idempotencyKey: 'worker_reply:ses_worker:msg_1',
      createdAt: 1000,
    });
    setChatMode(db, 'chat:1', 'normal');

    deleteBinding(db, 'bind_1');

    expect(getBindingByChat(db, 'chat:1')).toBeNull();
    expect(getChatMode(db, 'chat:1')).toBeNull();
    expect(listOutbox(db, { status: 'pending' })).toEqual([]);
    expect(listOutbox(db, { status: 'delivered' }).map((row) => row.id)).toEqual(['out_delivered']);
    expect(listPendingWakes(db)).toEqual([]);
    expect(getWakeByKey(db, 'worker_reply:ses_worker:msg_1')).toBeNull();
    db.close();
  });

  test('drainOutboxRows with ack returns delivered rows and atomically marks them', () => {
    const db = openRouterDb({ path: tempDb() });
    insertBinding(db, binding('bind_1', 'chat:1', 'ses_router', 'ses_worker'));
    for (let i = 0; i < 3; i++) {
      insertOutbox(db, {
        id: `out_${i}`,
        bindingId: 'bind_1',
        routerSessionId: 'ses_router',
        kind: 'router_reply',
        payload: JSON.stringify({ i }),
        idempotencyKey: `router_reply:msg_${i}`,
        createdAt: 1000 + i,
      });
    }

    const claimed = drainOutboxRows(db, 2, true);
    expect(claimed).toHaveLength(2);
    expect(claimed.every((row) => row.status === 'delivered' && typeof row.deliveredAt === 'number')).toBe(true);
    expect(listOutbox(db, { status: 'pending' }).map((row) => row.id)).toEqual(['out_2']);
    expect(drainOutboxRows(db, 10, true).map((row) => row.id)).toEqual(['out_2']);
    expect(listOutbox(db, { status: 'pending' })).toEqual([]);
    db.close();
  });

  test('wake records are idempotent and can be marked delivered', () => {
    const db = openRouterDb({ path: tempDb() });
    insertBinding(db, binding('bind_1', 'chat:1', 'ses_router', 'ses_worker'));
    const first = insertWake(db, {
      id: 'wake_1',
      bindingId: 'bind_1',
      routerSessionId: 'ses_router',
      workerSessionId: 'ses_worker',
      text: '[worker reply]\nhi',
      idempotencyKey: 'worker_reply:ses_worker:msg_1',
      createdAt: 1000,
    });
    const duplicate = insertWake(db, {
      id: 'wake_2',
      bindingId: 'bind_1',
      routerSessionId: 'ses_router',
      workerSessionId: 'ses_worker',
      text: '[worker reply]\nhi',
      idempotencyKey: 'worker_reply:ses_worker:msg_1',
      createdAt: 1001,
    });
    expect(first.inserted).toBe(true);
    expect(duplicate.inserted).toBe(false);
    expect(duplicate.row.id).toBe('wake_1');
    expect(listPendingWakes(db)).toHaveLength(1);
    expect(markWakeDelivered(db, 'wake_1', 3000)).toBe(true);
    expect(listPendingWakes(db)).toEqual([]);
    expect(getWakeByKey(db, 'worker_reply:ses_worker:msg_1')?.deliveredAt).toBe(3000);
    db.close();
  });
});

describe('schema migration', () => {
  test('drops the removed router-first tables and upgrades to the current schema version', () => {
    const path = tempDb();
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE schema_version (version INTEGER NOT NULL);
      INSERT INTO schema_version (version) VALUES (1);
      CREATE TABLE bindings (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL UNIQUE, router_session_id TEXT NOT NULL UNIQUE);
      CREATE TABLE tasks (id TEXT PRIMARY KEY);
      CREATE TABLE outbox (id TEXT PRIMARY KEY);
    `);
    legacy.close();

    const db = openRouterDb({ path });
    expect(readSchemaVersion(db)).toBe(SCHEMA_VERSION);
    expect(listBindingSummaries(db)).toEqual([]);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>;
    expect(tables.map((table) => table.name)).toEqual(['bindings', 'chat_modes', 'outbox', 'schema_version', 'wakes']);
    db.close();
  });

  test('upgrades v2 databases in place without dropping bindings and adds chat modes', () => {
    const path = tempDb();
    const v2 = new DatabaseSync(path);
    v2.exec(`
      CREATE TABLE schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL);
      INSERT INTO schema_version (id, version) VALUES (1, 2);
      CREATE TABLE bindings (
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
      CREATE TABLE outbox (id TEXT PRIMARY KEY, binding_id TEXT, router_session_id TEXT, kind TEXT NOT NULL, payload TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, delivered_at INTEGER);
      CREATE TABLE wakes (id TEXT PRIMARY KEY, binding_id TEXT, router_session_id TEXT NOT NULL, worker_session_id TEXT, text TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, delivered_at INTEGER);
      INSERT INTO bindings VALUES ('bind_old', 'chat:old', 'wecom', 'Old', 'ses_router_old', 'ses_worker_old', '/tmp/old', 1, 1, 1);
    `);
    v2.close();

    const db = openRouterDb({ path });
    expect(readSchemaVersion(db)).toBe(SCHEMA_VERSION);
    expect(getBindingByChat(db, 'chat:old')?.workerSessionId).toBe('ses_worker_old');
    expect(getChatMode(db, 'chat:old')).toBeNull();
    setChatMode(db, 'chat:old', 'normal');
    expect(getChatMode(db, 'chat:old')).toBe('normal');
    setChatMode(db, 'chat:old', 'btw');
    expect(getChatMode(db, 'chat:old')).toBe('btw');
    deleteChatMode(db, 'chat:old');
    expect(getChatMode(db, 'chat:old')).toBeNull();
    db.close();
  });

  test('migrates unversioned legacy tables without crashing', () => {
    const path = tempDb();
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE bindings (id TEXT PRIMARY KEY, chat_id TEXT NOT NULL UNIQUE);
      CREATE TABLE outbox (id TEXT PRIMARY KEY);
    `);
    legacy.close();

    const db = openRouterDb({ path });
    expect(readSchemaVersion(db)).toBe(SCHEMA_VERSION);
    expect(listBindingSummaries(db)).toEqual([]);
    expect(() => db.prepare('SELECT worker_session_id FROM bindings').all()).not.toThrow();
    db.close();
  });

  test('refuses to open a database from a newer schema version without dropping data', () => {
    const path = tempDb();
    const db = openRouterDb({ path });
    insertBinding(db, binding('bind_1', 'chat:1', 'ses_router', 'ses_worker'));
    db.exec('UPDATE schema_version SET version = 4 WHERE id = 1');
    db.close();

    expect(() => openRouterDb({ path })).toThrow(/newer than supported/);
    const check = new DatabaseSync(path, { readOnly: true });
    expect((check.prepare('SELECT version FROM schema_version WHERE id = 1').get() as { version: number }).version).toBe(4);
    expect((check.prepare('SELECT COUNT(*) AS count FROM bindings').get() as { count: number }).count).toBe(1);
    check.close();
  });
});

describe('router metadata', () => {
  test('preserves unrelated metadata fields and removes only the router namespace', () => {
    const original = { hidden: false, openchamber: { kind: 'something' }, keep: 1 };
    const withRouter = withRouterMetadata(original, { version: 1, role: 'router', bindingId: 'bind_1', chatId: 'chat:1' });
    expect(withRouter.keep).toBe(1);
    expect(withRouter.hidden).toBe(false);
    expect(readRouterMetadata(withRouter)).toEqual({ version: 1, role: 'router', bindingId: 'bind_1', chatId: 'chat:1' });

    const without = withoutRouterMetadata(withRouter);
    expect(without).toEqual(original);
    expect(readRouterMetadata(without)).toBeNull();
    expect(readRouterMetadata({ agentRouter: { version: 2, role: 'router' } })).toBeNull();
    expect(readRouterMetadata({ agentRouter: { version: 1, role: 'worker' } })).toBeNull();
  });
});
