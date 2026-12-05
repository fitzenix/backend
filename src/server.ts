import http from 'node:http';
import { createApp } from './app';
import { connectDB } from './config/db';
import { initSocket } from './realtime/socket';
import { startScheduler } from './jobs/scheduler';
import { env, assertProductionEnv } from './config/env';
import { logger } from './config/logger';

async function bootstrap(): Promise<void> {
  const { warnings } = assertProductionEnv();
  warnings.forEach((w) => logger.warn(w));

  const app = createApp();
  const server = http.createServer(app);

  initSocket(server);

  // Bind the port first so the platform proxy / app wake-up ping (`/health`) is
  // answered immediately on a cold start. Requests that need Mongo are buffered
  // by mongoose (bufferTimeoutMS) until the connection below is ready.
  await new Promise<void>((resolve) => {
    server.listen(env.port, () => {
      logger.info(`Fitzenix API listening on :${env.port} (${env.nodeEnv})`);
      if (!env.isProd) logger.info(`Docs at http://localhost:${env.port}/api/docs`);
      resolve();
    });
  });

  await connectDB();
  startScheduler();

  const shutdown = (signal: NodeJS.Signals): void => {
    logger.info(`${signal} received, shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => logger.error({ reason }, 'unhandledRejection'));
  process.on('uncaughtException', (err) => {
    logger.error({ err }, 'uncaughtException');
    process.exit(1);
  });
}

bootstrap().catch((err) => {
  logger.error({ err }, 'Failed to start server');
  process.exit(1);
});
