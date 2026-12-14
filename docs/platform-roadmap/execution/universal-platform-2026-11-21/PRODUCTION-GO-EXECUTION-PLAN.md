# Vibress — Unified Application Production GO Execution Plan

Status: PROPOSED execution plan; branch is an unverified engineering workstream, not release authority.
Canonical repository: vibress/vibress
Single application work branch: readiness/production-go
Accepted baseline: 2697f328e2696fa17594cf9ed82785a7f9df32b9
Accepted baseline tree: 9fa2a10979d64f3545f939757524bdaf8f6e3518
Historical integrated PRs: #219, #244. Post-merge main CI: https://github.com/vibress/vibress/actions/runs/46855213766.
Application-security source selected from #245 at dbd645f119f315a0442ad6465ff9666f1fecfaf3 (read-only CI accepted, not a merge or production authorization). Its Argon2 0.45.2 package manifest, compatibility test and exact lockfile are reused by blob identity. The lockfile delta from the accepted baseline is limited to Argon2 and node-addon-api. The already integrated ws fix is retained. No other changes from #245 are represented as integrated.
Related #242 remains historical security work; compare its unique acceptance evidence. #246 (32eafda0399baa9ba8ba63ce19ca1f2a0d0c7ebc) and other release/repository PRs are owned by the separate repository/distribution workstream. Do not merge, close or rewrite them from this branch. Do not blanket-merge old experimental, audit, Dependabot or documentation branches. Preserve all source refs and historical evidence. Review relevant unique application changes using ancestry/content comparison and retain only independently verified, compatible changes; do not pretend ancestry where a selective import was used.

## 0. Execution boundaries and preparation

- Read AGENTS.md and AGENT.md and the adopted AI-native governance amendment. Use actual separate reviewers; Agent 06 must not review its own work. Project Owner retains release authority.
- This is the only remaining application implementation branch. Use small reviewable commits and milestone checkpoints, not a proliferation of feature branches or overlapping PRs. Work locally, fetch current main before each integration checkpoint, preserve unrelated changes and resolve conflicts explicitly. No force push, automatic merge or production deploy. Coordinate a single application integration PR when authorized; avoid duplicate work with the repository agent.
- First validate this branch's selected Argon2 dependency change with pinned Node/pnpm, frozen install, authentication compatibility, real native runtime, audit and affected tests; regenerate canonical inventory if required by the added plan/test. The new combined tree has not itself been built or tested by the creator of this branch. No historical pass certifies it.
- Reconcile the canonical 140-Epic ledger and original criteria, 102 Core M00–M08 plus 38 optional M09–M12, A1–A8, G0–G7 (including subgates), DEC-01–11. Use actual current statuses; do not restart the roadmap. Record original criterion, implementation SHA, test/artifact evidence, independent finding disposition, integration and formal closure separately. Resolve historical evidence pins using ancestry or reviewed content equivalence. No fabricated acceptance.
- Role review per slice: Architect (public contract and boundaries), Database/IAM/Security (tenant and failure integrity), Backend/Frontend/SDK (owning subsystem and compatibility), Reliability/QA (real runtime tests and operational failure budgets), independent Agent 06 (candidate-bound reassessment). Include i18n/RTL/a11y whenever UI changes. Choose only relevant roles.

## 1. Core schema, migrations and recovery — M03 / #197

- First finish D-02 actual interrupted BACKFILL recovery after WAL/PITR, external trusted anchor, recovery epochs, admission/fencing, preserved and rewound business outcomes. Run dedicated Docker-capable PG16 using documented physical workflow; never touch unrelated host DBs or spoof runner guards. Execute P06-E2E-18/47/50 and PHY-M03-01/02/03/07 and applicable normative cases; distinguish exit failures from skips and bind evidence to exact source.
- Complete M03-E06/E09/E10 against original requirements. Review D-01 approval expiry and whole-operation deadline, READY V2 authoritative operator boundary, D-03 trusted owner/ACL contract. Verify plan provenance, deterministic bounded SQL, replay, catalog drift, concurrent migration, lost commit and rollback paths, real nonowner denial. Additive migrations only; preserve 0061/0065. Keep destructive CONTRACT, DELTA-08, P07-RC-C and M04 Batch 03 disabled until their actual approval gates are met.
- Exit: genuine independent acceptance of supported schema operations and recovery; any unsupported operation explicitly rejected, never described as GA functionality.

## 2. Core application security, compatibility and reliability — M00–M08 / #154 #160 #148

