import { useEffect, useRef, useState } from 'preact/hooks';
import { DeliveryMap } from '../components/map';
import { Empty, Notice, StatusBadge, useInterval, useTitle } from '../components/ui';
import { api, errorText, session } from '../lib/api';
import { clock, dateTime, distanceKm, rupees, shortId } from '../lib/format';
import { currentPosition } from '../lib/location';
import { useStore } from '../lib/store';
import { toast } from '../lib/toast';
import type { LatLng, Offer, Order, OrderDetails } from '../lib/types';

interface RiderProfile {
  id: string;
  name: string;
  status: 'ONLINE' | 'OFFLINE';
  capacity: number;
  active_count: number;
  available_capacity: number;
  location: (LatLng & { recorded_at?: string }) | null;
}

type GpsMode = 'off' | 'device' | 'simulated';

/** Moves `from` towards `to` by at most `km`. */
function step(from: LatLng, to: LatLng, km: number): LatLng {
  const d = distanceKm(from, to);
  if (d <= km || d === 0) return { ...to };
  const f = km / d;
  return {
    lat: Number((from.lat + (to.lat - from.lat) * f).toFixed(6)),
    lng: Number((from.lng + (to.lng - from.lng) * f).toFixed(6)),
  };
}

function OfferCard({
  o,
  onAccept,
  onReject,
  busy,
}: {
  o: Offer;
  onAccept: () => void;
  onReject: () => void;
  busy: boolean;
}) {
  const [left, setLeft] = useState(Math.max(0, Math.round((new Date(o.expires_at).getTime() - Date.now()) / 1000)));
  useEffect(() => {
    const t = setInterval(
      () => setLeft(Math.max(0, Math.round((new Date(o.expires_at).getTime() - Date.now()) / 1000))),
      1000,
    );
    return () => clearInterval(t);
  }, [o.expires_at]);
  return (
    <article class="offer-card" aria-label={`Delivery offer from ${o.pickup.name}`}>
      <div class="offer-card-top">
        <strong>New delivery request</strong>
        <span class={`countdown ${left <= 10 ? 'bad' : ''}`} aria-live="polite">
          {left}s
        </span>
      </div>
      <div class="offer-route">
        <div>
          <small class="muted">Pickup</small>
          <strong>{o.pickup.name}</strong>
          {typeof o.distance_km === 'number' && <small class="muted">{o.distance_km.toFixed(1)} km from you</small>}
        </div>
        <div>
          <small class="muted">Drop</small>
          <strong>{distanceKm(o.pickup, o.dropoff).toFixed(1)} km trip</strong>
          <small class="muted">Order value {rupees(o.total)}</small>
        </div>
      </div>
      {o.batch_with_order_id && (
        <Notice kind="info">Batched with your order {shortId(o.batch_with_order_id)} (same restaurant)</Notice>
      )}
      <div class="row-end">
        <button type="button" class="btn btn-ghost" onClick={onReject} disabled={busy || left === 0}>
          Reject
        </button>
        <button type="button" class="btn btn-primary" onClick={onAccept} disabled={busy || left === 0}>
          Accept
        </button>
      </div>
    </article>
  );
}

