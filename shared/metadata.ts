import type { AgentRouterMetadata } from './types.ts';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const readRouterMetadata = (metadata: unknown): AgentRouterMetadata | null => {
  if (!isRecord(metadata) || !isRecord(metadata.agentRouter)) return null;
  const value = metadata.agentRouter;
  if (value.version !== 1 || value.role !== 'router') return null;
  const result: AgentRouterMetadata = { version: 1, role: 'router' };
  if (typeof value.bindingId === 'string') result.bindingId = value.bindingId;
  if (typeof value.chatId === 'string') result.chatId = value.chatId;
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
