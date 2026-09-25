// Relay web pixel (strict sandbox). Not part of the root typecheck: depends on
// @shopify/web-pixels-extension, installed only inside the Shopify CLI app.
import { register } from '@shopify/web-pixels-extension';

type Metric = 'Viewed Product' | 'Added to Cart' | 'Started Checkout' | 'Active on Site';

interface Money {
  amount?: number;
  currencyCode?: string;
}

// Loose structural types: the SDK's event types vary by version and we only read a few fields.
interface Variant {
  id?: string;
  title?: string;
  sku?: string | null;
  price?: Money;
  image?: { src?: string | null } | null;
  product?: { id?: string; title?: string; vendor?: string; type?: string | null; url?: string | null };
}
interface CheckoutLine {
  title?: string;
  quantity?: number;
  variant?: Variant | null;
}
interface Checkout {
  token?: string | null;
  email?: string | null;
  currencyCode?: string;
  totalPrice?: Money;
  lineItems?: CheckoutLine[];
  order?: { id?: string } | null;
}
interface PixelEvent {
  id: string;
  name: string;
  clientId: string;
  timestamp: string;
  data?: Record<string, unknown>;
  context?: { document?: { location?: { href?: string }; referrer?: string; title?: string } };
}

register(({ analytics, settings, init, customerPrivacy }) => {
  const pk = String(settings.publicKey ?? '');
  const endpoint = String(settings.endpoint ?? '').replace(/\/+$/, '');
  if (!pk || !endpoint) return;

  // Shopify already withholds the pixel without consent for the purposes declared in
  // shopify.extension.toml; we still track live changes (visitor can revoke mid-session).
  let allowed = init.customerPrivacy?.marketingAllowed !== false && init.customerPrivacy?.analyticsProcessingAllowed !== false;
  customerPrivacy?.subscribe?.('visitorConsentCollected', (e: { customerPrivacy: { marketingAllowed: boolean; analyticsProcessingAllowed: boolean } }) => {
    allowed = e.customerPrivacy.marketingAllowed && e.customerPrivacy.analyticsProcessingAllowed;
  });

  // Logged-in customer email (Level 2 protected data; undefined if not approved or not logged in).
  let knownEmail: string | undefined = (init.data?.customer as { email?: string | null } | null | undefined)?.email ?? undefined;

  function send(metric: Metric, event: PixelEvent, properties: Record<string, unknown>, email?: string | null): void {
    if (!allowed) return;
    const e = email ?? knownEmail;
    const body = {
      pk,
      metric,
      ...(e ? { email: e } : {}),
      anonymousId: event.clientId,
      // eventId lets the API dedupe retries/duplicate subscriptions.
      properties: { ...properties, eventId: event.id, pixelEvent: event.name, url: event.context?.document?.location?.href },
      occurredAt: event.timestamp,
    };
    // text/plain keeps this a CORS "simple request": no preflight, which keepalive
    // requests historically could not do. The API parses the body as JSON regardless.
    void fetch(`${endpoint}/v1/track`, {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify(body),
    }).catch(() => undefined);
  }

  function variantProps(v: Variant | null | undefined): Record<string, unknown> {
    return {
      productId: v?.product?.id ?? null,
      variantId: v?.id ?? null,
      title: v?.product?.title ?? v?.title ?? null,
      variantTitle: v?.title ?? null,
      sku: v?.sku ?? null,
      price: v?.price?.amount ?? null,
      currency: v?.price?.currencyCode ?? null,
      imageUrl: v?.image?.src ?? null,
      productUrl: v?.product?.url ?? null,
      vendor: v?.product?.vendor ?? null,
    };
  }

  function checkoutProps(c: Checkout | undefined): Record<string, unknown> {
    return {
      checkoutToken: c?.token ?? null,
      total: c?.totalPrice?.amount ?? null,
      currency: c?.totalPrice?.currencyCode ?? c?.currencyCode ?? null,
      items: (c?.lineItems ?? []).map((li) => ({ ...variantProps(li.variant), quantity: li.quantity ?? 1 })),
    };
  }

  analytics.subscribe('page_viewed', (event: PixelEvent) => {
    send('Active on Site', event, { title: event.context?.document?.title, referrer: event.context?.document?.referrer });
  });

  analytics.subscribe('product_viewed', (event: PixelEvent) => {
    send('Viewed Product', event, variantProps(event.data?.productVariant as Variant | undefined));
  });

  analytics.subscribe('product_added_to_cart', (event: PixelEvent) => {
    const line = event.data?.cartLine as { merchandise?: Variant; quantity?: number; cost?: { totalAmount?: Money } } | undefined;
    send('Added to Cart', event, {
      ...variantProps(line?.merchandise),
      quantity: line?.quantity ?? 1,
      lineTotal: line?.cost?.totalAmount?.amount ?? null,
    });
  });

  analytics.subscribe('checkout_started', (event: PixelEvent) => {
    const c = event.data?.checkout as Checkout | undefined;
    if (c?.email) knownEmail = c.email;
    // Same checkoutToken as the checkouts/create webhook: the API should merge, not double count.
    send('Started Checkout', event, checkoutProps(c), c?.email);
  });

  analytics.subscribe('checkout_completed', (event: PixelEvent) => {
    // Identity only: Placed Order comes from the orders/create webhook (authoritative,
    // correctable). Here we just stitch the anonymous clientId to the buyer's email.
    const c = event.data?.checkout as Checkout | undefined;
    if (!c?.email) return;
    send('Active on Site', event, { identify: true, checkoutToken: c.token ?? null, orderId: c.order?.id ?? null }, c.email);
  });
});
