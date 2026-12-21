import { afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { insertBinding, insertOutbox, openRouterDb } from '../shared/db.ts';
import { buildBindingsPayload, createRouterService } from '../openchamber-extension/service/main.ts';
import type { BindingsPayload } from '../shared/types.ts';

const dirs: string[] = [];
const servers: Array<{ close: (callback?: () => void) => unknown }> = [];
const originalDbEnv = process.env.OPENCODE_ROUTER_DB;

const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const tempDb = (): string => join(tempDir('opencode-router-service-test-'), 'router.db');

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (originalDbEnv === undefined) delete process.env.OPENCODE_ROUTER_DB;
  else process.env.OPENCODE_ROUTER_DB = originalDbEnv;
});

const seedBinding = (dbPath: string): void => {
  const db = openRouterDb({ path: dbPath });
  insertBinding(db, {
    id: 'bind_1',
    chatId: 'chat:1',
    channel: 'test',
    chatTitle: 'Test group',
    routerSessionId: 'ses_router',
    workerSessionId: 'ses_worker',
    directory: '/tmp/project',
    createdAt: 1000,
    updatedAt: 1000,
    lastActiveAt: 1000,
  });
  insertOutbox(db, {
    id: 'out_1',
    bindingId: 'bind_1',
    routerSessionId: 'ses_router',
    kind: 'router_reply',
    payload: '{}',
    idempotencyKey: 'router_reply:msg_1',
    createdAt: 1000,
  });
  db.close();
};

describe('router extension service', () => {
  test('serves bindings with auth and reports missing database', async () => {
    const dbPath = tempDb();
    process.env.OPENCODE_ROUTER_DB = dbPath;
    seedBinding(dbPath);

    const server = createRouterService('secret');
    servers.push(server);
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const port = (server.address() as AddressInfo).port;

    const unauthorized = await fetch(`http://127.0.0.1:${port}/bindings`);
    expect(unauthorized.status).toBe(401);

    const response = await fetch(`http://127.0.0.1:${port}/bindings`, {
      headers: { Authorization: 'Bearer secret' },
    });
    expect(response.status).toBe(200);
    const payload = await response.json() as BindingsPayload;
    expect(payload.ready).toBe(true);
    expect(payload.schema.compatible).toBe(true);
    expect(payload.bindings).toHaveLength(1);
    expect(payload.bindings[0]?.routerSessionId).toBe('ses_router');
    expect(payload.bindings[0]?.workerSessionId).toBe('ses_worker');
    expect(payload.bindings[0]?.pendingOutboxCount).toBe(1);

    const tasks = await fetch(`http://127.0.0.1:${port}/tasks`, {
      headers: { Authorization: 'Bearer secret' },
    });
    expect(tasks.status).toBe(404);

    process.env.OPENCODE_ROUTER_DB = join(tempDb(), 'missing.db');
    const missing = await fetch(`http://127.0.0.1:${port}/bindings`, {
      headers: { Authorization: 'Bearer secret' },
    });
    const missingPayload = await missing.json() as BindingsPayload;
    expect(missingPayload.ready).toBe(false);
    expect(missingPayload.reason).toBe('database-missing');
    expect(missingPayload.schema.compatible).toBe(false);
    expect(missingPayload.bindings).toEqual([]);
  });

  test('reports schema drift and unversioned databases as incompatible', () => {
    const driftPath = tempDb();
    process.env.OPENCODE_ROUTER_DB = driftPath;
    seedBinding(driftPath);
    const drift = openRouterDb({ path: driftPath });
    drift.exec('UPDATE schema_version SET version = 1 WHERE id = 1');
    drift.close();
    const driftPayload = buildBindingsPayload();
    expect(driftPayload.ready).toBe(false);
    expect(driftPayload.reason).toBe('schema-drift-1-vs-3');
    expect(driftPayload.schema.compatible).toBe(false);
    expect(driftPayload.bindings).toEqual([]);

    const unversionedPath = tempDb();
    const unversioned = openRouterDb({ path: unversionedPath });
    unversioned.exec('DROP TABLE schema_version');
    unversioned.close();
    process.env.OPENCODE_ROUTER_DB = unversionedPath;
    const unversionedPayload = buildBindingsPayload();
    expect(unversionedPayload.ready).toBe(false);
    expect(unversionedPayload.reason).toBe('schema-unversioned');
    expect(unversionedPayload.schema.compatible).toBe(false);
    expect(unversionedPayload.bindings).toEqual([]);
  });

  test('spawned service reads the shared config path without OPENCODE_ROUTER_DB in its environment', async () => {
    const home = tempDir('opencode-router-service-home-');
    const dbPath = join(home, 'custom', 'router.db');
    seedBinding(dbPath);
    const configPath = join(home, '.local', 'share', 'opencode-router', 'config.json');
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ dbPath }));

    const port = 45000 + Math.floor(Math.random() * 1000);
    const token = 'spawn-test-token';
    const child = spawn(process.execPath, [resolve('openchamber-extension/service/main.ts')], {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        OPENCHAMBER_SERVICE_PORT: String(port),
        OPENCHAMBER_SERVICE_TOKEN: token,
      },
      stdio: 'ignore',
    });
    try {
      let payload: BindingsPayload | null = null;
      for (let attempt = 0; attempt < 80; attempt++) {
        try {
          const response = await fetch(`http://127.0.0.1:${port}/bindings`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (response.status === 200) {
            payload = await response.json() as BindingsPayload;
            break;
          }
        } catch {
          // Service is still starting.
        }
        await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      }
      expect(payload?.ready).toBe(true);
      expect(payload?.bindings[0]?.workerSessionId).toBe('ses_worker');
      expect(payload?.bindings[0]?.pendingOutboxCount).toBe(1);
    } finally {
      child.kill('SIGTERM');
    }
  });
});
