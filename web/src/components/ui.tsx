import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { catalog } from '../lib/catalog';
import { photoUrl } from '../lib/format';
import { onLinkClick } from '../lib/router';
import { useStore } from '../lib/store';
import { toast, toasts } from '../lib/toast';

export function Link({
  href,
  children,
  class: cls,
  ...rest
}: JSX.HTMLAttributes<HTMLAnchorElement> & { href: string }) {
  return (
    <a href={href} class={cls} onClick={(e) => onLinkClick(e as unknown as MouseEvent, href)} {...rest}>
      {children}
    </a>
  );
}

/** The TOMATO mark: an original round tomato with a mint leaf crown, outlined like a sticker. */
export function LogoMark({ size = 34 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" class="logo-mark">
      <circle cx="32" cy="37" r="23" fill="currentColor" stroke="#2A1A14" stroke-width="3.2" />
      <ellipse cx="22.5" cy="29" rx="5.5" ry="3.2" fill="#F3EBD2" opacity=".75" transform="rotate(-32 22.5 29)" />
      <path
        d="M32 17.5l3.6-7.5 2.2 8.2 7.8-2.6-5.4 6.4 7.6 3.6-9.4 1-6.4 5.6-6.4-5.6-9.4-1 7.6-3.6-5.4-6.4 7.8 2.6 2.2-8.2z"
        fill="#9DBB9A"
        stroke="#2A1A14"
        stroke-width="2.4"
        stroke-linejoin="round"
      />
    </svg>
  );
}

export function Logo({ light = false }: { light?: boolean }) {
  return (
    <Link href="/" class={`logo ${light ? 'logo-light' : ''}`} aria-label="TOMATO home">
      <LogoMark />
      <span class="logo-word">TOMATO</span>
      <span class="logo-tag" aria-hidden="true">
        live
      </span>
    </Link>
  );
}

/**
 * Tomi, the TOMATO mascot: an original, friendly tomato drawn in the brand
 * palette. Decorative only (aria-hidden); never carries information.
 */
export function Mascot({
  size = 120,
  moving = false,
  class: cls = '',
}: {
  size?: number;
  moving?: boolean;
  class?: string;
}) {
  return (
    <svg width={size} height={size} viewBox="0 0 120 120" aria-hidden="true" class={`mascot ${cls}`}>
      <ellipse cx="62" cy="112" rx="30" ry="5" fill="#2A1A14" opacity=".14" />
      {moving && (
        <g stroke="#2A1A14" stroke-width="4" stroke-linecap="round">
          <path d="M4 58h14M8 72h12M4 86h14" />
        </g>
      )}
      <ellipse cx="62" cy="68" rx="40" ry="37" fill="#C54F2D" stroke="#2A1A14" stroke-width="4" />
      <ellipse cx="42" cy="50" rx="10" ry="5.5" fill="#F3EBD2" opacity=".7" transform="rotate(-32 42 50)" />
      <path d="M62 30c1-7 3-12 7-17" fill="none" stroke="#2A1A14" stroke-width="5" stroke-linecap="round" />
      <path
        d="M62 39l5.2-10 3 11.2 11-3.6-7.6 8.8 10.6 5-13.2 1.4-9 7.8-9-7.8-13.2-1.4 10.6-5-7.6-8.8 11 3.6 3-11.2z"
        fill="#9DBB9A"
        stroke="#2A1A14"
        stroke-width="3.5"
        stroke-linejoin="round"
      />
      <ellipse cx="49" cy="70" rx="5" ry="6.5" fill="#2A1A14" />
      <ellipse cx="75" cy="70" rx="5" ry="6.5" fill="#2A1A14" />
      <circle cx="50.8" cy="67.6" r="1.8" fill="#F3EBD2" />
      <circle cx="76.8" cy="67.6" r="1.8" fill="#F3EBD2" />
      <ellipse cx="38" cy="83" rx="6.5" ry="3.8" fill="#F2C34E" />
      <ellipse cx="86" cy="83" rx="6.5" ry="3.8" fill="#F2C34E" />
      <path d="M53 84c5 7 13 7 18 0" fill="none" stroke="#2A1A14" stroke-width="4" stroke-linecap="round" />
    </svg>
  );
}

