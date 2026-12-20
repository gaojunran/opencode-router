import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  ackOutbox,
  deleteBinding,
  getBindingByChat,
  getBindingById,
  getBindingBySession,
  getTaskById,
  getTaskByWorkerSession,
  insertBinding,
  insertOutbox,
  insertTask,
  listBindingSummaries,
  listOutbox,
  listTasks,
  openRouterDb,
  resolveRouterDbPath,
  updateBindingLastActive,
  updateTaskStatus,
} from '../../shared/db.ts';
import { readRouterMetadata, withRouterMetadata, withoutRouterMetadata } from '../../shared/metadata.ts';
import {
  SCHEMA_VERSION,
  type AgentRouterMetadata,
  type AgentRouterRole,
  type BindingRow,
  type OutboxStatus,
  type TaskRow,
} from '../../shared/types.ts';

const PLUGIN_ID = 'opencode-router';
const PLUGIN_VERSION = '0.2.0';
const RPC_ID = 'opencode-router';
const ROUTER_AGENT_ID = 'router';
const DEFAULT_WORKER_AGENT = 'build';

const ROUTER_TOOL_NAMES = new Set([
  'router_dispatch',
  'router_list_tasks',
  'router_send_to_task',
  'router_cancel_task',
]);
const WORKER_REPORT_TOOL = 'router_report';

const ROUTER_PERMISSIONS = [
  { action: '*', resource: '*', effect: 'deny' },
  ...[...ROUTER_TOOL_NAMES].map((action) => ({ action, resource: '*', effect: 'allow' })),
];

const ROUTER_SYSTEM_PROMPT = `You are the OpenCode Router. Your job is to route group-chat messages to coding-agent worker sessions and summarize their results.

Do not implement tasks yourself. Use the router tools to dispatch work, check tasks, send follow-ups, or cancel work. Keep replies concise and suitable for the originating chat.

Available tools:
- router_dispatch: create a worker session for a task and send it the initial prompt.
- router_list_tasks: list tasks owned by this router and their current status.
- router_send_to_task: send a follow-up message to an existing worker.
- router_cancel_task: interrupt a running worker and cancel its task.

Workers report back with router_report, and their reports arrive as synthetic messages. When a worker reports, summarize the useful result for the user instead of repeating the raw report verbatim.`;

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

type PluginContext = {
  location?: { directory?: string };
  session: {
    get: (input: { sessionID: string }) => Promise<SessionInfo>;
    create: (input: Record<string, unknown>) => Promise<SessionInfo>;
    update: (input: Record<string, unknown>) => Promise<unknown>;
    prompt: (input: { sessionID: string; text: string }) => Promise<unknown>;
    synthetic: (input: { sessionID: string; text: string }) => Promise<unknown>;
    interrupt: (input: { sessionID: string; resume?: boolean }) => Promise<unknown>;
  };
  agent: {
    transform: (fn: (editor: { update: (id: string, fn: (config: Record<string, unknown>) => void) => void }) => void) => Promise<unknown>;
  };
  tool: {
    transform: (fn: (editor: { add: (tool: ToolDefinition) => void }) => void) => Promise<unknown>;
    hook: (
      name: 'execute.before',
      callback: (event: { tool: string; sessionID: string; agent: string }) => Promise<void> | void,
    ) => Promise<unknown>;
  };
  event: {
    subscribe: (options?: { types?: string[]; signal?: AbortSignal }) => AsyncIterable<{ id?: string; type: string; data?: unknown }>;
  };
  rpc?: {
    register: (definition: unknown, handlers: Record<string, (input: Record<string, unknown>) => Promise<unknown>>) => Promise<unknown>;
  };
};

const errorOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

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
      output: jsonObject({ ok: { type: 'boolean' }, error: { type: 'string' }, bindingId: { type: 'string' }, routerSessionId: { type: 'string' } }, ['ok']),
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
  const roleCache = new Map<string, AgentRouterRole | null>();

  const ownsDirectory = (directory: string | null): boolean => {
    const current = ctx.location?.directory;
    if (!directory || !current) return true;
    return directory === current;
  };

  const roleOf = async (sessionID: string): Promise<AgentRouterRole | null> => {
    if (roleCache.has(sessionID)) return roleCache.get(sessionID) ?? null;
    try {
      const session = await ctx.session.get({ sessionID });
      const role = readRouterMetadata(session.metadata)?.role ?? null;
      roleCache.set(sessionID, role);
      return role;
    } catch {
      return null;
    }
  };

  const requireRouter = async (sessionID: string): Promise<BindingRow> => {
    if ((await roleOf(sessionID)) !== 'router') throw new Error('router tool is only available in a router session');
    const binding = getBindingBySession(db, sessionID);
    if (!binding) throw new Error('router session is not bound to a chat');
    return binding;
  };

  const requireRouterTask = async (sessionID: string, taskId: string): Promise<TaskRow> => {
    await requireRouter(sessionID);
    const task = getTaskById(db, taskId);
    if (!task || task.routerSessionId !== sessionID) throw new Error(`task not found: ${taskId}`);
    return task;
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

  const reportText = (input: {
    taskId: string;
    workerSessionId: string;
    status: string;
    summary: string;
  }): string => `[opencode-router report]
taskId: ${input.taskId}
workerSessionId: ${input.workerSessionId}
status: ${input.status}
summary:
${input.summary}`;

  const handleEvent = async (event: { id?: string; type: string; data?: unknown }): Promise<void> => {
    const data = (event.data ?? {}) as Record<string, unknown>;
    if (event.type === 'session.metadata.updated') {
      const sessionID = typeof data.sessionID === 'string' ? data.sessionID : null;
      if (!sessionID) return;
      const role = readRouterMetadata(data.metadata)?.role ?? null;
      if (role) roleCache.set(sessionID, role);
      else roleCache.delete(sessionID);
      return;
    }

    if (event.type === 'session.text.ended') {
      const sessionID = typeof data.sessionID === 'string' ? data.sessionID : null;
      const messageID = typeof data.assistantMessageID === 'string' ? data.assistantMessageID : null;
      const ordinal = typeof data.ordinal === 'number' ? data.ordinal : 0;
      const text = typeof data.text === 'string' ? data.text : '';
      if (!sessionID || !messageID || !text.trim()) return;
      const binding = getBindingBySession(db, sessionID);
      if (!binding || !ownsDirectory(binding.directory)) return;
      const createdAt = Date.now();
      insertOutbox(db, {
        id: `out_${randomUUID()}`,
        bindingId: binding.id,
        routerSessionId: sessionID,
        kind: 'router_reply',
        payload: JSON.stringify({ sessionID, messageID, ordinal, text }),
        idempotencyKey: `router_reply:${messageID}:${ordinal}`,
        createdAt,
      });
      return;
    }

    if (event.type === 'session.execution.succeeded' || event.type === 'session.execution.failed') {
      const sessionID = typeof data.sessionID === 'string' ? data.sessionID : null;
      if (!sessionID) return;
      const task = getTaskByWorkerSession(db, sessionID);
      if (!task || task.status !== 'running') return;
      const binding = getBindingById(db, task.bindingId);
      if (!binding || !ownsDirectory(binding.directory)) return;
      const succeeded = event.type === 'session.execution.succeeded';
      const status = succeeded ? 'completed' : 'failed';
      const now = Date.now();
      updateTaskStatus(db, task.id, status, now);
      const summary = succeeded ? 'Worker execution finished without calling router_report.' : `Worker execution failed: ${errorOf(data.error)}`;
      const reportId = `rep_${randomUUID()}`;
      const { inserted } = insertOutbox(db, {
        id: reportId,
        bindingId: task.bindingId,
        routerSessionId: task.routerSessionId,
        kind: 'worker_finished',
        payload: JSON.stringify({ reportId, taskId: task.id, workerSessionId: sessionID, routerSessionId: task.routerSessionId, status, summary }),
        idempotencyKey: `worker_finished:${task.id}:${status}:${event.id ?? now}`,
        createdAt: now,
      });
      if (inserted) {
        await wakeRouter(task.routerSessionId, reportText({
          taskId: task.id,
          workerSessionId: sessionID,
          status: 'done_without_report',
          summary,
        }));
      }
    }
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

  const bindSession = async (input: {
    chatId: string;
    sessionId: string;
    channel?: string;
    chatTitle?: string;
  }): Promise<Record<string, unknown>> => {
    const chatId = input.chatId?.trim();
    const sessionId = input.sessionId?.trim();
    if (!chatId || !sessionId) return { ok: false, error: 'chatId and sessionId are required' };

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
    const previousPermissions = Array.isArray(session.permissions) ? JSON.stringify(session.permissions) : null;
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
      previousPermissions,
      createdAt: now,
      updatedAt: now,
      lastActiveAt: now,
    };

    try {
      await ctx.session.update({
        sessionID: sessionId,
        metadata,
        permissions: ROUTER_PERMISSIONS,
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
        permissions: session.permissions ?? [],
        ...(wasArchived ? {} : { archived: false }),
      }).catch(() => undefined);
      return { ok: false, error: `binding_insert_failed: ${errorOf(error)}` };
    }

    roleCache.set(sessionId, 'router');
    return { ok: true, binding };
  };

  const unbindSession = async (input: { chatId?: string; bindingId?: string }): Promise<Record<string, unknown>> => {
    const binding = input.bindingId
      ? getBindingById(db, input.bindingId)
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
      let previousPermissions: unknown[] = [];
      if (binding.previousPermissions) {
        try {
          const parsed = JSON.parse(binding.previousPermissions);
          if (Array.isArray(parsed)) previousPermissions = parsed;
        } catch {
          previousPermissions = [];
        }
      }
      try {
        await ctx.session.update({
          sessionID: binding.routerSessionId,
          metadata: withoutRouterMetadata(session.metadata),
          permissions: previousPermissions,
          ...(binding.wasArchived ? {} : { archived: false }),
        });
      } catch (error) {
        return { ok: false, error: `session_update_failed: ${errorOf(error)}` };
      }
    }

    deleteBinding(db, binding.id);
    roleCache.delete(binding.routerSessionId);
    return { ok: true, removed: binding };
  };

  const toolDefinitions: ToolDefinition[] = [
    {
      name: 'router_dispatch',
      description: 'Create a worker session for a task and send it the initial prompt. Use this instead of doing the work yourself.',
      options: { codemode: false },
      input: jsonObject(
        {
          title: { type: 'string', description: 'Short task title for the worker session.' },
          prompt: { type: 'string', description: 'Complete task prompt for the worker.' },
          agent: { type: 'string', description: 'Optional worker agent id. Defaults to build.' },
        },
        ['title', 'prompt'],
      ),
      execute: async (raw, context) => {
        const binding = await requireRouter(context.sessionID);
        const input = (raw ?? {}) as { title?: unknown; prompt?: unknown; agent?: unknown };
        const title = typeof input.title === 'string' ? input.title.trim() : '';
        const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
        if (!title || !prompt) throw new Error('title and prompt are required');
        const workerAgent = typeof input.agent === 'string' && input.agent.trim() ? input.agent.trim() : DEFAULT_WORKER_AGENT;
        const taskId = `task_${randomUUID()}`;
        const now = Date.now();
        const metadata: AgentRouterMetadata = {
          version: 1,
          role: 'worker',
          routerSessionId: context.sessionID,
          taskId,
          bindingId: binding.id,
        };

        let worker: SessionInfo;
        try {
          worker = await ctx.session.create({
            title: `Task: ${title}`,
            agent: workerAgent,
            metadata: { agentRouter: metadata },
          });
        } catch (error) {
          throw new Error(`worker_create_failed: ${errorOf(error)}`);
        }
        roleCache.set(worker.id, 'worker');

        const task: TaskRow = {
          id: taskId,
          bindingId: binding.id,
          routerSessionId: context.sessionID,
          workerSessionId: worker.id,
          title,
          status: 'running',
          createdAt: now,
          updatedAt: now,
          completedAt: null,
        };
        insertTask(db, task);
        updateBindingLastActive(db, binding.id, now);

        try {
          await ctx.session.prompt({ sessionID: worker.id, text: prompt });
        } catch (error) {
          updateTaskStatus(db, taskId, 'failed', Date.now());
          throw new Error(`worker_prompt_failed: ${errorOf(error)}`);
        }

        return result({ ok: true, taskId, workerSessionId: worker.id, status: 'running' });
      },
    },
    {
      name: 'router_list_tasks',
      description: 'List tasks owned by this router session with their worker session ids and statuses.',
      options: { codemode: false },
      input: jsonObject({}),
      execute: async (_raw, context) => {
        await requireRouter(context.sessionID);
        return result({ ok: true, tasks: listTasks(db, { routerSessionId: context.sessionID }) });
      },
    },
    {
      name: 'router_send_to_task',
      description: 'Send a follow-up message to an existing worker session for a task owned by this router.',
      options: { codemode: false },
      input: jsonObject(
        {
          taskId: { type: 'string' },
          message: { type: 'string' },
        },
        ['taskId', 'message'],
      ),
      execute: async (raw, context) => {
        const input = (raw ?? {}) as { taskId?: unknown; message?: unknown };
        const taskId = typeof input.taskId === 'string' ? input.taskId.trim() : '';
        const message = typeof input.message === 'string' ? input.message.trim() : '';
        if (!taskId || !message) throw new Error('taskId and message are required');
        const task = await requireRouterTask(context.sessionID, taskId);
        if (task.status === 'cancelled') throw new Error(`task is cancelled: ${taskId}`);

        try {
          await ctx.session.prompt({ sessionID: task.workerSessionId, text: message });
        } catch (error) {
          throw new Error(`worker_prompt_failed: ${errorOf(error)}`);
        }
        const now = Date.now();
        if (task.status !== 'running') updateTaskStatus(db, taskId, 'running', now);
        const binding = getBindingById(db, task.bindingId);
        if (binding) updateBindingLastActive(db, binding.id, now);
        return result({ ok: true, taskId, workerSessionId: task.workerSessionId, status: 'running' });
      },
    },
    {
      name: 'router_cancel_task',
      description: 'Interrupt a running worker and mark its task cancelled.',
      options: { codemode: false },
      input: jsonObject({ taskId: { type: 'string' } }, ['taskId']),
      execute: async (raw, context) => {
        const input = (raw ?? {}) as { taskId?: unknown };
        const taskId = typeof input.taskId === 'string' ? input.taskId.trim() : '';
        if (!taskId) throw new Error('taskId is required');
        const task = await requireRouterTask(context.sessionID, taskId);
        if (task.status !== 'running') {
          return result({ ok: true, taskId, workerSessionId: task.workerSessionId, status: task.status, changed: false });
        }
        try {
          await ctx.session.interrupt({ sessionID: task.workerSessionId, resume: false });
        } catch (error) {
          throw new Error(`worker_interrupt_failed: ${errorOf(error)}`);
        }
        const now = Date.now();
        updateTaskStatus(db, taskId, 'cancelled', now);
        const binding = getBindingById(db, task.bindingId);
        if (binding) updateBindingLastActive(db, binding.id, now);
        return result({ ok: true, taskId, workerSessionId: task.workerSessionId, status: 'cancelled', changed: true });
      },
    },
    {
      name: WORKER_REPORT_TOOL,
      description: 'Report progress, a blocker, completion, or failure for this worker task to the router.',
      options: { codemode: false },
      input: jsonObject(
        {
          status: { type: 'string', enum: ['progress', 'blocked', 'done', 'failed'] },
          summary: { type: 'string', description: 'Concise report for the router and user.' },
        },
        ['status', 'summary'],
      ),
      execute: async (raw, context) => {
        const role = await roleOf(context.sessionID);
        if (role !== 'worker') throw new Error('router_report is only available in a worker session');
        const input = (raw ?? {}) as { status?: unknown; summary?: unknown };
        const status = typeof input.status === 'string' ? input.status : '';
        const summary = typeof input.summary === 'string' ? input.summary.trim() : '';
        if (!['progress', 'blocked', 'done', 'failed'].includes(status)) throw new Error('status must be progress, blocked, done, or failed');
        if (!summary) throw new Error('summary is required');

        const session = await ctx.session.get({ sessionID: context.sessionID });
        const meta = readRouterMetadata(session.metadata);
        const taskId = meta?.taskId;
        if (!taskId) throw new Error('worker session has no task metadata');
        const task = getTaskById(db, taskId);
        if (!task || task.workerSessionId !== context.sessionID) throw new Error(`task not found for worker: ${taskId}`);

        const now = Date.now();
        const nextStatus = status === 'done' ? 'completed' : status === 'failed' ? 'failed' : 'running';
        updateTaskStatus(db, task.id, nextStatus, now);
        const reportId = `rep_${randomUUID()}`;
        const idempotencyKey = status === 'done' || status === 'failed'
          ? `task_report:${task.id}:${status}:${context.messageID ?? reportId}`
          : `task_report:${task.id}:${status}:${reportId}`;
        const { row, inserted } = insertOutbox(db, {
          id: reportId,
          bindingId: task.bindingId,
          routerSessionId: task.routerSessionId,
          kind: 'task_report',
          payload: JSON.stringify({
            reportId,
            taskId: task.id,
            workerSessionId: context.sessionID,
            routerSessionId: task.routerSessionId,
            status,
            summary,
          }),
          idempotencyKey,
          createdAt: now,
        });
        const binding = getBindingById(db, task.bindingId);
        if (binding) updateBindingLastActive(db, binding.id, now);
        const woken = inserted
          ? await wakeRouter(task.routerSessionId, reportText({
            taskId: task.id,
            workerSessionId: context.sessionID,
            status,
            summary,
          }))
          : false;
        return result({ ok: true, reportId: row.id, taskStatus: nextStatus, duplicate: !inserted, woken });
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
    bind: async (input) => bindSession({
      chatId: String(input.chatId ?? ''),
      sessionId: String(input.sessionId ?? ''),
      channel: typeof input.channel === 'string' ? input.channel : undefined,
      chatTitle: typeof input.chatTitle === 'string' ? input.chatTitle : undefined,
    }),
    unbind: async (input) => unbindSession({
      chatId: typeof input.chatId === 'string' ? input.chatId : undefined,
      bindingId: typeof input.bindingId === 'string' ? input.bindingId : undefined,
    }),
    listBindings: async () => ({ ok: true, bindings: listBindingSummaries(db) }),
    listTasks: async (input) => ({
      ok: true,
      tasks: listTasks(db, {
        bindingId: typeof input.bindingId === 'string' ? input.bindingId : undefined,
        routerSessionId: typeof input.routerSessionId === 'string' ? input.routerSessionId : undefined,
      }),
    }),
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
      return { ok: true, bindingId: binding.id, routerSessionId: binding.routerSessionId };
    },
    touch: async (input) => {
      const binding = getBindingByChat(db, String(input.chatId ?? ''));
      if (!binding) return { ok: false, error: 'binding_not_found' };
      updateBindingLastActive(db, binding.id, Date.now());
      return { ok: true };
    },
  };

  return { db, roleCache, ownsDirectory, roleOf, toolDefinitions, handlers, startEventLoop };
};

export default {
  id: PLUGIN_ID,
  setup: async (ctx: PluginContext) => {
    const runtime = createRuntime(ctx);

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
        config.permissions = ROUTER_PERMISSIONS;
      });
    });

    await ctx.tool.transform((editor) => {
      for (const tool of runtime.toolDefinitions) editor.add(tool);
    });

    await ctx.tool.hook('execute.before', async (event) => {
      const role = await runtime.roleOf(event.sessionID);
      if (role === 'router') {
        if (!ROUTER_TOOL_NAMES.has(event.tool)) {
          throw new Error(`Router session cannot execute tool "${event.tool}". Use router tools to dispatch or manage tasks.`);
        }
        return;
      }
      if (event.tool === WORKER_REPORT_TOOL) {
        if (role !== 'worker') throw new Error('router_report is only available in a worker session');
        return;
      }
      if (event.tool.startsWith('router_')) {
        throw new Error(`Router tool "${event.tool}" is only available in a router session.`);
      }
    });

    if (ctx.rpc?.register) {
      await ctx.rpc.register(RPC_DEFINITION, runtime.handlers);
    }

    const controller = runtime.startEventLoop();
    return () => {
      controller.abort();
    };
  },
};
