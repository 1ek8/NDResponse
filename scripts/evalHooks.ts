import 'dotenv/config';
import { mkdir, writeFile } from 'node:fs/promises';
import { createPool } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { resolveEvalDatabaseUrl } from '../src/eval/harness.js';
import { renderHooksE2EMarkdown, runHooksE2E } from '../src/eval/hooksE2e.js';

async function main(): Promise<void> {
  const databaseUrl = resolveEvalDatabaseUrl();
  await runMigrations({ databaseUrl });
  const pool = createPool(databaseUrl, { max: 8 });
  try {
    const report = await runHooksE2E(pool);
    await mkdir('eval/reports', { recursive: true });
    await writeFile('eval/reports/hooks-e2e.json', `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    await writeFile('eval/reports/hooks-e2e.md', renderHooksE2EMarkdown(report), 'utf8');
    for (const item of report.cases) {
      console.log(`${item.passed ? 'PASS' : 'FAIL'} ${item.name}${item.failures.length > 0 ? `: ${item.failures.join('; ')}` : ''}`);
    }
    console.log(`Hooks E2E: ${report.cases.filter((item) => item.passed).length}/${report.cases.length} scenarios passed`);
    if (!report.passed) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

await main();
