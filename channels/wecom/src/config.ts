import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type WecomConfig = {
  botId: string;
  secret: string;
  wsUrl: string;
  pollIntervalMs: number;
  heartbeatIntervalMs: number;
  requestTimeoutMs: number;
  btwDefault: boolean;
};

type RawConfig = {
  botId?: unknown;
  secret?: unknown;
  wsUrl?: unknown;
  pollIntervalMs?: unknown;
  heartbeatIntervalMs?: unknown;
  requestTimeoutMs?: unknown;
  btwDefault?: unknown;
};

const DEFAULT_WS_URL = 'wss://openws.work.weixin.qq.com';

export const defaultWecomConfigPath = (): string => {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'opencode-router', 'wecom.json');
};

const readConfigFile = (path: string): RawConfig => {
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as RawConfig : {};
  } catch (error) {
    throw new Error(`failed to read WeCom config ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
};

const pickString = (value: unknown, fallback = ''): string =>
  typeof value === 'string' ? value.trim() : fallback;

const pickPositiveNumber = (value: unknown, fallback: number): number => {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : fallback;
};

const pickBoolean = (value: unknown, fallback: boolean): boolean => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  }
  return fallback;
};

/**
 * Returns null when WeCom is not configured, so the plugin can run without a channel.
 */
export const loadWecomConfig = (env: NodeJS.ProcessEnv = process.env): WecomConfig | null => {
  const configPath = pickString(env.OPENCODE_ROUTER_WECOM_CONFIG) || defaultWecomConfigPath();
  const file = readConfigFile(configPath);
  const botId = pickString(env.WECOM_BOT_ID) || pickString(file.botId);
  const secret = pickString(env.WECOM_BOT_SECRET) || pickString(file.secret);
  if (!botId && !secret) return null;
  if (!botId || !secret) {
    throw new Error(`missing WeCom botId or secret (check WECOM_BOT_ID/WECOM_BOT_SECRET or ${configPath})`);
  }
  const rawBtwDefault = typeof env.WECOM_BTW_DEFAULT === 'string' && env.WECOM_BTW_DEFAULT.trim()
    ? env.WECOM_BTW_DEFAULT
    : file.btwDefault;
  return {
    botId,
    secret,
    wsUrl: pickString(env.WECOM_WS_URL) || pickString(file.wsUrl) || DEFAULT_WS_URL,
    pollIntervalMs: pickPositiveNumber(env.WECOM_POLL_INTERVAL_MS ?? file.pollIntervalMs, 1000),
    heartbeatIntervalMs: pickPositiveNumber(env.WECOM_HEARTBEAT_INTERVAL_MS ?? file.heartbeatIntervalMs, 30_000),
    requestTimeoutMs: pickPositiveNumber(env.WECOM_REQUEST_TIMEOUT_MS ?? file.requestTimeoutMs, 10_000),
    btwDefault: pickBoolean(rawBtwDefault, false),
  };
};
