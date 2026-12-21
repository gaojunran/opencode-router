import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { basename, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  ackOutbox,
  deleteBinding,
  deleteChatMode,
  drainOutboxRows,
  getBindingByChat,
  getBindingById,
  getBindingBySession,
  getBindingByWorkerSession,
  getChatMode,
  insertBinding,
  insertOutbox,
  insertWake,
  listBindingSummaries,
  listOutbox,
  listPendingWakes,
  markWakeDelivered,
  openRouterDb,
  persistRouterDbPath,
  resolveRouterDbPath,
  setChatMode,
  updateBindingDirectory,
  updateBindingLastActive,
} from '../../shared/db.ts';
import { readRouterMetadata } from '../../shared/metadata.ts';
import {
  SCHEMA_VERSION,
  type AgentRouterMetadata,
  type BindingRow,
  type ChatMode,
  type OutboxStatus,
} from '../../shared/types.ts';
import {
  createWecomAdapter,
  type AckOutboxResult,
  type CommandResult,
  type DrainOutboxResult,
  type InboundResult,
  type RouterRpc,
} from '../../channels/wecom/src/adapter.ts';
import { loadWecomConfig, type WecomConfig } from '../../channels/wecom/src/config.ts';
import { WeComWsClient, type WecomLogger } from '../../channels/wecom/src/ws-client.ts';

const PLUGIN_ID = 'opencode-router';
const PLUGIN_VERSION = '0.3.0';
const RPC_ID = 'opencode-router';
const ROUTER_AGENT_ID = 'router';
const ROUTER_TOOL = 'router_forward_to_worker';
const ROUTER_SEND_FILE_TOOL = 'router_send_file';
const ROUTER_TOOLS = [ROUTER_TOOL, ROUTER_SEND_FILE_TOOL];
const MAX_OUTBOX_FILE_BYTES = 50 * 1024 * 1024;

const ROUTER_PERMISSIONS = [
  { action: '*', resource: '*', effect: 'deny' },
  ...ROUTER_TOOLS.map((tool) => ({ action: tool, resource: '*', effect: 'allow' })),
];

const ROUTER_SYSTEM_PROMPT = `You are the OpenCode Router: the IM-facing layer for one attached worker session.

You receive group-chat messages as user messages, and worker outputs as synthetic messages beginning with [worker reply], [worker failed], or [worker interrupted]. A /btw side question runs in a forked worker session and comes back as [btw reply], [btw failed], or [btw interrupted].
The worker is a normal coding session: it does not know about IM or any router-specific tool, and it only receives ordinary messages from you.

Your responsibilities:
- Decide what should happen with each group message. You may answer directly, ignore background chatter, or forward work to the attached worker with router_forward_to_worker.
- When forwarding, write a clear, self-contained message for the worker. Do not mention IM internals or ask it to call router tools.
- When a [worker reply] arrives, decide how to present it to the group: summarize or format it to a suitable length and tone. Your final assistant text is what gets sent back to the group as a markdown message.
- When a [btw reply] arrives, present the side session's answer to the group concisely. Do not forward it to the worker.
- If the user asks for a file, or the worker produced a file that should be delivered, call router_send_file with the file path (it must be inside the worker directory). You may also send a short markdown message with your final text.
- When a [worker failed], [worker interrupted], [btw failed], or [btw interrupted] arrives, explain the failure concisely or stay silent if appropriate.
- Do not implement coding tasks yourself. You only coordinate and communicate.

If nothing should be sent to the group, produce no final text.`;

const DB_SYMBOL = Symbol.for('opencode-router.db');
type DbState = { path: string; db: DatabaseSync };
const globalState = globalThis as typeof globalThis & { [DB_SYMBOL]?: DbState };
const WECOM_RUNTIME_SYMBOL = Symbol.for('opencode-router.wecom');

type EmbeddedWecomState = {
  adapter: ReturnType<typeof createWecomAdapter> | null;
  ctx: PluginContext | null;
  runtime: ReturnType<typeof createRouterRuntime> | null;
};

const wecomState = (): EmbeddedWecomState => {
  const host = globalThis as typeof globalThis & { [WECOM_RUNTIME_SYMBOL]?: EmbeddedWecomState };
  if (!host[WECOM_RUNTIME_SYMBOL]) {
    host[WECOM_RUNTIME_SYMBOL] = { adapter: null, ctx: null, runtime: null };
  }
  return host[WECOM_RUNTIME_SYMBOL];
};

export const stopEmbeddedWecomForTests = (): void => {
  const state = wecomState();
  state.adapter?.stop();
  state.adapter = null;
  state.ctx = null;
  state.runtime = null;
};

const stripHarnessTag = (text: string): string => text.trim().replace(/^§\d+§\s*/, '').trim();

const getDb = (): DatabaseSync => {
  const path = resolveRouterDbPath();
  const raw = globalState[DB_SYMBOL] as unknown as { path?: string; db?: DatabaseSync } | DatabaseSync | undefined;
  const current = raw && 'db' in raw ? raw : undefined;
  const currentDb = current?.db ?? (raw as DatabaseSync | undefined);
  if (!current || current.path !== path) {
    try {
      currentDb?.close();
    } catch {
      // The previous runtime may already have closed it.
    }
    persistRouterDbPath(path);
    globalState[DB_SYMBOL] = { path, db: openRouterDb({ path }) };
  }
  return globalState[DB_SYMBOL]!.db;
};

type ModelRef = { providerID: string; id: string; variant?: string };

