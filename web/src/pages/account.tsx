import { useEffect, useState } from 'preact/hooks';
import { Empty, Field, Notice, Spinner, useTitle } from '../components/ui';
import { api, errorText, session } from '../lib/api';
import { currentPosition, LOCALITIES } from '../lib/location';
import { useStore } from '../lib/store';
import { toast } from '../lib/toast';
import type { Address } from '../lib/types';

export function AccountPage() {
  useTitle('Your account');
  const s = useStore(session)!;
  const [profile, setProfile] = useState<{ name: string; phone: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [addresses, setAddresses] = useState<Address[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [form, setForm] = useState({
    label: 'Home',
    address: '',
    locality: LOCALITIES[0]!.id,
    lat: LOCALITIES[0]!.lat,
    lng: LOCALITIES[0]!.lng,
  });
  const [adding, setAdding] = useState(false);

  const load = () =>
    Promise.all([
      api<{ name: string; phone: string | null }>('GET', '/api/me/profile').then((p) =>
        setProfile({ name: p.name, phone: p.phone ?? '' }),
      ),
      api<{ addresses: Address[] }>('GET', '/api/me/addresses').then((r) => setAddresses(r.addresses)),
    ]).catch((e) => setErr(errorText(e)));
  useEffect(() => void load(), []);

  const saveProfile = async (e: Event) => {
    e.preventDefault();
    if (!profile) return;
    setSaving(true);
    try {
      const p = await api<{ name: string; phone: string | null }>('POST', '/api/me/profile', {
        name: profile.name.trim(),
        phone: profile.phone.trim() || undefined,
      });
      session.set((cur) => (cur ? { ...cur, user: { ...cur.user, name: p.name } } : cur));
      toast('Profile saved', 'ok');
    } catch (e2) {
      toast(errorText(e2), 'error');
    } finally {
      setSaving(false);
    }
  };
  const addAddress = async (e: Event) => {
    e.preventDefault();
    setAdding(true);
    try {
      await api('POST', '/api/me/addresses', {
        label: form.label,
        address: form.address.trim(),
        lat: form.lat,
        lng: form.lng,
      });
      setForm({ ...form, address: '' });
      toast('Address saved', 'ok');
      await load();
    } catch (e2) {
      toast(errorText(e2), 'error');
    } finally {
      setAdding(false);
    }
  };
  const act = async (path: string, msg: string) => {
    try {
      await api('POST', path, {});
      toast(msg, 'ok');
      await load();
    } catch (e2) {
      toast(errorText(e2), 'error');
    }
  };

  return (
    <main id="main" class="container page narrow">
      <h1>Your account</h1>
      {err && <Notice kind="error">{err}</Notice>}
      <section class="panel">
        <h2>Profile</h2>
        {!profile ? (
          <Spinner />
        ) : (
          <form class="form-grid" onSubmit={saveProfile}>
            <Field label="Name">
              <input
                value={profile.name}
                autoComplete="name"
                onInput={(e) => setProfile({ ...profile, name: (e.target as HTMLInputElement).value })}
              />
            </Field>
            <Field label="Mobile number">
              <input
                value={profile.phone}
                type="tel"
                autoComplete="tel"
                onInput={(e) => setProfile({ ...profile, phone: (e.target as HTMLInputElement).value })}
              />
            </Field>
            <Field label="Email">
              <input value={s.user.email} disabled />
            </Field>
            <div>
              <button class="btn btn-primary" disabled={saving}>
                {saving ? 'Saving…' : 'Save profile'}
              </button>
            </div>
          </form>
        )}
      </section>

      <section class="panel">
        <h2>Saved addresses</h2>
        {!addresses ? (
          <Spinner />
        ) : addresses.length === 0 ? (
          <Empty title="No saved addresses" text="Add one below for faster checkout." />
        ) : (
          <ul class="addr-manage">
            {addresses.map((a) => (
              <li key={a.id}>
                <div>
                  <strong>
                    {a.label} {a.is_default && <span class="tag">Default</span>}
                  </strong>
                  <small class="muted">{a.address}</small>
                </div>
                <div class="row-end">
                  {!a.is_default && (
                    <button
                      type="button"
                      class="link-btn"
                      onClick={() => void act(`/api/me/addresses/${a.id}/default`, 'Default address updated')}
                    >
                      Make default
                    </button>
                  )}
                  <button
                    type="button"
                    class="link-btn bad"
                    onClick={() => void act(`/api/me/addresses/${a.id}/delete`, 'Address removed')}
                  >
                    Delete
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <h3>Add an address</h3>
        <form class="form-grid" onSubmit={addAddress}>
          <Field label="Flat, building and street">
            <input
              value={form.address}
              onInput={(e) => setForm({ ...form, address: (e.target as HTMLInputElement).value })}
              required
              minLength={5}
            />
          </Field>
          <Field label="Area">
            <select
              value={form.locality}
              onChange={async (e) => {
                const v = (e.target as HTMLSelectElement).value;
                if (v === 'gps') {
                  try {
                    const p = await currentPosition();
                    setForm({ ...form, ...p, locality: 'gps' });
                  } catch (er) {
                    toast((er as Error).message, 'error');
                  }
                  return;
                }
                const l = LOCALITIES.find((x) => x.id === v)!;
                setForm({ ...form, locality: l.id, lat: l.lat, lng: l.lng });
              }}
            >
              {LOCALITIES.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}, {l.area}
                </option>
              ))}
              <option value="gps">◎ Use my current location</option>
            </select>
          </Field>
          <Field label="Label">
            <select
              value={form.label}
              onChange={(e) => setForm({ ...form, label: (e.target as HTMLSelectElement).value })}
            >
              <option>Home</option>
              <option>Work</option>
              <option>Other</option>
            </select>
          </Field>
          <div>
            <button class="btn btn-outline" disabled={adding || form.address.trim().length < 5}>
              {adding ? 'Saving…' : 'Save address'}
            </button>
          </div>
        </form>
      </section>
    </main>
  );
}
