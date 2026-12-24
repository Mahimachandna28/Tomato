import { useEffect, useState } from 'preact/hooks';
import { addToCart, cart, defaultOptions, itemQuantity, setQuantity, unitPrice } from '../lib/cart';
import { catalog } from '../lib/catalog';
import { offerCode, rupees } from '../lib/format';
import { navigate } from '../lib/router';
import { createStore, useStore } from '../lib/store';
import { toast } from '../lib/toast';
import type { Catalog, MenuItem, OptionGroup, Restaurant } from '../lib/types';
import { locationPicker } from '../lib/location';
import { Empty, Link, Modal, Photo, Rating, Stepper, VegMark } from './ui';

// ------------------------------------------------------------- add-to-cart flow

/** The dish whose customisation sheet is open, and a pending "replace cart?" question. */
export const itemSheet = createStore<{ restaurant: Restaurant; item: MenuItem; closeTo?: string } | null>(null);
const conflict = createStore<{
  restaurant: Restaurant;
  item: MenuItem;
  options: Record<string, string[]>;
  qty: number;
} | null>(null);

function tryAdd(r: Restaurant, item: MenuItem, options: Record<string, string[]>, qty: number): boolean {
  if (!r.is_open) {
    toast(`${r.name} is closed right now`, 'error');
    return false;
  }
  // Same rule as the restaurant list and checkout: only kitchens that deliver to the address.
  if (r.serviceable === false) {
    toast(`${r.name} doesn’t deliver to your selected address`, 'error');
    locationPicker.set(true);
    return false;
  }
  if (!item.is_available) {
    toast(`${item.name} is currently unavailable`, 'error');
    return false;
  }
  if (!addToCart(r, item, options, qty)) {
    conflict.set({ restaurant: r, item, options, qty });
    return false;
  }
  toast(`Added ${qty > 1 ? `${qty} × ` : ''}${item.name} to your cart`, 'ok', 2200);
  return true;
}

/** ADD button behaviour: customisable dishes open the sheet, others go straight in. */
export function quickAdd(r: Restaurant, item: MenuItem) {
  if (item.options.length) itemSheet.set({ restaurant: r, item });
  else tryAdd(r, item, {}, 1);
}

export function AddControl({
  restaurant,
  item,
  compact = false,
}: {
  restaurant: Restaurant;
  item: MenuItem;
  compact?: boolean;
}) {
  const c = useStore(cart);
  const qty = itemQuantity(c, item.id);
  if (!item.is_available) return <span class="add-btn add-off">Sold out</span>;
  if (restaurant.unavailable_reason === 'OUT_OF_DELIVERY_AREA' || restaurant.unavailable_reason === 'INACTIVE')
    return (
      <span class="add-btn add-off" title={`${restaurant.name} doesn’t deliver to your selected address`}>
        Unavailable
      </span>
    );
  if (qty > 0 && !item.options.length) {
    const line = c.lines.find((l) => l.menu_item_id === item.id)!;
    return (
      <Stepper value={qty} label={item.name} size={compact ? 'sm' : 'md'} onChange={(n) => setQuantity(line.key, n)} />
    );
  }
  return (
    <button type="button" class="add-btn" onClick={() => quickAdd(restaurant, item)} aria-label={`Add ${item.name}`}>
      {qty > 0 ? `ADD (${qty})` : 'ADD'}
      <span aria-hidden="true">+</span>
      {item.options.length > 0 && <small>customisable</small>}
    </button>
  );
}

function OptionGroupView({ g, value, onChange }: { g: OptionGroup; value: string[]; onChange: (v: string[]) => void }) {
  const max = g.type === 'single' ? 1 : (g.max ?? g.choices.length);
  return (
    <fieldset class="opt-group">
      <legend>
        {g.name}
        <small>
          {g.type === 'single' ? (g.required ? 'Required · choose 1' : 'Optional') : `Optional · up to ${max}`}
        </small>
      </legend>
      {g.choices.map((c) => {
        const on = value.includes(c.id);
        const disabled = g.type === 'multi' && !on && value.length >= max;
        return (
          <label key={c.id} class={`opt ${on ? 'on' : ''} ${disabled ? 'disabled' : ''}`}>
            <input
              type={g.type === 'single' ? 'radio' : 'checkbox'}
              name={g.id}
              checked={on}
              disabled={disabled}
              onChange={() =>
                onChange(g.type === 'single' ? [c.id] : on ? value.filter((x) => x !== c.id) : [...value, c.id])
              }
            />
            <span class="opt-name">{c.name}</span>
            <span class="opt-price">{c.price ? `+ ${rupees(c.price)}` : 'Free'}</span>
          </label>
        );
      })}
    </fieldset>
  );
}