type SessionInfo = {
  id: string;
  title?: string;
  agent?: string;
  model?: ModelRef;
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

type SessionHookEvent = { sessionID: string; tools: Record<string, unknown> };

export type PluginContext = {
  location?: { directory?: string };
  session: {
    get: (input: { sessionID: string }) => Promise<SessionInfo>;
    create: (input: Record<string, unknown>) => Promise<SessionInfo>;
    update: (input: Record<string, unknown>) => Promise<unknown>;
    remove?: (input: { sessionID: string }) => Promise<void>;
    prompt: (input: { sessionID: string; text: string; id?: string }) => Promise<unknown>;
    synthetic: (input: { sessionID: string; text: string; id?: string; description?: string }) => Promise<unknown>;
    fork?: (input: { sessionID: string }) => Promise<SessionInfo>;
    context?: (input: { sessionID: string }) => Promise<readonly unknown[]>;
    hook: (name: 'context', callback: (event: SessionHookEvent) => Promise<void> | void) => Promise<unknown>;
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

type ContextMessage = {
  id?: string;
  type?: string;
  content?: unknown;
  time?: { completed?: number };
  error?: unknown;
};

type ExecutionState = {
  bindingId: string | null;
  order: string[];
  texts: Map<string, Map<number, string>>;
};

const errorOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const errorText = (error: unknown): string => {
  if (typeof error === 'string' && error.trim()) return error;
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    if (typeof record.message === 'string' && record.message.trim()) return record.message;
    try {
      const serialized = JSON.stringify(error);
      if (serialized && serialized !== '{}') return serialized;
    } catch {
      return String(error);
    }
  }
  return 'unknown error';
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

const deterministicMessageId = (prefix: string, key: string): string => {
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 24);
  return `msg_${prefix}_${hash}`;
};

const readCliFlag = (name: string): string | null => {
  const args = process.argv.slice(2);
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === `--${name}`) return args[index + 1] ?? null;
    if (arg.startsWith(`--${name}=`)) return arg.slice(name.length + 3);
  }
  return null;
};

const resolveOpenCodeBaseUrl = (): string => {
  const explicit = process.env.OPENCODE_SERVER_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  const rawPort = readCliFlag('port') ?? process.env.OPENCODE_SERVER_PORT ?? '4096';
  const rawHost = readCliFlag('hostname') ?? process.env.OPENCODE_SERVER_HOSTNAME ?? '127.0.0.1';
  const host = rawHost === '0.0.0.0' ? '127.0.0.1' : rawHost === '::' || rawHost === '[::]' ? '[::1]' : rawHost.includes(':') && !rawHost.startsWith('[') ? `[${rawHost}]` : rawHost;
  return `http://${host}:${rawPort}`;
};

/**
 * OpenCode 2.6 does not expose session.fork on the plugin context. Call the local
 * HTTP API from the server process instead; OpenCode passes its password in the
 * environment and its listen port on the command line.
 */
export const forkSessionViaHttp = async (sessionID: string): Promise<SessionInfo> => {
  const password = process.env.OPENCODE_PASSWORD || process.env.OPENCODE_SERVER_PASSWORD || '';
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (password) headers.authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  const response = await fetch(`${resolveOpenCodeBaseUrl()}/api/session/${encodeURIComponent(sessionID)}/fork`, {
    method: 'POST',
    headers,
    body: '{}',
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`session fork failed (${response.status})${detail ? `: ${detail.slice(0, 200)}` : ''}`);
  }
  const payload = await response.json() as { data?: SessionInfo };
  if (!payload.data?.id) throw new Error('session fork returned no session id');
  return payload.data;
};

