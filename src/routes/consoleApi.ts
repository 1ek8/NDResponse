import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import {
  CONFIGURABLE_ACTIONS,
  GREETING_STYLES,
  POLICY_ONLY_ACTIONS,
  SAFETY_FLOOR,
  SUPPORTED_LANGUAGES,
  TONES,
} from '../config/brands.js';
import {
  ConversationNotFoundError,
  ConversationValidationError,
} from '../agent/orchestrator.js';
import type { AppContext } from '../context.js';
import { computeTenantMetrics } from '../console/metrics.js';
import {
  getConsoleConversationDetail,
  listConsoleConversations,
  listTenants,
  listTimelineForConversation,
  listTimelineForShipment,
} from '../console/queries.js';
import {
  createOpsSession,
  getValidOpsSession,
  OPS_SESSION_COOKIE,
  OPS_SESSION_TTL_MS,
  parseCookieHeader,
  revokeOpsSession,
  safeEqualStrings,
  serializeSessionCookie,
  signSessionId,
  verifySignedSessionCookie,
  type OpsSession,
} from '../console/session.js';
import { hashTenantKey, listBrandConfigs, updateBrandConfig } from '../db/repositories.js';

const loginBodySchema = z.object({ password: z.string().min(1).max(256) });
const operatorMessageSchema = z.object({ text: z.string().min(1).max(4000) });
const brandUpdateSchema = z
  .object({
    tone: z.enum(TONES).optional(),
    allowed_actions: z.array(z.enum(CONFIGURABLE_ACTIONS)).min(0).optional(),
    languages: z.array(z.enum(SUPPORTED_LANGUAGES)).min(1).optional(),
    greeting_style: z.enum(GREETING_STYLES).optional(),
  })
  .strict();

const KEY_HASH_PATTERN = /^[0-9a-f]{64}$/;
const SORT_VALUES = ['newest', 'oldest', 'updated'] as const;
type SortValue = (typeof SORT_VALUES)[number];

interface AuthResult {
  session: OpsSession;
  sessionId: string;
}

function jsonError(reply: FastifyReply, status: number, error: string, extraHeaders: Record<string, string> = {}) {
  for (const [name, value] of Object.entries(extraHeaders)) reply.header(name, value);
  return reply.status(status).send({ error });
}

async function readAuth(ctx: AppContext, request: FastifyRequest): Promise<AuthResult | null> {
  const cookies = parseCookieHeader(request.headers.cookie);
  const signed = cookies[OPS_SESSION_COOKIE];
  if (signed === undefined || signed.length === 0) return null;
  const sessionId = verifySignedSessionCookie(signed, ctx.config.OPS_SESSION_SECRET);
  if (sessionId === null) return null;
  const session = await getValidOpsSession(ctx.pool, sessionId, ctx.clock());
  if (session === null) return null;
  return { session, sessionId };
}

async function authenticate(
  ctx: AppContext,
  request: FastifyRequest,
  reply: FastifyReply,
  options: { csrf?: boolean } = {},
): Promise<AuthResult | null> {
  const auth = await readAuth(ctx, request);
  if (auth === null) {
    jsonError(reply, 401, 'Authentication required');
    return null;
  }
  if (options.csrf === true) {
    const token = request.headers['x-csrf-token'];
    if (typeof token !== 'string' || !safeEqualStrings(token, auth.session.csrfToken)) {
      jsonError(reply, 403, 'Invalid CSRF token');
      return null;
    }
  }
  return auth;
}

function resolveTenant(
  ctx: AppContext,
  request: FastifyRequest,
  reply: FastifyReply,
  demoKeyHash: string | null,
): { keyHash: string; source: 'demo' | 'explicit' } | null {
  const query = (request.query ?? {}) as Record<string, unknown>;
  const rawTenant = query.tenant;
  if (rawTenant !== undefined && rawTenant !== '') {
    if (typeof rawTenant !== 'string' || !KEY_HASH_PATTERN.test(rawTenant)) {
      jsonError(reply, 400, 'tenant must be a 64-character lowercase hex key hash');
      return null;
    }
    return { keyHash: rawTenant, source: rawTenant === demoKeyHash ? 'demo' : 'explicit' };
  }
  if (demoKeyHash !== null) return { keyHash: demoKeyHash, source: 'demo' };
  jsonError(reply, 400, 'Explicit tenant filter is required when TMS_DEMO_KEY is not configured');
  return null;
}

