import { useEffect, useId, useMemo, useRef, useState } from 'preact/hooks';
import { session } from '../lib/api';
import { cart, cartCount } from '../lib/cart';
import { catalog, searchCatalog } from '../lib/catalog';
import { currentPosition, deliveryPoint, LOCALITIES } from '../lib/location';
import { navigate, useRoute } from '../lib/router';
import { useStore } from '../lib/store';
import { toast } from '../lib/toast';
import type { Role } from '../lib/types';
import { Link, Logo, LogoMark, Photo, VegMark } from './ui';

export const HOME_FOR: Record<Role, string> = {
  customer: '/',
  restaurant: '/partner',
  rider: '/rider',
  admin: '/admin',
};

function LocationPicker() {
  const point = useStore(deliveryPoint);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => (document.removeEventListener('mousedown', close), document.removeEventListener('keydown', esc));
  }, [open]);
  const gps = async () => {
    setBusy(true);
    try {
      const p = await currentPosition();
      deliveryPoint.set({
        ...p,
        label: 'Current location',
        detail: `${p.lat.toFixed(4)}, ${p.lng.toFixed(4)}`,
        source: 'gps',
      });
      setOpen(false);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="loc" ref={ref}>
      <button type="button" class="loc-btn" aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen(!open)}>
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
          <path
            fill="currentColor"
            d="M12 2a7 7 0 0 0-7 7c0 5.2 7 13 7 13s7-7.8 7-13a7 7 0 0 0-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z"
          />
        </svg>
        <span class="loc-text">
          <strong>{point.label}</strong>
          <span>{point.detail}</span>
        </span>
        <span class="chev" aria-hidden="true">
          ▾
        </span>
      </button>
      {open && (
        <div class="loc-pop" role="listbox" aria-label="Choose delivery area">
          <button type="button" class="loc-gps" onClick={gps} disabled={busy}>
            ◎ {busy ? 'Locating…' : 'Use my current location'}
          </button>
          <div class="loc-head">Popular areas</div>
          {LOCALITIES.map((l) => (
            <button
              type="button"
              role="option"
              aria-selected={point.label === l.name}
              class={`loc-opt ${point.label === l.name ? 'on' : ''}`}
              key={l.id}
              onClick={() => {
                deliveryPoint.set({ lat: l.lat, lng: l.lng, label: l.name, detail: l.area, source: 'locality' });
                setOpen(false);
              }}
            >
              <strong>{l.name}</strong>
              <span>{l.area}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function SearchBox({ autoFocus = false, big = false }: { autoFocus?: boolean; big?: boolean }) {
  const r = useRoute();
  const data = useStore(catalog).data;
  const [q, setQ] = useState(r.path === '/search' ? (r.query.get('q') ?? '') : '');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const wrap = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (r.path === '/search') setQ(r.query.get('q') ?? '');
  }, [r.path, r.query.toString()]);
  useEffect(() => {
    const close = (e: MouseEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);
  const suggestions = useMemo(() => {
    if (!data || q.trim().length < 2) return [];
    const s = searchCatalog(data, q);
    return [
      ...s.categories.slice(0, 2).map((c) => ({
        kind: 'Category',
        label: c.name,
        photo: c.photo,
        href: `/search?cat=${c.slug}`,
        veg: null as boolean | null,
      })),
      ...s.restaurants.slice(0, 3).map((x) => ({
        kind: 'Restaurant',
        label: x.name,
        photo: x.image,
        href: `/restaurant/${x.slug}`,
        veg: null as boolean | null,
      })),
      ...s.items.slice(0, 4).map((i) => {
        const rest = data.restaurants.find((x) => x.id === i.restaurant_id);
        return {
          kind: `Dish · ${rest?.name ?? ''}`,
          label: i.name,
          photo: i.image,
          href: `/restaurant/${rest?.slug}/item/${i.slug}`,
          veg: i.is_veg as boolean | null,
        };
      }),
    ];
  }, [data, q]);
  const go = (href: string) => {
    setOpen(false);
    navigate(href);
  };
  const submit = (e: Event) => {
    e.preventDefault();
    const pick = suggestions[active];
    if (pick) return go(pick.href);
    go(`/search?q=${encodeURIComponent(q.trim())}`);
  };
  const listId = useId();
  return (
    <form class={`search ${big ? 'search-big' : ''}`} role="search" onSubmit={submit} ref={wrap}>
      <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" class="search-icon">
        <path
          fill="currentColor"
          d="M10 2a8 8 0 0 1 6.3 12.9l5.4 5.4-1.4 1.4-5.4-5.4A8 8 0 1 1 10 2zm0 2a6 6 0 1 0 0 12 6 6 0 0 0 0-12z"
        />
      </svg>
      <input
        type="search"
        placeholder="Search for restaurants, dishes or cuisines"
        aria-label="Search for restaurants, dishes or cuisines"
        role="combobox"
        aria-autocomplete="list"
        aria-controls={listId}
        aria-expanded={open && suggestions.length > 0}
        value={q}
        autoFocus={autoFocus}
        onInput={(e) => {
          setQ((e.target as HTMLInputElement).value);
          setOpen(true);
          setActive(-1);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActive((a) => Math.min(suggestions.length - 1, a + 1));
          }
          if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive((a) => Math.max(-1, a - 1));
          }
          if (e.key === 'Escape') setOpen(false);
        }}
      />
      {open && suggestions.length > 0 && (
        <ul class="suggest" role="listbox" id={listId}>
          {suggestions.map((s, i) => (
            <li key={s.href} role="option" aria-selected={i === active}>
              <a
                href={s.href}
                class={i === active ? 'on' : ''}
                onMouseDown={(e) => {
                  e.preventDefault();
                  go(s.href);
                }}
              >
                <Photo photo={s.photo} w={48} h={48} alt="" class="suggest-img" />
                <span>
                  <strong>
                    {s.veg !== null && <VegMark veg={s.veg} />} {s.label}
                  </strong>
                  <small>{s.kind}</small>
                </span>
              </a>
            </li>
          ))}
          <li>
            <a
              href={`/search?q=${encodeURIComponent(q)}`}
              class="suggest-all"
              onMouseDown={(e) => {
                e.preventDefault();
                go(`/search?q=${encodeURIComponent(q.trim())}`);
              }}
            >
              See all results for “{q.trim()}”
            </a>
          </li>
        </ul>
      )}
    </form>
  );
}

function UserMenu() {
  const s = useStore(session);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  if (!s) {
    return (
      <div class="auth-links">
        <Link href="/login" class="btn btn-ghost">
          Log in
        </Link>
        <Link href="/signup" class="btn btn-primary btn-sm hide-sm">
          Sign up
        </Link>
      </div>
    );
  }
  const role = s.user.role;
  const links: [string, string][] =
    role === 'customer'
      ? [
          ['/orders', 'My orders'],
          ['/account', 'Profile & addresses'],
        ]
      : role === 'restaurant'
        ? [['/partner', 'Restaurant dashboard']]
        : role === 'rider'
          ? [['/rider', 'Rider dashboard']]
          : [['/admin', 'Admin dashboard']];
  return (
    <div class="user-menu" ref={ref}>
      <button type="button" class="avatar-btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span class="avatar" aria-hidden="true">
          {s.user.name.slice(0, 1).toUpperCase()}
        </span>
        <span class="hide-sm">{s.user.name.split(' ')[0]}</span>
        <span class="chev" aria-hidden="true">
          ▾
        </span>
      </button>
      {open && (
        <div class="menu-pop" role="menu">
          <div class="menu-head">
            <strong>{s.user.name}</strong>
            <span>{s.user.email}</span>
          </div>
          {links.map(([href, label]) => (
            <Link key={href} href={href} role="menuitem" onClick={() => setOpen(false)}>
              {label}
            </Link>
          ))}
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              session.set(null);
              setOpen(false);
              navigate('/');
              toast('You have been logged out');
            }}
          >
            Log out
          </button>
        </div>
      )}
    </div>
  );
}

export function Header({ minimal = false }: { minimal?: boolean }) {
  const c = useStore(cart);
  const s = useStore(session);
  const count = cartCount(c);
  const showShop = !s || s.user.role === 'customer';
  return (
    <header class="header">
      <div class="header-row container">
        <Logo />
        {!minimal && showShop && <LocationPicker />}
        {!minimal && showShop && (
          <div class="header-search hide-sm">
            <SearchBox />
          </div>
        )}
        <nav class="header-nav" aria-label="Account">
          {showShop && !minimal && (
            <Link href="/cart" class="cart-btn" aria-label={`Cart, ${count} items`}>
              <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
                <path
                  fill="currentColor"
                  d="M7 18a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm10 0a2 2 0 1 0 0 4 2 2 0 0 0 0-4zM5.2 4l.6 3H21l-2.2 8.2a2 2 0 0 1-1.9 1.5H8.4a2 2 0 0 1-2-1.6L4.3 4H2V2h3.9z"
                />
              </svg>
              {count > 0 && <span class="cart-count">{count}</span>}
            </Link>
          )}
          <UserMenu />
        </nav>
      </div>
      {!minimal && showShop && (
        <div class="container show-sm header-search-sm">
          <SearchBox />
        </div>
      )}
    </header>
  );
}

export function Footer() {
  const data = useStore(catalog).data;
  return (
    <footer class="footer">
      <div class="container footer-grid">
        <div class="footer-brand">
          <Logo light />
          <p>Good food. Delivered fresh.</p>
          <p class="footer-small">
            Live tracking from the kitchen to your door. Prices in Indian rupees, inclusive of the amounts shown at
            checkout.
          </p>
        </div>
        <div>
          <h4>Explore</h4>
          <Link href="/search">All restaurants</Link>
          {(data?.categories ?? []).slice(0, 5).map((c) => (
            <Link key={c.slug} href={`/search?cat=${c.slug}`}>
              {c.name}
            </Link>
          ))}
        </div>
        <div>
          <h4>For partners</h4>
          <Link href="/login?role=restaurant">Restaurant dashboard</Link>
          <Link href="/login?role=rider">Ride with TOMATO</Link>
          <a href="/docs">Developer API</a>
        </div>
        <div>
          <h4>Help &amp; contact</h4>
          <a href="mailto:support@tomato.example">support@tomato.example</a>
          <span>+91 11 4000 0000 (demo)</span>
          <span>Connaught Place, New Delhi 110001</span>
        </div>
      </div>
      <div class="container footer-bottom">
        <span>© {new Date().getFullYear()} TOMATO. A demo food delivery platform.</span>
        <span>
          Restaurants, menus, ratings and prices are sample data. Food photos from{' '}
          <a href="https://www.pexels.com/license/" rel="noopener noreferrer" target="_blank">
            Pexels
          </a>
          .
        </span>
      </div>
    </footer>
  );
}

export function MiniLogo() {
  return <LogoMark size={22} />;
}
