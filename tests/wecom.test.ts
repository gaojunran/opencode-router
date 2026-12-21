import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerWebSocket } from 'bun';
import { createWecomAdapter, extractChatCommand, type RouterRpc, type WecomClientLike } from '../channels/wecom/src/adapter.ts';
import { loadWecomConfig } from '../channels/wecom/src/config.ts';
import { formatWecomInbound } from '../channels/wecom/src/format.ts';
import { splitUtf8, WeComWsClient, type WecomLogger, type WsFrame } from '../channels/wecom/src/ws-client.ts';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const silentLogger: WecomLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

describe('wecom message formatting', () => {
  test('formats text and quote content', () => {
    const inbound = formatWecomInbound({
      msgid: 'm1',
      chatid: 'chat:1',
      chattype: 'group',
      from: { userid: 'u1' },
      msgtype: 'text',
      text: { content: '请处理这个' },
      quote: { msgtype: 'text', text: { content: '被引用的内容' } },
    });
    expect(inbound).toEqual({
      chatId: 'chat:1',
      messageId: 'm1',
      text: '[引用消息]\n被引用的内容\n\n请处理这个',
      msgtype: 'text',
      from: 'u1',
      chattype: 'group',
      quoteText: '被引用的内容',
    });
  });

  test('formats mixed, voice, image, file, and single chat fallback', () => {
    const mixed = formatWecomInbound({
      msgid: 'm2',
      chatid: 'chat:2',
      chattype: 'group',
      from: { userid: 'u2' },
      msgtype: 'mixed',
      mixed: { msg_item: [{ msgtype: 'text', text: { content: '看图' } }, { msgtype: 'image', image: { url: 'x' } }] },
      quote: {
        msgtype: 'mixed',
        mixed: { msg_item: [{ msgtype: 'text', text: { content: '引用文字' } }, { msgtype: 'image', image: { url: 'y' } }] },
      },
    });
    expect(mixed?.text).toBe('[引用消息]\n引用文字\n[图片]\n\n看图\n[图片]');

    const voice = formatWecomInbound({
      msgid: 'm3',
      chatid: 'chat:3',
      chattype: 'group',
      from: { userid: 'u3' },
      msgtype: 'voice',
      voice: { content: '语音转文字' },
      quote: { msgtype: 'voice', voice: { content: '引用语音' } },
    });
    expect(voice?.text).toBe('[引用消息]\n引用语音\n\n语音转文字');

    const single = formatWecomInbound({
      msgid: 'm4',
      chattype: 'single',
      from: { userid: 'user-9' },
      msgtype: 'file',
      file: { url: 'x', filename: 'a.pdf' },
      quote: { msgtype: 'file', file: { url: 'y' } },
    });
    expect(single?.chatId).toBe('user-9');
    expect(single?.text).toBe('[引用消息]\n[文件]\n\n[文件: a.pdf]');

    expect(formatWecomInbound({ msgtype: 'text', text: { content: 'no sender' } })).toBeNull();
  });
});

describe('wecom chat command extraction', () => {
  test('extracts commands with or without a leading @mention', () => {
    expect(extractChatCommand('/attach ses_123')).toBe('/attach ses_123');
    expect(extractChatCommand('@junran 的小助手 /attach ses_123')).toBe('/attach ses_123');
    expect(extractChatCommand('@bot /status')).toBe('/status');
    expect(extractChatCommand('@bot /help')).toBe('/help');
    expect(extractChatCommand('@bot /detach')).toBe('/detach');
    expect(extractChatCommand('/btw 看一下这个函数')).toBe('/btw 看一下这个函数');
    expect(extractChatCommand('@junran 的小助手 /btw explore this')).toBe('/btw explore this');
    expect(extractChatCommand('/main')).toBe('/main');
    expect(extractChatCommand('@bot /main')).toBe('/main');
    expect(extractChatCommand('hello /attach ses_123')).toBeNull();
  });
});

