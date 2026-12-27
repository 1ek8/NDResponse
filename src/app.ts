import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { LogController, type FastifyError } from 'fastify';
import type { Logger } from 'pino';
import type { AppConfig } from './config/env.js';
import { createLogger } from './lib/logger.js';
import { createWebNotFoundHandler } from './lib/staticWeb.js';

declare module 'fastify' {
  interface FastifyInstance {
    config: AppConfig;
  }
}

export interface BuildAppOptions {
  config: AppConfig;
  logger?: Logger;
  webDistDir?: string | null;
}

function defaultWebDistDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', 'web', 'dist');
}

export function buildApp({ config, logger, webDistDir }: BuildAppOptions) {
  const log = logger ?? createLogger({ level: config.LOG_LEVEL });
  const resolvedWebDistDir = webDistDir === undefined ? defaultWebDistDir() : webDistDir;
  const app = Fastify({
    loggerInstance: log,
    logController: new LogController({
      disableRequestLogging: true,
      requestIdLogLabel: 'request_id',
    }),
    genReqId: () => randomUUID(),
  });
  app.decorate('config', config);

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
    return reply.status(statusCode).send({ error: error.message });
  });

  app.get('/healthz', async () => ({ status: 'ok' }));

  app.setNotFoundHandler(createWebNotFoundHandler(resolvedWebDistDir));

  return app;
}
