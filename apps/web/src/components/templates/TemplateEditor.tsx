'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card, PageHeader } from '@/components/ui/Card';
import { Alert, EmptyState, ErrorBanner, LiveRegion, SkeletonRows } from '@/components/ui/Feedback';
import { SelectField, TextAreaField, TextField } from '@/components/ui/Field';
import { Badge } from '@/components/ui/Status';
import { api, bp, errorMessage } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { fmtDateTime } from '@/lib/format';
import { useApi, useDebounced, useMutation } from '@/lib/hooks';
import type { ListResponse, Profile, RenderResult, Template, TemplateFormat, TemplateVersion } from '@/lib/types';
import { EmailPreview } from './EmailPreview';
import { ProfilePicker } from './ProfilePicker';
import { useConfirm } from '@/components/ui/ConfirmDialog';

export const STARTER_MJML = `<mjml>
  <mj-head>
    <mj-preview>A little something for you</mj-preview>
    <mj-attributes><mj-all font-family="Helvetica, Arial, sans-serif" /></mj-attributes>
  </mj-head>
  <mj-body background-color="#f4f4f5">
    <mj-section background-color="#ffffff" padding="32px 24px">
      <mj-column>
        <mj-text font-size="22px" font-weight="700">Hi {{ profile.first_name | default: "there" }},</mj-text>
        <mj-text font-size="15px" line-height="1.6">Thanks for being part of {{ brand.name }}. Here's what's new this week.</mj-text>
        <mj-button background-color="#3b4fd9" href="https://example.com">Shop now</mj-button>
      </mj-column>
    </mj-section>
    <mj-section padding="16px 24px">
      <mj-column>
        <mj-text font-size="12px" color="#6b7383" align="center">
          {{ brand.postal_address }}<br />
          <a href="{{ unsubscribe_url }}">Unsubscribe</a> · <a href="{{ preferences_url }}">Preferences</a>
        </mj-text>
      </mj-column>
    </mj-section>
  </mj-body>
</mjml>
`;

export const STARTER_HTML = `<!doctype html>
<html>
  <body style="margin:0;background:#f4f4f5;font-family:Helvetica,Arial,sans-serif">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px">
      <table role="presentation" width="600" style="background:#ffffff;padding:32px">
        <tr><td style="font-size:22px;font-weight:700">Hi {{ profile.first_name | default: "there" }},</td></tr>
        <tr><td style="font-size:15px;line-height:1.6;padding-top:12px">Thanks for being part of {{ brand.name }}.</td></tr>
      </table>
      <p style="font-size:12px;color:#6b7383">{{ brand.postal_address }}<br /><a href="{{ unsubscribe_url }}">Unsubscribe</a></p>
    </td></tr></table>
  </body>
</html>
`;

const VARIABLES: [string, string][] = [
  ['profile.*', 'Profile fields, e.g. {{ profile.first_name | default: "there" }}, {{ profile.email }}, {{ profile.properties.vip_tier }}'],
  ['brand.*', 'Brand settings, e.g. {{ brand.name }}, {{ brand.postal_address }}'],
  ['event.*', 'The flow trigger event’s properties (flows only), e.g. {{ event.checkout_url }}'],
  ['unsubscribe_url', 'One-click unsubscribe link (required for marketing email)'],
  ['preferences_url', 'Subscription preferences page'],
  ['view_in_browser_url', 'Hosted web version of this email'],
  ['products', 'Product recommendations: {% for p in products %}{{ p.title }}{% endfor %}'],
];

const asArray = <T,>(r: ListResponse<T> | T[] | undefined): T[] | undefined => (r === undefined ? undefined : Array.isArray(r) ? r : r.data);

