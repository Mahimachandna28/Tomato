import { useEffect, useId, useRef, useState } from 'preact/hooks';
import { locate, isCustomer, pointFromManual, saveToAccount } from '../lib/address';
import { ApiError } from '../lib/api';
import { toast } from '../lib/toast';
import { deliveryPoint, PIN_RE, type DeliveryPoint, type ManualAddress } from '../lib/location';

type FieldName = keyof ManualAddress;
type Errors = Partial<Record<FieldName, string>>;

const EMPTY: ManualAddress = { house: '', street: '', landmark: '', city: '', pin: '' };

const FIELDS: {
  name: FieldName;
  label: string;
  optional?: boolean;
  placeholder: string;
  autoComplete: string;
  inputMode?: 'numeric';
  maxLength: number;
}[] = [
  {
    name: 'house',
    label: 'House / Flat / Building number',
    placeholder: 'e.g. Flat 12, Block A',
    autoComplete: 'address-line1',
    maxLength: 80,
  },
  {
    name: 'street',
    label: 'Street / Area / Locality',
    placeholder: 'e.g. Barakhamba Road',
    autoComplete: 'address-line2',
    maxLength: 120,
  },
  {
    name: 'landmark',
    label: 'Landmark',
    optional: true,
    placeholder: 'e.g. Near Metro Gate 3',
    autoComplete: 'off',
    maxLength: 120,
  },
  { name: 'city', label: 'City', placeholder: 'e.g. New Delhi', autoComplete: 'address-level2', maxLength: 60 },
  {
    name: 'pin',
    label: 'PIN code',
    placeholder: '6 digits, e.g. 110001',
    autoComplete: 'postal-code',
    inputMode: 'numeric',
    maxLength: 7,
  },
];

const cleanPin = (v: string) => v.replace(/\s/g, '');

export function validateAddress(a: ManualAddress): Errors {
  const e: Errors = {};
  if (!a.house.trim()) e.house = 'Please enter your house, flat or building number.';
  if (a.street.trim().length < 2) e.street = 'Please enter your street, area or locality.';
  if (a.city.trim().length < 2) e.city = 'Please enter your city.';
  const pin = cleanPin(a.pin);
  if (!pin) e.pin = 'Please enter your PIN code.';
  else if (!/^\d+$/.test(pin)) e.pin = 'A PIN code has digits only.';
  else if (pin.length !== 6) e.pin = 'A PIN code has exactly 6 digits.';
  else if (!PIN_RE.test(pin)) e.pin = 'Indian PIN codes don’t start with 0.';
  return e;
}

const NOTICE: Record<string, string> = {
  ADDRESS_NOT_FOUND:
    'We couldn’t find this address on the map. Please check the street, city and PIN code, or choose your current location instead.',
  GEOCODER_UNAVAILABLE: 'Address lookup is unavailable right now. Please try again in a moment.',
  RATE_LIMITED: 'Too many address lookups. Please wait a minute and try again.',
};

/**
 * "Enter address manually": the customer types their address, we locate it on
 * the map (POST /api/geocode) and make it the active delivery location. No
 * browser location permission is needed, and nothing is ever substituted:
 * if the address cannot be located the customer is told so.
 */