/** Dish detail sheet: large photo, description, rating, options, quantity. */
export function ItemSheet() {
  const sheet = useStore(itemSheet);
  const [options, setOptions] = useState<Record<string, string[]>>({});
  const [qty, setQty] = useState(1);
  useEffect(() => {
    if (sheet) {
      setOptions(defaultOptions(sheet.item));
      setQty(1);
    }
  }, [sheet?.item.id]);
  const close = () => {
    const to = sheet?.closeTo;
    itemSheet.set(null);
    if (to) navigate(to, { replace: true, keepScroll: true });
  };
  if (!sheet) return null;
  const { item, restaurant } = sheet;
  const missing = item.options.filter((g) => g.type === 'single' && g.required && !options[g.id]?.length);
  const { price } = unitPrice(item, options);
  return (
    <Modal open onClose={close} title={item.name} class="sheet">
      <Photo photo={item.image} w={640} h={340} alt={item.name} class="sheet-img" eager />
      <div class="sheet-body">
        <div class="sheet-head">
          <VegMark veg={item.is_veg} label />
          {item.bestseller && <span class="tag tag-best">Bestseller</span>}
          <Rating value={item.rating} count={item.rating_count} small />
        </div>
        <h2>{item.name}</h2>
        <p class="muted">{item.description}</p>
        <p class="sheet-price">{rupees(item.price)}</p>
        <p class="sheet-from">
          from{' '}
          <Link href={`/restaurant/${restaurant.slug}`} onClick={() => itemSheet.set(null)}>
            {restaurant.name}
          </Link>
        </p>
        {item.options.map((g) => (
          <OptionGroupView
            key={g.id}
            g={g}
            value={options[g.id] ?? []}
            onChange={(v) => setOptions({ ...options, [g.id]: v })}
          />
        ))}
      </div>
      <div class="sheet-foot">
        <Stepper value={qty} min={1} label={item.name} onChange={setQty} />
        <button
          type="button"
          class="btn btn-primary btn-block"
          disabled={missing.length > 0 || !item.is_available || !restaurant.is_open}
          onClick={() => {
            const clean = Object.fromEntries(Object.entries(options).filter(([, v]) => v.length));
            if (tryAdd(restaurant, item, clean, qty)) close();
            else if (conflict.get()) itemSheet.set(null);
          }}
        >
          {!item.is_available
            ? 'Unavailable'
            : !restaurant.is_open
              ? 'Restaurant closed'
              : `Add item · ${rupees(price * qty)}`}
        </button>
      </div>
    </Modal>
  );
}

