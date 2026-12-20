import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type WecomConfig = {
  botId: string;
  secret: string;
  wsUrl: string;
  opencodeUrl: string;
  opencodePassword: string;
  directory: string | undefined;
  pollIntervalMs: number;
  heartbeatIntervalMs: number;
  requestTimeoutMs: number;
};

type RawConfig = {
  botId?: unknown;
  secret?: unknown;
  wsUrl?: unknown;
  opencodeUrl?: unknown;
  opencodePassword?: unknown;
  directory?: unknown;
  pollIntervalMs?: unknown;
  heartbeatIntervalMs?: unknown;
  requestTimeoutMs?: unknown;
};

const DEFAULT_WS_URL = 'wss://openws.work.weixin.qq.com';
const DEFAULT_OPENCODE_URL = 'http://127.0.0.1:4096';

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

export const loadWecomConfig = (env: NodeJS.ProcessEnv = process.env): WecomConfig => {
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
    heartbeatIntervalMs: pickPositiveNumber(env.WECOM_HEARTBEAT_INTERVAL_MS ?? file.heartbeatIntervalMs, 30_000),
    requestTimeoutMs: pickPositiveNumber(env.WECOM_REQUEST_TIMEOUT_MS ?? file.requestTimeoutMs, 10_000),
  };
};
