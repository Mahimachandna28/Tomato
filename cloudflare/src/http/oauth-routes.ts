import type { Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import {
  authorizeUrl,
  consumeState,
  exchangeCode,
  newState,
  OAuthError,
  PROVIDERS,
  providerConfig,
  providerList,
  readState,
  signInWithIdentity,
  STATE_COOKIE,
  STATE_TTL_SECONDS,
  type ProviderId,
} from '../auth/oauth';
import { log } from '../lib/log';
import { cfg, requireSecrets, type AppEnv, type Ctx } from './context';
import { POLICIES, rateLimit } from './rate-limit';

const COOKIE_PATH = '/api/auth/oauth';

const isProvider = (v: string): v is ProviderId => (PROVIDERS as readonly string[]).includes(v);

/** The public origin: PUBLIC_BASE_URL when set, else the request's own origin. */
function origin(c: Ctx): string {
  const base = typeof c.env.PUBLIC_BASE_URL === 'string' ? c.env.PUBLIC_BASE_URL.replace(/\/$/, '') : '';
  return base || new URL(c.req.url).origin;
}
const callbackUrl = (c: Ctx, p: ProviderId) => `${origin(c)}/api/auth/oauth/${p}/callback`;

/** Browser navigations end on a page, so failures go back to /login with a code, never a JSON error. */
const toLogin = (c: Ctx, code: string) => c.redirect(`${origin(c)}/login?oauth_error=${encodeURIComponent(code)}`, 302);

export function registerOAuth(app: Hono<AppEnv>) {
  /** Which social sign-in buttons to show (only configured providers are enabled). */
  app.get('/api/auth/oauth/providers', (c) => c.json({ providers: providerList(c.env) }));

  app.get('/api/auth/oauth/:provider/start', rateLimit(POLICIES.auth), async (c) => {
    const id = c.req.param('provider');
    if (!isProvider(id)) return toLogin(c, 'OAUTH_UNKNOWN_PROVIDER');
    const p = providerConfig(c.env, id);
    if (!p) return toLogin(c, 'OAUTH_NOT_CONFIGURED');
    const { jwtSecret } = requireSecrets(cfg(c));
    const { state, cookie, challenge } = await newState(jwtSecret, id, c.req.query('next'));
    setCookie(c, STATE_COOKIE, cookie, {
      path: COOKIE_PATH,
      httpOnly: true,
      secure: true,
      sameSite: 'Lax', // sent on the provider's top-level redirect back to the callback
      maxAge: STATE_TTL_SECONDS,
    });
    c.header('Cache-Control', 'no-store');
    return c.redirect(authorizeUrl(p, callbackUrl(c, id), state, challenge), 302);
  });

  app.get('/api/auth/oauth/:provider/callback', rateLimit(POLICIES.auth), async (c) => {
    const id = c.req.param('provider');
    c.header('Cache-Control', 'no-store');
    const conf = cfg(c);
    const { jwtSecret } = requireSecrets(conf);
    const saved = await readState(jwtSecret, getCookie(c, STATE_COOKIE));
    deleteCookie(c, STATE_COOKIE, { path: COOKIE_PATH, secure: true });
    if (!isProvider(id)) return toLogin(c, 'OAUTH_UNKNOWN_PROVIDER');
    const p = providerConfig(c.env, id);
    if (!p) return toLogin(c, 'OAUTH_NOT_CONFIGURED');

    const error = c.req.query('error');
    if (error) return toLogin(c, error === 'access_denied' ? 'OAUTH_CANCELLED' : 'OAUTH_FAILED');
    const code = c.req.query('code');
    const state = c.req.query('state');
    // State must match the signed cookie from /start, for the same provider (CSRF / mix-up protection).
    if (!saved || saved.provider !== id || !state || state !== saved.state || !code) {
      return toLogin(c, 'OAUTH_STATE_MISMATCH');
    }
    try {
      if (!(await consumeState(c.env.DB, saved))) return toLogin(c, 'OAUTH_STATE_REUSED');
      const claims = await exchangeCode(p, code, callbackUrl(c, id), saved);
      const session = await signInWithIdentity(c.env.DB, conf, jwtSecret, p, claims);
      log('info', 'social sign-in', { provider: id, created: session.created, linked: session.linked });
      // The token goes in the URL fragment, which browsers never send to servers;
      // the web app reads it once and removes it from the address bar.
      const frag = new URLSearchParams({ token: session.token, next: saved.next });
      return c.redirect(`${origin(c)}/auth/callback#${frag.toString()}`, 302);
    } catch (err) {
      const reason = err instanceof OAuthError ? err.code : 'OAUTH_FAILED';
      log('warn', 'social sign-in failed', {
        provider: id,
        reason,
        err: err instanceof OAuthError ? undefined : String(err),
      });
      return toLogin(c, reason);
    }
  });
}
