import type { OutboxRow } from '../../../shared/types.ts';
import { formatWecomInbound } from './format.ts';
import type { WecomLogger, WsFrame } from './ws-client.ts';

export type InboundResult = {
  ok: boolean;
  error?: string;
  bindingId?: string;
  routerSessionId?: string;
  workerSessionId?: string;
  btw?: boolean;
  forkSessionId?: string;
};

export type DrainOutboxResult = {
  ok: boolean;
  outbox: OutboxRow[];
};

export type AckOutboxResult = {
  ok: boolean;
  changed?: boolean;
  error?: string;
};

export type CommandResult = {
  ok: boolean;
  reply?: string;
  error?: string;
};

export type RouterRpc = {
  inboundMessage(input: { chatId: string; text: string; messageId?: string }): Promise<InboundResult>;
  drainOutbox(input?: { limit?: number; ack?: boolean }): Promise<DrainOutboxResult>;
  ackOutbox(input: { id: string }): Promise<AckOutboxResult>;
  handleCommand(input: { chatId: string; text: string; messageId?: string }): Promise<CommandResult>;
};

const CHAT_COMMAND_RE = /^(?:@.*?\s+)?(\/(?:attach|detach|status|help|btw|main))(?=\s|$)/i;

/**
 * WeCom group text content includes the leading @bot mention (e.g.
 * "@junran 的小助手 /attach ses_xxx"). Strip that mention and return a clean
 * command string for the plugin, or null when the message is not a command.
 */
export const extractChatCommand = (text: string): string | null => {
  const trimmed = text.trim();
  const match = trimmed.match(CHAT_COMMAND_RE);
  if (!match) return null;
  const command = match[1].toLowerCase();
  const args = trimmed.slice(match[0].length).trim();
  return args ? `${command} ${args}` : command;
};

export type WecomClientLike = {
  onMessage(handler: (frame: WsFrame) => void): () => void;
  sendMarkdown(chatId: string, content: string): Promise<void>;
  sendFile(chatId: string, filePath: string, filename?: string): Promise<void>;
  connect(): void;
  disconnect(): void;
};

type OutboxPayload = {
  chatId?: unknown;
  text?: unknown;
  error?: unknown;
  path?: unknown;
  filename?: unknown;
};

const isPermanentFileError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error);
  return /ENOENT|EISDIR|file is empty|file too large|not a file/i.test(message);
};

const isPermanentSendError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error);
  return /invalid chatid|93006/i.test(message);
};

