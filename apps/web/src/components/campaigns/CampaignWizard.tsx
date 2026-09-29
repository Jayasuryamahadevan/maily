'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { EmailPreview } from '@/components/templates/EmailPreview';
import { Button, LinkButton } from '@/components/ui/Button';
import { Card, PageHeader } from '@/components/ui/Card';
import { Alert, ErrorBanner, LiveRegion, SkeletonRows } from '@/components/ui/Feedback';
import { Checkbox, SegControl, SelectField, TextField } from '@/components/ui/Field';
import { StatusBadge } from '@/components/ui/Status';
import { InfoTip } from '@/components/ui/Tooltip';
import { api, ApiError, bp, errorMessage } from '@/lib/api';
import { useBrand } from '@/lib/brand';
import { fmtDateTime, fmtInt } from '@/lib/format';
import { useApi, useDebounced, useMutation } from '@/lib/hooks';
import { useLists, useSegments, useTemplates } from '@/lib/lookups';
import { roleAtLeast, useSession } from '@/lib/session';
import type { AudienceRef, Campaign, List, Preflight, RenderResult, Segment, SubscriptionTopic } from '@/lib/types';
import { audienceSummary } from './audience';
import { PreflightResult } from './Preflight';
import { useConfirm } from '@/components/ui/ConfirmDialog';

interface Form {
  name: string; templateId: string; subject: string; preheader: string; fromName: string; fromEmail: string;
  topicId: string; include: AudienceRef[]; exclude: AudienceRef[]; smartSendingHours: number | ''; holdoutPercent: number | '';
}
const EMPTY: Form = { name: '', templateId: '', subject: '', preheader: '', fromName: '', fromEmail: '', topicId: '', include: [], exclude: [], smartSendingHours: '', holdoutPercent: 0 };

const STEPS = ['Basics', 'Content', 'Audience', 'Sending', 'Review & preflight'] as const;

const fromCampaign = (c: Campaign): Form => ({
  name: c.name, templateId: c.templateId ?? '', subject: c.subject ?? '', preheader: c.preheader ?? '',
  fromName: c.fromName ?? '', fromEmail: c.fromEmail ?? '',
  topicId: c.topicId ?? '',
  include: c.audience?.include ?? [], exclude: c.audience?.exclude ?? [],
  smartSendingHours: c.smartSendingHours ?? '', holdoutPercent: c.holdoutPercent ?? 0,
});

const toBody = (f: Form) => ({
  name: f.name, templateId: f.templateId, subject: f.subject,
  topicId: f.topicId || undefined,
  preheader: f.preheader || undefined, fromName: f.fromName || undefined, fromEmail: f.fromEmail || undefined,
  audience: { include: f.include, exclude: f.exclude },
  smartSendingHours: f.smartSendingHours === '' ? undefined : f.smartSendingHours,
  holdoutPercent: f.holdoutPercent === '' ? undefined : f.holdoutPercent,
});

