# M03 D-01 — Final Technical Decision Package (READY V2 fence)

**Decision ID:** D-01
**Milestone:** M03 (open, `M03_CONDITIONALLY_ACCEPTABLE`, not merged)
**Status:** Project Owner has directed **Option B for implementation and disposable-environment testing only** in the execution directive received 2026-12-03. Agent 05 IAM scope review and independent Agent 06 concurrence remain PENDING; this is not D-01 acceptance, M03 closure or activation authorization.
**Production:** NO-GO. Risk acceptance: NONE.

This package records an engineering direction, not a new acceptance. Option B has a bounded, explicitly test-only experimental follow-up; it does not yet implement the supported production/application READY V2 contract or satisfy D-01.

## Source evidence (read before deciding)

- Frozen implementation: `a49d0379da06749ef5f163d9e48e9a053d2a375b`, tree `419ebd78ebd2294dd7c2482d5fed6f78ec462b5e`.
- Independent verdict: [issue #197](https://github.com/AbdullahZaher/vibress/issues/197#issuecomment-7062090919) — `M03_CONDITIONALLY_ACCEPTABLE`.
- Existing draft disposition: `docs/platform-roadmap/M03-FINAL-OWNER-DECISION-RECORD.md` (DRAFT, not approved) at `cf99126a`.
- Implementation boundary: `packages/database/src/schema-operator-experimental-admission.ts` explicitly excludes general V2 serving registration.
- Normative scope: `docs/platform-roadmap/milestones/M03-schema-data-engine.md`, M03-E07/E11.

## Decision question

Should the generic READY V2 principal + tenant transaction fence be **deferred to its owning future milestones** (M04 generated runtime via issue #156, M08 production recovery/GA via issue #160), rather than treated as a required M03-S03 acceptance item?

## Options

| Option | Disposition | Consequence | Owner direction/authority |
| --- | --- | --- | --- |
| **A (technical recommendation)** | `DEFER_TO_EXISTING_FUTURE_RUNTIME_MILESTONE` | M03 remains restricted; no general post-PITR admission; M04/M08 must carry the full fence and negatives before any runtime GO | Not selected by current engineering direction |
| B | Require the generic fence inside the current M03 candidate | New implementation, full PG16/race/PITR re-test and fresh Agent 06 certification; no M04 Batch 03 activation | Owner directed implementation/disposable testing only; not D-01 acceptance or activation authorization |

Option A does not authorize M04 runtime, M04 Batch 03, production DDL, or any generalized post-recovery admission. A refusal/fail-closed result is not proof that a generic fence exists.

## Current implementation boundary and guardrails

- Current checkpoint `9aa3805076cf2b8663e9ed371834a4cfb322102a` contains a `DISPOSABLE_ONLY` test-authority extension and one focused PG16 TenantUnitOfWork test. It is not exported as serving authorization and does not authenticate a live principal or membership from the application IAM source.
- The complete required fence still needs authoritative principal/tenant/role membership, revoked principal/session/token denial, shared lease/epoch binding, cross-tenant/SSR/cache negatives, database/application/installation binding on supported paths, actual post-rewind forward repair, mixed-version worker replay/idempotency, CI/rollback, and independent Agent 05/06 review.
- Frozen restrictions unchanged: Policy A, P05/R1, P06/E2-A, D1 = 2517 ms restricted, M = NOT DETERMINABLE, DELTA-08 and P07-RC-C disabled, Production NO-GO, Risk Acceptance NONE.

## Required approvals / acceptance (not complete)

1. Agent 05 — formal IAM scope review for the implementation and owning boundary: PENDING.
2. Project Owner — engineering direction for B is recorded 2026-12-03; formal D-01 acceptance is still PENDING.
3. Agent 06 — decision-specific concurrence on the exact frozen candidate: PENDING.
4. P01/M03 acceptance, lifecycle/recovery compatibility and activation authorization remain separate gates; none is granted by this direction.

Agent 01's preparation of this package is not an approval. No agent may sign for the Project Owner, IAM owner or independent reviewer.

## Approval record (blank fields are not signatures)

| Role | Name | Decision | Reference URL | Date |
| --- | --- | --- | --- | --- |
| Agent 05 IAM | — NOT PROVIDED — | PENDING | — | — |
| Project Owner | In-session execution directive | Option B — implementation and disposable testing only; no risk acceptance or release | No external URL supplied; source is current Owner directive | 2026-12-03 |
| Agent 06 independent | — NOT PROVIDED — | PENDING | — | — |
