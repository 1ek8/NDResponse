import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { LogController, type FastifyBaseLogger, type FastifyError } from 'fastify';
import type { Logger } from 'pino';
import type { AppConfig } from './config/env.js';
import { createAppContext, type AppContext } from './context.js';
import { createLogger } from './lib/logger.js';
import { createWebNotFoundHandler } from './lib/staticWeb.js';
import { registerChatRoutes } from './routes/chat.js';
import { registerConsoleRoutes } from './routes/consoleApi.js';
import { registerEvalHookRoutes } from './routes/evalHooks.js';
import type { ConversationOrchestrator } from './agent/orchestrator.js';
import type { LlmGateway } from './llm/gateway.js';
import type pg from 'pg';
import type { TmsFetch } from './tms/types.js';
import type { TmsRateLimiter } from './tms/limiter.js';

declare module 'fastify' {
  interface FastifyInstance {
    config: AppConfig;
    services: AppContext;
  }
}

export interface BuildAppOptions {
  config: AppConfig;
  logger?: Logger;
  webDistDir?: string | null;
  pool?: pg.Pool;
  orchestrator?: ConversationOrchestrator;
  llmGateway?: LlmGateway;
  limiter?: TmsRateLimiter;
  tmsFetch?: TmsFetch;
  clock?: () => Date;
}

function defaultWebDistDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', 'web', 'dist');
}

export function buildApp({ config, logger, webDistDir, ...contextOptions }: BuildAppOptions) {
  const log = logger ?? createLogger({ level: config.LOG_LEVEL });
  const resolvedWebDistDir = webDistDir === undefined ? defaultWebDistDir() : webDistDir;
  const app = Fastify({
    // Production runs behind Caddy on loopback; trust its X-Forwarded-For for per-client login rate limiting.
    trustProxy: true,
    loggerInstance: log as unknown as FastifyBaseLogger,
    logController: new LogController({
      disableRequestLogging: true,
      requestIdLogLabel: 'request_id',
    }),
    genReqId: () => randomUUID(),
  });

  const services = createAppContext({
    config,
    logger: log,
    ...(contextOptions.pool !== undefined ? { pool: contextOptions.pool } : {}),
    ...(contextOptions.orchestrator !== undefined ? { orchestrator: contextOptions.orchestrator } : {}),
    ...(contextOptions.llmGateway !== undefined ? { llmGateway: contextOptions.llmGateway } : {}),
    ...(contextOptions.limiter !== undefined ? { limiter: contextOptions.limiter } : {}),
    ...(contextOptions.tmsFetch !== undefined ? { tmsFetch: contextOptions.tmsFetch } : {}),
    ...(contextOptions.clock !== undefined ? { clock: contextOptions.clock } : {}),
  });

  app.decorate('config', config);
  app.decorate('services', services);

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });

  app.addHook('onResponse', async (request, reply) => {
    request.log.info(
      {
        method: request.method,
        route: request.routeOptions?.url ?? 'unmatched',
        status: reply.statusCode,
        latency_ms: Math.round(reply.elapsedTime),
      },
      'request completed',
    );
  });

  app.addHook('onClose', async () => {
    if (services.ownsPool) {
      await services.pool.end();
    }
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const statusCode =
      typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode <= 599
        ? error.statusCode
        : 500;

    request.log.error(
      {
        method: request.method,
        route: request.routeOptions?.url ?? 'unmatched',
        status: statusCode,
        err: { name: error.name, message: error.message, stack: error.stack },
      },
      'request failed',
    );

    if (statusCode >= 500) {
      return reply.status(statusCode).send({ error: 'Internal Server Error' });
    }
    // Avoid echoing parser internals for malformed JSON / body errors.
    if (error.code !== undefined && error.code.startsWith('FST_ERR_CTP')) {
      return reply.status(statusCode).send({ error: error.message });
    }
    return reply.status(statusCode).send({ error: error.message });
  });

  app.get('/healthz', async () => ({ status: 'ok' }));

  registerEvalHookRoutes(app, services);
  registerChatRoutes(app, services);
  registerConsoleRoutes(app, services);

  app.setNotFoundHandler(createWebNotFoundHandler(resolvedWebDistDir));

  return app;
}
