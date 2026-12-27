import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ApiError, fetchMetrics, type Metrics } from '../api';
import {
  formatDuration,
  formatInr,
  formatNumber,
  formatPercent,
  formatTime,
} from '../format';
import { Flow } from '../lib/flow';
import { navigate } from '../router';
import {
  AlertIcon,
  EmptyState,
  ErrorNote,
  Pill,
  RefreshIcon,
  Spinner,
  buttonQuiet,
  cardClass,
} from '../ui';

interface OverviewPageProps {
  tenant: string | null;
}

function MetricCell({
  label,
  value,
  side,
  caption,
}: {
  label: string;
  value: ReactNode;
  side?: ReactNode;
  caption?: ReactNode;
}) {
  return (
    <div className="bg-card p-5">
      <p className="text-[12.5px] text-ink3">{label}</p>
      <div className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span className="text-[32px] font-semibold leading-none tracking-[-0.03em] text-ink">{value}</span>
        {side !== undefined && <span className="text-[12.5px] text-ink3">{side}</span>}
      </div>
      {caption !== undefined && <p className="mt-2 text-[12.5px] leading-[1.45] text-ink3">{caption}</p>}
    </div>
  );
}

function SmallStat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="bg-card px-4 py-3.5">
      <dt className="text-[12px] text-ink3">{label}</dt>
      <dd className="mt-1 text-[17px] font-semibold leading-tight tracking-[-0.02em] text-ink">{children}</dd>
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

  const scopeLine =
    metrics !== null
      ? `Tenant ${metrics.key_hash_prefix} · ${metrics.tenant.source === 'demo' ? 'demo' : 'explicit'} · updated ${formatTime(metrics.generated_at)} IST`
      : 'Loading tenant';

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[24px] font-semibold tracking-[-0.03em] text-ink">Recovery overview</h1>
          <p className="mt-1 text-[13px] text-ink3">{scopeLine}</p>
        </div>
        <button type="button" onClick={() => void load(true)} disabled={loading || refreshing} className={buttonQuiet}>
          {refreshing ? <Spinner /> : <RefreshIcon size={16} />}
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
        <div aria-hidden="true" className="space-y-5">
          <div className="card h-[220px] animate-pulse bg-well/40 motion-reduce:animate-none" />
          <div className="card h-[110px] animate-pulse bg-well/40 motion-reduce:animate-none" />
        </div>
      )}

      {metrics !== null && (
        <>
          {metrics.total_ndrs === 0 && metrics.total_conversations === 0 ? (
            <div className={`${cardClass} px-4 py-4`}>
              <EmptyState
                title="No NDRs for this tenant yet"
                description="Start a conversation through the eval hooks or let the poller pick up new NDRs. Numbers appear here on the next refresh."
              />
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-[14px] text-ink2">
                <span>
                  <span className="font-medium text-ink">{metrics.agent_resolved}</span> of{' '}
                  {metrics.total_conversations} conversations resolved by the agent
                </span>
                <span className="text-ink4" aria-hidden="true">
                  ·
                </span>
                <span>
                  {metrics.contacted_within_30_min} of {metrics.total_ndrs} NDRs contacted within 30 minutes
                </span>
              </div>

              {(metrics.handoffs > 0 || metrics.tms_write_failures > 0 || metrics.pincode_transient_failures > 0) && (
                <section className={`${cardClass} flex flex-wrap items-center justify-between gap-3 px-5 py-3.5`}>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px] text-ink2">
                    {metrics.handoffs > 0 && (
                      <span className="flex items-center gap-2">
                        <AlertIcon size={16} className="text-hue-orange" />
                        {metrics.handoffs} {metrics.handoffs === 1 ? 'conversation needs' : 'conversations need'} the desk
                        <Pill tone="warn">{metrics.handoffs}</Pill>
                      </span>
                    )}
                    {metrics.tms_write_failures > 0 && (
                      <span className="flex items-center gap-2">
                        <AlertIcon size={16} className="text-hue-red" />
                        {metrics.tms_write_failures} TMS write {metrics.tms_write_failures === 1 ? 'failure' : 'failures'}
                        <Pill tone="danger">{metrics.tms_write_failures}</Pill>
                      </span>
                    )}
                    {metrics.pincode_transient_failures > 0 && (
                      <span className="flex items-center gap-2">
                        <AlertIcon size={16} className="text-hue-orange" />
                        {metrics.pincode_transient_failures} pincode lookup{' '}
                        {metrics.pincode_transient_failures === 1 ? 'retry' : 'retries'}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => navigate('/conversations')}
                    className="text-[13px] font-medium text-ink underline decoration-hairline-strong underline-offset-4 hover:decoration-ink"
                  >
                    Open conversations
                  </button>
                </section>
              )}

              <section className={`${cardClass} overflow-hidden`} aria-label="Recovery summary">
                <p className="px-5 pt-4 text-[12.5px] text-ink3">
                  All {formatNumber(metrics.total_ndrs)} NDRs and {formatNumber(metrics.total_conversations)} conversations in
                  this tenant, since the first poll or hook.
                </p>
                <div className="mt-3 grid grid-cols-2 gap-px bg-hairline sm:grid-cols-4">
                  <MetricCell
                    label="Agent-resolved"
                    value={
                      <Flow
                        value={metrics.agent_resolved}
                        format={(value) => formatNumber(value)}
                        className="text-[32px] font-semibold leading-none tracking-[-0.03em] text-ink"
                      />
                    }
                    side={`${formatPercent(metrics.agent_resolved_pct)} of conversations`}
                    caption="Committed reattempts, address fixes and prepaid links. Proxy for rescued shipments."
                  />
                  <MetricCell
                    label="Contacted within 30 min"
                    value={
                      <Flow
                        value={Math.round(metrics.contacted_within_30_min_pct * 10)}
                        format={(value) => formatPercent(value / 10)}
                        className="text-[32px] font-semibold leading-none tracking-[-0.03em] text-ink"
                      />
                    }
                    side={`${formatNumber(metrics.contacted_within_30_min)} of ${formatNumber(metrics.total_ndrs)} NDRs`}
                    caption="First contact within 30 minutes of the failed attempt."
                  />
                  <MetricCell
                    label="Time to resolve"
                    value={
                      <Flow
                        value={metrics.ttr?.median_seconds ?? 0}
                        format={(value) => (metrics.ttr === null ? '—' : formatDuration(value))}
                        className="text-[32px] font-semibold leading-none tracking-[-0.03em] text-ink"
                      />
                    }
                    side={metrics.ttr !== null ? 'median' : undefined}
                    caption={
                      metrics.ttr === null
                        ? 'No resolved conversations yet.'
                        : `p90 ${formatDuration(metrics.ttr.p90_seconds)} across ${metrics.ttr.sample_size} resolved${
                            metrics.ttr.fallback_count > 0 ? `, ${metrics.ttr.fallback_count} using start time` : ''
                          }.`
                    }
                  />
                  <MetricCell
                    label="Cost per resolved"
                    value={
                      metrics.cost_per_agent_resolved.llm_only_inr === null ? (
                        <span className="text-[32px] font-semibold leading-none tracking-[-0.03em] text-ink">—</span>
                      ) : (
                        <Flow
                          value={Math.round(metrics.cost_per_agent_resolved.llm_only_inr * 100)}
                          format={(value) => formatInr(value / 100)}
                          className="text-[32px] font-semibold leading-none tracking-[-0.03em] text-ink"
                        />
                      )
                    }
                    side={metrics.cost_per_agent_resolved.llm_only_inr !== null ? 'LLM only' : undefined}
                    caption={
                      metrics.cost_per_agent_resolved.llm_only_inr === null
                        ? 'Appears once a shipment is resolved by the agent.'
                        : `Loaded ${formatInr(metrics.cost_per_agent_resolved.loaded_inr)} with ${formatInr(
                            metrics.cost_per_agent_resolved.infra_cost_per_conversation_inr,
                          )} infra per conversation. Target is under ₹10 LLM-only.`
                    }
                  />
                </div>
              </section>

              <section className="overflow-hidden rounded-[14px] bg-hairline shadow-[0_0_0_1px_var(--hair)]" aria-label="Operations">
                <dl className="grid grid-cols-2 gap-px bg-hairline sm:grid-cols-4">
                  <SmallStat label="Total NDRs">
                    <Flow value={metrics.total_ndrs} format={(value) => formatNumber(value)} />
                  </SmallStat>
                  <SmallStat label="Conversations">
                    <Flow value={metrics.total_conversations} format={(value) => formatNumber(value)} />
                  </SmallStat>
                  <SmallStat label="Contacted">
                    <Flow value={metrics.contacted} format={(value) => formatNumber(value)} />
                  </SmallStat>
                  <SmallStat label="Opt-outs">
                    <Flow value={metrics.opt_outs} format={(value) => formatNumber(value)} />
                  </SmallStat>
                  <SmallStat label="TMS write failures">
                    <Flow value={metrics.tms_write_failures} format={(value) => formatNumber(value)} />
                  </SmallStat>
                  <SmallStat label="TMS retries">
                    <Flow value={metrics.tms_retries} format={(value) => formatNumber(value)} />
                  </SmallStat>
                  <SmallStat label="Pincode retries">
                    <Flow value={metrics.pincode_transient_failures} format={(value) => formatNumber(value)} />
                  </SmallStat>
                  <SmallStat label="LLM spend">
                    <Flow
                      value={Math.round(metrics.llm_cost_inr * 10000)}
                      format={(value) => formatInr(value / 10000, { compactSmall: true })}
                    />
                  </SmallStat>
                </dl>
              </section>
            </>
          )}

          <details className="group px-1 text-[12.5px] text-ink3">
            <summary className="cursor-pointer list-none font-medium text-ink3 underline decoration-hairline-strong underline-offset-4 transition-colors hover:text-ink hover:decoration-ink">
              How these numbers are measured
            </summary>
            <dl className="mt-3 grid gap-x-8 gap-y-3 border-t border-hairline pt-3 sm:grid-cols-2">
              <div>
                <dt className="font-medium text-ink2">Contacted within 30 minutes</dt>
                <dd>Conversations whose first contact is at most 30 minutes after the failed attempt, divided by all NDRs in this tenant.</dd>
              </div>
              <div>
                <dt className="font-medium text-ink2">Agent-resolved</dt>
                <dd>Committed reattempt, address update or prepaid outcome. Proxy for rescued shipments, not confirmed delivery or avoided RTO.</dd>
              </div>
              <div>
                <dt className="font-medium text-ink2">Time to resolve</dt>
                <dd>Commit time minus the failed attempt time. Missing attempt times fall back to conversation start time and are counted.</dd>
              </div>
              <div>
                <dt className="font-medium text-ink2">Cost per resolved shipment</dt>
                <dd>All LLM call cost for the tenant divided by agent-resolved outcomes. Loaded adds the configured infra cost per conversation.</dd>
              </div>
            </dl>
            <p className="mt-3">Every metric and list here is filtered by the selected tenant key hash.</p>
          </details>
        </>
      )}
    </div>
  );
}
