import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import type pg from 'pg';
import { createPool } from './client.js';

const MIGRATION_LOCK_ID = 73_190_211;
const MIGRATION_FILE_PATTERN = /^\d{4,}_[a-z0-9_]+\.sql$/;

export interface RunMigrationsOptions {
  databaseUrl?: string;
  pool?: pg.Pool;
  migrationsDir?: string;
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

function defaultMigrationsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', 'src', 'db', 'migrations');
}

async function listMigrationFiles(migrationsDir: string): Promise<string[]> {
  const entries = await readdir(migrationsDir, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort();

  if (files.length === 0) {
    throw new Error(`No migration files found in ${migrationsDir}`);
  }
  for (const file of files) {
    if (!MIGRATION_FILE_PATTERN.test(file)) {
      throw new Error(`Invalid migration filename: ${file}`);
    }
  }
  return files;
}

function checksumOf(sql: string): string {
  return createHash('sha256').update(sql, 'utf8').digest('hex');
}

export async function runMigrations(options: RunMigrationsOptions = {}): Promise<MigrationResult> {
  const ownsPool = options.pool === undefined;
  if (ownsPool && options.databaseUrl === undefined) {
    throw new Error('runMigrations requires either databaseUrl or pool');
  }

  const pool = options.pool ?? createPool(options.databaseUrl as string);
  const migrationsDir = options.migrationsDir ?? defaultMigrationsDir();

  try {
    const files = await listMigrationFiles(migrationsDir);
    const client = await pool.connect();

    try {
      await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version text PRIMARY KEY,
          checksum text NOT NULL,
          applied_at timestamptz NOT NULL DEFAULT now()
        )
      `);

      const existingResult = await client.query<{ version: string; checksum: string }>(
        'SELECT version, checksum FROM schema_migrations',
      );
      const existing = new Map(existingResult.rows.map((row) => [row.version, row.checksum]));

      const applied: string[] = [];
      const skipped: string[] = [];

      for (const file of files) {
        const sql = await readFile(path.join(migrationsDir, file), 'utf8');
        const checksum = checksumOf(sql);
        const priorChecksum = existing.get(file);

        if (priorChecksum !== undefined) {
          if (priorChecksum !== checksum) {
            throw new Error(`Migration checksum mismatch for ${file}; refusing to continue`);
          }
          skipped.push(file);
          continue;
        }

        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [
            file,
            checksum,
          ]);
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        }
        applied.push(file);
      }

      return { applied, skipped };
    } finally {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]);
      } catch {
        // The session-level lock is released automatically when the connection closes.
      }
      client.release();
    }
  } finally {
    if (ownsPool) {
      await pool.end();
    }
  }
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  dotenv.config({ quiet: true });
  try {
    const { loadConfig } = await import('../config/env.js');
    const config = loadConfig();
    const result = await runMigrations({ databaseUrl: config.DATABASE_URL });
    const applied = result.applied.length > 0 ? result.applied.join(', ') : 'none';
    console.log(`Migrations applied: ${applied}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Migration failed: ${message}`);
    process.exitCode = 1;
  }
}
