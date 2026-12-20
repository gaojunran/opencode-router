// channels/wecom/src/format.ts
var isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var textOf = (value) => {
  if (!isRecord(value))
    return "";
  return typeof value.content === "string" ? value.content.trim() : "";
};
var formatMixed = (value) => {
  if (!isRecord(value) || !Array.isArray(value.msg_item))
    return "";
  const parts = [];
  for (const item of value.msg_item) {
    if (!isRecord(item))
      continue;
    if (item.msgtype === "text") {
      const text = textOf(item.text);
      if (text)
        parts.push(text);
    } else if (item.msgtype === "image") {
      parts.push("[图片]");
    }
  }
  return parts.join(`
`).trim();
};
var fileLabel = (value) => {
  if (!isRecord(value))
    return "[文件]";
  const name = value.filename ?? value.file_name ?? value.name;
  return typeof name === "string" && name.trim() ? `[文件: ${name.trim()}]` : "[文件]";
};
var formatQuoteContent = (quote) => {
  if (!isRecord(quote))
    return null;
  const msgtype = typeof quote.msgtype === "string" ? quote.msgtype : "unknown";
  let content = "";
  switch (msgtype) {
    case "text":
      content = textOf(quote.text);
      break;
    case "mixed":
      content = formatMixed(quote.mixed);
      break;
    case "voice":
      content = textOf(quote.voice);
      break;
    case "image":
      content = "[图片]";
      break;
    case "file":
      content = fileLabel(quote.file);
      break;
    case "video":
      content = "[视频]";
      break;
    default:
      content = `[${msgtype}消息]`;
  }
  return content.trim() || `[${msgtype}消息]`;
};
var formatMainContent = (body) => {
  const msgtype = typeof body.msgtype === "string" ? body.msgtype : "unknown";
  let content = "";
  switch (msgtype) {
    case "text":
      content = textOf(body.text);
      break;
    case "mixed":
      content = formatMixed(body.mixed);
      break;
    case "voice":
      content = textOf(body.voice);
      break;
    case "image":
      content = "[图片]";
      break;
    case "file":
      content = fileLabel(body.file);
      break;
    case "video":
      content = "[视频]";
      break;
    default:
      content = `[${msgtype}消息]`;
  }
  return content.trim() || `[${msgtype}消息]`;
};
var formatWecomInbound = (body) => {
  if (!isRecord(body))
    return null;
  const from = isRecord(body.from) && typeof body.from.userid === "string" ? body.from.userid : null;
  const chatId = typeof body.chatid === "string" && body.chatid.trim() ? body.chatid.trim() : from;
  if (!chatId)
    return null;
  const messageId = typeof body.msgid === "string" && body.msgid.trim() ? body.msgid.trim() : `${chatId}:${Date.now()}`;
  const main = formatMainContent(body);
  const quoteText = formatQuoteContent(body.quote);
  const text = quoteText ? `[引用消息]
${quoteText}

${main}` : main;
  return {
    chatId,
    messageId,
    text,
    msgtype: typeof body.msgtype === "string" ? body.msgtype : "unknown",
    from,
    chattype: typeof body.chattype === "string" ? body.chattype : null,
    quoteText
  };
};

