---
name: relay-flow-builder
description: Use when the user wants to create, change or review a Relay automation flow (welcome series, abandoned cart or checkout, browse abandonment, post-purchase, win-back, sunset), or asks why a flow is set up a certain way. Covers designing flows with the Relay flow DSL through the relay MCP tools, validating and simulating before proposing, and handing drafts to a human for activation.
---

# Relay flow builder

Relay flows are JSON DAGs (`FlowDefinition`). You can **draft** them. Only a human can **activate** them, in the Relay UI. No tool you have can turn a flow on, so never tell the user that a flow is live.

## Before you write anything

1. Read the MCP resource `relay://docs/flow-dsl` and, for conditions, `relay://docs/segment-dsl`. Do not guess field names. The validator rejects unknown fields and operators.
2. Call `flow_library` and start from the closest built-in template.
3. Call `list_flows` to check that a flow with the same trigger does not already exist. Two live abandoned-cart flows would double-send.
4. Call `list_templates` to choose the emails. If one is missing, use `create_template`. It must contain `{{ unsubscribe_url }}` and the brand postal address, and `create_template` reports warnings if either is missing.

## Design rules (defaults unless the user decides otherwise)

| Concern | Default |
|---|---|
| Re-entry | Cart, checkout and browse: `{"mode":"window","windowHours":168}`. Welcome: `{"mode":"once"}`. Post-purchase: `window` of 24-72h. Avoid `"always"`. |
| Exit | Cart, checkout and browse flows **must** have `exitOn: [{"metric":"Placed Order"}]`. Add `wait_for_event` or `condition` checks before later emails as well. |
| Consent | `profileFilter: {"all":[{"type":"profile","field":"email_consent","op":"eq","value":"subscribed"}]}` for marketing flows. It is re-checked before every send. |
| Holdout | `holdoutPercent: 10` (5-10) for revenue flows, so lift can be measured instead of assumed. Explain that held-out profiles get nothing by design. |
| Smart sending | Leave `smartSendingHours` unset (brand default) on most emails. Set `0` only on the first, time-critical email of a cart or welcome flow. |
| Timing | Cart: first email 1-4h after the trigger, then about 24h apart, 2-3 emails at most. Welcome: send immediately, then days apart. |
| Engagement | Branch on human clicks (`Clicked Email`) or orders, not opens. Apple MPP makes opens meaningless, and `humanOnly` defaults to true. |
| Splits | Percentages sum to exactly 100. Use them for real A/B tests with a hypothesis. |

## Mandatory loop before proposing a flow

1. Call `validate_flow` with the definition. Fix every error, and consider every advice item.
2. Call `create_flow_draft`. It is always created as a draft.
3. Call `simulate_flow` for at least two real profiles, found with `search_profiles`:
   - one who should enter and receive the emails, with a synthetic `triggerEvent` (for example a `Started Checkout` with cart items);
   - one who should **not**, for example someone unsubscribed or a recent purchaser.

   Read the path and each send decision. If a simulation surprises you, fix the definition and repeat.
4. Report to the user:
   - the flow id;
   - a node-by-node summary in plain language;
   - the simulation results;
   - any assumptions you made;
   - that a human must review and activate the flow in Relay.

## Never

- Create cycles (the validator rejects them), use `"always"` re-entry on commerce triggers, or drop `exitOn` on cart flows.
- Use deceptive subjects or fake urgency ("Your order failed!"), or send to non-subscribed profiles.
- Call `track_event` to "test" a flow. Real events can trigger live flows and email real people. Use `simulate_flow`.
