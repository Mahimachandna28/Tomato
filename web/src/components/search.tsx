import type { ComponentChildren } from 'preact';
import { useEffect, useId, useMemo, useRef, useState } from 'preact/hooks';
import { catalog } from '../lib/catalog';
import { rupees } from '../lib/format';
import { deliveryPoint, locationPicker } from '../lib/location';
import { navigate, useRoute } from '../lib/router';
import { cachedSearch, recentSearches, rememberSearch, searchFood, type SearchResult } from '../lib/search';
import { useStore } from '../lib/store';
import { LogoMark, VegMark } from './ui';

/** One selectable row of the dropdown (keyboard order = render order). */
interface Opt {
  id: string;
  href: string;
  /** query to remember when picked */
  remember?: string;
  render: (active: boolean) => ComponentChildren;
}

type State =
  | { status: 'idle' }
  | { status: 'loading'; previous: SearchResult | null }
  | { status: 'done'; result: SearchResult }
  | { status: 'error' };

const MIN_CHARS = 2;
const DEBOUNCE_MS = 200;

/** Fixed-size thumbnail; never stretches (own class, explicit size, object-fit: cover). */
function Thumb({ url, round = false }: { url: string | null; round?: boolean }) {
  const [failed, setFailed] = useState(false);
  if (!url || failed) {
    return (
      <span class={`sr-thumb sr-thumb-fallback ${round ? 'sr-thumb-round' : ''}`} aria-hidden="true">
        <LogoMark size={22} />
      </span>
    );
  }
  return (
    <img
      class={`sr-thumb ${round ? 'sr-thumb-round' : ''}`}
      src={url}
      width={56}
      height={56}
      alt=""
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
    />
  );
}

const Arrow = () => (
  <svg class="sr-arrow" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
    <path fill="currentColor" d="M9.3 5.3 8 6.6l5.4 5.4L8 17.4l1.3 1.3 6.7-6.7z" />
  </svg>
);

/**
 * Search box with a compact results dropdown (header and home hero).
 * Results come from GET /api/search for the current delivery point, so only
 * dishes and restaurants that deliver there are suggested.
 */
