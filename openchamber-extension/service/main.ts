import { timingSafeEqual } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import http from 'node:http';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  listBindingSummaries,
  openRouterDb,
  readSchemaVersion,
  resolveRouterDbPath,
} from '../../shared/db.ts';
import { SCHEMA_VERSION, type BindingsPayload } from '../../shared/types.ts';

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
    compatible: db !== null && dbVersion === SCHEMA_VERSION,
  };
};

export const buildBindingsPayload = (): BindingsPayload => {
  const observedAt = new Date().toISOString();
  const path = resolveRouterDbPath();
  if (!existsSync(path)) {
    return {
      observedAt,
      ready: false,
      reason: 'database-missing',
      schema: schemaInfo(null),
      bindings: [],
    };
  }

  let db: DatabaseSync | null = null;
  try {
    db = openRouterDb({ readOnly: true, path });
    const schema = schemaInfo(db);
    if (!schema.compatible) {
      return {
        observedAt,
        ready: false,
        reason: schema.dbVersion === null
          ? 'schema-unversioned'
          : `schema-drift-${schema.dbVersion}-vs-${schema.supportedVersion}`,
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
  } catch (error) {
    return {
      observedAt,
      ready: false,
      reason: `database-query-failed: ${reasonOf(error)}`,
      schema: schemaInfo(db),
      bindings: [],
    };
  } finally {
    db?.close();
  }
};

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

const isEntry = (): boolean => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};

if (isEntry()) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`opencode-router service failed: ${reasonOf(error)}\n`);
    process.exitCode = 1;
  }
};
