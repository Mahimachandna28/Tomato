import { useEffect, useMemo, useState } from 'preact/hooks';
import { itemSheet, MenuRow } from '../components/shop';
import { CopyCode, Empty, Link, Notice, Photo, Rating, Skeleton, useTitle } from '../components/ui';
import { api, errorText } from '../lib/api';
import { cart, cartCount, cartSubtotal } from '../lib/cart';
import { catalog } from '../lib/catalog';
import { offerCode, rupees } from '../lib/format';
import { deliveryPoint, locationPicker } from '../lib/location';
import { useStore } from '../lib/store';
import type { MenuItem, Restaurant } from '../lib/types';

export function RestaurantPage({ slug, itemSlug }: { slug: string; itemSlug?: string }) {
  const point = useStore(deliveryPoint);
  const liveCoupons = useStore(catalog).data?.coupons;
  const photosReady = useStore(catalog).data;
  const c = useStore(cart);
  const [data, setData] = useState<{ restaurant: Restaurant; items: MenuItem[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [vegOnly, setVegOnly] = useState(false);
  useTitle(data?.restaurant.name ?? 'Restaurant');

  useEffect(() => {
    let alive = true;
    setError(null);
    api<{ restaurant: Restaurant; items: MenuItem[] }>(
      'GET',
      `/api/catalog/restaurants/${encodeURIComponent(slug)}?lat=${point.lat}&lng=${point.lng}`,
      undefined,
      { auth: false },
    )
      .then((d) => alive && setData(d))
      .catch((e) => alive && setError(errorText(e)));
    return () => {
      alive = false;
    };
  }, [slug, point.lat, point.lng]);

  // /restaurant/:slug/item/:item opens the dish sheet (deep link).
  useEffect(() => {
    if (!data || !itemSlug) return;
    const item = data.items.find((i) => i.slug === itemSlug);
    if (item) itemSheet.set({ restaurant: data.restaurant, item, closeTo: `/restaurant/${slug}` });
  }, [data, itemSlug]);

  const sections = useMemo(() => {
    if (!data) return [];
    const t = q.trim().toLowerCase();
    const list = data.items.filter(
      (i) => (!vegOnly || i.is_veg) && (!t || `${i.name} ${i.description}`.toLowerCase().includes(t)),
    );
    const map = new Map<string, MenuItem[]>();
    const best = list.filter((i) => i.bestseller);
    if (best.length && !t) map.set('Bestsellers', best);
    for (const i of list) map.set(i.section, [...(map.get(i.section) ?? []), i]);
    return [...map.entries()];
  }, [data, q, vegOnly]);

  if (error) {
    return (
      <main id="main" class="container page">
        <Empty
          title="Restaurant not found"
          text={error}
          action={
            <Link href="/search" class="btn btn-primary">
              Browse restaurants
            </Link>
          }
        />
      </main>
    );
  }
  if (!data || !photosReady) {
    return (
      <main id="main" class="container page" aria-busy="true">
        <Skeleton h={260} r={20} />
        <div style={{ height: '16px' }} />
        <Skeleton h={28} w="40%" />
        <div style={{ height: '10px' }} />
        <Skeleton h={16} w="60%" />
      </main>
    );
  }
  const r = data.restaurant;
  const offer = offerCode(r.offer, liveCoupons);
  const offerCodeText = offer.code;
  const inThisCart = c.restaurant_id === r.id ? cartCount(c) : 0;
  return (
    <main id="main" class="page-restaurant">
      <div class="rhero">
        <Photo photo={r.image} w={1280} h={360} alt={`Signature dishes at ${r.name}`} class="rhero-img" eager />
        <div class="rhero-shade" />
        <div class="container rhero-content">
          <div class="rlogo">
            <Photo photo={data.items[0]?.image ?? r.image} w={96} h={96} alt="" />
          </div>
          <div>
            <nav class="crumbs" aria-label="Breadcrumb">
              <Link href="/">Home</Link> / <Link href="/search">Restaurants</Link> / <span>{r.name}</span>
            </nav>
            <h1>{r.name}</h1>
            <p>{r.cuisines.join(' · ')}</p>
            <p class="rhero-addr">{r.address}</p>
          </div>
        </div>
      </div>
      <div class="container">
        <div class="rfacts">
          <div>
            <Rating value={r.rating} />
            <span>{r.rating_count.toLocaleString('en-IN')} ratings</span>
          </div>
          <div>
            <strong>
              {r.unavailable_reason === 'OUT_OF_DELIVERY_AREA'
                ? 'Not deliverable'
                : `${r.delivery_minutes.min}–${r.delivery_minutes.max} min`}
            </strong>
            <span>Delivery time{r.distance_km !== null ? ` · ${r.distance_km} km` : ''}</span>
          </div>
          <div>
            <strong>{r.delivery_fee ? rupees(r.delivery_fee) : 'Free'}</strong>
            <span>Delivery fee</span>
          </div>
          <div>
            <strong>{rupees(r.cost_for_two)}</strong>
            <span>Cost for two</span>
          </div>
          <div>
            <strong class={r.is_open ? 'ok' : 'bad'}>{r.is_open ? 'Open now' : 'Closed'}</strong>
            <span>{r.veg_only ? 'Pure vegetarian' : 'Veg & non-veg'}</span>
          </div>
          {r.hours && (
            <div>
              <strong>
                {r.hours.opens}–{r.hours.closes}
              </strong>
              <span>Opening hours</span>
            </div>
          )}
          {r.delivery_radius_km !== undefined && (
            <div>
              <strong>{r.delivery_radius_km} km</strong>
              <span>Delivery radius</span>
            </div>
          )}
        </div>
        {(r.description || r.is_demo) && (
          <p class="rabout">
            {r.description}
            {r.is_demo && <span class="demo-pill">Demo listing · not a real business</span>}
          </p>
        )}
        {r.is_active === false && (
          <Notice kind="warn">{r.name} is not listed on TOMATO right now and isn’t taking orders.</Notice>
        )}
        {!r.is_open && (
          <Notice kind="warn">{r.name} isn’t accepting orders right now. You can still browse the menu.</Notice>
        )}
        {r.unavailable_reason === 'OUT_OF_DELIVERY_AREA' && (
          <Notice kind="warn">
            {r.name} {r.city ? `(${r.locality ? `${r.locality}, ` : ''}${r.city}) ` : ''}does not deliver to{' '}
            {point.label}
            {r.delivery_radius_km !== undefined ? `: it delivers within ${r.delivery_radius_km} km` : ''}.{' '}
            <button type="button" class="link-btn" onClick={() => locationPicker.set(true)}>
              Change delivery location
            </button>
          </Notice>
        )}
        {offer.show && (
          <div class="roffer">
            <span class="roffer-icon" aria-hidden="true">
              %
            </span>
            <div>
              <strong>{r.offer!.split(' · ')[0]}</strong>
              {offerCodeText ? <CopyCode code={offerCodeText} /> : <span>{r.offer!.split(' · ')[1] ?? ''}</span>}
            </div>
          </div>
        )}

        <div class="menu-layout">
          <nav class="menu-nav" aria-label="Menu sections">
            <h2 class="sr-only">Menu sections</h2>
            {sections.map(([name, items]) => (
              <a key={name} href={`#sec-${encodeURIComponent(name)}`}>
                {name} <span>{items.length}</span>
              </a>
            ))}
          </nav>
          <div class="menu-main">
            <div class="menu-tools">
              <input
                type="search"
                placeholder={`Search the ${r.name} menu`}
                aria-label="Search menu"
                value={q}
                onInput={(e) => setQ((e.target as HTMLInputElement).value)}
              />
              {!r.veg_only && (
                <label class="toggle">
                  <input
                    type="checkbox"
                    checked={vegOnly}
                    onChange={(e) => setVegOnly((e.target as HTMLInputElement).checked)}
                  />
                  <span class="toggle-ui" aria-hidden="true" />
                  Veg only
                </label>
              )}
            </div>
            {sections.length === 0 && <Empty title="No dishes match" text="Try another search." />}
            {sections.map(([name, items]) => (
              <section key={name} id={`sec-${encodeURIComponent(name)}`} class="menu-sec">
                <h2>
                  {name} <span class="muted">({items.length})</span>
                </h2>
                {items.map((i) => (
                  <MenuRow key={`${name}-${i.id}`} r={r} item={i} />
                ))}
              </section>
            ))}
          </div>
        </div>
      </div>
      {inThisCart > 0 && (
        <div class="cart-bar">
          <div class="container cart-bar-row">
            <span>
              <strong>
                {inThisCart} item{inThisCart > 1 ? 's' : ''}
              </strong>{' '}
              · {rupees(cartSubtotal(c))} <small>plus taxes</small>
            </span>
            <Link href="/cart" class="btn btn-light">
              View cart →
            </Link>
          </div>
        </div>
      )}
    </main>
  );
}