export function CampaignWizard({ campaignId }: { campaignId?: string }) {
  const { brandId, brand, role } = useBrand();
  const { whoami } = useSession();
  const router = useRouter();
  const base = `/b/${brandId}/campaigns`;
  const existing = useApi<Campaign>(campaignId ? bp(brandId, `/campaigns/${campaignId}`) : null);
  const lists = useLists(brandId);
  const segments = useSegments(brandId);
  const templates = useTemplates(brandId);
  const topics = useApi<{ data: SubscriptionTopic[] }>(bp(brandId, '/subscription-topics'));

  const [form, setForm] = useState<Form>(EMPTY);
  const [loaded, setLoaded] = useState(!campaignId);
  const [defaultsApplied, setDefaultsApplied] = useState(false);
  const [step, setStep] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState('');

  useEffect(() => {
    const s = new URLSearchParams(window.location.search).get('step');
    if (s && /^\d$/.test(s)) setStep(Math.min(STEPS.length - 1, Number(s)));
  }, []);
  useEffect(() => {
    if (existing.data && !loaded) { setForm(fromCampaign(existing.data)); setLoaded(true); }
  }, [existing.data, loaded]);
  useEffect(() => {
    if (!campaignId && brand && !defaultsApplied) {
      setForm((f) => ({
        ...f,
        fromName: f.fromName || brand.defaultFromName || '',
        fromEmail: f.fromEmail || brand.defaultFromEmail || '',
        smartSendingHours: f.smartSendingHours === '' ? brand.settings?.smartSendingHours ?? '' : f.smartSendingHours,
      }));
      setDefaultsApplied(true);
    }
  }, [brand, campaignId, defaultsApplied]);
  useEffect(() => {
    if (campaignId || form.topicId || !topics.data) return;
    const fallback = topics.data.data.find((t) => t.isDefault && t.status === 'active') ?? topics.data.data.find((t) => t.status === 'active');
    if (fallback) setForm((f) => ({ ...f, topicId: fallback.id }));
  }, [campaignId, form.topicId, topics.data]);

  const set = <K extends keyof Form>(k: K, v: Form[K]) => { setForm((f) => ({ ...f, [k]: v })); setDirty(true); setStatus(''); };

  const campaign = existing.data;
  const editable = !campaignId || campaign?.status === 'draft';

  const save = useMutation(async () => {
    if (campaignId) {
      const c = await api.patch<Campaign>(bp(brandId, `/campaigns/${campaignId}`), toBody(form));
      existing.setData(c);
      setDirty(false);
      return c;
    }
    const c = await api.post<Campaign>(bp(brandId, '/campaigns'), toBody(form));
    setDirty(false);
    router.replace(`${base}/${c.id}?step=${step}`);
    return c;
  });

  if (campaignId && existing.error && !existing.data) return <ErrorBanner error={existing.error} onRetry={existing.reload} />;
  if (!loaded) return <div className="card card-pad"><SkeletonRows rows={8} label="Loading campaign" /></div>;

  const errors = {
    name: !form.name.trim() ? 'Name is required' : null,
    templateId: !form.templateId ? 'Choose a template' : null,
    subject: !form.subject.trim() ? 'Subject is required' : null,
    topicId: topics.data?.data.some((t) => t.status === 'active') && !form.topicId ? 'Choose a subscription topic' : null,
    include: form.include.length === 0 ? 'Include at least one list or segment' : null,
    holdout: form.holdoutPercent !== '' && (form.holdoutPercent < 0 || form.holdoutPercent > 50) ? 'Holdout must be 0–50%' : null,
  };
  const stepErrors = [[errors.name], [errors.templateId, errors.subject], [errors.include], [errors.holdout], []].map((a) => a.filter(Boolean).length);
  const canSave = !errors.name;
  const isUser = whoami?.principal.type === 'user';

  return (
    <>
      <PageHeader
        breadcrumbs={<Link href={base}>Campaigns</Link>}
        title={campaignId ? form.name || 'Campaign' : 'New campaign'}
        description={campaign && <span className="row"><StatusBadge status={campaign.status} />{campaign.sendAt && <span className="subtle">Send at {fmtDateTime(campaign.sendAt)}</span>}</span>}
        actions={<>
          {campaign && campaign.status !== 'draft' && <LinkButton href={`${base}/${campaignId}/report`}>View report</LinkButton>}
          {editable && <Button variant="primary" loading={save.pending} disabled={!canSave} onClick={async () => { const r = await save.run(); if (r) setStatus('Draft saved'); }}>Save draft</Button>}
        </>}
      />
      <div className="stack">
        <ErrorBanner error={save.error} title="Could not save" />
        <LiveRegion>{status || (dirty ? 'Unsaved changes' : '')}</LiveRegion>
        {campaign && campaign.status !== 'draft' && (
          <StatusActions campaign={campaign} brandId={brandId} canApprove={isUser && roleAtLeast(role, 'marketer')} onChange={(c) => existing.setData(c)} />
        )}
        {!editable && <Alert tone="info">This campaign is <strong>{campaign?.status}</strong>, so its settings are read-only. Only drafts can be edited.</Alert>}

        <nav aria-label="Campaign steps">
          <ol className="row list-plain" style={{ gap: 6 }}>
            {STEPS.map((s, i) => (
              <li key={s}>
                <button type="button" className={`btn btn-sm${i === step ? ' btn-primary' : ''}`} aria-current={i === step ? 'step' : undefined} onClick={() => setStep(i)}>
                  <span aria-hidden="true">{stepErrors[i] ? '!' : i < step ? '✓' : i + 1}</span> {s}
                  {stepErrors[i] ? <span className="sr-only"> (needs attention)</span> : null}
                </button>
              </li>
            ))}
          </ol>
        </nav>

        <fieldset disabled={!editable} style={{ border: 0, padding: 0 }}>
          <legend className="sr-only">{STEPS[step]}</legend>
          {step === 0 && (
            <Card title="Basics">
              <TextField label="Campaign name" value={form.name} onChange={(e) => set('name', e.target.value)} error={errors.name} hint="Internal only — recipients never see it." required />
            </Card>
          )}
          {step === 1 && <ContentStep brandId={brandId} form={form} set={set} errors={errors} templates={templates.data?.data ?? []} templatesError={templates.error} />}
          {step === 2 && (
            <Card title="Audience">
              <div className="stack">
                <p className="muted">Profiles in <strong>any</strong> included list or segment receive the campaign, unless they are in an excluded one — <strong>exclusions always win</strong>. Suppressed and unsubscribed profiles are always removed.</p>
                {(lists.error || segments.error) && <ErrorBanner error={lists.error ?? segments.error} onRetry={() => { lists.reload(); segments.reload(); }} />}
                <div className="grid grid-2">
                  <AudiencePicker title="Include" value={form.include} other={form.exclude} onChange={(v) => set('include', v)} lists={lists.data?.data} segments={segments.data?.data} error={errors.include} />
                  <AudiencePicker title="Exclude" value={form.exclude} other={form.include} onChange={(v) => set('exclude', v)} lists={lists.data?.data} segments={segments.data?.data} />
                </div>
                <p className="small"><span className="subtle">Summary: </span>{audienceSummary({ include: form.include, exclude: form.exclude }, lists.data?.data, segments.data?.data)}</p>
              </div>
            </Card>
          )}
          {step === 3 && (
            <Card title="Sending">
              <div className="form-grid">
                <TextField label="Smart sending (hours)" type="number" min={0} max={168} value={form.smartSendingHours}
                  onChange={(e) => set('smartSendingHours', e.target.value === '' ? '' : Number(e.target.value))}
                  hint={`Skip anyone who received any marketing email in the last N hours (0 disables). Brand default: ${brand?.settings?.smartSendingHours ?? '—'}h. Skips are recorded per profile with the exact reason.`} />
                <TextField label="Holdout (%)" type="number" min={0} max={50} value={form.holdoutPercent} error={errors.holdout}
                  onChange={(e) => set('holdoutPercent', e.target.value === '' ? '' : Number(e.target.value))}
                  hint="A random share of the audience does NOT get the email. Comparing their orders with recipients’ shows the revenue this campaign actually caused (incrementality), not just revenue that would have happened anyway. 5–10% is typical." />
                <SelectField label="Subscription topic" value={form.topicId} onChange={(e) => set('topicId', e.target.value)} error={errors.topicId}
                  hint="Recipients can turn off this category from the Preferences link; global unsubscribe and suppression still override every topic.">
                  <option value="">Choose a topic…</option>
                  {(topics.data?.data ?? []).filter((t) => t.status === 'active').map((t) => <option key={t.id} value={t.id}>{t.name}{t.isDefault ? ' (default)' : ''}</option>)}
                </SelectField>
              </div>
              {topics.error && <ErrorBanner error={topics.error} onRetry={topics.reload} title="Could not load subscription topics" />}
            </Card>
          )}
        </fieldset>
        {step === 4 && (
          <ReviewStep brandId={brandId} form={form} campaign={campaign} editable={editable} dirty={dirty || !campaignId}
            lists={lists.data?.data} segments={segments.data?.data} templates={templates.data?.data}
            saveFirst={async () => { const c = await save.run(); return c?.id ?? null; }}
            onScheduled={(c) => existing.setData(c)} blockingForm={Object.values(errors).filter(Boolean) as string[]} />
        )}
        <div className="row-between">
          <Button onClick={() => setStep((s) => Math.max(0, s - 1))} disabled={step === 0}>← Back</Button>
          {step < STEPS.length - 1 && <Button variant="primary" onClick={() => setStep((s) => s + 1)}>Next: {STEPS[step + 1]} →</Button>}
        </div>
      </div>
    </>
  );
}

