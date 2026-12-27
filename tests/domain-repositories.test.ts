import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  addConversationCost,
  appendTimelineEvent,
  countNdrCache,
  findConversationByKeyHashAwb,
  findInboundByIdempotencyHash,
  getBrandConfigForConversation,
  getConversationById,
  getConversationByPublicToken,
  getNdrCacheByAwb,
  getOutboundRepliesAfterMessage,
  getTenantKey,
  hashPhone,
  hashTenantKey,
  insertConversation,
  insertLlmCall,
  insertMessage,
  isOptedOut,
  keyHashPrefix,
  listBrandConfigs,
  listMessages,
  listTimelineEvents,
  lockConversationForUpdate,
  recordOptOut,
  seedBrandConfigs,
  storeTenantKey,
  updateBrandConfig,
  updateConversation,
  upsertNdrCache,
} from '../src/db/repositories.js';
import { FakeTms } from '../src/eval/fakeTms.js';
import { generateKeyEncryptionSecret } from '../src/lib/crypto.js';
import { TmsValidationError } from '../src/tms/index.js';
import { createMigratedTestPool, truncateDomainTables } from './helpers/db.js';
import { TEST_KEY_BASE64 } from './helpers/env.js';

describe('domain repositories', () => {
  let pool: pg.Pool;
  const masterSecret = generateKeyEncryptionSecret();

  beforeAll(async () => {
    pool = await createMigratedTestPool();
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await truncateDomainTables(pool);
    await seedBrandConfigs(pool);
  });

  it('seeds and updates strict brand configs with version increments', async () => {
    const seeded = await listBrandConfigs(pool);
    expect(seeded).toHaveLength(10);
    expect(seeded.map((config) => config.brand)).toContain('The Souled Store');
    expect(await getBrandConfigForConversation(pool, 'Wakefit')).toMatchObject({ tone: 'friendly', version: 1 });
    expect(await getBrandConfigForConversation(pool, 'Unknown Brand')).toMatchObject({
      brand: 'Unknown Brand',
      tone: 'friendly',
      allowed_actions: ['reattempt', 'address_update', 'prepaid'],
      languages: ['en', 'hinglish', 'hi', 'ta'],
    });

    const updated = await updateBrandConfig(pool, 'Wakefit', {
      tone: 'formal',
      allowed_actions: ['reattempt'],
      languages: ['en', 'hi'],
    });
    expect(updated).toMatchObject({ brand: 'Wakefit', tone: 'formal', version: 2, allowed_actions: ['reattempt'], languages: ['en', 'hi'] });
    const updatedAgain = await updateBrandConfig(pool, 'Wakefit', {
      tone: 'concise',
      allowed_actions: [],
      languages: ['ta'],
    });
    expect(updatedAgain.version).toBe(3);

    await expect(
      updateBrandConfig(pool, 'Wakefit', { tone: 'friendly', allowed_actions: ['rto'], languages: ['en'] }),
    ).rejects.toThrow();
    await expect(
      updateBrandConfig(pool, 'Wakefit', { tone: 'friendly', allowed_actions: ['reattempt'], languages: ['fr'] }),
    ).rejects.toThrow();
    await expect(
      updateBrandConfig(pool, 'Wakefit', { tone: 'friendly', allowed_actions: ['opt_out'], languages: ['en'] }),
    ).rejects.toThrow();
  });

  it('stores tenant keys encrypted at rest and decrypts only with the master secret + key hash AAD', async () => {
    const rawKey = 'raw-tms-tenant-key-for-test-123';
    const keyHash = await storeTenantKey(pool, rawKey, masterSecret, 'test tenant');
    expect(keyHash).toBe(hashTenantKey(rawKey));
    expect(keyHashPrefix(keyHash)).toHaveLength(12);
    expect(await getTenantKey(pool, keyHash, masterSecret)).toBe(rawKey);

    const row = await pool.query<{ key_ciphertext: string; key_iv: string; key_tag: string; key_hash: string }>(
      'SELECT key_ciphertext, key_iv, key_tag, key_hash FROM tenant_keys WHERE key_hash = $1',
      [keyHash],
    );
    expect(row.rows[0]?.key_ciphertext).not.toContain(rawKey);
    expect(row.rows[0]?.key_iv).not.toBe(row.rows[0]?.key_tag);

    const otherMaster = generateKeyEncryptionSecret();
    await expect(getTenantKey(pool, keyHash, otherMaster)).rejects.toThrow();
    expect(await getTenantKey(pool, '0'.repeat(64), masterSecret)).toBeNull();
    await expect(getTenantKey(pool, keyHash, TEST_KEY_BASE64)).rejects.toThrow();
  });

  it('caches tenant NDRs and lets conversations link to them', async () => {
    const fake = new FakeTms();
    const ndr = fake.addNdr({ reason_code: 'ADDRESS_ISSUE', brand: 'Plum', preferred_language: 'hi', city: 'Pune' });
    const keyHash = 'a'.repeat(64);
    const cached = await upsertNdrCache(pool, keyHash, ndr);
    expect(cached.ndrId).toBe(ndr.ndr_id);
    expect(cached.reasonCode).toBe('ADDRESS_ISSUE');
    expect(cached.attemptedAt).toBeInstanceOf(Date);
    expect((await getNdrCacheByAwb(pool, keyHash, ndr.awb))?.payload.awb).toBe(ndr.awb);
    expect(await getNdrCacheByAwb(pool, 'b'.repeat(64), ndr.awb)).toBeNull();
    expect(await countNdrCache(pool, keyHash)).toBe(1);
    const updatedNdr = { ...ndr, brand: 'Bewakoof' };
    await upsertNdrCache(pool, keyHash, updatedNdr);
    expect(await countNdrCache(pool, keyHash)).toBe(1);
    expect((await getNdrCacheByAwb(pool, keyHash, ndr.awb))?.brand).toBe('Bewakoof');
  });

  it('creates/locks/updates conversations, messages with inbound dedupe and reply linking', async () => {
    const brandConfig = await getBrandConfigForConversation(pool, 'Wakefit');
    const keyHash = 'k'.repeat(64);
    const created = await insertConversation(pool, {
      keyHash,
      awb: 'TESTAWB001',
      ndrId: 'NDR-1',
      brand: 'Wakefit',
      reasonCode: 'CUSTOMER_NOT_REACHABLE',
      language: 'en',
      brandConfig,
      startedVia: 'eval_hook',
      openingMessages: [{ text: 'Opening' }],
    });

    expect(created.publicToken.length).toBeGreaterThanOrEqual(43);
    expect(created.status).toBe('awaiting_customer');
    expect(created.outcomeAction).toBeNull();
    expect(created.brandConfigVersion).toBe(1);
    expect(await getConversationById(pool, created.id)).not.toBeNull();
    expect((await getConversationByPublicToken(pool, created.publicToken))?.id).toBe(created.id);
    expect((await findConversationByKeyHashAwb(pool, keyHash, 'TESTAWB001'))?.id).toBe(created.id);
    expect((await lockConversationForUpdate(pool, created.id))?.id).toBe(created.id);

    await insertMessage(pool, { conversationId: created.id, direction: 'out', sender: 'agent', textRaw: 'Opening', textRedacted: 'Opening' });
    const inbound = await insertMessage(pool, {
      conversationId: created.id,
      direction: 'in',
      sender: 'customer',
      textRaw: 'Yes, correct',
      textRedacted: 'Yes, correct',
      idempotencyHash: 'hash-1',
    });
    await insertMessage(pool, { conversationId: created.id, direction: 'out', sender: 'agent', textRaw: 'Thanks', textRedacted: 'Thanks' });
    expect((await findInboundByIdempotencyHash(pool, created.id, 'hash-1'))?.id).toBe(inbound.id);
    expect((await getOutboundRepliesAfterMessage(pool, created.id, inbound.id)).map((message) => message.textRaw)).toEqual(['Thanks']);
    expect((await listMessages(pool, created.id)).map((message) => message.sender)).toEqual(['agent', 'customer', 'agent']);

    await expect(
      insertMessage(pool, {
        conversationId: created.id,
        direction: 'in',
        sender: 'customer',
        textRaw: 'Yes, correct',
        textRedacted: 'Yes, correct',
        idempotencyHash: 'hash-1',
      }),
    ).rejects.toThrow();

    const updated = await updateConversation(pool, created.id, {
      status: 'awaiting_confirm',
      language: 'hi',
      stateData: { pendingAction: 'reattempt' },
      outcomePayload: { date: '2026-01-06', slot: 'morning' },
    });
    expect(updated.status).toBe('awaiting_confirm');
    expect(updated.language).toBe('hi');
    expect(updated.stateData).toEqual({ pendingAction: 'reattempt' });
    await addConversationCost(pool, created.id, 0.123456);
    await addConversationCost(pool, created.id, 0.5);
    expect((await getConversationById(pool, created.id))?.costInr).toBeCloseTo(0.623456, 5);
  });

  it('appends redacted timeline events and never stores raw PII passed in summary/payload text', async () => {
    const event = await appendTimelineEvent(pool, {
      keyHash: 'k'.repeat(64),
      awb: 'TESTAWB001',
      type: 'test_event',
      actor: 'system',
      summary: 'call 9876543210 at Flat 4B, Green Park, New Delhi 110016',
      payload: {
        phone: '9876543210',
        pincode: '110016',
        address: 'Flat 4B, Green Park',
        note: 'customer phone +91 98765 43210',
        safe: 'visible',
      },
    });
    expect(event.summary).not.toMatch(/98765|110016|Flat 4B/);
    expect(event.summary).toContain('[PHONE_1]');
    const payloadText = JSON.stringify(event.payloadRedacted);
    expect(payloadText).not.toMatch(/9876543210|110016|Flat 4B/);
    expect(payloadText).toContain('visible');
    expect(await listTimelineEvents(pool, event.conversationId ?? 'none')).toEqual([]);
    const events = await listTimelineEvents(pool, '');
    expect(events).toHaveLength(0);
  });

  it('records opt-outs keyed by phone hash and awb', async () => {
    const keyHash = 'k'.repeat(64);
    await recordOptOut(pool, { keyHash, phone: '+91 98765 43210', awb: 'TESTAWB001' });
    expect(await isOptedOut(pool, { keyHash, phone: '9876543210' })).toBe(true);
    expect(await isOptedOut(pool, { keyHash, awb: 'TESTAWB001' })).toBe(true);
    expect(await isOptedOut(pool, { keyHash, phone: '9123456780' })).toBe(false);
    expect(await isOptedOut(pool, { keyHash: 'other', awb: 'TESTAWB001' })).toBe(false);
    expect(await isOptedOut(pool, { keyHash })).toBe(false);
    expect(hashPhone('+91 98765 43210')).toBe(hashPhone('9876543210'));
    await recordOptOut(pool, { keyHash, phone: '9876543210', awb: 'TESTAWB002' });
    const rows = await pool.query<{ awb: string }>('SELECT awb FROM opt_outs WHERE key_hash = $1', [keyHash]);
    expect(rows.rows).toEqual([{ awb: 'TESTAWB002' }]);
  });

  it('persists redacted LLM traces and rejects malformed key/crypto inputs', async () => {
    await insertLlmCall(pool, 'k'.repeat(64), {
      purpose: 'intent',
      provider: 'fake',
      model: 'deepseek-v4.1-flash',
      promptRedacted: [{ role: 'user', content: 'Call [PHONE_1]' }],
      responseRedacted: '{"intent":"other"}',
      promptTokens: 10,
      completionTokens: 5,
      costInr: 0.000512,
      latencyMs: 12,
      guardrailStatus: 'not_checked',
      createdAt: new Date().toISOString(),
    });
    const rows = await pool.query<{ prompt_redacted: unknown; cost_inr: string; key_hash: string }>(
      'SELECT prompt_redacted, cost_inr, key_hash FROM llm_calls',
    );
    expect(rows.rows).toHaveLength(1);
    expect(Number(rows.rows[0]?.cost_inr)).toBeCloseTo(0.000512, 6);
    expect(rows.rows[0]?.key_hash).toBe('k'.repeat(64));

    await expect(storeTenantKey(pool, '   ', masterSecret)).rejects.toBeInstanceOf(
      TmsValidationError,
    );
    await expect(storeTenantKey(pool, 'raw-key', 'short')).rejects.toThrow();
  });
});
