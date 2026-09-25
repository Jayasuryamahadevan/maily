---
name: relay-deliverability-doctor
description: Use when the user reports emails going to spam, low open or click rates, bounces, a paused, throttled or under-review Relay brand, a warm-up question, SPF/DKIM/DMARC problems, or a specific person not receiving an email. Diagnoses from Relay evidence (deliverability_status, explain_profile, campaign_report) and recommends only legitimate fixes.
---

# Relay deliverability doctor

Diagnose from evidence, not intuition. Relay records every send, skip and deferral, so always look it up.

## 1. Gather evidence

1. Call `deliverability_status` (use `days` 30, or 7 for a recent spike). It gives send status and reason, breaker state and rates, warm-up progress, daily stats, stats by mailbox provider, enforcement actions and domain status.
2. If one person is affected, call `explain_profile` with their email. Read every failed check. Common results:

   | Result | Meaning |
   |---|---|
   | `suppressed` | They are on the suppression list (hard bounce, complaint or unsubscribe). Do **not** suggest removing it; only fresh consent can. |
   | `not_subscribed` | They never opted in, or they unsubscribed. |
   | `smart_sending` | They got another marketing email within the window. This is working as designed. |
   | `holdout` | They are in the control group. This is working as designed. |
   | `domain_unverified` / `dmarc_missing` | Authentication problem that affects everyone. |
   | Deferred `quiet_hours` / `daily_capacity` | Sent later. This is warm-up or throttling. |
   | Flow entry rejections | Re-entry window, profile filter, or the trigger metric name does not match. Metric names are case-sensitive. |

3. For campaign spikes, call `list_campaigns` and then `campaign_report` on recent sends. Find which audience produced the complaints or bounces.

## 2. Compare against thresholds

| Signal | Healthy | Warning | Critical |
|---|---|---|---|
| Spam complaint rate (Gmail Postmaster / FBL) | < 0.10% | 0.10-0.30% | ≥ 0.30% (Gmail hard limit; mitigation stops) |
| Hard bounce rate | < 2% | 2-5% | ≥ 5% (list-quality problem; Relay pauses at 4%) |
| Relay breaker | `ok` | `throttle` (complaints ≥ 0.08% or bounces ≥ 2%) | `pause` (complaints ≥ 0.2%, bounces ≥ 4%, blocks ≥ 5%) |

Authentication checklist:

- **SPF** passes.
- **DKIM** signs with a key aligned to the From domain.
- **DMARC** record is published (at least `p=none`) and aligned.
- **One-click unsubscribe** (RFC 8058) is present. Relay adds it automatically.

Gmail, Yahoo and Microsoft reject or spam-folder bulk mail that fails any of these.

Warm-up: new domains ramp up daily caps. Mail the most engaged recipients first (recent human clickers and buyers), and never the whole list on day 1.

Human engagement: use human clicks. Machine opens (Apple MPP) and bot clicks are excluded on purpose, so a "low open rate" alone is not evidence of a problem.

## 3. Recommend fixes, ranked by impact

Legitimate levers only:

- **List hygiene.** Sunset segment: no human click or order in 90-180 days. Suppress it, or send one re-permission email first.
- **Consent quality.** Double opt-in for forms. Honest import attestations. Remove lists of unknown origin.
- **Authentication.** Fix the DNS records shown by `deliverability_status` and the domain checks.
- **Volume and cadence.** Respect warm-up. Enable smart sending. Reduce frequency to unengaged segments.
- **Content.** Honest subjects. A visible unsubscribe link. A postal address. Avoid image-only emails and HTML over 102 KB.
- **Targeting.** Send campaigns to engaged segments instead of "all subscribers".

State the numbers behind every recommendation.

## Never recommend

- Buying, renting or scraping lists, or "list cleaning" in order to mail purchased data.
- Rotating or switching domains or IPs to escape a bad reputation, or snowshoeing.
- Hiding or obscuring the unsubscribe link, or making opt-out hard.
- Spam-filter evasion: misspellings, hidden text, image-only content, URL shorteners, misleading From or subject lines.
- Removing suppressions or re-mailing complainers.
- Asking a human to override a breaker pause without first fixing the cause.

Your tools are read-only for deliverability. Resuming a paused brand is a human action in Relay, and it is recorded with a reason.
