import { render } from 'preact';
import { useEffect } from 'preact/hooks';
import { Footer, Header, HOME_FOR } from './components/chrome';
import { CartConflict, ItemSheet } from './components/shop';
import { Empty, Link, Toasts } from './components/ui';
import { startAddressSync } from './lib/address';
import { session } from './lib/api';
import { loadCatalog } from './lib/catalog';
import { match, navigate, useRoute } from './lib/router';
import { useStore } from './lib/store';
import type { Role } from './lib/types';
import { AccountPage } from './pages/account';
import { AdminPage } from './pages/admin';
import { AuthCallbackPage, LoginPage, SignupPage } from './pages/auth';
import { CartPage, CheckoutPage } from './pages/cart';
import { HomePage } from './pages/home';
import { OrderDetailPage, OrdersPage } from './pages/orders';
import { PartnerPage } from './pages/partner';
import { RestaurantPage } from './pages/restaurant';
import { RiderPage } from './pages/rider';
import { SearchPage } from './pages/search';
import './styles.css';

/** Renders children only for the given roles; otherwise sends the visitor to log in or to their own area. */
function Guard({ roles, children }: { roles: Role[]; children: preact.ComponentChildren }) {
  const s = useStore(session);
  const r = useRoute();
  const allowed = !!s && roles.includes(s.user.role);
  useEffect(() => {
    if (!s)
      navigate(`/login?next=${encodeURIComponent(r.path + (r.query.toString() ? `?${r.query}` : ''))}`, {
        replace: true,
      });
  }, [s, r.path]);
  if (!s) return null;
  if (!allowed) {
    return (
      <main id="main" class="container page">
        <Empty
          title="This page isn’t for your account"
          text={`You are signed in as a ${s.user.role}.`}
          action={
            <Link href={HOME_FOR[s.user.role]} class="btn btn-primary">
              Go to my dashboard
            </Link>
          }
        />
      </main>
    );
  }
  return <>{children}</>;
}

function Routes() {
  const { path } = useRoute();
  let p: Record<string, string> | null;
  if (path === '/') return <HomePage />;
  if (path === '/search') return <SearchPage />;
  if ((p = match('/restaurant/:slug', path))) return <RestaurantPage slug={p.slug!} />;
  if ((p = match('/restaurant/:slug/item/:item', path))) return <RestaurantPage slug={p.slug!} itemSlug={p.item} />;
  if (path === '/cart') return <CartPage />;
  if (path === '/checkout')
    return (
      <Guard roles={['customer']}>
        <CheckoutPage />
      </Guard>
    );
  if (path === '/login') return <LoginPage />;
  if (path === '/signup') return <SignupPage />;
  if (path === '/auth/callback') return <AuthCallbackPage />;
  if (path === '/orders')
    return (
      <Guard roles={['customer']}>
        <OrdersPage />
      </Guard>
    );
  if ((p = match('/orders/:id', path)))
    return (
      <Guard roles={['customer', 'admin']}>
        <OrderDetailPage id={p.id!} />
      </Guard>
    );
  if (path === '/account')
    return (
      <Guard roles={['customer']}>
        <AccountPage />
      </Guard>
    );
  if (path === '/rider')
    return (
      <Guard roles={['rider']}>
        <RiderPage />
      </Guard>
    );
  if (path === '/partner')
    return (
      <Guard roles={['restaurant']}>
        <PartnerPage />
      </Guard>
    );
  if (path === '/admin')
    return (
      <Guard roles={['admin']}>
        <AdminPage />
      </Guard>
    );
  return (
    <main id="main" class="container page">
      <Empty
        title="Page not found"
        text="The page you’re looking for has moved or never existed."
        action={
          <Link href="/" class="btn btn-primary">
            Back to home
          </Link>
        }
      />
    </main>
  );
}

function App() {
  const { path } = useRoute();
  const s = useStore(session);
  const dashboard = ['/rider', '/partner', '/admin'].includes(path);
  const authPage = path === '/login' || path === '/signup' || path === '/auth/callback';
  useEffect(() => void loadCatalog(), []);
  // Staff landing on the storefront home go to their dashboard.
  useEffect(() => {
    if (path === '/' && s && s.user.role !== 'customer') navigate(HOME_FOR[s.user.role], { replace: true });
  }, [path, s?.user.role]);
  return (
    <>
      <a href="#main" class="skip">
        Skip to content
      </a>
      <Header minimal={dashboard || authPage} />
      <Routes />
      {!dashboard && <Footer />}
      <ItemSheet />
      <CartConflict />
      <Toasts />
    </>
  );
}

const root = document.getElementById('app')!;
root.textContent = '';
startAddressSync();
render(<App />, root);
