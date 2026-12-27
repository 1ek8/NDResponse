import 'dotenv/config';
import { buildApp } from './app.js';
import { loadConfig } from './config/env.js';
import { seedBrandConfigs } from './db/repositories.js';
import { startWorkers, type WorkerHandle } from './worker/index.js';

const config = loadConfig();
const app = buildApp({ config });
await seedBrandConfigs(app.services.pool);

let workers: WorkerHandle | null = null;
if (config.WORKER_ENABLED) {
  workers = startWorkers({
    pool: app.services.pool,
    config,
    orchestrator: app.services.orchestrator,
    limiter: app.services.limiter,
    logger: app.services.logger,
  });
  app.services.logger.info({}, 'background worker enabled');
}

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, 'shutting down');
  try {
    if (workers !== null) await workers.stop();
    await app.close();
    process.exit(0);
  } catch (error) {
    app.log.error({ err: error }, 'error during shutdown');
    process.exit(1);
  }
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});

try {
  await app.listen({ port: config.PORT, host: '0.0.0.0' });
} catch (error) {
  app.log.error({ err: error }, 'failed to start server');
  if (workers !== null) await workers.stop();
  await app.close();
  process.exit(1);
}
