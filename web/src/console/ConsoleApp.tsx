import { useCallback, useEffect, useState, type MouseEvent, type ReactNode } from 'react';
import {
  ApiError,
  fetchSession,
  fetchTenants,
  logout,
  type SessionInfo,
  type TenantSummary,
} from '../api';
import { LoginPage } from '../pages/LoginPage';
import { BrandsPage } from '../pages/BrandsPage';
import { ConversationDetailPage } from '../pages/ConversationDetailPage';
import { ConversationsPage } from '../pages/ConversationsPage';
import { OverviewPage } from '../pages/OverviewPage';
import { navigate, usePathname } from '../router';
import { EmptyState, Spinner, buttonGhost } from '../ui';

type AuthState =
  | { status: 'loading' }
  | { status: 'unauthenticated' }
  | { status: 'authenticated'; session: SessionInfo };

const NAV_ITEMS = [
  { label: 'Overview', to: '/' },
  { label: 'Conversations', to: '/conversations' },
  { label: 'Brand rules', to: '/brands' },
] as const;

function linkHandler(to: string) {
  return (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    navigate(to);
  };
}

function tenantOptionLabel(prefix: string, conversations: number, suffix?: string): string {
  const base = `${suffix ?? 'Tenant'} ${prefix} · ${conversations} ${conversations === 1 ? 'conversation' : 'conversations'}`;
  return base;
}

