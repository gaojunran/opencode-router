import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  deleteBinding,
  getBindingByChat,
  insertBinding,
  listBindingSummaries,
  listTasks,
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

const binding = (id: string, chatId: string, routerSessionId: string): BindingRow => ({
  id,
  chatId,
  channel: 'test',
  chatTitle: 'Test group',
  routerSessionId,
  directory: '/tmp/project',
  wasArchived: false,
  createdAt: 1000,
  updatedAt: 1000,
  lastActiveAt: 1000,
});

describe('router database', () => {
  test('creates schema and persists bindings', () => {
    const db = openRouterDb({ path: tempDb() });
    expect(readSchemaVersion(db)).toBe(SCHEMA_VERSION);

    insertBinding(db, binding('bind_1', 'chat:1', 'ses_1'));
    expect(getBindingByChat(db, 'chat:1')?.routerSessionId).toBe('ses_1');

    db.prepare(`
      INSERT INTO tasks (id, binding_id, router_session_id, worker_session_id, title, status, created_at, updated_at, completed_at)
      VALUES ('task_1', 'bind_1', 'ses_1', 'ses_w1', 'Fix bug', 'running', 1000, 1000, NULL)
    `).run();
    db.prepare(`
      INSERT INTO outbox (id, binding_id, router_session_id, kind, payload, idempotency_key, status, created_at, delivered_at)
      VALUES ('out_1', 'bind_1', 'ses_1', 'router_reply', '{}', 'key_1', 'pending', 1000, NULL)
    `).run();

    const summaries = listBindingSummaries(db);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.activeTaskCount).toBe(1);
    expect(summaries[0]?.pendingOutboxCount).toBe(1);

    expect(listTasks(db, { bindingId: 'bind_1' })[0]?.workerSessionId).toBe('ses_w1');

    deleteBinding(db, 'bind_1');
    expect(getBindingByChat(db, 'chat:1')).toBeNull();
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
  });
});
