import type { OutboxRow } from '../../../shared/types.ts';

export type InboundResult = {
  ok: boolean;
  error?: string;
  bindingId?: string;
  routerSessionId?: string;
  workerSessionId?: string;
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

export type RouterRpc = {
  inboundMessage(input: { chatId: string; text: string; messageId?: string }): Promise<InboundResult>;
  drainOutbox(input?: { limit?: number; ack?: boolean }): Promise<DrainOutboxResult>;
  ackOutbox(input: { id: string }): Promise<AckOutboxResult>;
};

export class OpenCodeRpcClient implements RouterRpc {
  private readonly baseUrl: string;
  private readonly directory: string | undefined;
  private readonly authorization: string | null;

  constructor(options: { url: string; password?: string; directory?: string }) {
    this.baseUrl = options.url.replace(/\/+$/, '');
    this.directory = options.directory;
    this.authorization = options.password
      ? `Basic ${Buffer.from(`opencode:${options.password}`).toString('base64')}`
      : null;
  }

  async call<T>(method: string, input: Record<string, unknown> = {}): Promise<T> {
    const url = new URL(`${this.baseUrl}/api/rpc/opencode-router/${method}`);
    if (this.directory) url.searchParams.set('directory', this.directory);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.authorization) headers.authorization = this.authorization;
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ input }),
    });
    const raw = await response.text();
    let parsed: unknown = null;
    try {
      parsed = raw ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const detail = parsed && typeof parsed === 'object'
        ? JSON.stringify(parsed).slice(0, 500)
        : raw.slice(0, 500);
      throw new Error(`opencode rpc ${method} failed: HTTP ${response.status}${detail ? ` ${detail}` : ''}`);
    }
    if (parsed && typeof parsed === 'object' && 'output' in parsed) {
      return (parsed as { output: T }).output;
    }
    throw new Error(`opencode rpc ${method} returned unexpected body: ${raw.slice(0, 500)}`);
  }

  inboundMessage(input: { chatId: string; text: string; messageId?: string }): Promise<InboundResult> {
    return this.call<InboundResult>('inboundMessage', input);
  }

  drainOutbox(input: { limit?: number; ack?: boolean } = {}): Promise<DrainOutboxResult> {
    return this.call<DrainOutboxResult>('drainOutbox', input);
  }

  ackOutbox(input: { id: string }): Promise<AckOutboxResult> {
    return this.call<AckOutboxResult>('ackOutbox', input);
  }
}
