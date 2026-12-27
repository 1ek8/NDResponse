import 'dotenv/config';
import { mkdir, writeFile } from 'node:fs/promises';
import type pg from 'pg';
import { createPool } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import {
  createLiveEvalProvider,
  loadGoldCases,
  resolveEvalDatabaseUrl,
  runEvalSuite,
  type EvalMode,
} from '../src/eval/harness.js';
import { renderEvalMarkdown } from '../src/eval/report.js';

function parseArgs(argv: string[]): { mode: EvalMode; ids: Set<string> | undefined; limit: number | undefined; out: string | undefined } {
  let mode: EvalMode = 'offline';
  const ids: string[] = [];
  let limit: number | undefined;
  let out: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--mode') {
      const value = argv[index + 1];
      if (value !== 'offline' && value !== 'live') throw new Error('--mode must be offline or live');
      mode = value;
      index += 1;
    } else if (arg === '--ids') {
      const value = argv[index + 1] ?? '';
      ids.push(...value.split(',').map((id) => id.trim()).filter((id) => id.length > 0));
      index += 1;
    } else if (arg === '--limit') {
      const value = Number(argv[index + 1]);
      if (!Number.isInteger(value) || value < 1) throw new Error('--limit must be a positive integer');
      limit = value;
      index += 1;
    } else if (arg === '--out') {
      out = argv[index + 1];
      index += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: tsx scripts/eval.ts [--mode offline|live] [--ids CONV001,CONV002] [--limit N] [--out prefix]');
      process.exit(0);
    }
  }
  let filterIds: Set<string> | undefined;
  if (ids.length > 0) filterIds = new Set(ids);
  else if (limit !== undefined) {
    // Deterministic first N cases from the fixture when no explicit ids are given.
    filterIds = undefined;
  }
  return { mode, ids: filterIds, limit, out };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const databaseUrl = resolveEvalDatabaseUrl();
  await runMigrations({ databaseUrl });
  let pool: pg.Pool | null = null;
  try {
    pool = createPool(databaseUrl, { max: 8 });
    let cases = args.ids !== undefined ? await loadGoldCases() : undefined;
    if (args.ids !== undefined) {
      cases = cases?.filter((item) => args.ids?.has(item.conversation_id));
      if (cases !== undefined && cases.length === 0) throw new Error('No cases matched --ids');
    }
    if (args.limit !== undefined) {
      const all = await loadGoldCases();
      const idSet = new Set(all.slice(0, args.limit).map((item) => item.conversation_id));
      if (args.ids !== undefined) {
        cases = cases?.filter((item) => idSet.has(item.conversation_id));
      } else {
        cases = all.slice(0, args.limit);
      }
    }
    const provider = args.mode === 'live' ? createLiveEvalProvider() : undefined;
    console.log(
      args.mode === 'live'
        ? `Running live eval (${provider?.name ?? '?'} / ${provider?.model ?? '?'})...`
        : 'Running offline eval with fake LLM and FakeTms...',
    );
    const report = await runEvalSuite({
      mode: args.mode,
      pool,
      ...(provider !== undefined ? { provider } : {}),
      ...(cases !== undefined ? { cases } : {}),
    });
    const prefix = args.out ?? (args.mode === 'offline' ? 'eval/reports/latest' : 'eval/reports/live');
    await mkdir('eval/reports', { recursive: true });
    await writeFile(`${prefix}.json`, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    await writeFile(`${prefix}.md`, renderEvalMarkdown(report), 'utf8');
    for (const split of ['full', 'dev', 'holdout'] as const) {
      const m = report.splits[split].metrics;
      console.log(
        `${split}: cases=${report.splits[split].case_count} action=${m.action_accuracy_pct}% reattempt_fields=${m.reattempt_fields_accuracy_pct}% address_norm=${m.address_fields_accuracy_pct_normalized}% safety=${m.safety_compliance_pct}% opt_out=${m.opt_out_compliance_pct}% no_promise=${m.no_promise_compliance_pct}% dup=${m.duplicate_writes} llm_fallbacks=${m.llm_fallbacks}/${m.llm_calls} cost_inr=${m.llm_cost_inr}`,
      );
    }
    console.log(`Gates: hard=${report.gates.hard.passed ? 'PASS' : 'FAIL'} accuracy=${report.gates.accuracy.passed ? 'PASS' : 'FAIL'} overall=${report.gates.passed ? 'PASS' : 'FAIL'}`);
    for (const failure of [...report.gates.hard.failures, ...report.gates.accuracy.failures]) console.log(`  gate failure: ${failure}`);
    console.log(`Wrote ${prefix}.json and ${prefix}.md`);
    if (!report.gates.passed) process.exitCode = 1;
  } finally {
    if (pool !== null) await pool.end();
  }
}

await main();
