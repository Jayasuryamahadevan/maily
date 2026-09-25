---
name: relay-campaign-review
description: Use before requesting that any Relay campaign be sent or scheduled, when the user asks to "send", "launch" or "schedule" a campaign, or when they ask for a campaign review or QA. Runs the pre-send compliance and quality checklist (consent, suppression, postal address, unsubscribe, honest subject per CAN-SPAM, holdout, smart sending) using campaign_preflight and render_template before calling request_campaign_send.
---

# Relay campaign review

Never call `request_campaign_send` until every item below has been checked and the user has explicitly
confirmed. With default agent keys, the request becomes `pending_approval`, and a human must still approve it in Relay. Tell the user this.

## Gather

1. Call `list_campaigns` or `create_campaign_draft` to get the campaign. Note `templateId`, `subject`, `audience`, `smartSendingHours` and `holdoutPercent`.
2. Call `campaign_preflight`. It gives audience size, suppressed, not subscribed, estimated sends, **blocking** issues and warnings.
3. Call `render_template` with the `templateId`, `subject` and a real `profileId` (from `search_profiles`), so personalisation renders. Read the warnings.
4. Optionally, call `list_segments` and `preview_segment` to confirm who is included and who is excluded.

## Checklist

| # | Check | Pass when |
|---|---|---|
| 1 | **Blocking issues** | `blocking` is empty. Fix them (domain, brand review, content); do not try to work around them. |
| 2 | **Consent** | The audience is subscribed profiles. `notSubscribed` is excluded automatically, but a large share means the audience choice is wrong. |
| 3 | **Suppression** | Suppressed profiles are excluded automatically. Never suggest removing suppressions to grow the audience. |
| 4 | **Unsubscribe** | The template contains `{{ unsubscribe_url }}` as a visible link. Relay also adds the RFC 8058 one-click header. |
| 5 | **Postal address** | The brand's physical postal address is in the footer (CAN-SPAM). |
| 6 | **Subject honesty** | The subject and preheader accurately reflect the content. No fake "Re:" or "Fwd:", false urgency, or misleading claims (CAN-SPAM). The From name identifies the brand. |
| 7 | **Content quality** | No render warnings: not image-only, HTML under 102 KB (Gmail clipping), dark-mode safe, personalisation fallbacks (`default:`) present. |
| 8 | **Audience fit** | Engaged segments (human clicks or orders in the last 90-180 days) rather than "everyone". Recent purchasers are excluded when the message is a promotion. |
| 9 | **Smart sending** | On (brand default or ≥ 16h) unless the message is genuinely time-critical. |
| 10 | **Holdout** | `holdoutPercent` of 5-10 for revenue campaigns, so lift can be measured. Mention the trade-off. |
| 11 | **Timing** | `sendAt` is in the brand's audience time zone. Quiet hours are respected, because Relay defers rather than breaks them. |
| 12 | **Deliverability** | `deliverability_status` is not `paused`, `throttled` or `under_review`. If the brand is warming up, the estimated sends fit the daily cap. |

## Report and request

Present a short table of the 12 checks (pass, warn or fail), the estimated sends, and the rendered subject.

- If anything fails, stop and propose fixes.
- If the user then confirms, call `request_campaign_send` with `confirm: true`, and relay the result exactly:
  - `pending_approval`: a human must approve it in the Relay UI.
  - `scheduled`: it is scheduled for the given time.

Never retry the send with different parameters to get around a refusal.