/** Food photo with lazy loading, responsive sizes and a branded fallback if it cannot load. */
export function Photo({
  photo,
  w,
  h,
  alt,
  class: cls = '',
  eager = false,
}: {
  photo: string | null | undefined;
  w: number;
  h: number;
  alt: string;
  class?: string;
  eager?: boolean;
}) {
  const photos = useStore(catalog).data?.photos ?? {};
  const [failed, setFailed] = useState(false);
  const src = photoUrl(photos, photo, w, h);
  const src2 = photoUrl(photos, photo, w * 2, h * 2);
  if (!src || failed) {
    return (
      <div class={`photo photo-fallback ${cls}`} role="img" aria-label={alt}>
        <LogoMark size={Math.min(56, Math.round(h / 3))} />
      </div>
    );
  }
  return (
    <img
      class={`photo ${cls}`}
      src={src}
      srcset={src2 ? `${src} 1x, ${src2} 2x` : undefined}
      width={w}
      height={h}
      alt={alt}
      loading={eager ? 'eager' : 'lazy'}
      decoding="async"
      onError={() => setFailed(true)}
    />
  );
}

export function VegMark({ veg, label = false }: { veg: boolean; label?: boolean }) {
  return (
    <span class="veg-wrap" title={veg ? 'Vegetarian' : 'Non-vegetarian'}>
      <span class={`veg-mark ${veg ? 'veg' : 'nonveg'}`} aria-hidden="true">
        <span />
      </span>
      {label ? (
        <span class="veg-text">{veg ? 'Veg' : 'Non-veg'}</span>
      ) : (
        <span class="sr-only">{veg ? 'Vegetarian' : 'Non-vegetarian'}</span>
      )}
    </span>
  );
}

export function Rating({ value, count, small = false }: { value: number; count?: number; small?: boolean }) {
  const tone = value >= 4.5 ? 'r-great' : value >= 4 ? 'r-good' : 'r-ok';
  return (
    <span class={`rating ${tone} ${small ? 'rating-sm' : ''}`} aria-label={`Rated ${value.toFixed(1)} out of 5`}>
      {value.toFixed(1)}
      <svg viewBox="0 0 20 20" width="11" height="11" aria-hidden="true">
        <path fill="currentColor" d="M10 1.5l2.6 5.4 5.9.8-4.3 4.1 1 5.8L10 14.9l-5.2 2.7 1-5.8L1.5 7.7l5.9-.8z" />
      </svg>
      {count !== undefined && (
        <span class="rating-count">({count >= 1000 ? `${(count / 1000).toFixed(1)}K` : count})</span>
      )}
    </span>
  );
}

export function Skeleton({ h = 16, w = '100%', r = 8 }: { h?: number; w?: string | number; r?: number }) {
  return (
    <span
      class="skeleton"
      style={{ height: `${h}px`, width: typeof w === 'number' ? `${w}px` : w, borderRadius: `${r}px` }}
    />
  );
}

export function CardSkeleton() {
  return (
    <div class="card-skel" aria-hidden="true">
      <Skeleton h={170} r={16} />
      <Skeleton h={18} w="70%" />
      <Skeleton h={14} w="45%" />
    </div>
  );
}

export function Stepper({
  value,
  onChange,
  min = 0,
  max = 20,
  label,
  size = 'md',
}: {
  value: number;
  onChange: (n: number) => void;
  min?: number;
  max?: number;
  label: string;
  size?: 'sm' | 'md';
}) {
  return (
    <div class={`stepper stepper-${size}`} role="group" aria-label={`Quantity of ${label}`}>
      <button
        type="button"
        aria-label={`Remove one ${label}`}
        onClick={() => onChange(Math.max(min, value - 1))}
        disabled={value <= min}
      >
        −
      </button>
      <span aria-live="polite">{value}</span>
      <button
        type="button"
        aria-label={`Add one ${label}`}
        onClick={() => onChange(Math.min(max, value + 1))}
        disabled={value >= max}
      >
        +
      </button>
    </div>
  );
}