describe('wecom config', () => {
  test('btwDefault defaults to false and reads file or env override', () => {
    const dir = mkdtempSync(join(tmpdir(), 'opencode-router-wecom-config-'));
    dirs.push(dir);
    const path = join(dir, 'wecom.json');
    writeFileSync(path, JSON.stringify({ botId: 'bot', secret: 'secret' }));
    const base = loadWecomConfig({ OPENCODE_ROUTER_WECOM_CONFIG: path });
    expect(base?.btwDefault).toBe(false);

    writeFileSync(path, JSON.stringify({ botId: 'bot', secret: 'secret', btwDefault: true }));
    expect(loadWecomConfig({ OPENCODE_ROUTER_WECOM_CONFIG: path })?.btwDefault).toBe(true);
    expect(loadWecomConfig({ OPENCODE_ROUTER_WECOM_CONFIG: path, WECOM_BTW_DEFAULT: 'false' })?.btwDefault).toBe(false);
    expect(loadWecomConfig({ OPENCODE_ROUTER_WECOM_CONFIG: path, WECOM_BTW_DEFAULT: '1' })?.btwDefault).toBe(true);
  });
});

describe('wecom adapter', () => {
  const createFakes = () => {
    const sentMarkdown: Array<{ chatId: string; content: string }> = [];
    const sentFiles: Array<{ chatId: string; path: string; filename?: string }> = [];
    const inboundCalls: Array<{ chatId: string; text: string; messageId?: string }> = [];
    const commandCalls: Array<{ chatId: string; text: string; messageId?: string }> = [];
    const acked: string[] = [];
    let outboxRows: Array<Record<string, any>> = [];
    let commandReply = 'ok';
    let sendMarkdownError: Error | null = null;
    let sendFileError: Error | null = null;
    const client: WecomClientLike = {
      onMessage: () => () => {},
      connect: () => {},
      disconnect: () => {},
      sendMarkdown: async (chatId, content) => {
        if (sendMarkdownError) throw sendMarkdownError;
        sentMarkdown.push({ chatId, content });
      },
      sendFile: async (chatId, path, filename) => {
        if (sendFileError) throw sendFileError;
        sentFiles.push({ chatId, path, filename });
      },
    };
    const rpc: RouterRpc = {
      inboundMessage: async (input) => {
        inboundCalls.push(input);
        return { ok: true };
      },
      drainOutbox: async () => ({ ok: true, outbox: outboxRows as any }),
      ackOutbox: async ({ id }) => {
        acked.push(id);
        return { ok: true, changed: true };
      },
      handleCommand: async (input) => {
        commandCalls.push(input);
        return { ok: true, reply: commandReply };
      },
    };
    return {
      client,
      rpc,
      sentMarkdown,
      sentFiles,
      inboundCalls,
      commandCalls,
      acked,
      setOutboxRows: (rows: Array<Record<string, any>>) => { outboxRows = rows; },
      setCommandReply: (reply: string) => { commandReply = reply; },
      setSendMarkdownError: (error: Error | null) => { sendMarkdownError = error; },
      setSendFileError: (error: Error | null) => { sendFileError = error; },
    };
  };

  test('forwards inbound frames with quote content and handles chat_not_bound', async () => {
    const fake = createFakes();
    const adapter = createWecomAdapter({ client: fake.client, rpc: fake.rpc, logger: silentLogger, pollIntervalMs: 100_000 });
    adapter.start();
    try {
      await adapter.handleFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb1' },
        body: {
          msgid: 'm1',
          chatid: 'chat:1',
          chattype: 'group',
          from: { userid: 'u1' },
          msgtype: 'text',
          text: { content: 'hello' },
          quote: { msgtype: 'text', text: { content: 'quoted' } },
        },
      });
      expect(fake.inboundCalls).toEqual([{
        chatId: 'chat:1',
        text: '[引用消息]\nquoted\n\nhello',
        messageId: 'm1',
      }]);
    } finally {
      adapter.stop();
    }
  });

  test('routes slash commands to handleCommand and sends markdown reply without forwarding to router', async () => {
    const fake = createFakes();
    fake.setCommandReply('已绑定当前会话');
    const adapter = createWecomAdapter({ client: fake.client, rpc: fake.rpc, logger: silentLogger, pollIntervalMs: 100_000 });
    adapter.start();
    try {
      await adapter.handleFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_cmd' },
        body: {
          msgid: 'm_cmd',
          chatid: 'chat:1',
          chattype: 'group',
          from: { userid: 'u1' },
          msgtype: 'text',
          text: { content: '/attach ses_worker_1' },
        },
      });
      expect(fake.commandCalls).toEqual([{ chatId: 'chat:1', text: '/attach ses_worker_1', messageId: 'm_cmd' }]);
      expect(fake.inboundCalls).toEqual([]);
      expect(fake.sentMarkdown).toEqual([{ chatId: 'chat:1', content: '已绑定当前会话' }]);

      // WeCom group messages include the leading @bot mention, including names with spaces.
      await adapter.handleFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_cmd_mention' },
        body: {
          msgid: 'm_cmd_mention',
          chatid: 'chat:1',
          chattype: 'group',
          from: { userid: 'u1' },
          msgtype: 'text',
          text: { content: '@junran 的小助手 /status' },
        },
      });
      expect(fake.commandCalls[1]).toEqual({ chatId: 'chat:1', text: '/status', messageId: 'm_cmd_mention' });
      expect(fake.sentMarkdown).toHaveLength(2);

      await adapter.handleFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_cmd_btw' },
        body: {
          msgid: 'm_cmd_btw',
          chatid: 'chat:1',
          chattype: 'group',
          from: { userid: 'u1' },
          msgtype: 'text',
          text: { content: '@bot /btw 看一下这个函数' },
        },
      });
      expect(fake.commandCalls[2]).toEqual({ chatId: 'chat:1', text: '/btw 看一下这个函数', messageId: 'm_cmd_btw' });
      expect(fake.sentMarkdown).toHaveLength(3);

      await adapter.handleFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_cmd_main' },
        body: {
          msgid: 'm_cmd_main',
          chatid: 'chat:1',
          chattype: 'group',
          from: { userid: 'u1' },
          msgtype: 'text',
          text: { content: '@bot /main' },
        },
      });
      expect(fake.commandCalls[3]).toEqual({ chatId: 'chat:1', text: '/main', messageId: 'm_cmd_main' });
      expect(fake.sentMarkdown).toHaveLength(4);

      await adapter.handleFrame({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_normal' },
        body: {
          msgid: 'm_normal',
          chatid: 'chat:1',
          chattype: 'group',
          from: { userid: 'u1' },
          msgtype: 'text',
          text: { content: '普通消息 /attach 不算命令' },
        },
      });
      expect(fake.commandCalls).toHaveLength(4);
      expect(fake.inboundCalls).toHaveLength(1);
    } finally {
      adapter.stop();
    }
  });

  test('delivers markdown, failed notice, and file outbox rows then acks them', async () => {
    const fake = createFakes();
    fake.setOutboxRows([
      { id: 'o1', kind: 'router_reply', payload: JSON.stringify({ chatId: 'chat:1', text: '**summary**' }) },
      { id: 'o2', kind: 'router_failed', payload: JSON.stringify({ chatId: 'chat:1', error: 'provider down' }) },
      { id: 'o3', kind: 'file', payload: JSON.stringify({ chatId: 'chat:1', path: '/tmp/report.md', filename: 'report.md' }) },
    ]);
    const adapter = createWecomAdapter({ client: fake.client, rpc: fake.rpc, logger: silentLogger, pollIntervalMs: 100_000 });
    adapter.start();
    try {
      const processed = await adapter.processOutboxOnce();
      expect(processed).toBe(3);
      expect(fake.sentMarkdown).toEqual([
        { chatId: 'chat:1', content: '**summary**' },
        { chatId: 'chat:1', content: '**Router error**\nprovider down' },
      ]);
      expect(fake.sentFiles).toEqual([{ chatId: 'chat:1', path: '/tmp/report.md', filename: 'report.md' }]);
      expect(fake.acked).toEqual(['o1', 'o2', 'o3']);
    } finally {
      adapter.stop();
    }
  });

  test('permanent file failure sends an error notice and acks; transient failure stays pending', async () => {
    const fake = createFakes();
    fake.setOutboxRows([
      { id: 'o1', kind: 'file', payload: JSON.stringify({ chatId: 'chat:1', path: '/missing', filename: 'missing.txt' }) },
    ]);
    fake.setSendFileError(new Error('ENOENT: no such file'));
    const adapter = createWecomAdapter({ client: fake.client, rpc: fake.rpc, logger: silentLogger, pollIntervalMs: 100_000 });
    adapter.start();
    try {
      await adapter.processOutboxOnce();
      expect(fake.sentMarkdown[0]?.content).toContain('**File send failed**');
      expect(fake.acked).toEqual(['o1']);

      fake.setOutboxRows([
        { id: 'o2', kind: 'router_reply', payload: JSON.stringify({ chatId: 'chat:1', text: 'hello' }) },
      ]);
      fake.setSendMarkdownError(new Error('WebSocket not connected'));
      await adapter.processOutboxOnce();
      expect(fake.acked).toEqual(['o1']);

      fake.setSendMarkdownError(new Error('WeCom error 93006: invalid chatid'));
      await adapter.processOutboxOnce();
      expect(fake.acked).toEqual(['o1', 'o2']);
    } finally {
      adapter.stop();
    }
  });
});

