# Relay — Architecture and Engineering Specification

**Status:** Proposed architecture; build only after PRD G0 validation passes  
**Version:** 0.1  
**Last updated:** 2026-09-25

## 1. Architecture goals

Relay is a multi-tenant, read-only assurance service. It must make evidence-backed observations across agency-managed Klaviyo accounts without becoming an email sender or a system of record for customer marketing data.

The architecture prioritizes:

- tenant isolation and least-privilege access;
- correctness and traceability over feature breadth;
- graceful handling of incomplete source data;
- horizontally scalable background synchronization;
- explainable deterministic rules;
- low operational complexity at MVP scale; and
- a path from 10 connected accounts to thousands without a rewrite.

### Non-goals

- Delivering or modifying customer messages.
- Replicating every Klaviyo object or event forever.
- Building a data warehouse/CDP.
- Making inbox-placement guarantees.
- Using LLM output as an alerting decision source.

## 2. Proposed deployment shape

Use managed services before Kubernetes. The workload is API + scheduled, rate-limited connector jobs; Kubernetes adds operational risk without a validated need.

The reference deployment uses AWS. Equivalent managed services are acceptable only if they preserve the invariants in this document.

```text
Browser / Slack / Email
          |
   CloudFront + WAF
          |
  Web app + API (stateless ECS/Fargate services)
          |
          +-----------------------+--------------------------+
          |                       |                          |
   PostgreSQL (Multi-AZ)     SQS queues                 Object storage
  tenant data + outbox     sync/rule/notify jobs       encrypted raw snapshots
          |                       |                          |
          +------------------ Worker services -------------+
                                  |
                         Klaviyo OAuth/API
                         DNS resolver (optional)
                         Slack / email provider
```

### Recommended components

| Concern | Choice | Why |
|---|---|---|
| UI | Next.js + TypeScript | Accessible, server-rendered app with a mature ecosystem. |
| API | TypeScript service (Fastify/NestJS) | Strong typing, shared contracts, mature OAuth and queue libraries. |
| Primary database | PostgreSQL, Multi-AZ | Transactions, JSON metadata, auditability, row-level security. |
| Queue | SQS Standard + DLQ | Durable asynchronous jobs and elastic worker scaling. Jobs are idempotent. |
| Scheduler | EventBridge Scheduler | No always-on scheduler service; creates per-connection sync jobs. |
| Cache/rate limiter | Redis/ElastiCache only when load requires it | Avoid it at first; use database-backed limits initially. |
| Raw evidence | S3 + KMS | Cheap, immutable snapshots separated from operational tables. |
| Secrets | Secrets Manager + KMS | Token encryption and rotation controls. |
| Observability | OpenTelemetry + managed logs/metrics/traces | Trace every sync, rule evaluation, and notification. |
| Infrastructure | Terraform | Reviewable, repeatable environments. |

## 3. Trust boundaries and identities

```text
User identity -> Agency workspace -> Client account -> OAuth connection -> Source objects
```

1. A user belongs to one or more agency workspaces.
2. An agency workspace owns client-account records.
3. Each client account has one or more source connections; the MVP allows only one Klaviyo connection.
4. Every database query and job carries immutable `workspace_id`, `client_account_id`, `connection_id`, and correlation IDs.
5. No cross-workspace query is permitted, including in support tooling, without explicit audited break-glass access.

### Roles

| Role | Permissions |
|---|---|
| Workspace owner | Billing, membership, client accounts, connection authorization, exports. |
| Admin | Client accounts, connections, issues, notification policy. |
| Operator | View assigned/all permitted accounts; acknowledge and resolve issues. |
| Viewer | Read evidence and exports; no connection or issue mutations. |
| Support (internal) | No standing customer-data access. Time-limited, audited break-glass only. |

## 4. OAuth and source capability contract

### OAuth requirements

- Use the provider's supported OAuth authorization-code flow with PKCE and state validation.
- Request only documented read scopes necessary for a shipped rule.
- Store refresh/access tokens encrypted using envelope encryption; never log tokens or authorization headers.
- Store token metadata separately from raw snapshots.
- Revoke/disconnect must stop jobs immediately, delete active tokens, and mark retained evidence according to the retention policy.

### Capability matrix

Before each rule is implemented, maintain a version-controlled matrix:

| Field | Required entry |
|---|---|
| Source object/API | Exact provider object and endpoint verified in a sandbox. |
| Scope | Minimum OAuth permission. |
| Freshness | Provider timestamp, expected lag, and polling cadence. |
| Pagination/cursor | Tested pagination and resume behavior. |
| Rate limit | Documented and observed limit; per-connection budget. |
| Failure mode | Retry, backoff, user-visible state, and alert policy. |
| Data classification | Metadata, pseudonymous identifier, personal data, sensitive data. |
| Retention | Raw and normalized retention period. |

No product requirement overrides a missing provider capability. If data cannot be obtained reliably and permissibly, the associated rule is not shipped.

## 5. Data model

PostgreSQL is the control plane and normalized evidence index. Raw source responses live in object storage.

### Core tables

| Table | Purpose |
|---|---|
| `workspaces`, `users`, `memberships` | Tenant and authorization boundary. |
| `client_accounts` | Agency client identity and ownership. |
| `connections` | Source connection state, encrypted-token reference, scopes, last success/failure. |
| `sync_runs` | One durable execution record per synchronization attempt. |
| `source_snapshots` | Immutable pointer/hash/version/timestamps for a raw response. |
| `flows`, `flow_versions`, `metrics`, `metric_observations` | Normalized source metadata needed by released rules. |
| `rules`, `rule_versions`, `rule_evaluations` | Deterministic rule definition and result ledger. |
| `issues`, `issue_evidence`, `issue_events` | User-facing problem record and append-only workflow history. |
| `notification_deliveries` | Deduplicated notification attempts and delivery state. |
| `audit_events` | Security and product action log. |
| `outbox_events` | Transactional handoff from database to queues. |

### Data integrity invariants

- Every tenant-owned row has `workspace_id`; database row-level security enforces it.
- Source object uniqueness is `(connection_id, source_type, source_object_id)`.
- A snapshot is immutable and content-addressed with SHA-256.
- Normalized objects retain `source_snapshot_id` and schema version.
- A rule evaluation retains the exact rule version and source snapshot IDs used.
- An issue never loses prior evidence; status changes append `issue_events`.
- User-facing calculations operate on a declared observation window and never silently mix source time with retrieval time.

### Data minimization

The MVP stores account/flow/metric metadata and aggregate analytics only. It does not ingest email bodies, full customer profiles, or message content unless a validated rule requires it and the privacy design is approved. Prefer hashed source identifiers in analytics tables and object IDs in evidence links.

## 6. Synchronization and ingestion

### Job lifecycle

```text
Schedule -> sync job -> acquire connection lease -> fetch paginated source data
         -> persist raw snapshot -> normalize transactionally -> emit outbox event
         -> enqueue rule evaluation -> close sync run -> release lease
```

### Correctness controls

1. **At-least-once jobs, exactly-once effects.** SQS can redeliver. Each job has an idempotency key; database writes use unique constraints/upserts.
2. **Per-connection serialization.** One active sync lease per connection prevents cursor races and rate-limit bursts.
3. **Cursor checkpointing.** Commit a cursor/checkpoint only after raw snapshot and normalized data are committed.
4. **Raw-first ingest.** Preserve the exact response before transformation so a parser can be replayed after a bug fix.
5. **Schema versioning.** Normalizers are versioned; a change can be reprocessed from stored raw snapshots.
6. **Rate-limit aware backoff.** Respect provider retry headers. Use exponential backoff with full jitter and a bounded retry budget.
7. **Dead-letter review.** Exhausted jobs enter a DLQ and create a connection-health issue, not a false business-health alert.

### Freshness states

| State | Meaning | Product behavior |
|---|---|---|
| Fresh | Last successful sync within its SLO | Rules may evaluate. |
| Delayed | Sync late but below stale threshold | Show delayed data; avoid high-confidence assertion. |
| Stale | Source data outside threshold | Suppress dependent health conclusions; show connection issue. |
| Disconnected | OAuth revoked/invalid | Stop all syncs; require reauthorization. |
| Unknown | No baseline or insufficient observations | Do not score/alert; explain missing data. |

## 7. Rules and issue engine

### Design

Rules are pure, deterministic functions over a declared evidence set. They run asynchronously after a successful normalization. Rules never call third-party APIs directly.

```text
normalized observations + rule version + baseline policy
                         -> evaluation
                         -> evidence-backed candidate issue
                         -> dedupe/group/cooldown
                         -> notification
```

### Rule contract

