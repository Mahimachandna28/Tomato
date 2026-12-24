import { useEffect, useMemo, useState } from 'preact/hooks';
import { Empty, Field, Link, Notice, Photo, Spinner, Stepper, useTitle, VegMark } from '../components/ui';
import { api, ApiError, errorText, newKey, session } from '../lib/api';
import { cart, cartCount, clearCart, estimate, setCoupon, setQuantity, type Cart } from '../lib/cart';
import { catalog } from '../lib/catalog';
import { rupees } from '../lib/format';
import { ManualAddressForm } from '../components/address-form';
import { pointFromSaved } from '../lib/address';
import { serviceability } from '../../../cloudflare/src/catalog/serviceability';
import { deliveryPoint, locationPicker } from '../lib/location';
import { navigate } from '../lib/router';
import { useStore } from '../lib/store';
import { toast } from '../lib/toast';
import type { Address, Order, Quote, Restaurant } from '../lib/types';

function CouponBox({
  value,
  onApply,
  message,
  valid,
}: {
  value: string | null;
  onApply: (c: string | null) => void;
  message?: string;
  valid?: boolean;
}) {
  const data = useStore(catalog).data;
  const [code, setCode] = useState(value ?? '');
  useEffect(() => setCode(value ?? ''), [value]);
  return (
    <div class="coupon">
      <h3>Offers &amp; coupons</h3>
      <form
        class="coupon-row"
        onSubmit={(e) => {
          e.preventDefault();
          onApply(code.trim().toUpperCase() || null);
        }}
      >
        <input
          placeholder="Enter coupon code"
          aria-label="Coupon code"
          value={code}
          onInput={(e) => setCode((e.target as HTMLInputElement).value.toUpperCase())}
        />
        {value ? (
          <button type="button" class="btn btn-ghost btn-sm" onClick={() => onApply(null)}>
            Remove
          </button>
        ) : (
          <button type="submit" class="btn btn-outline btn-sm" disabled={!code.trim()}>
            Apply
          </button>
        )}
      </form>
      {value && message && (
        <p class={valid ? 'ok small' : 'bad small'}>{valid ? `✓ ${value} applied · ${message}` : message}</p>
      )}
      <div class="coupon-list">
        {data?.coupons.map((c) => (
          <button
            key={c.code}
            type="button"
            class={`coupon-chip ${value === c.code ? 'on' : ''}`}
            onClick={() => onApply(c.code)}
          >
            <strong>{c.code}</strong>
            <span>
              {c.title} · {c.description}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

function Bill({ rows, total, verified }: { rows: [string, number, string?][]; total: number; verified: boolean }) {
  return (
    <div class="bill">
      <h3>Bill details</h3>
      {rows.map(([label, v, cls]) => (
        <div key={label} class={`bill-row ${cls ?? ''}`}>
          <span>{label}</span>
          <span>{v < 0 ? `− ${rupees(-v)}` : rupees(v)}</span>
        </div>
      ))}
      <div class="bill-row bill-total">
        <span>To pay</span>
        <span>{rupees(total)}</span>
      </div>
      <p class="small muted">
        {verified
          ? '✓ Prices verified by TOMATO servers'
          : 'Estimated. The final amount is confirmed on our servers at checkout.'}
      </p>
    </div>
  );
}

function CartLines({ c }: { c: Cart }) {
  return (
    <ul class="cart-lines">
      {c.lines.map((l) => (
        <li key={l.key} class="cart-line">
          <Photo photo={l.image} w={64} h={64} alt="" class="cart-line-img" />
          <div class="cart-line-info">
            <div>
              <VegMark veg={l.is_veg} /> <strong>{l.name}</strong>
            </div>
            {l.option_labels.length > 0 && <small class="muted">{l.option_labels.join(', ')}</small>}
            <small class="muted">{rupees(l.unit_price)} each</small>
          </div>
          <Stepper value={l.quantity} label={l.name} size="sm" onChange={(n) => setQuantity(l.key, n)} />
          <span class="cart-line-total">{rupees(l.unit_price * l.quantity)}</span>
        </li>
      ))}
    </ul>
  );
}

export function CartPage() {
  useTitle('Cart');
  const c = useStore(cart);
  const data = useStore(catalog).data;
  const s = useStore(session);
  const est = useMemo(() => estimate(c, data), [c, data]);
  const coupon = data?.coupons.find((x) => x.code === c.coupon);
  if (!c.lines.length) {
    return (
      <main id="main" class="container page">
        <Empty
          title="Your cart is empty"
          text="Good food is always cooking. Go ahead, order some yummy items from the menu."
          action={
            <Link href="/search" class="btn btn-primary">
              Browse restaurants
            </Link>
          }
        />
      </main>
    );
  }
  return (
    <main id="main" class="container page">
      <h1>Your cart</h1>
      {data?.location && !data.restaurants.some((r) => r.id === c.restaurant_id) && (
        <div class="recover" role="alert">
          <strong>{c.restaurant_name} doesn’t deliver to your selected address right now.</strong>
          <span>Change your delivery address, or clear the cart and pick a restaurant near you.</span>
          <div class="recover-actions">
            <button type="button" class="btn btn-sm btn-light" onClick={() => locationPicker.set(true)}>
              Change delivery address
            </button>
            <button
              type="button"
              class="btn btn-sm btn-primary"
              onClick={() => {
                clearCart();
                navigate('/');
              }}
            >
              Find restaurants near you
            </button>
          </div>
        </div>
      )}
      <div class="checkout-grid">
        <div class="panel">
          <div class="panel-head">
            <h2>
              <Link href={`/restaurant/${c.restaurant_slug}`}>{c.restaurant_name}</Link>
            </h2>
            <button type="button" class="link-btn" onClick={clearCart}>
              Clear cart
            </button>
          </div>
          <CartLines c={c} />
          <Link href={`/restaurant/${c.restaurant_slug}`} class="link-btn">
            + Add more items
          </Link>
        </div>
        <aside class="panel sticky">
          <CouponBox
            value={c.coupon}
            onApply={setCoupon}
            valid={!!coupon && est.subtotal >= coupon.min_subtotal}
            message={
              !c.coupon
                ? undefined
                : !coupon
                  ? 'This coupon code is not valid'
                  : est.subtotal >= coupon.min_subtotal
                    ? coupon.title
                    : `Add ${rupees(coupon.min_subtotal - est.subtotal)} more to use ${coupon.code}`
            }
          />
          <Bill
            verified={false}
            total={est.total}
            rows={[
              ['Item total', est.subtotal],
              ['Delivery fee', est.fee],
              ...(est.discount ? ([['Coupon discount', -est.discount, 'ok']] as [string, number, string][]) : []),
              ...(est.deliveryDiscount
                ? ([['Free delivery', -est.deliveryDiscount, 'ok']] as [string, number, string][])
                : []),
              [`GST (${est.rate}%)`, est.tax],
            ]}
          />
          {s && s.user.role !== 'customer' ? (
            <Notice kind="warn">You are signed in as a {s.user.role}. Sign in with a customer account to order.</Notice>
          ) : (
            <button
              type="button"
              class="btn btn-primary btn-block btn-lg"
              onClick={() => navigate(s ? '/checkout' : '/login?next=/checkout')}
            >
              {s ? 'Proceed to checkout' : 'Log in to checkout'}
            </button>
          )}
        </aside>
      </div>
    </main>
  );
}

// -------------------------------------------------------------------- checkout

const PHONE = /^(\+91)?[6-9]\d{9}$/;

export function CheckoutPage() {
  useTitle('Checkout');
  const c = useStore(cart);
  const s = useStore(session)!;
  const point = useStore(deliveryPoint);
  const catalogData = useStore(catalog).data;
  const [addresses, setAddresses] = useState<Address[] | null>(null);
  // 'new' = enter an address; 'active' = the typed address in use (not on the account); 'gps' = device location
  const [addrId, setAddrId] = useState<string>('new');
  const [gpsText, setGpsText] = useState('');
  const [gpsSave, setGpsSave] = useState(true);
  const [contact, setContact] = useState({ name: s.user.name, phone: '' });
  const [notes, setNotes] = useState('');
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteErr, setQuoteErr] = useState<ApiError | null>(null);
  const [placing, setPlacing] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  // The cart's restaurant (location, radius, open/active) for the delivery check.
  const [rest, setRest] = useState<Restaurant | null>(null);
  // Set when the server refuses the checkout for this restaurant and address.
  const [refused, setRefused] = useState<'OUT_OF_DELIVERY_AREA' | 'RESTAURANT_CLOSED' | null>(null);

  // The delivery point changed elsewhere (location picker): follow it, so checkout
  // always uses the coordinates the customer is browsing with.
  useEffect(() => {
    if (!addresses) return;
    setRefused(null);
    const saved = point.addressId && addresses.find((a) => a.id === point.addressId);
    if (saved) setAddrId(saved.id);
    else if (point.source === 'manual' && point.address) setAddrId('active');
    else if (point.source === 'gps') setAddrId('gps');
    else if (
      !addresses.some(
        (a) => a.id === addrId && Math.abs(a.lat - point.lat) < 1e-4 && Math.abs(a.lng - point.lng) < 1e-4,
      )
    )
      setAddrId('new');
  }, [point.lat, point.lng, point.addressId]);

  useEffect(() => {
    if (!c.restaurant_slug) return;
    const p = deliveryPoint.get();
    api<{ restaurant: Restaurant }>(
      'GET',
      `/api/catalog/restaurants/${c.restaurant_slug}?lat=${p.lat}&lng=${p.lng}`,
      undefined,
      { auth: false },
    )
      .then((r) => setRest(r.restaurant))
      .catch(() => setRest(null));
  }, [c.restaurant_slug]);

  useEffect(() => {
    api<{ addresses: Address[] }>('GET', '/api/me/addresses')
      .then((r) => {
        setAddresses(r.addresses);
        // Start from the delivery point the customer browsed with, so the
        // restaurants they saw and checkout use the same coordinates. Never
        // swap it for a saved address the cart's restaurant can't deliver to.
        const p = deliveryPoint.get();
        const active = p.addressId && r.addresses.find((a) => a.id === p.addressId);
        if (active) return setAddrId(active.id);
        if (p.source === 'manual') return setAddrId('active');
        if (p.source === 'gps') return setAddrId('gps');
        const near = r.addresses
          .map((a) => ({ a, d: Math.hypot(a.lat - p.lat, (a.lng - p.lng) * Math.cos((p.lat * Math.PI) / 180)) }))
          .filter((x) => x.d * 111.32 <= 3) // within ~3 km of the area they picked
          .sort((x, y) => x.d - y.d)[0]?.a;
        if (near) {
          setAddrId(near.id);
          deliveryPoint.set(pointFromSaved(near));
        }
      })
      .catch(() => setAddresses([]));
    api<{ phone: string | null; name: string }>('GET', '/api/me/profile')
      .then((p) => setContact((x) => ({ name: x.name || p.name, phone: x.phone || p.phone || '' })))
      .catch(() => undefined);
  }, []);

  const body = useMemo(
    () => ({
      restaurant_id: c.restaurant_id,
      items: c.lines.map((l) => ({ menu_item_id: l.menu_item_id, quantity: l.quantity, options: l.options })),
      coupon: c.coupon,
    }),
    [c],
  );

  // Server quote: refreshed whenever the cart or coupon changes.
  useEffect(() => {
    if (!c.lines.length) return;
    const ctl = new AbortController();
    const t = setTimeout(() => {
      api<Quote>('POST', '/api/checkout/quote', body, { signal: ctl.signal })
        .then((q) => {
          setQuote(q);
          setQuoteErr(null);
        })
        .catch((e) => {
          if ((e as Error).name !== 'AbortError')
            setQuoteErr(e instanceof ApiError ? e : new ApiError(0, 'ERROR', errorText(e)));
        });
    }, 250);
    return () => (clearTimeout(t), ctl.abort());
  }, [body]);

  if (!c.lines.length) {
    return (
      <main id="main" class="container page">
        <Empty
          title="Your cart is empty"
          action={
            <Link href="/search" class="btn btn-primary">
              Browse restaurants
            </Link>
          }
        />
      </main>
    );
  }

  const chosen = addresses?.find((a) => a.id === addrId);
  const typed = addrId === 'active' && point.source === 'manual' && point.address ? point : null;
  const gpsPoint = addrId === 'gps' && point.source === 'gps' ? point : null;
  const address = chosen
    ? { label: chosen.label, address: chosen.address, lat: chosen.lat, lng: chosen.lng }
    : typed
      ? { label: 'Home', address: typed.address!, lat: typed.lat, lng: typed.lng }
      : gpsPoint && gpsText.trim().length >= 5
        ? { label: 'Current location', address: gpsText.trim(), lat: gpsPoint.lat, lng: gpsPoint.lng }
        : null;
  const addressText = address?.address ?? '';
  // The storefront list is filtered for the delivery point with the same rule as
  // checkout; when it was loaded for this very address, it tells us up front
  // whether the cart's restaurant delivers there (the server checks again).
  const listed = catalogData?.location;
  const sameSpot =
    !!address && !!listed && Math.abs(listed.lat - address.lat) < 1e-4 && Math.abs(listed.lng - address.lng) < 1e-4;
  // Same rule as the server (shared serviceability.ts): the restaurant's own radius around its location.
  const svc = rest && address ? serviceability(rest, address) : null;
  const tooFar =
    refused === 'OUT_OF_DELIVERY_AREA' ||
    (svc
      ? svc.reason === 'OUT_OF_DELIVERY_AREA'
      : sameSpot && !catalogData!.restaurants.some((r) => r.id === c.restaurant_id));
  const closedNow = refused === 'RESTAURANT_CLOSED' || svc?.reason === 'CLOSED' || svc?.reason === 'INACTIVE';
  const outside = (a: { lat: number; lng: number }) =>
    !!rest && serviceability(rest, a).reason === 'OUT_OF_DELIVERY_AREA';
  const browseHere = () => {
    if (address)
      deliveryPoint.set({
        lat: address.lat,
        lng: address.lng,
        label: address.label,
        detail: address.address,
        source: 'manual',
        address: address.address,
      });
    clearCart();
    navigate('/');
  };
  const phoneOk = PHONE.test(contact.phone.replace(/[\s-]/g, ''));
  const choose = (id: string) => {
    setAddrId(id);
    setRefused(null);
    const a = addresses?.find((x) => x.id === id);
    if (a) deliveryPoint.set(pointFromSaved(a));
  };
  const unavailableId =
    quoteErr?.code === 'ITEM_UNAVAILABLE' || quoteErr?.code === 'ITEM_NOT_FOUND'
      ? (quoteErr.details as { menu_item_id?: string } | undefined)?.menu_item_id
      : undefined;

  const place = async () => {
    setTouched(true);
    setErr(null);
    if (!phoneOk || !address || contact.name.trim().length < 2 || !quote) return;
    setPlacing(true);
    // One idempotency key per cart + total: a retry after a network error cannot create a second order.
    const fp = JSON.stringify([body, quote.total, addressText]);
    const stored = JSON.parse(sessionStorage.getItem('tomato.checkout-key') ?? 'null') as {
      fp: string;
      key: string;
    } | null;
    const key = stored?.fp === fp ? stored.key : newKey();
    sessionStorage.setItem('tomato.checkout-key', JSON.stringify({ fp, key }));
    try {
      if (gpsPoint && gpsSave) {
        await api('POST', '/api/me/addresses', address).catch(() => undefined);
      }
      const res = await api<{ order: Order; quote: Quote }>(
        'POST',
        '/api/checkout/orders',
        {
          ...body,
          address,
          contact: { name: contact.name.trim(), phone: contact.phone },
          notes: notes.trim() || undefined,
          expected_total: quote.total,
        },
        { headers: { 'Idempotency-Key': key } },
      );
      sessionStorage.removeItem('tomato.checkout-key');
      clearCart();
      navigate(`/orders/${res.order.id}?pay=1`);
    } catch (e) {
      if (e instanceof ApiError && (e.code === 'OUT_OF_DELIVERY_AREA' || e.code === 'RESTAURANT_CLOSED')) {
        setRefused(e.code);
      } else if (e instanceof ApiError && e.code === 'PRICE_CHANGED') {
        setQuote((e.details as { quote: Quote }).quote);
        setErr('Prices changed since you opened checkout. Please review the new total and place the order again.');
      } else setErr(errorText(e));
    } finally {
      setPlacing(false);
    }
  };

  return (
    <main id="main" class="container page">
      <h1>Checkout</h1>
      <div class="checkout-grid">
        <div class="stack">
          <section class="panel">
            <h2>1. Delivery address</h2>
            {addresses === null ? (
              <Spinner />
            ) : (
              <div class="addr-list" role="radiogroup" aria-label="Delivery address">
                {addresses.map((a) => (
                  <label key={a.id} class={`addr ${addrId === a.id ? 'on' : ''}`}>
                    <input type="radio" name="addr" checked={addrId === a.id} onChange={() => choose(a.id)} />
                    <span>
                      <strong>{a.label}</strong>
                      <small>{a.address}</small>
                      {outside(a) && <small class="addr-out">Outside {c.restaurant_name}’s delivery area</small>}
                    </span>
                  </label>
                ))}
                {point.source === 'manual' && point.address && !addresses.some((a) => a.id === point.addressId) && (
                  <label class={`addr ${addrId === 'active' ? 'on' : ''}`}>
                    <input
                      type="radio"
                      name="addr"
                      checked={addrId === 'active'}
                      onChange={() => setAddrId('active')}
                    />
                    <span>
                      <strong>Your entered address</strong>
                      <small>{point.address}</small>
                    </span>
                  </label>
                )}
                {point.source === 'gps' && (
                  <label class={`addr ${addrId === 'gps' ? 'on' : ''}`}>
                    <input type="radio" name="addr" checked={addrId === 'gps'} onChange={() => setAddrId('gps')} />
                    <span>
                      <strong>Current location</strong>
                      <small>{point.detail}</small>
                    </span>
                  </label>
                )}
                <label class={`addr ${addrId === 'new' ? 'on' : ''}`}>
                  <input type="radio" name="addr" checked={addrId === 'new'} onChange={() => setAddrId('new')} />
                  <span>
                    <strong>+ Add a new address</strong>
                  </span>
                </label>
              </div>
            )}
            {addrId === 'gps' && point.source === 'gps' && (
              <div class="form-grid">
                <Field
                  label="Flat, building and street"
                  hint="Delivered to your device location; this helps the rider find your door."
                  error={touched && gpsText.trim().length < 5 ? 'Please enter your flat, building and street.' : null}
                >
                  <input
                    value={gpsText}
                    autoComplete="street-address"
                    onInput={(e) => setGpsText((e.target as HTMLInputElement).value)}
                    placeholder="e.g. 14B, Regal Building, Sansad Marg"
                  />
                </Field>
                <label class="check">
                  <input
                    type="checkbox"
                    checked={gpsSave}
                    onChange={(e) => setGpsSave((e.target as HTMLInputElement).checked)}
                  />
                  Save this address for next time
                </label>
              </div>
            )}
            {addrId === 'new' && (
              <>
                <ManualAddressForm
                  onSaved={(p) => {
                    api<{ addresses: Address[] }>('GET', '/api/me/addresses')
                      .then((r) => {
                        setAddresses(r.addresses);
                        setAddrId(
                          p.addressId && r.addresses.some((a) => a.id === p.addressId) ? p.addressId : 'active',
                        );
                      })
                      .catch(() => setAddrId('active'));
                    toast('Delivery address saved', 'ok');
                  }}
                />
                {touched && <p class="field-err">Please save a delivery address to continue.</p>}
              </>
            )}
          </section>

          <section class="panel">
            <h2>2. Contact details</h2>
            <div class="form-grid">
              <Field label="Name" error={touched && contact.name.trim().length < 2 ? 'Enter your name' : null}>
                <input
                  value={contact.name}
                  autoComplete="name"
                  onInput={(e) => setContact({ ...contact, name: (e.target as HTMLInputElement).value })}
                />
              </Field>
              <Field
                label="Mobile number"
                hint="The rider may call you on this number"
                error={touched && !phoneOk ? 'Enter a 10-digit Indian mobile number' : null}
              >
                <input
                  value={contact.phone}
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel"
                  placeholder="98765 43210"
                  onInput={(e) => setContact({ ...contact, phone: (e.target as HTMLInputElement).value })}
                />
              </Field>
              <Field label="Cooking or delivery instructions (optional)">
                <textarea
                  rows={2}
                  maxLength={300}
                  value={notes}
                  onInput={(e) => setNotes((e.target as HTMLTextAreaElement).value)}
                  placeholder="e.g. Less spicy, ring the bell"
                />
              </Field>
            </div>
          </section>

          <section class="panel">
            <div class="panel-head">
              <h2>3. Your order from {c.restaurant_name}</h2>
              <Link href="/cart" class="link-btn">
                Edit
              </Link>
            </div>
            <CartLines c={c} />
          </section>
        </div>

        <aside class="panel sticky">
          <CouponBox
            value={c.coupon}
            onApply={setCoupon}
            message={quote?.coupon?.message}
            valid={quote?.coupon?.valid}
          />
          {quoteErr && (
            <Notice kind="error">
              {errorText(quoteErr)}{' '}
              {unavailableId && (
                <button
                  type="button"
                  class="link-btn"
                  onClick={() =>
                    c.lines.filter((l) => l.menu_item_id === unavailableId).forEach((l) => setQuantity(l.key, 0))
                  }
                >
                  Remove it
                </button>
              )}
            </Notice>
          )}
          {quote ? (
            <Bill
              verified
              total={quote.total}
              rows={[
                ['Item total', quote.subtotal],
                ['Delivery fee', quote.delivery_fee],
                ...(quote.discount
                  ? ([[`Coupon (${quote.coupon?.code})`, -quote.discount, 'ok']] as [string, number, string][])
                  : []),
                ...(quote.delivery_discount
                  ? ([['Free delivery', -quote.delivery_discount, 'ok']] as [string, number, string][])
                  : []),
                [`GST (${quote.tax_rate_percent}%)`, quote.tax],
              ]}
            />
          ) : (
            !quoteErr && <Spinner label="Calculating your bill" />
          )}
          {err && <Notice kind="error">{err}</Notice>}
          {(tooFar || closedNow) && (
            <div class="recover" role="alert">
              <strong>
                {closedNow
                  ? `${c.restaurant_name} isn’t accepting orders right now.`
                  : `${c.restaurant_name} doesn’t deliver to ${address?.label === 'Home' ? 'this address' : (address?.label ?? 'this address')}.`}
              </strong>
              <span>
                {closedNow
                  ? 'Your cart is saved. Pick another restaurant near you, or try again later.'
                  : `It delivers within ${rest?.delivery_radius_km ?? ''} km of ${rest?.locality ?? 'its kitchen'}${rest?.city ? `, ${rest.city}` : ''}. Choose an address it serves, or order from a restaurant near this address.`}
              </span>
              <div class="recover-actions">
                {!closedNow && (
                  <button
                    type="button"
                    class="btn btn-sm btn-light"
                    onClick={() => {
                      setRefused(null);
                      locationPicker.set(true);
                    }}
                  >
                    Change delivery address
                  </button>
                )}
                <button type="button" class="btn btn-sm btn-primary" onClick={browseHere}>
                  {closedNow ? 'Browse other restaurants' : 'Find restaurants near this address'}
                </button>
              </div>
              <small class="muted">Choosing another restaurant clears your current cart.</small>
            </div>
          )}
          <button
            type="button"
            class="btn btn-primary btn-block btn-lg"
            onClick={place}
            disabled={placing || !quote || !!quoteErr || tooFar || closedNow}
          >
            {placing ? 'Placing order…' : quote ? `Place order & pay ${rupees(quote.total)}` : 'Place order'}
          </button>
          <p class="small muted center">You’ll pay securely on the next step. {cartCount(c)} item(s).</p>
        </aside>
      </div>
    </main>
  );
}
