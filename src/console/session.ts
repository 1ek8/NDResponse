import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';

export const OPS_SESSION_COOKIE = 'ndr_ops_session';
export const OPS_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export interface OpsSession {
  id: string;
  csrfToken: string;
  expiresAt: Date;
}

interface OpsSessionRow {
  id: string;
  csrf_token: string | null;
  expires_at: Date;
  revoked_at: Date | null;
}

export function safeEqualStrings(a: string, b: string): boolean {
  // Hash both values first so timingSafeEqual receives equal-length buffers without leaking length.
  const left = createHmac('sha256', 'ndr-compare').update(a, 'utf8').digest();
  const right = createHmac('sha256', 'ndr-compare').update(b, 'utf8').digest();
  return timingSafeEqual(left, right);
}

export function signSessionId(sessionId: string, secret: string): string {
  const signature = createHmac('sha256', secret).update(sessionId, 'utf8').digest('base64url');
  return `${sessionId}.${signature}`;
}

export function verifySignedSessionCookie(value: string, secret: string): string | null {
  const separator = value.lastIndexOf('.');
  if (separator <= 0 || separator === value.length - 1) return null;
  const sessionId = value.slice(0, separator);
  const provided = value.slice(separator + 1);
  const expected = createHmac('sha256', secret).update(sessionId, 'utf8').digest('base64url');
  if (provided.length !== expected.length) return null;
  const left = Buffer.from(provided, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  if (left.length !== right.length || !timingSafeEqual(left, right)) return null;
  return sessionId;
}

export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (header === undefined) return cookies;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name.length > 0) cookies[name] = decodeURIComponent(value);
  }
  return cookies;
}

export function serializeSessionCookie(signedValue: string, maxAgeSeconds: number): string {
  return `${OPS_SESSION_COOKIE}=${encodeURIComponent(signedValue)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

export async function createOpsSession(
  db: pg.Pool,
  now: Date,
  ttlMs: number = OPS_SESSION_TTL_MS,
): Promise<OpsSession> {
  const id = randomBytes(32).toString('base64url');
  const csrfToken = randomBytes(32).toString('base64url');
  const expiresAt = new Date(now.getTime() + ttlMs);
  await db.query(
    'INSERT INTO ops_sessions (id, csrf_token, created_at, expires_at) VALUES ($1, $2, $3, $4)',
    [id, csrfToken, now, expiresAt],
  );
  // Opportunistic cleanup of long-expired sessions.
  await db.query('DELETE FROM ops_sessions WHERE expires_at < $1', [new Date(now.getTime() - 24 * 60 * 60 * 1000)]);
  return { id, csrfToken, expiresAt };
}

export async function getValidOpsSession(
  db: pg.Pool,
  sessionId: string,
  now: Date,
): Promise<OpsSession | null> {
  const result = await db.query<OpsSessionRow>(
    'SELECT id, csrf_token, expires_at, revoked_at FROM ops_sessions WHERE id = $1',
    [sessionId],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  if (row.revoked_at !== null) return null;
  if (row.expires_at.getTime() <= now.getTime()) return null;
  if (row.csrf_token === null || row.csrf_token.length === 0) return null;
  return { id: row.id, csrfToken: row.csrf_token, expiresAt: row.expires_at };
}

export async function revokeOpsSession(db: pg.Pool, sessionId: string, now: Date): Promise<void> {
  await db.query('UPDATE ops_sessions SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL', [sessionId, now]);
}