export function SearchBox({ autoFocus = false, big = false }: { autoFocus?: boolean; big?: boolean }) {
  const r = useRoute();
  const point = useStore(deliveryPoint);
  const data = useStore(catalog).data;
  const [q, setQ] = useState(r.path === '/search' ? (r.query.get('q') ?? '') : '');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [state, setState] = useState<State>({ status: 'idle' });
  const [retry, setRetry] = useState(0);
  const [recent, setRecent] = useState<string[]>([]);
  const wrap = useRef<HTMLFormElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const uid = useId();
  const listId = `${uid}-list`;
  const term = q.trim();

  useEffect(() => {
    if (r.path === '/search') setQ(r.query.get('q') ?? '');
  }, [r.path, r.query.toString()]);

  // Close on a tap or click anywhere else.
  useEffect(() => {
    const away = (e: Event) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, []);

  // Debounced server search; a newer query or delivery point always wins.
  useEffect(() => {
    if (term.length < MIN_CHARS) return setState({ status: 'idle' });
    const hit = cachedSearch(term, point);
    if (hit) return setState({ status: 'done', result: hit });
    setState((s) => ({ status: 'loading', previous: s.status === 'done' ? s.result : null }));
    let live = true;
    const t = setTimeout(() => {
      searchFood(term, point)
        .then((result) => live && setState({ status: 'done', result }))
        .catch(() => live && setState({ status: 'error' }));
    }, DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [term, point.lat, point.lng, retry]);

  const shown = state.status === 'done' ? state.result : state.status === 'loading' ? state.previous : null;
  const nothingDelivers = data?.location?.restaurant_count === 0;

  // Popular categories that restaurants near the point actually serve.
  const popular = useMemo(() => {
    if (!data) return [];
    const near = new Set(data.items.map((i) => i.category));
    return data.categories.filter((c) => near.has(c.slug)).slice(0, 6);
  }, [data]);

  const options = useMemo<Opt[]>(() => {
    if (term.length < MIN_CHARS) {
      return [
        ...recent.map((x, i) => ({
          id: `${uid}-recent-${i}`,
          href: `/search?q=${encodeURIComponent(x)}`,
          remember: x,
          render: () => (
            <span class="sr-chip">
              <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
                <path
                  fill="currentColor"
                  d="M13 3a9 9 0 1 0 8.5 12h-2.2A7 7 0 1 1 13 5v3l4-4-4-4zm-1 5v5l4 2.4.8-1.3-3.3-2V8z"
                />
              </svg>
              {x}
            </span>
          ),
        })),
        ...popular.map((c) => ({
          id: `${uid}-pop-${c.slug}`,
          href: `/search?cat=${c.slug}`,
          render: () => <span class="sr-chip">{c.name}</span>,
        })),
      ];
    }
    if (!shown) return [];
    const opts: Opt[] = [];
    for (const c of shown.categories.slice(0, 3)) {
      opts.push({
        id: `${uid}-cat-${c.slug}`,
        href: `/search?cat=${c.slug}`,
        remember: term,
        render: () => <span class="sr-chip">{c.name}</span>,
      });
    }
    for (const x of shown.restaurants.slice(0, 3)) {
      opts.push({
        id: `${uid}-rest-${x.slug}`,
        href: `/restaurant/${x.slug}`,
        remember: term,
        render: () => (
          <>
            <Thumb url={x.thumb_url} round />
            <span class="sr-main">
              <span class="sr-title">{x.name}</span>
              <span class="sr-sub">{x.cuisines.slice(0, 3).join(', ')}</span>
              <span class="sr-meta">
                ★ {x.rating.toFixed(1)}
                {x.distance_km !== null && ` • ${x.distance_km} km`} • {x.delivery_minutes.min}–{x.delivery_minutes.max}{' '}
                min
              </span>
            </span>
            <span class="sr-side">
              <span class="sr-kind">Restaurant</span>
              <Arrow />
            </span>
          </>
        ),
      });
    }
    for (const d of shown.dishes) {
      opts.push({
        id: `${uid}-dish-${d.id}`,
        href: `/restaurant/${d.restaurant.slug}/item/${d.slug}`,
        remember: term,
        render: () => (
          <>
            <Thumb url={d.thumb_url} />
            <span class="sr-main">
              <span class="sr-title">
                <VegMark veg={d.is_veg} /> {d.name}
              </span>
              <span class="sr-sub">{d.restaurant.name}</span>
              <span class="sr-meta">
                {d.category_name ?? d.restaurant.cuisines[0]} • {d.is_veg ? 'Vegetarian' : 'Non-vegetarian'}
              </span>
            </span>
            <span class="sr-side">
              {d.is_available ? <span class="sr-price">{rupees(d.price)}</span> : <span class="sr-off">Sold out</span>}
              <Arrow />
            </span>
          </>
        ),
      });
    }
    if (shown.total.dishes + shown.total.restaurants > 0) {
      opts.push({
        id: `${uid}-all`,
        href: `/search?q=${encodeURIComponent(term)}`,
        remember: term,
        render: () => <span class="sr-all">See all results for “{term}”</span>,
      });
    }
    return opts;
  }, [term, shown, recent, popular, uid]);

  useEffect(() => setActive(-1), [options]);
  // keep the highlighted option in view while moving with the arrow keys
  useEffect(() => {
    const id = options[active]?.id;
    if (id) document.getElementById(id)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const go = (o: Pick<Opt, 'href' | 'remember'>) => {
    if (o.remember) rememberSearch(o.remember);
    setOpen(false);
    input.current?.blur();
    navigate(o.href);
  };
  const submit = (e: Event) => {
    e.preventDefault();
    const pick = options[active];
    if (pick) return go(pick);
    if (term) go({ href: `/search?q=${encodeURIComponent(term)}`, remember: term });
  };
  const openBox = () => {
    setRecent(recentSearches());
    setOpen(true);
    // On phones, lift the hero search to the top so the list has room above the keyboard.
    if (big && window.matchMedia('(max-width: 720px)').matches) {
      setTimeout(() => wrap.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }), 50);
    }
  };

  const empty = term.length < MIN_CHARS;
  const chipOpts = empty ? options : options.filter((o) => o.id.includes('-cat-'));
  const rowOpts = empty ? [] : options.filter((o) => !o.id.includes('-cat-'));
  const indexOf = (o: Opt) => options.indexOf(o);
  const row = (o: Opt, cls: string) => {
    const i = indexOf(o);
    return (
      <li key={o.id} id={o.id} role="option" aria-selected={i === active} class={`${cls} ${i === active ? 'on' : ''}`}>
        {/* options are not links: the combobox owns focus and keyboard (aria-activedescendant) */}
        <div class="sr-link" data-href={o.href} onPointerEnter={() => setActive(i)} onClick={() => go(o)}>
          {o.render(i === active)}
        </div>
      </li>
    );
  };

  const announce =
    state.status === 'done'
      ? state.result.total.dishes + state.result.total.restaurants
        ? `${state.result.total.dishes} dishes and ${state.result.total.restaurants} restaurants found`
        : 'No dishes found'
      : state.status === 'error'
        ? 'Search failed'
        : '';
  const showPanel = open && (term.length > 0 || options.length > 0 || nothingDelivers);

  return (
    <form
      class={`search ${big ? 'search-big' : ''} ${showPanel ? 'search-open' : ''}`}
      role="search"
      onSubmit={submit}
      ref={wrap}
      onFocusOut={(e) => {
        const next = (e as FocusEvent).relatedTarget as Node | null;
        if (next && !wrap.current?.contains(next)) setOpen(false);
      }}
    >
      <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" class="search-icon">
        <path
          fill="currentColor"
          d="M10 2a8 8 0 0 1 6.3 12.9l5.4 5.4-1.4 1.4-5.4-5.4A8 8 0 1 1 10 2zm0 2a6 6 0 1 0 0 12 6 6 0 0 0 0-12z"
        />
      </svg>
      <input
        ref={input}
        type="text"
        inputMode="search"
        enterKeyHint="search"
        autoComplete="off"
        spellcheck={false}
        placeholder="Search dishes, restaurants, cuisines"
        aria-label="Search for dishes, restaurants or cuisines"
        role="combobox"
        aria-autocomplete="list"
        aria-controls={listId}
        aria-expanded={showPanel}
        aria-activedescendant={active >= 0 ? options[active]?.id : undefined}
        value={q}
        autoFocus={autoFocus}
        maxLength={80}
        onInput={(e) => {
          setQ((e.target as HTMLInputElement).value);
          if (!open) openBox();
        }}
        onFocus={openBox}
        onClick={() => !open && openBox()}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (!open) openBox();
            setActive((a) => Math.min(options.length - 1, a + 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive((a) => Math.max(-1, a - 1));
          } else if (e.key === 'Escape') {
            if (open) {
              e.preventDefault();
              setOpen(false);
            }
          }
        }}
      />
      {q && (
        <button
          type="button"
          class="search-clear"
          aria-label="Clear search"
          onClick={() => {
            setQ('');
            input.current?.focus();
            openBox();
          }}
        >
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path
              fill="currentColor"
              d="m12 10.6 4.9-4.9 1.4 1.4-4.9 4.9 4.9 4.9-1.4 1.4-4.9-4.9-4.9 4.9-1.4-1.4 4.9-4.9-4.9-4.9 1.4-1.4z"
            />
          </svg>
        </button>
      )}
      <span class="sr-only" aria-live="polite">
        {open ? announce : ''}
      </span>
      {showPanel && (
        // focusable so keyboard users can scroll a long list (results stay driven by the input)
        <div class="suggest" data-state={state.status} tabIndex={0} aria-label="Search results">
          {nothingDelivers ? (
            <div class="sr-state">
              <strong>Sorry! We’re not serving this area yet.</strong>
              <button
                type="button"
                class="btn btn-sm btn-ghost"
                onClick={() => (setOpen(false), locationPicker.set(true))}
              >
                Change delivery address
              </button>
            </div>
          ) : (
            <>
              {empty && term.length > 0 && <p class="sr-hint">Keep typing to search dishes and restaurants…</p>}
              {state.status === 'loading' && (
                <div class="sr-loading" role="status">
                  <span class="spinner spinner-sm" aria-hidden="true" /> Searching…
                </div>
              )}
              {state.status === 'error' && (
                <div class="sr-state" role="alert">
                  <strong>We couldn’t search right now.</strong>
                  <span>Check your connection and try again.</span>
                  <button type="button" class="btn btn-sm btn-ghost" onClick={() => setRetry((x) => x + 1)}>
                    Try again
                  </button>
                </div>
              )}
              {state.status === 'done' && options.length === 0 && (
                <div class="sr-state">
                  <strong>No dishes found. Try another food or restaurant.</strong>
                  <span>We only show kitchens that deliver to your address.</span>
                </div>
              )}
              <ul class="sr-list" role="listbox" id={listId} aria-label="Search suggestions">
                {chipOpts.length > 0 && (
                  <li role="presentation" class="sr-group">
                    <span class="sr-label" aria-hidden="true">
                      {empty ? (recent.length ? 'Recent and popular' : 'Popular near you') : 'Categories'}
                    </span>
                    <ul role="group" aria-label={empty ? 'Suggestions' : 'Categories'} class="sr-chips">
                      {chipOpts.map((o) => row(o, 'sr-chip-opt'))}
                    </ul>
                  </li>
                )}
                {rowOpts.map((o) => row(o, o.id.endsWith('-all') ? 'sr-row sr-row-all' : 'sr-row'))}
              </ul>
            </>
          )}
        </div>
      )}
    </form>
  );
}
