import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  ConversationCapacityError,
  ConversationDataError,
  ConversationNotFoundError,
  ConversationValidationError,
} from '../agent/orchestrator.js';
import type { AppContext } from '../context.js';
import { keyHashPrefix } from '../db/repositories.js';
import { hashTenantKey } from '../db/repositories.js';
import {
  TmsAuthError,
  TmsAuthMissingError,
  TmsError,
  TmsNotFoundError,
  TmsRateLimitError,
  TmsValidationError,
} from '../tms/errors.js';

const startBodySchema = z.object({
  awb: z.string().trim().min(1).max(128),
  tms_api_key: z.string().trim().min(1).max(512),
});

const messageBodySchema = z.object({
  text: z.string().min(1).max(4000),
});

function jsonError(reply: FastifyReply, status: number, error: string, extraHeaders: Record<string, string> = {}) {
  for (const [name, value] of Object.entries(extraHeaders)) reply.header(name, value);
  return reply.status(status).send({ error });
}

function enforceRateLimit(
  ctx: AppContext,
  bucketKey: string,
  reply: FastifyReply,
): boolean {
  const result = ctx.hookRateLimiter.check(bucketKey);
  if (result.allowed) return true;
  reply.header('retry-after', String(result.retryAfterSeconds ?? 60));
  void reply.status(429).send({ error: 'Rate limit exceeded' });
  return false;
}

function mapStartError(error: unknown): { status: number; error: string; headers?: Record<string, string> } {
  if (error instanceof ConversationCapacityError) {
    return { status: 429, error: 'Active conversation limit reached for this key' };
  }
  if (error instanceof TmsAuthError || error instanceof TmsAuthMissingError) {
    return { status: 401, error: 'TMS key was rejected' };
  }
  if (error instanceof TmsNotFoundError) {
    return { status: 404, error: 'Unknown AWB' };
  }
  if (error instanceof TmsValidationError) {
    return { status: 422, error: 'Invalid TMS request' };
  }
  if (error instanceof TmsRateLimitError) {
    const seconds = error.retryAfterMs !== undefined ? Math.max(1, Math.ceil(error.retryAfterMs / 1000)) : 5;
    return { status: 429, error: 'TMS rate limit reached; retry later', headers: { 'retry-after': String(seconds) } };
  }
  if (error instanceof TmsError) {
    return { status: 503, error: 'TMS is temporarily unavailable' };
  }
  return { status: 500, error: 'Internal Server Error' };
}

/**
 * Env-gated synchronous eval hooks (exact contract §5). Off by default: returns 404
 * exactly like an unknown route so the endpoints do not exist for public callers.
 */
export function registerEvalHookRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { config } = ctx;
  const envGate = async (_request: unknown, reply: FastifyReply) => {
    if (!config.EVAL_HOOKS_ENABLED) {
      return reply.status(404).send({ error: 'Not Found' });
    }
    return undefined;
  };

  app.post(
    '/api/eval/conversations',
    {
      preHandler: envGate,
      bodyLimit: config.HOOK_MAX_BODY_KB * 1024,
    },
    async (request, reply) => {
      const rawBody = request.body;
      const parsed = startBodySchema.safeParse(rawBody);
      const rawKey =
        rawBody !== null && typeof rawBody === 'object' && typeof (rawBody as { tms_api_key?: unknown }).tms_api_key === 'string'
          ? (rawBody as { tms_api_key: string }).tms_api_key.trim()
          : '';
      const rateKey = rawKey.length > 0 ? `hook1:${hashTenantKey(rawKey)}` : `hook1:ip:${request.ip}`;
      if (!enforceRateLimit(ctx, rateKey, reply)) return reply;
      if (!parsed.success) {
        return jsonError(reply, 422, 'Request body must include awb and tms_api_key');
      }

      try {
        const result = await ctx.orchestrator.startConversationFromTms({
          rawTmsKey: parsed.data.tms_api_key,
          awb: parsed.data.awb,
          startedVia: 'eval_hook',
        });
        ctx.logger.info(
          {
            conversation_id: result.conversationId,
            key_hash_prefix: keyHashPrefix(hashTenantKey(parsed.data.tms_api_key)),
            created: result.created,
          },
          'eval hook 1 handled',
        );
        return reply.status(200).send({
          conversation_id: result.conversationId,
          messages: result.messages,
        });
      } catch (error) {
        const mapped = mapStartError(error);
        if (mapped.status >= 500) {
          ctx.logger.error({ err: { name: (error as Error).name }, error_code: error instanceof TmsError ? error.code : 'UNKNOWN' }, 'eval hook 1 failed');
        }
        return jsonError(reply, mapped.status, mapped.error, mapped.headers ?? {});
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/eval/conversations/:id/messages',
    {
      preHandler: envGate,
      bodyLimit: config.HOOK_MAX_BODY_KB * 1024,
    },
    async (request, reply) => {
      const id = typeof request.params.id === 'string' ? request.params.id : '';
      if (id.trim().length === 0 || id.length > 128) {
        return jsonError(reply, 404, 'Conversation not found');
      }
      if (!enforceRateLimit(ctx, `hook2:${id}`, reply)) return reply;

      if (ctx.llmGateway?.isSpendCapReached() === true) {
        return jsonError(reply, 429, 'LLM spend cap reached');
      }

      const parsed = messageBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return jsonError(reply, 422, 'Request body must include a non-empty text message');
      }

      try {
        const result = await ctx.orchestrator.handleCustomerMessage(id, parsed.data.text);
        return reply.status(200).send({ messages: result.messages });
      } catch (error) {
        if (error instanceof ConversationNotFoundError) {
          return jsonError(reply, 404, 'Conversation not found');
        }
        if (error instanceof ConversationValidationError) {
          return jsonError(reply, 422, 'Invalid message text');
        }
        if (error instanceof ConversationCapacityError) {
          return jsonError(reply, 429, 'Active conversation limit reached');
        }
        if (error instanceof TmsValidationError) {
          return jsonError(reply, 422, 'Invalid request');
        }
        if (error instanceof ConversationDataError) {
          ctx.logger.error({ conversation_id: id, error_code: 'CONVERSATION_DATA' }, 'eval hook 2 data error');
          return jsonError(reply, 500, 'Internal Server Error');
        }
        ctx.logger.error(
          { conversation_id: id, err: { name: (error as Error).name } },
          'eval hook 2 failed',
        );
        return jsonError(reply, 500, 'Internal Server Error');
      }
    },
  );
}
