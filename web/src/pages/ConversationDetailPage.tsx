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
import { Flow } from '../lib/flow';
import { navigate } from '../router';
import {
  AlertIcon,
  ArrowLeftIcon,
  ArrowUpRightIcon,
  ErrorNote,
  Pill,
  SendIcon,
  Spinner,
  StatusMark,
  buttonGraphite,
  buttonQuiet,
  cardClass,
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
    <a href="/conversations" onClick={handleClick} className={`${buttonQuiet} -ml-2.5 mb-3`}>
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
        <div className="flex items-center gap-2.5 py-10 text-[13px] text-ink3">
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
          <h1 className="text-[24px] font-semibold tracking-[-0.03em] text-ink">
            {conversation.brand}
            <span className="ml-2 font-normal text-ink3">{reasonLabel(conversation.reasonCode)}</span>
          </h1>
          <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-ink3">
            <span className="font-mono text-[12px] text-ink2">{conversation.awb}</span>
            <span aria-hidden="true">·</span>
            <span>{languageLabel(conversation.language)}</span>
            <span aria-hidden="true">·</span>
            <span>Brand rules v{conversation.brandConfigVersion}</span>
            <span aria-hidden="true">·</span>
            <span>Updated {formatRelative(conversation.updatedAt)}</span>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {canTakeOver && (
            <button type="button" onClick={() => void handleTakeover()} disabled={busy !== null} className={buttonGraphite}>
              {busy === 'takeover' && <Spinner className="border-on-graphite/40 border-t-on-graphite" />}
              Take over
            </button>
          )}
          {conversation.mode === 'human' && (
            <button type="button" onClick={() => void handleResume()} disabled={busy !== null} className={buttonQuiet}>
              {busy === 'resume' && <Spinner />}
              Resume assistant
            </button>
          )}
          <a
            href={`/c/${encodeURIComponent(conversation.publicToken)}`}
            target="_blank"
            rel="noreferrer"
            className={buttonQuiet}
          >
            Customer chat
            <ArrowUpRightIcon size={15} />
          </a>
        </div>
      </div>

      <div className="mt-3">
        {conversation.mode === 'human' ? (
          <StatusMark tone="accent">Desk handling</StatusMark>
        ) : (
          <StatusMark tone={statusTone(conversation.status)}>{statusLabel(conversation.status)}</StatusMark>
        )}
      </div>

      {actionError !== null && (
        <div className="mt-3">
          <ErrorNote message={actionError} />
        </div>
      )}

      <div className="mt-4 space-y-2.5">
        {conversation.mode === 'human' && conversation.status !== 'opted_out' && (
          <div className="card-flat enter-soft flex items-center gap-2.5 px-4 py-3 text-[13px] text-ink2">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
            You are handling this conversation. The assistant is paused and customer replies land in the thread.
          </div>
        )}
        {conversation.status === 'write_failed' && (
          <div className="card-flat enter-soft flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 text-[13px] text-ink2">
            <AlertIcon size={17} className="shrink-0 text-hue-red" />
            <Pill tone="danger">Write failed</Pill>
            <span>
              TMS write failed after retries. The customer was told the desk will follow up. No second write is sent automatically.
            </span>
          </div>
        )}
        {conversation.status === 'handoff' && (
          <div className="card-flat enter-soft flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 text-[13px] text-ink2">
            <AlertIcon size={17} className="shrink-0 text-hue-orange" />
            <Pill tone="warn">Needs desk</Pill>
            <span>Waiting for a person to follow up. The assistant stays silent unless you resume it.</span>
          </div>
        )}
        {conversation.status === 'opted_out' && (
          <div className="card-flat flex items-center gap-2.5 px-4 py-3 text-[13px] text-ink2">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ink4" aria-hidden="true" />
            Customer opted out. Reminders are cancelled and messaging is disabled.
          </div>
        )}
      </div>

      <div className="mt-5 grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_348px]">
        <div className="min-w-0 space-y-5">
          <section className={cardClass}>
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline px-5 py-3.5">
              <h2 className="text-[14px] font-medium text-ink">Thread</h2>
              <p className="text-[12.5px] text-ink3">
                {messages.length} {messages.length === 1 ? 'message' : 'messages'} · first contact {formatDateTime(conversation.firstContactedAt)}
              </p>
            </div>
            <div className="max-h-[440px] space-y-3 overflow-y-auto px-5 py-4">
              {messages.length === 0 && <p className="py-6 text-center text-[13px] text-ink3">No messages yet.</p>}
              {messages.map((message) => {
                if (message.sender === 'system') {
                  return (
                    <p key={message.id} className="text-center text-[12px] text-ink4">
                      {message.text}
                    </p>
                  );
                }
                const mine = message.sender === 'customer';
                const label = message.sender === 'human' ? 'Delivery desk' : '';
                return (
                  <div key={message.id} className={`flex flex-col ${mine ? 'items-end' : 'items-start'}`}>
                    <div
                      className={[
                        'max-w-[86%] whitespace-pre-wrap break-words px-3.5 py-2.5 text-[14px] leading-[1.45]',
                        mine
                          ? 'rounded-[14px] rounded-br-[4px] bg-graphite text-on-graphite'
                          : 'rounded-[14px] rounded-bl-[4px] bg-well text-ink',
                      ].join(' ')}
                    >
                      {label.length > 0 && (
                        <p className="mb-1 text-[11.5px] font-medium text-ink3">{label}</p>
                      )}
                      <p>{message.text}</p>
                      <p
                        className={`mt-1 text-right text-[11px] leading-4 ${
                          mine ? 'text-on-graphite/60' : 'text-ink4'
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
            <div className="border-t border-hairline p-4">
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
                      className="field min-w-0 flex-1"
                    />
                    <button
                      type="submit"
                      disabled={sendingOperator || operatorText.trim().length === 0}
                      className={buttonGraphite}
                    >
                      {sendingOperator ? <Spinner className="border-on-graphite/40 border-t-on-graphite" /> : <SendIcon size={15} />}
                      Send
                    </button>
                  </div>
                  {operatorError !== null && <ErrorNote message={operatorError} />}
                </form>
              ) : (
                <p className="text-[13px] text-ink3">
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
            <div className="flex items-center justify-between border-b border-hairline px-5 py-3.5">
              <h2 className="text-[14px] font-medium text-ink">Timeline</h2>
              <span className="text-[12.5px] tabular-nums text-ink3">{timeline.length} events</span>
            </div>
            {timeline.length === 0 ? (
              <p className="px-5 py-5 text-[13px] text-ink3">No timeline events yet.</p>
            ) : (
              <ol className="divide-y divide-hairline">
                {timeline.map((event) => (
                  <li key={event.id} className="px-5 py-3">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                      <p className="text-[13.5px] text-ink">{event.summary}</p>
                      <p className="shrink-0 text-[12px] text-ink3" title={formatDateTime(event.created_at)}>
                        {formatDateTime(event.created_at)}
                      </p>
                    </div>
                    <p className="mt-0.5 text-[12px] text-ink4">
                      {humanize(event.type)} · {event.actor}
                    </p>
                    {event.payload !== null && event.payload !== undefined && (
                      <details className="mt-1.5 text-[12px] text-ink3">
                        <summary className="cursor-pointer select-none hover:text-ink">Payload</summary>
                        <pre className="mt-1.5 overflow-x-auto rounded-[10px] bg-well p-3 font-mono text-[11.5px] leading-5 text-ink2">
                          {prettyJson(event.payload)}
                        </pre>
                      </details>
                    )}
                  </li>
                ))}
              </ol>
            )}
          </section>
        </div>

        <div className="min-w-0 space-y-5">
          <section className={`${cardClass} p-5`}>
            <h2 className="text-[14px] font-medium text-ink">Outcome</h2>
            {conversation.outcomeAction === null ? (
              <p className="mt-2 text-[13px] text-ink3">No outcome committed yet.</p>
            ) : (
              <>
                <p className="mt-2 text-[14px] font-medium text-ink">{outcomeLabel(conversation.outcomeAction)}</p>
                {outcomeLines.length > 0 && (
                  <ul className="mt-1.5 space-y-0.5 text-[13px] leading-[1.45] text-ink2">
                    {outcomeLines.map((line, index) => (
                      <li key={index}>{line}</li>
                    ))}
                  </ul>
                )}
              </>
            )}
            <dl className="mt-4 grid grid-cols-[104px_minmax(0,1fr)] gap-x-3 gap-y-2 border-t border-hairline pt-3.5 text-[12.5px]">
              <dt className="text-ink3">Committed</dt>
              <dd className="text-ink2">{formatDateTime(conversation.committedAt)}</dd>
              <dt className="text-ink3">Invite channel</dt>
              <dd className="text-ink2">{conversation.inviteChannel ?? 'None'}</dd>
              <dt className="text-ink3">First contacted</dt>
              <dd className="text-ink2">{formatDateTime(conversation.firstContactedAt)}</dd>
              <dt className="text-ink3">Reminders sent</dt>
              <dd className="tabular-nums text-ink2">{conversation.reminderCount}</dd>
              <dt className="text-ink3">Brand rules</dt>
              <dd className="text-ink2">
                v{conversation.brandConfigVersion} · {conversation.brandConfig.tone} ·{' '}
                {conversation.brandConfig.languages.map((language) => languageLabel(language)).join(', ')}
              </dd>
              <dt className="text-ink3">Allowed actions</dt>
              <dd className="text-ink2">
                {conversation.brandConfig.allowed_actions.length === 0
                  ? 'None (handoff only)'
                  : conversation.brandConfig.allowed_actions.map((action) => outcomeLabel(action)).join(', ')}
              </dd>
            </dl>
          </section>

          <section className={cardClass}>
            <div className="border-b border-hairline px-5 py-3.5">
              <h2 className="text-[14px] font-medium text-ink">Shipment</h2>
            </div>
            <div className="p-5">
              {ndr === null ? (
                <p className="text-[13px] text-ink3">NDR data is not cached for this conversation.</p>
              ) : (
                <dl className="grid grid-cols-[92px_minmax(0,1fr)] gap-x-3 gap-y-2.5 text-[13px]">
                  <dt className="text-ink3">Brand</dt>
                  <dd className="text-ink2">{ndr.brand}</dd>
                  <dt className="text-ink3">Reason</dt>
                  <dd className="text-ink2">
                    {reasonLabel(ndr.reason_code)}
                    <span className="mt-0.5 block font-mono text-[11px] text-ink4">{ndr.reason_code}</span>
                  </dd>
                  <dt className="text-ink3">Courier remark</dt>
                  <dd className="text-ink2">{ndr.courier_remark}</dd>
                  <dt className="text-ink3">Attempt</dt>
                  <dd className="tabular-nums text-ink2">#{ndr.attempt_no}</dd>
                  <dt className="text-ink3">Failed attempt</dt>
                  <dd className="text-ink2">{formatDateTime(ndr.attempted_at)}</dd>
                  <dt className="text-ink3">Payment</dt>
                  <dd className="text-ink2">
                    {ndr.payment_mode}
                    {ndr.cod_amount > 0 ? ` · ₹${ndr.cod_amount}` : ''}
                  </dd>
                  <dt className="text-ink3">Customer</dt>
                  <dd className="break-words text-ink2">{ndr.customer.name}</dd>
                  <dt className="text-ink3">Phone</dt>
                  <dd className="text-ink2">{ndr.customer.phone}</dd>
                  <dt className="text-ink3">Address</dt>
                  <dd className="break-words text-ink2">
                    {ndr.address.line1}
                    <span className="block">
                      {ndr.address.city} {ndr.address.pincode}
                    </span>
                  </dd>
                  <dt className="text-ink3">Items</dt>
                  <dd className="text-ink2">{ndr.items.map((item) => `${item.name} × ${item.qty}`).join(', ')}</dd>
                  <dt className="text-ink3">NDR ID</dt>
                  <dd className="break-all font-mono text-[11.5px] text-ink2">{ndr.ndr_id}</dd>
                </dl>
              )}
            </div>
          </section>

          <section className={cardClass}>
            <div className="flex items-center justify-between border-b border-hairline px-5 py-3.5">
              <h2 className="text-[14px] font-medium text-ink">TMS write-back</h2>
              <span className="text-[12.5px] text-ink3">{writes.length} recorded</span>
            </div>
            <div className="p-5">
              {writes.length === 0 ? (
                <p className="text-[13px] text-ink3">No TMS write recorded for this conversation.</p>
              ) : (
                <div className="space-y-5">
                  {writes.map((write) => (
                    <div key={write.id} className="space-y-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p className="text-[13.5px] font-medium text-ink">{outcomeLabel(write.action)}</p>
                        <StatusMark tone={writeTone(write.status)}>{humanize(write.status)}</StatusMark>
                      </div>
                      <dl className="grid grid-cols-[104px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[12.5px]">
                        <dt className="text-ink3">Attempts</dt>
                        <dd className="tabular-nums text-ink2">{write.attempts}</dd>
                        <dt className="text-ink3">Verified</dt>
                        <dd className="text-ink2">{formatDateTime(write.verified_at)}</dd>
                        <dt className="text-ink3">Reconciled by</dt>
                        <dd className="text-ink2">{reconMethod === null ? '—' : humanize(reconMethod)}</dd>
                        <dt className="text-ink3">Idempotency key</dt>
                        <dd className="break-all font-mono text-[11px] leading-5 text-ink2">{write.idempotency_key}</dd>
                        {write.last_error !== null && (
                          <>
                            <dt className="text-ink3">Last error</dt>
                            <dd className="break-words text-ink2">{write.last_error}</dd>
                          </>
                        )}
                      </dl>
                      <details className="text-[12px] text-ink3">
                        <summary className="cursor-pointer select-none hover:text-ink">Write payload</summary>
                        <pre className="mt-1.5 overflow-x-auto rounded-[10px] bg-well p-3 font-mono text-[11.5px] leading-5 text-ink2">
                          {prettyJson(write.payload)}
                        </pre>
                      </details>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>

          <section className={cardClass}>
            <div className="flex items-center justify-between border-b border-hairline px-5 py-3.5">
              <h2 className="text-[14px] font-medium text-ink">Cost and AI calls</h2>
              <span className="text-[12.5px] text-ink3">{llmCalls.length} calls</span>
            </div>
            <div className="p-5">
              <dl className="grid grid-cols-[104px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[12.5px]">
                <dt className="text-ink3">LLM spend</dt>
                <dd className="text-ink2">
                  <Flow
                    value={Math.round(conversation.costInr * 10000)}
                    format={(value) => formatInr(value / 10000, { compactSmall: true })}
                    className="font-medium tabular-nums"
                  />
                </dd>
              </dl>
              {llmCalls.length === 0 ? (
                <p className="mt-3 text-[13px] text-ink3">No LLM calls for this conversation.</p>
              ) : (
                <div className="mt-2 divide-y divide-hairline">
                  {llmCalls.map((call) => (
                    <details key={call.id} className="py-2.5 text-[12.5px]">
                      <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
                        <span className="text-[13px] text-ink2">
                          {humanize(call.purpose)} · {call.model}
                        </span>
                        <span className="shrink-0 tabular-nums text-ink3">
                          {formatInr(call.cost_inr, { compactSmall: true })}
                        </span>
                      </summary>
                      <p className="mt-2 text-ink3">
                        {call.prompt_tokens} in / {call.completion_tokens} out · {call.latency_ms} ms · {formatDateTime(call.created_at)}
                      </p>
                      <p className="mt-2 font-medium text-ink3">Prompt, redacted</p>
                      <pre className="mt-1 overflow-x-auto rounded-[10px] bg-well p-3 font-mono text-[11px] leading-5 text-ink2">
                        {prettyJson(call.prompt_redacted)}
                      </pre>
                      <p className="mt-2 font-medium text-ink3">Response, redacted</p>
                      <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-words rounded-[10px] bg-well p-3 font-mono text-[11px] leading-5 text-ink2">
                        {call.response_redacted}
                      </pre>
                    </details>
                  ))}
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
