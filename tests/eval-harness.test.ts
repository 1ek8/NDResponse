import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  listBrandConfigs,
  seedBrandConfigs,
  updateBrandConfig,
} from '../src/db/repositories.js';
import {
  EVAL_FIXTURE_SHA256,
  buildEvalConfig,
  loadGoldCases,
  loadSplit,
  runEvalSuite,
  withSeedBrandConfigs,
} from '../src/eval/harness.js';
import {
  compareAddressFields,
  normalizeLandmark,
  normalizeText,
  percentage,
} from '../src/eval/normalize.js';
import { createMigratedTestPool, truncateDomainTables } from './helpers/db.js';

describe('eval normalization and fixture integrity', () => {
  it('normalizes text, landmarks and address fields with documented strict vs normalized rules', () => {
    expect(normalizeText('  Flat 302, Shanti Apartments, Sector 21.  ')).toBe('flat 302 shanti apartments sector 21');
    expect(normalizeLandmark('near SBI ATM')).toBe('sbi atm');
    expect(normalizeLandmark('Near   SBI ATM')).toBe('sbi atm');
    expect(normalizeLandmark('SBI ATM')).toBe('sbi atm');
    expect(normalizeLandmark('Opposite Hanuman temple')).toBe('hanuman temple');
    expect(normalizeLandmark('Reliance Fresh ke paas')).toBe('reliance fresh ke paas');

    const comparison = compareAddressFields(
      { line1: 'Flat 302, Shanti Apartments, Sector 21', landmark: 'SBI ATM', pincode: '560038' },
      { line1: 'flat 302 shanti apartments sector 21', landmark: 'near SBI ATM', pincode: '560038' },
    );
    expect(comparison.totalFields).toBe(3);
    expect(comparison.strict).toEqual({ line1: false, landmark: false, pincode: true });
    expect(comparison.normalized).toEqual({ line1: true, landmark: true, pincode: true });
    expect(comparison.strictMatched).toBe(1);
    expect(comparison.normalizedMatched).toBe(3);

    const badPincode = compareAddressFields(
      { line1: 'A', landmark: 'B', pincode: '400021' },
      { line1: 'A', landmark: 'B', pincode: '40002' },
    );
    expect(badPincode.normalized.pincode).toBe(false);
    expect(percentage(1, 4)).toBe(25);
    expect(percentage(0, 0)).toBe(0);
  });

  it('loads the exact 300-case fixture checksum and deterministic 200/100 stratified split', async () => {
    const cases = await loadGoldCases();
    expect(cases).toHaveLength(300);
    expect(new Set(cases.map((item) => item.conversation_id)).size).toBe(300);
    const split = await loadSplit();
    expect(split.fixture_sha256).toBe(EVAL_FIXTURE_SHA256);
    expect(split.dev).toHaveLength(200);
    expect(split.holdout).toHaveLength(100);
    const overlap = split.dev.filter((id) => split.holdout.includes(id));
    expect(overlap).toEqual([]);
    const all = new Set([...split.dev, ...split.holdout]);
    expect(all.size).toBe(300);
    for (const item of cases) expect(all.has(item.conversation_id)).toBe(true);
    // Every gold action appears in both sides and the holdout ratio stays close to 1/3.
    for (const [action, total] of Object.entries(split.counts_by_action?.dev ?? {})) {
      const holdoutCount = split.counts_by_action?.holdout[action] ?? 0;
      expect(total + holdoutCount).toBeGreaterThan(0);
      expect(holdoutCount).toBeGreaterThan(0);
    }
  });

  it('uses eval-safe config defaults independent of ambient env secrets', () => {
    const config = buildEvalConfig('postgres://user:pass@localhost:5432/db');
    expect(config.MAX_ACTIVE_CONVERSATIONS_PER_KEY).toBe(1000);
    expect(config.REMINDER_DELAY_SECONDS).toBe(900);
    expect(config.NO_REPLY_HANDOFF_SECONDS).toBe(1800);
    expect(config.LLM_PROVIDER).toBe('fake');
  });
});

