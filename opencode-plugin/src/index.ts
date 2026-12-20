import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  deleteBinding,
  getBindingByChat,
  getBindingBySession,
  insertBinding,
  listBindingSummaries,
  listBindings,
  listTasks,
  openRouterDb,
  resolveRouterDbPath,
  updateBindingLastActive,
} from '../../shared/db.ts';
import { readRouterMetadata, withRouterMetadata, withoutRouterMetadata } from '../../shared/metadata.ts';
import { SCHEMA_VERSION, type AgentRouterMetadata, type BindingRow } from '../../shared/types.ts';

const PLUGIN_ID = 'opencode-router';
const PLUGIN_VERSION = '0.1.0';
const RPC_ID = 'opencode-router';
const ROUTER_AGENT_ID = 'router';

const ROUTER_SYSTEM_PROMPT = `You are the OpenCode Router. Your job is to route group-chat messages to coding-agent worker sessions and summarize their results.

Do not implement tasks yourself. Use the router tools to dispatch work, check tasks, send follow-ups, or cancel work. Keep replies concise and suitable for the originating chat.`;

const DB_SYMBOL = Symbol.for('opencode-router.db');
const globalState = globalThis as typeof globalThis & { [DB_SYMBOL]?: DatabaseSync };

const getDb = (): DatabaseSync => {
  if (!globalState[DB_SYMBOL]) {
    globalState[DB_SYMBOL] = openRouterDb();
  }
  return globalState[DB_SYMBOL];
};

type SessionInfo = {
  id: string;
  title?: string;
  agent?: string;
  metadata?: Record<string, unknown>;
  parentID?: string;
  time?: { archived?: number };
  location?: { directory?: string };
  directory?: string;
};

type PluginContext = {
  location?: { directory?: string };
  session: {
    get: (input: { sessionID: string }) => Promise<SessionInfo>;
    update: (input: { sessionID: string; metadata?: Record<string, unknown>; archived?: boolean }) => Promise<unknown>;
  };
  agent: {
    transform: (fn: (editor: { update: (id: string, fn: (config: Record<string, unknown>) => void) => void }) => void) => Promise<unknown>;
  };
  rpc: {
    register: (definition: unknown, handlers: Record<string, (input: Record<string, unknown>) => Promise<unknown>>) => Promise<unknown>;
  };
};

const jsonObject = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: true,
});

const RPC_DEFINITION = {
  id: RPC_ID,
  methods: {
    health: {
      input: jsonObject({}),
      output: jsonObject({ ok: { type: 'boolean' }, version: { type: 'string' }, dbPath: { type: 'string' }, schemaVersion: { type: 'number' } }, ['ok']),
    },
    bind: {
      input: jsonObject(
        {
          chatId: { type: 'string' },
          sessionId: { type: 'string' },
          channel: { type: 'string' },
          chatTitle: { type: 'string' },
        },
        ['chatId', 'sessionId'],
      ),
      output: jsonObject({ ok: { type: 'boolean' }, error: { type: 'string' }, binding: { type: 'object' } }, ['ok']),
    },
    unbind: {
      input: jsonObject({ chatId: { type: 'string' }, bindingId: { type: 'string' } }),
      output: jsonObject({ ok: { type: 'boolean' }, error: { type: 'string' } }, ['ok']),
    },
    listBindings: {
      input: jsonObject({}),
      output: jsonObject({ ok: { type: 'boolean' }, bindings: { type: 'array' } }, ['ok']),
    },
    listTasks: {
      input: jsonObject({ bindingId: { type: 'string' }, routerSessionId: { type: 'string' } }),
      output: jsonObject({ ok: { type: 'boolean' }, tasks: { type: 'array' } }, ['ok']),
    },
    touch: {
      input: jsonObject({ chatId: { type: 'string' } }, ['chatId']),
      output: jsonObject({ ok: { type: 'boolean' }, error: { type: 'string' } }, ['ok']),
    },
  },
  events: {},
};

const errorOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const bindSession = async (
  ctx: PluginContext,
  input: { chatId: string; sessionId: string; channel?: string; chatTitle?: string },
): Promise<Record<string, unknown>> => {
  const chatId = input.chatId?.trim();
  const sessionId = input.sessionId?.trim();
  if (!chatId || !sessionId) return { ok: false, error: 'chatId and sessionId are required' };

  const db = getDb();
  const existingChat = getBindingByChat(db, chatId);
  if (existingChat) return { ok: false, error: 'chat_already_bound', binding: existingChat };

  let session: SessionInfo;
  try {
    session = await ctx.session.get({ sessionID: sessionId });
  } catch (error) {
    return { ok: false, error: `session_not_found: ${errorOf(error)}` };
  }

  const existingSession = getBindingBySession(db, sessionId);
  if (existingSession) return { ok: false, error: 'session_already_bound', binding: existingSession };

  const currentMeta = readRouterMetadata(session.metadata);
  if (currentMeta?.role === 'worker') return { ok: false, error: 'session_is_worker' };

  const bindingId = `bind_${randomUUID()}`;
  const now = Date.now();
  const wasArchived = Boolean(session.time?.archived);
  const routerMeta: AgentRouterMetadata = { version: 1, role: 'router', bindingId, chatId };
  const metadata = withRouterMetadata(session.metadata, routerMeta);
  const binding: BindingRow = {
    id: bindingId,
    chatId,
    channel: input.channel?.trim() || 'local',
    chatTitle: input.chatTitle?.trim() || session.title || null,
    routerSessionId: sessionId,
    directory: session.location?.directory ?? session.directory ?? ctx.location?.directory ?? null,
    wasArchived,
    createdAt: now,
    updatedAt: now,
    lastActiveAt: now,
  };

  try {
    await ctx.session.update({
      sessionID: sessionId,
      metadata,
      ...(wasArchived ? {} : { archived: true }),
    });
  } catch (error) {
    return { ok: false, error: `session_update_failed: ${errorOf(error)}` };
  }

  try {
    insertBinding(db, binding);
  } catch (error) {
    await ctx.session.update({
      sessionID: sessionId,
      metadata: session.metadata ?? {},
      ...(wasArchived ? {} : { archived: false }),
    }).catch(() => undefined);
    return { ok: false, error: `binding_insert_failed: ${errorOf(error)}` };
  }

  return { ok: true, binding };
};

const unbindSession = async (ctx: PluginContext, input: { chatId?: string; bindingId?: string }): Promise<Record<string, unknown>> => {
  const db = getDb();
  const binding = input.bindingId
    ? listBindings(db).find((item) => item.id === input.bindingId) ?? null
    : input.chatId
      ? getBindingByChat(db, input.chatId)
      : null;
  if (!binding) return { ok: false, error: 'binding_not_found' };

  let session: SessionInfo | null = null;
  try {
    session = await ctx.session.get({ sessionID: binding.routerSessionId });
  } catch {
    session = null;
  }

  if (session) {
    try {
      await ctx.session.update({
        sessionID: binding.routerSessionId,
        metadata: withoutRouterMetadata(session.metadata),
        ...(binding.wasArchived ? {} : { archived: false }),
      });
    } catch (error) {
      return { ok: false, error: `session_update_failed: ${errorOf(error)}` };
    }
  }

  deleteBinding(db, binding.id);
  return { ok: true, removed: binding };
};

const handlers = (ctx: PluginContext): Record<string, (input: Record<string, unknown>) => Promise<unknown>> => ({
  health: async () => ({
    ok: true,
    version: PLUGIN_VERSION,
    dbPath: resolveRouterDbPath(),
    schemaVersion: SCHEMA_VERSION,
    directory: ctx.location?.directory ?? null,
  }),
  bind: async (input) => bindSession(ctx, {
    chatId: String(input.chatId ?? ''),
    sessionId: String(input.sessionId ?? ''),
    channel: typeof input.channel === 'string' ? input.channel : undefined,
    chatTitle: typeof input.chatTitle === 'string' ? input.chatTitle : undefined,
  }),
  unbind: async (input) => unbindSession(ctx, {
    chatId: typeof input.chatId === 'string' ? input.chatId : undefined,
    bindingId: typeof input.bindingId === 'string' ? input.bindingId : undefined,
  }),
  listBindings: async () => ({ ok: true, bindings: listBindingSummaries(getDb()) }),
  listTasks: async (input) => ({
    ok: true,
    tasks: listTasks(getDb(), {
      bindingId: typeof input.bindingId === 'string' ? input.bindingId : undefined,
      routerSessionId: typeof input.routerSessionId === 'string' ? input.routerSessionId : undefined,
    }),
  }),
  touch: async (input) => {
    const binding = getBindingByChat(getDb(), String(input.chatId ?? ''));
    if (!binding) return { ok: false, error: 'binding_not_found' };
    updateBindingLastActive(getDb(), binding.id, Date.now());
    return { ok: true };
  },
});

export default {
  id: PLUGIN_ID,
  setup: async (ctx: PluginContext) => {
    getDb();

    await ctx.agent.transform((editor) => {
      editor.update(ROUTER_AGENT_ID, (config) => {
        config.system = ROUTER_SYSTEM_PROMPT;
        config.description = 'OpenCode Router agent: routes group-chat messages to worker sessions.';
        config.mode = 'primary';
        config.hidden = true;
        config.request = {
          ...(typeof config.request === 'object' && config.request !== null ? config.request : {}),
          settings: {},
          headers: {},
          body: {},
        };
        config.permissions = [{ action: '*', resource: '*', effect: 'deny' }];
      });
    });

    if (ctx.rpc?.register) {
      await ctx.rpc.register(RPC_DEFINITION, handlers(ctx));
    }

    return () => undefined;
  },
};
