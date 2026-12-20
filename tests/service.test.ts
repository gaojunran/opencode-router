import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { insertBinding, insertTask, openRouterDb } from '../shared/db.ts';
import { createRouterService } from '../openchamber-extension/service/main.ts';
import type { BindingsPayload } from '../shared/types.ts';

const dirs: string[] = [];
const servers: Array<{ close: (callback?: () => void) => unknown }> = [];

const tempDb = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'opencode-router-service-test-'));
  dirs.push(dir);
  return join(dir, 'router.db');
};

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('router extension service', () => {
  test('serves bindings with auth and reports missing database', async () => {
    const dbPath = tempDb();
    process.env.OPENCODE_ROUTER_DB = dbPath;
    const db = openRouterDb({ path: dbPath });
    insertBinding(db, {
      id: 'bind_1',
      chatId: 'chat:1',
      channel: 'test',
      chatTitle: 'Test group',
      routerSessionId: 'ses_router',
      directory: '/tmp/project',
      wasArchived: false,
      previousPermissions: null,
      createdAt: 1000,
      updatedAt: 1000,
      lastActiveAt: 1000,
    });
    insertTask(db, {
      id: 'task_1',
      bindingId: 'bind_1',
      routerSessionId: 'ses_router',
      workerSessionId: 'ses_worker',
      title: 'Test task',
      status: 'running',
      createdAt: 1000,
      updatedAt: 1000,
      completedAt: null,
    });
    db.close();

    const server = createRouterService('secret');
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    const unauthorized = await fetch(`http://127.0.0.1:${port}/bindings`);
    expect(unauthorized.status).toBe(401);

    const response = await fetch(`http://127.0.0.1:${port}/bindings`, {
      headers: { Authorization: 'Bearer secret' },
    });
    expect(response.status).toBe(200);
    const payload = await response.json() as BindingsPayload;
    expect(payload.ready).toBe(true);
    expect(payload.bindings).toHaveLength(1);
    expect(payload.bindings[0]?.routerSessionId).toBe('ses_router');
    expect(payload.bindings[0]?.activeTaskCount).toBe(1);

    const tasksResponse = await fetch(`http://127.0.0.1:${port}/tasks?bindingId=bind_1`, {
      headers: { Authorization: 'Bearer secret' },
    });
    expect(tasksResponse.status).toBe(200);
    const tasksPayload = await tasksResponse.json() as { ready: boolean; tasks: Array<{ id: string }> };
    expect(tasksPayload.ready).toBe(true);
    expect(tasksPayload.tasks[0]?.id).toBe('task_1');

    process.env.OPENCODE_ROUTER_DB = join(tempDb(), 'missing.db');
    const missing = await fetch(`http://127.0.0.1:${port}/bindings`, {
      headers: { Authorization: 'Bearer secret' },
    });
    const missingPayload = await missing.json() as BindingsPayload;
    expect(missingPayload.ready).toBe(false);
    expect(missingPayload.reason).toBe('database-missing');
    expect(missingPayload.bindings).toEqual([]);
  });
});
