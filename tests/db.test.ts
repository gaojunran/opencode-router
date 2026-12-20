import { afterEach, describe, expect, test } from 'bun:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ackOutbox,
  deleteBinding,
  getBindingByChat,
  getBindingByWorkerSession,
  getOutboxByKey,
  insertBinding,
  insertOutbox,
  listBindingSummaries,
  listOutbox,
  openRouterDb,
  readSchemaVersion,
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

    deleteBinding(db, 'bind_1');
    expect(getBindingByChat(db, 'chat:1')).toBeNull();
    expect(listBindingSummaries(db)).toEqual([]);
    db.close();
  });
});

describe('schema migration', () => {
  test('drops the removed router-first tables and upgrades to schema version 2', () => {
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
    expect(tables.map((table) => table.name)).toEqual(['bindings', 'outbox', 'schema_version']);
    db.close();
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
