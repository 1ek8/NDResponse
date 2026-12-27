import type pg from 'pg';
import type { AppConfig } from '../config/env.js';
import { calculateCostPerAgentResolved } from '../lib/cost.js';

export interface TtrMetrics {
  median_seconds: number | null;
  p90_seconds: number | null;
  sample_size: number;
  fallback_count: number;
}

export interface TenantMetrics {
  key_hash_prefix: string;
  generated_at: string;
  total_ndrs: number;
  total_conversations: number;
  contacted: number;
  contact_rate_pct: number;
  contacted_within_30_min: number;
  contacted_within_30_min_pct: number;
  agent_resolved: number;
  agent_resolved_pct: number;
  handoffs: number;
  opt_outs: number;
  ttr: TtrMetrics | null;
  llm_cost_inr: number;
  llm_calls_count: number;
  cost_per_agent_resolved: {
    llm_only_inr: number | null;
    loaded_inr: number | null;
    infra_assumption_inr: number;
    infra_cost_per_conversation_inr: number;
    agent_resolved_count: number;
  };
  tms_write_failures: number;
  tms_retries: number;
  pincode_transient_failures: number;
}

function percent(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Number(((numerator / denominator) * 100).toFixed(1));
}

function roundSeconds(value: number): number {
  return Number(Math.max(0, value).toFixed(1));
}

function nearestRank(sorted: number[], percentile: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(percentile * sorted.length) - 1));
  return roundSeconds(sorted[index] ?? 0);
}

