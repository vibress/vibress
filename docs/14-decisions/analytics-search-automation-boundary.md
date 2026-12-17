# ADR-018: Analytics, Search & Automation Boundary (Historical — Automations Retired)

> Historical decision: the automation runtime and admin/API surface were retired (see [Automations retirement](#automations-retirement) below).
> Analytics and search remain supported.

**Status:** Accepted
**Date:** Batch 13

## Context

Vibress needs measurement, discovery, and workflow capabilities. Without
boundaries, analytics could become a transactional dependency, search could
leak restricted content, and automations could execute arbitrary code or
duplicate side effects.

## Decision

1. **Analytics is always async and never a transactional dependency.** Core
   operations emit domain events; the async bridge enqueues them; the worker
   ingests into a bounded, allowlisted envelope (`analytics_events`) and
   idempotently aggregates into daily UTC buckets
   (`analytics_daily_metrics`). Invalid events are dropped, never retried;
   analytics delay/down never blocks core operations. Aggregates are the
   admin query surface; a `rebuild` recomputes a day from raw events.

2. **PostgreSQL is the initial search backend.** `search_documents` with
   pg_trgm indexes, behind a clean `SearchService` boundary so the backend
   can be swapped. Indexing is event-driven and queued (publish → upsert,
   unpublish/delete → remove, full rebuild). Defense in depth: the worker
   re-verifies each entity is published AND public before indexing —
   restricted content is never searchable, and public queries are bounded,
   rate-limited, and protected against pathological queries.

3. **Automations are durable, versioned, and bounded.** Definitions are
   immutable-versioned (runs reference a version snapshot). Triggers are an
   explicit allowlist; conditions are declarative data-only (no eval);
   actions are a fixed set delegated to domain services (Email, Webhooks,
   Newsletters) — the automation domain never writes another domain's tables.
   Run keys are idempotent, completed steps never re-execute, and depth caps
   plus self-generated-event policies prevent loops. Waits are durable
   (persisted run state + delayed queue jobs), not in-memory timers.

## Consequences

- Restricted-content search leakage is structurally prevented (never
  indexed + verified at write time + filtered at query time).
- Automation retries cannot duplicate side effects; failures are
  inspectable.
- Analytics PII is minimized via allowlisted scalar properties and opaque
  identifiers.

## Automations retirement

The Visual Automations feature was removed from the admin app, admin API,
domain package, event dispatch bridge, background workers, Redis queue names,
permission seeds, and active TypeScript models. Analytics, search, and other
background processors remain supported.

### Breaking public contracts

The retired `/admin/automations` route and
`/api/admin/v1/automations*` / `/api/admin/v1/automation-runs*`
admin APIs are no longer exposed. Existing integrations must stop calling them;
they now return 404. This removal is intentional and is not replaced with
a compatibility endpoint that might execute retired workflows.

### Upgrade and data integrity

Published migrations are not rewritten. Historical database tables
(`automations`, `automation_versions`, `automation_runs`, and
`automation_run_steps`) and existing customer records are retained on both
upgrades and fresh installs. They are no longer read or written by supported
runtime code. Migration 0037 removes the old `automations.read`,
`automations.manage`, and `automations.run` grants/permissions only.

To delete historical records permanently, operators must choose and verify
a separately approved backup/retention and destructive cleanup procedure.
This feature retirement deliberately does not silently delete customer data.

Deploy new API and worker together and drain old workers before replacing
the old deployment. Delayed jobs previously enqueued in Redis will have no
consumers after rollout; retire those queues separately after operational
review. Historical documentation and changelogs remain as historical records.