function optionalQueryString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function parsePositiveInt(value: unknown, fallback: number, min: number, max: number): number | null {
  if (value === undefined || value === '') return fallback;
  if (typeof value !== 'string') return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

/**
 * Ops console API. Session cookie is HMAC-signed, HttpOnly + Secure + SameSite=Lax;
 * login is rate-limited; every state-changing route requires the per-session CSRF token;
 * every tenant-owned query is filtered by key_hash (demo tenant by default or explicit).
 */
export function registerConsoleRoutes(app: FastifyInstance, ctx: AppContext): void {
  const demoKeyHash = ctx.config.TMS_DEMO_KEY !== undefined ? hashTenantKey(ctx.config.TMS_DEMO_KEY) : null;

  app.post('/api/console/login', { bodyLimit: 4 * 1024 }, async (request, reply) => {
    const limit = ctx.loginRateLimiter.check(`login:${request.ip}`);
    if (!limit.allowed) {
      reply.header('retry-after', String(limit.retryAfterSeconds ?? 60));
      return jsonError(reply, 429, 'Too many login attempts; try again later');
    }
    const parsed = loginBodySchema.safeParse(request.body);
    if (!parsed.success) return jsonError(reply, 422, 'Password is required');
    if (!safeEqualStrings(parsed.data.password, ctx.config.OPS_PASSWORD)) {
      ctx.logger.warn({ ip_hash: hashTenantKey(request.ip).slice(0, 12) }, 'console login rejected');
      return jsonError(reply, 401, 'Invalid password');
    }
    const session = await createOpsSession(ctx.pool, ctx.clock(), OPS_SESSION_TTL_MS);
    const signed = signSessionId(session.id, ctx.config.OPS_SESSION_SECRET);
    reply.header('set-cookie', serializeSessionCookie(signed, Math.floor(OPS_SESSION_TTL_MS / 1000)));
    return reply.status(200).send({
      authenticated: true,
      csrf_token: session.csrfToken,
      expires_at: session.expiresAt.toISOString(),
    });
  });

  app.post('/api/console/logout', async (request, reply) => {
    const auth = await authenticate(ctx, request, reply, { csrf: true });
    if (auth === null) return reply;
    await revokeOpsSession(ctx.pool, auth.sessionId, ctx.clock());
    reply.header('set-cookie', serializeSessionCookie('', 0));
    return reply.status(200).send({ ok: true });
  });

  app.get('/api/console/session', async (request, reply) => {
    const auth = await readAuth(ctx, request);
    if (auth === null) {
      return reply.status(401).send({ authenticated: false, error: 'Authentication required' });
    }
    return reply.status(200).send({
      authenticated: true,
      csrf_token: auth.session.csrfToken,
      expires_at: auth.session.expiresAt.toISOString(),
      demo_key_hash: demoKeyHash,
      demo_configured: demoKeyHash !== null,
    });
  });

  app.get('/api/console/tenants', async (request, reply) => {
    const auth = await authenticate(ctx, request, reply);
    if (auth === null) return reply;
    const tenants = await listTenants(ctx.pool);
    return reply.status(200).send({ tenants, demo_key_hash: demoKeyHash });
  });

  app.get('/api/console/metrics', async (request, reply) => {
    const auth = await authenticate(ctx, request, reply);
    if (auth === null) return reply;
    const tenant = resolveTenant(ctx, request, reply, demoKeyHash);
    if (tenant === null) return reply;
    const metrics = await computeTenantMetrics(ctx.pool, tenant.keyHash, ctx.config, ctx.clock());
    return reply.status(200).send({
      ...metrics,
      tenant: {
        key_hash: tenant.keyHash,
        key_hash_prefix: tenant.keyHash.slice(0, 12),
        source: tenant.source,
      },
      metrics,
    });
  });

  app.get('/api/console/conversations', async (request, reply) => {
    const auth = await authenticate(ctx, request, reply);
    if (auth === null) return reply;
    const tenant = resolveTenant(ctx, request, reply, demoKeyHash);
    if (tenant === null) return reply;
    const query = (request.query ?? {}) as Record<string, unknown>;
    const page = parsePositiveInt(query.page, 1, 1, 100_000);
    const pageSize = parsePositiveInt(query.page_size, 20, 1, 100);
    if (page === null || pageSize === null) {
      return jsonError(reply, 400, 'page must be >= 1 and page_size must be between 1 and 100');
    }
    const sortRaw = optionalQueryString(query.sort) ?? 'newest';
    if (!(SORT_VALUES as readonly string[]).includes(sortRaw)) {
      return jsonError(reply, 400, 'sort must be newest, oldest or updated');
    }
    const needsHumanRaw = optionalQueryString(query.needs_human);
    const result = await listConsoleConversations(ctx.pool, {
      keyHash: tenant.keyHash,
      reason: optionalQueryString(query.reason),
      status: optionalQueryString(query.status),
      outcome: optionalQueryString(query.outcome),
      language: optionalQueryString(query.language),
      brand: optionalQueryString(query.brand),
      mode: optionalQueryString(query.mode),
      needsHuman: needsHumanRaw === 'true' || needsHumanRaw === '1',
      awb: optionalQueryString(query.awb),
      page,
      pageSize,
      sort: sortRaw as SortValue,
    });
    return reply.status(200).send({
      ...result,
      conversations: result.items,
      tenant: {
        key_hash: tenant.keyHash,
        key_hash_prefix: tenant.keyHash.slice(0, 12),
        source: tenant.source,
      },
    });
  });

  app.get<{ Params: { id: string } }>('/api/console/conversations/:id', async (request, reply) => {
    const auth = await authenticate(ctx, request, reply);
    if (auth === null) return reply;
    const tenant = resolveTenant(ctx, request, reply, demoKeyHash);
    if (tenant === null) return reply;
    const detail = await getConsoleConversationDetail(ctx.pool, tenant.keyHash, request.params.id);
    if (detail === null) return jsonError(reply, 404, 'Conversation not found');
    return reply.status(200).send({
      ...detail,
      tenant: {
        key_hash: tenant.keyHash,
        key_hash_prefix: tenant.keyHash.slice(0, 12),
        source: tenant.source,
      },
    });
  });

  app.get<{ Params: { id: string } }>('/api/console/conversations/:id/timeline', async (request, reply) => {
    const auth = await authenticate(ctx, request, reply);
    if (auth === null) return reply;
    const tenant = resolveTenant(ctx, request, reply, demoKeyHash);
    if (tenant === null) return reply;
    const events = await listTimelineForConversation(ctx.pool, tenant.keyHash, request.params.id);
    if (events === null) return jsonError(reply, 404, 'Conversation not found');
    return reply.status(200).send({ events, conversation_id: request.params.id });
  });

  app.get('/api/console/timeline', async (request, reply) => {
    const auth = await authenticate(ctx, request, reply);
    if (auth === null) return reply;
    const tenant = resolveTenant(ctx, request, reply, demoKeyHash);
    if (tenant === null) return reply;
    const query = (request.query ?? {}) as Record<string, unknown>;
    const awb = optionalQueryString(query.awb);
    if (awb === undefined) return jsonError(reply, 400, 'awb query parameter is required');
    const events = await listTimelineForShipment(ctx.pool, tenant.keyHash, awb);
    return reply.status(200).send({ events, awb });
  });

  app.post<{ Params: { id: string } }>('/api/console/conversations/:id/takeover', async (request, reply) => {
    const auth = await authenticate(ctx, request, reply, { csrf: true });
    if (auth === null) return reply;
    const tenant = resolveTenant(ctx, request, reply, demoKeyHash);
    if (tenant === null) return reply;
    const detail = await getConsoleConversationDetail(ctx.pool, tenant.keyHash, request.params.id);
    if (detail === null) return jsonError(reply, 404, 'Conversation not found');
    try {
      const updated = await ctx.orchestrator.takeOver(request.params.id, 'ops');
      return reply.status(200).send({ conversation: updated });
    } catch (error) {
      if (error instanceof ConversationNotFoundError) return jsonError(reply, 404, 'Conversation not found');
      throw error;
    }
  });

  app.post<{ Params: { id: string } }>('/api/console/conversations/:id/resume', async (request, reply) => {
    const auth = await authenticate(ctx, request, reply, { csrf: true });
    if (auth === null) return reply;
    const tenant = resolveTenant(ctx, request, reply, demoKeyHash);
    if (tenant === null) return reply;
    const detail = await getConsoleConversationDetail(ctx.pool, tenant.keyHash, request.params.id);
    if (detail === null) return jsonError(reply, 404, 'Conversation not found');
    try {
      const updated = await ctx.orchestrator.resume(request.params.id, 'ops');
      return reply.status(200).send({ conversation: updated });
    } catch (error) {
      if (error instanceof ConversationNotFoundError) return jsonError(reply, 404, 'Conversation not found');
      throw error;
    }
  });

  app.post<{ Params: { id: string } }>(
    '/api/console/conversations/:id/messages',
    { bodyLimit: 16 * 1024 },
    async (request, reply) => {
      const auth = await authenticate(ctx, request, reply, { csrf: true });
      if (auth === null) return reply;
      const tenant = resolveTenant(ctx, request, reply, demoKeyHash);
      if (tenant === null) return reply;
      const detail = await getConsoleConversationDetail(ctx.pool, tenant.keyHash, request.params.id);
      if (detail === null) return jsonError(reply, 404, 'Conversation not found');
      const parsed = operatorMessageSchema.safeParse(request.body);
      if (!parsed.success) return jsonError(reply, 422, 'Message text is required');
      if (detail.conversation.status === 'opted_out') {
        return jsonError(reply, 409, 'Customer opted out; operator messages are disabled');
      }
      try {
        const message = await ctx.orchestrator.sendOperatorMessage(request.params.id, parsed.data.text);
        return reply.status(200).send({
          message: {
            id: message.id,
            sender: message.sender,
            direction: message.direction,
            text: message.textRaw,
            created_at: message.createdAt.toISOString(),
          },
        });
      } catch (error) {
        if (error instanceof ConversationNotFoundError) return jsonError(reply, 404, 'Conversation not found');
        if (error instanceof ConversationValidationError) return jsonError(reply, 422, 'Invalid message text');
        throw error;
      }
    },
  );

  app.get('/api/console/brands', async (request, reply) => {
    const auth = await authenticate(ctx, request, reply);
    if (auth === null) return reply;
    const brands = await listBrandConfigs(ctx.pool);
    return reply.status(200).send({
      brands,
      tones: TONES,
      configurable_actions: CONFIGURABLE_ACTIONS,
      policy_only_actions: POLICY_ONLY_ACTIONS,
      languages: SUPPORTED_LANGUAGES,
      greeting_styles: GREETING_STYLES,
      safety_floor: SAFETY_FLOOR,
    });
  });

  app.put<{ Params: { brand: string } }>('/api/console/brands/:brand', async (request, reply) => {
    const auth = await authenticate(ctx, request, reply, { csrf: true });
    if (auth === null) return reply;
    const brandParam = request.params.brand;
    if (typeof brandParam !== 'string' || brandParam.trim().length === 0 || brandParam.length > 100) {
      return jsonError(reply, 404, 'Brand not found');
    }
    const existing = await ctx.pool.query<{ brand: string }>(
      'SELECT brand FROM brand_configs WHERE lower(brand) = lower($1)',
      [brandParam],
    );
    const brand = existing.rows[0]?.brand;
    if (brand === undefined) return jsonError(reply, 404, 'Brand not found');
    const parsed = brandUpdateSchema.safeParse(request.body);
    if (!parsed.success) {
      return jsonError(reply, 422, 'Invalid brand config: only tone, allowed_actions, languages and greeting_style can be changed');
    }
    if (Object.keys(parsed.data).length === 0) {
      return jsonError(reply, 422, 'No brand config fields supplied');
    }
    // Start from the current config so partial updates preserve other fields. The schema
    // merges over the existing values and re-validates the whole record (strict).
    const current = (await listBrandConfigs(ctx.pool)).find((config) => config.brand === brand);
    if (current === undefined) return jsonError(reply, 404, 'Brand not found');
    const merged = {
      tone: parsed.data.tone ?? current.tone,
      allowed_actions: parsed.data.allowed_actions ?? current.allowed_actions,
      languages: parsed.data.languages ?? current.languages,
      greeting_style: parsed.data.greeting_style ?? current.greeting_style,
    };
    try {
      const updated = await updateBrandConfig(ctx.pool, brand, merged);
      return reply.status(200).send({ brand: updated });
    } catch (error) {
      if (error instanceof ZodError) {
        return jsonError(reply, 422, 'Invalid brand config');
      }
      throw error;
    }
  });
}
