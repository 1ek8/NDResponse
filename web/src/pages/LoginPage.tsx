import { useState, type FormEvent } from 'react';
import { ApiError, login } from '../api';
import { LockIcon, Spinner, buttonPrimary, inputClass } from '../ui';

interface LoginPageProps {
  onAuthenticated: () => Promise<void>;
}

export function LoginPage({ onAuthenticated }: LoginPageProps) {
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (password.length === 0 || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await login(password);
      setPassword('');
      await onAuthenticated();
    } catch (err) {
      if (err instanceof ApiError) {
        setError(
          err.status === 429
            ? 'Too many attempts. Wait a minute before trying again.'
            : err.status === 401
              ? 'That password is not correct.'
              : err.message,
        );
      } else {
        setError('Sign in failed. Try again.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="flex min-h-dvh items-center justify-center bg-paper px-4 py-12">
      <div className="w-full max-w-sm">
        <div className="mb-7">
          <div className="flex items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-ink text-sm font-bold text-paper" aria-hidden="true">
              N
            </span>
            <span className="text-[17px] font-semibold tracking-tight text-ink">NDResponse</span>
          </div>
          <h1 className="mt-6 text-2xl font-semibold tracking-tight text-ink">Sign in to the ops console</h1>
          <p className="mt-2 text-sm leading-6 text-ink-muted">
            Monitor NDR recovery, check what the assistant wrote back to the TMS, and step in when a customer needs a person.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="rounded-xl bg-surface p-5 shadow-raised ring-1 ring-line">
          <label htmlFor="ops-password" className="block text-sm font-medium text-ink">
            Console password
          </label>
          <input
            id="ops-password"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="current-password"
            autoFocus
            disabled={submitting}
            className={`${inputClass} mt-2`}
            placeholder="Enter the ops password"
          />
          {error !== null && (
            <p role="alert" className="mt-3 rounded-lg border border-danger/25 bg-danger-soft px-3 py-2 text-sm text-danger">
              {error}
            </p>
          )}
          <button type="submit" disabled={submitting || password.length === 0} className={`${buttonPrimary} mt-4 w-full`}>
            {submitting && <Spinner className="border-on-accent/40 border-t-on-accent" />}
            Sign in
          </button>
        </form>

        <p className="mt-4 flex items-center justify-center gap-1.5 text-xs text-ink-muted">
          <LockIcon size={13} />
          Sessions are signed, HttpOnly and expire after 12 hours.
        </p>
      </div>
    </main>
  );
}
