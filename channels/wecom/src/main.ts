import { createWecomAdapter } from './adapter.ts';
import { loadWecomConfig } from './config.ts';
import { OpenCodeRpcClient } from './opencode-rpc.ts';
import { WeComWsClient, type WecomLogger } from './ws-client.ts';

const logger: WecomLogger = {
  info: (message) => console.log(`[wecom] ${message}`),
  warn: (message) => console.warn(`[wecom] ${message}`),
  error: (message) => console.error(`[wecom] ${message}`),
  debug: process.env.WECOM_DEBUG === '1' ? (message) => console.debug(`[wecom] ${message}`) : undefined,
};

const main = (): void => {
  const config = loadWecomConfig();
  logger.info(`starting adapter for bot ${config.botId.slice(0, 8)}… -> ${config.opencodeUrl}`);
  const client = new WeComWsClient({
    botId: config.botId,
    secret: config.secret,
    wsUrl: config.wsUrl,
    heartbeatIntervalMs: config.heartbeatIntervalMs,
    requestTimeoutMs: config.requestTimeoutMs,
    logger,
  });
  const rpc = new OpenCodeRpcClient({
    url: config.opencodeUrl,
    password: config.opencodePassword,
    directory: config.directory,
  });
  const adapter = createWecomAdapter({
    client,
    rpc,
    logger,
    pollIntervalMs: config.pollIntervalMs,
  });
  adapter.start();

  const shutdown = (): void => {
    logger.info('stopping adapter');
    adapter.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
};

try {
  main();
} catch (error) {
  console.error(`[wecom] failed to start: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
