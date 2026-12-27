import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

interface StaticFile {
  filePath: string;
  size: number;
  contentType: string;
  cacheControl: string;
}

function parsePathname(rawUrl: string): string | null {
  const queryIndex = rawUrl.indexOf('?');
  const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  try {
    const decoded = decodeURIComponent(rawPath);
    if (decoded.includes('\0') || decoded.includes('\\') || !decoded.startsWith('/')) return null;
    if (decoded.split('/').includes('..')) return null;
    return decoded;
  } catch {
    return null;
  }
}

async function statFile(filePath: string): Promise<{ size: number } | null> {
  try {
    const info = await stat(filePath);
    return info.isFile() ? { size: info.size } : null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

async function resolveFile(
  root: string,
  relativePath: string,
  cacheControl: string,
): Promise<StaticFile | null> {
  const filePath = path.resolve(root, relativePath);
  if (filePath !== root && !filePath.startsWith(`${root}${path.sep}`)) return null;
  const info = await statFile(filePath);
  if (info === null) return null;
  const contentType = CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
  return { filePath, size: info.size, contentType, cacheControl };
}

function sendFile(request: FastifyRequest, reply: FastifyReply, file: StaticFile): FastifyReply {
  reply
    .code(200)
    .header('content-type', file.contentType)
    .header('content-length', String(file.size))
    .header('cache-control', file.cacheControl);
  if (request.method === 'HEAD') return reply.send();
  return reply.send(createReadStream(file.filePath));
}

export function createWebNotFoundHandler(webDistDir: string | null) {
  const root = webDistDir === null ? null : path.resolve(webDistDir);

  return async function handleNotFound(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply> {
    const notFound = (): FastifyReply => reply.code(404).send({ error: 'Not Found' });

    const pathname = parsePathname(request.url);
    if (pathname === null) return notFound();

    const isApi = pathname === '/api' || pathname.startsWith('/api/');
    const isHealth = pathname === '/healthz';
    const isReadable = request.method === 'GET' || request.method === 'HEAD';
    if (isApi || isHealth || !isReadable || root === null) return notFound();

    const relativePath = pathname.replace(/^\/+/, '');
    if (relativePath.length > 0) {
      const cacheControl = relativePath.startsWith('assets/')
        ? 'public, max-age=31536000, immutable'
        : 'no-cache';
      const file = await resolveFile(root, relativePath, cacheControl);
      if (file !== null) return sendFile(request, reply, file);

      const isAssetPath = relativePath.startsWith('assets/');
      const isChatPath = pathname === '/c' || pathname.startsWith('/c/');
      const hasExtension = path.extname(relativePath).length > 0;
      if (isAssetPath || (hasExtension && !isChatPath)) return notFound();
    }

    const index = await resolveFile(root, 'index.html', 'no-cache');
    if (index === null) return notFound();
    return sendFile(request, reply, index);
  };
}
