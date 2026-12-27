import type pg from 'pg';
import { createPool } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  'postgres://ndresponse:ndresponse_local_dev@localhost:5432/ndresponse_test';

export async function createMigratedTestPool(): Promise<pg.Pool> {
  await runMigrations({ databaseUrl: TEST_DATABASE_URL });
  return createPool(TEST_DATABASE_URL, { max: 2 });
}

export async function truncateTmsWrites(pool: pg.Pool): Promise<void> {
  await pool.query('TRUNCATE TABLE tms_writes RESTART IDENTITY');
}