describe('wecom websocket client', () => {
  test('authenticates, sends markdown and files via upload, and dispatches inbound callbacks', async () => {
    const received: WsFrame[] = [];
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
          const frame = JSON.parse(typeof message === 'string' ? message : Buffer.from(message).toString('utf8')) as WsFrame;
          received.push(frame);
          const reqId = frame.headers?.req_id;
          if (!reqId) return;
          const send = (payload: Record<string, unknown>) => ws.send(JSON.stringify({ headers: { req_id: reqId }, ...payload }));
          if (frame.cmd === 'aibot_subscribe' || frame.cmd === 'ping' || frame.cmd === 'aibot_send_msg' || frame.cmd === 'aibot_upload_media_chunk') {
            send({ errcode: 0, errmsg: 'ok' });
            return;
          }
          if (frame.cmd === 'aibot_upload_media_init') {
            send({ errcode: 0, errmsg: 'ok', body: { upload_id: 'upload_1' } });
            return;
          }
          if (frame.cmd === 'aibot_upload_media_finish') {
            send({ errcode: 0, errmsg: 'ok', body: { media_id: 'media_1', type: 'file', created_at: 'now' } });
            return;
          }
          send({ errcode: 0, errmsg: 'ok' });
        },
      },
    });

    const dir = mkdtempSync(join(tmpdir(), 'opencode-router-wecom-test-'));
    dirs.push(dir);
    const filePath = join(dir, 'report.txt');
    writeFileSync(filePath, 'hello file');

    const client = new WeComWsClient({
      botId: 'bot-test',
      secret: 'secret-test',
      wsUrl: `ws://127.0.0.1:${server.port}`,
      heartbeatIntervalMs: 100_000,
      requestTimeoutMs: 3000,
      logger: silentLogger,
    });
    const inboundFrames: WsFrame[] = [];
    client.onMessage((frame) => inboundFrames.push(frame));
    try {
      client.connect();
      await client.waitUntilAuthenticated(3000);
      expect(client.isAuthenticated).toBe(true);
      const subscribe = received.find((frame) => frame.cmd === 'aibot_subscribe');
      expect(subscribe?.body).toEqual({ bot_id: 'bot-test', secret: 'secret-test' });

      await client.sendMarkdown('chat:1', '**hello**');
      const markdownFrame = received.find((frame) => frame.cmd === 'aibot_send_msg' && frame.body?.msgtype === 'markdown');
      expect(markdownFrame?.body).toEqual({
        chatid: 'chat:1',
        msgtype: 'markdown',
        markdown: { content: '**hello**' },
      });

      await client.sendFile('chat:1', filePath, 'report.txt');
      const init = received.find((frame) => frame.cmd === 'aibot_upload_media_init');
      expect(init?.body).toMatchObject({ type: 'file', filename: 'report.txt', total_size: 10, total_chunks: 1 });
      expect(received.find((frame) => frame.cmd === 'aibot_upload_media_chunk')?.body).toMatchObject({ upload_id: 'upload_1', chunk_index: 0 });
      const fileFrame = received.find((frame) => frame.cmd === 'aibot_send_msg' && frame.body?.msgtype === 'file');
      expect(fileFrame?.body).toEqual({ chatid: 'chat:1', msgtype: 'file', file: { media_id: 'media_1' } });

      holder.ws?.send(JSON.stringify({
        cmd: 'aibot_msg_callback',
        headers: { req_id: 'cb_1' },
        body: { msgid: 'm1', chatid: 'chat:1', chattype: 'group', from: { userid: 'u1' }, msgtype: 'text', text: { content: 'hi' } },
      }));
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      expect(inboundFrames).toHaveLength(1);
      expect(inboundFrames[0]?.body?.text?.content).toBe('hi');
    } finally {
      client.disconnect();
      server.stop(true);
    }
  });

  test('splitUtf8 splits long markdown by UTF-8 byte length', () => {
    expect(splitUtf8('hello', 20_000)).toEqual(['hello']);
    const parts = splitUtf8('a'.repeat(20_001), 20_000);
    expect(parts).toHaveLength(2);
    expect(parts.join('')).toBe('a'.repeat(20_001));
    const chinese = splitUtf8('中'.repeat(10), 7);
    expect(chinese.every((part) => Buffer.byteLength(part, 'utf8') <= 7)).toBe(true);
    expect(chinese.join('')).toBe('中'.repeat(10));
  });
});

