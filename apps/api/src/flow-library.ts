/**
 * Built-in flow library. Each item is in the portable export format (definition + templates),
 * so "use template" goes through the same import path as a user's own exported flow.
 *
 * Template ids here are placeholders (`lib-*`); import creates real templates and remaps them.
 * Every definition must pass `validateFlow` and every template must pass `lintEmail` — enforced
 * by flow-library.test.ts.
 */
import type { FlowDefinition } from '@relay/core';

export interface LibraryTemplate { id: string; name: string; format: 'mjml'; source: string; textSource: string | null }
export interface FlowLibraryItem {
  id: string;
  name: string;
  description: string;
  tags: string[];
  /** What the marketer must do before activating (e.g. pick a list). Shown in the UI. */
  requires: string[];
  definition: FlowDefinition;
  templates: LibraryTemplate[];
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Starter MJML: plain, text-first, with the CAN-SPAM footer (unsubscribe + postal address) built in. */
interface Cta {
  label: string;
  href: string;
  /** Render the button only when this variable is present (event links may be absent or stripped). */
  ifVar?: string;
  /** Shown instead of the button when `ifVar` is absent, so the email still reads naturally. */
  fallback?: string;
}

function mjml(heading: string, paragraphs: string[], cta?: Cta): string {
  const btn = cta ? `<mj-button href="${cta.href}" background-color="#111827" color="#ffffff" border-radius="6px">${esc(cta.label)}</mj-button>` : '';
  const button = !cta ? ''
    : !cta.ifVar ? btn
      : `{% if ${cta.ifVar} %}${btn}${cta.fallback ? `{% else %}<mj-text>${cta.fallback}</mj-text>` : ''}{% endif %}`;
  return `<mjml>
  <mj-head>
    <mj-raw><meta name="color-scheme" content="light only"></mj-raw>
    <mj-attributes><mj-all font-family="Helvetica, Arial, sans-serif" /><mj-text font-size="16px" line-height="1.5" color="#111827" /></mj-attributes>
  </mj-head>
  <mj-body background-color="#ffffff">
    <mj-section>
      <mj-column>
        <mj-text font-size="22px" font-weight="700">${heading}</mj-text>
${paragraphs.map((p) => `        <mj-text>${p}</mj-text>`).join('\n')}
        ${button}
      </mj-column>
    </mj-section>
    <mj-section>
      <mj-column>
        <mj-divider border-width="1px" border-color="#e5e7eb" />
        <mj-text font-size="12px" color="#6b7280">You are receiving this because you subscribed to {{ brand.name }}.<br />{{ brand.postal_address }}<br /><a href="{{ unsubscribe_url }}" style="color:#6b7280">Unsubscribe</a> · <a href="{{ preferences_url }}" style="color:#6b7280">Email preferences</a></mj-text>
      </mj-column>
    </mj-section>
  </mj-body>
</mjml>`;
}

const tpl = (id: string, name: string, heading: string, paragraphs: string[], cta?: Cta): LibraryTemplate =>
  ({ id, name, format: 'mjml', source: mjml(heading, paragraphs, cta), textSource: null });

const HI = 'Hi {{ profile.first_name | default: "there" }},';
const CART_FALLBACK = 'Your items are saved in your cart on our store. Questions? Just reply to this email.';

export const FLOW_LIBRARY: FlowLibraryItem[] = [
  {
    id: 'welcome-series',
    name: 'Welcome series',
    description: 'Three emails over a week for new subscribers: a welcome, your story, and a nudge to shop. Runs once per person.',
    tags: ['list growth'],
    requires: ['Choose the signup list that starts this flow (Trigger).'],
    definition: {
      trigger: { type: 'list_joined', listId: '' },
      entry: 'welcome',
      nodes: {
        welcome: { type: 'send_email', templateId: 'lib-welcome-1', subject: 'Welcome to {{ brand.name }}', next: 'wait1' },
        wait1: { type: 'delay', duration: { amount: 2, unit: 'days' }, next: 'story' },
        story: { type: 'send_email', templateId: 'lib-welcome-2', subject: 'Why we started {{ brand.name }}', next: 'wait2' },
        wait2: { type: 'delay', duration: { amount: 3, unit: 'days' }, next: 'bought' },
        bought: { type: 'condition', condition: { all: [{ type: 'event', metric: 'Placed Order', op: 'at_least', count: 1, withinDays: 7 }] }, yes: null, no: 'shop' },
        shop: { type: 'send_email', templateId: 'lib-welcome-3', subject: 'Our most-loved picks', next: null },
      },
      reentry: { mode: 'once' },
    },
    templates: [
      tpl('lib-welcome-1', 'Welcome 1 — hello', 'Welcome to {{ brand.name }}', [HI, 'Thanks for joining us. Expect a few emails a month — new arrivals, restocks and the occasional story from behind the scenes. No spam, ever.']),
      tpl('lib-welcome-2', 'Welcome 2 — our story', 'Why we started', [HI, 'Every brand has a reason to exist. Tell yours here: what you make, how you make it, and who it is for.']),
      tpl('lib-welcome-3', 'Welcome 3 — best sellers', 'Our most-loved picks', [HI, 'Not sure where to start? These are the products our customers come back for again and again.']),
    ],
  },
  {
    id: 'abandoned-cart',
    name: 'Abandoned cart',
    description: 'Recover checkouts: a reminder 4 hours after “Started Checkout” and a second a day later. Ends the moment they order. 10% holdout measures true lift.',
    tags: ['revenue'],
    requires: [],
    definition: {
      trigger: { type: 'event', metric: 'Started Checkout' },
      entry: 'wait1',
      nodes: {
        wait1: { type: 'delay', duration: { amount: 4, unit: 'hours' }, next: 'email1' },
        email1: { type: 'send_email', templateId: 'lib-cart-1', subject: 'You left something behind', smartSendingHours: 0, next: 'wait2' },
        wait2: { type: 'delay', duration: { amount: 1, unit: 'days' }, next: 'email2' },
        email2: { type: 'send_email', templateId: 'lib-cart-2', subject: 'Your cart is still waiting', next: null },
      },
      exitOn: [{ metric: 'Placed Order' }],
      reentry: { mode: 'window', windowHours: 168 },
      holdoutPercent: 10,
    },
    templates: [
      tpl('lib-cart-1', 'Abandoned cart 1', 'Still thinking it over?', [HI, 'You left a few things in your cart. We saved them for you.'],
        // recoveryUrl comes from Shopify's verified checkout webhook; browser-sent links to other hosts are stripped at ingestion.
        { label: 'Return to your cart', href: '{{ event.recoveryUrl }}', ifVar: 'event.recoveryUrl', fallback: CART_FALLBACK }),
      tpl('lib-cart-2', 'Abandoned cart 2', 'Your cart is still waiting', [HI, 'Just a reminder — your items are still in your cart, but we can’t hold them forever.'],
        { label: 'Complete your order', href: '{{ event.recoveryUrl }}', ifVar: 'event.recoveryUrl', fallback: CART_FALLBACK }),
    ],
  },
  {
    id: 'browse-abandonment',
    name: 'Browse abandonment',
    description: 'One gentle follow-up 2 hours after someone views a product without starting checkout. At most once every 3 days per person.',
    tags: ['revenue'],
    requires: [],
    definition: {
      trigger: { type: 'event', metric: 'Viewed Product' },
      entry: 'wait',
      nodes: {
        wait: { type: 'delay', duration: { amount: 2, unit: 'hours' }, next: 'check' },
        check: { type: 'condition', condition: { all: [{ type: 'event', metric: 'Started Checkout', op: 'none', withinDays: 1 }] }, yes: 'email', no: null },
        email: { type: 'send_email', templateId: 'lib-browse-1', subject: 'Still have your eye on it?', next: null },
      },
      exitOn: [{ metric: 'Started Checkout' }, { metric: 'Placed Order' }],
      reentry: { mode: 'window', windowHours: 72 },
    },
    templates: [
      tpl('lib-browse-1', 'Browse abandonment', 'Still have your eye on it?', [HI, 'We noticed you were looking around. If you have questions about sizing, materials or shipping, just reply — a real person reads every email.'],
        { label: 'Take another look', href: '{{ event.url }}', ifVar: 'event.url', fallback: 'Head back to our store any time to take another look.' }),
    ],
  },
  {
    id: 'post-purchase',
    name: 'Post-purchase',
    description: 'A thank-you after every order, then a review request two weeks later.',
    tags: ['retention'],
    requires: [],
    definition: {
      trigger: { type: 'event', metric: 'Placed Order' },
      entry: 'wait1',
      nodes: {
        wait1: { type: 'delay', duration: { amount: 1, unit: 'hours' }, next: 'thanks' },
        thanks: { type: 'send_email', templateId: 'lib-post-1', subject: 'Thank you for your order', smartSendingHours: 0, next: 'wait2' },
        wait2: { type: 'delay', duration: { amount: 14, unit: 'days' }, next: 'review' },
        review: { type: 'send_email', templateId: 'lib-post-2', subject: 'How are you liking it?', next: null },
      },
      reentry: { mode: 'window', windowHours: 24 },
    },
    templates: [
      tpl('lib-post-1', 'Post-purchase — thank you', 'Thank you!', [HI, 'Your order is in. We will email you as soon as it ships. Thanks for supporting {{ brand.name }}.']),
      tpl('lib-post-2', 'Post-purchase — review request', 'How are you liking it?', [HI, 'It has been a couple of weeks — we would love to hear what you think. Just reply to this email with your honest review.']),
    ],
  },
  {
    id: 'win-back',
    name: 'Win-back',
    description: 'Re-engage customers who haven’t ordered in 60 days, with a second touch two weeks later. Any new order ends the run and starts the clock again.',
    tags: ['retention'],
    requires: [],
    definition: {
      trigger: { type: 'event', metric: 'Placed Order' },
      entry: 'wait1',
      nodes: {
        wait1: { type: 'delay', duration: { amount: 60, unit: 'days' }, next: 'email1' },
        email1: { type: 'send_email', templateId: 'lib-winback-1', subject: 'We miss you', next: 'wait2' },
        wait2: { type: 'delay', duration: { amount: 14, unit: 'days' }, next: 'email2' },
        email2: { type: 'send_email', templateId: 'lib-winback-2', subject: 'Still there? Here’s what’s new', next: null },
      },
      // A new order exits this run; its own Placed Order trigger starts a fresh 60-day timer.
      exitOn: [{ metric: 'Placed Order' }],
      reentry: { mode: 'window', windowHours: 24 },
    },
    templates: [
      tpl('lib-winback-1', 'Win-back 1', 'It’s been a while', [HI, 'It has been a couple of months since your last order. Here is what has changed since then — new products, restocks and customer favourites.']),
      tpl('lib-winback-2', 'Win-back 2', 'Still there?', [HI, 'We would love to see you again. If there is anything we could do better, reply and tell us.']),
    ],
  },
  {
    id: 'sunset',
    name: 'Sunset unengaged',
    description: 'Protects deliverability: after 90 days with no human opens or clicks, ask once whether they still want email; if they don’t click within 7 days, tag them `sunset: true` so you can exclude them from sends.',
    tags: ['deliverability'],
    requires: ['Exclude profiles with property “sunset” = true from your campaign audiences after activating.'],
    definition: {
      trigger: { type: 'event', metric: 'Received Email' },
      entry: 'wait',
      nodes: {
        wait: { type: 'delay', duration: { amount: 90, unit: 'days' }, next: 'check' },
        check: {
          type: 'condition',
          condition: { all: [
            { type: 'event', metric: 'Opened Email', op: 'none', withinDays: 90, humanOnly: true },
            { type: 'event', metric: 'Clicked Email', op: 'none', withinDays: 90, humanOnly: true },
          ] },
          yes: 'ask', no: null,
        },
        ask: { type: 'send_email', templateId: 'lib-sunset-1', subject: 'Should we keep emailing you?', smartSendingHours: 0, next: 'waitClick' },
        waitClick: { type: 'wait_for_event', metric: 'Clicked Email', timeout: { amount: 7, unit: 'days' }, onEvent: null, onTimeout: 'tag' },
        tag: { type: 'update_profile', set: { sunset: true }, next: null },
      },
      // One run per quarter at most: Received Email fires on every send.
      reentry: { mode: 'window', windowHours: 2160 },
    },
    templates: [
      tpl('lib-sunset-1', 'Sunset — still interested?', 'Should we keep in touch?', [HI, 'We haven’t heard from you in a while, and we only want to email people who want to hear from us. Click below to stay on the list — otherwise we will stop sending marketing email soon.'],
        { label: 'Yes, keep me subscribed', href: '{{ preferences_url }}' }),
    ],
  },
];