// channels/wecom/src/adapter.ts
var isPermanentFileError = (error) => {
  const message = error instanceof Error ? error.message : String(error);
  return /ENOENT|EISDIR|file is empty|file too large|not a file/i.test(message);
};
var createWecomAdapter = (options) => {
  const { client, rpc, logger } = options;
  const pollIntervalMs = options.pollIntervalMs ?? 1000;
  const maxPerPoll = options.maxPerPoll ?? 20;
  let stopped = true;
  let polling = false;
  let pollTimer = null;
  let unsubscribe = null;
  let lastPollError = null;
  const ack = async (row) => {
    try {
      const result = await rpc.ackOutbox({ id: row.id });
      if (!result.ok)
        logger.warn(`failed to ack outbox ${row.id}: ${result.error ?? "unknown error"}`);
    } catch (error) {
      logger.error(`failed to ack outbox ${row.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const deliverRow = async (row) => {
    let payload;
    try {
      const parsed = JSON.parse(row.payload);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error("payload is not an object");
      payload = parsed;
    } catch (error) {
      logger.error(`outbox ${row.id} has invalid payload: ${error instanceof Error ? error.message : String(error)}`);
      await ack(row);
      return;
    }
    const chatId = typeof payload.chatId === "string" ? payload.chatId.trim() : "";
    if (!chatId) {
      logger.error(`outbox ${row.id} (${row.kind}) has no chatId; dropping`);
      await ack(row);
      return;
    }
    if (row.kind === "router_reply") {
      const text = typeof payload.text === "string" ? payload.text.trim() : "";
      if (!text) {
        await ack(row);
        return;
      }
      await client.sendMarkdown(chatId, text);
      await ack(row);
      return;
    }
    if (row.kind === "router_failed") {
      const message = typeof payload.error === "string" && payload.error.trim() ? payload.error.trim() : "unknown error";
      await client.sendMarkdown(chatId, `**Router error**
${message}`);
      await ack(row);
      return;
    }
    if (row.kind === "file") {
      const filePath = typeof payload.path === "string" ? payload.path : "";
      const filename = typeof payload.filename === "string" && payload.filename.trim() ? payload.filename.trim() : undefined;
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
            await client.sendMarkdown(chatId, `**File send failed**
${filename ?? filePath}: ${message}`);
          } catch (noticeError) {
            logger.warn(`failed to send file error notice: ${noticeError instanceof Error ? noticeError.message : String(noticeError)}`);
          }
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
  const processOutboxOnce = async () => {
    if (polling)
      return 0;
    polling = true;
    let processed = 0;
    try {
      const result = await rpc.drainOutbox({ limit: maxPerPoll, ack: false });
      lastPollError = null;
      for (const row of result.outbox ?? []) {
        if (stopped)
          break;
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
  const schedulePoll = () => {
    if (stopped)
      return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      processOutboxOnce().finally(() => schedulePoll());
    }, pollIntervalMs);
  };
  const handleFrame = async (frame) => {
    if (frame.cmd !== "aibot_msg_callback")
      return;
    const inbound = formatWecomInbound(frame.body);
    if (!inbound) {
      logger.warn("received message without chatId/userid; ignoring");
      return;
    }
    logger.info(`message chat=${inbound.chatId} type=${inbound.msgtype} msgid=${inbound.messageId} from=${inbound.from ?? "unknown"}`);
    try {
      const result = await rpc.inboundMessage({
        chatId: inbound.chatId,
        text: inbound.text,
        messageId: inbound.messageId
      });
      if (!result.ok) {
        if (result.error === "chat_not_bound") {
          logger.warn(`chat ${inbound.chatId} is not bound; run /router-attach ${inbound.chatId} in a worker session`);
        } else {
          logger.warn(`inboundMessage failed for chat ${inbound.chatId}: ${result.error ?? "unknown error"}`);
        }
      }
    } catch (error) {
      logger.error(`failed to forward inbound message: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const start = () => {
    if (!stopped)
      return;
    stopped = false;
    unsubscribe = client.onMessage((frame) => {
      handleFrame(frame);
    });
    client.connect();
    schedulePoll();
  };
  const stop = () => {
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
    handleFrame
  };
};

// channels/wecom/src/config.ts
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
var DEFAULT_WS_URL = "wss://openws.work.weixin.qq.com";
var DEFAULT_OPENCODE_URL = "http://127.0.0.1:4096";
var defaultWecomConfigPath = () => {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(base, "opencode-router", "wecom.json");
};
var readConfigFile = (path) => {
  if (!existsSync(path))
    return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (error) {
    throw new Error(`failed to read WeCom config ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
};
var pickString = (value, fallback = "") => typeof value === "string" ? value.trim() : fallback;
var pickPositiveNumber = (value, fallback) => {
  const numeric = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : fallback;
};
var loadWecomConfig = (env = process.env) => {
  const configPath = pickString(env.OPENCODE_ROUTER_WECOM_CONFIG) || defaultWecomConfigPath();
  const file = readConfigFile(configPath);
  const botId = pickString(env.WECOM_BOT_ID) || pickString(file.botId);
  const secret = pickString(env.WECOM_BOT_SECRET) || pickString(file.secret);
  if (!botId || !secret) {
    throw new Error(`missing WeCom botId/secret (set WECOM_BOT_ID/WECOM_BOT_SECRET or create ${configPath})`);
  }
  const directory = pickString(env.OPENCODE_DIRECTORY) || pickString(file.directory);
  return {
    botId,
    secret,
    wsUrl: pickString(env.WECOM_WS_URL) || pickString(file.wsUrl) || DEFAULT_WS_URL,
    opencodeUrl: pickString(env.OPENCODE_URL) || pickString(file.opencodeUrl) || DEFAULT_OPENCODE_URL,
    opencodePassword: pickString(env.OPENCODE_PASSWORD) || pickString(file.opencodePassword),
    directory: directory || undefined,
    pollIntervalMs: pickPositiveNumber(env.WECOM_POLL_INTERVAL_MS ?? file.pollIntervalMs, 1000),
    heartbeatIntervalMs: pickPositiveNumber(env.WECOM_HEARTBEAT_INTERVAL_MS ?? file.heartbeatIntervalMs, 30000),
    requestTimeoutMs: pickPositiveNumber(env.WECOM_REQUEST_TIMEOUT_MS ?? file.requestTimeoutMs, 1e4)
  };
};

// channels/wecom/src/opencode-rpc.ts
class OpenCodeRpcClient {
  baseUrl;
  directory;
  authorization;
  constructor(options) {
    this.baseUrl = options.url.replace(/\/+$/, "");
    this.directory = options.directory;
    this.authorization = options.password ? `Basic ${Buffer.from(`opencode:${options.password}`).toString("base64")}` : null;
  }
  async call(method, input = {}) {
    const url = new URL(`${this.baseUrl}/api/rpc/opencode-router/${method}`);
    if (this.directory)
      url.searchParams.set("directory", this.directory);
    const headers = { "content-type": "application/json" };
    if (this.authorization)
      headers.authorization = this.authorization;
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ input })
    });
    const raw = await response.text();
    let parsed = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const detail = parsed && typeof parsed === "object" ? JSON.stringify(parsed).slice(0, 500) : raw.slice(0, 500);
      throw new Error(`opencode rpc ${method} failed: HTTP ${response.status}${detail ? ` ${detail}` : ""}`);
    }
    if (parsed && typeof parsed === "object" && "output" in parsed) {
      return parsed.output;
    }
    throw new Error(`opencode rpc ${method} returned unexpected body: ${raw.slice(0, 500)}`);
  }
  inboundMessage(input) {
    return this.call("inboundMessage", input);
  }
  drainOutbox(input = {}) {
    return this.call("drainOutbox", input);
  }
  ackOutbox(input) {
    return this.call("ackOutbox", input);
  }
}

// channels/wecom/src/ws-client.ts
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
var MAX_MEDIA_BYTES = 50 * 1024 * 1024;
var CHUNK_SIZE = 512 * 1024;
var MAX_MARKDOWN_BYTES = 20000;
var genReqId = (prefix) => `${prefix}_${Date.now()}_${randomBytes(4).toString("hex")}`;
var splitUtf8 = (text, maxBytes = MAX_MARKDOWN_BYTES) => {
  if (Buffer.byteLength(text, "utf8") <= maxBytes)
    return text ? [text] : [];
  const chunks = [];
  let current = "";
  let currentBytes = 0;
  for (const char of text) {
    const bytes = Buffer.byteLength(char, "utf8");
    if (current && currentBytes + bytes > maxBytes) {
      chunks.push(current);
      current = char;
      currentBytes = bytes;
    } else {
      current += char;
      currentBytes += bytes;
    }
  }
  if (current)
    chunks.push(current);
  return chunks;
};
var defaultLogger = {
  info: (message) => console.log(`[wecom] ${message}`),
  warn: (message) => console.warn(`[wecom] ${message}`),
  error: (message) => console.error(`[wecom] ${message}`),
  debug: () => {}
};

class WeComWsClient {
  botId;
  secret;
  wsUrl;
  heartbeatIntervalMs;
  requestTimeoutMs;
  logger;
  ws = null;
  authenticated = false;
  manualClose = false;
  reconnectAttempts = 0;
  reconnectTimer = null;
  heartbeatTimer = null;
  missedPongs = 0;
  pending = new Map;
  authWaiters = [];
  messageHandlers = new Set;
  constructor(options) {
    this.botId = options.botId;
    this.secret = options.secret;
    this.wsUrl = options.wsUrl ?? "wss://openws.work.weixin.qq.com";
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 1e4;
    this.logger = options.logger ?? defaultLogger;
  }
  get isAuthenticated() {
    return this.authenticated;
  }
  onMessage(handler) {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }
  waitUntilAuthenticated(timeoutMs = 1e4) {
    if (this.authenticated)
      return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.authWaiters.findIndex((waiter) => waiter.resolve === resolve);
        if (index >= 0)
          this.authWaiters.splice(index, 1);
        reject(new Error("WeCom authentication timed out"));
      }, timeoutMs);
      this.authWaiters.push({ resolve, reject, timer });
    });
  }
  connect() {
    this.manualClose = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    this.logger.info(`connecting to ${this.wsUrl}`);
    let ws;
    try {
      ws = new WebSocket(this.wsUrl);
    } catch (error) {
      this.logger.error(`failed to create WebSocket: ${error instanceof Error ? error.message : String(error)}`);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.addEventListener("open", () => {
      if (this.ws !== ws)
        return;
      this.logger.info("WebSocket connected, authenticating");
      this.authenticate(ws);
    });
    ws.addEventListener("message", (event) => {
      if (this.ws !== ws)
        return;
      this.handleRawMessage(event.data);
    });
    ws.addEventListener("close", (event) => {
      if (this.ws !== ws)
        return;
      const reason = event.reason || `code ${event.code}`;
      this.handleClose(reason);
    });
    ws.addEventListener("error", () => {
      if (this.ws !== ws)
        return;
      this.logger.error("WebSocket error");
    });
  }
  disconnect() {
    this.manualClose = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopHeartbeat();
    this.authenticated = false;
    this.rejectAllPending(new Error("WeCom client disconnected"));
    this.rejectAuthWaiters(new Error("WeCom client disconnected"));
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {}
  }
  async sendMarkdown(chatId, content) {
    const chunks = splitUtf8(content.trim(), MAX_MARKDOWN_BYTES);
    if (chunks.length === 0)
      return;
    for (const chunk of chunks) {
      await this.sendMessage(chatId, { msgtype: "markdown", markdown: { content: chunk } });
    }
  }
  async sendMessage(chatId, body) {
    await this.sendRequest("aibot_send_msg", { chatid: chatId, ...body }, "aibot_send_msg");
  }
  async uploadMedia(buffer, options) {
    if (buffer.length <= 0)
      throw new Error("file is empty");
    if (buffer.length > MAX_MEDIA_BYTES)
      throw new Error("file too large (max 50MB)");
    const totalChunks = Math.ceil(buffer.length / CHUNK_SIZE);
    if (totalChunks > 100)
      throw new Error("file too large (max 100 chunks)");
    const md5 = createHash("md5").update(buffer).digest("hex");
    const initFrame = await this.sendRequest("aibot_upload_media_init", {
      type: options.type,
      filename: options.filename,
      total_size: buffer.length,
      total_chunks: totalChunks,
      md5
    }, "aibot_upload_media_init");
    const uploadId = initFrame.body?.upload_id;
    if (typeof uploadId !== "string" || !uploadId)
      throw new Error("upload init failed: missing upload_id");
    for (let index = 0;index < totalChunks; index++) {
      const start = index * CHUNK_SIZE;
      const end = Math.min(start + CHUNK_SIZE, buffer.length);
      const base64Data = buffer.subarray(start, end).toString("base64");
      let lastError;
      for (let attempt = 0;attempt < 3; attempt++) {
        try {
          await this.sendRequest("aibot_upload_media_chunk", { upload_id: uploadId, chunk_index: index, base64_data: base64Data }, "aibot_upload_media_chunk");
          lastError = undefined;
          break;
        } catch (error) {
          lastError = error;
          if (attempt < 2)
            await new Promise((resolveWait) => setTimeout(resolveWait, 300 * (attempt + 1)));
        }
      }
      if (lastError !== undefined) {
        throw new Error(`upload chunk ${index} failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
      }
    }
    const finishFrame = await this.sendRequest("aibot_upload_media_finish", { upload_id: uploadId }, "aibot_upload_media_finish");
    const mediaId = finishFrame.body?.media_id;
    if (typeof mediaId !== "string" || !mediaId)
      throw new Error("upload finish failed: missing media_id");
    return mediaId;
  }
  async sendFile(chatId, filePath, filename) {
    const buffer = await readFile(filePath);
    if (buffer.length <= 0)
      throw new Error("file is empty");
    if (buffer.length > MAX_MEDIA_BYTES)
      throw new Error("file too large (max 50MB)");
    const displayName = filename?.trim() || basename(filePath);
    const mediaId = await this.uploadMedia(buffer, { type: "file", filename: displayName });
    await this.sendMessage(chatId, { msgtype: "file", file: { media_id: mediaId } });
    this.logger.info(`sent file ${displayName} (${buffer.length} bytes) to ${chatId}`);
  }
  async authenticate(ws) {
    try {
      await this.sendRequest("aibot_subscribe", { bot_id: this.botId, secret: this.secret }, "aibot_subscribe", false);
      if (this.ws !== ws)
        return;
      this.authenticated = true;
      this.reconnectAttempts = 0;
      this.missedPongs = 0;
      this.logger.info("authenticated");
      this.startHeartbeat();
      this.resolveAuthWaiters();
    } catch (error) {
      if (this.ws !== ws)
        return;
      this.logger.error(`authentication failed: ${error instanceof Error ? error.message : String(error)}`);
      try {
        ws.close();
      } catch {}
    }
  }
  handleRawMessage(data) {
    try {
      const raw = typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
      const frame = JSON.parse(raw);
      this.handleFrame(frame);
    } catch (error) {
      this.logger.error(`failed to parse WebSocket frame: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  handleFrame(frame) {
    if (frame.cmd === "aibot_msg_callback") {
      for (const handler of this.messageHandlers) {
        try {
          handler(frame);
        } catch (error) {
          this.logger.error(`message handler failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return;
    }
    if (frame.cmd === "aibot_event_callback") {
      const eventType = frame.body?.event?.eventtype;
      if (eventType === "disconnected_event") {
        this.logger.warn("server disconnected this connection (new connection established)");
        this.manualClose = true;
        this.stopHeartbeat();
        this.authenticated = false;
        this.rejectAllPending(new Error("WeCom server disconnected: new connection established"));
        this.rejectAuthWaiters(new Error("WeCom server disconnected"));
        const ws = this.ws;
        this.ws = null;
        try {
          ws?.close();
        } catch {}
        return;
      }
      this.logger.debug?.(`event ${String(eventType ?? "unknown")}`);
      return;
    }
    const reqId = frame.headers?.req_id;
    if (!reqId) {
      this.logger.debug?.("received frame without req_id");
      return;
    }
    const pending = this.pending.get(reqId);
    if (!pending) {
      this.logger.debug?.(`received response for unknown req_id ${reqId}`);
      return;
    }
    clearTimeout(pending.timer);
    this.pending.delete(reqId);
    if (typeof frame.errcode === "number" && frame.errcode !== 0) {
      pending.reject(new Error(`WeCom error ${frame.errcode}: ${frame.errmsg ?? "unknown error"}`));
      return;
    }
    pending.resolve(frame);
  }
  sendRequest(cmd, body, prefix, requireAuth = true) {
    if (requireAuth && !this.authenticated) {
      return Promise.reject(new Error("WeCom client is not authenticated"));
    }
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("WeCom WebSocket is not connected"));
    }
    const reqId = genReqId(prefix);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`WeCom ${cmd} timed out after ${this.requestTimeoutMs}ms`));
      }, this.requestTimeoutMs);
      this.pending.set(reqId, { resolve, reject, timer });
      const frame = {
        cmd,
        headers: { req_id: reqId },
        ...body === undefined ? {} : { body }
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
  startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.missedPongs >= 2) {
        this.logger.warn("no heartbeat ack received; reconnecting");
        this.stopHeartbeat();
        try {
          this.ws?.close();
        } catch {}
        return;
      }
      this.missedPongs++;
      this.sendRequest("ping", undefined, "ping").then(() => {
        this.missedPongs = 0;
      }).catch((error) => {
        this.logger.debug?.(`heartbeat failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, this.heartbeatIntervalMs);
  }
  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
  handleClose(reason) {
    this.logger.warn(`WebSocket closed: ${reason}`);
    this.authenticated = false;
    this.stopHeartbeat();
    this.ws = null;
    this.rejectAllPending(new Error(`WeCom connection closed: ${reason}`));
    this.rejectAuthWaiters(new Error(`WeCom connection closed: ${reason}`));
    if (!this.manualClose)
      this.scheduleReconnect();
  }
  scheduleReconnect() {
    const delay = Math.min(1000 * 2 ** this.reconnectAttempts, 30000);
    this.reconnectAttempts++;
    this.logger.warn(`reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manualClose)
        this.connect();
    }, delay);
  }
  rejectAllPending(error) {
    for (const [reqId, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(reqId);
    }
  }
  resolveAuthWaiters() {
    for (const waiter of this.authWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
  }
  rejectAuthWaiters(error) {
    for (const waiter of this.authWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }
}

// channels/wecom/src/main.ts
var logger = {
  info: (message) => console.log(`[wecom] ${message}`),
  warn: (message) => console.warn(`[wecom] ${message}`),
  error: (message) => console.error(`[wecom] ${message}`),
  debug: process.env.WECOM_DEBUG === "1" ? (message) => console.debug(`[wecom] ${message}`) : undefined
};
var main = () => {
  const config = loadWecomConfig();
  logger.info(`starting adapter for bot ${config.botId.slice(0, 8)}… -> ${config.opencodeUrl}`);
  const client = new WeComWsClient({
    botId: config.botId,
    secret: config.secret,
    wsUrl: config.wsUrl,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
    requestTimeoutMs: config.requestTimeoutMs,
    logger
  });
  const rpc = new OpenCodeRpcClient({
    url: config.opencodeUrl,
    password: config.opencodePassword,
    directory: config.directory
  });
  const adapter = createWecomAdapter({
    client,
    rpc,
    logger,
    pollIntervalMs: config.pollIntervalMs
  });
  adapter.start();
  const shutdown = () => {
    logger.info("stopping adapter");
    adapter.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
};
try {
  main();
} catch (error) {
  console.error(`[wecom] failed to start: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