- IAM and installation isolation: authoritative staff/member/machine/session context, R26/R35 effective PG16 privileges (including PUBLIC, defaults, inherited, functions/views, SECURITY DEFINER), F-012 legacy CMS topology, distinct runtime/worker/provisioning roles, physical installation credentials, Redis/BullMQ/S3 ACL/IAM, real OIDC/JWKS revocation/outage/rotation, offboarding and no cross-tenant or cross-publication access. Verify existing installations as well as fresh ones. No risk exception by implication.
- M04 generated endpoints and policies: schema, CRUD, typed API contracts, field/row/relation permissions, bounded query, SSR/cache isolation. Verify dormant capabilities fail closed. Activate only explicitly accepted and authorized supported capabilities.
- M05/M06: real plugin install/upgrade/uninstall/revoke and ABI, least privilege, authorized provisioning/replay; durable approvals, outbox/inbox, retries, duplicate delivery, DLQ, worker crash, provider outages, version fences. Avoid needless reimplementation of green PR #244.
- M07: packed public SDK outside monorepo, clean independent CRM app with authenticated HTTP and native Admin UI, custom actions, upgrade and uninstall, documentation. Perform reproducible internal AI developer trials and record genuine external developer trials separately if required; do not fabricate participants.
- M08: fresh and supported rolling upgrade matrix (old/new API, workers, schemas, SDK/plugins/themes), existing Unicode/RTL content, revisions, Studio collaboration, uploads, billing/membership/newsletters, search and webhooks. Verify migration 0068 and subsequent additive migrations with pre-existing media, in-flight uploads and uncertain commits. Preserve API, content, extension and storage contracts.
- Legacy media #148: enumerate actual referenced objects and owners, quiesce writers in staging clone, compare checksums and conflict/late-write cases, HTTP range/private/public/cross-publication and SVG checks, restore and rollback. Production cutover, fallback disable or file deletion require separate owner authorization.
- Run production-shaped disposable multi-replica stack with real PG16, Redis, BullMQ, object storage, TLS and mail; verify health/readiness, failover, recovery of database/media/queue jobs, replay and privilege isolation. Define evidence-based SLO and RPO/RTO targets, record measured fixture results, load/stress/soak and resource saturation, never claim production capacity from a small fixture.
- Verify actual public/Admin/Portal/Studio UI in supported browsers, keyboard/IME, Arabic/RTL, mobile and screen-reader/manual accessibility alongside automated checks. Check ASVS controls and adversarial runtime paths. Independent review according to adopted governance; actual legally/contractually required external assessments and operational accountability remain separate.
- Exit: original mandatory Core criteria satisfied or explicit unsupported scope isolated; candidate-bound independent Core application acceptance and stable supported installation/upgrade/recovery. Core-only release can be considered independently of optional GA, with optional features safely disabled, but no production GO without release owner authorization and external dependencies.

## 3. Visual Builder — M09 / #161

- Implement only missing original criteria. Actual authenticated Admin UI for resource/schema, forms, conditional rules, tables/dashboards/layouts, data/actions and permissions; shared canonical IR, code/visual ownership, import/export, version migration, conflict handling, save/reload/restart and draft recovery.
- Test both disabled and enabled disposable configurations with actual API/DB, cross-installation denial, stale epochs, simultaneous edits, preview CSP/sandbox and untrusted content; RTL, native IME, keyboard/screen-reader and responsive behavior. Prove a noncoder can build the original secure CRM workflow.
- Exit: independent M09 acceptance and explicit activation decision; otherwise remain default-off.

## 4. AI & Agent platform — M10 / #161

- Complete typed Agent SDK/MCP and per-installation tool authorization, authoritative credentials, approvals, migration gates, revocation, quotas/cost, cancellation, audit, retries and sandbox isolation. No ambient privileges or direct DB access. Treat prompt and tool output as untrusted.
- Test prompt injection, unauthorized tool calls, cross-tenant access, scope substitution, approval expiry/race, network/filesystem/resource restrictions, process/container lifecycle, orphan cleanup and provider failures. Verify real code/visual IR interoperability, bounded actions, failure handling and user-visible consent.
- Exit: independent M10 acceptance and explicit feature activation; no unverified privileged execution.

## 5. Cloud application capabilities — M11 / #163

- Complete application-side organization/project/app/env control plane, authoritative deployment permissions, per-installation secrets/network/TLS boundaries, metering/billing/quotas, backup/recovery, compatible promotion and forward-fix, offboarding, retention and telemetry. Use disposable providers and existing interfaces; actual registry/installer infrastructure belongs to the other agent.
- Verify isolation of control-plane actors and runtime, retries, ambiguous provider results, denied writes, billing idempotency, failure/recovery, and supported self-host deployment without mandatory Vibress Cloud.
- Exit: independent M11 acceptance on actual disposable services; no paid provisioning or production activation without owner authorization.

## 6. Marketplace application capabilities — M12 / #163

