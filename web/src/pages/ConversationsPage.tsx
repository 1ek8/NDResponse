import { useCallback, useEffect, useState, type MouseEvent } from 'react';
import {
  ApiError,
  fetchBrands,
  fetchConversations,
  type ConversationListResponse,
} from '../api';
import {
  formatDateTime,
  formatRelative,
  formatTime,
  languageLabel,
  outcomeLabel,
  reasonLabel,
  statusLabel,
  statusTone,
} from '../format';
import { navigate } from '../router';
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  EmptyState,
  ErrorNote,
  RefreshIcon,
  SelectInput,
  SkeletonRows,
  Spinner,
  StatusMark,
  buttonQuiet,
  cardClass,
} from '../ui';

interface ConversationsPageProps {
  tenant: string | null;
}

const REASONS = [
  'CUSTOMER_NOT_REACHABLE',
  'COD_NOT_READY',
  'CUSTOMER_REFUSED',
  'FUTURE_DELIVERY_REQUESTED',
  'ADDRESS_ISSUE',
] as const;

const STATUSES = [
  'awaiting_customer',
  'awaiting_confirm',
  'closed',
  'handoff',
  'write_failed',
  'opted_out',
  'rto_closed',
  'closed_polite',
] as const;

const OUTCOMES = [
  'reattempt',
  'address_update',
  'prepaid',
  'rto',
  'opt_out',
  'no_reply',
  'close_politely',
  'redirect',
  'no_promise',
] as const;

const LANGUAGES = ['en', 'hinglish', 'hi', 'ta'] as const;

interface FilterState {
  awb: string;
  reason: string;
  status: string;
  outcome: string;
  language: string;
  brand: string;
  mode: string;
  needsHuman: boolean;
  sort: 'newest' | 'oldest' | 'updated';
  page: number;
}

const INITIAL_FILTERS: FilterState = {
  awb: '',
  reason: '',
  status: '',
  outcome: '',
  language: '',
  brand: '',
  mode: '',
  needsHuman: false,
  sort: 'newest',
  page: 1,
};

const PAGE_SIZE = 20;

