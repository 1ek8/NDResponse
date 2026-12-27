import Fastify, { type FastifyInstance } from 'fastify';
import type { AppConfig } from './config/env.js';

declare module 'fastify' {
  interface FastifyInstance {
    config: AppConfig;
  }
}

export interface BuildAppOptions {
  config: AppConfig;
}

export function buildApp({ config }: BuildAppOptions): FastifyInstance {
  const app = Fastify({ logger: false });
  app.decorate('config', config);

  app.get('/healthz', async () => ({ status: 'ok' }));

  return app;
}
