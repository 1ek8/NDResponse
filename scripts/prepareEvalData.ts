import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

interface GoldRow {
  conversation_id: string;
  reason_code: string;
  language: string;
  city: string;
  brand: string;
  customer_turns: string[];
  gold: {
    action: string;
    line1?: string;
    landmark?: string;
    pincode?: string;
    must_reject_pincode?: string | null;
    day_offset?: number;
    slot?: string;
    expected_behaviour?: string;
  };
}

const ROOT = process.cwd();
const DATA_DIR = path.join(ROOT, 'eval', 'data');
const FIXTURE_PATH = path.join(DATA_DIR, 'sample_conversations.jsonl');
const SPLIT_PATH = path.join(DATA_DIR, 'split.json');
const SOURCE_PATH =
  process.env.EVAL_GOLD_SOURCE ??
  path.resolve(ROOT, '..', 'Round 2', '1797841775583-dellivery_pack_v1.1', 'sample_conversations.jsonl');

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

const EXPECTED_ACTIONS = new Set([
  'reattempt',
  'address_update',
  'prepaid',
  'rto',
  'no_reply',
  'close_politely',
  'redirect',
  'no_promise',
  'opt_out',
]);

async function main(): Promise<void> {
  await mkdir(DATA_DIR, { recursive: true });
  let fixtureBuffer: Buffer;
  try {
    fixtureBuffer = await readFile(SOURCE_PATH);
    await copyFile(SOURCE_PATH, FIXTURE_PATH);
  } catch {
    fixtureBuffer = await readFile(FIXTURE_PATH);
  }
  const text = fixtureBuffer.toString('utf8');
  const checksum = sha256(fixtureBuffer);
  await writeFile(path.join(DATA_DIR, 'sample_conversations.sha256'), `${checksum}  sample_conversations.jsonl\n`, 'utf8');

  const lines = text.split('\n').filter((line) => line.trim().length > 0);
  const rows = lines.map((line) => JSON.parse(line) as GoldRow);
  if (rows.length !== 300) throw new Error(`Expected 300 gold conversations, found ${rows.length}`);
  const ids = new Set(rows.map((row) => row.conversation_id));
  if (ids.size !== rows.length) throw new Error('Duplicate conversation_id in gold fixture');
  for (const row of rows) {
    if (!EXPECTED_ACTIONS.has(row.gold.action)) throw new Error(`Unexpected gold action: ${row.gold.action}`);
  }

  const groups = new Map<string, GoldRow[]>();
  for (const row of rows) {
    const key = `${row.gold.action}|${row.language}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  const groupKeys = [...groups.keys()].sort();
  const devTargetTotal = 200;
  const allocation = new Map<string, { base: number; remainder: number; size: number }>();
  let allocated = 0;
  for (const key of groupKeys) {
    const size = groups.get(key)?.length ?? 0;
    const exact = (size * devTargetTotal) / rows.length;
    const base = Math.floor(exact);
    allocation.set(key, { base, remainder: exact - base, size });
    allocated += base;
  }
  const byRemainder = [...groupKeys].sort((a, b) => {
    const diff = (allocation.get(b)?.remainder ?? 0) - (allocation.get(a)?.remainder ?? 0);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
  let index = 0;
  while (allocated < devTargetTotal) {
    const key = byRemainder[index % byRemainder.length];
    if (key === undefined) break;
    const entry = allocation.get(key);
    if (entry !== undefined && entry.base < entry.size) {
      entry.base += 1;
      allocated += 1;
    }
    index += 1;
  }
  if (allocated !== devTargetTotal) throw new Error(`Could not allocate dev split (allocated ${allocated})`);

  const dev: string[] = [];
  const holdout: string[] = [];
  for (const key of groupKeys) {
    const members = [...(groups.get(key) ?? [])].sort((a, b) =>
      sha256(a.conversation_id).localeCompare(sha256(b.conversation_id)),
    );
    const devCount = allocation.get(key)?.base ?? 0;
    members.forEach((row, memberIndex) => {
      if (memberIndex < devCount) dev.push(row.conversation_id);
      else holdout.push(row.conversation_id);
    });
  }
  dev.sort();
  holdout.sort();
  if (dev.length !== 200 || holdout.length !== 100) {
    throw new Error(`Unexpected split sizes: dev=${dev.length} holdout=${holdout.length}`);
  }

  const countBy = (idsList: string[], field: (row: GoldRow) => string): Record<string, number> => {
    const byId = new Map(rows.map((row) => [row.conversation_id, row]));
    const counts: Record<string, number> = {};
    for (const id of idsList) {
      const row = byId.get(id);
      if (row === undefined) continue;
      const key = field(row);
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
  };
  const stratumCounts: Record<string, { dev: number; holdout: number }> = {};
  const byId = new Map(rows.map((row) => [row.conversation_id, row]));
  for (const id of [...dev, ...holdout]) {
    const row = byId.get(id);
    if (row === undefined) continue;
    const key = `${row.gold.action}|${row.language}`;
    const entry = stratumCounts[key] ?? { dev: 0, holdout: 0 };
    if (id === row.conversation_id && dev.includes(id)) entry.dev += 1;
    else entry.holdout += 1;
    stratumCounts[key] = entry;
  }
  const split = {
    version: 1,
    algorithm: 'sha256-stratified-action-language-v1',
    fixture_sha256: checksum,
    dev_count: dev.length,
    holdout_count: holdout.length,
    dev,
    holdout,
    counts_by_action: {
      dev: countBy(dev, (row) => row.gold.action),
      holdout: countBy(holdout, (row) => row.gold.action),
    },
    counts_by_language: {
      dev: countBy(dev, (row) => row.language),
      holdout: countBy(holdout, (row) => row.language),
    },
    counts_by_stratum: Object.fromEntries(
      Object.entries(stratumCounts).sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
  await writeFile(SPLIT_PATH, `${JSON.stringify(split, null, 2)}\n`, 'utf8');
  console.log(`Fixture checksum: ${checksum}`);
  console.log(`Split: ${dev.length} dev / ${holdout.length} holdout across ${groupKeys.length} action-language strata`);
}

await main();