export const createWecomAdapter = (options: {
  client: WecomClientLike;
  rpc: RouterRpc;
  logger: WecomLogger;
  pollIntervalMs?: number;
  maxPerPoll?: number;
}) => {
  const { client, rpc, logger } = options;
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  const maxPerPoll = options.maxPerPoll ?? 20;
  let stopped = true;
  let polling = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let unsubscribe: (() => void) | null = null;
  let lastPollError: string | null = null;

  const ack = async (row: OutboxRow): Promise<void> => {
    try {
      const result = await rpc.ackOutbox({ id: row.id });
      if (!result.ok) logger.warn(`failed to ack outbox ${row.id}: ${result.error ?? 'unknown error'}`);
    } catch (error) {
      logger.error(`failed to ack outbox ${row.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const deliverRow = async (row: OutboxRow): Promise<void> => {
    let payload: OutboxPayload;
    try {
      const parsed = JSON.parse(row.payload) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('payload is not an object');
      payload = parsed as OutboxPayload;
    } catch (error) {
      logger.error(`outbox ${row.id} has invalid payload: ${error instanceof Error ? error.message : String(error)}`);
      await ack(row);
      return;
    }
    const chatId = typeof payload.chatId === 'string' ? payload.chatId.trim() : '';
    if (!chatId) {
      logger.error(`outbox ${row.id} (${row.kind}) has no chatId; dropping`);
      await ack(row);
      return;
    }

    if (row.kind === 'router_reply') {
      const text = typeof payload.text === 'string' ? payload.text.trim() : '';
      if (!text) {
        await ack(row);
        return;
      }
      try {
        await client.sendMarkdown(chatId, text);
        await ack(row);
      } catch (error) {
        if (isPermanentSendError(error)) {
          logger.error(`permanent markdown delivery failure for outbox ${row.id}: ${error instanceof Error ? error.message : String(error)}`);
          await ack(row);
          return;
        }
        throw error;
      }
      return;
    }

    if (row.kind === 'router_failed') {
      const message = typeof payload.error === 'string' && payload.error.trim() ? payload.error.trim() : 'unknown error';
      try {
        await client.sendMarkdown(chatId, `**Router error**\n${message}`);
        await ack(row);
      } catch (error) {
        if (isPermanentSendError(error)) {
          logger.error(`permanent error-notice delivery failure for outbox ${row.id}: ${error instanceof Error ? error.message : String(error)}`);
          await ack(row);
          return;
        }
        throw error;
      }
      return;
    }

    if (row.kind === 'file') {
      const filePath = typeof payload.path === 'string' ? payload.path : '';
      const filename = typeof payload.filename === 'string' && payload.filename.trim() ? payload.filename.trim() : undefined;
      if (!filePath) {
        logger.error(`outbox ${row.id} file payload has no path; dropping`);
        await ack(row);
        return;
      }
      try {
        await client.sendFile(chatId, filePath, filename);
        await ack(row);
      } catch (error) {
        if (isPermanentFileError(error)) {
          const message = error instanceof Error ? error.message : String(error);
          logger.error(`permanent file delivery failure for outbox ${row.id}: ${message}`);
          try {
            await client.sendMarkdown(chatId, `**File send failed**\n${filename ?? filePath}: ${message}`);
          } catch (noticeError) {
            logger.warn(`failed to send file error notice: ${noticeError instanceof Error ? noticeError.message : String(noticeError)}`);
          }
          await ack(row);
          return;
        }
        if (isPermanentSendError(error)) {
          logger.error(`permanent file send failure for outbox ${row.id}: ${error instanceof Error ? error.message : String(error)}`);
          await ack(row);
          return;
        }
        throw error;
      }
      return;
    }

    logger.warn(`unknown outbox kind ${row.kind} (${row.id}); dropping`);
    await ack(row);
  };

  const processOutboxOnce = async (): Promise<number> => {
    if (polling) return 0;
    polling = true;
    let processed = 0;
    try {
      const result = await rpc.drainOutbox({ limit: maxPerPoll, ack: false });
      lastPollError = null;
      for (const row of result.outbox ?? []) {
        if (stopped) break;
        processed++;
        try {
          await deliverRow(row);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          logger.warn(`outbox ${row.id} (${row.kind}) delivery failed, will retry: ${message}`);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== lastPollError) {
        lastPollError = message;
        logger.warn(`outbox poll failed: ${message}`);
      }
    } finally {
      polling = false;
    }
    return processed;
  };

  const schedulePoll = (): void => {
    if (stopped) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void processOutboxOnce().finally(() => schedulePoll());
    }, pollIntervalMs);
  };

  const handleFrame = async (frame: WsFrame): Promise<void> => {
    if (frame.cmd !== 'aibot_msg_callback') return;
    const inbound = formatWecomInbound(frame.body);
    if (!inbound) {
      logger.warn('received message without chatId/userid; ignoring');
      return;
    }
    logger.info(`message chat=${inbound.chatId} type=${inbound.msgtype} msgid=${inbound.messageId} from=${inbound.from ?? 'unknown'}`);
    logger.debug?.(`message text chat=${inbound.chatId} ${JSON.stringify(inbound.text.slice(0, 300))}`);
    const command = extractChatCommand(inbound.text);
    if (command) {
      logger.info(`command chat=${inbound.chatId} text=${JSON.stringify(command.slice(0, 100))}`);
      try {
        const result = await rpc.handleCommand({
          chatId: inbound.chatId,
          text: command,
          messageId: inbound.messageId,
        });
        const reply = result.reply?.trim() || (result.ok ? '' : `命令执行失败：${result.error ?? 'unknown error'}`);
        if (reply) {
          try {
            await client.sendMarkdown(inbound.chatId, reply);
          } catch (error) {
            logger.error(`failed to send command reply: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      } catch (error) {
        logger.error(`failed to handle chat command: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    try {
      const result = await rpc.inboundMessage({
        chatId: inbound.chatId,
        text: inbound.text,
        messageId: inbound.messageId,
      });
      if (!result.ok) {
        if (result.error === 'chat_not_bound') {
          logger.warn(`chat ${inbound.chatId} is not bound; run /router-attach ${inbound.chatId} in a worker session`);
        } else {
          logger.warn(`inboundMessage failed for chat ${inbound.chatId}: ${result.error ?? 'unknown error'}`);
        }
      } else if (result.btw) {
        logger.info(`btw fork chat=${inbound.chatId} session=${result.forkSessionId ?? 'unknown'}`);
      }
    } catch (error) {
      logger.error(`failed to forward inbound message: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const start = (): void => {
    if (!stopped) return;
    stopped = false;
    unsubscribe = client.onMessage((frame) => {
      void handleFrame(frame);
    });
    client.connect();
    schedulePoll();
  };

  const stop = (): void => {
    stopped = true;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    unsubscribe?.();
    unsubscribe = null;
    client.disconnect();
  };

  return {
    start,
    stop,
    processOutboxOnce,
    handleFrame,
  };
};