export function ConsoleApp() {
  const pathname = usePathname();
  const [auth, setAuth] = useState<AuthState>({ status: 'loading' });
  const [tenants, setTenants] = useState<TenantSummary[]>([]);
  const [tenantsLoaded, setTenantsLoaded] = useState(false);
  const [tenantsError, setTenantsError] = useState<string | null>(null);
  const [selectedTenant, setSelectedTenant] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const session = await fetchSession();
        if (cancelled) return;
        setAuth(session === null ? { status: 'unauthenticated' } : { status: 'authenticated', session });
      } catch {
        if (!cancelled) setAuth({ status: 'unauthenticated' });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshSession = useCallback(async () => {
    const session = await fetchSession();
    if (session === null) {
      setAuth({ status: 'unauthenticated' });
      return;
    }
    setAuth({ status: 'authenticated', session });
  }, []);

  useEffect(() => {
    if (auth.status !== 'authenticated') {
      setTenants([]);
      setTenantsLoaded(false);
      setTenantsError(null);
      return;
    }
    const demoHash = auth.session.demo_key_hash;
    let cancelled = false;
    const load = async (initial: boolean) => {
      try {
        const response = await fetchTenants();
        if (cancelled) return;
        setTenants(response.tenants);
        setTenantsError(null);
        setTenantsLoaded(true);
        if (demoHash === null) {
          const first = response.tenants[0];
          setSelectedTenant((current) => {
            if (current !== null && response.tenants.some((tenant) => tenant.key_hash === current)) return current;
            return first?.key_hash ?? null;
          });
        }
      } catch (error) {
        if (cancelled) return;
        if (initial) {
          setTenantsError(error instanceof ApiError ? error.message : 'Could not load tenants.');
        }
        setTenantsLoaded(true);
      }
    };
    void load(true);
    const timer = window.setInterval(() => {
      void load(false);
    }, 15_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [auth]);

  if (auth.status === 'loading') {
    return (
      <main className="flex min-h-dvh items-center justify-center bg-paper">
        <div className="flex items-center gap-3 text-sm text-ink-muted">
          <Spinner />
          Checking session
        </div>
      </main>
    );
  }

  if (auth.status === 'unauthenticated') {
    return <LoginPage onAuthenticated={refreshSession} />;
  }

  const { session } = auth;
  const demoHash = session.demo_key_hash;
  const otherTenants = tenants.filter((tenant) => tenant.key_hash !== demoHash);

  async function handleSignOut() {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await logout(session.csrf_token);
    } catch {
      // If the session was already revoked, still return to the login screen.
    } finally {
      setSigningOut(false);
      setSelectedTenant(null);
      setTenants([]);
      setTenantsLoaded(false);
      setAuth({ status: 'unauthenticated' });
      if (window.location.pathname !== '/') window.history.replaceState({}, '', '/');
    }
  }

  const tenantControl =
    demoHash !== null || otherTenants.length > 0 ? (
      <div className="flex items-center gap-2">
        <label htmlFor="tenant-select" className="sr-only">
          Tenant
        </label>
        <select
          id="tenant-select"
          value={selectedTenant ?? ''}
          onChange={(event) => {
            const value = event.target.value;
            setSelectedTenant(value === '' ? null : value);
            if (pathname.startsWith('/conversations/')) navigate('/conversations');
          }}
          className="max-w-[200px] rounded-lg border border-line-strong bg-surface py-1.5 pl-2.5 pr-7 text-xs font-medium text-ink focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25"
        >
          {demoHash !== null && (
            <option value="">{tenantOptionLabel(demoHash.slice(0, 12), tenants.find((t) => t.key_hash === demoHash)?.conversations ?? 0, 'Demo')}</option>
          )}
          {otherTenants.map((tenant) => (
            <option key={tenant.key_hash} value={tenant.key_hash}>
              {tenantOptionLabel(tenant.key_hash_prefix, tenant.conversations)}
            </option>
          ))}
        </select>
      </div>
    ) : null;

  const hasTenant = selectedTenant !== null || demoHash !== null;
  let content: ReactNode;
  if (pathname === '/') {
    content = <OverviewPage tenant={selectedTenant} />;
  } else if (pathname === '/conversations') {
    content = <ConversationsPage tenant={selectedTenant} />;
  } else if (pathname === '/brands') {
    content = <BrandsPage csrf={session.csrf_token} />;
  } else {
    const match = /^\/conversations\/([^/]+)$/.exec(pathname);
    if (match !== null && match[1] !== undefined) {
      let conversationId = match[1];
      try {
        conversationId = decodeURIComponent(conversationId);
      } catch {
        // keep raw id; the API will return 404
      }
      content = <ConversationDetailPage conversationId={conversationId} tenant={selectedTenant} csrf={session.csrf_token} />;
    } else {
      content = (
        <div className="mx-auto max-w-xl py-10">
          <EmptyState title="Page not found" description="That console page does not exist. Use the navigation above." />
        </div>
      );
    }
  }

  return (
    <div className="min-h-dvh bg-paper">
      <header className="sticky top-0 z-20 border-b border-line bg-surface/95 backdrop-blur">
        <div className="mx-auto max-w-7xl px-4 sm:px-6">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3 py-3">
            <a href="/" onClick={linkHandler('/')} className="order-1 flex items-center gap-2.5 rounded-lg">
              <span className="flex h-7 w-7 items-center justify-center rounded-md bg-ink text-xs font-bold text-paper" aria-hidden="true">
                N
              </span>
              <span className="text-[15px] font-semibold tracking-tight text-ink">NDResponse</span>
              <span className="hidden rounded-full bg-surface-muted px-2 py-0.5 text-[11px] font-medium text-ink-muted sm:inline">
                Ops console
              </span>
            </a>
            <nav aria-label="Console" className="order-3 flex w-full items-center gap-1 overflow-x-auto lg:order-2 lg:w-auto lg:flex-1">
              {NAV_ITEMS.map((item) => {
                const active = item.to === '/' ? pathname === '/' : pathname === item.to || pathname.startsWith(`${item.to}/`);
                return (
                  <a
                    key={item.to}
                    href={item.to}
                    onClick={linkHandler(item.to)}
                    aria-current={active ? 'page' : undefined}
                    className={`shrink-0 rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
                      active ? 'bg-surface-muted text-ink' : 'text-ink-muted hover:bg-surface-muted/70 hover:text-ink'
                    }`}
                  >
                    {item.label}
                  </a>
                );
              })}
            </nav>
            <div className="order-2 ml-auto flex items-center gap-1.5 lg:order-3">
              {tenantControl}
              <button type="button" onClick={() => void handleSignOut()} disabled={signingOut} className={buttonGhost}>
                {signingOut ? 'Signing out' : 'Sign out'}
              </button>
            </div>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6 sm:py-8">
        {tenantsError !== null && (
          <p role="alert" className="mb-4 rounded-lg border border-warn/25 bg-warn-soft px-3.5 py-2.5 text-sm text-warn">
            {tenantsError}
          </p>
        )}
        {!hasTenant && pathname !== '/brands' ? (
          tenantsLoaded ? (
            <EmptyState
              title="No tenant data yet"
              description="Start a conversation through the eval hooks or set TMS_DEMO_KEY on the server, then reload this page."
            />
          ) : (
            <div className="flex items-center gap-3 py-10 text-sm text-ink-muted">
              <Spinner />
              Loading tenants
            </div>
          )
        ) : (
          content
        )}
      </main>
    </div>
  );
}
