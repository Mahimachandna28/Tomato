import { useMemo } from 'preact/hooks';
import { SearchBox } from '../components/search';
import { DishCard, NoDelivery, RestaurantCard } from '../components/shop';
import { CardSkeleton, CopyCode, Link, Mascot, Notice, Photo, useTitle } from '../components/ui';
import { catalog, loadCatalog } from '../lib/catalog';
import { rupees } from '../lib/format';
import { deliveryPoint } from '../lib/location';
import { useStore } from '../lib/store';

function Section({
  title,
  sub,
  href,
  children,
}: {
  title: string;
  sub?: string;
  href?: string;
  children: preact.ComponentChildren;
}) {
  return (
    <section class="section container">
      <div class="section-head">
        <div>
          <h2>{title}</h2>
          {sub && <p class="muted">{sub}</p>}
        </div>
        {href && (
          <Link href={href} class="see-all">
            See all →
          </Link>
        )}
      </div>
      {children}
    </section>
  );
}

export function HomePage() {
  useTitle('');
  const { data, error, loading } = useStore(catalog);
  const point = useStore(deliveryPoint);
  const open = useMemo(() => (data ? data.restaurants.filter((r) => r.is_open && r.serviceable) : []), [data]);
  const recommended = useMemo(
    () =>
      [...open]
        .sort((a, b) => Number(b.featured) - Number(a.featured) || a.delivery_minutes.min - b.delivery_minutes.min)
        .slice(0, 8),
    [open],
  );
  const topRated = useMemo(
    () =>
      [...open]
        .filter((r) => r.rating >= 4.5)
        .sort((a, b) => b.rating - a.rating)
        .slice(0, 8),
    [open],
  );
  const bestsellers = useMemo(() => {
    if (!data) return [];
    const ok = new Set(open.map((r) => r.id));
    return data.items
      .filter((i) => i.bestseller && i.is_available && ok.has(i.restaurant_id))
      .sort((a, b) => b.rating_count * b.rating - a.rating_count * a.rating)
      .slice(0, 10);
  }, [data, open]);
  // Only cravings that something nearby can satisfy.
  const categories = useMemo(() => {
    if (!data) return null;
    const here = new Set<string>();
    for (const r of data.restaurants) for (const c of r.categories) here.add(c);
    for (const i of data.items) here.add(i.category);
    return data.categories.filter((c) => here.has(c.slug));
  }, [data]);
  const nothingHere = !!data && data.restaurants.length === 0;
  const cuisines = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of data?.restaurants ?? []) for (const c of r.cuisines) counts.set(c, (counts.get(c) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14);
  }, [data]);

  return (
    <main id="main">
      <section class="hero">
        <div class="container hero-grid">
          <div class="hero-copy">
            <span class="eyebrow">
              {point.source === 'manual' || point.source === 'saved' ? 'Delivering to ' : 'Delivering in '}
              {point.label}
            </span>
            <h1>
              Good food.
              <br />
              <span>Delivered fresh.</span>
            </h1>
            <p class="hero-sub">
              Order from the city’s favourite kitchens and follow your rider live, from the pass to your door.
            </p>
            <SearchBox big />
            <div class="hero-stats">
              <span>
                <strong>{data ? data.restaurants.length : '…'}</strong> restaurants nearby
              </span>
              <span>
                <strong>{data ? data.items.length : '…'}</strong> dishes
              </span>
              <span>
                <strong>Live</strong> rider tracking
              </span>
            </div>
          </div>
          <div class="hero-art" aria-hidden="true">
            <div class="hero-plate hero-plate-1">
              <Photo photo="biryani_handi" w={360} h={360} alt="" eager />
            </div>
            <div class="hero-plate hero-plate-2">
              <Photo photo="margherita" w={260} h={260} alt="" eager />
            </div>
            <div class="hero-plate hero-plate-3">
              <Photo photo="burger_classic" w={220} h={220} alt="" eager />
            </div>
            <div class="hero-chip hero-chip-1">🛵 Rider 1.2 km away</div>
            <div class="hero-chip hero-chip-2">⏱ Arriving in 24 min</div>
            <div class="hero-burst">
              Hot &amp;
              <br />
              fresh!
            </div>
            <Mascot size={118} moving class="hero-mascot" />
          </div>
        </div>
      </section>

      {error && (
        <div class="container">
          <Notice kind="error">
            {error}{' '}
            <button type="button" class="link-btn" onClick={() => void loadCatalog(true)}>
              Retry
            </button>
          </Notice>
        </div>
      )}

      {nothingHere && (
        <section class="section container">
          <NoDelivery data={data} label={point.label} />
        </section>
      )}

      {!nothingHere && (
        <>
          <Section title="What’s on your mind?" sub="Pick a craving">
            <div class="cats" role="list">
              {(categories ?? Array.from({ length: 8 }, () => null)).map((c, i) =>
                c ? (
                  <Link key={c.slug} href={`/search?cat=${c.slug}`} class="cat" role="listitem">
                    <Photo photo={c.photo} w={120} h={120} alt="" class="cat-img" />
                    <span>{c.name}</span>
                  </Link>
                ) : (
                  <div key={i} class="cat">
                    <span class="cat-img skeleton" />
                  </div>
                ),
              )}
            </div>
          </Section>

          <Section
            title="Offers for you"
            sub="Copy a code and apply it at checkout. Amounts are verified by our servers."
          >
            <div class="offers">
              {(data?.coupons ?? []).map((c, i) => (
                <div key={c.code} class={`offer offer-${i % 3}`}>
                  <div>
                    <span class="offer-kicker">{c.type === 'delivery' ? 'Free delivery' : 'Save more'}</span>
                    <h3>{c.title}</h3>
                    <p>
                      {c.description}
                      {c.max_discount ? ` · up to ${rupees(c.max_discount)}` : ''}
                    </p>
                  </div>
                  <span class="offer-code">
                    <CopyCode code={c.code} />
                  </span>
                </div>
              ))}
            </div>
          </Section>

          <Section title="Recommended for you" sub={`Quick to reach ${point.label}`} href="/search?sort=time">
            <div class="grid-cards">
              {loading && !data
                ? Array.from({ length: 4 }, (_, i) => <CardSkeleton key={i} />)
                : recommended.map((r) => <RestaurantCard key={r.id} r={r} />)}
            </div>
          </Section>

          <Section
            title="Best-selling dishes"
            sub="What everyone’s ordering right now"
            href="/search?tab=dishes&sort=popular"
          >
            <div class="scroller" role="list">
              {loading && !data
                ? Array.from({ length: 5 }, (_, i) => <CardSkeleton key={i} />)
                : bestsellers.map((i) => (
                    <div role="listitem" key={i.id}>
                      <DishCard item={i} />
                    </div>
                  ))}
            </div>
          </Section>

          <Section title="Top-rated restaurants" sub="Rated 4.5★ and above by diners" href="/search?rating=4.5">
            <div class="grid-cards">
              {loading && !data
                ? Array.from({ length: 4 }, (_, i) => <CardSkeleton key={i} />)
                : topRated.map((r) => <RestaurantCard key={r.id} r={r} />)}
            </div>
          </Section>

          <Section title="Popular cuisines">
            <div class="chips">
              {cuisines.map(([c, n]) => (
                <Link key={c} href={`/search?q=${encodeURIComponent(c)}`} class="chip">
                  {c} <span class="muted">{n}</span>
                </Link>
              ))}
            </div>
          </Section>
        </>
      )}

      <section class="section container">
        <div class="promo">
          <Mascot size={110} class="promo-mascot" />
          <div>
            <h2>Watch your order come to you</h2>
            <p>
              Every order gets a live map, an ETA that updates as your rider moves, and a timeline from kitchen to
              doorstep.
            </p>
            <Link href={open[0] ? `/restaurant/${open[0].slug}` : '/search'} class="btn btn-primary btn-lg">
              Start an order
            </Link>
          </div>
          <ol class="promo-steps">
            <li>
              <strong>Order</strong> from a nearby kitchen
            </li>
            <li>
              <strong>Pay securely</strong> with Razorpay (test mode)
            </li>
            <li>
              <strong>Track</strong> your rider live until it’s at your door
            </li>
          </ol>
        </div>
      </section>

      {data && (
        <p class="container demo-note">
          Demo data: restaurants, menus, ratings and prices are samples for this demonstration.
        </p>
      )}
    </main>
  );
}