Each rule must declare:

- ID, semantic version, owner, and rollout flag;
- required source fields and freshness requirement;
- baseline algorithm and minimum observation count;
- severity thresholds and reason codes;
- human-readable evidence template;
- expected false-positive cases;
- cooldown, grouping, and reopen behavior;
- fixtures covering normal, anomalous, missing, delayed, and malformed data.

### Baselines

Do not use a universal benchmark. For each account/object, use its own history only when the minimum observation window exists. A candidate MVP baseline is a seasonal comparison such as same weekday/hour over recent comparable weeks, with robust median/MAD statistics. It must be tested on pilot data before release.

If the baseline is insufficient, emit no business issue. At most emit an informational `insufficient history` state.

### Issue state machine

```text
new -> acknowledged -> investigating -> resolved
 |          |               |
 +-------> dismissed <------+

resolved/dismissed -> reopened only by a new qualifying evaluation after cooldown
```

No worker can auto-resolve a human investigation. It may append evidence that the source recovered.

## 8. API and UI contract

### API principles

- REST/JSON with an OpenAPI contract generated in CI.
- All collection queries are workspace-scoped and cursor-paginated.
- Every mutating request uses idempotency keys.
- Optimistic concurrency (`version`/ETag) protects issue state changes.
- Exports are asynchronous jobs with signed, short-lived download URLs.
- Rate limits are enforced per user and workspace.

### Essential endpoints

| Endpoint | Purpose |
|---|---|
| `POST /oauth/klaviyo/start` | Start OAuth with state/PKCE. |
| `GET /oauth/klaviyo/callback` | Validate callback and create connection. |
| `GET /v1/portfolio/issues` | Ranked, filterable issue list with freshness. |
| `GET /v1/client-accounts/{id}/health` | Connection state, last sync, issue summary. |
| `GET /v1/issues/{id}` | Evidence, rule version, history, source deep links. |
| `POST /v1/issues/{id}/events` | Acknowledge/assign/resolve/dismiss with concurrency control. |
| `POST /v1/exports` | Create an asynchronous report. |

## 9. Security, privacy, and compliance

### Mandatory controls

- TLS 1.2+ in transit; KMS-backed encryption at rest.
- Least-privilege IAM roles and separate production/staging accounts.
- Secure cookies, CSRF protection, CSP, HSTS, input validation, and WAF rate limits.
- Secret scanning, dependency scanning, SAST, and infrastructure scanning in CI.
- Immutable audit log for authorization, OAuth, export, role, and issue-state actions.
- Annual access review; automatic removal of dormant internal access.
- Backups encrypted, tested through restore drills, and isolated from the primary account.

### Privacy requirements

- Publish a data-processing inventory before pilot onboarding.
- Use a DPA and obtain agency authority to connect each client account.
- Do not train a model on customer data.
- Default retention: raw snapshots 30 days, normalized aggregates 13 months, audit logs 24 months; make all values configurable after legal review.
- Implement deletion/disconnection workflows that can prove completion.

Compliance certifications are not claimed until independently achieved.

## 10. Reliability and operational targets

### Initial SLOs

| Service | Target | Measurement |
|---|---:|---|
| API availability | 99.9% monthly | Successful authenticated requests / eligible requests. |
| Portfolio read latency | p95 < 500 ms | CDN excluded; measured at API. |
| Scheduled-sync start | 95% within 10 minutes of schedule | Scheduled vs job-start timestamp. |
| Alert processing | 95% within 15 minutes of eligible source observation | Normalization to issue creation. |
| RPO | <= 1 hour | Point-in-time recovery plus snapshot persistence. |
| RTO | <= 4 hours | Documented restore/failover exercise. |

These are targets, not guarantees. They are reviewed after each pilot based on source API constraints.

### Monitoring

Alert internally on:

- failed OAuth refreshes and connection error rate;
- queue depth, oldest-job age, DLQ count, and worker failure rate;
- provider rate-limit responses;
- stale connection ratio;
- normalizer/schema errors;
- rule evaluation failure and issue creation rate anomalies;
- API availability, latency, authentication failures, and export failures;
- backup completion and restore-drill outcomes.

Every request, job, snapshot, evaluation, and notification carries a correlation ID. Do not include email addresses, tokens, or message bodies in logs.

## 11. Testing and release quality

“No point of error” is not technically achievable. The quality objective is to make failures contained, detectable, recoverable, and truthful to the user.

