import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  ackOutbox,
  deleteBinding,
  getBindingByChat,
  getBindingById,
  getBindingBySession,
  getBindingByWorkerSession,
  insertBinding,
  insertOutbox,
  listBindingSummaries,
  listOutbox,
  openRouterDb,
  resolveRouterDbPath,
  updateBindingLastActive,
} from '../../shared/db.ts';
import { readRouterMetadata } from '../../shared/metadata.ts';
import {
  SCHEMA_VERSION,
  type AgentRouterMetadata,
  type BindingRow,
  type OutboxStatus,
} from '../../shared/types.ts';

const PLUGIN_ID = 'opencode-router';
const PLUGIN_VERSION = '0.3.0';
const RPC_ID = 'opencode-router';
const ROUTER_AGENT_ID = 'router';
const ROUTER_TOOL = 'router_forward_to_worker';

const ROUTER_PERMISSIONS = [
  { action: '*', resource: '*', effect: 'deny' },
  { action: ROUTER_TOOL, resource: '*', effect: 'allow' },
];

const ROUTER_SYSTEM_PROMPT = `You are the OpenCode Router: the IM-facing layer for one attached worker session.

You receive group-chat messages as user messages, and worker outputs as synthetic messages beginning with [worker reply] or [worker failed].
The worker is a normal coding session: it does not know about IM or any router-specific tool, and it only receives ordinary messages from you.

Your responsibilities:
- Decide what should happen with each group message. You may answer directly, ignore background chatter, or forward work to the attached worker with router_forward_to_worker.
- When forwarding, write a clear, self-contained message for the worker. Do not mention IM internals or ask it to call router tools.
- When a [worker reply] arrives, decide how to present it to the group: summarize or format it to a suitable length and tone. Your final assistant text is what gets sent back to the group.
- When a [worker failed] arrives, explain the failure concisely or stay silent if appropriate.
- Do not implement coding tasks yourself. You only coordinate and communicate.

If nothing should be sent to the group, produce no final text.`;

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
  permissions?: unknown[];
  parentID?: string;
  time?: { archived?: number };
  location?: { directory?: string };
  directory?: string;
};

type ToolContext = {
  sessionID: string;
  agent: string;
  messageID?: string;
  signal?: AbortSignal;
};

type ToolDefinition = {
  name: string;
  description: string;
  input: Record<string, unknown>;
  options: { codemode: false };
  execute: (input: unknown, context: ToolContext) => Promise<{ content: string }>;
};

type CommandInvocation = {
  sessionID: string;
  prompt: { text?: string };
  delivery?: 'steer' | 'queue';
};

type CommandDefinition = {
  name: string;
  description?: string;
  execute: (input: CommandInvocation) => Promise<void> | void;
};

type PluginContext = {
  location?: { directory?: string };
  session: {
    get: (input: { sessionID: string }) => Promise<SessionInfo>;
    create: (input: Record<string, unknown>) => Promise<SessionInfo>;
    update: (input: Record<string, unknown>) => Promise<unknown>;
    remove?: (input: { sessionID: string }) => Promise<void>;
    prompt: (input: { sessionID: string; text: string }) => Promise<unknown>;
    synthetic: (input: { sessionID: string; text: string }) => Promise<unknown>;
    hook: (
      name: 'context',
      callback: (event: { sessionID: string; tools: Record<string, unknown> }) => Promise<void> | void,
    ) => Promise<unknown>;
  };
  agent: {
    transform: (fn: (editor: {
      update: (id: string, fn: (config: Record<string, unknown>) => void) => void;
    }) => void) => Promise<unknown>;
  };
  tool: {
    transform: (fn: (editor: { add: (tool: ToolDefinition) => void }) => void) => Promise<unknown>;
    hook: (
      name: 'execute.before',
      callback: (event: { tool: string; sessionID: string; agent: string }) => Promise<void> | void,
    ) => Promise<unknown>;
  };
  command?: {
    transform: (fn: (editor: { add: (command: CommandDefinition) => void }) => void) => Promise<unknown>;
  };
  event: {
    subscribe: (options?: { types?: string[]; signal?: AbortSignal }) => AsyncIterable<{ id?: string; type: string; data?: unknown }>;
  };
  rpc?: {
    register: (definition: unknown, handlers: Record<string, (input: Record<string, unknown>) => Promise<unknown>>) => Promise<unknown>;
  };
};

const errorOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const errorText = (error: unknown): string => {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    if (typeof record.message === 'string') return record.message;
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
};

const jsonObject = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
});

const result = (value: unknown): { content: string } => ({
  content: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
});

const RPC_DEFINITION = {
  id: RPC_ID,
  methods: {
    health: {
      input: jsonObject({}),
      output: jsonObject({ ok: { type: 'boolean' }, version: { type: 'string' }, dbPath: { type: 'string' }, schemaVersion: { type: 'number' } }, ['ok']),
    },
    unbind: {
      input: jsonObject({ chatId: { type: 'string' }, bindingId: { type: 'string' } }),
      output: jsonObject({ ok: { type: 'boolean' }, error: { type: 'string' } }, ['ok']),
    },
    listBindings: {
      input: jsonObject({}),
      output: jsonObject({ ok: { type: 'boolean' }, bindings: { type: 'array' } }, ['ok']),
    },
    listOutbox: {
      input: jsonObject({ status: { type: 'string' } }),
      output: jsonObject({ ok: { type: 'boolean' }, outbox: { type: 'array' } }, ['ok']),
    },
    ackOutbox: {
      input: jsonObject({ id: { type: 'string' } }, ['id']),
      output: jsonObject({ ok: { type: 'boolean' }, changed: { type: 'boolean' }, error: { type: 'string' } }, ['ok']),
    },
    drainOutbox: {
      input: jsonObject({ limit: { type: 'number' }, ack: { type: 'boolean' } }),
      output: jsonObject({ ok: { type: 'boolean' }, outbox: { type: 'array' } }, ['ok']),
    },
    inboundMessage: {
      input: jsonObject({ chatId: { type: 'string' }, text: { type: 'string' } }, ['chatId', 'text']),
      output: jsonObject(
        {
          ok: { type: 'boolean' },
          error: { type: 'string' },
          bindingId: { type: 'string' },
          routerSessionId: { type: 'string' },
          workerSessionId: { type: 'string' },
        },
        ['ok'],
      ),
    },
    touch: {
      input: jsonObject({ chatId: { type: 'string' } }, ['chatId']),
      output: jsonObject({ ok: { type: 'boolean' }, error: { type: 'string' } }, ['ok']),
    },
  },
  events: {},
};

