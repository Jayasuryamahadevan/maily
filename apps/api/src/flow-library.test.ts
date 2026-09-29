import { describe, expect, it } from 'vitest';
import { validateFlow } from '@relay/core';
import { renderTemplate, lintEmail } from '@relay/mail';
import { FLOW_LIBRARY } from './flow-library.js';

const UNSUB = 'https://t.example/u/token';
const ADDRESS = '1 Main St, Springfield, IL 62701';

describe('flow library', () => {
  it('has the documented templates with unique ids', () => {
    expect(FLOW_LIBRARY.map((i) => i.id)).toEqual(['welcome-series', 'abandoned-cart', 'browse-abandonment', 'post-purchase', 'win-back', 'sunset']);
  });

  for (const item of FLOW_LIBRARY) {
    describe(item.id, () => {
      it('passes validateFlow', () => {
        expect(() => validateFlow(item.definition)).not.toThrow();
      });

      it('ships every template it references, and nothing extra', () => {
        const refs = new Set(Object.values(item.definition.nodes).flatMap((n) => (n.type === 'send_email' ? [n.templateId] : [])));
        expect(new Set(item.templates.map((t) => t.id))).toEqual(refs);
      });

      it('templates render cleanly and pass the compliance lint', async () => {
        for (const t of item.templates) {
          const r = await renderTemplate(t, {
            profile: { first_name: 'Jane', email: 'jane@example.com' },
            brand: { name: 'Acme', postal_address: ADDRESS },
            event: { recoveryUrl: 'https://shop.example/cart', url: 'https://shop.example/p' },
            unsubscribe_url: UNSUB, preferences_url: UNSUB, view_in_browser_url: '#',
          }, { strict: true });
          expect(r.warnings, t.id).toEqual([]);
          expect(lintEmail(r.html, { requireUnsubscribe: true, postalAddress: ADDRESS, unsubscribeUrl: UNSUB }), t.id).toEqual([]);
        }
      });

      it('renders without event links (absent, or stripped at ingestion) and never emits an empty href', async () => {
        for (const t of item.templates) {
          const r = await renderTemplate(t, {
            profile: { first_name: 'Jane', email: 'jane@example.com' },
            brand: { name: 'Acme', postal_address: ADDRESS },
            event: {}, unsubscribe_url: UNSUB, preferences_url: UNSUB, view_in_browser_url: '#',
          });
          expect(r.html, t.id).not.toMatch(/href=""/);
          expect(lintEmail(r.html, { requireUnsubscribe: true, postalAddress: ADDRESS, unsubscribeUrl: UNSUB }), t.id).toEqual([]);
          if (t.source.includes('{% else %}')) expect(r.html, t.id).toMatch(/our store/);
        }
      });
    });
  }
});
