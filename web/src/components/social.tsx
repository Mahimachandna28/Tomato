import { useEffect, useState } from 'preact/hooks';
import { api } from '../lib/api';

export interface Provider {
  id: 'google';
  name: string;
  enabled: boolean;
}

/** Messages for /login?oauth_error=CODE (codes come from the Worker's OAuth callback). */
export const OAUTH_ERRORS: Record<string, string> = {
  OAUTH_CANCELLED: 'Sign-in was cancelled.',
  OAUTH_EMAIL_IN_USE:
    'An account with this email already exists. Log in with your email and password (Google sign-in links only to a customer account with a verified email).',
  OAUTH_EMAIL_UNVERIFIED:
    'Your email address is not verified with Google. Verify it there, or sign up with your email and password.',
  OAUTH_STATE_REUSED: 'That sign-in link was already used. Please start again.',
  OAUTH_INVALID_TOKEN: 'We could not verify your Google sign-in. Please try again.',
  OAUTH_EXCHANGE_FAILED: 'Google did not confirm your sign-in. Please try again.',
  OAUTH_EMAIL_MISSING: 'Your Google account did not share an email address, so we could not sign you in.',
  OAUTH_NOT_CONFIGURED: 'Google sign-in is not available right now.',
  OAUTH_STATE_MISMATCH: 'Your sign-in session expired. Please try again.',
};
export const oauthErrorText = (code: string) =>
  OAUTH_ERRORS[code] ?? 'We could not sign you in with Google. Please try again.';

const GOOGLE_LOGO = (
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
);

/**
 * "Continue with Google" and an "or" separator above the email form. The button
 * is a full-page link: the Worker redirects to Google and back, and the browser
 * never handles the client secret. It shows only when the Worker reports Google
 * configured; otherwise the page offers email and password alone.
 * New Google accounts are customers.
 */
export function GoogleSignIn({ next }: { next: string | null }) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [going, setGoing] = useState(false);
  useEffect(() => {
    api<{ providers: Provider[] }>('GET', '/api/auth/oauth/providers', undefined, { auth: false })
      .then((r) => setEnabled(r.providers.some((p) => p.id === 'google' && p.enabled)))
      .catch(() => setEnabled(false));
    // Coming back with the browser's Back button restores this page from cache: reset the spinner.
    const reset = () => setGoing(false);
    window.addEventListener('pageshow', reset);
    return () => window.removeEventListener('pageshow', reset);
  }, []);
  const q = next ? `?next=${encodeURIComponent(next)}` : '';
  return (
    <div class="auth-methods" aria-busy={enabled === null || going}>
      {enabled && (
        <>
          <a
            class={`btn btn-block social-btn${going ? ' is-loading' : ''}`}
            href={`/api/auth/oauth/google/start${q}`}
            aria-disabled={going}
            onClick={(e) => {
              if (going) e.preventDefault();
              else setGoing(true);
            }}
          >
            {going ? <span class="btn-spinner" aria-hidden="true" /> : GOOGLE_LOGO}
            <span>{going ? 'Redirecting to Google…' : 'Continue with Google'}</span>
          </a>
          <div class="social-or" role="separator">
            <span>or continue with email</span>
          </div>
        </>
      )}
    </div>
  );
}