function ContentStep({ brandId, form, set, errors, templates, templatesError }: {
  brandId: string; form: Form; set: <K extends keyof Form>(k: K, v: Form[K]) => void; errors: Record<string, string | null>;
  templates: { id: string; name: string }[]; templatesError: string | null;
}) {
  const dTemplate = useDebounced(form.templateId, 300);
  const dSubject = useDebounced(form.subject, 600);
  const [render, setRender] = useState<RenderResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!dTemplate) { setRender(null); return; }
    const ctrl = new AbortController();
    setLoading(true);
    api.post<RenderResult>(bp(brandId, '/templates/render'), { templateId: dTemplate, subject: dSubject || undefined }, { signal: ctrl.signal })
      .then((r) => { setRender(r); setErr(null); setLoading(false); })
      .catch((e) => { if ((e as Error).name !== 'AbortError') { setErr(errorMessage(e)); setLoading(false); } });
    return () => ctrl.abort();
  }, [dTemplate, dSubject, brandId]);
  return (
    <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 400px), 1fr))', alignItems: 'start' }}>
      <Card title="Content">
        <div className="stack">
          {templatesError && <ErrorBanner error={templatesError} />}
          <SelectField label="Template" value={form.templateId} onChange={(e) => set('templateId', e.target.value)} error={errors.templateId}
            hint={templates.length === 0 ? <>No templates yet. <Link href={`/b/${brandId}/templates/new`}>Create one</Link>.</> : form.templateId ? <Link href={`/b/${brandId}/templates/${form.templateId}`}>Edit this template ↗</Link> : undefined}>
            <option value="">Choose a template…</option>
            {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </SelectField>
          <TextField label="Subject" value={form.subject} onChange={(e) => set('subject', e.target.value)} error={errors.subject} hint="Liquid allowed, e.g. {{ profile.first_name | default: &quot;Hey&quot; }}" required />
          <TextField label="Preheader" value={form.preheader} onChange={(e) => set('preheader', e.target.value)} hint="Preview text shown after the subject in most inboxes." />
          <div className="form-grid">
            <TextField label="From name" value={form.fromName} onChange={(e) => set('fromName', e.target.value)} />
            <TextField label="From email" type="email" value={form.fromEmail} onChange={(e) => set('fromEmail', e.target.value)} hint="Must be on a verified sending domain." />
          </div>
        </div>
      </Card>
      <Card title="Preview">
        {!form.templateId ? <p className="subtle">Choose a template to preview it.</p> : (
          <div className="stack-sm">
            {err && <Alert tone="danger" title="Render failed">{err}</Alert>}
            {render?.subject && <p className="small"><span className="subtle">Subject: </span><strong>{render.subject}</strong></p>}
            <EmailPreview html={render?.html ?? null} loading={loading} compact />
            {render && render.warnings.length > 0 && <div className="stack-sm">{render.warnings.map((w, i) => <Alert key={i} tone="warn">{w}</Alert>)}</div>}
          </div>
        )}
      </Card>
    </div>
  );
}

