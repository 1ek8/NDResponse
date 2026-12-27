import type pg from 'pg';

export type Queryable = pg.Pool | pg.PoolClient;

export async function withTransaction<T>(
  pool: pg.Pool,
  action: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore rollback errors; original error wins
    }
    throw error;
  } finally {
    client.release();
  }
}
