import { randomUUID } from 'node:crypto';
import { composeMessage } from '@relay/mail';
import type { Ctx } from './context.js';

/** Relay's own transactional mail (login links, alerts) — not tenant mail, no tracking. */
export async function sendPlatformEmail(ctx: Ctx, p: { to: string; subject: string; text: string; html?: string }) {
  const id = randomUUID();
  const domain = ctx.cfg.platformFrom.split('@')[1] ?? 'relay.localhost';
  const { raw } = await composeMessage({
    from: { name: 'Relay', email: ctx.cfg.platformFrom }, to: p.to, subject: p.subject,
    text: p.text, html: p.html ?? `<pre style="font-family:system-ui,sans-serif;white-space:pre-wrap">${p.text.replace(/</g, '&lt;')}</pre>`,
    messageId: `<${id}@${domain}>`, relayMessageId: id,
  });
  await ctx.mail.send({ raw, from: ctx.cfg.platformFrom, to: p.to, relayMessageId: id, brandId: 'platform', tags: { kind: 'platform' } });
}