export function TemplateEditor({ templateId }: { templateId?: string }) {
  const { ask, dialog } = useConfirm();
  const { brandId } = useBrand();
  const router = useRouter();
  const base = `/b/${brandId}/templates`;
  const existing = useApi<Template>(templateId ? bp(brandId, `/templates/${templateId}`) : null);

  const [name, setName] = useState('');
  const [format, setFormat] = useState<TemplateFormat>('mjml');
  const [source, setSource] = useState(STARTER_MJML);
  const [subject, setSubject] = useState('');
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loaded, setLoaded] = useState(!templateId);
  const [viewing, setViewing] = useState<TemplateVersion | null>(null);
  const [status, setStatus] = useState('');

  useEffect(() => {
    if (existing.data && !loaded) {
      setName(existing.data.name);
      setFormat(existing.data.format);
      setSource(existing.data.source);
      setLoaded(true);
    }
  }, [existing.data, loaded]);

  // ---- render preview ----
  const previewSource = viewing?.source ?? source;
  const previewFormat = viewing?.format ?? format;
  const dSource = useDebounced(previewSource, 500);
  const dSubject = useDebounced(subject, 500);
  const [render, setRender] = useState<RenderResult | null>(null);
  const [renderErr, setRenderErr] = useState<string | null>(null);
  const [rendering, setRendering] = useState(false);
  useEffect(() => {
    if (!loaded) return;
    const ctrl = new AbortController();
    setRendering(true);
    api.post<RenderResult>(bp(brandId, '/templates/render'),
      { format: previewFormat, source: dSource, profileId: profile?.id, subject: dSubject || undefined }, { signal: ctrl.signal })
      .then((r) => { setRender(r); setRenderErr(null); setRendering(false); })
      .catch((e) => { if ((e as Error).name === 'AbortError') return; setRenderErr(errorMessage(e)); setRendering(false); });
    return () => ctrl.abort();
  }, [dSource, previewFormat, dSubject, profile, brandId, loaded]);

  const save = useMutation(async () => {
    if (templateId) {
      const t = await api.patch<Template>(bp(brandId, `/templates/${templateId}`), { name, format, source });
      existing.setData(t);
      versions.reload();
      return t;
    }
    const t = await api.post<Template>(bp(brandId, '/templates'), { name, format, source });
    router.replace(`${base}/${t.id}`);
    return t;
  });
  const del = useMutation(async () => { await api.del(bp(brandId, `/templates/${templateId}`)); router.push(base); });
  const versions = useApi<ListResponse<TemplateVersion> | TemplateVersion[]>(templateId ? bp(brandId, `/templates/${templateId}/versions`) : null);

  const switchFormat = (f: TemplateFormat) => {
    const isStarter = source === STARTER_MJML || source === STARTER_HTML;
    setFormat(f);
    if (isStarter) setSource(f === 'mjml' ? STARTER_MJML : STARTER_HTML);
  };

  if (templateId && existing.error && !existing.data) return <ErrorBanner error={existing.error} onRetry={existing.reload} />;
  if (!loaded) return <div className="card card-pad"><SkeletonRows rows={10} label="Loading template" /></div>;

  const nameError = !name.trim() ? 'Give the template a name' : null;
  const versionList = asArray(versions.data);

  return (
    <>
      {dialog}
      <PageHeader
        breadcrumbs={<Link href={base}>Templates</Link>}
        title={templateId ? name || 'Template' : 'New template'}
        description={templateId ? 'Saving creates a new version. Flows and campaigns already sending keep the version they started with.' : 'MJML or HTML with Liquid variables.'}
        actions={<>
          {templateId && <Button variant="danger" loading={del.pending} onClick={() => ask({ title: `Delete template “${name}”?`, body: 'Campaigns and flows that reference it will fail preflight until you pick another template.', tone: 'danger', confirmLabel: 'Delete template' }, () => void del.run())}>Delete</Button>}
          <Button variant="primary" loading={save.pending} disabled={!!nameError} onClick={async () => {
            const r = await save.run();
            if (r) setStatus(templateId ? `Saved as version ${r.version ?? 'new'}` : 'Template created');
          }}>{templateId ? 'Save new version' : 'Create template'}</Button>
        </>}
      />
      <div className="stack">
        <ErrorBanner error={save.error} title="Could not save" />
        <ErrorBanner error={del.error} title="Could not delete" />
        <LiveRegion>{status}</LiveRegion>
        <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 460px), 1fr))', alignItems: 'start' }}>
          <Card title="Source">
            <div className="stack">
              <div className="form-grid">
                <TextField label="Name" value={name} onChange={(e) => setName(e.target.value)} error={nameError} required />
                <SelectField label="Format" value={format} onChange={(e) => switchFormat(e.target.value as TemplateFormat)}>
                  <option value="mjml">MJML (responsive)</option>
                  <option value="html">HTML</option>
                </SelectField>
              </div>
              {viewing && (
                <Alert tone="info" title={`Previewing version ${viewing.version} (read-only)`}
                  actions={<><Button size="sm" onClick={() => { if (viewing.source !== undefined) setSource(viewing.source); if (viewing.format) setFormat(viewing.format); setViewing(null); setStatus(`Restored version ${viewing.version} into the editor — save to make it current.`); }} disabled={viewing.source === undefined}>Restore</Button><Button size="sm" variant="ghost" onClick={() => setViewing(null)}>Back to editor</Button></>}>
                  The editor still holds your current draft.
                </Alert>
              )}
              <TextAreaField label={`${format.toUpperCase()} + Liquid`} code rows={24} value={source} onChange={(e) => setSource(e.target.value)} />
              <details className="disclosure">
                <summary><strong>Variables</strong></summary>
                <dl className="kv mt-2">
                  {VARIABLES.map(([k, v]) => <div key={k} style={{ display: 'contents' }}><dt><code>{k}</code></dt><dd className="small">{v}</dd></div>)}
                </dl>
              </details>
            </div>
          </Card>
          <div className="stack">
            <Card title="Preview" actions={rendering ? <span className="row subtle"><span className="spinner" aria-hidden="true" /> Rendering…</span> : null}>
              <div className="stack">
                <div className="form-grid">
                  <TextField label="Subject (optional)" value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="Liquid allowed" />
                  <ProfilePicker brandId={brandId} value={profile} onChange={setProfile} />
                </div>
                {renderErr && <Alert tone="danger" title="Render failed">{renderErr}</Alert>}
                {render?.subject && <p className="small"><span className="subtle">Subject: </span><strong>{render.subject}</strong></p>}
                <EmailPreview html={render?.html ?? null} text={render?.text ?? ''} loading={rendering} />
                <LiveRegion>{render && !rendering ? `Preview rendered with ${render.warnings.length} warning${render.warnings.length === 1 ? '' : 's'}` : ''}</LiveRegion>
              </div>
            </Card>
            <Card title="Warnings" actions={render ? <Badge tone={render.warnings.length ? 'warn' : 'ok'} icon={render.warnings.length ? '▲' : '✓'}>{render.warnings.length}</Badge> : null}>
              {!render ? <SkeletonRows rows={2} /> : render.warnings.length === 0 ? (
                <Alert tone="ok">No warnings: unsubscribe link, postal address, size and content checks passed.</Alert>
              ) : (
                <div className="stack-sm">{render.warnings.map((w, i) => <Alert key={i} tone="warn">{w}</Alert>)}</div>
              )}
            </Card>
          </div>
        </div>
        {templateId && (
          <Card title="Version history" pad={false}>
            {versions.error ? <div className="card-body"><ErrorBanner error={versions.error} onRetry={versions.reload} /></div> : !versionList ? <div className="card-body"><SkeletonRows rows={3} /></div> : versionList.length === 0 ? <EmptyState title="No versions yet" /> : (
              <div className="table-wrap">
                <table className="table">
                  <thead><tr><th scope="col">Version</th><th scope="col">Saved</th><th scope="col">By</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
                  <tbody>
                    {[...versionList].sort((a, b) => b.version - a.version).map((v) => (
                      <tr key={v.id ?? v.version}>
                        <td>v{v.version}{v.version === existing.data?.version && <> <Badge tone="accent">Current</Badge></>}</td>
                        <td className="nowrap">{fmtDateTime(v.createdAt)}</td>
                        <td>{v.createdBy ?? <span className="subtle">—</span>}</td>
                        <td className="right">
                          {v.source === undefined ? <span className="subtle">Source not included</span> : (
                            <div className="row" style={{ justifyContent: 'flex-end' }}>
                              <Button size="sm" onClick={() => setViewing(v)} aria-pressed={viewing?.version === v.version}>View</Button>
                              <Button size="sm" variant="ghost" onClick={() => { setSource(v.source!); if (v.format) setFormat(v.format); setViewing(null); setStatus(`Restored version ${v.version} into the editor — save to make it current.`); }}>Restore</Button>
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        )}
      </div>
    </>
  );
}