function AudiencePicker({ title, value, other, onChange, lists, segments, error }: {
  title: string; value: AudienceRef[]; other: AudienceRef[]; onChange: (v: AudienceRef[]) => void;
  lists?: { id: string; name: string; memberCount?: number }[]; segments?: { id: string; name: string; memberCount: number | null }[]; error?: string | null;
}) {
  const has = (r: AudienceRef, arr: AudienceRef[]) => arr.some((x) => x.type === r.type && x.id === r.id);
  const toggle = (r: AudienceRef, on: boolean) => onChange(on ? [...value, r] : value.filter((x) => !(x.type === r.type && x.id === r.id)));
  const group = (type: 'list' | 'segment', items?: { id: string; name: string; memberCount?: number | null }[]) => (
    <div className="stack-sm" style={{ gap: 4 }}>
      <h4>{type === 'list' ? 'Lists' : 'Segments'}</h4>
      {!items ? <SkeletonRows rows={2} /> : items.length === 0 ? <p className="subtle">None yet.</p> : items.map((it) => {
        const r = { type, id: it.id };
        const inOther = has(r, other);
        return (
          <Checkbox key={it.id} checked={has(r, value)} disabled={inOther} onChange={(e) => toggle(r, e.target.checked)}
            label={<>{it.name} <span className="subtle">{it.memberCount != null ? `${fmtInt(it.memberCount)} profiles` : ''}{inOther ? ` · already ${title === 'Include' ? 'excluded' : 'included'}` : ''}</span></>} />
        );
      })}
    </div>
  );
  return (
    <fieldset aria-invalid={error ? true : undefined}>
      <legend>{title} ({value.length})</legend>
      <div className="stack">
        {group('list', lists)}
        {group('segment', segments)}
        {error && <span className="field-error" role="alert">{error}</span>}
      </div>
    </fieldset>
  );
}

