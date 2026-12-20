import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

export type WecomLogger = {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  debug?(message: string): void;
};

export type WsFrame = {
  cmd?: string;
  headers?: { req_id?: string; [key: string]: unknown };
  body?: any;
  errcode?: number;
  errmsg?: string;
};

type PendingRequest = {
  resolve: (frame: WsFrame) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type AuthWaiter = {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

const MAX_MEDIA_BYTES = 50 * 1024 * 1024;
const CHUNK_SIZE = 512 * 1024;
const MAX_MARKDOWN_BYTES = 20_000;

const genReqId = (prefix: string): string => `${prefix}_${Date.now()}_${randomBytes(4).toString('hex')}`;

export const splitUtf8 = (text: string, maxBytes = MAX_MARKDOWN_BYTES): string[] => {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text ? [text] : [];
  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;
  for (const char of text) {
    const bytes = Buffer.byteLength(char, 'utf8');
    if (current && currentBytes + bytes > maxBytes) {
      chunks.push(current);
      current = char;
      currentBytes = bytes;
    } else {
      current += char;
      currentBytes += bytes;
    }
  }
  if (current) chunks.push(current);
  return chunks;
};

const defaultLogger: WecomLogger = {
  info: (message) => console.log(`[wecom] ${message}`),
  warn: (message) => console.warn(`[wecom] ${message}`),
  error: (message) => console.error(`[wecom] ${message}`),
  debug: () => {},
};

export class WeComWsClient {
  private readonly botId: string;
  private readonly secret: string;
  private readonly wsUrl: string;
  private readonly heartbeatIntervalMs: number;
  private readonly requestTimeoutMs: number;
  private readonly logger: WecomLogger;

  private ws: WebSocket | null = null;
  private authenticated = false;
  private manualClose = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private missedPongs = 0;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly authWaiters: AuthWaiter[] = [];
  private readonly messageHandlers = new Set<(frame: WsFrame) => void>();

  constructor(options: {
    botId: string;
    secret: string;
    wsUrl?: string;
    heartbeatIntervalMs?: number;
    requestTimeoutMs?: number;
    logger?: WecomLogger;
  }) {
    this.botId = options.botId;
    this.secret = options.secret;
    this.wsUrl = options.wsUrl ?? 'wss://openws.work.weixin.qq.com';
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.logger = options.logger ?? defaultLogger;
  }

  get isAuthenticated(): boolean {
    return this.authenticated;
  }

  onMessage(handler: (frame: WsFrame) => void): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  waitUntilAuthenticated(timeoutMs = 10_000): Promise<void> {
    if (this.authenticated) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.authWaiters.findIndex((waiter) => waiter.resolve === resolve);
        if (index >= 0) this.authWaiters.splice(index, 1);
        reject(new Error('WeCom authentication timed out'));
      }, timeoutMs);
      this.authWaiters.push({ resolve, reject, timer });
    });
  }

  connect(): void {
    this.manualClose = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore close errors from the old socket.
      }
      this.ws = null;
    }
    this.logger.info(`connecting to ${this.wsUrl}`);
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.wsUrl);
    } catch (error) {
      this.logger.error(`failed to create WebSocket: ${error instanceof Error ? error.message : String(error)}`);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.logger.info('WebSocket connected, authenticating');
      void this.authenticate(ws);
    });
    ws.addEventListener('message', (event) => {
      if (this.ws !== ws) return;
      this.handleRawMessage(event.data);
    });
    ws.addEventListener('close', (event) => {
      if (this.ws !== ws) return;
      const reason = (event as CloseEvent).reason || `code ${(event as CloseEvent).code}`;
      this.handleClose(reason);
    });
    ws.addEventListener('error', () => {
      if (this.ws !== ws) return;
      this.logger.error('WebSocket error');
    });
  }

  disconnect(): void {
    this.manualClose = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopHeartbeat();
    this.authenticated = false;
    this.rejectAllPending(new Error('WeCom client disconnected'));
    this.rejectAuthWaiters(new Error('WeCom client disconnected'));
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {
      // Ignore close errors during shutdown.
    }
  }

  async sendMarkdown(chatId: string, content: string): Promise<void> {
    const chunks = splitUtf8(content.trim(), MAX_MARKDOWN_BYTES);
    if (chunks.length === 0) return;
    for (const chunk of chunks) {
      await this.sendMessage(chatId, { msgtype: 'markdown', markdown: { content: chunk } });
    }
  }

  async sendMessage(chatId: string, body: Record<string, unknown>): Promise<void> {
    await this.sendRequest('aibot_send_msg', { chatid: chatId, ...body }, 'aibot_send_msg');
  }

  async uploadMedia(buffer: Buffer, options: { type: 'file' | 'image' | 'voice' | 'video'; filename: string }): Promise<string> {
    if (buffer.length <= 0) throw new Error('file is empty');
    if (buffer.length > MAX_MEDIA_BYTES) throw new Error('file too large (max 50MB)');
    const totalChunks = Math.ceil(buffer.length / CHUNK_SIZE);
    if (totalChunks > 100) throw new Error('file too large (max 100 chunks)');
    const md5 = createHash('md5').update(buffer).digest('hex');
    const initFrame = await this.sendRequest(
      'aibot_upload_media_init',
      {
        type: options.type,
        filename: options.filename,
        total_size: buffer.length,
        total_chunks: totalChunks,
        md5,
      },
      'aibot_upload_media_init',
    );
    const uploadId = initFrame.body?.upload_id;
    if (typeof uploadId !== 'string' || !uploadId) throw new Error('upload init failed: missing upload_id');

    for (let index = 0; index < totalChunks; index++) {
      const start = index * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, buffer.length);
      const base64Data = buffer.subarray(start, end).toString('base64');
      let lastError: unknown;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await this.sendRequest(
            'aibot_upload_media_chunk',
            { upload_id: uploadId, chunk_index: index, base64_data: base64Data },
            'aibot_upload_media_chunk',
          );
          lastError = undefined;
          break;
        } catch (error) {
          lastError = error;
          if (attempt < 2) await new Promise((resolveWait) => setTimeout(resolveWait, 300 * (attempt + 1)));
        }
      }
      if (lastError !== undefined) {
        throw new Error(`upload chunk ${index} failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
      }
    }

    const finishFrame = await this.sendRequest(
      'aibot_upload_media_finish',
      { upload_id: uploadId },
      'aibot_upload_media_finish',
    );
    const mediaId = finishFrame.body?.media_id;
    if (typeof mediaId !== 'string' || !mediaId) throw new Error('upload finish failed: missing media_id');
    return mediaId;
  }

  async sendFile(chatId: string, filePath: string, filename?: string): Promise<void> {
    const buffer = await readFile(filePath);
    if (buffer.length <= 0) throw new Error('file is empty');
    if (buffer.length > MAX_MEDIA_BYTES) throw new Error('file too large (max 50MB)');
    const displayName = filename?.trim() || basename(filePath);
    const mediaId = await this.uploadMedia(buffer, { type: 'file', filename: displayName });
    await this.sendMessage(chatId, { msgtype: 'file', file: { media_id: mediaId } });
    this.logger.info(`sent file ${displayName} (${buffer.length} bytes) to ${chatId}`);
  }

  private async authenticate(ws: WebSocket): Promise<void> {
    try {
      await this.sendRequest(
        'aibot_subscribe',
        { bot_id: this.botId, secret: this.secret },
        'aibot_subscribe',
        false,
      );
      if (this.ws !== ws) return;
      this.authenticated = true;
      this.reconnectAttempts = 0;
      this.missedPongs = 0;
      this.logger.info('authenticated');
      this.startHeartbeat();
      this.resolveAuthWaiters();
    } catch (error) {
      if (this.ws !== ws) return;
      this.logger.error(`authentication failed: ${error instanceof Error ? error.message : String(error)}`);
      try {
        ws.close();
      } catch {
        // Close event handles reconnect.
      }
    }
  }

  private handleRawMessage(data: unknown): void {
    try {
      const raw = typeof data === 'string'
        ? data
        : Buffer.isBuffer(data)
          ? data.toString('utf8')
          : String(data);
      const frame = JSON.parse(raw) as WsFrame;
      this.handleFrame(frame);
    } catch (error) {
      this.logger.error(`failed to parse WebSocket frame: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private handleFrame(frame: WsFrame): void {
    if (frame.cmd === 'aibot_msg_callback') {
      for (const handler of this.messageHandlers) {
        try {
          handler(frame);
        } catch (error) {
          this.logger.error(`message handler failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return;
    }
    if (frame.cmd === 'aibot_event_callback') {
      const eventType = frame.body?.event?.eventtype;
      if (eventType === 'disconnected_event') {
        this.logger.warn('server disconnected this connection (new connection established)');
        this.manualClose = true;
        this.stopHeartbeat();
        this.authenticated = false;
        this.rejectAllPending(new Error('WeCom server disconnected: new connection established'));
        this.rejectAuthWaiters(new Error('WeCom server disconnected'));
        const ws = this.ws;
        this.ws = null;
        try {
          ws?.close();
        } catch {
          // Ignore close errors.
        }
        return;
      }
      this.logger.debug?.(`event ${String(eventType ?? 'unknown')}`);
      return;
    }
    const reqId = frame.headers?.req_id;
    if (!reqId) {
      this.logger.debug?.('received frame without req_id');
      return;
    }
    const pending = this.pending.get(reqId);
    if (!pending) {
      this.logger.debug?.(`received response for unknown req_id ${reqId}`);
      return;
    }
    clearTimeout(pending.timer);
    this.pending.delete(reqId);
    if (typeof frame.errcode === 'number' && frame.errcode !== 0) {
      pending.reject(new Error(`WeCom error ${frame.errcode}: ${frame.errmsg ?? 'unknown error'}`));
      return;
    }
    pending.resolve(frame);
  }

  private sendRequest(
    cmd: string,
    body: unknown,
    prefix: string,
    requireAuth = true,
  ): Promise<WsFrame> {
    if (requireAuth && !this.authenticated) {
      return Promise.reject(new Error('WeCom client is not authenticated'));
    }
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('WeCom WebSocket is not connected'));
    }
    const reqId = genReqId(prefix);
    return new Promise<WsFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`WeCom ${cmd} timed out after ${this.requestTimeoutMs}ms`));
      }, this.requestTimeoutMs);
      this.pending.set(reqId, { resolve, reject, timer });
      const frame: WsFrame = {
        cmd,
        headers: { req_id: reqId },
        ...(body === undefined ? {} : { body }),
      };
      try {
        ws.send(JSON.stringify(frame));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.missedPongs >= 2) {
        this.logger.warn('no heartbeat ack received; reconnecting');
        this.stopHeartbeat();
        try {
          this.ws?.close();
        } catch {
          // Close event handles reconnect.
        }
        return;
      }
      this.missedPongs++;
      void this.sendRequest('ping', undefined, 'ping')
        .then(() => {
          this.missedPongs = 0;
        })
        .catch((error: unknown) => {
          this.logger.debug?.(`heartbeat failed: ${error instanceof Error ? error.message : String(error)}`);
        });
    }, this.heartbeatIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private handleClose(reason: string): void {
    this.logger.warn(`WebSocket closed: ${reason}`);
    this.authenticated = false;
    this.stopHeartbeat();
    this.ws = null;
    this.rejectAllPending(new Error(`WeCom connection closed: ${reason}`));
    this.rejectAuthWaiters(new Error(`WeCom connection closed: ${reason}`));
    if (!this.manualClose) this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    const delay = Math.min(1000 * 2 ** this.reconnectAttempts, 30_000);
    this.reconnectAttempts++;
    this.logger.warn(`reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manualClose) this.connect();
    }, delay);
  }

  private rejectAllPending(error: Error): void {
    for (const [reqId, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(reqId);
    }
  }

  private resolveAuthWaiters(): void {
    for (const waiter of this.authWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
  }

  private rejectAuthWaiters(error: Error): void {
    for (const waiter of this.authWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }
}
