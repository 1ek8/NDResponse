import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ApiError, fetchChat, sendChatMessage, type ChatMessage, type ChatResponse } from '../api';
import { formatDayLabel, formatTime, languageLabel, statusLabel, statusTone } from '../format';
import { ErrorNote, SendIcon, Spinner, StatusMark, buttonGraphite } from '../ui';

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
      <main className="flex min-h-[100dvh] items-center justify-center bg-page px-4">
        <div className="flex items-center gap-2.5 text-[13px] text-ink3">
          <Spinner />
          Loading conversation
        </div>
      </main>
    );
  }

  if (data === null) {
    return (
      <main className="flex min-h-[100dvh] items-center justify-center bg-page px-4">
        <section className="w-full max-w-[340px] text-center">
          <h1 className="text-[20px] font-semibold tracking-[-0.02em] text-ink">Chat not available</h1>
          <p className="mt-1.5 text-[13px] leading-[1.5] text-ink3">
            {fatalError ?? 'This chat link could not be opened.'}
          </p>
          <button
            type="button"
            onClick={() => {
              setLoading(true);
              void load(false);
            }}
            className={`${buttonGraphite} mt-5`}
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
  const activeLabel = conversation.mode === 'human' && !closed ? 'Desk agent' : statusLabel(conversation.status);
  const activeTone = conversation.mode === 'human' && !closed ? 'accent' : statusTone(conversation.status);
  const brandInitial = conversation.brand.trim().slice(0, 1).toUpperCase() || 'D';

  return (
    <main className="flex h-[100dvh] justify-center bg-page sm:px-4 sm:py-4">
      <div className="flex h-full w-full max-w-[480px] flex-col overflow-hidden bg-page sm:rounded-[18px] sm:shadow-raised">
        <header className="flex items-center gap-3 border-b border-hairline px-4 py-3.5 sm:px-5">
          <div
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-well text-[13px] font-semibold text-ink2"
            aria-hidden="true"
          >
            {brandInitial}
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-[15px] font-semibold leading-tight text-ink">{conversation.brand}</h1>
            <p className="mt-0.5 truncate text-[12.5px] text-ink3">
              Delivery · {languageLabel(conversation.language)}
            </p>
          </div>
          <StatusMark tone={activeTone}>{activeLabel}</StatusMark>
        </header>

        <section
          aria-label="Messages"
          aria-live="polite"
          className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-5 sm:px-5"
        >
          {fatalError !== null && (
            <ErrorNote
              message={fatalError}
              onRetry={() => {
                void load(false);
              }}
            />
          )}

          {messages.length === 0 && <p className="py-8 text-center text-[13px] text-ink3">No messages yet.</p>}

          {grouped.map((group) => (
            <div key={group.day} className="space-y-2.5">
              <div className="flex items-center gap-3">
                <span className="h-px flex-1 bg-hairline" />
                <span className="text-[11.5px] text-ink4">{group.day}</span>
                <span className="h-px flex-1 bg-hairline" />
              </div>
              {group.items.map((message) => {
                if (message.sender === 'system') {
                  return (
                    <p key={message.id} className="text-center text-[12px] text-ink4">
                      {message.text}
                    </p>
                  );
                }
                const mine = message.sender === 'customer';
                return (
                  <div key={message.id} className={`flex flex-col ${mine ? 'items-end' : 'items-start'}`}>
                    <div
                      className={[
                        'max-w-[86%] whitespace-pre-wrap break-words px-3.5 py-2.5 text-[14.5px] leading-[1.45]',
                        mine
                          ? 'rounded-[14px] rounded-br-[4px] bg-graphite text-on-graphite'
                          : 'rounded-[14px] rounded-bl-[4px] bg-well text-ink',
                      ].join(' ')}
                    >
                      {message.sender === 'human' && (
                        <p className="mb-1 text-[11.5px] font-medium text-ink3">Delivery desk</p>
                      )}
                      <p>{message.text}</p>
                      <p
                        className={`mt-1 text-right text-[10.5px] leading-4 ${
                          mine ? 'text-on-graphite/60' : 'text-ink4'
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
              <div className="flex items-center gap-1.5 rounded-[14px] rounded-bl-[4px] bg-well px-4 py-3">
                <span className="typing-dot h-1.5 w-1.5 rounded-full bg-ink3" />
                <span className="typing-dot h-1.5 w-1.5 rounded-full bg-ink3" />
                <span className="typing-dot h-1.5 w-1.5 rounded-full bg-ink3" />
              </div>
            </div>
          )}
          <div ref={endRef} />
        </section>

        {sendError !== null && (
          <div className="border-t border-hairline px-4 py-2.5 sm:px-5">
            <ErrorNote message={sendError} />
          </div>
        )}

        <footer className="border-t border-hairline px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3 sm:px-5">
          {closed ? (
            <p className="rounded-[11px] bg-well px-3.5 py-2.5 text-center text-[13px] text-ink3">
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
                placeholder="Type a reply"
                autoComplete="off"
                maxLength={4000}
                disabled={sending}
                className="field min-w-0 flex-1"
              />
              <button
                type="submit"
                disabled={sending || draft.trim().length === 0}
                aria-label="Send message"
                className="btn-graphite inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[11px]"
              >
                {sending ? <Spinner className="border-on-graphite/40 border-t-on-graphite" /> : <SendIcon size={17} />}
              </button>
            </form>
          )}
        </footer>
      </div>
    </main>
  );
}
