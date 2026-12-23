import { useEffect, useState } from 'preact/hooks';
import { api } from '../lib/api';

export interface Provider {
  id: 'google' | 'microsoft';
  name: string;
  enabled: boolean;
}

/** Messages for /login?oauth_error=CODE (codes come from the Worker's OAuth callback). */
export const OAUTH_ERRORS: Record<string, string> = {
  OAUTH_CANCELLED: 'Sign-in was cancelled.',
  OAUTH_EMAIL_IN_USE:
    'An account with this email already exists. Log in with your email and password (social sign-in links only to a customer account with a verified email).',
  OAUTH_EMAIL_UNVERIFIED:
    'Your email address is not verified with that provider. Verify it there, or sign up with your email and password.',
  OAUTH_STATE_REUSED: 'That sign-in link was already used. Please start again.',
  OAUTH_INVALID_TOKEN: 'We could not verify your sign-in with the provider. Please try again.',
  OAUTH_EXCHANGE_FAILED: 'The provider did not confirm your sign-in. Please try again.',
  OAUTH_EMAIL_MISSING: 'Your account did not share an email address, so we could not sign you in.',
  OAUTH_NOT_CONFIGURED: 'That sign-in option is not available right now.',
  OAUTH_STATE_MISMATCH: 'Your sign-in session expired. Please try again.',
};
export const oauthErrorText = (code: string) =>
  OAUTH_ERRORS[code] ?? 'We could not sign you in with that account. Please try again.';

const LOGOS: Record<Provider['id'], preact.JSX.Element> = {
  google: (
    <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
      <path
        fill="#FFC107"
        d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"
      />
      <path
        fill="#FF3D00"
        d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"
      />
      <path
        fill="#4CAF50"
        d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"
      />
      <path
        fill="#1976D2"
        d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"
      />
    </svg>
  ),
  microsoft: (
    <svg width="18" height="18" viewBox="0 0 23 23" aria-hidden="true">
      <path fill="#f25022" d="M1 1h10v10H1z" />
      <path fill="#7fba00" d="M12 1h10v10H12z" />
      <path fill="#00a4ef" d="M1 12h10v10H1z" />
      <path fill="#ffb900" d="M12 12h10v10H12z" />
    </svg>
  ),
};

const MAIL_ICON = (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
    <rect x="3" y="5" width="18" height="14" rx="2" />
    <path d="m3 7 9 6 9-6" />
  </svg>
);

/** Loads which providers are configured (null while loading). */
export function useProviders(): Provider[] | null {
  const [providers, setProviders] = useState<Provider[] | null>(null);
  useEffect(() => {
    api<{ providers: Provider[] }>('GET', '/api/auth/oauth/providers', undefined, { auth: false })
      .then((r) => setProviders(r.providers))
      .catch(() =>
        setProviders([
          { id: 'google', name: 'Google', enabled: false },
          { id: 'microsoft', name: 'Microsoft', enabled: false },
        ]),
      );
  }, []);
  return providers;
}

/**
 * "Continue with Google / Microsoft / Email". Provider buttons are full-page
 * links: the Worker redirects to the provider and back, and the browser never
 * handles a client secret. A provider that is not configured is shown disabled.
 * New social accounts are customers.
 */
export function AuthMethods({
  next,
  providers,
  emailOpen,
  onEmail,
}: {
  next: string | null;
  providers: Provider[] | null;
  emailOpen: boolean;
  onEmail: () => void;
}) {
  const [going, setGoing] = useState<Provider['id'] | null>(null);
  // Coming back with the browser's Back button restores this page from cache: reset the spinner.
  useEffect(() => {
    const reset = () => setGoing(null);
    window.addEventListener('pageshow', reset);
    return () => window.removeEventListener('pageshow', reset);
  }, []);
  const q = next ? `?next=${encodeURIComponent(next)}` : '';
  const list = providers ?? [
    { id: 'google', name: 'Google', enabled: false },
    { id: 'microsoft', name: 'Microsoft', enabled: false },
  ];
  const off = list.filter((p) => !p.enabled);
  return (
    <div class="auth-methods" aria-busy={providers === null || going !== null}>
      {list.map((p) =>
        p.enabled ? (
          <a
            key={p.id}
            class={`btn btn-block social-btn${going === p.id ? ' is-loading' : ''}`}
            href={`/api/auth/oauth/${p.id}/start${q}`}
            aria-disabled={going !== null}
            onClick={(e) => {
              if (going) e.preventDefault();
              else setGoing(p.id);
            }}
          >
            {going === p.id ? <span class="btn-spinner" aria-hidden="true" /> : LOGOS[p.id]}
            <span>{going === p.id ? `Redirecting to ${p.name}…` : `Continue with ${p.name}`}</span>
          </a>
        ) : (
          <button key={p.id} type="button" class="btn btn-block social-btn" disabled>
            {LOGOS[p.id]}
            <span>Continue with {p.name}</span>
          </button>
        ),
      )}
      <button
        type="button"
        class={`btn btn-block social-btn email-btn${emailOpen ? ' is-active' : ''}`}
        aria-expanded={emailOpen}
        aria-controls="email-auth"
        disabled={going !== null}
        onClick={onEmail}
      >
        {MAIL_ICON}
        <span>Continue with Email</span>
      </button>
      {providers && off.length > 0 && (
        <p class="small muted center social-note">
          {off.map((p) => p.name).join(' and ')} sign-in {off.length > 1 ? 'are' : 'is'} not available yet.
        </p>
      )}
    </div>
  );
}
