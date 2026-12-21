import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerWebSocket } from 'bun';
import plugin, { createRouterRuntime, forkSessionViaHttp, stopEmbeddedWecomForTests, type PluginContext } from '../opencode-plugin/src/index.ts';
import { getBindingByChat, getOutboxByKey, insertOutbox, listOutbox, listPendingWakes, openRouterDb } from '../shared/db.ts';

const dirs: string[] = [];
const originalDb = process.env.OPENCODE_ROUTER_DB;
const originalHome = process.env.HOME;
const originalWecomEnv = {
  config: process.env.OPENCODE_ROUTER_WECOM_CONFIG,
  botId: process.env.WECOM_BOT_ID,
  secret: process.env.WECOM_BOT_SECRET,
};
const DB_SYMBOL = Symbol.for('opencode-router.db');

const restoreEnv = (key: string, value: string | undefined): void => {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
};

const waitFor = async (predicate: () => boolean, timeoutMs = 3000): Promise<void> => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
};

const assistant = (id: string, text = '', completed = true) => ({
  id,
  type: 'assistant',
  content: text ? [{ type: 'text', text }] : [],
  time: completed ? { completed: 1 } : {},
});

const idle = () => ({ id: `idle_${Math.random()}`, type: 'idle' });

const createMock = () => {
  const sessions = new Map<string, Record<string, any>>();
  const created: Array<Record<string, any>> = [];
  const updated: Array<Record<string, any>> = [];
  const prompts: Array<{ sessionID: string; text: string; id?: string }> = [];
  const syntheticAttempts: Array<{ sessionID: string; text: string; id?: string }> = [];
  const syntheticDelivered: Array<{ sessionID: string; text: string; id?: string }> = [];
  const removed: string[] = [];
  const contexts = new Map<string, unknown[]>();
  const forks: Array<{ sessionID: string; id: string }> = [];
  let routerCounter = 0;
  let forkCounter = 0;
  let syntheticShouldFail = false;
  let forkShouldFail = false;
  let contextHook: ((event: { sessionID: string; tools: Record<string, unknown> }) => Promise<void> | void) | null = null;
  let executeHook: ((event: { tool: string; sessionID: string; agent: string }) => Promise<void> | void) | null = null;
  let commands: Array<Record<string, any>> = [];
  let tools: Array<Record<string, any>> = [];
  let rpcHandlers: Record<string, (input: Record<string, unknown>) => Promise<unknown>> = {};

  sessions.set('ses_worker', {
    id: 'ses_worker',
    title: 'Worker main',
    model: { providerID: 'fake', id: 'model-b' },
    location: { directory: '/tmp/project' },
  });

  const ctx = {
    location: { directory: '/tmp/project' },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const session = sessions.get(sessionID);
        if (!session) throw new Error(`Session not found: ${sessionID}`);
        return session;
      },
      create: async (input: Record<string, any>) => {
        const id = `ses_router_${++routerCounter}`;
        const session = {
          id,
          title: input.title,
          agent: input.agent,
          metadata: input.metadata,
          permissions: input.permissions,
          model: input.model,
          location: { directory: '/tmp/project' },
        };
        sessions.set(id, session);
        created.push({ ...input, id });
        return session;
      },
      update: async (input: Record<string, any>) => {
        updated.push(input);
        const session = sessions.get(input.sessionID);
        if (!session) throw new Error('Session not found');
        if (input.archived) session.time = { archived: Date.now() };
        if (input.permissions) session.permissions = input.permissions;
        if (input.metadata) session.metadata = input.metadata;
      },
      remove: async ({ sessionID }: { sessionID: string }) => {
        if (!sessions.has(sessionID)) throw new Error(`Session not found: ${sessionID}`);
        sessions.delete(sessionID);
        removed.push(sessionID);
      },
      prompt: async (input: { sessionID: string; text: string; id?: string }) => {
        prompts.push(input);
        return { id: input.id ?? 'msg_prompt' };
      },
      synthetic: async (input: { sessionID: string; text: string; id?: string }) => {
        syntheticAttempts.push(input);
        if (syntheticShouldFail) throw new Error('router session unavailable');
        syntheticDelivered.push(input);
        return { id: input.id ?? 'msg_synthetic' };
      },
      fork: async ({ sessionID }: { sessionID: string }) => {
        if (forkShouldFail) throw new Error('fork failed');
        const parent = sessions.get(sessionID);
        if (!parent) throw new Error(`Session not found: ${sessionID}`);
        const id = `ses_fork_${++forkCounter}`;
        const session = { ...parent, id, title: `${parent.title ?? 'Session'} (fork #${forkCounter})`, time: {} };
        sessions.set(id, session);
        forks.push({ sessionID, id });
        return session;
      },
      context: async ({ sessionID }: { sessionID: string }) => contexts.get(sessionID) ?? [],
      hook: async (name: string, callback: (event: any) => Promise<void> | void) => {
        if (name === 'context') contextHook = callback;
        return { dispose: async () => {} };
      },
    },
    agent: {
      transform: async (fn: (editor: { update: (id: string, fn: (config: Record<string, unknown>) => void) => void }) => void) => {
        fn({ update: () => {} });
        return { dispose: async () => {} };
      },
    },
    tool: {
      transform: async (fn: (editor: { add: (tool: Record<string, any>) => void }) => void) => {
        fn({ add: (tool) => tools.push(tool) });
        return { dispose: async () => {} };
      },
      hook: async (name: string, callback: (event: any) => Promise<void> | void) => {
        if (name === 'execute.before') executeHook = callback;
        return { dispose: async () => {} };
      },
    },
    command: {
      transform: async (fn: (editor: { add: (command: Record<string, any>) => void }) => void) => {
        fn({ add: (command) => commands.push(command) });
        return { dispose: async () => {} };
      },
    },
    event: {
      subscribe: ({ signal }: { signal?: AbortSignal } = {}) => ({
        async *[Symbol.asyncIterator]() {
          await new Promise<void>((resolve) => {
            if (signal?.aborted) resolve();
            else signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        },
      }),
    },
    rpc: {
      register: async (_definition: unknown, handlers: Record<string, (input: Record<string, unknown>) => Promise<unknown>>) => {
        rpcHandlers = handlers;
        return { dispose: async () => {} };
      },
    },
  } as unknown as PluginContext;

  return {
    ctx,
    state: {
      sessions,
      created,
      updated,
      prompts,
      syntheticAttempts,
      syntheticDelivered,
      removed,
      contexts,
      forks,
      get syntheticShouldFail() { return syntheticShouldFail; },
      set syntheticShouldFail(value: boolean) { syntheticShouldFail = value; },
      get forkShouldFail() { return forkShouldFail; },
      set forkShouldFail(value: boolean) { forkShouldFail = value; },
      get contextHook() { return contextHook; },
      get executeHook() { return executeHook; },
      get commands() { return commands; },
      get tools() { return tools; },
      get rpcHandlers() { return rpcHandlers; },
    },
  };
};

