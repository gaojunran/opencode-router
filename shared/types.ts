export const SCHEMA_VERSION = 3;

export type ChatMode = 'normal' | 'btw';

export type AgentRouterMetadata = {
  version: 1;
  role: 'router';
  bindingId?: string;
  chatId?: string;
};

export type BindingRow = {
  id: string;
  chatId: string;
  channel: string;
  chatTitle: string | null;
  routerSessionId: string;
  workerSessionId: string;
  directory: string | null;
  createdAt: number;
  updatedAt: number;
  lastActiveAt: number | null;
};

export type BindingSummary = BindingRow & {
  pendingOutboxCount: number;
};

export type OutboxStatus = 'pending' | 'delivered';

export type OutboxRow = {
  id: string;
  bindingId: string | null;
  routerSessionId: string | null;
  kind: string;
  payload: string;
  idempotencyKey: string;
  status: OutboxStatus;
  createdAt: number;
  deliveredAt: number | null;
};

export type WakeRow = {
  id: string;
  bindingId: string | null;
  routerSessionId: string;
  workerSessionId: string | null;
  text: string;
  idempotencyKey: string;
  status: OutboxStatus;
  createdAt: number;
  deliveredAt: number | null;
};

export type BindingsPayload = {
  observedAt: string;
  ready: boolean;
  reason?: string;
  schema: {
    dbVersion: number | null;
    supportedVersion: number;
    compatible: boolean;
  };
  bindings: BindingSummary[];
};