- Complete registry discovery vs admission, publisher identity/trust and signed immutable package consumption, plugin/theme/app install/upgrade/uninstall, permissions and compatibility, revoke and recovery, enterprise adapters, ecosystem and conformance criteria. Consume trusted artifacts from separate distribution workstream; never introduce arbitrary privileged ESM from listings.
- Test tampering, wrong publisher, replay, revoke during use, downgrade, cross-installation, failure/rollback, plugin/SDK/theme compatibility and actual external interoperability trials where required.
- Exit: independent M12 application acceptance; no public distribution or unauthorized activation.

## 7. Full platform acceptance and owner decision — #165

- Reconcile all 140 original Epics and scoped gates without false closure; record remaining blocked external obligations and owner decisions. Execute end-to-end journeys on final frozen build for all supported/advertised features, cross-feature security and data integrity, complete fault/recovery/upgrade, load/soak, supported browsers/RTL/accessibility and operator runbooks.
- Run progressive focused tests followed by actual canonical Linux unit/integration, full Playwright, packed CRM, physical recovery, typecheck, lint, build, audit, explicit-any, inventory/traceability/compatibility and clean-tree gates. Explain every skip. Reuse previous evidence only after proving source/build-input applicability. Freeze exact SHA/tree/config and request genuine independent Agent 06 review; do not claim a historical review applies to changed source.
- Obtain from repository/distribution agent the actual tested distribution/installer, digest-bound SBOM/provenance, protected promotion and release evidence. Verify application compatibility of those exact artifacts; do not implement GHCR publishing, repository rules, tag protection, release signing, CI infrastructure consolidation or installer work here. Report unmet interface dependencies as blockers. Do not silently merge the other agent's active branches.
- Provide release scope (Core or full platform), support matrix, residual risks, evidence, operational coverage, backup/rollback procedures, monitoring and incident handling, genuine external obligations, independent verdict and exact owner decisions. Only owner can issue GO and authorize controlled deployment. A green CI, engineering acceptance or signed artifact alone is not production authorization.
- Preserve PRODUCTION_NO_GO, RISK_ACCEPTANCE_NONE, RELEASE_AUTHORIZATION_PENDING, migrations 0061/0065 integrity, Visual Builder default-off, M04 Batch 03 / DELTA-08 / P07-RC-C disabled, backup erasure NOT_CLAIMED and public npm/GHCR publication holds until separately and explicitly authorized. No production credential/grant changes, publication, tags, deletion, risk acceptance or release by this plan.

## Execution reporting

For each slice: status, actual role review conclusions, changes, commands and results (including failures/skips), compatibility, security/architecture, exact commit/tree and remaining blockers. Update #197, #154, #148, #160, #161, #163, #165 with actual application evidence; coordinate rather than duplicate #239/#243 distribution work. Keep a single canonical branch/checkpoint and preserve historical evidence. Do not create another roadmap when a testable implementation defect exists. Complete Phase 1 immediately, then progress through the remaining phases; stop at a genuine mandatory blocker and execute all independent safe work.

---

## 8. Phase B — Consolidated Master Checklist & Migration Slot Allocation (2026-12-06)