export function CartConflict() {
  const c = useStore(conflict);
  const current = useStore(cart);
  if (!c) return null;
  return (
    <Modal open onClose={() => conflict.set(null)} title="Replace cart items?">
      <div class="confirm">
        <h3>Start a new cart?</h3>
        <p>
          Your cart has items from <strong>{current.restaurant_name}</strong>. Add {c.item.name} from{' '}
          <strong>{c.restaurant.name}</strong> instead? Your current cart will be cleared.
        </p>
        <div class="row-end">
          <button type="button" class="btn btn-ghost" onClick={() => conflict.set(null)}>
            Keep current cart
          </button>
          <button
            type="button"
            class="btn btn-primary"
            data-autofocus
            onClick={() => {
              addToCart(c.restaurant, c.item, c.options, c.qty, true);
              conflict.set(null);
              toast(`Added ${c.item.name} to a new cart`, 'ok', 2200);
            }}
          >
            Replace cart
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------- empty area

/** Shown when no restaurant delivers to the chosen point: never fall back to another city's list. */
/** Nothing delivers to the selected address: never fall back to another city's restaurants. */
export function NoDelivery({ data, label }: { data: Catalog; label: string }) {
  const nearest = data.location?.nearest_city ?? null;
  return (
    <Empty
      title="Sorry! We’re not serving this area yet."
      text={
        nearest
          ? `No TOMATO kitchen delivers to ${label} yet. Our nearest service area is ${nearest.name}, about ${nearest.distance_km} km away.`
          : `No TOMATO kitchen delivers to ${label} yet. Try another delivery address.`
      }
      action={
        <div class="empty-actions">
          <button type="button" class="btn btn-primary" onClick={() => locationPicker.set(true)}>
            Change delivery address
          </button>
        </div>
      }
    />
  );
}

// ------------------------------------------------------------------- cards

export function RestaurantCard({ r }: { r: Restaurant }) {
  const coupons = useStore(catalog).data?.coupons;
  const closed = !r.is_open || !r.serviceable;
  return (
    <Link href={`/restaurant/${r.slug}`} class={`rcard ${closed ? 'rcard-closed' : ''}`}>
      <div class="rcard-media">
        <Photo photo={r.image} w={400} h={250} alt={`Food at ${r.name}`} />
        {offerCode(r.offer, coupons).show && <span class="rcard-offer">{r.offer!.split(' · ')[0]}</span>}
        {closed && <span class="rcard-flag">{!r.is_open ? 'Closed now' : 'Too far to deliver'}</span>}
        {r.veg_only && <span class="rcard-veg">Pure veg</span>}
      </div>
      <div class="rcard-body">
        <div class="rcard-top">
          <h3>{r.name}</h3>
          <Rating value={r.rating} />
        </div>
        <div class="rcard-meta">
          <span class="truncate">{r.cuisines.join(', ')}</span>
          <span>{rupees(r.cost_for_two)} for two</span>
        </div>
        {r.locality && <div class="rcard-where truncate">{r.locality}</div>}
        <div class="rcard-meta">
          <span>
            ⏱ {r.delivery_minutes.min}–{r.delivery_minutes.max} min
            {r.distance_km !== null && ` · ${r.distance_km} km`}
          </span>
          <span>{r.delivery_fee ? `${rupees(r.delivery_fee)} delivery` : 'Free delivery'}</span>
        </div>
      </div>
    </Link>
  );
}

export function DishCard({ item }: { item: MenuItem }) {
  const data = useStore(catalog).data;
  const r = data?.restaurants.find((x) => x.id === item.restaurant_id);
  if (!r) return null;
  return (
    <article class="dcard">
      <Link href={`/restaurant/${r.slug}/item/${item.slug}`} class="dcard-media" aria-label={`${item.name} details`}>
        <Photo photo={item.image} w={320} h={220} alt={item.name} />
        {item.bestseller && <span class="tag tag-best tag-on-img">Bestseller</span>}
      </Link>
      <div class="dcard-body">
        <div class="dcard-top">
          <VegMark veg={item.is_veg} />
          <Rating value={item.rating} small />
        </div>
        <h3>
          <Link href={`/restaurant/${r.slug}/item/${item.slug}`}>{item.name}</Link>
        </h3>
        <p class="muted truncate">{r.name}</p>
        <div class="dcard-foot">
          <strong>{rupees(item.price)}</strong>
          <AddControl restaurant={r} item={item} compact />
        </div>
      </div>
    </article>
  );
}

export function MenuRow({ r, item }: { r: Restaurant; item: MenuItem }) {
  return (
    <article class={`mrow ${item.is_available ? '' : 'mrow-off'}`} id={`item-${item.slug}`}>
      <div class="mrow-info">
        <div class="mrow-tags">
          <VegMark veg={item.is_veg} />
          {item.bestseller && <span class="tag tag-best">Bestseller</span>}
        </div>
        <h3>
          <Link href={`/restaurant/${r.slug}/item/${item.slug}`}>{item.name}</Link>
        </h3>
        <div class="mrow-price">{rupees(item.price)}</div>
        <Rating value={item.rating} count={item.rating_count} small />
        <p class="muted mrow-desc">{item.description}</p>
      </div>
      <div class="mrow-media">
        <Link href={`/restaurant/${r.slug}/item/${item.slug}`} aria-label={`${item.name} details`}>
          <Photo photo={item.image} w={156} h={144} alt={item.name} />
        </Link>
        <div class="mrow-add">
          <AddControl restaurant={r} item={item} />
        </div>
      </div>
    </article>
  );
}