const tempDbPath = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'opencode-router-plugin-test-'));
  dirs.push(dir);
  return join(dir, 'router.db');
};

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'opencode-router-plugin-home-'));
  dirs.push(dir);
  process.env.HOME = dir;
  process.env.OPENCODE_ROUTER_DB = tempDbPath();
  delete process.env.OPENCODE_ROUTER_WECOM_CONFIG;
  delete process.env.WECOM_BOT_ID;
  delete process.env.WECOM_BOT_SECRET;
  delete (globalThis as Record<symbol, unknown>)[DB_SYMBOL];
});

afterEach(() => {
  stopEmbeddedWecomForTests();
  delete (globalThis as Record<symbol, unknown>)[DB_SYMBOL];
  restoreEnv('OPENCODE_ROUTER_DB', originalDb);
  restoreEnv('HOME', originalHome);
  restoreEnv('OPENCODE_ROUTER_WECOM_CONFIG', originalWecomEnv.config);
  restoreEnv('WECOM_BOT_ID', originalWecomEnv.botId);
  restoreEnv('WECOM_BOT_SECRET', originalWecomEnv.secret);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const attach = async (runtime: ReturnType<typeof createRouterRuntime>, chatId = 'chat:1') => {
  const attachCommand = runtime.commandDefinitions.find((command) => command.name === 'router-attach');
  if (!attachCommand) throw new Error('missing router-attach');
  await attachCommand.execute({ sessionID: 'ses_worker', prompt: { text: chatId } });
  return getBindingByChat(openRouterDb(), chatId)!;
};

describe('plugin runtime: attach and detach', () => {
  test('creates archived router session with worker model and leaves worker untouched', async () => {
    const mock = createMock();
    const runtime = createRouterRuntime(mock.ctx);
    const binding = await attach(runtime);

    expect(binding.workerSessionId).toBe('ses_worker');
    expect(binding.routerSessionId).toMatch(/^ses_router_/);
    expect(mock.state.created).toHaveLength(1);
    expect(mock.state.created[0]?.agent).toBe('router');
    expect(mock.state.created[0]?.model).toEqual({ providerID: 'fake', id: 'model-b' });
    expect(mock.state.created[0]?.permissions).toEqual([
      { action: '*', resource: '*', effect: 'deny' },
      { action: 'router_forward_to_worker', resource: '*', effect: 'allow' },
      { action: 'router_send_file', resource: '*', effect: 'allow' },
    ]);
    expect(mock.state.updated).toContainEqual({ sessionID: binding.routerSessionId, archived: true });
    expect(mock.state.sessions.get('ses_worker')?.metadata).toBeUndefined();
    expect(mock.state.sessions.get('ses_worker')?.permissions).toBeUndefined();
  });

  test('detach removes router session and binding; remove failure keeps binding', async () => {
    const mock = createMock();
    const runtime = createRouterRuntime(mock.ctx);
    const binding = await attach(runtime);
    const detachCommand = runtime.commandDefinitions.find((command) => command.name === 'router-detach');
    if (!detachCommand) throw new Error('missing router-detach');

    await detachCommand.execute({ sessionID: 'ses_worker', prompt: {} });
    expect(getBindingByChat(openRouterDb(), 'chat:1')).toBeNull();
    expect(mock.state.sessions.has(binding.routerSessionId)).toBe(false);
    expect(mock.state.sessions.has('ses_worker')).toBe(true);

    const binding2 = await attach(runtime, 'chat:2');
    mock.state.sessions.delete(binding2.routerSessionId);
    // Missing sessions are treated as already removed.
    await expect(detachCommand.execute({ sessionID: 'ses_worker', prompt: {} })).resolves.toBeUndefined();
    expect(getBindingByChat(openRouterDb(), 'chat:2')).toBeNull();
  });
});

describe('plugin runtime: events and communication', () => {
  test('router intermediate narration is not sent; worker reply wakes router; router final text enters outbox', async () => {
    const mock = createMock();
    const runtime = createRouterRuntime(mock.ctx);
    const binding = await attach(runtime);
    const routerID = binding.routerSessionId;

    // Router execution: step 1 narrates + tool call, step 2 final is empty.
    await runtime.handleEvent({ type: 'session.execution.started', data: { sessionID: routerID } });
    await runtime.handleEvent({ type: 'session.step.started', data: { sessionID: routerID, assistantMessageID: 'msg_r1' } });
    await runtime.handleEvent({ type: 'session.text.ended', data: { sessionID: routerID, assistantMessageID: 'msg_r1', ordinal: 0, text: 'I will forward this.' } });
    mock.state.contexts.set(routerID, [assistant('msg_r1', 'I will forward this.'), assistant('msg_r2', ''), idle()]);

    const tool = runtime.toolDefinitions.find((item) => item.name === 'router_forward_to_worker');
    if (!tool) throw new Error('missing tool');
    const toolResult = await tool.execute({ text: 'Please answer normally.' }, { sessionID: routerID, agent: 'router' });
    expect(toolResult.content).toContain('"ok": true');
    expect(mock.state.prompts).toContainEqual({ sessionID: 'ses_worker', text: 'Please answer normally.' });

    await runtime.handleEvent({ type: 'session.step.started', data: { sessionID: routerID, assistantMessageID: 'msg_r2' } });
    await runtime.handleEvent({ type: 'session.text.ended', data: { sessionID: routerID, assistantMessageID: 'msg_r2', ordinal: 0, text: '' } });
    await runtime.handleEvent({ id: 'evt_r1', type: 'session.execution.succeeded', data: { sessionID: routerID } });
    expect(listOutbox(openRouterDb())).toEqual([]);

    // Worker execution: final reply wakes router with deterministic synthetic id.
    await runtime.handleEvent({ type: 'session.execution.started', data: { sessionID: 'ses_worker' } });
    await runtime.handleEvent({ type: 'session.step.started', data: { sessionID: 'ses_worker', assistantMessageID: 'msg_w1' } });
    await runtime.handleEvent({ type: 'session.text.ended', data: { sessionID: 'ses_worker', assistantMessageID: 'msg_w1', ordinal: 0, text: 'NORMAL_WORKER_REPLY: all done.' } });
    mock.state.contexts.set('ses_worker', [assistant('msg_w1', 'NORMAL_WORKER_REPLY: all done.'), idle()]);
    await runtime.handleEvent({ id: 'evt_w1', type: 'session.execution.succeeded', data: { sessionID: 'ses_worker' } });

    expect(mock.state.syntheticDelivered).toHaveLength(1);
    expect(mock.state.syntheticDelivered[0]?.sessionID).toBe(routerID);
    expect(mock.state.syntheticDelivered[0]?.text).toBe('[worker reply]\nNORMAL_WORKER_REPLY: all done.');
    expect(mock.state.syntheticDelivered[0]?.id).toMatch(/^msg_router_wake_/);
    expect(listPendingWakes(openRouterDb())).toEqual([]);

    // Router follow-up turn produces the group reply.
    await runtime.handleEvent({ type: 'session.execution.started', data: { sessionID: routerID } });
    await runtime.handleEvent({ type: 'session.step.started', data: { sessionID: routerID, assistantMessageID: 'msg_r3' } });
    await runtime.handleEvent({ type: 'session.text.ended', data: { sessionID: routerID, assistantMessageID: 'msg_r3', ordinal: 0, text: 'Router summary: done.' } });
    mock.state.contexts.set(routerID, [
      assistant('msg_r1', 'I will forward this.'),
      assistant('msg_r2', ''),
      idle(),
      assistant('msg_r3', 'Router summary: done.'),
      idle(),
    ]);
    await runtime.handleEvent({ id: 'evt_r2', type: 'session.execution.succeeded', data: { sessionID: routerID } });

    const outbox = listOutbox(openRouterDb());
    expect(outbox).toHaveLength(1);
    expect(outbox[0]?.kind).toBe('router_reply');
    expect(outbox[0]?.idempotencyKey).toBe('router_reply:msg_r3');
    expect(JSON.parse(outbox[0]!.payload)).toEqual({
      sessionID: routerID,
      messageID: 'msg_r3',
      text: 'Router summary: done.',
      chatId: 'chat:1',
    });
  });

  test('leading harness tags are stripped from worker replies and router outbox text', async () => {
    const mock = createMock();
    const runtime = createRouterRuntime(mock.ctx);
    const binding = await attach(runtime);
    const routerID = binding.routerSessionId;

    await runtime.handleEvent({ type: 'session.execution.started', data: { sessionID: 'ses_worker' } });
    await runtime.handleEvent({ type: 'session.step.started', data: { sessionID: 'ses_worker', assistantMessageID: 'msg_w1' } });
    await runtime.handleEvent({ type: 'session.text.ended', data: { sessionID: 'ses_worker', assistantMessageID: 'msg_w1', ordinal: 0, text: '§2§ 17 × 23 = 391。' } });
    mock.state.contexts.set('ses_worker', [assistant('msg_w1', '§2§ 17 × 23 = 391。'), idle()]);
    await runtime.handleEvent({ id: 'evt_w1', type: 'session.execution.succeeded', data: { sessionID: 'ses_worker' } });
    expect(mock.state.syntheticDelivered[0]?.text).toBe('[worker reply]\n17 × 23 = 391。');

    await runtime.handleEvent({ type: 'session.execution.started', data: { sessionID: routerID } });
    await runtime.handleEvent({ type: 'session.step.started', data: { sessionID: routerID, assistantMessageID: 'msg_r1' } });
    await runtime.handleEvent({ type: 'session.text.ended', data: { sessionID: routerID, assistantMessageID: 'msg_r1', ordinal: 0, text: '§5§ worker 的回答：**17 × 23 = 391**。' } });
    mock.state.contexts.set(routerID, [assistant('msg_r1', '§5§ worker 的回答：**17 × 23 = 391**。'), idle()]);
    await runtime.handleEvent({ id: 'evt_r1', type: 'session.execution.succeeded', data: { sessionID: routerID } });

    const outbox = listOutbox(openRouterDb());
    expect(outbox).toHaveLength(1);
    expect(JSON.parse(outbox[0]!.payload).text).toBe('worker 的回答：**17 × 23 = 391**。');
  });

  test('one worker execution with multiple idle-delimited turns wakes router once per final reply', async () => {
    const mock = createMock();
    const runtime = createRouterRuntime(mock.ctx);
    await attach(runtime);

    await runtime.handleEvent({ type: 'session.execution.started', data: { sessionID: 'ses_worker' } });
    await runtime.handleEvent({ type: 'session.step.started', data: { sessionID: 'ses_worker', assistantMessageID: 'msg_w1' } });
    await runtime.handleEvent({ type: 'session.text.ended', data: { sessionID: 'ses_worker', assistantMessageID: 'msg_w1', ordinal: 0, text: 'first' } });
    await runtime.handleEvent({ type: 'session.step.started', data: { sessionID: 'ses_worker', assistantMessageID: 'msg_w2' } });
    await runtime.handleEvent({ type: 'session.text.ended', data: { sessionID: 'ses_worker', assistantMessageID: 'msg_w2', ordinal: 0, text: 'second' } });
    mock.state.contexts.set('ses_worker', [
      assistant('msg_w1', 'first'),
      idle(),
      assistant('msg_w2', 'second'),
      idle(),
    ]);
    await runtime.handleEvent({ id: 'evt_w_multi', type: 'session.execution.succeeded', data: { sessionID: 'ses_worker' } });

    expect(mock.state.syntheticDelivered.map((item) => item.text)).toEqual([
      '[worker reply]\nfirst',
      '[worker reply]\nsecond',
    ]);
    expect(mock.state.syntheticDelivered[0]?.id).not.toBe(mock.state.syntheticDelivered[1]?.id);
  });

  test('control execution without text does not wake router; pending forward gets placeholder', async () => {
    const mock = createMock();
    const runtime = createRouterRuntime(mock.ctx);
    const binding = await attach(runtime);

    await runtime.handleEvent({ type: 'session.execution.started', data: { sessionID: 'ses_worker' } });
    await runtime.handleEvent({ type: 'session.step.started', data: { sessionID: 'ses_worker', assistantMessageID: 'msg_control' } });
    mock.state.contexts.set('ses_worker', [assistant('msg_control', ''), idle()]);
    await runtime.handleEvent({ id: 'evt_control', type: 'session.execution.succeeded', data: { sessionID: 'ses_worker' } });
    expect(mock.state.syntheticDelivered).toHaveLength(0);

    const tool = runtime.toolDefinitions.find((item) => item.name === 'router_forward_to_worker')!;
    await tool.execute({ text: 'do work' }, { sessionID: binding.routerSessionId, agent: 'router' });
    await runtime.handleEvent({ type: 'session.execution.started', data: { sessionID: 'ses_worker' } });
    await runtime.handleEvent({ type: 'session.step.started', data: { sessionID: 'ses_worker', assistantMessageID: 'msg_empty' } });
    mock.state.contexts.set('ses_worker', [assistant('msg_empty', ''), idle()]);
    await runtime.handleEvent({ id: 'evt_empty', type: 'session.execution.succeeded', data: { sessionID: 'ses_worker' } });
    expect(mock.state.syntheticDelivered.map((item) => item.text)).toEqual(['[worker reply]\n(worker finished without a text reply)']);
  });

  test('detach/reattach ignores stale execution events from the previous binding', async () => {
    const mock = createMock();
    const runtime = createRouterRuntime(mock.ctx);
    await attach(runtime, 'chat:old');

    await runtime.handleEvent({ type: 'session.execution.started', data: { sessionID: 'ses_worker' } });
    await runtime.handleEvent({ type: 'session.step.started', data: { sessionID: 'ses_worker', assistantMessageID: 'msg_old' } });
    await runtime.handleEvent({ type: 'session.text.ended', data: { sessionID: 'ses_worker', assistantMessageID: 'msg_old', ordinal: 0, text: 'SECRET OLD' } });

    const detachCommand = runtime.commandDefinitions.find((command) => command.name === 'router-detach')!;
    await detachCommand.execute({ sessionID: 'ses_worker', prompt: {} });
    await attach(runtime, 'chat:new');

    mock.state.contexts.set('ses_worker', [assistant('msg_old', 'SECRET OLD'), idle()]);
    await runtime.handleEvent({ id: 'evt_old', type: 'session.execution.succeeded', data: { sessionID: 'ses_worker' } });
    await runtime.handleEvent({ id: 'evt_old', type: 'session.execution.succeeded', data: { sessionID: 'ses_worker' } });
    expect(mock.state.syntheticDelivered).toEqual([]);
  });

  test('failed, interrupted, duplicate and deleted session events are handled', async () => {
    const mock = createMock();
    const runtime = createRouterRuntime(mock.ctx);
    const binding = await attach(runtime);
    const routerID = binding.routerSessionId;

    // Worker failure
    await runtime.handleEvent({ type: 'session.execution.started', data: { sessionID: 'ses_worker' } });
    await runtime.handleEvent({ id: 'evt_wf', type: 'session.execution.failed', data: { sessionID: 'ses_worker', error: { message: 'boom' } } });
    expect(mock.state.syntheticDelivered.at(-1)?.text).toBe('[worker failed]\nboom');

    // Duplicate terminal event without a new execution is ignored.
    const before = mock.state.syntheticDelivered.length;
    await runtime.handleEvent({ id: 'evt_wf', type: 'session.execution.failed', data: { sessionID: 'ses_worker', error: { message: 'boom' } } });
    expect(mock.state.syntheticDelivered).toHaveLength(before);

    // Worker interruption
    await runtime.handleEvent({ type: 'session.execution.started', data: { sessionID: 'ses_worker' } });
    await runtime.handleEvent({ id: 'evt_wi', type: 'session.execution.interrupted', data: { sessionID: 'ses_worker', reason: 'user' } });
    expect(mock.state.syntheticDelivered.at(-1)?.text).toBe('[worker interrupted]\nuser');

    // Router failure produces an error outbox row.
    await runtime.handleEvent({ type: 'session.execution.started', data: { sessionID: routerID } });
    await runtime.handleEvent({ id: 'evt_rf', type: 'session.execution.failed', data: { sessionID: routerID, error: { message: 'provider down' } } });
    const failure = getOutboxByKey(openRouterDb(), 'router_failed:evt_rf');
    expect(failure?.kind).toBe('router_failed');
    expect(JSON.parse(failure!.payload)).toMatchObject({ error: 'provider down', chatId: 'chat:1' });

    // Router interruption
    await runtime.handleEvent({ type: 'session.execution.started', data: { sessionID: routerID } });
    await runtime.handleEvent({ id: 'evt_ri', type: 'session.execution.interrupted', data: { sessionID: routerID, reason: 'shutdown' } });
    expect(getOutboxByKey(openRouterDb(), 'router_interrupted:evt_ri')?.kind).toBe('router_failed');

    // Deleted worker cleans up binding and pending outbox/wakes.
    await runtime.handleEvent({ type: 'session.deleted', data: { sessionID: 'ses_worker' } });
    expect(getBindingByChat(openRouterDb(), 'chat:1')).toBeNull();
    expect(listOutbox(openRouterDb(), { status: 'pending' })).toEqual([]);
    expect(mock.state.sessions.has(routerID)).toBe(false);
  });

  test('synthetic failure persists wake; flush retries with the same id', async () => {
    const mock = createMock();
    const runtime = createRouterRuntime(mock.ctx);
    const binding = await attach(runtime);

    mock.state.syntheticShouldFail = true;
    await runtime.handleEvent({ type: 'session.execution.started', data: { sessionID: 'ses_worker' } });
    await runtime.handleEvent({ type: 'session.step.started', data: { sessionID: 'ses_worker', assistantMessageID: 'msg_w1' } });
    await runtime.handleEvent({ type: 'session.text.ended', data: { sessionID: 'ses_worker', assistantMessageID: 'msg_w1', ordinal: 0, text: 'hello' } });
    mock.state.contexts.set('ses_worker', [assistant('msg_w1', 'hello'), idle()]);
    await runtime.handleEvent({ id: 'evt_w1', type: 'session.execution.succeeded', data: { sessionID: 'ses_worker' } });
    expect(listPendingWakes(openRouterDb())).toHaveLength(1);

    mock.state.syntheticShouldFail = false;
    await runtime.flushPendingWakes();
    expect(listPendingWakes(openRouterDb())).toEqual([]);
    const delivered = mock.state.syntheticDelivered.at(-1);
    expect(delivered?.text).toBe('[worker reply]\nhello');
    expect(delivered?.id).toBe(mock.state.syntheticAttempts[0]?.id);
    expect(delivered?.sessionID).toBe(binding.routerSessionId);
  });

  test('router_send_file queues files inside the worker directory and rejects outside paths', async () => {
    const mock = createMock();
    const projectDir = mkdtempSync(join(tmpdir(), 'opencode-router-file-test-'));
    dirs.push(projectDir);
    mock.state.sessions.get('ses_worker')!.location = { directory: projectDir };
    writeFileSync(join(projectDir, 'report.md'), '# report\nhello');
    const runtime = createRouterRuntime(mock.ctx);
    const binding = await attach(runtime);
    const tool = runtime.toolDefinitions.find((item) => item.name === 'router_send_file');
    if (!tool) throw new Error('missing router_send_file');

    const queued = await tool.execute({ path: 'report.md', filename: 'report.md' }, { sessionID: binding.routerSessionId, agent: 'router' });
    expect(queued.content).toContain('"queued": true');
    const outbox = listOutbox(openRouterDb());
    expect(outbox).toHaveLength(1);
    expect(outbox[0]?.kind).toBe('file');
    expect(JSON.parse(outbox[0]!.payload)).toMatchObject({
      chatId: 'chat:1',
      path: join(projectDir, 'report.md'),
      filename: 'report.md',
      size: 14,
    });
    await expect(tool.execute({ path: '../outside.md' }, { sessionID: binding.routerSessionId, agent: 'router' })).rejects.toThrow(/inside the worker directory/);
    await expect(tool.execute({ path: 'missing.md' }, { sessionID: binding.routerSessionId, agent: 'router' })).rejects.toThrow(/file_not_found/);
  });

  test('session.moved updates binding directory and metadata.updated without metadata does not drop role', async () => {
    const mock = createMock();
    const runtime = createRouterRuntime(mock.ctx);
    const binding = await attach(runtime);
    await runtime.handleEvent({ type: 'session.moved', data: { sessionID: 'ses_worker', location: { directory: '/tmp/moved' } } });
    expect(getBindingByChat(openRouterDb(), 'chat:1')?.directory).toBe('/tmp/moved');

    await runtime.handleEvent({ type: 'session.metadata.updated', data: { sessionID: binding.routerSessionId } });
    expect(await runtime.isRouterSession(binding.routerSessionId)).toBe(true);
  });
});

describe('plugin runtime: RPC and hooks', () => {
  test('inboundMessage uses derived message id; drainOutbox ack returns delivered; unbind fallback', async () => {
    const mock = createMock();
    const runtime = createRouterRuntime(mock.ctx);
    const binding = await attach(runtime);

    const inbound = await runtime.handlers.inboundMessage({ chatId: ' chat:1 ', text: 'hello', messageId: 'im-update-42' });
    expect(inbound).toMatchObject({ ok: true, routerSessionId: binding.routerSessionId });
    expect(mock.state.prompts.at(-1)?.id).toMatch(/^msg_im_/);
    const firstId = mock.state.prompts.at(-1)?.id;
    await runtime.handlers.inboundMessage({ chatId: 'chat:1', text: 'hello', messageId: 'im-update-42' });
    expect(mock.state.prompts.at(-1)?.id).toBe(firstId);

    await runtime.handleEvent({ type: 'session.execution.started', data: { sessionID: binding.routerSessionId } });
    await runtime.handleEvent({ type: 'session.step.started', data: { sessionID: binding.routerSessionId, assistantMessageID: 'msg_r1' } });
    await runtime.handleEvent({ type: 'session.text.ended', data: { sessionID: binding.routerSessionId, assistantMessageID: 'msg_r1', ordinal: 0, text: 'reply' } });
    mock.state.contexts.set(binding.routerSessionId, [assistant('msg_r1', 'reply'), idle()]);
    await runtime.handleEvent({ id: 'evt_r1', type: 'session.execution.succeeded', data: { sessionID: binding.routerSessionId } });

    const drained = await runtime.handlers.drainOutbox({ limit: 10, ack: true });
    const rows = (drained as { outbox: Array<Record<string, any>> }).outbox;
    expect(rows[0]?.status).toBe('delivered');
    expect(typeof rows[0]?.deliveredAt).toBe('number');

    const unbind = await runtime.handlers.unbind({ bindingId: '', chatId: 'chat:1' });
    expect(unbind).toEqual({ ok: true });
    expect(getBindingByChat(openRouterDb(), 'chat:1')).toBeNull();
    expect(await runtime.handlers.touch({ chatId: ' chat:1 ' })).toEqual({ ok: false, error: 'binding_not_found' });
  });

  test('setup registers context and execute hooks with correct role isolation', async () => {
    const mock = createMock();
    const cleanup = await (plugin as { setup: (ctx: PluginContext) => Promise<() => void> }).setup(mock.ctx);
    try {
      expect(mock.state.tools.map((tool) => tool.name)).toEqual(['router_forward_to_worker', 'router_send_file']);
      expect(mock.state.commands.map((command) => command.name)).toEqual(['router-attach', 'router-detach']);

      const contextHook = mock.state.contextHook;
      const executeHook = mock.state.executeHook;
      if (!contextHook || !executeHook) throw new Error('hooks not registered');

      const tools = { router_forward_to_worker: {}, router_send_file: {}, shell: {} };
      await contextHook({ sessionID: 'ses_worker', tools });
      expect('router_forward_to_worker' in tools).toBe(false);
      expect('router_send_file' in tools).toBe(false);
      expect('shell' in tools).toBe(true);

      const binding = getBindingByChat(openRouterDb(), 'chat:1');
      expect(binding).toBeNull();
      const attachCommand = mock.state.commands.find((command) => command.name === 'router-attach')!;
      await attachCommand.execute({ sessionID: 'ses_worker', prompt: { text: 'chat:hooks' } });
      const created = getBindingByChat(openRouterDb(), 'chat:hooks')!;
      const routerTools = { router_forward_to_worker: {}, router_send_file: {}, shell: {} };
      await contextHook({ sessionID: created.routerSessionId, tools: routerTools });
      expect('router_forward_to_worker' in routerTools).toBe(true);
      expect('router_send_file' in routerTools).toBe(true);

      await expect(executeHook({ tool: 'shell', sessionID: created.routerSessionId, agent: 'router' })).rejects.toThrow(/cannot execute tool/);
      await expect(executeHook({ tool: 'router_forward_to_worker', sessionID: created.routerSessionId, agent: 'router' })).resolves.toBeUndefined();
      await expect(executeHook({ tool: 'router_send_file', sessionID: created.routerSessionId, agent: 'router' })).resolves.toBeUndefined();
      await expect(executeHook({ tool: 'router_forward_to_worker', sessionID: 'ses_worker', agent: 'build' })).rejects.toThrow(/only available in a router session/);
      await expect(executeHook({ tool: 'router_send_file', sessionID: 'ses_worker', agent: 'build' })).rejects.toThrow(/only available in a router session/);
      await expect(executeHook({ tool: 'shell', sessionID: 'ses_worker', agent: 'build' })).resolves.toBeUndefined();
    } finally {
      cleanup();
    }
  });
});

describe('plugin runtime: chat slash commands', () => {
  test('supports /attach, /status, /detach, /help and validates errors', async () => {
    const mock = createMock();
    const runtime = createRouterRuntime(mock.ctx);
    const run = (text: string) => runtime.handlers.handleCommand({ chatId: 'chat:cmd', text }) as Promise<{ ok: boolean; reply?: string; error?: string }>;

    const help = await run('/help');
    expect(help.ok).toBe(true);
    expect(help.reply).toContain('/attach ses_xxx');

    const unbound = await run('/status');
    expect(unbound.reply).toContain('未绑定');

    const usage = await run('/attach');
    expect(usage.ok).toBe(false);
    expect(usage.reply).toContain('/attach ses_xxx');

    const missing = await run('/attach ses_missing');
    expect(missing.ok).toBe(false);
    expect(missing.reply).toContain('绑定失败');

    const attached = await run('/attach ses_worker');
    expect(attached.ok).toBe(true);
    expect(attached.reply).toContain('ses_worker');
    const binding = getBindingByChat(openRouterDb(), 'chat:cmd')!;
    expect(binding.channel).toBe('wecom');
    expect(binding.workerSessionId).toBe('ses_worker');

    const duplicate = await run('/attach ses_worker');
    expect(duplicate.ok).toBe(false);
    expect(duplicate.error).toBe('chat_already_bound');

    const status = await run('/status');
    expect(status.ok).toBe(true);
    expect(status.reply).toContain(binding.workerSessionId);
    expect(status.reply).toContain(binding.routerSessionId);

    const detached = await run('/detach');
    expect(detached.ok).toBe(true);
    expect(getBindingByChat(openRouterDb(), 'chat:cmd')).toBeNull();
    expect(await mock.ctx.session.get({ sessionID: 'ses_worker' })).toMatchObject({ id: 'ses_worker' });

    const detachAgain = await run('/detach');
    expect(detachAgain.ok).toBe(false);
    expect(detachAgain.error).toBe('chat_not_bound');
  });

  test('/btw forks the worker, prompts only the fork, routes its reply through router, and removes the fork', async () => {
    const mock = createMock();
    const runtime = createRouterRuntime(mock.ctx);
    const binding = await attach(runtime, 'chat:btw');
    const run = (text: string, messageId?: string) => runtime.handlers.handleCommand({ chatId: 'chat:btw', text, messageId }) as Promise<{ ok: boolean; reply?: string; error?: string }>;

    const usage = await run('/btw');
    expect(usage.ok).toBe(false);
    expect(usage.error).toBe('usage: /btw <question>');

    const started = await run('/btw 看一下 src/index.ts 的实现', 'm_btw_1');
    expect(started.ok).toBe(true);
    expect(started.reply).toContain('fork session: ses_fork_1');
    expect(mock.state.forks).toEqual([{ sessionID: 'ses_worker', id: 'ses_fork_1' }]);
    expect(mock.state.sessions.get('ses_fork_1')?.time).toMatchObject({ archived: expect.any(Number) });
    expect(mock.state.prompts).toEqual([
      { sessionID: 'ses_fork_1', text: '看一下 src/index.ts 的实现', id: expect.stringMatching(/^msg_btw_/) },
    ]);
    expect(mock.state.prompts.some((prompt) => prompt.sessionID === 'ses_worker')).toBe(false);

    await runtime.handleEvent({ type: 'session.execution.started', data: { sessionID: 'ses_fork_1' } });
    await runtime.handleEvent({ type: 'session.step.started', data: { sessionID: 'ses_fork_1', assistantMessageID: 'msg_btw_reply' } });
    await runtime.handleEvent({ type: 'session.text.ended', data: { sessionID: 'ses_fork_1', assistantMessageID: 'msg_btw_reply', ordinal: 0, text: '§1§ src/index.ts 负责注册 router。' } });
    mock.state.contexts.set('ses_fork_1', [assistant('msg_btw_reply', '§1§ src/index.ts 负责注册 router。'), idle()]);
    await runtime.handleEvent({ id: 'evt_btw_1', type: 'session.execution.succeeded', data: { sessionID: 'ses_fork_1' } });

    expect(mock.state.syntheticDelivered[0]).toMatchObject({
      sessionID: binding.routerSessionId,
      text: '[btw reply]\nsrc/index.ts 负责注册 router。',
    });
    expect(mock.state.sessions.has('ses_fork_1')).toBe(false);
    expect(mock.state.removed).toContain('ses_fork_1');
    expect(mock.state.sessions.has('ses_worker')).toBe(true);

    await runtime.handleEvent({ type: 'session.execution.started', data: { sessionID: binding.routerSessionId } });
    await runtime.handleEvent({ type: 'session.step.started', data: { sessionID: binding.routerSessionId, assistantMessageID: 'msg_btw_router' } });
    await runtime.handleEvent({ type: 'session.text.ended', data: { sessionID: binding.routerSessionId, assistantMessageID: 'msg_btw_router', ordinal: 0, text: 'BTW 回答：它负责注册 router。' } });
    mock.state.contexts.set(binding.routerSessionId, [assistant('msg_btw_router', 'BTW 回答：它负责注册 router。'), idle()]);
    await runtime.handleEvent({ id: 'evt_btw_router', type: 'session.execution.succeeded', data: { sessionID: binding.routerSessionId } });

    const outbox = listOutbox(openRouterDb());
    expect(outbox).toHaveLength(1);
    expect(outbox[0]?.kind).toBe('router_reply');
    expect(JSON.parse(outbox[0]!.payload).text).toBe('BTW 回答：它负责注册 router。');
  });

  test('btwDefault routes normal messages to forks until /main, persists the override, and /btw restores default', async () => {
    const mock = createMock();
    const runtime = createRouterRuntime(mock.ctx, { btwDefault: true });
    const binding = await attach(runtime, 'chat:default');
    const run = (text: string) => runtime.handlers.handleCommand({ chatId: 'chat:default', text }) as Promise<{ ok: boolean; reply?: string; error?: string }>;
    const inbound = (text: string, messageId: string) => runtime.handlers.inboundMessage({ chatId: 'chat:default', text, messageId }) as Promise<{ ok: boolean; error?: string; btw?: boolean; forkSessionId?: string }>;

    const status = await run('/status');
    expect(status.reply).toContain('btw（默认 fork worker');

    const first = await inbound('默认探索', 'm_btw_default_1');
    expect(first.ok).toBe(true);
    expect(first.btw).toBe(true);
    expect(first.forkSessionId).toBe('ses_fork_1');
    expect(mock.state.prompts).toContainEqual({
      sessionID: 'ses_fork_1',
      text: '默认探索',
      id: expect.stringMatching(/^msg_btw_/),
    });
    expect(mock.state.prompts.some((prompt) => prompt.sessionID === binding.routerSessionId)).toBe(false);

    await runtime.handleEvent({ type: 'session.execution.started', data: { sessionID: 'ses_fork_1' } });
    await runtime.handleEvent({ type: 'session.step.started', data: { sessionID: 'ses_fork_1', assistantMessageID: 'msg_btw_default_reply' } });
    await runtime.handleEvent({ type: 'session.text.ended', data: { sessionID: 'ses_fork_1', assistantMessageID: 'msg_btw_default_reply', ordinal: 0, text: '默认探索结果' } });
    mock.state.contexts.set('ses_fork_1', [assistant('msg_btw_default_reply', '默认探索结果'), idle()]);
    await runtime.handleEvent({ id: 'evt_btw_default_1', type: 'session.execution.succeeded', data: { sessionID: 'ses_fork_1' } });
    expect(mock.state.syntheticDelivered[0]?.text).toBe('[btw reply]\n默认探索结果');
    expect(mock.state.sessions.has('ses_fork_1')).toBe(false);

    const main = await run('/main');
    expect(main.ok).toBe(true);
    expect(main.reply).toContain('主 worker');
    expect((await run('/status')).reply).toContain('main（主 worker）');

    const second = await inbound('正常消息', 'm_btw_default_2');
    expect(second.ok).toBe(true);
    expect(second.btw).toBeUndefined();
    expect(mock.state.prompts).toContainEqual({
      sessionID: binding.routerSessionId,
      text: '正常消息',
      id: expect.stringMatching(/^msg_im_/),
    });

    const runtime2 = createRouterRuntime(mock.ctx, { btwDefault: true });
    const third = await runtime2.handlers.inboundMessage({ chatId: 'chat:default', text: '重启后', messageId: 'm_btw_default_3' }) as { ok: boolean; btw?: boolean };
    expect(third.ok).toBe(true);
    expect(third.btw).toBeUndefined();
    expect(mock.state.prompts).toContainEqual({
      sessionID: binding.routerSessionId,
      text: '重启后',
      id: expect.stringMatching(/^msg_im_/),
    });

    const restore = await runtime2.handlers.handleCommand({ chatId: 'chat:default', text: '/btw' }) as { ok: boolean; reply?: string };
    expect(restore.ok).toBe(true);
    expect(restore.reply).toContain('默认 btw 模式');
    const fourth = await runtime2.handlers.inboundMessage({ chatId: 'chat:default', text: '又探索', messageId: 'm_btw_default_4' }) as { ok: boolean; btw?: boolean; forkSessionId?: string };
    expect(fourth.ok).toBe(true);
    expect(fourth.btw).toBe(true);
    expect(fourth.forkSessionId).toBe('ses_fork_2');
  });

  test('/btw validates binding and cleans up the fork on failure', async () => {
    const mock = createMock();
    const runtime = createRouterRuntime(mock.ctx);
    const run = (text: string) => runtime.handlers.handleCommand({ chatId: 'chat:btw', text }) as Promise<{ ok: boolean; reply?: string; error?: string }>;

    const unbound = await run('/btw 探索一下');
    expect(unbound.ok).toBe(false);
    expect(unbound.error).toBe('chat_not_bound');

    await attach(runtime, 'chat:btw');
    mock.state.forkShouldFail = true;
    const failedFork = await run('/btw 探索一下');
    expect(failedFork.ok).toBe(false);
    expect(failedFork.reply).toContain('fork worker 失败');

    mock.state.forkShouldFail = false;
    const started = await run('/btw 探索一下');
    expect(started.ok).toBe(true);
    await runtime.handleEvent({ type: 'session.execution.started', data: { sessionID: 'ses_fork_1' } });
    await runtime.handleEvent({ id: 'evt_btw_failed', type: 'session.execution.failed', data: { sessionID: 'ses_fork_1', error: 'boom' } });
    expect(mock.state.syntheticDelivered[0]?.text).toBe('[btw failed]\nboom');
    expect(mock.state.sessions.has('ses_fork_1')).toBe(false);
  });
});

describe('forkSessionViaHttp', () => {
  test('calls the local OpenCode fork endpoint with basic auth', async () => {
    const requests: Array<{ method: string; path: string; auth: string | null; body: string }> = [];
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        requests.push({
          method: req.method,
          path: new URL(req.url).pathname,
          auth: req.headers.get('authorization'),
          body: await req.text(),
        });
        return Response.json({ data: { id: 'ses_fork_http', title: 'Worker main (fork #1)' } });
      },
    });
    const oldUrl = process.env.OPENCODE_SERVER_URL;
    const oldPassword = process.env.OPENCODE_PASSWORD;
    const oldServerPassword = process.env.OPENCODE_SERVER_PASSWORD;
    process.env.OPENCODE_SERVER_URL = `http://127.0.0.1:${server.port}`;
    process.env.OPENCODE_PASSWORD = 'pw';
    delete process.env.OPENCODE_SERVER_PASSWORD;
    try {
      const fork = await forkSessionViaHttp('ses_worker');
      expect(fork.id).toBe('ses_fork_http');
      expect(requests).toEqual([{
        method: 'POST',
        path: '/api/session/ses_worker/fork',
        auth: `Basic ${Buffer.from('opencode:pw').toString('base64')}`,
        body: '{}',
      }]);
    } finally {
      restoreEnv('OPENCODE_SERVER_URL', oldUrl);
      restoreEnv('OPENCODE_PASSWORD', oldPassword);
      restoreEnv('OPENCODE_SERVER_PASSWORD', oldServerPassword);
      server.stop(true);
    }
  });
});

