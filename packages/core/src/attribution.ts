/**
 * Attribution: links an order to at most one message touch, as an auditable ledger entry.
 * Default model is deliberately conservative — human clicks only, 3-day window — because
 * open-based, 5-day windows are the main cause of email revenue that disagrees with GA4/Shopify.
 */

export interface AttributionModel {
  touch: 'click' | 'click_or_human_open';
  windowHours: number;
}

export const DEFAULT_ATTRIBUTION: AttributionModel = { touch: 'click', windowHours: 72 };

export interface Touch {
  messageId: string;
  kind: 'click' | 'open';
  at: Date;
  machine: boolean;
  /** Profile was in a holdout for this message's flow/campaign (no message sent). */
}

export interface AttributionResult {
  messageId: string | null;
  touch: Touch | null;
  reason: string;
}

/** Last qualifying touch before the order, inside the window. */
export function attribute(orderAt: Date, touches: Touch[], m: AttributionModel = DEFAULT_ATTRIBUTION): AttributionResult {
  const windowStart = orderAt.getTime() - m.windowHours * 3_600_000;
  const eligible = touches
    .filter((t) => !t.machine)
    .filter((t) => (m.touch === 'click' ? t.kind === 'click' : true))
    .filter((t) => t.at.getTime() <= orderAt.getTime() && t.at.getTime() >= windowStart)
    .sort((a, b) => b.at.getTime() - a.at.getTime());
  const best = eligible[0];
  if (!best) {
    const hadMachine = touches.some((t) => t.machine);
    return { messageId: null, touch: null, reason: hadMachine ? 'only machine/bot touches in window' : 'no touch in window' };
  }
  return { messageId: best.messageId, touch: best, reason: `last human ${best.kind} within ${m.windowHours}h` };
}

/**
 * Incrementality from a holdout: lift = conversion(treated) − conversion(holdout).
 * Returns null when either group is too small to say anything.
 */
export function holdoutLift(treated: { n: number; converted: number }, holdout: { n: number; converted: number }, minN = 100) {
  if (treated.n < minN || holdout.n < minN) return null;
  const pt = treated.converted / treated.n;
  const ph = holdout.converted / holdout.n;
  // Two-proportion z-test for significance.
  const p = (treated.converted + holdout.converted) / (treated.n + holdout.n);
  const se = Math.sqrt(p * (1 - p) * (1 / treated.n + 1 / holdout.n));
  const z = se > 0 ? (pt - ph) / se : 0;
  return { treatedRate: pt, holdoutRate: ph, absoluteLift: pt - ph, relativeLift: ph > 0 ? (pt - ph) / ph : null, z, significant: Math.abs(z) >= 1.96 };
}
