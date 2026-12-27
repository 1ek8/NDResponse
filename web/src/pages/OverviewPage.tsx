import { useCallback, useEffect, useState } from 'react';
import { ApiError, fetchMetrics, type Metrics } from '../api';
import {
  formatDuration,
  formatInr,
  formatNumber,
  formatPercent,
  formatTime,
} from '../format';
import { EmptyState, ErrorNote, RefreshIcon, Spinner, buttonSecondary, cardClass } from '../ui';

interface OverviewPageProps {
  tenant: string | null;
}

function KpiCard({
  label,
  value,
  side,
  caption,
}: {
  label: string;
  value: string;
  side?: string | undefined;
  caption: string;
}) {
  return (
    <section className={`${cardClass} p-5`}>
      <p className="text-xs font-medium uppercase tracking-[0.08em] text-ink-muted">{label}</p>
      <div className="mt-2.5 flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="text-[32px] font-semibold leading-none tracking-tight tabular-nums text-ink">{value}</span>
        {side !== undefined && <span className="text-sm font-medium text-ink-muted">{side}</span>}
      </div>
      <p className="mt-3 text-[13px] leading-5 text-ink-muted">{caption}</p>
    </section>
  );
}

function OperationStat({ label, value, tone = 'default' }: { label: string; value: string; tone?: 'default' | 'warn' | 'danger' }) {
  const valueClass = tone === 'warn' ? 'text-warn' : tone === 'danger' ? 'text-danger' : 'text-ink';
  return (
    <div>
      <dt className="text-xs font-medium text-ink-muted">{label}</dt>
      <dd className={`mt-1 text-xl font-semibold tabular-nums tracking-tight ${valueClass}`}>{value}</dd>
    </div>
  );
}