const RPC_DEFINITION = {
  id: RPC_ID,
  methods: {
    health: {
      input: jsonObject({}),
      output: jsonObject(
        {
          ok: { type: 'boolean' },
          version: { type: 'string' },
          dbPath: { type: 'string' },
          schemaVersion: { type: 'number' },
          directory: { type: ['string', 'null'] },
        },
        ['ok'],
      ),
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
      input: jsonObject(
        { chatId: { type: 'string' }, text: { type: 'string' }, messageId: { type: 'string' } },
        ['chatId', 'text'],
      ),
      output: jsonObject(
        {
          ok: { type: 'boolean' },
          error: { type: 'string' },
          bindingId: { type: 'string' },
          routerSessionId: { type: 'string' },
          workerSessionId: { type: 'string' },
          btw: { type: 'boolean' },
          forkSessionId: { type: 'string' },
        },
        ['ok'],
      ),
    },
    handleCommand: {
      input: jsonObject(
        { chatId: { type: 'string' }, text: { type: 'string' }, messageId: { type: 'string' } },
        ['chatId', 'text'],
      ),
      output: jsonObject(
        { ok: { type: 'boolean' }, reply: { type: 'string' }, error: { type: 'string' } },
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

export const createRouterRuntime = (ctx: PluginContext, options: { btwDefault?: boolean } = {}) => {
  const db = getDb();
  const btwDefault = options.btwDefault === true;
  const roleCache = new Map<string, boolean>();
  const executions = new Map<string, ExecutionState>();
  const pendingWorkerInputs = new Map<string, number>();
  const btwSessions = new Map<string, { binding: BindingRow; pending: boolean }>();

  const clearSessionState = (sessionID: string): void => {
    executions.delete(sessionID);
    pendingWorkerInputs.delete(sessionID);
  };

  const isRouterSession = async (sessionID: string): Promise<boolean> => {
    const cached = roleCache.get(sessionID);
    if (cached !== undefined) return cached;
    if (getBindingBySession(db, sessionID)) {
      roleCache.set(sessionID, true);
      return true;
    }
    try {
      const session = await ctx.session.get({ sessionID });
      const isRouter = readRouterMetadata(session.metadata) !== null;
      roleCache.set(sessionID, isRouter);
      return isRouter;
    } catch {
      return getBindingBySession(db, sessionID) !== null;
    }
  };

  const requireRouterBinding = async (sessionID: string): Promise<BindingRow> => {
    if (!(await isRouterSession(sessionID))) throw new Error('router tool is only available in a router session');
    const binding = getBindingBySession(db, sessionID);
    if (!binding) throw new Error('router session is not bound to a chat');
    return binding;
  };

  const currentBindingForSession = (sessionID: string): BindingRow | null =>
    getBindingBySession(db, sessionID) ?? getBindingByWorkerSession(db, sessionID);

  const sessionBindingForEvent = (sessionID: string): BindingRow | null =>
    currentBindingForSession(sessionID) ?? btwSessions.get(sessionID)?.binding ?? null;

  const forkWorkerSession = async (sessionID: string): Promise<SessionInfo> => {
    if (typeof ctx.session.fork === 'function') return await ctx.session.fork({ sessionID });
    return await forkSessionViaHttp(sessionID);
  };

  const effectiveChatMode = (chatId: string): ChatMode =>
    getChatMode(db, chatId) ?? (btwDefault ? 'btw' : 'normal');

  const setChatModeOverride = (chatId: string, mode: ChatMode): void => {
    if (mode === (btwDefault ? 'btw' : 'normal')) deleteChatMode(db, chatId);
    else setChatMode(db, chatId, mode);
  };

  const wakeRouter = async (binding: BindingRow, text: string, idempotencyKey: string): Promise<boolean> => {
    const existing = insertWake(db, {
      id: deterministicMessageId('wake', idempotencyKey),
      bindingId: binding.id,
      routerSessionId: binding.routerSessionId,
      workerSessionId: binding.workerSessionId,
      text,
      idempotencyKey,
      createdAt: Date.now(),
    }).row;
    if (existing.status === 'delivered') return true;
    try {
      await ctx.session.synthetic({
        sessionID: existing.routerSessionId,
        text: existing.text,
        id: deterministicMessageId('router_wake', existing.idempotencyKey),
      });
      markWakeDelivered(db, existing.id, Date.now());
      return true;
    } catch (error) {
      console.error(`[opencode-router] failed to wake router ${existing.routerSessionId}: ${errorOf(error)}`);
      return false;
    }
  };

  const flushPendingWakes = async (): Promise<void> => {
    for (const wake of listPendingWakes(db, 100)) {
      try {
        await ctx.session.synthetic({
          sessionID: wake.routerSessionId,
          text: wake.text,
          id: deterministicMessageId('router_wake', wake.idempotencyKey),
        });
        markWakeDelivered(db, wake.id, Date.now());
      } catch (error) {
        console.error(`[opencode-router] failed to flush wake ${wake.id}: ${errorOf(error)}`);
      }
    }
  };

  const removeRouterSession = async (routerSessionId: string): Promise<boolean> => {
    if (!ctx.session.remove) return true;
    try {
      await ctx.session.remove({ sessionID: routerSessionId });
      return true;
    } catch (error) {
      const message = errorOf(error);
      if (/not found/i.test(message)) return true;
      console.error(`[opencode-router] failed to remove router session ${routerSessionId}: ${message}`);
      return false;
    }
  };

  const removeForkSession = async (sessionID: string): Promise<void> => {
    if (!ctx.session.remove) return;
    try {
      await ctx.session.remove({ sessionID });
    } catch (error) {
      const message = errorOf(error);
      if (!/not found/i.test(message)) console.error(`[opencode-router] failed to remove btw session ${sessionID}: ${message}`);
    }
  };

  const cleanupBtwSessionsForBinding = async (bindingId: string): Promise<void> => {
    for (const [sessionID, btw] of [...btwSessions]) {
      if (btw.binding.id !== bindingId) continue;
      btwSessions.delete(sessionID);
      clearSessionState(sessionID);
      await removeForkSession(sessionID);
    }
  };

  const runBtw = async (
    binding: BindingRow,
    question: string,
    messageId?: string,
  ): Promise<{ ok: true; forkSessionId: string } | { ok: false; error: string }> => {
    let fork: SessionInfo;
    try {
      fork = await forkWorkerSession(binding.workerSessionId);
    } catch (error) {
      return { ok: false, error: `btw_fork_failed: ${errorOf(error)}` };
    }
    try {
      await ctx.session.update({ sessionID: fork.id, archived: true });
    } catch (error) {
      await removeForkSession(fork.id);
      return { ok: false, error: `btw_archive_failed: ${errorOf(error)}` };
    }
    const btw = { binding, pending: false };
    btwSessions.set(fork.id, btw);
    try {
      await ctx.session.prompt({
        sessionID: fork.id,
        text: question,
        ...(messageId ? { id: deterministicMessageId('btw', messageId) } : {}),
      });
      btw.pending = true;
    } catch (error) {
      btwSessions.delete(fork.id);
      await removeForkSession(fork.id);
      return { ok: false, error: `btw_prompt_failed: ${errorOf(error)}` };
    }
    updateBindingLastActive(db, binding.id, Date.now());
    return { ok: true, forkSessionId: fork.id };
  };

  const detachBinding = async (binding: BindingRow): Promise<void> => {
    clearSessionState(binding.routerSessionId);
    clearSessionState(binding.workerSessionId);
    await cleanupBtwSessionsForBinding(binding.id);
    const removed = await removeRouterSession(binding.routerSessionId);
    if (!removed) throw new Error(`router_session_remove_failed: ${binding.routerSessionId}`);
    deleteBinding(db, binding.id);
    roleCache.delete(binding.routerSessionId);
  };

  const cleanupDeletedSession = async (sessionID: string): Promise<void> => {
    if (btwSessions.has(sessionID)) {
      btwSessions.delete(sessionID);
      clearSessionState(sessionID);
      return;
    }
    const routerBinding = getBindingBySession(db, sessionID);
    if (routerBinding) {
      clearSessionState(routerBinding.routerSessionId);
      clearSessionState(routerBinding.workerSessionId);
      await cleanupBtwSessionsForBinding(routerBinding.id);
      deleteBinding(db, routerBinding.id);
      roleCache.delete(routerBinding.routerSessionId);
      return;
    }
    const workerBinding = getBindingByWorkerSession(db, sessionID);
    if (workerBinding) {
      clearSessionState(workerBinding.workerSessionId);
      clearSessionState(workerBinding.routerSessionId);
      await cleanupBtwSessionsForBinding(workerBinding.id);
      deleteBinding(db, workerBinding.id);
      roleCache.delete(workerBinding.routerSessionId);
      void removeRouterSession(workerBinding.routerSessionId);
      return;
    }
    clearSessionState(sessionID);
    roleCache.delete(sessionID);
  };

  const attachWorkerToChat = async (workerSessionID: string, rawChat: string, channel = 'local'): Promise<BindingRow> => {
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
    const rawDirectory = worker.location?.directory ?? worker.directory ?? ctx.location?.directory ?? null;
    const directory = rawDirectory ? resolve(rawDirectory) : null;
    const routerMeta: AgentRouterMetadata = { version: 1, role: 'router', bindingId, chatId };

    let router: SessionInfo;
    try {
      router = await ctx.session.create({
        title: `Router · ${chatId}`,
        agent: ROUTER_AGENT_ID,
        metadata: { agentRouter: routerMeta },
        permissions: ROUTER_PERMISSIONS,
        ...(worker.model ? { model: worker.model } : {}),
      });
    } catch (error) {
      throw new Error(`router_session_create_failed: ${errorOf(error)}`);
    }

    try {
      await ctx.session.update({ sessionID: router.id, archived: true });
    } catch (error) {
      roleCache.delete(router.id);
      await removeRouterSession(router.id);
      throw new Error(`router_session_update_failed: ${errorOf(error)}`);
    }

    const binding: BindingRow = {
      id: bindingId,
      chatId,
      channel,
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
      roleCache.delete(router.id);
      await removeRouterSession(router.id);
      throw new Error(`binding_insert_failed: ${errorOf(error)}`);
    }

    clearSessionState(workerSessionID);
    roleCache.set(router.id, true);
    return binding;
  };

  const detachWorker = async (workerSessionID: string): Promise<BindingRow> => {
    const binding = getBindingByWorkerSession(db, workerSessionID);
    if (!binding) throw new Error('this worker session is not attached to any chat');
    await detachBinding(binding);
    return binding;
  };

  const ensureMessage = (state: ExecutionState, messageID: string): Map<number, string> => {
    if (!state.order.includes(messageID)) state.order.push(messageID);
    let parts = state.texts.get(messageID);
    if (!parts) {
      parts = new Map();
      state.texts.set(messageID, parts);
    }
    return parts;
  };

  const textFromState = (state: ExecutionState, messageID: string): string => {
    const parts = state.texts.get(messageID);
    if (!parts) return '';
    return [...parts.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, value]) => value)
      .join('\n')
      .trim();
  };

  const textFromContext = (message: ContextMessage): string => {
    if (!Array.isArray(message.content)) return '';
    return message.content
      .filter((entry): entry is { type?: unknown; text?: unknown } => typeof entry === 'object' && entry !== null)
      .filter((entry) => entry.type === 'text' && typeof entry.text === 'string')
      .map((entry) => entry.text as string)
      .join('\n')
      .trim();
  };

  const isCompletedAssistant = (message: ContextMessage): boolean =>
    message.error === undefined && message.time?.completed !== undefined;

  const resolveFinalAssistants = async (
    sessionID: string,
    state: ExecutionState,
  ): Promise<Array<{ messageID: string; text: string }>> => {
    const observed = new Set(state.order);
    for (const id of state.texts.keys()) observed.add(id);
    if (observed.size === 0) return [];

    const fallback = (): Array<{ messageID: string; text: string }> => {
      const ids = state.order.length > 0 ? state.order : [...state.texts.keys()];
      const lastID = ids.at(-1);
      if (!lastID) return [];
      return [{ messageID: lastID, text: textFromState(state, lastID) }];
    };

    if (!ctx.session.context) return fallback();
    let messages: readonly ContextMessage[] | null = null;
    try {
      const raw = await ctx.session.context({ sessionID });
      if (Array.isArray(raw)) messages = raw as ContextMessage[];
    } catch (error) {
      console.error(`[opencode-router] failed to read context for ${sessionID}: ${errorOf(error)}`);
    }
    if (!messages) return fallback();

    const finals: Array<{ messageID: string; text: string }> = [];
    let last: ContextMessage | null = null;
    let sawObserved = false;
    const flush = (): void => {
      if (last && typeof last.id === 'string' && isCompletedAssistant(last)) {
        finals.push({
          messageID: last.id,
          text: textFromContext(last) || textFromState(state, last.id),
        });
      }
      last = null;
    };
    for (const message of messages) {
      if (!message || typeof message !== 'object') continue;
      if (message.type === 'assistant' && typeof message.id === 'string' && observed.has(message.id)) {
        sawObserved = true;
        last = message;
        continue;
      }
      if (message.type === 'idle') flush();
    }
    flush();
    return sawObserved ? finals : fallback();
  };

  const insertRouterReply = (binding: BindingRow, messageID: string, text: string): void => {
    insertOutbox(db, {
      id: `out_${randomUUID()}`,
      bindingId: binding.id,
      routerSessionId: binding.routerSessionId,
      kind: 'router_reply',
      payload: JSON.stringify({ sessionID: binding.routerSessionId, messageID, text: stripHarnessTag(text), chatId: binding.chatId }),
      idempotencyKey: `router_reply:${messageID}`,
      createdAt: Date.now(),
    });
  };

  const insertRouterFailure = (binding: BindingRow, key: string, payload: Record<string, unknown>): void => {
    insertOutbox(db, {
      id: `out_${randomUUID()}`,
      bindingId: binding.id,
      routerSessionId: binding.routerSessionId,
      kind: 'router_failed',
      payload: JSON.stringify({ sessionID: binding.routerSessionId, chatId: binding.chatId, ...payload }),
      idempotencyKey: key,
      createdAt: Date.now(),
    });
  };

  const handleEvent = async (event: { id?: string; type: string; data?: unknown }): Promise<void> => {
    const data = (event.data ?? {}) as Record<string, unknown>;

    if (event.type === 'session.metadata.updated') {
      const sessionID = typeof data.sessionID === 'string' ? data.sessionID : null;
      if (!sessionID) return;
      if (Object.prototype.hasOwnProperty.call(data, 'metadata')) {
        roleCache.set(sessionID, readRouterMetadata(data.metadata) !== null);
      }
      return;
    }

    if (event.type === 'session.moved') {
      const sessionID = typeof data.sessionID === 'string' ? data.sessionID : null;
      if (!sessionID) return;
      const location = data.location as { directory?: unknown } | undefined;
      const directory = typeof location?.directory === 'string' ? location.directory : null;
      if (!directory) return;
      const binding = currentBindingForSession(sessionID);
      if (binding) updateBindingDirectory(db, binding.id, resolve(directory));
      return;
    }

    if (event.type === 'session.deleted') {
      const sessionID = typeof data.sessionID === 'string' ? data.sessionID : null;
      if (sessionID) await cleanupDeletedSession(sessionID);
      return;
    }

    if (event.type === 'session.step.started') {
      const sessionID = typeof data.sessionID === 'string' ? data.sessionID : null;
      const messageID = typeof data.assistantMessageID === 'string' ? data.assistantMessageID : null;
      if (!sessionID || !messageID) return;
      const state = executions.get(sessionID);
      if (!state) return;
      const binding = sessionBindingForEvent(sessionID);
      if (!binding || state.bindingId !== binding.id) return;
      ensureMessage(state, messageID);
      return;
    }

    if (event.type === 'session.text.ended') {
      const sessionID = typeof data.sessionID === 'string' ? data.sessionID : null;
      const messageID = typeof data.assistantMessageID === 'string' ? data.assistantMessageID : null;
      const ordinal = typeof data.ordinal === 'number' ? data.ordinal : 0;
      const text = typeof data.text === 'string' ? data.text : '';
      if (!sessionID || !messageID) return;
      const state = executions.get(sessionID);
      if (!state) return;
      const binding = sessionBindingForEvent(sessionID);
      if (!binding || state.bindingId !== binding.id) return;
      const parts = ensureMessage(state, messageID);
      parts.set(ordinal, text);
      return;
    }

    if (event.type === 'session.execution.started') {
      const sessionID = typeof data.sessionID === 'string' ? data.sessionID : null;
      if (!sessionID) return;
      const binding = sessionBindingForEvent(sessionID);
      if (!binding) return;
      executions.set(sessionID, { bindingId: binding.id, order: [], texts: new Map() });
      return;
    }

    if (event.type !== 'session.execution.succeeded'
      && event.type !== 'session.execution.failed'
      && event.type !== 'session.execution.interrupted') {
      return;
    }

    const sessionID = typeof data.sessionID === 'string' ? data.sessionID : null;
    if (!sessionID) return;
    const state = executions.get(sessionID);
    executions.delete(sessionID);
    if (!state) return;

    const routerBinding = getBindingBySession(db, sessionID);
    if (routerBinding) {
      if (state.bindingId !== routerBinding.id) return;
      if (event.type === 'session.execution.succeeded') {
        const finals = await resolveFinalAssistants(sessionID, state);
        for (const final of finals) {
          const text = stripHarnessTag(final.text);
          if (text) insertRouterReply(routerBinding, final.messageID, text);
        }
        return;
      }
      if (event.type === 'session.execution.failed') {
        insertRouterFailure(routerBinding, `router_failed:${event.id ?? `${sessionID}:${Date.now()}`}`, {
          error: errorText(data.error),
        });
        return;
      }
      const reason = typeof data.reason === 'string' ? data.reason : 'unknown';
      insertRouterFailure(routerBinding, `router_interrupted:${event.id ?? `${sessionID}:${Date.now()}`}`, {
        error: `interrupted: ${reason}`,
        reason,
      });
      return;
    }

    const btw = btwSessions.get(sessionID);
    if (btw) {
      if (state.bindingId !== btw.binding.id) return;
      btwSessions.delete(sessionID);
      if (event.type === 'session.execution.succeeded') {
        const finals = await resolveFinalAssistants(sessionID, state);
        const cleanedReplies = finals
          .map((reply) => ({ ...reply, text: stripHarnessTag(reply.text) }))
          .filter((reply) => reply.text.length > 0);
        if (cleanedReplies.length > 0) {
          for (const reply of cleanedReplies) {
            await wakeRouter(btw.binding, `[btw reply]\n${reply.text}`, `btw_reply:${sessionID}:${reply.messageID}`);
          }
        } else if (btw.pending) {
          await wakeRouter(
            btw.binding,
            '[btw reply]\n(btw finished without a text reply)',
            `btw_empty:${sessionID}:${event.id ?? Date.now()}`,
          );
        }
      } else if (event.type === 'session.execution.failed') {
        await wakeRouter(
          btw.binding,
          `[btw failed]\n${errorText(data.error)}`,
          `btw_failed:${sessionID}:${event.id ?? Date.now()}`,
        );
      } else {
        const reason = typeof data.reason === 'string' ? data.reason : 'unknown';
        await wakeRouter(
          btw.binding,
          `[btw interrupted]\n${reason}`,
          `btw_interrupted:${sessionID}:${event.id ?? Date.now()}`,
        );
      }
      await removeForkSession(sessionID);
      return;
    }

    const workerBinding = getBindingByWorkerSession(db, sessionID);
    if (!workerBinding) return;
    if (state.bindingId !== workerBinding.id) return;

    if (event.type === 'session.execution.succeeded') {
      const finals = await resolveFinalAssistants(sessionID, state);
      const replies = finals.filter((final) => final.text.trim().length > 0);
      const pending = pendingWorkerInputs.get(sessionID) ?? 0;
      pendingWorkerInputs.delete(sessionID);
      const cleanedReplies = replies.map((reply) => ({ ...reply, text: stripHarnessTag(reply.text) })).filter((reply) => reply.text.length > 0);
      if (cleanedReplies.length > 0) {
        for (const reply of cleanedReplies) {
          await wakeRouter(workerBinding, `[worker reply]\n${reply.text}`, `worker_reply:${sessionID}:${reply.messageID}`);
        }
      } else if (pending > 0) {
        await wakeRouter(
          workerBinding,
          '[worker reply]\n(worker finished without a text reply)',
          `worker_empty:${sessionID}:${event.id ?? Date.now()}`,
        );
      }
      return;
    }

    pendingWorkerInputs.delete(sessionID);
    if (event.type === 'session.execution.failed') {
      await wakeRouter(
        workerBinding,
        `[worker failed]\n${errorText(data.error)}`,
        `worker_failed:${sessionID}:${event.id ?? Date.now()}`,
      );
      return;
    }
    const reason = typeof data.reason === 'string' ? data.reason : 'unknown';
    await wakeRouter(
      workerBinding,
      `[worker interrupted]\n${reason}`,
      `worker_interrupted:${sessionID}:${event.id ?? Date.now()}`,
    );
  };

  const startEventLoop = (): AbortController => {
    const controller = new AbortController();
    const retryTimer = setInterval(() => void flushPendingWakes(), 15_000);
    retryTimer.unref?.();
    controller.signal.addEventListener('abort', () => clearInterval(retryTimer), { once: true });
    const types = [
      'session.execution.started',
      'session.execution.succeeded',
      'session.execution.failed',
      'session.execution.interrupted',
      'session.step.started',
      'session.text.ended',
      'session.metadata.updated',
      'session.deleted',
      'session.moved',
    ];
    void (async () => {
      let backoff = 250;
      while (!controller.signal.aborted) {
        try {
          for await (const event of ctx.event.subscribe({ types, signal: controller.signal })) {
            backoff = 250;
            try {
              await handleEvent(event);
            } catch (error) {
              console.error(`[opencode-router] event handler failed for ${event.type}: ${errorOf(error)}`);
            }
          }
          if (controller.signal.aborted) break;
          console.error('[opencode-router] event subscription ended; reconnecting');
        } catch (error) {
          if (controller.signal.aborted) break;
          console.error(`[opencode-router] event subscription failed: ${errorOf(error)}`);
        }
        await new Promise<void>((resolveSleep) => {
          const timer = setTimeout(resolveSleep, backoff);
          timer.unref?.();
          controller.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            resolveSleep();
          }, { once: true });
        });
        backoff = Math.min(backoff * 2, 5000);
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
        pendingWorkerInputs.set(binding.workerSessionId, (pendingWorkerInputs.get(binding.workerSessionId) ?? 0) + 1);
        updateBindingLastActive(db, binding.id, Date.now());
        return result({ ok: true, workerSessionId: binding.workerSessionId });
      },
    },
    {
      name: ROUTER_SEND_FILE_TOOL,
      description: 'Queue a file inside the worker directory to be sent to the bound chat. The channel adapter uploads and delivers it.',
      options: { codemode: false },
      input: jsonObject(
        {
          path: { type: 'string', description: 'Path to the file, absolute or relative to the worker directory.' },
          filename: { type: 'string', description: 'Optional filename shown in the chat.' },
        },
        ['path'],
      ),
      execute: async (raw, context) => {
        const binding = await requireRouterBinding(context.sessionID);
        const input = (raw ?? {}) as { path?: unknown; filename?: unknown };
        const rawPath = typeof input.path === 'string' ? input.path.trim() : '';
        if (!rawPath) throw new Error('path is required');
        if (!binding.directory) throw new Error('binding has no directory');
        const root = resolve(binding.directory);
        const target = resolve(root, rawPath);
        if (target !== root && !target.startsWith(`${root}${sep}`)) {
          throw new Error('file path must be inside the worker directory');
        }
        let size = 0;
        try {
          const stat = statSync(target);
          if (!stat.isFile()) throw new Error('path is not a file');
          size = stat.size;
        } catch (error) {
          throw new Error(`file_not_found: ${errorOf(error)}`);
        }
        if (size <= 0) throw new Error('file is empty');
        if (size > MAX_OUTBOX_FILE_BYTES) throw new Error('file too large (max 50MB)');
        const requestedName = typeof input.filename === 'string' ? input.filename.trim() : '';
        const filename = requestedName ? basename(requestedName) : basename(target);
        insertOutbox(db, {
          id: `out_${randomUUID()}`,
          bindingId: binding.id,
          routerSessionId: binding.routerSessionId,
          kind: 'file',
          payload: JSON.stringify({
            sessionID: binding.routerSessionId,
            chatId: binding.chatId,
            path: target,
            filename,
            size,
          }),
          idempotencyKey: `router_file:${randomUUID()}`,
          createdAt: Date.now(),
        });
        updateBindingLastActive(db, binding.id, Date.now());
        return result({ ok: true, queued: true, path: target, filename, size });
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
      const bindingId = typeof input.bindingId === 'string' ? input.bindingId.trim() : '';
      const chatId = typeof input.chatId === 'string' ? input.chatId.trim() : '';
      const binding = bindingId
        ? getBindingById(db, bindingId)
        : chatId
          ? getBindingByChat(db, chatId)
          : null;
      if (!binding) return { ok: false, error: 'binding_not_found' };
      try {
        await detachBinding(binding);
      } catch (error) {
        return { ok: false, error: errorOf(error) };
      }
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
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (!id) return { ok: false, error: 'id is required' };
      return { ok: true, changed: ackOutbox(db, id, Date.now()) };
    },
    drainOutbox: async (input) => {
      const limit = typeof input.limit === 'number' && Number.isFinite(input.limit) && input.limit > 0 ? Math.floor(input.limit) : 100;
      return { ok: true, outbox: drainOutboxRows(db, limit, input.ack === true) };
    },
    inboundMessage: async (input) => {
      const chatId = typeof input.chatId === 'string' ? input.chatId.trim() : '';
      const text = typeof input.text === 'string' ? input.text.trim() : '';
      const messageId = typeof input.messageId === 'string' && input.messageId.trim() ? input.messageId.trim() : undefined;
      if (!chatId || !text) return { ok: false, error: 'chatId and text are required' };
      const binding = getBindingByChat(db, chatId);
      if (!binding) return { ok: false, error: 'chat_not_bound' };
      if (effectiveChatMode(chatId) === 'btw') {
        const btw = await runBtw(binding, text, messageId);
        if (!btw.ok) return { ok: false, error: btw.error };
        return {
          ok: true,
          bindingId: binding.id,
          routerSessionId: binding.routerSessionId,
          workerSessionId: binding.workerSessionId,
          btw: true,
          forkSessionId: btw.forkSessionId,
        };
      }
      updateBindingLastActive(db, binding.id, Date.now());
      try {
        await ctx.session.prompt({
          sessionID: binding.routerSessionId,
          text,
          ...(messageId ? { id: deterministicMessageId('im', messageId) } : {}),
        });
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
    handleCommand: async (input) => {
      const chatId = typeof input.chatId === 'string' ? input.chatId.trim() : '';
      const text = typeof input.text === 'string' ? input.text.trim() : '';
      const messageId = typeof input.messageId === 'string' && input.messageId.trim() ? input.messageId.trim() : undefined;
      if (!chatId || !text) return { ok: false, error: 'chatId and text are required', reply: '命令格式错误。' };
      const match = text.match(/^(\/\S+)(?:\s+([\s\S]*))?$/);
      const command = (match?.[1] ?? '').toLowerCase();
      const argsText = (match?.[2] ?? '').trim();
      const args = argsText ? argsText.split(/\s+/) : [];
      if (command === '/help') {
        return {
          ok: true,
          reply: [
            '**Router 命令**',
            '- `/attach ses_xxx` 绑定当前会话到一个 OpenCode session',
            '- `/detach` 解除当前会话绑定（保留 worker session）',
            '- `/status` 查看当前绑定状态',
            '- `/btw <question>` 即时 fork 当前 worker 做旁支探索，不向主 worker 追加消息',
            '- `/main` 回到主 worker 模式（当 btwDefault=true 时退出默认 btw 模式）',
            '- `/help` 显示本帮助',
          ].join('\n'),
        };
      }
      if (command === '/btw') {
        const question = argsText;
        const binding = getBindingByChat(db, chatId);
        if (!binding) return { ok: false, error: 'chat_not_bound', reply: '当前会话还没有绑定任何 worker session。' };
        if (!question) {
          if (!btwDefault) return { ok: false, error: 'usage: /btw <question>', reply: '用法：`/btw <问题>`' };
          setChatModeOverride(chatId, 'btw');
          return { ok: true, reply: '已切换为默认 btw 模式：后续消息会 fork worker 做旁支探索，发送 /main 回到主 worker 模式。' };
        }
        const btw = await runBtw(binding, question, messageId);
        if (!btw.ok) return { ok: false, error: btw.error, reply: `fork worker 失败：${btw.error}` };
        return { ok: true, reply: `正在 fork worker 进行旁支探索（fork session: ${btw.forkSessionId}），完成后返回结果。` };
      }
      if (command === '/main') {
        const binding = getBindingByChat(db, chatId);
        if (!binding) return { ok: false, error: 'chat_not_bound', reply: '当前会话还没有绑定任何 worker session。' };
        setChatModeOverride(chatId, 'normal');
        updateBindingLastActive(db, binding.id, Date.now());
        return { ok: true, reply: '已切换回主 worker 模式：后续消息会正常交给 worker。' };
      }
      if (command === '/attach') {
        const sessionID = args.join(' ').trim();
        if (!sessionID) return { ok: false, error: 'usage: /attach <sessionId>', reply: '用法：`/attach ses_xxx`' };
        const existing = getBindingByChat(db, chatId);
        if (existing) {
          return {
            ok: false,
            error: 'chat_already_bound',
            reply: `当前会话已绑定到 worker session ${existing.workerSessionId}，先发送 /detach 解绑。`,
          };
        }
        try {
          const binding = await attachWorkerToChat(sessionID, chatId, 'wecom');
          return {
            ok: true,
            reply: `已绑定当前会话到 worker session ${binding.workerSessionId}（router session: ${binding.routerSessionId}）。`,
          };
        } catch (error) {
          return { ok: false, error: errorOf(error), reply: `绑定失败：${errorOf(error)}` };
        }
      }
      if (command === '/detach') {
        const binding = getBindingByChat(db, chatId);
        if (!binding) return { ok: false, error: 'chat_not_bound', reply: '当前会话还没有绑定任何 worker session。' };
        try {
          await detachBinding(binding);
          return { ok: true, reply: `已解除绑定，worker session ${binding.workerSessionId} 保留。` };
        } catch (error) {
          return { ok: false, error: errorOf(error), reply: `解绑失败：${errorOf(error)}` };
        }
      }
      if (command === '/status') {
        const binding = getBindingByChat(db, chatId);
        if (!binding) {
          return { ok: true, reply: '当前会话未绑定。发送 /attach ses_xxx 绑定一个 OpenCode session。' };
        }
        const pendingOutboxCount = listBindingSummaries(db).find((item) => item.id === binding.id)?.pendingOutboxCount ?? 0;
        const mode = effectiveChatMode(chatId);
        return {
          ok: true,
          reply: [
            '**当前会话绑定**',
            `- worker session: ${binding.workerSessionId}`,
            `- router session: ${binding.routerSessionId}`,
            `- 目录: ${binding.directory ?? '未知'}`,
            `- 模式: ${mode === 'btw' ? 'btw（默认 fork worker，/main 切回）' : 'main（主 worker）'}`,
            `- 待发送消息: ${pendingOutboxCount}`,
          ].join('\n'),
        };
      }
      return { ok: false, error: 'unknown_command', reply: '未知命令，发送 /help 查看可用命令。' };
    },
    touch: async (input) => {
      const binding = getBindingByChat(db, String(input.chatId ?? '').trim());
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
    handleEvent,
    flushPendingWakes,
    startEventLoop,
  };
};

const createEmbeddedWecomRpc = (): RouterRpc => ({
  inboundMessage: async (input) => {
    const runtime = wecomState().runtime;
    if (!runtime) return { ok: false, error: 'plugin_not_ready' } as InboundResult;
    return await runtime.handlers.inboundMessage(input as unknown as Record<string, unknown>) as InboundResult;
  },
  drainOutbox: async (input = {}) => {
    const runtime = wecomState().runtime;
    if (!runtime) return { ok: false, outbox: [] } as DrainOutboxResult;
    return await runtime.handlers.drainOutbox(input as unknown as Record<string, unknown>) as DrainOutboxResult;
  },
  ackOutbox: async (input) => {
    const runtime = wecomState().runtime;
    if (!runtime) return { ok: false, error: 'plugin_not_ready' } as AckOutboxResult;
    return await runtime.handlers.ackOutbox(input as unknown as Record<string, unknown>) as AckOutboxResult;
  },
  handleCommand: async (input) => {
    const runtime = wecomState().runtime;
    if (!runtime) return { ok: false, error: 'plugin_not_ready', reply: 'Router 插件尚未就绪，请稍后重试。' } as CommandResult;
    return await runtime.handlers.handleCommand(input as unknown as Record<string, unknown>) as CommandResult;
  },
});

/**
 * The WeCom connection belongs to the OpenCode server process, not to one
 * location-scoped plugin instance. Locations are evicted after idle time and
 * multiple locations can load this plugin, so the adapter is a process-wide
 * singleton whose RPC always uses the latest live plugin context.
 */
const startEmbeddedWecom = (
  ctx: PluginContext,
  runtime: ReturnType<typeof createRouterRuntime>,
  wecomConfig: WecomConfig | null,
): void => {
  const state = wecomState();
  state.ctx = ctx;
  state.runtime = runtime;
  if (state.adapter) return;
  try {
    if (!wecomConfig) return;
    const wecomLogger: WecomLogger = {
      info: (message) => console.log(`[opencode-router:wecom] ${message}`),
      warn: (message) => console.warn(`[opencode-router:wecom] ${message}`),
      error: (message) => console.error(`[opencode-router:wecom] ${message}`),
      debug: process.env.OPENCODE_ROUTER_WECOM_DEBUG === '1'
        ? (message) => console.debug(`[opencode-router:wecom] ${message}`)
        : undefined,
    };
    const client = new WeComWsClient({
      botId: wecomConfig.botId,
      secret: wecomConfig.secret,
      wsUrl: wecomConfig.wsUrl,
      heartbeatIntervalMs: wecomConfig.heartbeatIntervalMs,
      requestTimeoutMs: wecomConfig.requestTimeoutMs,
      logger: wecomLogger,
    });
    const adapter = createWecomAdapter({
      client,
      rpc: createEmbeddedWecomRpc(),
      logger: wecomLogger,
      pollIntervalMs: wecomConfig.pollIntervalMs,
    });
    state.adapter = adapter;
    adapter.start();
    wecomLogger.info(`adapter started for bot ${wecomConfig.botId.slice(0, 8)}…`);
  } catch (error) {
    console.error(`[opencode-router] failed to start WeCom adapter: ${errorOf(error)}`);
  }
};

export default {
  id: PLUGIN_ID,
  setup: async (ctx: PluginContext) => {
    let wecomConfig: WecomConfig | null = null;
    try {
      wecomConfig = loadWecomConfig();
    } catch (error) {
      console.error(`[opencode-router] failed to load WeCom config: ${errorOf(error)}`);
    }
    const runtime = createRouterRuntime(ctx, { btwDefault: wecomConfig?.btwDefault ?? false });

    await ctx.agent.transform((editor) => {
      editor.update(ROUTER_AGENT_ID, (config) => {
        config.system = ROUTER_SYSTEM_PROMPT;
        config.description = 'OpenCode Router agent: IM-facing layer for one attached worker session.';
        config.mode = 'primary';
        config.hidden = true;
        config.permissions = ROUTER_PERMISSIONS;
      });
    });

    await ctx.session.hook('context', async (event) => {
      if (!(await runtime.isRouterSession(event.sessionID))) {
        for (const tool of ROUTER_TOOLS) delete event.tools[tool];
      }
    });

    await ctx.tool.transform((editor) => {
      for (const tool of runtime.toolDefinitions) editor.add(tool);
    });

    await ctx.tool.hook('execute.before', async (event) => {
      const isRouter = await runtime.isRouterSession(event.sessionID);
      if (isRouter) {
        if (!ROUTER_TOOLS.includes(event.tool)) {
          throw new Error(`Router session cannot execute tool "${event.tool}". Use router tools to forward work or send files.`);
        }
        return;
      }
      if (ROUTER_TOOLS.includes(event.tool)) {
        throw new Error(`${event.tool} is only available in a router session`);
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
    void runtime.flushPendingWakes();
    startEmbeddedWecom(ctx, runtime, wecomConfig);

    return () => {
      controller.abort();
      // The WeCom adapter is process-wide and must survive location eviction.
    };
  },
};
