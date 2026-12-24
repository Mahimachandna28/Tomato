import { useMemo } from 'preact/hooks';
import { DishCard, NoDelivery, RestaurantCard } from '../components/shop';
import { CardSkeleton, Empty, Link, Notice, useTitle } from '../components/ui';
import { catalog, searchCatalog } from '../lib/catalog';
import { navigate, useRoute } from '../lib/router';
import { deliveryPoint } from '../lib/location';
import { useStore } from '../lib/store';

const SORTS = [
  ['relevance', 'Relevance'],
  ['popular', 'Popularity'],
  ['rating', 'Rating: high to low'],
  ['time', 'Delivery time'],
  ['price_low', 'Price: low to high'],
  ['price_high', 'Price: high to low'],
] as const;

const PRICES = [
  ['', 'Any price'],
  ['0-300', 'Under ₹300'],
  ['300-600', '₹300–₹600'],
  ['600-', 'Above ₹600'],
] as const;

export function SearchPage() {
  const r = useRoute();
  const { data, error, loading } = useStore(catalog);
  const point = useStore(deliveryPoint);
  const q = r.query.get('q') ?? '';
  const cat = r.query.get('cat') ?? '';
  const veg = r.query.get('veg') === '1';
  const rating = Number(r.query.get('rating') ?? 0);
  const price = r.query.get('price') ?? '';
  const sort = r.query.get('sort') ?? 'relevance';
  const tab = r.query.get('tab') === 'dishes' ? 'dishes' : 'restaurants';
  const openOnly = r.query.get('open') === '1';
  const catName = data?.categories.find((c) => c.slug === cat)?.name;
  useTitle(q ? `“${q}”` : (catName ?? 'Restaurants near you'));

  const set = (k: string, v: string | null) => {
    const p = new URLSearchParams(r.query);
    if (v === null || v === '') p.delete(k);
    else p.set(k, v);
    navigate(`/search?${p.toString()}`, { replace: true, keepScroll: true });
  };

  const results = useMemo(() => {
    if (!data) return { restaurants: [], items: [] };
    const s = searchCatalog(data, q);
    const [lo, hi] = price ? price.split('-').map((x) => (x ? Number(x) : Infinity)) : [0, Infinity];
    let rests = s.restaurants.filter(
      (x) =>
        (!cat ||
          x.categories.includes(cat) ||
          data.items.some((i) => i.restaurant_id === x.id && i.category === cat)) &&
        (!veg || x.veg_only) &&
        x.rating >= rating &&
        (!openOnly || (x.is_open && x.serviceable)) &&
        (!price || (x.cost_for_two / 2 >= (lo ?? 0) && x.cost_for_two / 2 < (hi ?? Infinity))),
    );
    const restIds = new Map(data.restaurants.map((x) => [x.id, x]));
    let items = s.items.filter((i) => {
      const rest = restIds.get(i.restaurant_id)!;
      return (
        (!cat || i.category === cat) &&
        (!veg || i.is_veg) &&
        i.rating >= rating &&
        (!openOnly || (rest.is_open && rest.serviceable && i.is_available)) &&
        (!price || (i.price >= (lo ?? 0) && i.price < (hi ?? Infinity)))
      );
    });
    const open = (x: { is_open: boolean; serviceable: boolean }) => (x.is_open && x.serviceable ? 0 : 1);
    const rSort: Record<string, (a: (typeof rests)[number], b: (typeof rests)[number]) => number> = {
      // with a query, relevance is the search ranking itself (stable sort keeps it)
      relevance: (a, b) =>
        q.trim() ? 0 : open(a) - open(b) || Number(b.featured) - Number(a.featured) || b.rating - a.rating,
      popular: (a, b) => open(a) - open(b) || b.rating_count - a.rating_count,
      rating: (a, b) => open(a) - open(b) || b.rating - a.rating,
      time: (a, b) => open(a) - open(b) || a.delivery_minutes.min - b.delivery_minutes.min,
      price_low: (a, b) => open(a) - open(b) || a.cost_for_two - b.cost_for_two,
      price_high: (a, b) => open(a) - open(b) || b.cost_for_two - a.cost_for_two,
    };
    const ir = (i: (typeof items)[number]) => restIds.get(i.restaurant_id)!;
    const iSort: Record<string, (a: (typeof items)[number], b: (typeof items)[number]) => number> = {
      relevance: (a, b) =>
        q.trim() ? 0 : open(ir(a)) - open(ir(b)) || Number(b.bestseller) - Number(a.bestseller) || b.rating - a.rating,
      popular: (a, b) => b.rating_count - a.rating_count,
      rating: (a, b) => b.rating - a.rating,
      time: (a, b) => ir(a).delivery_minutes.min - ir(b).delivery_minutes.min,
      price_low: (a, b) => a.price - b.price,
      price_high: (a, b) => b.price - a.price,
    };
    rests = [...rests].sort(rSort[sort] ?? rSort.relevance);
    items = [...items].sort(iSort[sort] ?? iSort.relevance);
    return { restaurants: rests, items };
  }, [data, q, cat, veg, rating, price, sort, openOnly]);

  const count = tab === 'dishes' ? results.items.length : results.restaurants.length;
  const filtersOn = !!(cat || veg || rating || price || openOnly);

  return (
    <main id="main" class="container page">
      <div class="search-head">
        <h1>{q ? <>Results for “{q}”</> : catName ? catName : 'Restaurants near you'}</h1>
        <p class="muted" aria-live="polite">
          {data ? `${count} ${tab === 'dishes' ? 'dishes' : 'restaurants'}` : 'Loading…'}
        </p>
      </div>

      <div class="cat-strip" role="group" aria-label="Categories">
        <button type="button" class={`chip ${!cat ? 'chip-on' : ''}`} onClick={() => set('cat', null)}>
          All
        </button>
        {data?.categories.map((c) => (
          <button
            key={c.slug}
            type="button"
            class={`chip ${cat === c.slug ? 'chip-on' : ''}`}
            aria-pressed={cat === c.slug}
            onClick={() => set('cat', cat === c.slug ? null : c.slug)}
          >
            {c.name}
          </button>
        ))}
      </div>

      <div class="filters" role="group" aria-label="Filters">
        <label class="select">
          <span class="sr-only">Sort by</span>
          <select value={sort} onChange={(e) => set('sort', (e.target as HTMLSelectElement).value)}>
            {SORTS.map(([v, l]) => (
              <option key={v} value={v}>
                Sort: {l}
              </option>
            ))}
          </select>
        </label>
        <label class="select">
          <span class="sr-only">Price</span>
          <select value={price} onChange={(e) => set('price', (e.target as HTMLSelectElement).value)}>
            {PRICES.map(([v, l]) => (
              <option key={v} value={v}>
                {l}
                {tab === 'restaurants' && v ? ' per person' : ''}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          class={`chip ${rating === 4 ? 'chip-on' : ''}`}
          aria-pressed={rating === 4}
          onClick={() => set('rating', rating === 4 ? null : '4')}
        >
          Rating 4.0+
        </button>
        <button
          type="button"
          class={`chip ${rating === 4.5 ? 'chip-on' : ''}`}
          aria-pressed={rating === 4.5}
          onClick={() => set('rating', rating === 4.5 ? null : '4.5')}
        >
          Rating 4.5+
        </button>
        <button
          type="button"
          class={`chip ${veg ? 'chip-on chip-veg' : ''}`}
          aria-pressed={veg}
          onClick={() => set('veg', veg ? null : '1')}
        >
          Pure veg
        </button>
        <button
          type="button"
          class={`chip ${openOnly ? 'chip-on' : ''}`}
          aria-pressed={openOnly}
          onClick={() => set('open', openOnly ? null : '1')}
        >
          Open now
        </button>
        {filtersOn && (
          <button
            type="button"
            class="link-btn"
            onClick={() => navigate(`/search${q ? `?q=${encodeURIComponent(q)}` : ''}`, { replace: true })}
          >
            Clear filters
          </button>
        )}
      </div>

      <div class="tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'restaurants'}
          class={tab === 'restaurants' ? 'on' : ''}
          onClick={() => set('tab', null)}
        >
          Restaurants <span>{results.restaurants.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'dishes'}
          class={tab === 'dishes' ? 'on' : ''}
          onClick={() => set('tab', 'dishes')}
        >
          Dishes <span>{results.items.length}</span>
        </button>
      </div>

      {error && <Notice kind="error">{error}</Notice>}
      {loading && !data && (
        <div class="grid-cards">
          {Array.from({ length: 8 }, (_, i) => (
            <CardSkeleton key={i} />
          ))}
        </div>
      )}
      {data && data.restaurants.length === 0 && <NoDelivery data={data} label={point.label} />}
      {data && data.restaurants.length > 0 && count === 0 && (
        <Empty
          title="No matches found"
          text={q ? `We couldn’t find anything for “${q}” with these filters.` : 'Try removing a filter.'}
          action={
            <Link href="/search" class="btn btn-primary">
              Browse all restaurants
            </Link>
          }
        />
      )}
      {data && tab === 'restaurants' && (
        <div class="grid-cards">
          {results.restaurants.map((x) => (
            <RestaurantCard key={x.id} r={x} />
          ))}
        </div>
      )}
      {data && tab === 'dishes' && (
        <div class="grid-dishes">
          {results.items.map((i) => (
            <DishCard key={i.id} item={i} />
          ))}
        </div>
      )}
    </main>
  );
}