export function ConversationsPage({ tenant }: ConversationsPageProps) {
  const [filters, setFilters] = useState<FilterState>(INITIAL_FILTERS);
  const [debouncedAwb, setDebouncedAwb] = useState('');
  const [data, setData] = useState<ConversationListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [brands, setBrands] = useState<string[]>([]);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedAwb(filters.awb.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [filters.awb]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetchBrands();
        if (!cancelled) setBrands(response.brands.map((brand) => brand.brand).sort((a, b) => a.localeCompare(b)));
      } catch {
        // Brand filter is a convenience; the list still works without options.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    setData(null);
    setFilters((current) => ({ ...current, page: 1 }));
  }, [tenant]);

  const load = useCallback(
    async (silent: boolean) => {
      if (silent) setRefreshing(true);
      else setLoading(true);
      try {
        const response = await fetchConversations(tenant, {
          ...(debouncedAwb.length > 0 ? { awb: debouncedAwb } : {}),
          ...(filters.reason.length > 0 ? { reason: filters.reason } : {}),
          ...(filters.status.length > 0 ? { status: filters.status } : {}),
          ...(filters.outcome.length > 0 ? { outcome: filters.outcome } : {}),
          ...(filters.language.length > 0 ? { language: filters.language } : {}),
          ...(filters.brand.length > 0 ? { brand: filters.brand } : {}),
          ...(filters.mode.length > 0 ? { mode: filters.mode } : {}),
          ...(filters.needsHuman ? { needs_human: true } : {}),
          sort: filters.sort,
          page: filters.page,
          page_size: PAGE_SIZE,
        });
        setData(response);
        setError(null);
      } catch (err) {
        setError(err instanceof ApiError ? err.message : 'Could not load conversations.');
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [
      tenant,
      debouncedAwb,
      filters.reason,
      filters.status,
      filters.outcome,
      filters.language,
      filters.brand,
      filters.mode,
      filters.needsHuman,
      filters.sort,
      filters.page,
    ],
  );

  useEffect(() => {
    void load(false);
    const timer = window.setInterval(() => {
      void load(true);
    }, 8000);
    return () => window.clearInterval(timer);
  }, [load]);

  const hasActiveFilters =
    debouncedAwb.length > 0 ||
    filters.reason.length > 0 ||
    filters.status.length > 0 ||
    filters.outcome.length > 0 ||
    filters.language.length > 0 ||
    filters.brand.length > 0 ||
    filters.mode.length > 0 ||
    filters.needsHuman;

  function update<K extends keyof FilterState>(key: K, value: FilterState[K]): void {
    setFilters((current) => ({ ...current, [key]: value, page: 1 }));
  }

  function clearFilters(): void {
    setFilters({ ...INITIAL_FILTERS, sort: filters.sort });
  }

  function openConversation(event: MouseEvent<HTMLAnchorElement>, id: string): void {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    navigate(`/conversations/${encodeURIComponent(id)}`);
  }

  const total = data?.total ?? 0;
  const page = data?.page ?? filters.page;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const start = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const end = Math.min(total, page * PAGE_SIZE);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[24px] font-semibold tracking-[-0.03em] text-ink">Conversations</h1>
          <p className="mt-1 text-[13px] text-ink3">
            {data !== null
              ? `${total} ${total === 1 ? 'conversation' : 'conversations'} · updated ${formatTime(new Date().toISOString())} IST`
              : 'Loading conversations'}
          </p>
        </div>
        <button type="button" onClick={() => void load(true)} disabled={loading || refreshing} className={buttonQuiet}>
          {refreshing ? <Spinner /> : <RefreshIcon size={16} />}
          Refresh
        </button>
      </div>

      <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center" aria-label="Conversation filters">
        <input
          type="search"
          value={filters.awb}
          onChange={(event) => update('awb', event.target.value)}
          placeholder="Search AWB"
          aria-label="Search AWB"
          className="field col-span-2 w-full sm:col-span-1 sm:w-[190px]"
        />
        <SelectInput
          aria-label="Reason"
          value={filters.reason}
          onChange={(event) => update('reason', event.target.value)}
          className="w-full sm:w-[150px]"
        >
          <option value="">All reasons</option>
          {REASONS.map((reason) => (
            <option key={reason} value={reason}>
              {reasonLabel(reason)}
            </option>
          ))}
        </SelectInput>
        <SelectInput
          aria-label="Status"
          value={filters.status}
          onChange={(event) => update('status', event.target.value)}
          className="w-full sm:w-[145px]"
        >
          <option value="">All statuses</option>
          {STATUSES.map((status) => (
            <option key={status} value={status}>
              {statusLabel(status)}
            </option>
          ))}
        </SelectInput>
        <SelectInput
          aria-label="Outcome"
          value={filters.outcome}
          onChange={(event) => update('outcome', event.target.value)}
          className="w-full sm:w-[150px]"
        >
          <option value="">Any outcome</option>
          {OUTCOMES.map((outcome) => (
            <option key={outcome} value={outcome}>
              {outcomeLabel(outcome)}
            </option>
          ))}
        </SelectInput>
        <SelectInput
          aria-label="Language"
          value={filters.language}
          onChange={(event) => update('language', event.target.value)}
          className="w-full sm:w-[118px]"
        >
          <option value="">Any language</option>
          {LANGUAGES.map((language) => (
            <option key={language} value={language}>
              {languageLabel(language)}
            </option>
          ))}
        </SelectInput>
        <SelectInput
          aria-label="Brand"
          value={filters.brand}
          onChange={(event) => update('brand', event.target.value)}
          className="w-full sm:w-[145px]"
        >
          <option value="">All brands</option>
          {brands.map((brand) => (
            <option key={brand} value={brand}>
              {brand}
            </option>
          ))}
        </SelectInput>
        <SelectInput
          aria-label="Handled by"
          value={filters.mode}
          onChange={(event) => update('mode', event.target.value)}
          className="w-full sm:w-[130px]"
        >
          <option value="">All handlers</option>
          <option value="agent">Assistant</option>
          <option value="human">Desk agent</option>
        </SelectInput>
        <SelectInput
          aria-label="Sort"
          value={filters.sort}
          onChange={(event) => update('sort', event.target.value as FilterState['sort'])}
          className="w-full sm:w-[138px]"
        >
          <option value="newest">Newest first</option>
          <option value="oldest">Oldest first</option>
          <option value="updated">Recently updated</option>
        </SelectInput>
        <button
          type="button"
          aria-pressed={filters.needsHuman}
          onClick={() => update('needsHuman', !filters.needsHuman)}
          className={`inline-flex h-10 items-center justify-center gap-2 rounded-[11px] px-3 text-[13px] font-medium transition-colors ${
            filters.needsHuman
              ? 'bg-well text-ink shadow-[inset_0_0_0_1px_var(--hair-strong)]'
              : 'text-ink3 hover:bg-well hover:text-ink'
          }`}
        >
          <span
            aria-hidden="true"
            className={`h-1.5 w-1.5 rounded-full ${filters.needsHuman ? 'bg-hue-orange' : 'bg-ink4/50'}`}
          />
          Needs desk
        </button>
        {hasActiveFilters && (
          <button
            type="button"
            onClick={clearFilters}
            className="h-10 rounded-[10px] px-2.5 text-[13px] font-medium text-ink3 underline decoration-hairline-strong underline-offset-4 hover:text-ink"
          >
            Clear filters
          </button>
        )}
      </div>

      {error !== null && (
        <ErrorNote
          message={error}
          onRetry={() => {
            void load(false);
          }}
        />
      )}

      <section className={`${cardClass} overflow-hidden`} aria-label="Conversation list">
        {loading && data === null ? (
          <div className="p-4">
            <SkeletonRows rows={6} />
          </div>
        ) : data === null ? null : data.conversations.length === 0 ? (
          <EmptyState
            title={hasActiveFilters ? 'No conversations match these filters' : 'No conversations in this tenant yet'}
            description={
              hasActiveFilters
                ? 'Try a wider filter, or clear them to see every conversation in this tenant.'
                : 'Start one with the eval hooks or let the poller pick up new NDRs. New rows appear here automatically.'
            }
            action={
              hasActiveFilters ? (
                <button type="button" onClick={clearFilters} className="text-[13px] font-medium text-ink underline decoration-hairline-strong underline-offset-4 hover:decoration-ink">
                  Clear filters
                </button>
              ) : undefined
            }
          />
        ) : (
          <div className={loading ? 'opacity-60 transition-opacity' : undefined}>
            <div className="hidden border-b border-hairline px-5 py-2.5 text-[12px] text-ink4 md:grid md:grid-cols-[minmax(0,1fr)_150px_150px_92px] md:items-center md:gap-4">
              <span>Conversation</span>
              <span>Status</span>
              <span>Outcome</span>
              <span className="text-right">Updated</span>
            </div>
            <ul>
              {data.conversations.map((conversation) => (
                <li key={conversation.id} className="border-b border-hairline last:border-b-0">
                  <a
                    href={`/conversations/${encodeURIComponent(conversation.id)}`}
                    onClick={(event) => openConversation(event, conversation.id)}
                    className="grid grid-cols-1 gap-x-4 gap-y-2 px-5 py-3.5 transition-colors hover:bg-well/60 md:grid-cols-[minmax(0,1fr)_150px_150px_92px] md:items-center"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-[14px] text-ink">
                        <span className="font-medium">{conversation.brand}</span>
                        <span className="ml-2 text-ink3">{reasonLabel(conversation.reason_code)}</span>
                      </p>
                      <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-ink3">
                        <span className="font-mono text-[11.5px]">{conversation.awb}</span>
                        <span aria-hidden="true">·</span>
                        <span>{languageLabel(conversation.language)}</span>
                        <span aria-hidden="true">·</span>
                        <span>
                          {conversation.started_via === 'poller'
                            ? 'Poller'
                            : conversation.started_via === 'eval_hook'
                              ? 'Eval hook'
                              : conversation.started_via}
                        </span>
                      </p>
                    </div>
                    <div className="flex items-center">
                      {conversation.mode === 'human' ? (
                        <StatusMark tone="accent">Desk handling</StatusMark>
                      ) : (
                        <StatusMark tone={statusTone(conversation.status)}>{statusLabel(conversation.status)}</StatusMark>
                      )}
                    </div>
                    <p className={`text-[13px] ${conversation.outcome_action === null ? 'text-ink4' : 'text-ink2'}`}>
                      {conversation.outcome_action === null ? '—' : outcomeLabel(conversation.outcome_action)}
                    </p>
                    <p className="text-[12.5px] text-ink3 md:text-right" title={formatDateTime(conversation.updated_at)}>
                      {formatRelative(conversation.updated_at)}
                    </p>
                  </a>
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>

      {data !== null && total > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-[12.5px] text-ink3">
            Showing {start}–{end} of {total}
          </p>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setFilters((current) => ({ ...current, page: Math.max(1, current.page - 1) }))}
              disabled={page <= 1 || loading}
              className={buttonQuiet}
            >
              <ChevronLeftIcon size={16} />
              Previous
            </button>
            <span className="px-1.5 text-[12.5px] tabular-nums text-ink3">
              {page} / {totalPages}
            </span>
            <button
              type="button"
              onClick={() => setFilters((current) => ({ ...current, page: Math.min(totalPages, current.page + 1) }))}
              disabled={page >= totalPages || loading}
              className={buttonQuiet}
            >
              Next
              <ChevronRightIcon size={16} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