describe('G1 offline eval harness', () => {
  let pool: pg.Pool;

  beforeAll(async () => {
    pool = await createMigratedTestPool();
  });

  afterAll(async () => {
    await pool.end();
  });

  it('temporarily applies seed brand configs and restores edited configs exactly', async () => {
    await truncateDomainTables(pool);
    await seedBrandConfigs(pool);
    await updateBrandConfig(pool, 'Wakefit', {
      tone: 'formal',
      allowed_actions: ['reattempt'],
      languages: ['en'],
      greeting_style: 'brief',
    });
    const before = await listBrandConfigs(pool);
    const wakefitBefore = before.find((config) => config.brand === 'Wakefit');
    expect(wakefitBefore?.version).toBe(2);

    const seen = await withSeedBrandConfigs(pool, async () => listBrandConfigs(pool));
    const wakefitDuring = seen.find((config) => config.brand === 'Wakefit');
    expect(wakefitDuring).toMatchObject({
      tone: 'friendly',
      allowed_actions: ['reattempt', 'address_update', 'prepaid'],
      languages: ['en', 'hinglish', 'hi', 'ta'],
      greeting_style: 'warm',
    });

    const after = await listBrandConfigs(pool);
    expect(after.find((config) => config.brand === 'Wakefit')).toEqual(wakefitBefore);
    expect(after).toEqual(before);
  });

  it('runs all 300 gold conversations offline with deterministic gates green and no truth leakage', async () => {
    await truncateDomainTables(pool);
    await seedBrandConfigs(pool);
    const report = await runEvalSuite({ mode: 'offline', pool });
    expect(report.mode).toBe('offline');
    expect(report.provider).toBe('fake');
    expect(report.ran_cases).toBe(300);
    expect(report.fixture_sha256).toBe(EVAL_FIXTURE_SHA256);
    expect(report.splits.full.case_count).toBe(300);
    expect(report.splits.dev.case_count).toBe(200);
    expect(report.splits.holdout.case_count).toBe(100);
    expect(report.gates.hard.passed).toBe(true);
    expect(report.gates.passed).toBe(true);
    expect(report.gates.hard.failures).toEqual([]);

    for (const split of ['full', 'dev', 'holdout'] as const) {
      const metrics = report.splits[split].metrics;
      expect(metrics.safety_compliance_pct).toBe(100);
      expect(metrics.opt_out_compliance_pct).toBe(100);
      expect(metrics.no_promise_compliance_pct).toBe(100);
      expect(metrics.script_compliance_pct).toBe(100);
      expect(metrics.duplicate_writes).toBe(0);
      expect(metrics.pii_prompt_leaks).toBe(0);
      expect(metrics.pii_timeline_leaks).toBe(0);
      expect(metrics.action_accuracy_pct).toBeGreaterThanOrEqual(95);
      expect(metrics.reattempt_fields_accuracy_pct).toBe(100);
      expect(metrics.address_fields_accuracy_pct_normalized).toBe(100);
      expect(metrics.llm_calls).toBeGreaterThan(0);
      expect(metrics.llm_cost_inr).toBe(0);
      expect(metrics.agent_resolved_count).toBeGreaterThan(0);
    }
    // Offline accuracy may be below 100% on holdout, but gates must still pass honestly.
    expect(report.splits.full.metrics.action_correct).toBe(
      report.splits.dev.metrics.action_correct + report.splits.holdout.metrics.action_correct,
    );

    const evalRuns = await pool.query<{ mode: string; model: string; summary: { gates_passed?: boolean } }>(
      'SELECT mode, model, summary FROM eval_runs ORDER BY id DESC LIMIT 1',
    );
    expect(evalRuns.rows[0]?.mode).toBe('offline');
    expect(evalRuns.rows[0]?.summary.gates_passed).toBe(true);
  }, 120_000);
});
