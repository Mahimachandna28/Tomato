import { useEffect, useState } from 'preact/hooks';
import { Empty, Field, Notice, Spinner, useTitle } from '../components/ui';
import { api, errorText, session } from '../lib/api';
import { ManualAddressForm } from '../components/address-form';
import { deliveryPoint, devicePoint } from '../lib/location';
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
  const act = async (path: string, msg: string): Promise<boolean> => {
    try {
      await api('POST', path, {});
      toast(msg, 'ok');
      await load();
      return true;
    } catch (e2) {
      toast(errorText(e2), 'error');
      return false;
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
                    onClick={() =>
                      void act(`/api/me/addresses/${a.id}/delete`, 'Address removed').then((ok) => {
                        // the removed address can no longer be the delivery location
                        if (ok && deliveryPoint.get().addressId === a.id) deliveryPoint.set(devicePoint());
                      })
                    }
                  >
                    Delete
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <h3>Add an address</h3>
        <p class="muted">A new address becomes your default and your current delivery location.</p>
        <ManualAddressForm
          onSaved={() => {
            toast('Address saved', 'ok');
            void load();
          }}
        />
      </section>
    </main>
  );
}