- **Reconciled Baseline:** `f63be826f5263cd31db617126d7721a79d7cb6e0` combines `origin/main` `f674de8c` (including merged PR #246/#247) with production candidate `122e0e49` and retains `e627047e` production dependency overrides. `dbd645f1` is **not an ancestor** of this baseline or current HEAD; only `scripts/verify-m00-evidence.mjs` and `docs/deployment/REPOSITORY_PROTECTION_POLICY.md` were confirmed content-identical to that branch, while `M00-EVIDENCE-INDEX.json` differs. PR #245 remains a draft/NO-GO and is not integrated wholesale. Migrations `0061`/`0065` remain byte-for-byte unchanged.
- **Provisional Migration Reservations (`>0074`; not landed):** current candidate ends at migration `0074`; no `0075`–`0083` migration exists in this branch. The assignments below are planning reservations only, not allocated/verified migrations. Keep `0061`/`0065` immutable and reconcile the shared journal before any migration integration.
  - `0075`–`0076` → `@pg-schema-a02` (`M02`/`M03` `D-01`/`D-02` DDL if needed)
  - `0077` → `@iam-auth-a05` (`platform_memberships` versioning/revocation/audit + OIDC-bound operation approvals)
  - `0078` → `@api-worker-a07` (`platform_api_idempotency_receipts`, `platform_event_dead_letters`, additive inbox/workflow/outbox columns + `AS RESTRICTIVE` installation RLS)
  - `0079` → `@plugins-a09` (`M05` rolling `platform_deployment_rollout_windows`)
  - `0080`–`0081` → `@plugins-a09` (`M12` Marketplace publisher/listing/admission + Enterprise adapters/webhooks)
  - `0082`–`0083` → `@platform-a12` (`M10` durable approvals/quotas/audit-install-RLS + `M11` Cloud control plane/metering)
- **Task-register integrity finding:** the current v1 [`EPIC-EXECUTION-LEDGER.json`](./EPIC-EXECUTION-LEDGER.json) has 140 Epic records and **zero task records or `tasks[]` fields**; `pnpm verify:execution-traceability` validates the Epic ledger, not these task bundles. The 54 IDs summarized below are grouped workstream labels, **not** complete per-task records: task-specific acceptance criteria, required tests, implementation SHA, evidence references, and independent-review state are not recorded for every item. Treat this checklist as incomplete until those fields are populated in this existing execution plan. Do not silently extend the ledger schema.

The rows below are workstream summaries, not 54 individually accepted task records:

| Task ID | Epics | Owner | Deps | Priority | State |
| --- | --- | --- | --- | --- | --- |
| `A02-D02-01` | `M03-E06, M03-E09` | `A02` | — | `P0/Critical` | `IN_PROGRESS` |
| `A02-D02-02` | `M03-E09` | `A02` | `A02-D02-01` | `P0/Critical` | `IN_PROGRESS` |
| `A02-D01-01` | `M03-E11, M02-E08` | `A02` | `A02-D02-01, A05-D01-01` | `P0/Critical` | `IN_PROGRESS` |
| `A02-D03-01` | `M03-E10` | `A02` | — | `P0/High` | `IN_PROGRESS` |
| `A02-M02-PG01` | `M02-E04/05/09/10/12/13` | `A02` | — | `P1/High` | `IN_PROGRESS` |
| `A03-BR-01..03, 05` | `M02-E01/06/07, M07-E01, M08-E01` | `A03` | — | `P0–P2` | `ACCEPTED` (`79e48943`, `@auditor-a06` #37) |
| `A03-CSRF-01, BILLING-01` | `M02-E02/06, M08-E01` | `A03` | — | `P0–P1` | `ACCEPTED` (`79e48943`, `@auditor-a06` #37) |
| `A03-E2E-01` | `M08-E01/10` | `A03` | `A03-BR-*` | `P1` | `IN_PROGRESS` (committed `79e48943`; live Playwright pending `@cms-ui-a08`) |
| `A04-QUEUE-01, FENCE-01` | `M02-E14, M03-E06/09, M06-E07/10, M08-E04/12` | `A04` | — | `P0` | `ACCEPTED` (`1664d729`, `@auditor-a06` #43) |
| `A04-DR-01, SKEW-01, READINESS-01` | `M02-E14, M03-E11, M05-E05/09, M06-E10, M08-E03/04/12` | `A04` | `A02-D02-02, A09-M05-01` | `P0–P1` | `IN_PROGRESS` (`dr-e2e-recovery-drill` accepted; Compose/PITR/skew pending) |
| `A05-OIDC-01, NONREWIND-01, APPROVAL-01, D01-01, M02-01` | `M01-E01..08, M02-E01/02/07/08/11/14, M03-E06/09/11` | `A05` | `0077` | `P0–P1` | `ACCEPTED` (`27a01a91`, `@auditor-a06` #44) |
| `A07-M04-01, M06-01, M06-02` | `M04-E01..10, M06-E01..10` | `A07` | `A04-FENCE-01, 0078` | `P0–P1` | `IN_PROGRESS` |
| `A08-ENV-01, PORTAL-01, WEB-01, STUDIO-01, ADMIN-01, COORD-01` | `M00-E04, M04-E04, M07-E10, M08-E01/10, M09-E07` | `A08` | `A03-E2E-01, A10-NATIVE-01` | `P1–P2` | `IN_PROGRESS` |
| `A09-M05-01..03, M12-01..02` | `M05-E01..11, M12-E01..05, E08` | `A09` | `0079–0081` | `P0–P2` | `IN_PROGRESS` |
| `A10-SDK-01, CRM-01, NATIVE-01, DOCS-01` | `M01-E06/09, M07-E01..10, M08-E06` | `A10` | — | `P0–P2` | `IN_PROGRESS` |
| `A11-CI-01, SKIP-01, PERF-01, VAL-01` | `M00-E05/06, M02-E01, M03-E06/09/10, M04-E07/09, M05-E01, M08-*` | `A11` | integrated `swarm/*` | `P0–P1` | `IN_PROGRESS` / `NOT_STARTED` |
| `A12-M09-01..03, M10-01..03, M11-01..03, M12-01` | `M09-E01..09, M10-E01..09, M11-E01..11, M12-E02` | `A12` | `0082–0083` | `P1–P2` | `IN_PROGRESS` |
