import { useEffect, useId, useMemo, useRef, useState } from 'preact/hooks';
import { pointFromSaved } from '../lib/address';
import { api, session } from '../lib/api';
import { cart, cartCount } from '../lib/cart';
import { catalog, searchCatalog } from '../lib/catalog';
import { AREA_CITIES, currentPosition, deliveryPoint, locationPicker, nearestAreaCity } from '../lib/location';
import { navigate, useRoute } from '../lib/router';
import { useStore } from '../lib/store';
import { toast } from '../lib/toast';
import type { Address, Role } from '../lib/types';
import { ManualAddressForm } from './address-form';
import { Link, Logo, LogoMark, Photo, VegMark } from './ui';

export const HOME_FOR: Record<Role, string> = {
  customer: '/',
  restaurant: '/partner',
  rider: '/rider',
  admin: '/admin',
};

const PRECISION_NOTE: Record<string, string> = {
  locality: 'Located to your area; your rider will use the full address.',
  postcode: 'Located to your PIN code area; your rider will use the full address.',
};

function LocationPicker() {
  const point = useStore(deliveryPoint);
  const s = useStore(session);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [manual, setManual] = useState(false);
  const [saved, setSaved] = useState<Address[] | null>(null);
  const [citySlug, setCitySlug] = useState(() => nearestAreaCity(point).slug);
  // Each time the picker opens it starts on the city of the current delivery point
  // (set together with `open`, so a city the customer picks right away is never reset).
  const openPicker = () => {
    setCitySlug(nearestAreaCity(deliveryPoint.get()).slug);
    setOpen(true);
  };
  const askedOpen = useStore(locationPicker);
  useEffect(() => {
    if (!askedOpen) return;
    locationPicker.set(false);
    openPicker();
    btn.current?.scrollIntoView({ block: 'nearest' });
  }, [askedOpen]);
  const city = AREA_CITIES.find((c) => c.slug === citySlug) ?? AREA_CITIES[0]!;
  const ref = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const popId = useId();
  const customer = s?.user.role === 'customer';
  const close = (focus = false) => {
    setOpen(false);
    setManual(false);
    if (focus) btn.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && close();
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && close(true);
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', esc);
    return () => (document.removeEventListener('mousedown', outside), document.removeEventListener('keydown', esc));
  }, [open]);
  useEffect(() => {
    if (!open || !customer) return;
    api<{ addresses: Address[] }>('GET', '/api/me/addresses')
      .then((r) => setSaved(r.addresses))
      .catch(() => setSaved([]));
  }, [open, customer]);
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
      close(true);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const personal = point.source === 'manual' || point.source === 'saved';
  const others = (saved ?? []).filter((a) => a.id !== point.addressId);
  return (
    <div class="loc" ref={ref}>
      <button
        type="button"
        ref={btn}
        class="loc-btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popId : undefined}
        aria-label={`Delivering to ${point.label}, ${point.detail}. Change delivery location`}
        onClick={() => (open ? close() : openPicker())}
      >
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
        <div class="loc-pop" id={popId} role="dialog" aria-label="Choose delivery location">
          {personal && !manual && (
            <div class="loc-current">
              <span class="loc-current-k">Delivering to</span>
              <strong>{point.label}</strong>
              <span>{point.address ?? point.detail}</span>
              {point.precision && PRECISION_NOTE[point.precision] && <small>{PRECISION_NOTE[point.precision]}</small>}
              {point.source === 'manual' && (
                <button type="button" class="btn btn-light btn-sm loc-edit" onClick={() => setManual(true)}>
                  ✎ Edit address
                </button>
              )}
            </div>
          )}
          <button type="button" class="loc-gps" onClick={gps} disabled={busy}>
            ◎ {busy ? 'Locating…' : 'Use my current location'}
          </button>
          <button
            type="button"
            class={`loc-manual ${manual ? 'on' : ''}`}
            aria-expanded={manual}
            onClick={() => setManual(!manual)}
          >
            <span aria-hidden="true">✎</span> Enter address manually
            <span class="chev" aria-hidden="true">
              {manual ? '▴' : '▾'}
            </span>
          </button>
          {manual && (
            <ManualAddressForm
              initial={point.source === 'manual' ? point.manual : undefined}
              onSaved={(p) => {
                toast(p.addressId ? 'Delivery address saved to your account' : 'Delivery address saved', 'ok');
                close(true);
              }}
              onCancel={() => setManual(false)}
            />
          )}
          {!manual && customer && others.length > 0 && (
            <>
              <div class="loc-head" id={`${popId}-saved`}>
                Saved addresses
              </div>
              <div role="group" aria-labelledby={`${popId}-saved`}>
                {others.map((a) => (
                  <button
                    type="button"
                    class="loc-opt loc-saved"
                    key={a.id}
                    onClick={() => {
                      deliveryPoint.set(pointFromSaved(a));
                      if (!a.is_default) void api('POST', `/api/me/addresses/${a.id}/default`).catch(() => undefined);
                      close(true);
                    }}
                  >
                    <strong>{a.label}</strong>
                    <span>{a.address}</span>
                  </button>
                ))}
              </div>
            </>
          )}
          {!manual && (
            <>
              <div class="loc-head loc-head-row">
                <span id={`${popId}-areas`}>Popular areas</span>
                <label class="loc-city">
                  <span class="sr-only">City</span>
                  <select
                    value={city.slug}
                    aria-label="City for popular areas"
                    onChange={(e) => setCitySlug((e.target as HTMLSelectElement).value)}
                  >
                    {AREA_CITIES.map((c) => (
                      <option key={c.slug} value={c.slug}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div role="group" aria-labelledby={`${popId}-areas`} class="loc-areas">
                {city.areas.map((l) => {
                  const on = point.source === 'locality' && point.label === l.name && point.detail === l.area;
                  return (
                    <button
                      type="button"
                      aria-pressed={on}
                      class={`loc-opt ${on ? 'on' : ''}`}
                      key={l.id}
                      onClick={() => {
                        deliveryPoint.set({
                          lat: l.lat,
                          lng: l.lng,
                          label: l.name,
                          detail: l.area,
                          source: 'locality',
                        });
                        close(true);
                      }}
                    >
                      <strong>{l.name}</strong>
                      <span>{l.area}</span>
                    </button>
                  );
                })}
              </div>
            </>
          )}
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
      <button
        type="button"
        class="avatar-btn"
        aria-label={`Account menu: ${s.user.name}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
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