export function OverviewPage({ tenant }: OverviewPageProps) {
  const [metrics, setMetrics] = useState<Metrics | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (silent: boolean) => {
      if (silent) setRefreshing(true);
      else {
        setLoading(true);
        setRefreshing(false);
      }
      try {
        const response = await fetchMetrics(tenant);
        setMetrics(response);
        setError(null);
      } catch (err) {
        setError(err instanceof ApiError ? err.message : 'Could not load metrics.');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [tenant],
  );

  useEffect(() => {
    setMetrics(null);
    setError(null);
    void load(false);
    const timer = window.setInterval(() => {
      void load(true);
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [load]);

  const tenantLine =
    metrics !== null
      ? `Tenant ${metrics.key_hash_prefix} · ${metrics.tenant.source === 'demo' ? 'demo tenant' : 'explicit tenant'}`
      : null;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">Recovery overview</h1>
          <p className="mt-1.5 text-sm text-ink-muted">
            {tenantLine ?? 'Loading tenant'}
            {metrics !== null && ` · Updated ${formatTime(metrics.generated_at)} IST`}
          </p>
        </div>
        <button type="button" onClick={() => void load(true)} disabled={loading || refreshing} className={buttonSecondary}>
          {refreshing ? <Spinner className="h-3.5 w-3.5" /> : <RefreshIcon />}
          Refresh
        </button>
      </div>

      {error !== null && (
        <ErrorNote
          message={error}
          onRetry={() => {
            void load(false);
          }}
        />
      )}

      {loading && metrics === null && (
        <div aria-hidden="true" className="space-y-6">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {Array.from({ length: 4 }).map((_, index) => (
              <div key={index} className="h-[132px] animate-pulse rounded-xl bg-surface-muted motion-reduce:animate-none" />
            ))}
          </div>
          <div className="h-40 animate-pulse rounded-xl bg-surface-muted motion-reduce:animate-none" />
        </div>
      )}

      {metrics !== null && (
        <>
          {metrics.total_ndrs === 0 && metrics.total_conversations === 0 ? (
            <div className="rounded-xl bg-surface p-5 shadow-card ring-1 ring-line">
              <EmptyState
                title="No NDRs for this tenant yet"
                description="Once the poller or eval hooks start a conversation, recovery numbers appear here on the next refresh."
              />
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
                <KpiCard
                  label="Agent-resolved"
                  value={formatNumber(metrics.agent_resolved)}
                  side={`${formatPercent(metrics.agent_resolved_pct)} of conversations`}
                  caption={`Committed reattempts, address fixes and prepaid links across ${formatNumber(metrics.total_conversations)} conversations. Proxy for rescued shipments.`}
                />
                <KpiCard
                  label="Contacted within 30 min"
                  value={formatPercent(metrics.contacted_within_30_min_pct)}
                  caption={`${formatNumber(metrics.contacted_within_30_min)} of ${formatNumber(metrics.total_ndrs)} NDRs got first contact within 30 minutes of the failed attempt.`}
                />
                <KpiCard
                  label="Time to resolve"
                  value={formatDuration(metrics.ttr?.median_seconds)}
                  side={metrics.ttr !== null ? 'median' : undefined}
                  caption={
                    metrics.ttr === null
                      ? 'No resolved conversations yet.'
                      : `p90 ${formatDuration(metrics.ttr.p90_seconds)} across ${metrics.ttr.sample_size} resolved ${
                          metrics.ttr.sample_size === 1 ? 'shipment' : 'shipments'
                        }${metrics.ttr.fallback_count > 0 ? `, ${metrics.ttr.fallback_count} using start time fallback` : ''}.`
                  }
                />
                <KpiCard
                  label="Cost per resolved"
                  value={formatInr(metrics.cost_per_agent_resolved.llm_only_inr, { compactSmall: true })}
                  side={metrics.cost_per_agent_resolved.llm_only_inr !== null ? 'LLM only' : undefined}
                  caption={
                    metrics.cost_per_agent_resolved.llm_only_inr === null
                      ? 'Appears once a shipment is resolved by the agent.'
                      : `Loaded at ${formatInr(metrics.cost_per_agent_resolved.infra_cost_per_conversation_inr)} infra per conversation: ${formatInr(
                          metrics.cost_per_agent_resolved.loaded_inr,
                        )}. Target is under ₹10 LLM-only.`
                  }
                />
              </div>

              <section className={`${cardClass} p-5 sm:p-6`}>
                <h2 className="text-sm font-semibold text-ink">Operations</h2>
                <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-5 sm:grid-cols-3 xl:grid-cols-5">
                  <OperationStat label="Total NDRs" value={formatNumber(metrics.total_ndrs)} />
                  <OperationStat label="Conversations" value={formatNumber(metrics.total_conversations)} />
                  <OperationStat label="Contacted" value={formatNumber(metrics.contacted)} />
                  <OperationStat label="Handoffs waiting" value={formatNumber(metrics.handoffs)} tone={metrics.handoffs > 0 ? 'warn' : 'default'} />
                  <OperationStat label="Opt-outs" value={formatNumber(metrics.opt_outs)} />
                  <OperationStat
                    label="TMS write failures"
                    value={formatNumber(metrics.tms_write_failures)}
                    tone={metrics.tms_write_failures > 0 ? 'danger' : 'default'}
                  />
                  <OperationStat label="TMS retries" value={formatNumber(metrics.tms_retries)} />
                  <OperationStat
                    label="Pincode lookup retries"
                    value={formatNumber(metrics.pincode_transient_failures)}
                    tone={metrics.pincode_transient_failures > 0 ? 'warn' : 'default'}
                  />
                  <OperationStat label="LLM spend" value={formatInr(metrics.llm_cost_inr, { compactSmall: true })} />
                  <OperationStat label="LLM calls" value={formatNumber(metrics.llm_calls_count)} />
                </dl>
              </section>
            </>
          )}

          <section className={`${cardClass} p-5 sm:p-6`}>
            <h2 className="text-sm font-semibold text-ink">How these are measured</h2>
            <dl className="mt-3.5 grid gap-x-10 gap-y-3 text-[13px] leading-5 text-ink-muted sm:grid-cols-2">
              <div>
                <dt className="font-medium text-ink">Contacted within 30 minutes</dt>
                <dd>Conversations whose first contact time is at most 30 minutes after the NDR failed attempt, divided by all NDRs known for this tenant.</dd>
              </div>
              <div>
                <dt className="font-medium text-ink">Agent-resolved</dt>
                <dd>Committed reattempt, address update or prepaid outcome. It is a proxy for rescued shipments, not confirmed delivery or avoided RTO.</dd>
              </div>
              <div>
                <dt className="font-medium text-ink">Time to resolve</dt>
                <dd>Commit time minus the NDR failed attempt time. When the attempt time is missing, the conversation start time is used and counted as a fallback.</dd>
              </div>
              <div>
                <dt className="font-medium text-ink">Cost per agent-resolved shipment</dt>
                <dd>All LLM call cost for the tenant divided by agent-resolved outcomes. The loaded figure adds the configured infra cost per conversation.</dd>
              </div>
            </dl>
            <p className="mt-4 text-xs text-ink-muted">
              Every metric and list on this console is filtered by the selected tenant key hash.
            </p>
          </section>
        </>
      )}
    </div>
  );
}
