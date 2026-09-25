/** Canonical metric (event) names. Shopify and Relay-internal events map onto these. */
export const METRICS = {
  // Commerce (Shopify or API)
  placedOrder: 'Placed Order',
  orderedProduct: 'Ordered Product',
  refundedOrder: 'Refunded Order',
  fulfilledOrder: 'Fulfilled Order',
  startedCheckout: 'Started Checkout',
  addedToCart: 'Added to Cart',
  viewedProduct: 'Viewed Product',
  activeOnSite: 'Active on Site',
  // Relay messaging lifecycle (written by the worker)
  receivedEmail: 'Received Email',
  openedEmail: 'Opened Email',
  clickedEmail: 'Clicked Email',
  bouncedEmail: 'Bounced Email',
  markedSpam: 'Marked Email as Spam',
  unsubscribed: 'Unsubscribed',
  subscribed: 'Subscribed',
} as const;

export type MetricName = (typeof METRICS)[keyof typeof METRICS];
