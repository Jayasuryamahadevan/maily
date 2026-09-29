'use client';
import { useState } from 'react';
import Link from 'next/link';
import { Button } from '@/components/ui/Button';
import { Alert } from '@/components/ui/Feedback';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { api, ApiError, bp } from '@/lib/api';
import { useToast } from '@/lib/toast';
import type { FlowNode, FlowRefreshResult, FlowTemplateContent } from '@/lib/types';

/**
 * Live/paused flows send the template versions pinned when they were activated. When a template
 * has been edited since, this explains that live email still uses the pinned content and offers
 * the approval-level "Use latest content" action (POST /flows/:id/refresh-content, flows:activate).
 */
export function FlowContentCard({ brandId, flowId, content, nodes, templateName, canActivate, onRefreshed }: {
  brandId: string; flowId: string; content: FlowTemplateContent | undefined; nodes: Record<string, FlowNode>;
  templateName: (id: string) => string; canActivate: boolean; onRefreshed: (r: FlowRefreshResult) => void;
}) {
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  if (!content || !content.pinned || !content.stale) return null;
  const stale = content.nodes.filter((n) => n.stale);
  const label = (nodeId: string) => {
    const n = nodes[nodeId];
    return n?.type === 'send_email' && n.subject ? `“${n.subject}”` : nodeId;
  };

  const refresh = async () => {
    try {
      const r = await api.post<FlowRefreshResult>(bp(brandId, `/flows/${flowId}/refresh-content`));
      onRefreshed(r);
      toast(r.refreshed ? `Flow now sends the latest content (v${r.version ?? '?'}). Runs already in progress keep their content.` : 'Nothing to update: the flow already uses the latest content.', r.refreshed ? 'ok' : 'info');
    } catch (e) {
      if (e instanceof ApiError && e.status === 403) {
        throw new Error('Updating what a live flow sends needs approval-level permission (flows:activate). Ask an admin or owner to do it.', { cause: e });
      }
      throw e;
    }
  };

  return (
    <>
      <Alert tone="warn" title="Newer email content isn’t live yet"
        actions={canActivate ? <Button size="sm" variant="primary" onClick={() => setOpen(true)}>Use latest content</Button> : undefined}>
        <p>This flow is sending the template versions that were pinned when it went live (flow v{content.flowVersion}). {stale.length === 1 ? 'One template has' : `${stale.length} templates have`} been edited since — people entering the flow still get the pinned version.</p>
        <ul className="list-disc mt-2">
          {stale.map((n) => (
            <li key={n.nodeId}>
              Step {label(n.nodeId)} · <Link href={`/b/${brandId}/templates/${n.templateId}`}>{templateName(n.templateId)}</Link>: sending <strong>v{n.pinnedVersion}</strong>, latest is <strong>v{n.latestVersion}</strong>
            </li>
          ))}
        </ul>
        {!canActivate && <p className="subtle mt-2">Adopting new content needs approval-level permission (flows:activate). Ask an admin or owner.</p>}
      </Alert>
      <ConfirmDialog open={open} onClose={() => setOpen(false)} title="Use the latest template content?" confirmLabel="Use latest content" onConfirm={refresh}>
        <p>The flow will start sending the latest version of {stale.length === 1 ? 'this template' : `these ${stale.length} templates`} to everyone who reaches {stale.length === 1 ? 'that step' : 'those steps'} from now on. This creates a new flow version.</p>
        <p className="muted">People already part-way through the flow finish with the content they started with. Preview the templates first if you haven’t.</p>
      </ConfirmDialog>
    </>
  );
}
