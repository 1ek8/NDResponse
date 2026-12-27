import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runHooksE2E } from '../src/eval/hooksE2e.js';
import { renderHooksE2EMarkdown } from '../src/eval/hooksE2e.js';
import { createMigratedTestPool, truncateDomainTables } from './helpers/db.js';

describe('eval hooks HTTP E2E', () => {
  let pool: pg.Pool;

  beforeAll(async () => {
    pool = await createMigratedTestPool();
  });

  afterAll(async () => {
    await pool.end();
  });

  it('passes every synchronous outcome, edge, lost-response and no-reply scenario through HTTP hooks', async () => {
    await truncateDomainTables(pool);
    const report = await runHooksE2E(pool);
    expect(report.cases.map((item) => item.name)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('reattempt'),
        expect.stringContaining('address update'),
        expect.stringContaining('prepaid'),
        expect.stringContaining('RTO'),
        expect.stringContaining('opt-out'),
        expect.stringContaining('abuse'),
        expect.stringContaining('off-topic'),
        expect.stringContaining('no-promise'),
        expect.stringContaining('lost write response'),
        expect.stringContaining('concurrent duplicate'),
        expect.stringContaining('no-reply'),
      ]),
    );
    for (const item of report.cases) {
      expect(item.failures, item.name).toEqual([]);
    }
    expect(report.passed).toBe(true);
    const markdown = renderHooksE2EMarkdown(report);
    expect(markdown).toContain('PASS');
    expect(markdown).toContain('eval hooks E2E');
  }, 60_000);
});
