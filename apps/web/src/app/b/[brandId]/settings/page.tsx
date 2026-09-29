'use client';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { CopyButton } from '@/components/ui/CopyButton';
import { ErrorBanner, LiveRegion, SkeletonRows, Alert } from '@/components/ui/Feedback';
import { Checkbox, SelectField, TextAreaField, TextField } from '@/components/ui/Field';
import { StatusBadge } from '@/components/ui/Status';
import { InfoTip } from '@/components/ui/Tooltip';
import { api, bp } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { useMutation } from '@/lib/hooks';
import { roleAtLeast } from '@/lib/session';
import type { Brand, BrandSettings } from '@/lib/types';

interface FormState {
  name: string; timezone: string; currency: string; postalAddress: string;
  defaultFromName: string; defaultFromEmail: string; replyTo: string;
  quietEnabled: boolean; quietStart: number; quietEnd: number;
  smartSendingHours: string;
  touch: BrandSettings['attribution']['touch']; windowHours: string;
  doubleOptInDefault: boolean;
  storefrontHosts: string;
}

const HOST_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const parseHosts = (s: string) => [...new Set(s.split(/[\s,]+/).map((h) => h.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')).filter(Boolean))];

function fromBrand(b: Brand): FormState {
  return {
    name: b.name ?? '', timezone: b.timezone ?? '', currency: b.currency ?? '', postalAddress: b.postalAddress ?? '',
    defaultFromName: b.defaultFromName ?? '', defaultFromEmail: b.defaultFromEmail ?? '', replyTo: b.replyTo ?? '',
    quietEnabled: !!b.settings?.quietHours, quietStart: b.settings?.quietHours?.[0] ?? 21, quietEnd: b.settings?.quietHours?.[1] ?? 8,
    smartSendingHours: String(b.settings?.smartSendingHours ?? 16),
    touch: b.settings?.attribution?.touch ?? 'click', windowHours: String(b.settings?.attribution?.windowHours ?? 72),
    doubleOptInDefault: b.settings?.doubleOptInDefault ?? true,
    storefrontHosts: (b.settings?.storefrontHosts ?? []).join('\n'),
  };
}

const HOURS = Array.from({ length: 24 }, (_, h) => h);
const hourLabel = (h: number) => `${String(h).padStart(2, '0')}:00`;

function timeZones(): string[] {
  try {
    const fn = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf;
    return fn ? fn('timeZone') : [];
  } catch { return []; }
}

export default function GeneralSettingsPage() {
  const { brandId, brand, brandError, reloadBrand, setBrand, role } = useBrand();
  const [form, setForm] = useState<FormState | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const zones = useMemo(timeZones, []);
  const canEdit = roleAtLeast(role, 'admin');

  useEffect(() => { if (brand && !form) setForm(fromBrand(brand)); }, [brand, form]);

  const save = useMutation(async (f: FormState) => {
    const b = brand!;
    const body: Record<string, unknown> = {};
    const str = (v: string) => (v.trim() === '' ? null : v.trim());
    if (f.name.trim() !== b.name) body.name = f.name.trim();
    if (f.timezone !== b.timezone) body.timezone = f.timezone;
    if (f.currency.toUpperCase() !== b.currency) body.currency = f.currency.toUpperCase();
    for (const k of ['postalAddress', 'defaultFromName', 'defaultFromEmail', 'replyTo'] as const) {
      if (str(f[k]) !== (b[k] ?? null)) body[k] = str(f[k]);
    }
    const settings: BrandSettings = {
      quietHours: f.quietEnabled ? [f.quietStart, f.quietEnd] : null,
      smartSendingHours: Math.max(0, Number(f.smartSendingHours) || 0),
      attribution: { touch: f.touch, windowHours: Math.max(1, Number(f.windowHours) || 72) },
      doubleOptInDefault: f.doubleOptInDefault,
    };
    const hosts = parseHosts(f.storefrontHosts);
    if (hosts.length || b.settings?.storefrontHosts?.length) settings.storefrontHosts = hosts;
    if (JSON.stringify(settings) !== JSON.stringify(b.settings)) body.settings = settings;
    if (Object.keys(body).length === 0) { setSaved('No changes to save.'); return b; }
    const updated = await api.patch<Brand>(bp(brandId, ''), body);
    setBrand(updated);
    setForm(fromBrand(updated));
    setSaved(`Saved at ${new Date().toLocaleTimeString()}.`);
    return updated;
  });

  if (brandError && !brand) return <ErrorBanner error={brandError} onRetry={reloadBrand} />;
  if (!brand || !form) return <Card><SkeletonRows rows={8} label="Loading brand settings" /></Card>;

  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => { setSaved(null); setForm({ ...form, [k]: v }); };
  const hostList = parseHosts(form.storefrontHosts);
  const badHosts = hostList.filter((h) => !HOST_RE.test(h));
  const hostError = badHosts.length ? `Not a hostname: ${badHosts.join(', ')}` : hostList.length > 20 ? 'At most 20 hostnames.' : null;
  const onSubmit = (e: FormEvent) => { e.preventDefault(); if (!hostError) void save.run(form); };
  const windowH = Number(form.windowHours);

  return (
    <div className="stack-lg">
      <Card title="Account status" id="acct">
        <dl className="kv">
          <dt>Onboarding review</dt><dd><StatusBadge status={brand.reviewStatus} /></dd>
          <dt>Send status</dt><dd><StatusBadge status={brand.sendStatus} />{brand.sendStatusReason && <span className="muted small"> — {brand.sendStatusReason}</span>}</dd>
          <dt>Public key</dt>
          <dd className="row">
            <code className="break">{brand.publicKey}</code>
            <CopyButton text={brand.publicKey} label="Copy key" />
            <InfoTip label="About the public key">Safe to embed in your storefront. Used as <code>pk</code> for browser tracking via <code>POST /v1/track</code>; it cannot read data or change consent.</InfoTip>
          </dd>
          <dt>Created</dt><dd>{new Date(brand.createdAt).toLocaleDateString()}</dd>
        </dl>
      </Card>

      <form onSubmit={onSubmit} className="stack-lg" aria-describedby="settings-status">
        {!canEdit && <Alert tone="info">You can view these settings. Changing them requires the admin or owner role.</Alert>}
        <fieldset disabled={!canEdit} style={{ border: 0, padding: 0 }} className="stack-lg">
          <Card title="Brand & sender defaults" id="sender">
            <div className="form-grid">
              <TextField label="Brand name" required value={form.name} onChange={(e) => set('name', e.target.value)} />
              <TextField label="Timezone" list="tz-list" value={form.timezone} onChange={(e) => set('timezone', e.target.value)} hint="Used for reports and scheduling." />
              {zones.length > 0 && <datalist id="tz-list">{zones.map((z) => <option key={z} value={z} />)}</datalist>}
              <TextField label="Currency" value={form.currency} maxLength={3} onChange={(e) => set('currency', e.target.value.toUpperCase())} hint="ISO 4217 code, e.g. USD, EUR." />
              <TextField label="Default from name" value={form.defaultFromName} onChange={(e) => set('defaultFromName', e.target.value)} />
              <TextField label="Default from email" type="email" value={form.defaultFromEmail} onChange={(e) => set('defaultFromEmail', e.target.value)} hint="Must be on a verified sending domain." />
              <TextField label="Reply-to" type="email" value={form.replyTo} onChange={(e) => set('replyTo', e.target.value)} />
              <TextAreaField className="span-2" label="Postal address" rows={3} value={form.postalAddress} onChange={(e) => set('postalAddress', e.target.value)}
                hint={<>Required by CAN-SPAM in every marketing email. Inserted into templates via <code>{'{{ brand.postal_address }}'}</code>.</>}
                error={!form.postalAddress.trim() ? 'Missing: campaigns will show a preflight warning until this is set.' : undefined} />
            </div>
          </Card>

          <Card title="Sending behaviour" id="behaviour">
            <div className="stack">
              <div className="stack-sm">
                <Checkbox label="Enable quiet hours" checked={form.quietEnabled} onChange={(e) => set('quietEnabled', e.target.checked)}
                  hint="Recipient-local time; marketing sends during quiet hours are deferred, not dropped." />
                {form.quietEnabled && (
                  <div className="row">
                    <SelectField label="Quiet from" value={form.quietStart} onChange={(e) => set('quietStart', Number(e.target.value))}>
                      {HOURS.map((h) => <option key={h} value={h}>{hourLabel(h)}</option>)}
                    </SelectField>
                    <SelectField label="Until" value={form.quietEnd} onChange={(e) => set('quietEnd', Number(e.target.value))}>
                      {HOURS.map((h) => <option key={h} value={h}>{hourLabel(h)}</option>)}
                    </SelectField>
                    <p className="subtle">No marketing email between {hourLabel(form.quietStart)} and {hourLabel(form.quietEnd)} in each recipient’s timezone.</p>
                  </div>
                )}
              </div>
              <TextField label="Smart sending default (hours)" type="number" min={0} max={168} value={form.smartSendingHours} onChange={(e) => set('smartSendingHours', e.target.value)}
                hint="Skip a marketing email if the profile received one within this many hours. 0 disables. Skips are recorded with the reason (visible in each profile’s Explain tab)." />
              <Checkbox label="Double opt-in by default for new forms and lists" checked={form.doubleOptInDefault} onChange={(e) => set('doubleOptInDefault', e.target.checked)}
                hint="Subscribers confirm by email before becoming subscribed. Keeps bots and typos out of your (billable) audience." />
            </div>
          </Card>

          <Card title="Attribution model" id="attribution">
            <div className="stack">
              <p className="muted">Decides which orders count as email revenue. Only human, non-bot touches are ever counted.</p>
              <div className="form-grid">
                <SelectField label="Touch that earns credit" value={form.touch} onChange={(e) => set('touch', e.target.value as FormState['touch'])}>
                  <option value="click">Human click only (recommended)</option>
                  <option value="click_or_human_open">Human click or human open</option>
                </SelectField>
                <TextField label="Window (hours)" type="number" min={1} max={720} value={form.windowHours} onChange={(e) => set('windowHours', e.target.value)} hint="Order must happen within this many hours of the touch." />
              </div>
              <Alert tone="info">
                The default — human click, 72-hour window — is deliberately conservative. Open-based models and long windows credit email for orders
                people would have placed anyway (Apple Mail pre-fetches every open), which is why many platforms report revenue far above Shopify or GA4.
                Compare models side by side in Reports.
              </Alert>
              {(form.touch === 'click_or_human_open' || windowH > 120) && (
                <Alert tone="warn">This setting will attribute more revenue than the default and is more likely to over-credit email.</Alert>
              )}
            </div>
          </Card>
          <Card title="Storefront tracking" id="storefront">
            <div className="stack-sm">
              <TextAreaField label="Storefront hostnames" rows={3} value={form.storefrontHosts} error={hostError}
                placeholder={'shop.example.com\nexample.myshopify.com'} onChange={(e) => set('storefrontHosts', e.target.value)}
                hint="One per line. Page and product links on browser events (Shopify pixel, POST /v1/track) are kept only when they point at one of these hosts; other URLs are dropped so visitors’ referrers and tokens aren’t stored." />
            </div>
          </Card>
        </fieldset>

        <ErrorBanner error={save.error} title="Could not save settings" />
        {canEdit && (
          <div className="row">
            <Button type="submit" variant="primary" loading={save.pending}>Save settings</Button>
            <Button onClick={() => { setForm(fromBrand(brand)); setSaved(null); }}>Reset</Button>
            <div id="settings-status"><LiveRegion>{saved}</LiveRegion></div>
          </div>
        )}
      </form>
    </div>
  );
}
