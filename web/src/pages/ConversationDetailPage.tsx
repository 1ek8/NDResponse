import { useCallback, useEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import {
  ApiError,
  fetchConversationDetail,
  resumeConversation,
  sendOperatorMessage,
  takeoverConversation,
  type ConsoleDetail,
  type ConsoleTimelineEvent,
} from '../api';
import {
  formatDateTime,
  formatInr,
  formatOutcomePayload,
  formatRelative,
  formatTime,
  humanize,
  languageLabel,
  outcomeLabel,
  reasonLabel,
  statusLabel,
  statusTone,
} from '../format';
import { navigate } from '../router';
import {
  ArrowLeftIcon,
  ErrorNote,
  ExternalIcon,
  SendIcon,
  Spinner,
  StatusBadge,
  buttonGhost,
  buttonPrimary,
  buttonSecondary,
  cardClass,
  inputClass,
} from '../ui';

interface ConversationDetailPageProps {
  conversationId: string;
  tenant: string | null;
  csrf: string;
}

function reconciliationMethod(timeline: ConsoleTimelineEvent[]): string | null {
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    const event = timeline[index];
    if (event?.type !== 'tms_write_applied') continue;
    const payload = event.payload;
    if (payload !== null && typeof payload === 'object') {
      const method = (payload as { reconciliation_method?: unknown }).reconciliation_method;
      if (typeof method === 'string') return method;
    }
  }
  return null;
}

function writeTone(status: string): 'good' | 'danger' | 'warn' | 'neutral' {
  if (status === 'applied') return 'good';
  if (status === 'failed') return 'danger';
  if (status === 'needs_review') return 'warn';
  return 'neutral';
}

function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? 'null';
  } catch {
    return String(value);
  }
}

function BackLink() {
  function handleClick(event: MouseEvent<HTMLAnchorElement>) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    navigate('/conversations');
  }
  return (
    <a href="/conversations" onClick={handleClick} className={`${buttonGhost} -ml-2 mb-4`}>
      <ArrowLeftIcon size={16} />
      All conversations
    </a>
  );
}

