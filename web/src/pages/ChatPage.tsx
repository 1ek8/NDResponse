import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ApiError, fetchChat, sendChatMessage, type ChatMessage, type ChatResponse } from '../api';
import { formatDayLabel, formatTime, languageLabel, statusLabel, statusTone } from '../format';
import { ErrorNote, SendIcon, Spinner, StatusBadge } from '../ui';

interface ChatPageProps {
  token: string;
}

const DISABLED_STATUSES = new Set(['closed', 'rto_closed', 'closed_polite', 'handoff', 'write_failed', 'opted_out']);

function disabledCopy(status: string, canReply: boolean): string | null {
  if (canReply) return null;
  if (status === 'opted_out') return 'You have opted out of messages for this delivery.';
  if (status === 'handoff' || status === 'write_failed') return 'The delivery desk will follow up here if needed.';
  if (status === 'closed_polite') return 'This conversation is closed.';
  return 'This conversation is closed.';
}

function senderLabel(message: ChatMessage): string {
  if (message.sender === 'human') return 'Delivery desk';
  if (message.sender === 'agent') return 'Delivery assistant';
  return '';
}

export function ChatPage({ token }: ChatPageProps) {
  const [data, setData] = useState<ChatResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [fatalError, setFatalError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const load = useCallback(
    async (silent: boolean) => {
      try {
        const response = await fetchChat(token);
        setData(response);
        setFatalError(null);
      } catch (error) {
        const message = error instanceof ApiError ? error.message : 'Could not load this conversation.';
        if (error instanceof ApiError && error.status === 404) {
          setFatalError('This chat link is not valid or has expired.');
        } else if (!silent) {
          setFatalError(message);
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [token],
  );

  useEffect(() => {
    setLoading(true);
    setData(null);
    setFatalError(null);
    void load(false);
    const timer = window.setInterval(() => {
      void load(true);
    }, 2200);
    return () => window.clearInterval(timer);
  }, [load]);

  const messages = data?.messages ?? [];
  const lastMessageId = messages[messages.length - 1]?.id;

  useEffect(() => {
    if (lastMessageId === undefined) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    endRef.current?.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'end' });
  }, [lastMessageId, sending]);

  const grouped = useMemo(() => {
    const groups: Array<{ day: string; items: ChatMessage[] }> = [];
    for (const message of messages) {
      const day = formatDayLabel(message.created_at);
      const last = groups[groups.length - 1];
      if (last !== undefined && last.day === day) last.items.push(message);
      else groups.push({ day, items: [message] });
    }
    return groups;
  }, [messages]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = draft.trim();
    if (text.length === 0 || sending || data === null || !data.conversation.can_reply) return;
    setSending(true);
    setSendError(null);
    try {
      await sendChatMessage(token, text);
      setDraft('');
      await load(true);
    } catch (error) {
      if (error instanceof ApiError) {
        setSendError(error.message);
        if (error.status === 404) setFatalError('This chat link is not valid or has expired.');
      } else {
        setSendError('Message could not be sent. Please try again.');
      }
    } finally {
      setSending(false);
      inputRef.current?.focus();
    }
  }

  if (loading) {
    return (
      <main className="flex min-h-[100dvh] items-center justify-center bg-paper px-4">
        <div className="flex items-center gap-3 text-sm text-ink-muted">
          <Spinner />
          Loading conversation
        </div>
      </main>
    );
  }

  if (data === null) {
    return (
      <main className="flex min-h-[100dvh] items-center justify-center bg-paper px-4">
        <section className="w-full max-w-sm rounded-xl bg-surface p-6 text-center shadow-card ring-1 ring-line">
          <h1 className="text-lg font-semibold text-ink">Chat not available</h1>
          <p className="mt-2 text-sm leading-6 text-ink-muted">{fatalError ?? 'This chat link could not be opened.'}</p>
          <button
            type="button"
            onClick={() => {
              setLoading(true);
              void load(false);
            }}
            className="mt-5 inline-flex rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-on-accent hover:bg-accent-hover"
          >
            Try again
          </button>
        </section>
      </main>
    );
  }

  const { conversation } = data;
  const closed = DISABLED_STATUSES.has(conversation.status) || !conversation.can_reply;
  const hint = disabledCopy(conversation.status, conversation.can_reply);
  const activeLabel =
    conversation.mode === 'human' && !closed ? 'Desk agent' : statusLabel(conversation.status);
  const activeTone =
    conversation.mode === 'human' && !closed ? 'accent' : statusTone(conversation.status);
  const brandInitial = conversation.brand.trim().slice(0, 1).toUpperCase() || 'D';

  return (
    <main className="flex h-[100dvh] justify-center bg-paper sm:px-4 sm:py-5">
      <div className="flex h-full w-full max-w-[520px] flex-col overflow-hidden bg-paper sm:rounded-2xl sm:bg-surface sm:shadow-raised sm:ring-1 sm:ring-line">
        <header className="flex items-center gap-3 border-b border-line bg-surface px-4 py-3.5 sm:px-5">
          <div
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-ink text-sm font-semibold text-paper"
            aria-hidden="true"
          >
            {brandInitial}
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-base font-semibold leading-6 text-ink">{conversation.brand}</h1>
            <p className="truncate text-xs text-ink-muted">
              Delivery support · {languageLabel(conversation.language)}
            </p>
          </div>
          <StatusBadge tone={activeTone}>{activeLabel}</StatusBadge>
        </header>

        <section
          aria-label="Messages"
          aria-live="polite"
          className="min-h-0 flex-1 space-y-5 overflow-y-auto bg-paper px-4 py-5 sm:bg-surface sm:px-5"
        >
          {fatalError !== null && (
            <ErrorNote
              message={fatalError}
              onRetry={() => {
                void load(false);
              }}
            />
          )}

          {messages.length === 0 && (
            <p className="py-8 text-center text-sm text-ink-muted">No messages yet.</p>
          )}

          {grouped.map((group) => (
            <div key={group.day} className="space-y-2.5">
              <div className="flex items-center gap-3">
                <span className="h-px flex-1 bg-line" />
                <span className="text-[11px] font-medium uppercase tracking-wide text-ink-faint">{group.day}</span>
                <span className="h-px flex-1 bg-line" />
              </div>
              {group.items.map((message) => {
                if (message.sender === 'system') {
                  return (
                    <p key={message.id} className="text-center text-xs text-ink-faint">
                      {message.text}
                    </p>
                  );
                }
                const mine = message.sender === 'customer';
                const label = senderLabel(message);
                return (
                  <div key={message.id} className={`flex flex-col ${mine ? 'items-end' : 'items-start'}`}>
                    <div
                      className={[
                        'max-w-[86%] whitespace-pre-wrap break-words px-3.5 py-2.5 text-[15px] leading-6',
                        mine
                          ? 'rounded-2xl rounded-br-md bg-bubble-customer text-bubble-customer-ink'
                          : 'rounded-2xl rounded-bl-md bg-bubble-agent text-ink ring-1 ring-line',
                      ].join(' ')}
                    >
                      {label.length > 0 && (
                        <p
                          className={`mb-0.5 text-[11px] font-medium ${
                            message.sender === 'human' ? 'text-accent' : 'text-ink-faint'
                          }`}
                        >
                          {label}
                        </p>
                      )}
                      <p>{message.text}</p>
                      <p
                        className={`mt-1 text-right text-[10px] leading-4 ${
                          mine ? 'text-bubble-customer-ink/65' : 'text-ink-faint'
                        }`}
                      >
                        {formatTime(message.created_at)}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          ))}

          {sending && (
            <div className="flex items-start" aria-label="Assistant is typing" role="status">
              <div className="flex items-center gap-1.5 rounded-2xl rounded-bl-md bg-bubble-agent px-4 py-3 ring-1 ring-line">
                <span className="typing-dot h-1.5 w-1.5 rounded-full bg-ink-faint" />
                <span className="typing-dot h-1.5 w-1.5 rounded-full bg-ink-faint" />
                <span className="typing-dot h-1.5 w-1.5 rounded-full bg-ink-faint" />
              </div>
            </div>
          )}
          <div ref={endRef} />
        </section>

        {sendError !== null && (
          <div className="border-t border-line bg-surface px-4 py-2.5 sm:px-5">
            <ErrorNote message={sendError} />
          </div>
        )}

        <footer className="border-t border-line bg-surface px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3 sm:px-5">
          {closed ? (
            <p className="rounded-lg bg-surface-muted px-3.5 py-2.5 text-center text-sm text-ink-muted">
              {hint ?? 'This conversation is closed.'}
            </p>
          ) : (
            <form onSubmit={handleSubmit} className="flex items-center gap-2">
              <label htmlFor="chat-message" className="sr-only">
                Type a message
              </label>
              <input
                id="chat-message"
                ref={inputRef}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                placeholder="Type your reply"
                autoComplete="off"
                maxLength={4000}
                disabled={sending}
                className="min-w-0 flex-1 rounded-full border border-line-strong bg-surface px-4 py-2.5 text-[15px] text-ink placeholder:text-ink-faint focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25 disabled:opacity-60"
              />
              <button
                type="submit"
                disabled={sending || draft.trim().length === 0}
                aria-label="Send message"
                className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-accent text-on-accent transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-40"
              >
                {sending ? <Spinner className="border-on-accent/40 border-t-on-accent" /> : <SendIcon />}
              </button>
            </form>
          )}
          {!closed && (
            <p className="mt-2 text-center text-[11px] text-ink-faint">
              Replies are handled by the delivery assistant for {conversation.brand}.
            </p>
          )}
        </footer>
      </div>
    </main>
  );
}