export function RiderPage() {
  useTitle('Rider dashboard');
  const s = useStore(session)!;
  const riderId = s.user.actor_id!;
  const [profile, setProfile] = useState<RiderProfile | null>(null);
  const [offers, setOffers] = useState<Offer[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [details, setDetails] = useState<Record<string, OrderDetails>>({});
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [gps, setGps] = useState<GpsMode>('off');
  const [pos, setPos] = useState<LatLng | null>(null);
  const [lastPing, setLastPing] = useState<{ at: Date; ok: boolean; msg?: string } | null>(null);
  const [tab, setTab] = useState<'active' | 'history'>('active');
  const posRef = useRef<LatLng | null>(null);
  posRef.current = pos;

  const active = orders.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED' && o.rider_id === riderId);
  const history = orders.filter((o) => o.status === 'DELIVERED' || o.status === 'CANCELLED');
  const online = profile?.status === 'ONLINE' || gps !== 'off';

  const loadProfile = async () => {
    const p = await api<RiderProfile>('GET', `/api/riders/${riderId}`);
    setProfile(p);
    if (!posRef.current && p.location) setPos({ lat: p.location.lat, lng: p.location.lng });
  };
  const loadOrders = async () => {
    const r = await api<{ orders: Order[] }>('GET', '/api/orders?limit=50');
    setOrders(r.orders);
    for (const o of r.orders.filter((x) => x.status !== 'DELIVERED' && x.status !== 'CANCELLED')) {
      if (!details[o.id]) {
        api<OrderDetails>('GET', `/api/orders/${o.id}/details`)
          .then((d) => setDetails((m) => ({ ...m, [o.id]: d })))
          .catch(() => undefined);
      }
    }
  };
  useEffect(() => {
    Promise.all([loadProfile(), loadOrders()]).catch((e) => setErr(errorText(e)));
  }, []);

  useInterval(
    async () => {
      if (!online) return;
      try {
        const r = await api<{ offers: Offer[] }>('GET', `/api/riders/${riderId}/offers`);
        setOffers(r.offers.filter((o) => o.status === 'PENDING'));
        setErr(null);
      } catch (e) {
        setErr(errorText(e));
      }
    },
    3000,
    [online],
  );
  useInterval(() => (online ? loadOrders() : undefined), 6000, [online]);

  // Location sharing is on while sharingRef is true; going offline turns it off first
  // and waits for any ping still in flight, so a late ping cannot flip the rider back online.
  const sharingRef = useRef(false);
  const inflight = useRef<Promise<void> | null>(null);
  const ping = (p: LatLng, extra: { speed?: number; heading?: number; accuracy?: number } = {}, force = false) => {
    if (!sharingRef.current && !force) return Promise.resolve();
    const run = (async () => {
      try {
        await api('POST', `/api/riders/${riderId}/location`, { lat: p.lat, lng: p.lng, ...extra });
        setLastPing({ at: new Date(), ok: true });
        if (sharingRef.current) setProfile((pr) => (pr ? { ...pr, status: 'ONLINE' } : pr));
      } catch (e) {
        setLastPing({ at: new Date(), ok: false, msg: errorText(e) });
      }
    })();
    inflight.current = run;
    return run;
  };

  // Device GPS: watchPosition, throttled to one ping every 4 s.
  useEffect(() => {
    if (gps !== 'device' || !('geolocation' in navigator)) return;
    let last = 0;
    const id = navigator.geolocation.watchPosition(
      (p) => {
        const here = { lat: Number(p.coords.latitude.toFixed(6)), lng: Number(p.coords.longitude.toFixed(6)) };
        setPos(here);
        if (Date.now() - last < 4000) return;
        last = Date.now();
        void ping(here, {
          accuracy: p.coords.accuracy ?? undefined,
          speed: p.coords.speed ?? undefined,
          heading: p.coords.heading ?? undefined,
        });
      },
      (e) => {
        toast(e.code === 1 ? 'Location permission denied' : 'Could not read GPS', 'error');
        setGps('off');
      },
      { enableHighAccuracy: true, maximumAge: 5000 },
    );
    return () => navigator.geolocation.clearWatch(id);
  }, [gps]);

  // Simulated GPS (demo): drive towards the next stop at ~25 km/h, ping every 4 s.
  const target = (() => {
    const o = active[0];
    if (!o) return null;
    if (o.status === 'PICKED_UP') return { lat: o.delivery.lat, lng: o.delivery.lng };
    return { lat: o.restaurant.lat, lng: o.restaurant.lng };
  })();
  const targetRef = useRef(target);
  targetRef.current = target;
  useInterval(
    async () => {
      if (gps !== 'simulated') return;
      const cur = posRef.current ?? { lat: 28.6315, lng: 77.2167 };
      const next = targetRef.current ? step(cur, targetRef.current, 0.028) : cur;
      setPos(next);
      await ping(next, { speed: targetRef.current ? 7 : 0, accuracy: 10 });
    },
    4000,
    [gps],
  );

  const goOnline = async (mode: Exclude<GpsMode, 'off'>) => {
    if (mode === 'device') {
      try {
        const p = await currentPosition();
        setPos(p);
        await ping(p, {}, true);
      } catch (e) {
        return toast((e as Error).message, 'error');
      }
    } else {
      const start = posRef.current ?? {
        lat: 28.6315 + (Math.random() - 0.5) * 0.01,
        lng: 77.2167 + (Math.random() - 0.5) * 0.01,
      };
      setPos(start);
      await ping(start, {}, true);
    }
    sharingRef.current = true;
    setGps(mode);
    toast('You are online. New delivery requests will appear here.', 'ok');
  };
  const goOffline = async () => {
    setBusy('offline');
    sharingRef.current = false;
    setGps('off');
    await inflight.current?.catch(() => undefined);
    try {
      const r = await api<{ offers_cancelled: number }>('POST', `/api/riders/${riderId}/availability`, {
        online: false,
      });
      setGps('off');
      setOffers([]);
      setProfile((p) => (p ? { ...p, status: 'OFFLINE' } : p));
      toast(
        r.offers_cancelled
          ? `You are offline. ${r.offers_cancelled} pending request(s) were passed on.`
          : 'You are offline',
        'info',
      );
    } catch (e) {
      toast(errorText(e), 'error');
    } finally {
      setBusy(null);
    }
  };

  const respond = async (o: Offer, action: 'accept' | 'reject') => {
    setBusy(o.offer_id);
    try {
      await api('POST', `/api/riders/${riderId}/offers/${o.offer_id}/${action}`, {});
      setOffers((list) => list.filter((x) => x.offer_id !== o.offer_id));
      toast(
        action === 'accept' ? `Accepted. Head to ${o.pickup.name}.` : 'Request rejected',
        action === 'accept' ? 'ok' : 'info',
      );
      await Promise.all([loadOrders(), loadProfile()]);
    } catch (e) {
      toast(errorText(e), 'error');
      setOffers((list) => list.filter((x) => x.offer_id !== o.offer_id));
    } finally {
      setBusy(null);
    }
  };
  const advance = async (o: Order, status: 'PICKED_UP' | 'DELIVERED') => {
    setBusy(o.id);
    try {
      await api('POST', `/api/orders/${o.id}/status`, { status });
      toast(status === 'PICKED_UP' ? 'Picked up. Drive safe!' : 'Delivered. Great job!', 'ok');
      await Promise.all([loadOrders(), loadProfile()]);
    } catch (e) {
      toast(errorText(e), 'error');
    } finally {
      setBusy(null);
    }
  };

  const delivered = history.filter((o) => o.status === 'DELIVERED');
  const todays = delivered.filter(
    (o) => new Date(o.timestamps.delivered_at ?? 0).toDateString() === new Date().toDateString(),
  );

  return (
    <main id="main" class="container page dash">
      <div class="dash-head">
        <div>
          <h1>Hi, {s.user.name.split(' ')[0]}</h1>
          <p class="muted">Rider dashboard</p>
        </div>
        <div class={`online-toggle ${online ? 'on' : ''}`}>
          <span class="live-dot">{online ? 'Online' : 'Offline'}</span>
          {online ? (
            <button
              type="button"
              class="btn btn-outline"
              onClick={() => void goOffline()}
              disabled={busy === 'offline'}
            >
              Go offline
            </button>
          ) : (
            <>
              <button type="button" class="btn btn-primary" onClick={() => void goOnline('device')}>
                Go online (device GPS)
              </button>
              <button type="button" class="btn btn-outline" onClick={() => void goOnline('simulated')}>
                Go online (simulated GPS)
              </button>
            </>
          )}
        </div>
      </div>
      {err && <Notice kind="error">{err}</Notice>}
      {gps === 'simulated' && (
        <Notice kind="info">
          Simulated GPS (demo): your position moves towards the next stop every 4 seconds and is sent to the real
          tracking API.
        </Notice>
      )}
      {online && gps === 'off' && (
        <Notice kind="warn">
          You are shown as online, but location sharing is off in this tab. Start sharing so customers can track you.
        </Notice>
      )}

      <div class="stats">
        <div class="stat">
          <span>Active deliveries</span>
          <strong>
            {active.length}
            {profile ? ` / ${profile.capacity}` : ''}
          </strong>
        </div>
        <div class="stat">
          <span>Delivered today</span>
          <strong>{todays.length}</strong>
        </div>
        <div class="stat">
          <span>All-time deliveries</span>
          <strong>{delivered.length}</strong>
        </div>
        <div class="stat">
          <span>Last location ping</span>
          <strong class={lastPing && !lastPing.ok ? 'bad' : ''}>
            {lastPing ? clock(lastPing.at.toISOString()) : '—'}
          </strong>
          {lastPing && !lastPing.ok && <small class="bad">{lastPing.msg}</small>}
        </div>
      </div>

      <div class="dash-grid">
        <div class="stack">
          <section class="panel">
            <h2>Delivery requests</h2>
            {!online && (
              <Empty title="You’re offline" text="Go online to start receiving delivery requests near you." />
            )}
            {online && offers.length === 0 && <p class="muted searching">Looking for orders near you…</p>}
            {offers.map((o) => (
              <OfferCard
                key={o.offer_id}
                o={o}
                busy={busy === o.offer_id}
                onAccept={() => void respond(o, 'accept')}
                onReject={() => void respond(o, 'reject')}
              />
            ))}
          </section>

          <div class="tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'active'}
              class={tab === 'active' ? 'on' : ''}
              onClick={() => setTab('active')}
            >
              Active <span>{active.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'history'}
              class={tab === 'history' ? 'on' : ''}
              onClick={() => setTab('history')}
            >
              History <span>{history.length}</span>
            </button>
          </div>
          {tab === 'active' && active.length === 0 && (
            <Empty title="No active deliveries" text="Accepted requests appear here." />
          )}
          {tab === 'active' &&
            active.map((o) => {
              const d = details[o.id];
              return (
                <section key={o.id} class="panel delivery">
                  <div class="panel-head">
                    <h3>
                      {shortId(o.id)} · {rupees(o.total)}
                    </h3>
                    <StatusBadge status={o.status} />
                  </div>
                  <div class="offer-route">
                    <div>
                      <small class="muted">1. Pick up</small>
                      <strong>{o.restaurant.name}</strong>
                      <small class="muted">{d?.restaurant?.address ?? ''}</small>
                    </div>
                    <div>
                      <small class="muted">2. Deliver to</small>
                      <strong>{d?.contact.name ?? 'Customer'}</strong>
                      <small class="muted">
                        {o.delivery.address ?? `${o.delivery.lat.toFixed(4)}, ${o.delivery.lng.toFixed(4)}`}
                      </small>
                      {d?.contact.phone && (
                        <a href={`tel:${d.contact.phone}`} class="small">
                          Call {d.contact.phone}
                        </a>
                      )}
                    </div>
                  </div>
                  <p class="small muted">
                    {o.items
                      .filter((i) => !/^(Delivery fee|Taxes)/.test(i.name))
                      .map((i) => `${i.quantity} × ${i.name}`)
                      .join(', ')}
                  </p>
                  {o.notes && <p class="small">Note: {o.notes}</p>}
                  <div class="row-end">
                    {o.status === 'ACCEPTED' && (
                      <span class="muted small">Waiting for the kitchen to mark it ready…</span>
                    )}
                    {o.status === 'READY' && (
                      <button
                        type="button"
                        class="btn btn-primary"
                        disabled={busy === o.id}
                        onClick={() => void advance(o, 'PICKED_UP')}
                      >
                        Picked up
                      </button>
                    )}
                    {o.status === 'PICKED_UP' && (
                      <button
                        type="button"
                        class="btn btn-primary"
                        disabled={busy === o.id}
                        onClick={() => void advance(o, 'DELIVERED')}
                      >
                        Mark delivered
                      </button>
                    )}
                  </div>
                </section>
              );
            })}
          {tab === 'history' && history.length === 0 && <Empty title="No past deliveries yet" />}
          {tab === 'history' && (
            <ul class="hist">
              {history.map((o) => (
                <li key={o.id}>
                  <span>
                    <strong>{o.restaurant.name}</strong>
                    <small class="muted">
                      {shortId(o.id)} · {dateTime(o.timestamps.delivered_at ?? o.timestamps.cancelled_at)}
                    </small>
                  </span>
                  <StatusBadge status={o.status} />
                </li>
              ))}
            </ul>
          )}
        </div>
        <aside class="panel map-panel sticky">
          <h2>Your map</h2>
          <DeliveryMap
            label="Rider map"
            pins={[
              pos ? { ...pos, kind: 'rider', label: 'You' } : null,
              ...active.slice(0, 1).flatMap((o) => [
                { lat: o.restaurant.lat, lng: o.restaurant.lng, kind: 'restaurant' as const, label: o.restaurant.name },
                { lat: o.delivery.lat, lng: o.delivery.lng, kind: 'home' as const, label: 'Drop' },
              ]),
              ...offers.slice(0, 1).map((o) => ({ ...o.pickup, kind: 'other' as const, label: 'Offer' })),
            ]}
          />
          <p class="small muted">{pos ? `${pos.lat.toFixed(5)}, ${pos.lng.toFixed(5)}` : 'Location not shared yet'}</p>
        </aside>
      </div>
    </main>
  );
}