export function ConversationDetailPage({ conversationId, tenant, csrf }: ConversationDetailPageProps) {
  const [detail, setDetail] = useState<ConsoleDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'takeover' | 'resume' | null>(null);
  const [operatorText, setOperatorText] = useState('');
  const [sendingOperator, setSendingOperator] = useState(false);
  const [operatorError, setOperatorError] = useState<string | null>(null);
  const hasLoadedRef = useRef(false);

  const load = useCallback(
    async (silent: boolean) => {
      if (!silent) setLoading(true);
      try {
        const response = await fetchConversationDetail(tenant, conversationId);
        hasLoadedRef.current = true;
        setDetail(response);
        setError(null);
      } catch (err) {
        const message =
          err instanceof ApiError && err.status === 404
            ? 'Conversation not found in this tenant.'
            : err instanceof ApiError
              ? err.message
              : 'Could not load this conversation.';
        if (!silent || !hasLoadedRef.current) setError(message);
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [tenant, conversationId],
  );

  useEffect(() => {
    hasLoadedRef.current = false;
    setDetail(null);
    setError(null);
    setActionError(null);
    setOperatorError(null);
    setOperatorText('');
    void load(false);
    const timer = window.setInterval(() => {
      void load(true);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [load]);

  async function handleTakeover() {
    if (busy !== null) return;
    setBusy('takeover');
    setActionError(null);
    try {
      await takeoverConversation(tenant, conversationId, csrf);
      await load(true);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Takeover failed. Try again.');
    } finally {
      setBusy(null);
    }
  }

  async function handleResume() {
    if (busy !== null) return;
    setBusy('resume');
    setActionError(null);
    try {
      await resumeConversation(tenant, conversationId, csrf);
      await load(true);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : 'Resume failed. Try again.');
    } finally {
      setBusy(null);
    }
  }

  async function handleSendOperator(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = operatorText.trim();
    if (text.length === 0 || sendingOperator) return;
    setSendingOperator(true);
    setOperatorError(null);
    try {
      await sendOperatorMessage(tenant, conversationId, csrf, text);
      setOperatorText('');
      await load(true);
    } catch (err) {
      setOperatorError(err instanceof ApiError ? err.message : 'Message could not be sent.');
    } finally {
      setSendingOperator(false);
    }
  }

  if (loading && detail === null) {
    return (
      <div>
        <BackLink />
        <div className="flex items-center gap-3 py-10 text-sm text-ink-muted">
          <Spinner />
          Loading conversation
        </div>
      </div>
    );
  }

  if (detail === null) {
    return (
      <div>
        <BackLink />
        <ErrorNote
          message={error ?? 'Conversation could not be loaded.'}
          onRetry={() => {
            void load(false);
          }}
        />
      </div>
    );
  }

  const { conversation, ndr, messages, timeline, tms_writes: writes, llm_calls: llmCalls } = detail;
  const outcomeLines = formatOutcomePayload(conversation.outcomeAction, conversation.outcomePayload);
  const reconMethod = reconciliationMethod(timeline);
  const canTakeOver = conversation.mode === 'agent' && conversation.status !== 'opted_out';
  const canMessage = conversation.mode === 'human' && conversation.status !== 'opted_out';

  return (
    <div>
      <BackLink />

      {error !== null && (
        <div className="mb-4">
          <ErrorNote
            message={error}
            onRetry={() => {
              void load(false);
            }}
          />
        </div>
      )}

      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight text-ink">
            {conversation.brand}
            <span className="ml-2 font-normal text-ink-muted">{reasonLabel(conversation.reasonCode)}</span>
          </h1>
          <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-ink-muted">
            <span className="font-mono text-[13px]">{conversation.awb}</span>
            <span aria-hidden="true">·</span>
            <span>{languageLabel(conversation.language)}</span>
            <span aria-hidden="true">·</span>
            <span>Brand rules v{conversation.brandConfigVersion}</span>
            <span aria-hidden="true">·</span>
            <span>Updated {formatRelative(conversation.updatedAt)}</span>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canTakeOver && (
            <button type="button" onClick={() => void handleTakeover()} disabled={busy !== null} className={buttonPrimary}>
              {busy === 'takeover' && <Spinner className="border-on-accent/40 border-t-on-accent" />}
              Take over
            </button>
          )}
          {conversation.mode === 'human' && (
            <button type="button" onClick={() => void handleResume()} disabled={busy !== null} className={buttonSecondary}>
              {busy === 'resume' && <Spinner className="h-3.5 w-3.5" />}
              Resume assistant
            </button>
          )}
          <a
            href={`/c/${encodeURIComponent(conversation.publicToken)}`}
            target="_blank"
            rel="noreferrer"
            className={buttonSecondary}
          >
            Customer chat
            <ExternalIcon />
          </a>
        </div>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        {conversation.mode === 'human' ? (
          <StatusBadge tone="accent">Desk handling</StatusBadge>
        ) : (
          <StatusBadge tone={statusTone(conversation.status)}>{statusLabel(conversation.status)}</StatusBadge>
        )}
        <StatusBadge tone={conversation.outcomeAction === null ? 'neutral' : 'good'}>
          {outcomeLabel(conversation.outcomeAction)}
        </StatusBadge>
      </div>

      {actionError !== null && (
        <div className="mt-4">
          <ErrorNote message={actionError} />
        </div>
      )}

      <div className="mt-5 space-y-3">
        {conversation.mode === 'human' && conversation.status !== 'opted_out' && (
          <div className="rounded-lg border border-accent/25 bg-accent-soft px-4 py-3 text-sm text-accent">
            You are handling this conversation. The assistant is paused and customer replies appear in this thread.
          </div>
        )}
        {conversation.status === 'write_failed' && (
          <div className="rounded-lg border border-danger/25 bg-danger-soft px-4 py-3 text-sm text-danger">
            TMS write failed after retries. The customer was told the delivery desk will follow up. No second write will be sent automatically.
          </div>
        )}
        {conversation.status === 'handoff' && (
          <div className="rounded-lg border border-warn/25 bg-warn-soft px-4 py-3 text-sm text-warn">
            Waiting for a person to follow up. The assistant stays silent unless you resume it.
          </div>
        )}
        {conversation.status === 'opted_out' && (
          <div className="rounded-lg border border-line bg-surface-muted px-4 py-3 text-sm text-ink-muted">
            Customer opted out. Reminders are cancelled and messaging is disabled.
          </div>
        )}
      </div>

      <div className="mt-6 grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_360px] xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="min-w-0 space-y-6">
          <section className={cardClass}>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-5 py-3.5">
              <h2 className="text-sm font-semibold text-ink">Conversation</h2>
              <p className="text-xs text-ink-muted">
                {messages.length} {messages.length === 1 ? 'message' : 'messages'} · First contact {formatDateTime(conversation.firstContactedAt)}
              </p>
            </div>
            <div className="max-h-[440px] space-y-3 overflow-y-auto bg-paper p-4 sm:p-5">
              {messages.length === 0 && <p className="py-6 text-center text-sm text-ink-muted">No messages yet.</p>}
              {messages.map((message) => {
                if (message.sender === 'system') {
                  return (
                    <p key={message.id} className="text-center text-xs text-ink-faint">
                      {message.text}
                    </p>
                  );
                }
                const mine = message.sender === 'customer';
                const label =
                  message.sender === 'human' ? 'Desk' : message.sender === 'agent' ? 'Assistant' : '';
                return (
                  <div key={message.id} className={`flex flex-col ${mine ? 'items-end' : 'items-start'}`}>
                    <div
                      className={[
                        'max-w-[88%] whitespace-pre-wrap break-words px-3.5 py-2.5 text-sm leading-6',
                        mine
                          ? 'rounded-2xl rounded-br-md bg-bubble-customer text-bubble-customer-ink'
                          : 'rounded-2xl rounded-bl-md bg-bubble-agent text-ink ring-1 ring-line',
                      ].join(' ')}
                    >
                      {label.length > 0 && (
                        <p className={`mb-0.5 text-[11px] font-medium ${message.sender === 'human' ? 'text-accent' : 'text-ink-faint'}`}>
                          {label}
                        </p>
                      )}
                      <p>{message.text}</p>
                      <p
                        className={`mt-1 text-right text-[10px] leading-4 ${
                          mine ? 'text-bubble-customer-ink/65' : 'text-ink-faint'
                        }`}
                        title={formatDateTime(message.created_at)}
                      >
                        {formatTime(message.created_at)}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="border-t border-line p-4">
              {canMessage ? (
                <form onSubmit={handleSendOperator} className="space-y-2">
                  <div className="flex items-center gap-2">
                    <label htmlFor="operator-message" className="sr-only">
                      Reply as the delivery desk
                    </label>
                    <input
                      id="operator-message"
                      value={operatorText}
                      onChange={(event) => setOperatorText(event.target.value)}
                      placeholder="Reply as the delivery desk"
                      maxLength={4000}
                      disabled={sendingOperator}
                      className={inputClass}
                    />
                    <button
                      type="submit"
                      disabled={sendingOperator || operatorText.trim().length === 0}
                      className={`${buttonPrimary} shrink-0`}
                    >
                      {sendingOperator ? <Spinner className="border-on-accent/40 border-t-on-accent" /> : <SendIcon size={16} />}
                      Send
                    </button>
                  </div>
                  {operatorError !== null && <ErrorNote message={operatorError} />}
                </form>
              ) : (
                <p className="text-sm text-ink-muted">
                  {conversation.status === 'opted_out'
                    ? 'Messaging is disabled after opt-out.'
                    : conversation.mode === 'agent'
                      ? 'Take over to reply as a person. The assistant handles replies while it is active.'
                      : 'This conversation is closed.'}
                </p>
              )}
            </div>
          </section>

          <section className={cardClass}>
            <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
              <h2 className="text-sm font-semibold text-ink">Timeline</h2>
              <span className="text-xs text-ink-muted">{timeline.length} events</span>
            </div>
            <div className="p-5">
              {timeline.length === 0 ? (
                <p className="text-sm text-ink-muted">No timeline events yet.</p>
              ) : (
                <ol className="relative ml-1.5 space-y-4 border-l border-line pl-5">
                  {timeline.map((event) => (
                    <li key={event.id} className="relative">
                      <span
                        aria-hidden="true"
                        className="absolute -left-[24.5px] top-1.5 h-2 w-2 rounded-full bg-line-strong ring-4 ring-surface"
                      />
                      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                        <p className="text-sm font-medium text-ink">{event.summary}</p>
                        <p className="shrink-0 text-xs text-ink-muted" title={formatDateTime(event.created_at)}>
                          {formatDateTime(event.created_at)}
                        </p>
                      </div>
                      <p className="mt-0.5 text-xs text-ink-muted">
                        {humanize(event.type)} · {event.actor}
                      </p>
                      {event.payload !== null && event.payload !== undefined && (
                        <details className="mt-1.5 text-xs text-ink-muted">
                          <summary className="cursor-pointer select-none hover:text-ink">Event payload</summary>
                          <pre className="mt-1.5 overflow-x-auto rounded-lg bg-surface-muted p-2.5 font-mono text-[11px] leading-5 text-ink">
                            {prettyJson(event.payload)}
                          </pre>
                        </details>
                      )}
                    </li>
                  ))}
                </ol>
              )}
            </div>
          </section>
        </div>

        <div className="min-w-0 space-y-6">
          <section className={`${cardClass} p-5`}>
            <h2 className="text-sm font-semibold text-ink">Outcome</h2>
            {conversation.outcomeAction === null ? (
              <p className="mt-2 text-sm text-ink-muted">No outcome committed yet.</p>
            ) : (
              <>
                <p className="mt-2 text-base font-medium text-ink">{outcomeLabel(conversation.outcomeAction)}</p>
                {outcomeLines.length > 0 && (
                  <ul className="mt-2 space-y-1 text-sm leading-6 text-ink-muted">
                    {outcomeLines.map((line, index) => (
                      <li key={index}>{line}</li>
                    ))}
                  </ul>
                )}
              </>
            )}
            <dl className="mt-4 grid grid-cols-[110px_minmax(0,1fr)] gap-x-3 gap-y-2 text-xs">
              <dt className="text-ink-muted">Committed</dt>
              <dd className="text-ink">{formatDateTime(conversation.committedAt)}</dd>
              <dt className="text-ink-muted">Invite channel</dt>
              <dd className="text-ink">{conversation.inviteChannel ?? 'None'}</dd>
              <dt className="text-ink-muted">First contacted</dt>
              <dd className="text-ink">{formatDateTime(conversation.firstContactedAt)}</dd>
              <dt className="text-ink-muted">Reminders sent</dt>
              <dd className="text-ink tabular-nums">{conversation.reminderCount}</dd>
              <dt className="text-ink-muted">Brand rules</dt>
              <dd className="text-ink">
                v{conversation.brandConfigVersion} · {conversation.brandConfig.tone} tone ·{' '}
                {conversation.brandConfig.languages.map((language) => languageLabel(language)).join(', ')}
              </dd>
              <dt className="text-ink-muted">Allowed actions</dt>
              <dd className="text-ink">
                {conversation.brandConfig.allowed_actions.length === 0
                  ? 'None (handoff only)'
                  : conversation.brandConfig.allowed_actions.map((action) => outcomeLabel(action)).join(', ')}
              </dd>
            </dl>
          </section>

          <section className={cardClass}>
            <div className="border-b border-line px-5 py-3.5">
              <h2 className="text-sm font-semibold text-ink">Shipment</h2>
            </div>
            <div className="p-5">
              {ndr === null ? (
                <p className="text-sm text-ink-muted">NDR data is not cached for this conversation.</p>
              ) : (
                <dl className="grid grid-cols-[104px_minmax(0,1fr)] gap-x-3 gap-y-2.5 text-sm">
                  <dt className="text-ink-muted">Brand</dt>
                  <dd className="text-ink">{ndr.brand}</dd>
                  <dt className="text-ink-muted">Reason</dt>
                  <dd className="text-ink">
                    {reasonLabel(ndr.reason_code)}
                    <span className="mt-0.5 block font-mono text-[10px] text-ink-faint">{ndr.reason_code}</span>
                  </dd>
                  <dt className="text-ink-muted">Courier remark</dt>
                  <dd className="text-ink">{ndr.courier_remark}</dd>
                  <dt className="text-ink-muted">Attempt</dt>
                  <dd className="text-ink tabular-nums">#{ndr.attempt_no}</dd>
                  <dt className="text-ink-muted">Failed attempt</dt>
                  <dd className="text-ink">{formatDateTime(ndr.attempted_at)}</dd>
                  <dt className="text-ink-muted">Payment</dt>
                  <dd className="text-ink">
                    {ndr.payment_mode}
                    {ndr.cod_amount > 0 ? ` · ₹${ndr.cod_amount}` : ''}
                  </dd>
                  <dt className="text-ink-muted">Customer</dt>
                  <dd className="break-words text-ink">{ndr.customer.name}</dd>
                  <dt className="text-ink-muted">Phone</dt>
                  <dd className="text-ink">{ndr.customer.phone}</dd>
                  <dt className="text-ink-muted">Address</dt>
                  <dd className="break-words text-ink">
                    {ndr.address.line1}
                    <span className="block">
                      {ndr.address.city} {ndr.address.pincode}
                    </span>
                  </dd>
                  <dt className="text-ink-muted">Items</dt>
                  <dd className="text-ink">
                    {ndr.items.map((item) => `${item.name} × ${item.qty}`).join(', ')}
                  </dd>
                  <dt className="text-ink-muted">NDR ID</dt>
                  <dd className="break-all font-mono text-xs text-ink">{ndr.ndr_id}</dd>
                </dl>
              )}
            </div>
          </section>

          <section className={cardClass}>
            <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
              <h2 className="text-sm font-semibold text-ink">TMS write-back</h2>
              <span className="text-xs text-ink-muted">{writes.length} recorded</span>
            </div>
            <div className="space-y-5 p-5">
              {writes.length === 0 ? (
                <p className="text-sm text-ink-muted">No TMS write recorded for this conversation.</p>
              ) : (
                writes.map((write) => (
                  <div key={write.id} className="space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-sm font-medium text-ink">{outcomeLabel(write.action)}</p>
                      <StatusBadge tone={writeTone(write.status)}>{humanize(write.status)}</StatusBadge>
                    </div>
                    <dl className="grid grid-cols-[110px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs">
                      <dt className="text-ink-muted">Attempts</dt>
                      <dd className="tabular-nums text-ink">{write.attempts}</dd>
                      <dt className="text-ink-muted">Verified</dt>
                      <dd className="text-ink">{formatDateTime(write.verified_at)}</dd>
                      <dt className="text-ink-muted">Reconciled by</dt>
                      <dd className="text-ink">{reconMethod === null ? '—' : humanize(reconMethod)}</dd>
                      <dt className="text-ink-muted">Idempotency key</dt>
                      <dd className="break-all font-mono text-[11px] leading-5 text-ink">{write.idempotency_key}</dd>
                      {write.last_error !== null && (
                        <>
                          <dt className="text-ink-muted">Last error</dt>
                          <dd className="break-words text-danger">{write.last_error}</dd>
                        </>
                      )}
                    </dl>
                    <details className="text-xs text-ink-muted">
                      <summary className="cursor-pointer select-none hover:text-ink">Write payload</summary>
                      <pre className="mt-1.5 overflow-x-auto rounded-lg bg-surface-muted p-2.5 font-mono text-[11px] leading-5 text-ink">
                        {prettyJson(write.payload)}
                      </pre>
                    </details>
                  </div>
                ))
              )}
            </div>
          </section>

          <section className={cardClass}>
            <div className="flex items-center justify-between border-b border-line px-5 py-3.5">
              <h2 className="text-sm font-semibold text-ink">Cost and AI traces</h2>
              <span className="text-xs text-ink-muted">{llmCalls.length} calls</span>
            </div>
            <div className="space-y-3 p-5">
              <dl className="grid grid-cols-[110px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs">
                <dt className="text-ink-muted">LLM spend</dt>
                <dd className="tabular-nums text-ink">{formatInr(conversation.costInr, { compactSmall: true })}</dd>
              </dl>
              {llmCalls.length === 0 ? (
                <p className="text-sm text-ink-muted">No LLM calls were made for this conversation.</p>
              ) : (
                llmCalls.map((call) => (
                  <details key={call.id} className="rounded-lg border border-line px-3 py-2.5 text-xs">
                    <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
                      <span className="font-medium text-ink">
                        {humanize(call.purpose)} · {call.model}
                      </span>
                      <span className="shrink-0 tabular-nums text-ink-muted">{formatInr(call.cost_inr, { compactSmall: true })}</span>
                    </summary>
                    <p className="mt-2 text-ink-muted">
                      {call.prompt_tokens} in / {call.completion_tokens} out · {call.latency_ms} ms · {formatDateTime(call.created_at)}
                    </p>
                    <p className="mt-2 font-medium text-ink-muted">Prompt (redacted)</p>
                    <pre className="mt-1 overflow-x-auto rounded-lg bg-surface-muted p-2.5 font-mono text-[11px] leading-5 text-ink">
                      {prettyJson(call.prompt_redacted)}
                    </pre>
                    <p className="mt-2 font-medium text-ink-muted">Response (redacted)</p>
                    <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded-lg bg-surface-muted p-2.5 font-mono text-[11px] leading-5 text-ink">
                      {call.response_redacted}
                    </pre>
                  </details>
                ))
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
