/**
 * Billing meter. The billable unit is a *profile actually messaged* in a calendar month —
 * never stored, suppressed, unsubscribed or bot-created profiles. This is the direct fix for
 * the most common complaint about incumbent ESP pricing.
 */

export interface PlanTier { upTo: number | null; monthlyPriceCents: number; name: string }

/** Placeholder price book; real prices are a business decision (see docs/ARCHITECTURE.md §13). */
export const DEFAULT_TIERS: PlanTier[] = [
  { name: 'Starter', upTo: 1_000, monthlyPriceCents: 0 },
  { name: 'Growth 5k', upTo: 5_000, monthlyPriceCents: 3_000 },
  { name: 'Growth 15k', upTo: 15_000, monthlyPriceCents: 7_500 },
  { name: 'Scale 50k', upTo: 50_000, monthlyPriceCents: 20_000 },
  { name: 'Scale 150k', upTo: 150_000, monthlyPriceCents: 45_000 },
  { name: 'Enterprise', upTo: null, monthlyPriceCents: 0 },
];

export function tierFor(messagedProfiles: number, tiers = DEFAULT_TIERS): PlanTier {
  return tiers.find((t) => t.upTo === null || messagedProfiles <= t.upTo)!;
}

/**
 * Linear month-end projection from month-to-date unique messaged profiles.
 * Deliberately simple and shown with its inputs, so a customer can check it by hand.
 */
export function forecastMonth(now: Date, messagedSoFar: number, tiers = DEFAULT_TIERS) {
  const y = now.getUTCFullYear(), mo = now.getUTCMonth();
  const daysInMonth = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
  const elapsed = Math.max(1, now.getUTCDate() - 1 + now.getUTCHours() / 24);
  // Unique counts grow sub-linearly (repeat recipients); linear is an upper bound.
  const projected = Math.round((messagedSoFar / elapsed) * daysInMonth);
  const current = tierFor(messagedSoFar, tiers);
  const projectedTier = tierFor(projected, tiers);
  return {
    method: 'linear upper bound: messaged_so_far / days_elapsed × days_in_month',
    messagedSoFar, daysElapsed: Number(elapsed.toFixed(2)), daysInMonth, projected,
    currentTier: current, projectedTier, willChangeTier: current.name !== projectedTier.name,
  };
}
