import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  ConversationDataError,
  ConversationNotFoundError,
  ConversationValidationError,
} from '../agent/orchestrator.js';
import type { AppContext } from '../context.js';
import type { ConversationStatus } from '../db/repositories.js';

const chatMessageSchema = z.object({
  text: z.string().min(1).max(4000),
});

const CLOSED_STATUSES: readonly ConversationStatus[] = [
  'closed',
  'rto_closed',
  'closed_polite',
  'handoff',
  'write_failed',
  'opted_out',
];

function jsonError(reply: FastifyReply, status: number, error: string) {
  return reply.status(status).send({ error });
}

function chatConversationView(conversation: {
  id: string;
  brand: string;
  reasonCode: string;
  language: string;
  mode: string;
  status: ConversationStatus;
}) {
  return {
    id: conversation.id,
    brand: conversation.brand,
    reason_code: conversation.reasonCode,
    language: conversation.language,
    mode: conversation.mode,
    status: conversation.status,
    can_reply: !CLOSED_STATUSES.includes(conversation.status),
  };
}

/**
 * Public customer chat channel keyed by the unguessable per-conversation token (≥256 bits).
 * Only the chat-safe projection of the conversation/messages is exposed; tenant keys, key
 * hashes, internal state and TMS data never leave the server here.
 */
export function registerChatRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get<{ Params: { token: string } }>('/api/chat/:token', async (request, reply) => {
    const token = request.params.token;
    if (typeof token !== 'string' || token.length < 20 || token.length > 128) {
      return jsonError(reply, 404, 'Conversation not found');
    }
    const rl = ctx.chatReadRateLimiter.check(`read:${token}`);
    if (!rl.allowed) {
      reply.header('retry-after', String(rl.retryAfterSeconds ?? 60));
      return jsonError(reply, 429, 'Too many requests');
    }
    const result = await ctx.orchestrator.getConversationForChat(token);
    if (result === null) return jsonError(reply, 404, 'Conversation not found');
    return reply.status(200).send({
      conversation: chatConversationView(result.conversation),
      messages: result.messages.map((message) => ({
        id: message.id,
        sender: message.sender,
        direction: message.direction,
        text: message.textRaw,
        created_at: message.createdAt.toISOString(),
      })),
    });
  });

  app.post<{ Params: { token: string } }>(
    '/api/chat/:token/messages',
    { bodyLimit: 16 * 1024 },
    async (request, reply) => {
      const token = request.params.token;
      if (typeof token !== 'string' || token.length < 20 || token.length > 128) {
        return jsonError(reply, 404, 'Conversation not found');
      }
      const rl = ctx.chatSendRateLimiter.check(`send:${token}`);
      if (!rl.allowed) {
        reply.header('retry-after', String(rl.retryAfterSeconds ?? 60));
        return jsonError(reply, 429, 'Too many messages; please wait a moment');
      }
      const parsed = chatMessageSchema.safeParse(request.body);
      if (!parsed.success) {
        return jsonError(reply, 422, 'Message text is required');
      }
      const found = await ctx.orchestrator.getConversationForChat(token);
      if (found === null) return jsonError(reply, 404, 'Conversation not found');
      try {
        const result = await ctx.orchestrator.handleCustomerMessage(found.conversation.id, parsed.data.text);
        return reply.status(200).send({ messages: result.messages });
      } catch (error) {
        if (error instanceof ConversationNotFoundError) {
          return jsonError(reply, 404, 'Conversation not found');
        }
        if (error instanceof ConversationValidationError) {
          return jsonError(reply, 422, 'Invalid message text');
        }
        if (error instanceof ConversationDataError) {
          ctx.logger.error({ conversation_id: found.conversation.id }, 'chat data error');
          return jsonError(reply, 500, 'Internal Server Error');
        }
        ctx.logger.error(
          { conversation_id: found.conversation.id, err: { name: (error as Error).name } },
          'chat message failed',
        );
        return jsonError(reply, 500, 'Internal Server Error');
      }
    },
  );
}