function medianOf(sorted: number[]): number | null {
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return roundSeconds(sorted[mid] ?? 0);
  return roundSeconds(((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2);
}

/**
 * Computes tenant-scoped KPIs from persisted data. Definitions match docs/discovery.md:
 * - contacted within 30 min = conversations with first_contacted_at - attempted_at <= 30 min
 *   divided by total NDRs known for the tenant (ndr_cache).
 * - agent-resolved = committed reattempt / address_update / prepaid (proxy for rescued).
 * - TTR = committed_at - attempted_at (fallback conversation created_at), median + p90.
 * - cost per agent-resolved = all llm_calls cost (+ optional infra assumption) / agent-resolved.
 */
export async function computeTenantMetrics(
  pool: pg.Pool,
  keyHash: string,
  config: Pick<AppConfig, 'INFRA_COST_PER_CONVERSATION_INR'>,
  now: Date,
): Promise<TenantMetrics> {
  const ndrResult = await pool.query<{ total: number }>(
    'SELECT count(*)::int AS total FROM ndr_cache WHERE key_hash = $1',
    [keyHash],
  );
  const totalNdrs = ndrResult.rows[0]?.total ?? 0;

  const convResult = await pool.query<{
    total: number;
    contacted: number;
    resolved: number;
    handoffs: number;
    opt_outs: number;
  }>(
    `SELECT
       count(*)::int AS total,
       count(*) FILTER (WHERE first_contacted_at IS NOT NULL)::int AS contacted,
       count(*) FILTER (
         WHERE outcome_action IN ('reattempt', 'address_update', 'prepaid')
           AND committed_at IS NOT NULL
       )::int AS resolved,
       count(*) FILTER (WHERE status IN ('handoff', 'write_failed'))::int AS handoffs,
       count(*) FILTER (WHERE status = 'opted_out' OR outcome_action = 'opt_out')::int AS opt_outs
     FROM conversations
     WHERE key_hash = $1`,
    [keyHash],
  );
  const conv = convResult.rows[0] ?? { total: 0, contacted: 0, resolved: 0, handoffs: 0, opt_outs: 0 };

  const timelyResult = await pool.query<{ count: number }>(
    `SELECT count(*)::int AS count
     FROM conversations c
     JOIN ndr_cache n ON n.key_hash = c.key_hash AND n.ndr_id = c.ndr_id
     WHERE c.key_hash = $1
       AND c.first_contacted_at IS NOT NULL
       AND n.attempted_at IS NOT NULL
       AND c.first_contacted_at <= n.attempted_at + interval '30 minutes'`,
    [keyHash],
  );
  const contactedWithin30 = timelyResult.rows[0]?.count ?? 0;

  const ttrResult = await pool.query<{ seconds: number; used_fallback: boolean }>(
    `SELECT
       EXTRACT(EPOCH FROM (c.committed_at - COALESCE(n.attempted_at, c.created_at)))::float8 AS seconds,
       (n.attempted_at IS NULL) AS used_fallback
     FROM conversations c
     LEFT JOIN ndr_cache n ON n.key_hash = c.key_hash AND n.ndr_id = c.ndr_id
     WHERE c.key_hash = $1
       AND c.committed_at IS NOT NULL
       AND c.outcome_action IN ('reattempt', 'address_update', 'prepaid')`,
    [keyHash],
  );
  const ttrValues = ttrResult.rows.map((row) => Math.max(0, row.seconds)).sort((a, b) => a - b);
  const ttr: TtrMetrics | null =
    ttrValues.length === 0
      ? null
      : {
          median_seconds: medianOf(ttrValues),
          p90_seconds: nearestRank(ttrValues, 0.9),
          sample_size: ttrValues.length,
          fallback_count: ttrResult.rows.filter((row) => row.used_fallback).length,
        };

  const costResult = await pool.query<{ total_cost: number; calls: number }>(
    'SELECT COALESCE(SUM(cost_inr), 0)::float8 AS total_cost, count(*)::int AS calls FROM llm_calls WHERE key_hash = $1',
    [keyHash],
  );
  const llmCostInr = Number(costResult.rows[0]?.total_cost ?? 0);
  const costPerResolved = calculateCostPerAgentResolved({
    totalLlmCostInr: llmCostInr,
    conversationCount: conv.total,
    agentResolvedCount: conv.resolved,
    infraCostPerConversationInr: config.INFRA_COST_PER_CONVERSATION_INR,
  });

  const tmsResult = await pool.query<{ failed: number }>(
    "SELECT count(*) FILTER (WHERE status = 'failed')::int AS failed FROM tms_writes WHERE key_hash = $1",
    [keyHash],
  );
  const timelineCounts = await pool.query<{ retries: number; pincode_failures: number }>(
    `SELECT
       count(*) FILTER (
         WHERE type = 'tms_write_attempt'
           AND COALESCE((payload_redacted ->> 'attempt')::int, 0) > 1
       )::int AS retries,
       count(*) FILTER (WHERE type = 'pincode_transient_failure')::int AS pincode_failures
     FROM timeline_events
     WHERE key_hash = $1`,
    [keyHash],
  );

  return {
    key_hash_prefix: keyHash.slice(0, 12),
    generated_at: now.toISOString(),
    total_ndrs: totalNdrs,
    total_conversations: conv.total,
    contacted: conv.contacted,
    contact_rate_pct: percent(conv.contacted, conv.total),
    contacted_within_30_min: contactedWithin30,
    contacted_within_30_min_pct: percent(contactedWithin30, totalNdrs),
    agent_resolved: conv.resolved,
    agent_resolved_pct: percent(conv.resolved, conv.total),
    handoffs: conv.handoffs,
    opt_outs: conv.opt_outs,
    ttr,
    llm_cost_inr: Number(llmCostInr.toFixed(6)),
    llm_calls_count: costResult.rows[0]?.calls ?? 0,
    cost_per_agent_resolved: {
      llm_only_inr: costPerResolved.llmOnlyInr,
      loaded_inr: costPerResolved.loadedInr,
      infra_assumption_inr: costPerResolved.infraAssumptionInr,
      infra_cost_per_conversation_inr: config.INFRA_COST_PER_CONVERSATION_INR,
      agent_resolved_count: costPerResolved.agentResolvedCount,
    },
    tms_write_failures: tmsResult.rows[0]?.failed ?? 0,
    tms_retries: timelineCounts.rows[0]?.retries ?? 0,
    pincode_transient_failures: timelineCounts.rows[0]?.pincode_failures ?? 0,
  };
}