### Required test layers

| Layer | Required coverage |
|---|---|
| Unit | Rule logic, baselines, dedupe, state machine, authorization. |
| Property-based | Pagination, idempotency, malformed provider data, time windows. |
| Contract | Recorded provider fixtures plus sandbox API tests for each connector capability. |
| Integration | OAuth callback, token refresh, queue redelivery, snapshot replay, RLS isolation. |
| End-to-end | Connect sandbox, sync, evaluate, triage, notify, export, disconnect. |
| Security | Dependency/SAST/secret/IaC scans, OWASP regression checks, authorization tests. |
| Load | Queue backlog and API load at 10x expected pilot volume; verify tenant fairness. |
| Disaster recovery | Automated backup validation and quarterly restore drill. |

### Release controls

- Environments: local, ephemeral preview, staging, production.
- Production changes through reviewed pull requests, CI, Terraform plan review, and change record.
- Feature flags scoped by workspace for all rules and integrations.
- Canary release to an internal/sandbox workspace before pilot workspaces.
- Automatic rollback for elevated API errors, failed jobs, or unexpected issue-volume spikes.
- Rule changes are versioned and require shadow evaluation before alerting users.

## 12. Scale strategy

### MVP scale: 10–100 connections

- One regional deployment, Multi-AZ database, scheduled polling, SQS workers.
- Partition high-volume tables by month if necessary; keep raw evidence in object storage.
- Database-backed per-connection rate limiter.

### Growth scale: 100–5,000 connections

- Horizontally scale workers based on queue age and depth.
- Move rate-limit counters and distributed leases to Redis.
- Partition observations by connection and time; maintain summary tables for portfolio queries.
- Introduce a warehouse only for aggregate analytics, never as the operational source of truth.
- Isolate noisy tenants through weighted queues and per-workspace quotas.

### Beyond 5,000 connections

- Separate connector ingestion, normalization, rules, notifications, and export workloads.
- Use region-aware control planes only after data-residency/customer requirements justify it.
- Offer per-tenant retention and dedicated processing only as a paid enterprise capability.

Kubernetes, multi-region active-active, and a streaming platform are not prerequisites. Add them only after measured limits show the managed architecture cannot meet SLOs.

## 13. Delivery sequence

1. **G0 — evidence:** complete PRD validation gate; no production product work.
2. **G1 — connector spike:** confirm OAuth/scopes, rate limits, required APIs, sample data, and deletion behavior in a sandbox. Produce the capability matrix.
3. **G2 — concierge:** manually review three consenting agency accounts weekly using the same proposed rules. Measure alert precision before automation.
4. **G3 — thin vertical slice:** OAuth connection -> one scheduled snapshot -> one validated rule -> evidence page -> issue workflow -> Slack/email notification.
5. **G4 — pilot hardening:** add RLS, audit log, encrypted secrets, backups, alert dedupe, export, tests, and operational dashboards before expanding account count.
6. **G5 — expansion:** add only rules demonstrated by pilots; assess Shopify connector only where it resolves a documented evidence gap.

## 14. Architecture decision log

| Decision | Rationale | Revisit when |
|---|---|---|
| Read-only first | Avoids accidental client-revenue impact and reduces authorization scope. | Pilots prove a specific remediation workflow and customers explicitly request writes. |
| Klaviyo-only MVP | A narrow connector is needed to validate the agency workflow. | At least three paying customers request the same second source. |
| Deterministic rules first | Auditable alerts are necessary to earn trust. | Historical labeled outcomes justify a model with measurable precision/recall. |
| Managed AWS services | Faster, safer operations for an unvalidated product. | Cost/SLO evidence supports a different platform. |
| Raw snapshot + normalized index | Enables replay and source traceability without using a warehouse as truth. | Retention or cost data requires tuning. |

## 15. Build readiness checklist

Do not start G3 until all are true:

- [ ] PRD G0 pass criteria are evidenced.
- [ ] Paid pilot agreements authorize data processing and named accounts.
- [ ] Source capability matrix is complete for the first rule.
- [ ] Security/data-retention review is approved.
- [ ] The first rule has historical fixtures and a known false-positive rate.
- [ ] OAuth scopes are read-only and validated in a sandbox.
- [ ] Product copy avoids claims about inbox placement or revenue causality.
- [ ] On-call, incident, backup, and disconnect runbooks exist.

