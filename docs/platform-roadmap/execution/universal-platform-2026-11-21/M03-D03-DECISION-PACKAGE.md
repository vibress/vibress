# M03 D-03 — Migration 0061 Trusted-Owner Policy Decision Package

**Decision ID:** D-03
**Milestone:** M03 (open, `M03_CONDITIONALLY_ACCEPTABLE`, not merged)
**Status:** Project Owner has directed **Option A as the engineering direction** in the execution directive received 2026-12-03. The named independent human DBA and IAM approvals still required by this package are PENDING; no production privilege/DDL authorization or risk acceptance is implied.
**Production:** NO-GO. Risk acceptance: NONE.

This package narrows an already-documented draft into one DBA/IAM decision. It does not alter Migration 0061 and does not authorize DDL.

## Source evidence (read before deciding)

- Migration: `packages/database/migrations/0061_legacy_cms_publication_identity.sql` (additive; must never be rewritten).
- Frozen implementation: `a49d0379da06749ef5f163d9e48e9a053d2a375b`, tree `419ebd78ebd2294dd7c2482d5fed6f78ec462b5e`.
- Existing draft: `docs/platform-roadmap/M03-FINAL-OWNER-DECISION-RECORD.md` (DRAFT).
- Governance background: `docs/platform-roadmap/M03-MIGRATION-0061-DBA-IAM-GOVERNANCE.md` (at `cf99126a`) and [PG16 logical restore run](https://github.com/AbdullahZaher/vibress/actions/runs/44831801713).
- Verified scope in draft: PK/FK/UNIQUE/digest checks, restricted `SECURITY DEFINER` search_path, runtime row DML/TRUNCATE denial tested; trusted-owner UPDATE and possible TRUNCATE remain.

## Decision question

Which trusted-owner policy is authorized for routine mapping reconciliation on installation/application/publication identity: accept the existing restricted boundary, or mandate a new additive guard before canonical use?

## Options

| Option | Disposition | Consequence | Currently authorized? |
| --- | --- | --- | --- |
| **A (technical recommendation)** | Accept existing restricted trusted-role boundary with immutable identity and audited metadata correction only | No new DDL; requires explicit human DBA + IAM acceptance and negative tests; no automatic rebind, no `pub_default` tenant substitution | No — human approvals PENDING |
| B | Mandate a new **additive** migration for statement-TRUNCATE denial and immutable-key guards | New SHA, full PG16 negative/replay/restore re-test and fresh Agent 06 review | No — not authorized |

Both options forbid rewriting 0061, forbid runtime DDL, and forbid claiming that a mutable row trigger constrains owner/superuser behavior. Ordinary operator and runtime TRUNCATE stay forbidden. Correctable fields are limited to reviewed counts/digests/provenance metadata after verified backup and before/after evidence.

## Required negative evidence before either option is signed

- Nonowner runtime and ordinary operator: UPDATE/TRUNCATE/DDL denial on 0061-managed relations, with expected SQLSTATE recorded.
- Identity immutability: installation/application/publication and original workspace identifiers cannot be rebound by trusted reconciliation.
- Audited correction: metadata-only change is logged with principal, before/after values and provenance.
- Restore/forward-fix: PG16 logical restore and additive forward-fix preserve identity and digest.
- Verified backup and tested rollback before any sensitive execution.

## Required approvals (all PENDING)

1. Agent 02 — DBA verdict on SQL scope and effective privileges.
2. Agent 05 — IAM verdict on operator/trusted-role separation.
3. **Named independent human DBA** — mandatory, cannot be delegated to an agent.
4. **Named independent human IAM** — mandatory, cannot be delegated to an agent.
5. Project Owner — sensitive-policy decision.
6. Agent 06 — confirmation on the immutable candidate.

No name, role, time limit or expiry is recorded here because none was provided.

## Effective privilege boundary and precise alternatives

This decision is about the residual trusted database owner/control-plane authority; it does **not** authorize an owner, application or installation rebind.

- **Enforceable against ordinary runtime, worker and migration-operator roles:** revoke direct and inherited `UPDATE`, `TRUNCATE`, DDL and unsafe `SECURITY DEFINER` access; control PUBLIC and default privileges; forbid membership/`SET ROLE` paths into owners; check effective function/schema/database privileges and ownership on the actual PG16 roles. The latest local `platform-{function-privileges,r26-revocation,role-atomic-provisioning,tenant-isolation,installation-isolation,production-topology,view-surface}` group passed 68/68 on executable checkpoint `699da8832a3372d973a37db8a608e30ebd36931c`, tree `e0bf7e76eca7ce20bae5de8ffe40ee5a630baeba` (see `LOCAL-VERIFICATION-REGISTER.json`). These checks support ordinary-role isolation; they do not certify trusted-owner policy.
- **Not enforceable against an unrestricted trusted owner/superuser by object grants or row triggers:** that principal can alter grants/policies/triggers, use owner `TRUNCATE`, or otherwise change the database. PostgreSQL is not a defense against its own unrestricted control plane. Mitigation requires separate administrative credentials, an external/audited approval boundary, recoverable backups and an owner-approved deployment topology.
- **Choice D-03:** (A) retain the existing restricted owner boundary, no new DDL, ordinary roles denied and tightly audited metadata-only correction after verified backup; recommended for the smallest safe change. (B) adopt a new additive guard for owner `UPDATE`/statement `TRUNCATE`, with full owner/trigger/RLS/restore negatives; it still does not constrain a superuser that can disable or bypass that guard.
- **Separate F-012 topology choice:** (A) preserve the dual Application + legacy Publication identity using `pub_default` for the existing CMS, keep 0061 immutable; recommended for compatibility. (B) consolidate legacy CMS identity into `platform_*`, a materially larger data migration and compatibility risk that needs a separately authored, reversible migration plan. A trusted-owner grant choice does not itself decide this topology.

**Owner action requested:** record separate dispositions for D-03 A/B and F-012 A/B in the canonical owner decision register. Until then, maintain the current restricted operational behavior; neither recommendation is authorization to grant, correct data or run production DDL.

## Approval record (blank fields are not signatures)

| Role | Name | Decision | Reference URL | Date | Expiry |
| --- | --- | --- | --- | --- | --- |
| Agent 02 DBA | — NOT PROVIDED — | PENDING | — | — | — |
| Agent 05 IAM | — NOT PROVIDED — | PENDING | — | — | — |
| Human DBA (independent) | — NOT PROVIDED — | PENDING | — | — | — |
| Human IAM (independent) | — NOT PROVIDED — | PENDING | — | — | — |
| Project Owner | In-session execution directive | Option A — retain restricted boundary; engineering/testing only | No external URL supplied; source is current Owner directive | 2026-12-03 | None; engineering direction only |
| Agent 06 independent | — NOT PROVIDED — | PENDING | — | — | — |
