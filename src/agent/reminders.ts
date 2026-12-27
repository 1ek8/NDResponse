import type pg from 'pg';
import type { Logger } from 'pino';
import type { AppConfig } from '../config/env.js';
import {
  appendTimelineEvent,
  getNdrCacheByNdrId,
  insertMessage,
  isOptedOut,
  keyHashPrefix,
  lockConversationForUpdate,
  updateConversation,
} from '../db/repositories.js';
import { withTransaction } from '../db/transaction.js';
import { getTemplate } from '../safety/templates.js';
import { PiiMasker } from '../safety/piiMasker.js';

export interface ReminderProcessorOptions {
  pool: pg.Pool;
  config: Pick<AppConfig, 'REMINDER_DELAY_SECONDS' | 'NO_REPLY_HANDOFF_SECONDS'>;
  clock?: () => Date;
  logger?: Logger;
  /** Optional tenant scope (used by the deterministic eval harness). */
  keyHash?: string;
  /** Optional single-conversation scope (used by deterministic tests/eval). */
  conversationId?: string;
}

export interface ReminderResult {
  remindersSent: Array<{ conversationId: string; text: string }>;
  handoffs: string[];
  optedOutSkipped: string[];
}

/**
 * Process due reminders/handoffs with DB row locks. Each reminder is sent once;
 * opt-out is re-checked immediately before sending; a second silence window hands off to ops.
 */
export async function processDueReminders(options: ReminderProcessorOptions): Promise<ReminderResult> {
  const now = (options.clock ?? (() => new Date()))();
  const reminderCutoff = new Date(now.getTime() - options.config.REMINDER_DELAY_SECONDS * 1000);
  const handoffCutoff = new Date(now.getTime() - options.config.NO_REPLY_HANDOFF_SECONDS * 1000);
  const result: ReminderResult = { remindersSent: [], handoffs: [], optedOutSkipped: [] };

  const params: unknown[] = [reminderCutoff, handoffCutoff];
  let scopeFilter = '';
  if (options.keyHash !== undefined) {
    params.push(options.keyHash);
    scopeFilter += ` AND key_hash = $${params.length}`;
  }
  if (options.conversationId !== undefined) {
    params.push(options.conversationId);
    scopeFilter += ` AND id = $${params.length}`;
  }
  const candidates = await options.pool.query<{ id: string }>(
    `SELECT id FROM conversations
     WHERE status = 'awaiting_customer'
       AND awaiting_since IS NOT NULL
       AND ((reminder_count = 0 AND awaiting_since <= $1)
         OR (reminder_count >= 1 AND awaiting_since <= $2))
       ${scopeFilter}
     ORDER BY awaiting_since ASC
     LIMIT 200`,
    params,
  );

  for (const candidate of candidates.rows) {
    const outcome = await withTransaction(options.pool, async (db) => {
      const locked = await db.query<{ id: string }>(
        'SELECT id FROM conversations WHERE id = $1 FOR UPDATE SKIP LOCKED',
        [candidate.id],
      );
      if (locked.rows.length === 0) return null;
      const conversation = await lockConversationForUpdate(db, candidate.id);
      if (conversation === null || conversation.status !== 'awaiting_customer') return null;
      if (conversation.awaitingSince === null) return null;
      const ndrRow = await getNdrCacheByNdrId(db, conversation.keyHash, conversation.ndrId);
      const phone = ndrRow?.payload.customer.phone ?? null;

      const optedOut =
        (await isOptedOut(db, { keyHash: conversation.keyHash, awb: conversation.awb, phone })) ||
        conversation.outcomeAction === 'opt_out';
      if (optedOut) {
        await updateConversation(db, conversation.id, {
          status: 'opted_out',
          outcomeAction: 'opt_out',
          outcomePayload: {},
          closedAt: conversation.closedAt ?? now,
          awaitingSince: null,
        });
        await appendTimelineEvent(db, {
          keyHash: conversation.keyHash,
          awb: conversation.awb,
          conversationId: conversation.id,
          type: 'opt_out_reminder_cancelled',
          actor: 'system',
          summary: 'Opted-out customer skipped; reminder cancelled',
        });
        return { kind: 'opted_out' as const, id: conversation.id };
      }

      if (conversation.reminderCount === 0 && conversation.awaitingSince <= reminderCutoff) {
        const text = getTemplate(conversation.language, 'reminder');
        const masker = new PiiMasker(
          ndrRow !== null
            ? {
                name: ndrRow.payload.customer.name,
                phone: ndrRow.payload.customer.phone,
                addressLine1: ndrRow.payload.address.line1,
                pincode: ndrRow.payload.address.pincode,
              }
            : {},
        );
        await insertMessage(db, {
          conversationId: conversation.id,
          direction: 'out',
          sender: 'agent',
          textRaw: text,
          textRedacted: masker.mask(text),
        });
        await appendTimelineEvent(db, {
          keyHash: conversation.keyHash,
          awb: conversation.awb,
          conversationId: conversation.id,
          type: 'reminder_sent',
          actor: 'agent',
          summary: 'One no-reply reminder sent',
        });
        await updateConversation(db, conversation.id, {
          reminderCount: 1,
          awaitingSince: now,
        });
        options.logger?.info(
          {
            conversation_id: conversation.id,
            key_hash_prefix: keyHashPrefix(conversation.keyHash),
          },
          'reminder sent',
        );
        return { kind: 'reminder' as const, id: conversation.id, text };
      }

      if (conversation.reminderCount >= 1 && conversation.awaitingSince <= handoffCutoff) {
        await updateConversation(db, conversation.id, {
          status: 'handoff',
          outcomeAction: 'no_reply',
          outcomePayload: {},
          closedAt: now,
          awaitingSince: null,
        });
        await appendTimelineEvent(db, {
          keyHash: conversation.keyHash,
          awb: conversation.awb,
          conversationId: conversation.id,
          type: 'handoff_no_reply',
          actor: 'system',
          summary: 'No reply after one reminder; handed off to ops',
        });
        options.logger?.info(
          {
            conversation_id: conversation.id,
            key_hash_prefix: keyHashPrefix(conversation.keyHash),
          },
          'no-reply handoff',
        );
        return { kind: 'handoff' as const, id: conversation.id };
      }
      return null;
    });

    if (outcome?.kind === 'reminder') {
      result.remindersSent.push({ conversationId: outcome.id, text: outcome.text });
    } else if (outcome?.kind === 'handoff') {
      result.handoffs.push(outcome.id);
    } else if (outcome?.kind === 'opted_out') {
      result.optedOutSkipped.push(outcome.id);
    }
  }

  return result;
}
