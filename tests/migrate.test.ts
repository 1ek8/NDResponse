import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPool } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  'postgres://ndresponse:ndresponse_local_dev@localhost:5432/ndresponse_test';

const tempDirs: string[] = [];

async function makeTempMigrationsDir(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ndresponse-migrations-'));
  tempDirs.push(dir);
  for (const [name, sql] of Object.entries(files)) {
    await writeFile(path.join(dir, name), sql, 'utf8');
  }
  return dir;
}

async function resetTestDatabase(): Promise<void> {
  const pool = createPool(TEST_DATABASE_URL, { max: 1 });
  try {
    await pool.query('DROP TABLE IF EXISTS migration_test_widgets');
    await pool.query('DROP TABLE IF EXISTS migration_test_broken');
    await pool.query('DROP TABLE IF EXISTS tms_writes');
    await pool.query('DROP TABLE IF EXISTS schema_migrations');
  } finally {
    await pool.end();
  }
}

describe('database migrations', () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  afterEach(async () => {
    await resetTestDatabase();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    }
  });

  it('applies the baseline migration once and skips it on rerun', async () => {
    const first = await runMigrations({ databaseUrl: TEST_DATABASE_URL });
    expect(first.applied).toContain('0001_baseline.sql');
    expect(first.applied).toContain('0002_tms_writes.sql');
    expect(first.applied).toContain('0003_domain.sql');
    expect(first.applied).toContain('0004_console.sql');
    expect(first.applied).toContain('0005_worker.sql');
    expect(first.skipped).toEqual([]);

    const second = await runMigrations({ databaseUrl: TEST_DATABASE_URL });
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual([
      '0001_baseline.sql',
      '0002_tms_writes.sql',
      '0003_domain.sql',
      '0004_console.sql',
      '0005_worker.sql',
    ]);

    const pool = createPool(TEST_DATABASE_URL, { max: 1 });
    try {
      const rows = await pool.query<{ version: string }>(
        'SELECT version FROM schema_migrations ORDER BY version',
      );
      expect(rows.rows.map((row) => row.version)).toEqual([
        '0001_baseline.sql',
        '0002_tms_writes.sql',
        '0003_domain.sql',
        '0004_console.sql',
        '0005_worker.sql',
      ]);
      const table = await pool.query<{ tms_writes: boolean; conversations: boolean }>(
        "SELECT to_regclass('public.tms_writes') IS NOT NULL AS tms_writes, to_regclass('public.conversations') IS NOT NULL AS conversations",
      );
      expect(table.rows[0]).toEqual({ tms_writes: true, conversations: true });
    } finally {
      await pool.end();
    }
  });

  it('applies ordered SQL files in transactions and records checksums', async () => {
    const dir = await makeTempMigrationsDir({
      '0001_create_widgets.sql': 'CREATE TABLE migration_test_widgets (id serial PRIMARY KEY, name text NOT NULL);',
      '0002_seed_widget.sql': "INSERT INTO migration_test_widgets (name) VALUES ('alpha');",
    });

    const result = await runMigrations({ databaseUrl: TEST_DATABASE_URL, migrationsDir: dir });
    expect(result.applied).toEqual(['0001_create_widgets.sql', '0002_seed_widget.sql']);
    expect(result.skipped).toEqual([]);

    const pool = createPool(TEST_DATABASE_URL, { max: 1 });
    try {
      const widgets = await pool.query<{ name: string }>('SELECT name FROM migration_test_widgets');
      expect(widgets.rows).toEqual([{ name: 'alpha' }]);

      const recorded = await pool.query<{ version: string; checksum: string }>(
        'SELECT version, checksum FROM schema_migrations ORDER BY version',
      );
      expect(recorded.rows).toHaveLength(2);
      expect(recorded.rows[0]?.checksum).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      await pool.end();
    }

    const rerun = await runMigrations({ databaseUrl: TEST_DATABASE_URL, migrationsDir: dir });
    expect(rerun.applied).toEqual([]);
    expect(rerun.skipped).toEqual(['0001_create_widgets.sql', '0002_seed_widget.sql']);
  });

  it('rejects an edited migration whose checksum changed after it was applied', async () => {
    const dir = await makeTempMigrationsDir({
      '0001_first.sql': 'CREATE TABLE migration_test_widgets (id int PRIMARY KEY);',
    });
    await runMigrations({ databaseUrl: TEST_DATABASE_URL, migrationsDir: dir });

    const file = path.join(dir, '0001_first.sql');
    const original = await readFile(file, 'utf8');
    await writeFile(file, `${original}\n-- edited after applying\n`, 'utf8');

    await expect(
      runMigrations({ databaseUrl: TEST_DATABASE_URL, migrationsDir: dir }),
    ).rejects.toThrow(/checksum mismatch/i);
  });

  it('rolls back a failing migration and leaves it unrecorded', async () => {
    const dir = await makeTempMigrationsDir({
      '0001_good.sql': 'CREATE TABLE migration_test_widgets (id int PRIMARY KEY);',
      '0002_bad.sql':
        'CREATE TABLE migration_test_broken (id int PRIMARY KEY); SELECT * FROM missing_table_xyz;',
    });

    await expect(
      runMigrations({ databaseUrl: TEST_DATABASE_URL, migrationsDir: dir }),
    ).rejects.toThrow();

    const pool = createPool(TEST_DATABASE_URL, { max: 1 });
    try {
      const broken = await pool.query<{ exists: boolean }>(
        "SELECT to_regclass('public.migration_test_broken') IS NOT NULL AS exists",
      );
      expect(broken.rows[0]?.exists).toBe(false);

      const recorded = await pool.query<{ version: string }>('SELECT version FROM schema_migrations');
      expect(recorded.rows).toEqual([{ version: '0001_good.sql' }]);
    } finally {
      await pool.end();
    }
  });

  it('rejects invalid migration filenames and missing migration directories', async () => {
    const badNameDir = await makeTempMigrationsDir({ 'bad-name.sql': 'SELECT 1;' });
    await expect(
      runMigrations({ databaseUrl: TEST_DATABASE_URL, migrationsDir: badNameDir }),
    ).rejects.toThrow(/Invalid migration filename/);

    const emptyDir = await makeTempMigrationsDir({});
    await expect(
      runMigrations({ databaseUrl: TEST_DATABASE_URL, migrationsDir: emptyDir }),
    ).rejects.toThrow(/No migration files found/);
  });
});