export function ManualAddressForm({
  initial,
  onSaved,
  onCancel,
}: {
  initial?: ManualAddress;
  onSaved: (p: DeliveryPoint) => void;
  onCancel?: () => void;
}) {
  const uid = useId();
  const [v, setV] = useState<ManualAddress>({ ...EMPTY, ...initial });
  const [touched, setTouched] = useState<Partial<Record<FieldName, boolean>>>({});
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [label, setLabel] = useState('Home');
  const customer = isCustomer();
  const first = useRef<HTMLInputElement>(null);
  const refs = useRef<Partial<Record<FieldName, HTMLInputElement | null>>>({});

  useEffect(() => first.current?.focus(), []);

  const errors = validateAddress(v);
  const show = (n: FieldName) => (submitted || touched[n] ? errors[n] : undefined);

  const submit = async (e: Event) => {
    e.preventDefault();
    setSubmitted(true);
    setNotice(null);
    const bad = FIELDS.find((f) => errors[f.name]);
    if (bad) {
      refs.current[bad.name]?.focus();
      return;
    }
    const a: ManualAddress = {
      house: v.house.trim(),
      street: v.street.trim(),
      landmark: v.landmark?.trim() || undefined,
      city: v.city.trim(),
      pin: cleanPin(v.pin),
    };
    setBusy(true);
    try {
      const g = await locate(a);
      let addressId: string | undefined;
      if (customer) {
        try {
          addressId = await saveToAccount(g.address, g.lat, g.lng, label);
        } catch (err) {
          // still deliver here for this session; tell the customer it was not stored
          toast(
            err instanceof ApiError && err.code === 'ADDRESS_LIMIT'
              ? 'You already have 10 saved addresses, so this one is used for now but not saved. Remove one in Account to save it.'
              : 'We couldn’t save this address to your account, so it is used for this visit only.',
            'error',
            7000,
          );
        }
      }
      const p = pointFromManual(a, g, addressId);
      deliveryPoint.set(p);
      onSaved(p);
    } catch (err) {
      const code = err instanceof ApiError ? err.code : '';
      setNotice(NOTICE[code] ?? 'Something went wrong while checking this address. Please try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form class="addr-form" onSubmit={submit} noValidate aria-labelledby={`${uid}-title`}>
      <p class="addr-form-title" id={`${uid}-title`}>
        Delivery address
      </p>
      <div class="addr-form-grid">
        {FIELDS.map((f, i) => {
          const id = `${uid}-${f.name}`;
          const err = show(f.name);
          return (
            <div key={f.name} class={`af-field af-${f.name} ${err ? 'af-bad' : ''}`}>
              <label for={id}>
                {f.label}
                {f.optional ? <span class="af-opt"> (optional)</span> : <span aria-hidden="true"> *</span>}
              </label>
              <input
                id={id}
                ref={(el) => {
                  refs.current[f.name] = el;
                  if (i === 0) (first as { current: HTMLInputElement | null }).current = el;
                }}
                value={v[f.name] ?? ''}
                placeholder={f.placeholder}
                autoComplete={f.autoComplete}
                inputMode={f.inputMode}
                maxLength={f.maxLength}
                required={!f.optional}
                aria-required={!f.optional}
                aria-invalid={err ? true : undefined}
                aria-describedby={err ? `${id}-err` : undefined}
                onInput={(e) => setV({ ...v, [f.name]: (e.target as HTMLInputElement).value })}
                onBlur={() => setTouched({ ...touched, [f.name]: true })}
              />
              {err && (
                <span class="af-err" id={`${id}-err`}>
                  {err}
                </span>
              )}
            </div>
          );
        })}
      </div>
      {customer && (
        <fieldset class="af-label">
          <legend>Save as</legend>
          {['Home', 'Work', 'Other'].map((l) => (
            <label key={l} class={`chip ${label === l ? 'chip-on' : ''}`}>
              <input type="radio" name={`${uid}-label`} checked={label === l} onChange={() => setLabel(l)} />
              {l}
            </label>
          ))}
        </fieldset>
      )}
      {notice && (
        <p class="af-notice" role="alert">
          {notice}
        </p>
      )}
      <div class="af-actions">
        <button type="submit" class="btn btn-primary btn-block btn-lg" disabled={busy}>
          {busy ? 'Finding your address…' : 'Save delivery address'}
        </button>
        {onCancel && (
          <button type="button" class="btn btn-ghost btn-sm" onClick={onCancel}>
            Cancel
          </button>
        )}
      </div>
      <p class="af-attrib">
        Addresses are located with{' '}
        <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">
          © OpenStreetMap contributors
        </a>
        . Only the street, city and PIN code are looked up.
      </p>
    </form>
  );
}