const createRuntime = (ctx: PluginContext) => {
  const db = getDb();
  const roleCache = new Map<string, boolean>();

  const ownsDirectory = (directory: string | null): boolean => {
    const current = ctx.location?.directory;
    if (!directory || !current) return true;
    return directory === current;
  };

  const isRouterSession = async (sessionID: string): Promise<boolean> => {
    if (roleCache.has(sessionID)) return roleCache.get(sessionID) === true;
    try {
      const session = await ctx.session.get({ sessionID });
      const isRouter = readRouterMetadata(session.metadata) !== null;
      roleCache.set(sessionID, isRouter);
      return isRouter;
    } catch {
      return false;
    }
  };

  const requireRouterBinding = async (sessionID: string): Promise<BindingRow> => {
    if (!(await isRouterSession(sessionID))) throw new Error('router tool is only available in a router session');
    const binding = getBindingBySession(db, sessionID);
    if (!binding) throw new Error('router session is not bound to a chat');
    return binding;
  };

  const wakeRouter = async (routerSessionId: string, text: string): Promise<boolean> => {
    try {
      await ctx.session.synthetic({ sessionID: routerSessionId, text });
      return true;
    } catch (error) {
      console.error(`[opencode-router] failed to wake router ${routerSessionId}: ${errorOf(error)}`);
      return false;
    }
  };

  const removeRouterSession = async (routerSessionId: string): Promise<void> => {
    if (!ctx.session.remove) return;
    try {
      await ctx.session.remove({ sessionID: routerSessionId });
    } catch (error) {
      console.error(`[opencode-router] failed to remove router session ${routerSessionId}: ${errorOf(error)}`);
    }
  };

  const detachBinding = async (binding: BindingRow): Promise<void> => {
    deleteBinding(db, binding.id);
    roleCache.delete(binding.routerSessionId);
    await removeRouterSession(binding.routerSessionId);
  };

  const attachWorkerToChat = async (workerSessionID: string, rawChat: string): Promise<BindingRow> => {
    const chatId = rawChat.trim();
    if (!chatId) throw new Error('usage: /router-attach <chatId-or-name>');
    if (await isRouterSession(workerSessionID)) throw new Error('cannot attach from a router session');

    const existingChat = getBindingByChat(db, chatId);
    if (existingChat) throw new Error(`chat is already bound: ${chatId}`);
    const existingWorker = getBindingByWorkerSession(db, workerSessionID);
    if (existingWorker) throw new Error(`worker session is already attached to chat: ${existingWorker.chatId}`);

    let worker: SessionInfo;
    try {
      worker = await ctx.session.get({ sessionID: workerSessionID });
    } catch (error) {
      throw new Error(`worker session not found: ${errorOf(error)}`);
    }
    if (readRouterMetadata(worker.metadata)) throw new Error('router sessions cannot be attached as workers');

    const bindingId = `bind_${randomUUID()}`;
    const now = Date.now();
    const directory = worker.location?.directory ?? worker.directory ?? ctx.location?.directory ?? null;
    const routerMeta: AgentRouterMetadata = { version: 1, role: 'router', bindingId, chatId };

    let router: SessionInfo;
    try {
      router = await ctx.session.create({
        title: `Router · ${chatId}`,
        agent: ROUTER_AGENT_ID,
        metadata: { agentRouter: routerMeta },
      });
    } catch (error) {
      throw new Error(`router_session_create_failed: ${errorOf(error)}`);
    }

    try {
      await ctx.session.update({
        sessionID: router.id,
        archived: true,
        permissions: ROUTER_PERMISSIONS,
      });
    } catch (error) {
      await removeRouterSession(router.id);
      throw new Error(`router_session_update_failed: ${errorOf(error)}`);
    }

    const binding: BindingRow = {
      id: bindingId,
      chatId,
      channel: 'local',
      chatTitle: chatId,
      routerSessionId: router.id,
      workerSessionId: workerSessionID,
      directory,
      createdAt: now,
      updatedAt: now,
      lastActiveAt: now,
    };

    try {
      insertBinding(db, binding);
    } catch (error) {
      await removeRouterSession(router.id);
      throw new Error(`binding_insert_failed: ${errorOf(error)}`);
    }

    roleCache.set(router.id, true);
    return binding;
  };

  const detachWorker = async (workerSessionID: string): Promise<BindingRow> => {
    const binding = getBindingByWorkerSession(db, workerSessionID);
    if (!binding) throw new Error('this worker session is not attached to any chat');
    await detachBinding(binding);
    return binding;
  };

  const textBuffers = new Map<string, { messageID: string; parts: Map<number, string> }>();

  const rememberText = (sessionID: string, messageID: string, ordinal: number, text: string): void => {
    let buffer = textBuffers.get(sessionID);
    if (!buffer || buffer.messageID !== messageID) {
      buffer = { messageID, parts: new Map() };
      textBuffers.set(sessionID, buffer);
    }
    buffer.parts.set(ordinal, text);
  };

  const takeFinalText = (sessionID: string): { messageID: string | null; text: string } => {
    const buffer = textBuffers.get(sessionID);
    if (!buffer) return { messageID: null, text: '' };
    textBuffers.delete(sessionID);
    const text = [...buffer.parts.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, value]) => value)
      .join('\n')
      .trim();
    return { messageID: buffer.messageID, text };
  };

  const handleEvent = async (event: { id?: string; type: string; data?: unknown }): Promise<void> => {
    const data = (event.data ?? {}) as Record<string, unknown>;
    if (event.type === 'session.metadata.updated') {
      const sessionID = typeof data.sessionID === 'string' ? data.sessionID : null;
      if (!sessionID) return;
      roleCache.set(sessionID, readRouterMetadata(data.metadata) !== null);
      return;
    }

    if (event.type === 'session.text.ended') {
      const sessionID = typeof data.sessionID === 'string' ? data.sessionID : null;
      const messageID = typeof data.assistantMessageID === 'string' ? data.assistantMessageID : null;
      const ordinal = typeof data.ordinal === 'number' ? data.ordinal : 0;
      const text = typeof data.text === 'string' ? data.text : '';
      if (!sessionID || !messageID || !text) return;
      if (!getBindingBySession(db, sessionID) && !getBindingByWorkerSession(db, sessionID)) return;
      rememberText(sessionID, messageID, ordinal, text);
      return;
    }

    if (event.type !== 'session.execution.succeeded' && event.type !== 'session.execution.failed') return;
    const sessionID = typeof data.sessionID === 'string' ? data.sessionID : null;
    if (!sessionID) return;

    const routerBinding = getBindingBySession(db, sessionID);
    if (routerBinding && ownsDirectory(routerBinding.directory)) {
      const { messageID, text } = takeFinalText(sessionID);
      if (event.type !== 'session.execution.succeeded' || !messageID || !text) return;
      insertOutbox(db, {
        id: `out_${randomUUID()}`,
        bindingId: routerBinding.id,
        routerSessionId: sessionID,
        kind: 'router_reply',
        payload: JSON.stringify({ sessionID, messageID, text }),
        idempotencyKey: `router_reply:${messageID}`,
        createdAt: Date.now(),
      });
      return;
    }

    const workerBinding = getBindingByWorkerSession(db, sessionID);
    if (!workerBinding || !ownsDirectory(workerBinding.directory)) return;
    if (event.type === 'session.execution.succeeded') {
      const { text } = takeFinalText(sessionID);
      await wakeRouter(workerBinding.routerSessionId, `[worker reply]\n${text || '(worker finished without a text reply)'}`);
      return;
    }
    takeFinalText(sessionID);
    await wakeRouter(workerBinding.routerSessionId, `[worker failed]\n${errorText(data.error)}`);
  };

  const startEventLoop = (): AbortController => {
    const controller = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ['session.text.ended', 'session.execution.succeeded', 'session.execution.failed', 'session.metadata.updated'],
          signal: controller.signal,
        })) {
          await handleEvent(event);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          console.error(`[opencode-router] event subscription ended: ${errorOf(error)}`);
        }
      }
    })();
    return controller;
  };

  const toolDefinitions: ToolDefinition[] = [
    {
      name: ROUTER_TOOL,
      description: 'Forward a message to the attached worker session. The worker is a normal coding session; send it a clear, self-contained message.',
      options: { codemode: false },
      input: jsonObject(
        {
          text: { type: 'string', description: 'Message to deliver to the attached worker session.' },
        },
        ['text'],
      ),
      execute: async (raw, context) => {
        const binding = await requireRouterBinding(context.sessionID);
        const input = (raw ?? {}) as { text?: unknown };
        const text = typeof input.text === 'string' ? input.text.trim() : '';
        if (!text) throw new Error('text is required');
        try {
          await ctx.session.prompt({ sessionID: binding.workerSessionId, text });
        } catch (error) {
          throw new Error(`worker_prompt_failed: ${errorOf(error)}`);
        }
        updateBindingLastActive(db, binding.id, Date.now());
        return result({ ok: true, workerSessionId: binding.workerSessionId });
      },
    },
  ];

  const commandDefinitions: CommandDefinition[] = [
    {
      name: 'router-attach',
      description: 'Attach this worker session to a chat by creating a router session for it.',
      execute: async ({ sessionID, prompt }) => {
        const raw = typeof prompt?.text === 'string' ? prompt.text.replace(/^\/router-attach\b\s*/i, '').trim() : '';
        await attachWorkerToChat(sessionID, raw);
      },
    },
    {
      name: 'router-detach',
      description: 'Detach this worker session from its chat and remove the router session.',
      execute: async ({ sessionID }) => {
        await detachWorker(sessionID);
      },
    },
  ];

  const handlers: Record<string, (input: Record<string, unknown>) => Promise<unknown>> = {
    health: async () => ({
      ok: true,
      version: PLUGIN_VERSION,
      dbPath: resolveRouterDbPath(),
      schemaVersion: SCHEMA_VERSION,
      directory: ctx.location?.directory ?? null,
    }),
    unbind: async (input) => {
      const binding = typeof input.bindingId === 'string'
        ? getBindingById(db, input.bindingId)
        : typeof input.chatId === 'string'
          ? getBindingByChat(db, input.chatId)
          : null;
      if (!binding) return { ok: false, error: 'binding_not_found' };
      await detachBinding(binding);
      return { ok: true };
    },
    listBindings: async () => ({ ok: true, bindings: listBindingSummaries(db) }),
    listOutbox: async (input) => ({
      ok: true,
      outbox: listOutbox(db, {
        status: input.status === 'pending' || input.status === 'delivered' ? input.status as OutboxStatus : undefined,
      }),
    }),
    ackOutbox: async (input) => {
      const id = typeof input.id === 'string' ? input.id : '';
      if (!id) return { ok: false, error: 'id is required' };
      return { ok: true, changed: ackOutbox(db, id, Date.now()) };
    },
    drainOutbox: async (input) => {
      const limit = typeof input.limit === 'number' && Number.isFinite(input.limit) && input.limit > 0 ? Math.floor(input.limit) : 100;
      const rows = listOutbox(db, { status: 'pending' }).slice(0, limit);
      if (input.ack === true) {
        const now = Date.now();
        for (const row of rows) ackOutbox(db, row.id, now);
      }
      return { ok: true, outbox: rows };
    },
    inboundMessage: async (input) => {
      const chatId = typeof input.chatId === 'string' ? input.chatId.trim() : '';
      const text = typeof input.text === 'string' ? input.text.trim() : '';
      if (!chatId || !text) return { ok: false, error: 'chatId and text are required' };
      const binding = getBindingByChat(db, chatId);
      if (!binding) return { ok: false, error: 'chat_not_bound' };
      updateBindingLastActive(db, binding.id, Date.now());
      try {
        await ctx.session.prompt({ sessionID: binding.routerSessionId, text });
      } catch (error) {
        return { ok: false, error: `router_prompt_failed: ${errorOf(error)}` };
      }
      return {
        ok: true,
        bindingId: binding.id,
        routerSessionId: binding.routerSessionId,
        workerSessionId: binding.workerSessionId,
      };
    },
    touch: async (input) => {
      const binding = getBindingByChat(db, String(input.chatId ?? ''));
      if (!binding) return { ok: false, error: 'binding_not_found' };
      updateBindingLastActive(db, binding.id, Date.now());
      return { ok: true };
    },
  };

  return {
    toolDefinitions,
    commandDefinitions,
    handlers,
    isRouterSession,
    startEventLoop,
  };
};

