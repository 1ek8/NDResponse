import { useState, type FormEvent } from 'react';
import { ApiError, login } from '../api';
import { AlertIcon, LockIcon, Spinner, buttonGraphite } from '../ui';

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
    <main className="flex min-h-dvh items-center justify-center bg-page px-4 py-12">
      <div className="w-full max-w-[360px]">
        <div className="flex items-center gap-2.5">
          <span
            className="flex h-7 w-7 items-center justify-center rounded-[8px] bg-graphite text-[13px] font-semibold text-on-graphite"
            aria-hidden="true"
          >
            N
          </span>
          <span className="text-[15px] font-semibold tracking-[-0.01em] text-ink">NDResponse</span>
        </div>

        <h1 className="mt-8 text-balance text-[26px] font-semibold tracking-[-0.03em] text-ink">
          Ops console
        </h1>
        <p className="mt-1.5 max-w-[300px] text-pretty text-[14px] leading-[1.5] text-ink3">
          Sign in to monitor NDR recovery and take over chats.
        </p>

        <form onSubmit={handleSubmit} className="card mt-6 p-5">
          <label htmlFor="ops-password" className="block text-[13px] font-medium text-ink">
            Password
          </label>
          <input
            id="ops-password"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="current-password"
            autoFocus
            disabled={submitting}
            className="field mt-1.5"
            placeholder="Enter password"
          />
          {error !== null && (
            <p role="alert" className="enter-soft mt-3 flex items-start gap-2 text-[13px] leading-[1.45] text-ink2">
              <AlertIcon size={16} className="mt-px shrink-0 text-hue-red" />
              <span>{error}</span>
            </p>
          )}
          <button
            type="submit"
            disabled={submitting || password.length === 0}
            className={`${buttonGraphite} mt-4 w-full`}
          >
            {submitting && <Spinner className="border-on-graphite/40 border-t-on-graphite" />}
            Sign in
          </button>
        </form>

        <p className="mt-4 flex items-center gap-1.5 text-[12.5px] text-ink3">
          <LockIcon size={14} className="text-hue-blue" />
          Sessions expire after 12 hours.
        </p>
      </div>
    </main>
  );
}
