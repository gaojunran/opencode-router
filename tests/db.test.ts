import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ackOutbox,
  deleteBinding,
  getBindingByChat,
  getOutboxByKey,
  getTaskById,
  getTaskByWorkerSession,
  insertBinding,
  insertOutbox,
  insertTask,
  listBindingSummaries,
  listOutbox,
  listTasks,
  openRouterDb,
  readSchemaVersion,
  updateTaskStatus,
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
  previousPermissions: null,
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

    insertTask(db, {
      id: 'task_1',
      bindingId: 'bind_1',
      routerSessionId: 'ses_1',
      workerSessionId: 'ses_w1',
      title: 'Fix bug',
      status: 'running',
      createdAt: 1000,
      updatedAt: 1000,
      completedAt: null,
    });
    const firstOutbox = insertOutbox(db, {
      id: 'out_1',
      bindingId: 'bind_1',
      routerSessionId: 'ses_1',
      kind: 'router_reply',
      payload: '{}',
      idempotencyKey: 'key_1',
      createdAt: 1000,
    });
    expect(firstOutbox.inserted).toBe(true);
    const duplicateOutbox = insertOutbox(db, {
      id: 'out_2',
      bindingId: 'bind_1',
      routerSessionId: 'ses_1',
      kind: 'router_reply',
      payload: '{}',
      idempotencyKey: 'key_1',
      createdAt: 1001,
    });
    expect(duplicateOutbox.inserted).toBe(false);
    expect(duplicateOutbox.row.id).toBe('out_1');

    const summaries = listBindingSummaries(db);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]?.activeTaskCount).toBe(1);
    expect(summaries[0]?.pendingOutboxCount).toBe(1);

    expect(listTasks(db, { bindingId: 'bind_1' })[0]?.workerSessionId).toBe('ses_w1');
    expect(getTaskById(db, 'task_1')?.status).toBe('running');
    expect(getTaskByWorkerSession(db, 'ses_w1')?.id).toBe('task_1');
    updateTaskStatus(db, 'task_1', 'completed', 2000);
    expect(getTaskById(db, 'task_1')?.completedAt).toBe(2000);
    expect(listBindingSummaries(db)[0]?.activeTaskCount).toBe(0);

    expect(getOutboxByKey(db, 'key_1')?.status).toBe('pending');
    expect(ackOutbox(db, 'out_1', 3000)).toBe(true);
    expect(ackOutbox(db, 'out_1', 3001)).toBe(false);
    expect(listOutbox(db, { status: 'pending' })).toEqual([]);
    expect(listOutbox(db, { status: 'delivered' })[0]?.deliveredAt).toBe(3000);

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