export default {
  id: PLUGIN_ID,
  setup: async (ctx: PluginContext) => {
    const runtime = createRuntime(ctx);

    await ctx.agent.transform((editor) => {
      editor.update(ROUTER_AGENT_ID, (config) => {
        config.system = ROUTER_SYSTEM_PROMPT;
        config.description = 'OpenCode Router agent: IM-facing layer for one attached worker session.';
        config.mode = 'primary';
        config.hidden = true;
        config.request = {
          ...(typeof config.request === 'object' && config.request !== null ? config.request : {}),
          settings: {},
          headers: {},
          body: {},
        };
        config.permissions = ROUTER_PERMISSIONS;
      });
    });

    await ctx.session.hook('context', async (event) => {
      if (!(await runtime.isRouterSession(event.sessionID))) {
        delete event.tools[ROUTER_TOOL];
      }
    });

    await ctx.tool.transform((editor) => {
      for (const tool of runtime.toolDefinitions) editor.add(tool);
    });

    await ctx.tool.hook('execute.before', async (event) => {
      const isRouter = await runtime.isRouterSession(event.sessionID);
      if (isRouter) {
        if (event.tool !== ROUTER_TOOL) {
          throw new Error(`Router session cannot execute tool "${event.tool}". Use ${ROUTER_TOOL} to forward work to the attached worker.`);
        }
        return;
      }
      if (event.tool === ROUTER_TOOL) {
        throw new Error(`${ROUTER_TOOL} is only available in a router session`);
      }
    });

    if (ctx.command?.transform) {
      await ctx.command.transform((editor) => {
        for (const command of runtime.commandDefinitions) editor.add(command);
      });
    }

    if (ctx.rpc?.register) {
      await ctx.rpc.register(RPC_DEFINITION, runtime.handlers);
    }

    const controller = runtime.startEventLoop();
    return () => {
      controller.abort();
    };
  },
};
