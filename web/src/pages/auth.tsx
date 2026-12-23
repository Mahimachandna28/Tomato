import { useEffect, useState } from 'preact/hooks';
import { HOME_FOR } from '../components/chrome';
import { AuthMethods, oauthErrorText, useProviders } from '../components/social';
import { Field, Link, LogoMark, Notice, useTitle } from '../components/ui';
import { api, errorText, session, SHOW_ADMIN_DEMO } from '../lib/api';
import { deliveryPoint } from '../lib/location';
import { customerSignup } from '../lib/roles';
import { navigate, useRoute } from '../lib/router';
import { toast } from '../lib/toast';
import type { Role, Session } from '../lib/types';

const DEMO: { role: Role; label: string; email: string }[] = [
  { role: 'customer', label: 'Customer', email: 'customer1@tomato.local' },
  { role: 'restaurant', label: 'Restaurant', email: 'restaurant1@tomato.local' },
  { role: 'rider', label: 'Rider', email: 'rider1@tomato.local' },
];

function safeNext(next: string | null, role: Role): string {
  // Only same-site paths, and only into pages the role can use.
  if (!next || !next.startsWith('/') || next.startsWith('//')) return HOME_FOR[role];
  const area = next.split('/')[1];
  const owner: Record<string, Role> = {
    partner: 'restaurant',
    rider: 'rider',
    admin: 'admin',
    checkout: 'customer',
    orders: 'customer',
    account: 'customer',
  };
  const needs = owner[area ?? ''];
  return needs && needs !== role ? HOME_FOR[role] : next;
}

function AuthShell({ title, sub, children }: { title: string; sub: string; children: preact.ComponentChildren }) {
  return (
    <main id="main" class="auth-page">
      <div class="auth-card">
        <div class="auth-brand">
          <LogoMark size={44} />
          <h1>{title}</h1>
          <p class="muted">{sub}</p>
        </div>
        {children}
      </div>
    </main>
  );
}

