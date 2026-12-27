import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { testConfig } from './helpers/env.js';
import { createTestLogger } from './helpers/logs.js';

const INDEX_HTML = '<!doctype html><html><body><div id="root">NDResponse test shell</div></body></html>';

describe('static web serving and SPA fallback', () => {
  let webDistDir: string;
  let app: ReturnType<typeof buildApp>;

  beforeAll(async () => {
    webDistDir = await mkdtemp(path.join(os.tmpdir(), 'ndresponse-web-'));
    await mkdir(path.join(webDistDir, 'assets'), { recursive: true });
    await writeFile(path.join(webDistDir, 'index.html'), INDEX_HTML, 'utf8');
    await writeFile(path.join(webDistDir, 'assets', 'app-abc123.js'), 'console.log("asset");', 'utf8');
    await writeFile(path.join(webDistDir, 'assets', 'app-abc123.css'), 'body { color: black; }', 'utf8');
    await writeFile(path.join(webDistDir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');
  });

  afterAll(async () => {
    await rm(webDistDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    app = buildApp({
      config: testConfig(),
      logger: createTestLogger('silent').logger,
      webDistDir,
    });
  });

  afterEach(async () => {
    await app.close();
  });

  it('serves index.html at /', async () => {
    const response = await app.inject({ method: 'GET', url: '/' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(response.headers['cache-control']).toBe('no-cache');
    expect(response.body).toContain('NDResponse test shell');
  });

  it('serves hashed assets with the right content type and immutable caching', async () => {
    const js = await app.inject({ method: 'GET', url: '/assets/app-abc123.js' });
    expect(js.statusCode).toBe(200);
    expect(js.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(js.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(js.body).toBe('console.log("asset");');

    const css = await app.inject({ method: 'GET', url: '/assets/app-abc123.css' });
    expect(css.statusCode).toBe(200);
    expect(css.headers['content-type']).toBe('text/css; charset=utf-8');
    expect(css.body).toBe('body { color: black; }');

    const svg = await app.inject({ method: 'GET', url: '/favicon.svg' });
    expect(svg.statusCode).toBe(200);
    expect(svg.headers['content-type']).toBe('image/svg+xml');
  });

  it('falls back to index.html for chat and console SPA routes, including dotted chat tokens', async () => {
    for (const url of [
      '/c/demo-token',
      '/c/demo.token',
      '/c',
      '/conversations/123',
      '/settings/brands?tab=actions',
    ]) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode, url).toBe(200);
      expect(response.headers['content-type'], url).toBe('text/html; charset=utf-8');
      expect(response.body, url).toContain('NDResponse test shell');
    }
  });

  it('never lets the SPA fallback swallow /healthz', async () => {
    const get = await app.inject({ method: 'GET', url: '/healthz' });
    expect(get.statusCode).toBe(200);
    expect(get.json()).toEqual({ status: 'ok' });

    const post = await app.inject({ method: 'POST', url: '/healthz' });
    expect(post.statusCode).toBe(404);
    expect(post.headers['content-type']).toContain('application/json');
    expect(post.json()).toEqual({ error: 'Not Found' });
    expect(post.body).not.toContain('NDResponse test shell');
  });

  it('never lets the SPA fallback swallow /api/* routes', async () => {
    const get = await app.inject({ method: 'GET', url: '/api/unknown' });
    expect(get.statusCode).toBe(404);
    expect(get.headers['content-type']).toContain('application/json');
    expect(get.json()).toEqual({ error: 'Not Found' });
    expect(get.body).not.toContain('NDResponse test shell');

    const post = await app.inject({
      method: 'POST',
      url: '/api/eval/conversations',
      payload: { awb: 'TESTAWB', tms_api_key: 'should-not-be-echoed' },
    });
    expect(post.statusCode).toBe(404);
    expect(post.headers['content-type']).toContain('application/json');
    expect(post.json()).toEqual({ error: 'Not Found' });
    expect(post.body).not.toContain('NDResponse test shell');
    expect(post.body).not.toContain('should-not-be-echoed');

    const bareApi = await app.inject({ method: 'GET', url: '/api' });
    expect(bareApi.statusCode).toBe(404);
    expect(bareApi.json()).toEqual({ error: 'Not Found' });
  });

  it('returns JSON 404 for missing assets and unsupported methods', async () => {
    const missingAsset = await app.inject({ method: 'GET', url: '/assets/missing.js' });
    expect(missingAsset.statusCode).toBe(404);
    expect(missingAsset.json()).toEqual({ error: 'Not Found' });

    const missingFavicon = await app.inject({ method: 'GET', url: '/favicon.ico' });
    expect(missingFavicon.statusCode).toBe(404);
    expect(missingFavicon.json()).toEqual({ error: 'Not Found' });

    const postPage = await app.inject({ method: 'POST', url: '/c/demo-token' });
    expect(postPage.statusCode).toBe(404);
    expect(postPage.json()).toEqual({ error: 'Not Found' });
  });

  it('blocks path traversal attempts and never serves files outside web/dist', async () => {
    for (const url of [
      '/assets/../../package.json',
      '/assets/%2e%2e/%2e%2e/package.json',
      '/..%2f..%2fpackage.json',
      '/%2e%2e/%2e%2e/%2e%2e/etc/passwd',
      '/assets/%00app.js',
    ]) {
      const response = await app.inject({ method: 'GET', url });
      // Fastify can normalize encoded dot segments before routing; a normalized path may
      // hit SPA fallback, but it must never return file contents from outside web/dist.
      const isSafeResponse =
        response.statusCode === 404 ||
        (response.statusCode === 200 && response.body.includes('NDResponse test shell'));
      expect(isSafeResponse, url).toBe(true);
      expect(response.body, url).not.toContain('"name": "ndresponse"');
      expect(response.body, url).not.toContain('root:');
    }
  });

  it('serves HEAD for index and assets without a body', async () => {
    const indexHead = await app.inject({ method: 'HEAD', url: '/' });
    expect(indexHead.statusCode).toBe(200);
    expect(indexHead.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(indexHead.body).toBe('');

    const assetHead = await app.inject({ method: 'HEAD', url: '/assets/app-abc123.js' });
    expect(assetHead.statusCode).toBe(200);
    expect(assetHead.headers['content-length']).toBe(String('console.log("asset");'.length));
    expect(assetHead.body).toBe('');
  });

  it('returns JSON 404 instead of crashing when static serving is disabled or index is missing', async () => {
    const disabled = buildApp({
      config: testConfig(),
      logger: createTestLogger('silent').logger,
      webDistDir: null,
    });
    try {
      const response = await disabled.inject({ method: 'GET', url: '/' });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: 'Not Found' });
    } finally {
      await disabled.close();
    }

    const emptyDir = await mkdtemp(path.join(os.tmpdir(), 'ndresponse-web-empty-'));
    const emptyApp = buildApp({
      config: testConfig(),
      logger: createTestLogger('silent').logger,
      webDistDir: emptyDir,
    });
    try {
      const response = await emptyApp.inject({ method: 'GET', url: '/c/demo-token' });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({ error: 'Not Found' });
    } finally {
      await emptyApp.close();
      await rm(emptyDir, { recursive: true, force: true });
    }
  });
});
