import type { AgentRouterMetadata } from './types.ts';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const readRouterMetadata = (metadata: unknown): AgentRouterMetadata | null => {
  if (!isRecord(metadata) || !isRecord(metadata.agentRouter)) return null;
  const value = metadata.agentRouter;
  if (value.version !== 1) return null;
  if (value.role !== 'router' && value.role !== 'worker') return null;
  const result: AgentRouterMetadata = { version: 1, role: value.role };
  if (typeof value.bindingId === 'string') result.bindingId = value.bindingId;
  if (typeof value.chatId === 'string') result.chatId = value.chatId;
  if (typeof value.routerSessionId === 'string') result.routerSessionId = value.routerSessionId;
  if (typeof value.taskId === 'string') result.taskId = value.taskId;
  return result;
};

export const withRouterMetadata = (metadata: unknown, router: AgentRouterMetadata): Record<string, unknown> => ({
  ...(isRecord(metadata) ? metadata : {}),
  agentRouter: router,
});

export const withoutRouterMetadata = (metadata: unknown): Record<string, unknown> => {
  const next = { ...(isRecord(metadata) ? metadata : {}) };
  delete next.agentRouter;
  return next;
};