function ReviewStep({ brandId, form, campaign, editable, dirty, lists, segments, templates, saveFirst, onScheduled, blockingForm }: {
  brandId: string; form: Form; campaign: Campaign | undefined; editable: boolean; dirty: boolean;
  lists?: List[]; segments?: Segment[]; templates?: { id: string; name: string }[];
  saveFirst: () => Promise<string | null>; onScheduled: (c: Campaign) => void; blockingForm: string[];
}) {
  const { ask, dialog } = useConfirm();
  const id = campaign?.id;
  const [preflight, setPreflight] = useState<Preflight | null>(null);
  const [when, setWhen] = useState<'now' | 'later'>('now');
  const [sendAt, setSendAt] = useState('');
  const [scheduled, setScheduled] = useState<Campaign | null>(null);
  const run = useMutation(async () => {
    let cid = id ?? null;
    if (dirty && editable) cid = await saveFirst();
    if (!cid) return null;
    const p = await api.post<Preflight>(bp(brandId, `/campaigns/${cid}/preflight`));
    setPreflight(p);
    return p;
  });
  const schedule = useMutation(async () => {
    const body = when === 'later' && sendAt ? { sendAt: new Date(sendAt).toISOString() } : {};
    const c = await api.post<Campaign>(bp(brandId, `/campaigns/${id}/schedule`), body);
    setScheduled(c);
    onScheduled(c);
    return c;
  });
  useEffect(() => {
    if (id && !dirty && campaign?.status === 'draft') void run.run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const tpl = templates?.find((t) => t.id === form.templateId)?.name;
  const laterInvalid = when === 'later' && (!sendAt || new Date(sendAt).getTime() < Date.now());
  const blocked = !preflight || preflight.blocking.length > 0 || blockingForm.length > 0 || dirty;

  return (
    <div className="stack">
      {dialog}
      <Card title="Summary">
        <dl className="kv">
          <dt>Name</dt><dd>{form.name || '—'}</dd>
          <dt>Template</dt><dd>{tpl ?? (form.templateId || '—')}</dd>
          <dt>Subject</dt><dd>{form.subject || '—'}</dd>
          <dt>Preheader</dt><dd>{form.preheader || '—'}</dd>
          <dt>From</dt><dd>{form.fromName || '—'} &lt;{form.fromEmail || 'brand default'}&gt;</dd>
          <dt>Audience</dt><dd>{audienceSummary({ include: form.include, exclude: form.exclude }, lists, segments)}</dd>
          <dt>Smart sending</dt><dd>{form.smartSendingHours === '' ? 'Brand default' : form.smartSendingHours === 0 ? 'Off' : `${form.smartSendingHours}h`}</dd>
          <dt>Holdout</dt><dd>{form.holdoutPercent ? `${form.holdoutPercent}%` : 'None — incrementality won’t be measurable'}</dd>
        </dl>
        {blockingForm.length > 0 && <div className="stack-sm mt-4">{blockingForm.map((e) => <Alert key={e} tone="danger">{e}</Alert>)}</div>}
      </Card>

      {(campaign?.status === 'draft' || !campaign) && (
        <Card title="Preflight" actions={<Button onClick={() => void run.run()} loading={run.pending} disabled={blockingForm.includes('Name is required')}>{dirty ? 'Save & run preflight' : 'Re-run preflight'}</Button>}>
          <div className="stack">
            <ErrorBanner error={run.error} title="Preflight failed" />
            <LiveRegion>{preflight && !run.pending ? `Preflight: ${preflight.blocking.length} blocking, ${preflight.warnings.length} warnings, ${fmtInt(preflight.estimatedSends)} estimated sends` : ''}</LiveRegion>
            {run.pending && !preflight ? <SkeletonRows rows={4} label="Running preflight" /> : preflight ? <PreflightResult p={preflight} /> : <p className="subtle">Preflight checks authentication, consent, suppression, content and volume before anything is sent.</p>}
            {dirty && preflight && <Alert tone="warn">You have unsaved changes; re-run preflight after saving.</Alert>}
          </div>
        </Card>
      )}

      {id && <TestSend brandId={brandId} campaignId={id} />}

      {campaign?.status === 'draft' && (
        <Card title="Schedule">
          <div className="stack">
            <SegControl label="When to send" value={when} onChange={setWhen} options={[{ value: 'now', label: 'Send now' }, { value: 'later', label: 'Schedule for later' }]} />
            {when === 'later' && <TextField label="Send at (your local time)" type="datetime-local" value={sendAt} onChange={(e) => setSendAt(e.target.value)} error={sendAt && laterInvalid ? 'Pick a time in the future' : null} />}
            <ErrorBanner error={schedule.error} title="Could not schedule" />
            <div className="row">
              <Button variant="primary" loading={schedule.pending} disabled={blocked || laterInvalid} onClick={() => ask({ title: when === 'now' ? `Send “${form.name}” now?` : `Schedule “${form.name}”?`, body: when === 'now' ? `About ${fmtInt(preflight?.estimatedSends)} profiles will receive it. Suppression and consent are re-checked for every recipient at send time.` : `It will send at ${new Date(sendAt).toLocaleString()} to about ${fmtInt(preflight?.estimatedSends)} profiles.`, confirmLabel: when === 'now' ? 'Send now' : 'Schedule' }, () => void schedule.run())}>
                {when === 'now' ? 'Send now' : 'Schedule'}
              </Button>
              {blocked && <span className="subtle">{!preflight ? 'Run preflight first.' : dirty ? 'Save and re-run preflight first.' : 'Resolve blocking issues first.'}</span>}
            </div>
          </div>
        </Card>
      )}
      <LiveRegion>
        {scheduled && (scheduled.status === 'pending_approval'
          ? <Alert tone="warn" title="Awaiting approval">Awaiting approval by a human with send permission. Nothing is sent until someone approves it.</Alert>
          : <Alert tone="ok" title="Scheduled">Status: {scheduled.status}{scheduled.sendAt ? ` · ${fmtDateTime(scheduled.sendAt)}` : ''}</Alert>)}
      </LiveRegion>
    </div>
  );
}

function TestSend({ brandId, campaignId }: { brandId: string; campaignId: string }) {
  const [emails, setEmails] = useState('');
  const [done, setDone] = useState('');
  const list = emails.split(/[,\s]+/).map((e) => e.trim()).filter(Boolean);
  const err = list.length > 5 ? 'At most 5 addresses' : null;
  const send = useMutation(async () => { await api.post(bp(brandId, `/campaigns/${campaignId}/test-send`), { emails: list }); setDone(`Test sent to ${list.join(', ')}`); });
  return (
    <Card title="Test send">
      <form className="stack" onSubmit={(e) => { e.preventDefault(); setDone(''); void send.run(); }}>
        <TextField label="Send a test to" value={emails} onChange={(e) => setEmails(e.target.value)} placeholder="you@brand.com, teammate@brand.com" error={err}
          hint="Up to 5 addresses, comma-separated. Only org members’ addresses or your verified test list are allowed." />
        <ErrorBanner error={send.error} title="Test send failed" />
        <LiveRegion>{done}</LiveRegion>
        <div><Button type="submit" loading={send.pending} disabled={list.length === 0 || !!err}>Send test</Button></div>
      </form>
    </Card>
  );
}

export function StatusActions({ campaign, brandId, canApprove, onChange }: { campaign: Campaign; brandId: string; canApprove: boolean; onChange: (c: Campaign) => void }) {
  const { ask, dialog } = useConfirm();
  const [lastAction, setLastAction] = useState<string | null>(null);
  const act = useMutation(async (action: 'approve' | 'pause' | 'resume' | 'cancel') => {
    setLastAction(action);
    const c = await api.post<Campaign>(bp(brandId, `/campaigns/${campaign.id}/${action}`));
    onChange(c && c.id ? c : { ...campaign, status: action === 'approve' ? 'scheduled' : action === 'pause' ? 'paused' : action === 'resume' ? 'sending' : 'cancelled' });
    return c;
  });
  const s = campaign.status;
  return (
    <div className="stack-sm">
      {dialog}
      {s === 'pending_approval' && (
        <Alert tone="warn" title="Awaiting approval"
          actions={canApprove ? <Button variant="primary" loading={act.pending} onClick={() => ask({ title: 'Approve and schedule this campaign?', body: 'Real recipients will receive it.', confirmLabel: 'Approve & schedule' }, () => void act.run('approve'))}>Approve &amp; schedule</Button> : undefined}>
          This campaign was scheduled by an API key or agent without send permission. A human with send permission must approve it.
          {!canApprove && ' You don’t have permission to approve.'}
        </Alert>
      )}
      <div className="row">
        {(s === 'scheduled' || s === 'sending') && <Button loading={act.pending} onClick={() => void act.run('pause')}>Pause</Button>}
        {s === 'paused' && <Button variant="primary" loading={act.pending} onClick={() => void act.run('resume')}>Resume</Button>}
        {['scheduled', 'sending', 'paused', 'pending_approval'].includes(s) && <Button variant="danger" loading={act.pending} onClick={() => ask({ title: 'Cancel this campaign?', body: 'Recipients not yet sent to will not receive it. This cannot be undone.', tone: 'danger', confirmLabel: 'Cancel campaign' }, () => void act.run('cancel'))}>Cancel campaign</Button>}
        <InfoTip>Pausing stops further sends immediately; messages already handed to the mail provider cannot be recalled.</InfoTip>
      </div>
      <ErrorBanner error={act.errorObj instanceof ApiError && act.errorObj.status === 403
        ? (lastAction === 'cancel' || lastAction === 'approve'
          ? `${lastAction === 'cancel' ? 'Cancelling' : 'Approving'} a campaign needs send permission (campaigns:send). Ask a marketer, admin or owner. (${act.error})`
          : `You don’t have permission to do that. (${act.error})`)
        : act.error} title={lastAction ? `Couldn’t ${lastAction} the campaign` : 'Action failed'} />
    </div>
  );
}