describe('plugin setup embeds the WeCom adapter', () => {
  test('starts from config file, survives plugin cleanup/location eviction, reuses one connection across instances, and sends markdown', async () => {
    const frames: Array<Record<string, any>> = [];
    const holder: { ws: ServerWebSocket<unknown> | null } = { ws: null };
    const server = Bun.serve({
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined;
        return new Response('ok');
      },
      websocket: {
        open(ws) {
          holder.ws = ws;
        },
        message(ws, message) {
          const frame = JSON.parse(typeof message === 'string' ? message : Buffer.from(message).toString('utf8')) as Record<string, any>;
          frames.push(frame);
          const reqId = frame.headers?.req_id;
          if (!reqId) return;
          ws.send(JSON.stringify({ headers: { req_id: reqId }, errcode: 0, errmsg: 'ok' }));
        },
      },
    });
    const configDir = mkdtempSync(join(tmpdir(), 'opencode-router-wecom-embed-'));
    dirs.push(configDir);
    const configPath = join(configDir, 'wecom.json');
    writeFileSync(configPath, JSON.stringify({
      botId: 'bot-embed',
      secret: 'secret-embed',
      wsUrl: `ws://127.0.0.1:${server.port}`,
      pollIntervalMs: 30,
    }));
    process.env.OPENCODE_ROUTER_WECOM_CONFIG = configPath;

    const mock = createMock();
    let cleanup: (() => void) | null = null;
    let cleanup2: (() => void) | null = null;
    try {
      cleanup = await (plugin as { setup: (ctx: PluginContext) => Promise<() => void> }).setup(mock.ctx);
      await waitFor(() => frames.some((frame) => frame.cmd === 'aibot_subscribe'));
      expect(frames.find((frame) => frame.cmd === 'aibot_subscribe')?.body).toEqual({
        bot_id: 'bot-embed',
        secret: 'secret-embed',
      });

      const attachCommand = mock.state.commands.find((command) => command.name === 'router-attach')!;
      await attachCommand.execute({ sessionID: 'ses_worker', prompt: { text: 'chat:embed' } });
      const binding = getBindingByChat(openRouterDb(), 'chat:embed')!;

      // Simulate OpenCode evicting the idle location: its plugin cleanup runs.
      cleanup();
      cleanup = null;
      await new Promise((resolveWait) => setTimeout(resolveWait, 80));
      expect(frames.filter((frame) => frame.cmd === 'aibot_subscribe')).toHaveLength(1);

      // A second location loads the same plugin in the same server process.
      const mock2 = createMock();
      cleanup2 = await (plugin as { setup: (ctx: PluginContext) => Promise<() => void> }).setup(mock2.ctx);
      await new Promise((resolveWait) => setTimeout(resolveWait, 80));
      expect(frames.filter((frame) => frame.cmd === 'aibot_subscribe')).toHaveLength(1);

      holder.ws?.send(JSON.stringify({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_embed_1' },
        body: {
          msgid: 'm_embed_1',
          chatid: 'chat:embed',
          chattype: 'group',
          from: { userid: 'u1' },
          msgtype: 'text',
          text: { content: 'hello embed' },
          quote: { msgtype: 'text', text: { content: 'quoted embed' } },
        },
      }));
      await waitFor(() => mock2.state.prompts.some((prompt) => prompt.sessionID === binding.routerSessionId));
      const prompt = mock2.state.prompts.find((item) => item.sessionID === binding.routerSessionId)!;
      expect(prompt.text).toBe('[引用消息]\nquoted embed\n\nhello embed');
      expect(prompt.id).toMatch(/^msg_im_/);

      insertOutbox(openRouterDb(), {
        id: 'out_embed_1',
        bindingId: binding.id,
        routerSessionId: binding.routerSessionId,
        kind: 'router_reply',
        payload: JSON.stringify({ chatId: 'chat:embed', text: '**embed reply**' }),
        idempotencyKey: 'router_reply:embed_1',
        createdAt: Date.now(),
      });
      await waitFor(() => frames.some((frame) => frame.cmd === 'aibot_send_msg' && frame.body?.msgtype === 'markdown'));
      const sendFrame = frames.find((frame) => frame.cmd === 'aibot_send_msg' && frame.body?.msgtype === 'markdown');
      expect(sendFrame?.body).toEqual({
        chatid: 'chat:embed',
        msgtype: 'markdown',
        markdown: { content: '**embed reply**' },
      });
      await waitFor(() => listOutbox(openRouterDb(), { status: 'pending' }).length === 0);
      expect(listOutbox(openRouterDb(), { status: 'delivered' }).map((row) => row.id)).toContain('out_embed_1');
    } finally {
      cleanup?.();
      cleanup2?.();
      stopEmbeddedWecomForTests();
      server.stop(true);
    }
  });
});
