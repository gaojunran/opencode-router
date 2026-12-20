import { timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import {
  listBindingSummaries,
  listTasks,
  openRouterDb,
  readSchemaVersion,
  resolveRouterDbPath,
} from '../../shared/db.ts';
import { SCHEMA_VERSION, type BindingsPayload, type TasksPayload } from '../../shared/types.ts';

const MAX_URL_LENGTH = 4096;

type Reply = {
  status: number;
  body: unknown;
};

const json = (status: number, body: unknown): Reply => ({ status, body });

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const authorized = (header: string | undefined, token: string): boolean => {
  if (!header?.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(header.slice(7));
  const expected = Buffer.from(token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
};

const schemaInfo = (db: DatabaseSync | null): { dbVersion: number | null; supportedVersion: number; compatible: boolean } => {
  const dbVersion = db ? readSchemaVersion(db) : null;
  return {
    dbVersion,
    supportedVersion: SCHEMA_VERSION,
    compatible: dbVersion === null || dbVersion === SCHEMA_VERSION,
  };
};

const withReadDb = <T>(run: (db: DatabaseSync | null, reason?: string) => T): T => {
  const path = resolveRouterDbPath();
  if (!existsSync(path)) return run(null, 'database-missing');
  let db: DatabaseSync | null = null;
  try {
    db = openRouterDb({ readOnly: true, path });
    return run(db);
  } catch (error) {
    return run(null, `database-open-failed: ${reasonOf(error)}`);
  } finally {
    db?.close();
  }
};

export const buildBindingsPayload = (): BindingsPayload => withReadDb((db, reason) => {
  const observedAt = new Date().toISOString();
  const schema = schemaInfo(db);
  if (!db) {
    return {
      observedAt,
      ready: false,
      reason: reason ?? 'database-unavailable',
      schema,
      bindings: [],
    };
  }
  if (!schema.compatible) {
    return {
      observedAt,
      ready: false,
      reason: `schema-drift-${schema.dbVersion}-vs-${schema.supportedVersion}`,
      schema,
      bindings: [],
    };
  }
  return {
    observedAt,
    ready: true,
    schema,
    bindings: listBindingSummaries(db),
  };
});

export const buildTasksPayload = (query: URLSearchParams): TasksPayload => withReadDb((db, reason) => {
  const observedAt = new Date().toISOString();
  const schema = schemaInfo(db);
  if (!db) {
    return { observedAt, ready: false, reason: reason ?? 'database-unavailable', schema, tasks: [] };
  }
  if (!schema.compatible) {
    return {
      observedAt,
      ready: false,
      reason: `schema-drift-${schema.dbVersion}-vs-${schema.supportedVersion}`,
      schema,
      tasks: [],
    };
  }
  const bindingId = query.get('bindingId') || undefined;
  const routerSessionId = query.get('routerSessionId') || undefined;
  return { observedAt, ready: true, schema, tasks: listTasks(db, { bindingId, routerSessionId }) };
});

export const createRouterService = (token: string): http.Server => {
  if (!token) throw new Error('service token is required');
  return http.createServer((request, response) => {
    const send = (reply: Reply): void => {
      const body = JSON.stringify(reply.body);
      response.writeHead(reply.status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(body),
        'x-content-type-options': 'nosniff',
      });
      response.end(body);
    };

    try {
      if ((request.url?.length ?? 0) > MAX_URL_LENGTH) {
        send(json(414, { error: 'uri-too-long' }));
        return;
      }
      if (!authorized(request.headers.authorization, token)) {
        send(json(401, { error: 'unauthorized' }));
        return;
      }
      if (request.method !== 'GET') {
        send(json(405, { error: 'method-not-allowed' }));
        return;
      }
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/health') {
        send(json(200, { ok: true, schemaVersion: SCHEMA_VERSION }));
        return;
      }
      if (url.pathname === '/bindings') {
        send(json(200, buildBindingsPayload()));
        return;
      }
      if (url.pathname === '/tasks') {
        send(json(200, buildTasksPayload(url.searchParams)));
        return;
      }
      send(json(404, { error: 'not-found' }));
    } catch (error) {
      send(json(500, { error: 'internal', reason: reasonOf(error) }));
    }
  });
};

const main = (): void => {
  const port = Number(process.env.OPENCHAMBER_SERVICE_PORT);
  const token = process.env.OPENCHAMBER_SERVICE_TOKEN ?? '';
  if (!Number.isInteger(port) || port < 1 || port > 65_535 || !token) {
    throw new Error('OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required');
  }
  const server = createRouterService(token);
  server.listen(port, '127.0.0.1', () => {
    process.stdout.write(`opencode-router service listening on 127.0.0.1:${port}\n`);
  });
  const shutdown = (): void => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
};

const isEntry = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isEntry) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`opencode-router service failed: ${reasonOf(error)}\n`);
    process.exitCode = 1;
  }
}