export function LoginPage() {
  useTitle('Log in');
  const r = useRoute();
  const roleHint = r.query.get('role') as Role | null;
  const [email, setEmail] = useState(roleHint ? (DEMO.find((d) => d.role === roleHint)?.email ?? '') : '');
  const providers = useProviders();
  const [emailChosen, setEmailChosen] = useState(Boolean(roleHint) || r.query.get('method') === 'email');
  // With no social provider configured the email form is the only way in, so it starts open.
  const emailOpen = emailChosen || (providers !== null && !providers.some((p) => p.enabled));
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const oauthError = r.query.get('oauth_error');
  const [err, setErr] = useState<string | null>(oauthError ? oauthErrorText(oauthError) : null);
  const submit = async (e: Event) => {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      const s = await api<Session>('POST', '/api/auth/login', { email: email.trim(), password }, { auth: false });
      session.set(s);
      toast(`Welcome back, ${s.user.name.split(' ')[0]}!`, 'ok');
      navigate(safeNext(r.query.get('next'), s.user.role), { replace: true });
    } catch (e2) {
      setErr(errorText(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <AuthShell title="Log in to TOMATO" sub="Customers, restaurant partners, riders and admins all sign in here.">
      {err && !emailOpen && <Notice kind="error">{err}</Notice>}
      <AuthMethods
        next={r.query.get('next')}
        providers={providers}
        emailOpen={emailOpen}
        onEmail={() => setEmailChosen(true)}
      />
      {emailOpen && (
        <form id="email-auth" onSubmit={submit} class="stack" noValidate>
          {err && <Notice kind="error">{err}</Notice>}
          <Field label="Email">
            <input
              type="email"
              autoComplete="username"
              required
              value={email}
              onInput={(e) => setEmail((e.target as HTMLInputElement).value)}
            />
          </Field>
          <Field label="Password">
            <input
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onInput={(e) => setPassword((e.target as HTMLInputElement).value)}
            />
          </Field>
          <button class="btn btn-primary btn-block btn-lg" disabled={busy || !email || !password}>
            {busy ? 'Logging in…' : 'Log in'}
          </button>
        </form>
      )}
      <div class="demo-box">
        <p>
          <strong>Demo accounts</strong> (password <code>Password123!</code>)
        </p>
        <div class="demo-btns">
          {DEMO.map((d) => (
            <button
              key={d.role}
              type="button"
              class="chip"
              onClick={() => {
                setEmail(d.email);
                setPassword('Password123!');
                setEmailChosen(true);
              }}
            >
              {d.label}
            </button>
          ))}
          {SHOW_ADMIN_DEMO && <span class="small muted">Admin: use the credentials from your deployment.</span>}
        </div>
      </div>
      <p class="center">
        New to TOMATO?{' '}
        <Link href={`/signup${r.query.get('next') ? `?next=${encodeURIComponent(r.query.get('next')!)}` : ''}`}>
          Create an account
        </Link>
      </p>
    </AuthShell>
  );
}

export function SignupPage() {
  useTitle('Sign up');
  const r = useRoute();
  const [f, setF] = useState({ name: '', email: '', phone: '', password: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const providers = useProviders();
  const [emailChosen, setEmailChosen] = useState(r.query.get('method') === 'email');
  const emailOpen = emailChosen || (providers !== null && !providers.some((p) => p.enabled));
  const phone = f.phone.replace(/[\s-]/g, '');
  const errors = {
    name: f.name.trim().length < 2 ? 'Enter your name' : null,
    email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email.trim()) ? null : 'Enter a valid email',
    phone: !phone || /^(\+91)?[6-9]\d{9}$/.test(phone) ? null : 'Enter a 10-digit Indian mobile number',
    password: f.password.length >= 8 ? null : 'Use at least 8 characters',
  };
  const submit = async (e: Event) => {
    e.preventDefault();
    setTouched(true);
    setErr(null);
    if (Object.values(errors).some(Boolean)) return;
    setBusy(true);
    try {
      const p = deliveryPoint.get();
      await api(
        'POST',
        '/api/auth/register',
        // Storefront signup always creates a customer: role 'customer' is sent explicitly.
        customerSignup({ name: f.name, email: f.email, password: f.password, phone, lat: p.lat, lng: p.lng }),
        { auth: false },
      );
      const s = await api<Session>(
        'POST',
        '/api/auth/login',
        { email: f.email.trim(), password: f.password },
        { auth: false },
      );
      session.set(s);
      toast('Your account is ready. Happy eating!', 'ok');
      navigate(safeNext(r.query.get('next'), s.user.role), { replace: true });
    } catch (e2) {
      setErr(errorText(e2));
    } finally {
      setBusy(false);
    }
  };
  const set = (k: keyof typeof f) => (e: Event) => setF({ ...f, [k]: (e.target as HTMLInputElement).value });
  return (
    <AuthShell title="Create your account" sub="Order from the best kitchens near you and track every delivery live.">
      <AuthMethods
        next={r.query.get('next')}
        providers={providers}
        emailOpen={emailOpen}
        onEmail={() => setEmailChosen(true)}
      />
      {emailOpen && (
        <form id="email-auth" onSubmit={submit} class="stack" noValidate>
          {err && <Notice kind="error">{err}</Notice>}
          <Field label="Full name" error={touched ? errors.name : null}>
            <input autoComplete="name" value={f.name} onInput={set('name')} />
          </Field>
          <Field label="Email" error={touched ? errors.email : null}>
            <input type="email" autoComplete="email" value={f.email} onInput={set('email')} />
          </Field>
          <Field label="Mobile number (optional)" error={touched ? errors.phone : null}>
            <input
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              value={f.phone}
              onInput={set('phone')}
              placeholder="98765 43210"
            />
          </Field>
          <Field label="Password" hint="At least 8 characters" error={touched ? errors.password : null}>
            <input type="password" autoComplete="new-password" value={f.password} onInput={set('password')} />
          </Field>
          <button class="btn btn-primary btn-block btn-lg" disabled={busy}>
            {busy ? 'Creating account…' : 'Create account'}
          </button>
        </form>
      )}
      <p class="center">
        Already have an account? <Link href="/login">Log in</Link>
      </p>
    </AuthShell>
  );
}

/**
 * Landing page after Google/Microsoft sign-in. The Worker puts the session
 * token in the URL fragment (never sent to servers); it is read once, removed
 * from the address bar and history, checked with /api/auth/me, then stored.
 */
export function AuthCallbackPage() {
  useTitle('Signing in');
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    const frag = new URLSearchParams(location.hash.slice(1));
    const token = frag.get('token');
    const next = frag.get('next');
    history.replaceState(history.state, '', location.pathname);
    if (!token) {
      setErr(oauthErrorText('OAUTH_FAILED'));
      return;
    }
    api<{ user: Session['user'] }>('GET', '/api/auth/me', undefined, {
      auth: false,
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(({ user }) => {
        session.set({ token, user });
        toast(`Welcome, ${user.name.split(' ')[0]}!`, 'ok');
        navigate(safeNext(next, user.role), { replace: true });
      })
      .catch((e) => setErr(errorText(e)));
  }, []);
  return (
    <AuthShell title={err ? 'Sign-in failed' : 'Signing you in…'} sub={err ? '' : 'One moment.'}>
      {err && (
        <>
          <Notice kind="error">{err}</Notice>
          <Link class="btn btn-primary btn-block" href="/login">
            Back to log in
          </Link>
        </>
      )}
    </AuthShell>
  );
}