export function Modal({
  open,
  onClose,
  title,
  children,
  wide = false,
  class: cls = '',
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ComponentChildren;
  wide?: boolean;
  class?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'Tab' && ref.current) {
        const f = ref.current.querySelectorAll<HTMLElement>(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
        );
        if (!f.length) return;
        const first = f[0]!;
        const last = f[f.length - 1]!;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey);
    document.body.classList.add('no-scroll');
    setTimeout(() => ref.current?.querySelector<HTMLElement>('[data-autofocus], button, input')?.focus(), 30);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.classList.remove('no-scroll');
      prev?.focus?.();
    };
  }, [open]);
  if (!open) return null;
  return (
    <div class="modal-backdrop" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div
        class={`modal ${wide ? 'modal-wide' : ''} ${cls}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        ref={ref}
      >
        <button class="modal-close" type="button" aria-label="Close" onClick={onClose}>
          ×
        </button>
        {children}
      </div>
    </div>
  );
}

export function Empty({ title, text, action }: { title: string; text?: string; action?: ComponentChildren }) {
  return (
    <div class="empty">
      <div class="empty-art" aria-hidden="true">
        <Mascot size={96} />
      </div>
      <h3>{title}</h3>
      {text && <p class="muted">{text}</p>}
      {action}
    </div>
  );
}

export function Spinner({ label = 'Loading' }: { label?: string }) {
  return <span class="spinner" role="status" aria-label={label} />;
}

export function Notice({
  kind = 'info',
  children,
}: {
  kind?: 'info' | 'warn' | 'error' | 'ok';
  children: ComponentChildren;
}) {
  return (
    <div class={`notice notice-${kind}`} role={kind === 'error' ? 'alert' : 'status'}>
      {children}
    </div>
  );
}

export function Toasts() {
  const list = useStore(toasts);
  return (
    <div class="toasts" role="status" aria-live="polite">
      {list.map((t) => (
        <div key={t.id} class={`toast toast-${t.kind}`}>
          {t.text}
        </div>
      ))}
    </div>
  );
}

const STATUS_LABEL: Record<string, string> = {
  AWAITING_PAYMENT: 'Awaiting payment',
  PLACED: 'Placed',
  ACCEPTED: 'Preparing',
  READY: 'Ready for pickup',
  PICKED_UP: 'On the way',
  DELIVERED: 'Delivered',
  CANCELLED: 'Cancelled',
};
export const statusLabel = (s: string) => STATUS_LABEL[s] ?? s;
export function StatusBadge({ status }: { status: string }) {
  return <span class={`badge badge-${status.toLowerCase()}`}>{statusLabel(status)}</span>;
}

export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error?: string | null;
  children: ComponentChildren;
}) {
  return (
    <label class={`field ${error ? 'field-error' : ''}`}>
      <span class="field-label">{label}</span>
      {children}
      {hint && !error && <span class="field-hint">{hint}</span>}
      {error && <span class="field-err">{error}</span>}
    </label>
  );
}

/** Calls fn every `ms` while mounted (and once immediately). */
export function useInterval(fn: () => void | Promise<void>, ms: number, deps: unknown[] = []) {
  const saved = useRef(fn);
  saved.current = fn;
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      if (stop) return;
      try {
        await saved.current();
      } catch {
        /* surfaced by the caller */
      }
    };
    void tick();
    const t = setInterval(tick, ms);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, deps);
}

/** Sets document.title for the page. */
export function useTitle(title: string) {
  useEffect(() => {
    document.title = title ? `${title} · TOMATO` : 'TOMATO — Good food. Delivered fresh.';
  }, [title]);
}

/** Put text on the clipboard: Clipboard API, or a hidden text area on older or non-secure pages. */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the fallback */
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '-1000px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

/**
 * "Code: TOMATO50 [Copy]". Copies the exact code (it does not apply it), shows
 * "Copied ✓" for a moment and a "Code copied!" toast. Each button keeps its own state.
 */
export function CopyCode({ code, label = 'Code' }: { code: string; label?: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<number>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    const ok = await copyText(code);
    setState(ok ? 'copied' : 'failed');
    toast(ok ? 'Code copied!' : `Couldn’t copy. The code is ${code}`, ok ? 'ok' : 'error', 2200);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState('idle'), 2000);
  };
  return (
    <span class="copy-code">
      <span>
        {label}: <strong class="copy-code-value">{code}</strong>
      </span>
      <button
        type="button"
        class={`copy-btn ${state === 'copied' ? 'is-copied' : ''}`}
        onClick={copy}
        aria-label={state === 'copied' ? `Copied ${code}` : `Copy coupon code ${code}`}
      >
        {state === 'copied' ? 'Copied ✓' : 'Copy'}
      </button>
    </span>
  );
}
