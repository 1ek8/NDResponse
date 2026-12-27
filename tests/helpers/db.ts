import type pg from 'pg';
import { createPool } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  'postgres://ndresponse:ndresponse_local_dev@localhost:5432/ndresponse_test';

export async function createMigratedTestPool(): Promise<pg.Pool> {
  await runMigrations({ databaseUrl: TEST_DATABASE_URL });
  return createPool(TEST_DATABASE_URL, { max: 10 });
}

export async function truncateTmsWrites(pool: pg.Pool): Promise<void> {
  await pool.query('TRUNCATE TABLE tms_writes RESTART IDENTITY');
}

export async function truncateDomainTables(pool: pg.Pool): Promise<void> {
  await pool.query(
    `TRUNCATE TABLE
       messages, timeline_events, conversations, opt_outs, tms_writes, llm_calls,
       ndr_cache, brand_configs, tenant_keys
     RESTART IDENTITY CASCADE`,
  );
  await pool.query('TRUNCATE TABLE eval_runs, ops_sessions, poller_state RESTART IDENTITY');
}
