export const SCHEMA_VERSION = 1;

export type AgentRouterRole = 'router' | 'worker';

export type AgentRouterMetadata = {
  version: 1;
  role: AgentRouterRole;
  bindingId?: string;
  chatId?: string;
  routerSessionId?: string;
  taskId?: string;
};

export type BindingRow = {
  id: string;
  chatId: string;
  channel: string;
  chatTitle: string | null;
  routerSessionId: string;
  directory: string | null;
  wasArchived: boolean;
  previousPermissions: string | null;
  createdAt: number;
  updatedAt: number;
  lastActiveAt: number | null;
};

export type BindingSummary = BindingRow & {
  activeTaskCount: number;
  pendingOutboxCount: number;
};

export type TaskStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export type TaskRow = {
  id: string;
  bindingId: string;
  routerSessionId: string;
  workerSessionId: string;
  title: string;
  status: TaskStatus;
  createdAt: number;
  updatedAt: number;
  completedAt: number | null;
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

export type TasksPayload = {
  observedAt: string;
  ready: boolean;
  reason?: string;
  schema: {
    dbVersion: number | null;
    supportedVersion: number;
    compatible: boolean;
  };
  tasks: TaskRow[];
};
