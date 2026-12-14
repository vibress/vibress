# Vibress Universal Application Platform — Master Development Roadmap

> **PROPOSED / NOT CERTIFIED** · 2026-11-14 · Based on `main` at `5183f34f0c404de9c02ba8c79cc54b42bc6975e6`.
>
> Planning content only: existence of a document or issue does **not** mean code shipped or production was approved. New `M00–M12` IDs do not replace the existing Plugin Platform `M0–M6` roadmap.

## Requester-adopted implementation mandate — all five Waves

The project requester has [adopted the reviewed M00–M12 roadmap for controlled implementation](ROADMAP-EXECUTION-ADOPTION-2026-11-14.md) and issued a [complete English five-Wave engineering/security team prompt](FIVE-WAVE-ENGINEERING-SECURITY-MASTER-PROMPT.md). **Start Wave 1 (M00–M02), implement/test/report, proceed through Waves 2–5 only after each documented GO**, then run the final cross-wave certification suite. Wave reports must be reproducible, code-backed and independently reviewed; **no wave is claimed completed by this instruction**.

The requester decision **does not automatically sign A1–A8, pass G0–G7, merge this Draft PR or authorize production release**. Human architecture/security approvals and high-risk change consent remain mandatory.

## Final standards-based design review disposition

**Design-baseline recommendation:** [CONDITIONAL ACCEPTANCE FOR M00 EXECUTION PLANNING](FINAL-DESIGN-BASELINE-APPROVAL.md), not a production/security certificate or an authorized organizational approval. The [international standards mapping](INTERNATIONAL-STANDARDS-ALIGNMENT.md) covers NIST SSDF v1.1, OWASP ASVS v5.0.0, ISO/IEC 27001:2022, ISO/IEC 25010:2023, SLSA v1.2 and WCAG 2.2. **Human architecture/security/release sign-offs A1–A8 remain open.** PR #151 stays Draft until owners accept the conditions.

This latest control-design mapping also identifies that the [existing architecture overview](../01-architecture/overview.md) permits multiple runtime applications per deployment whereas v1 proposes one Application per independently isolated Installation; and [SECURITY.md](../../SECURITY.md) describes historical support versions which must be reconciled with current package releases. See [F-01–F-03](INTERNATIONAL-STANDARDS-ALIGNMENT.md). The provisional self-assessed **9.1/10 plan score** is retained without claiming independent certification.

## Current canonical decision summary (reviewed proposal)

**Release identity:** M08 denotes a *program gate*, not a new `v1.0.0` artifact. Existing Vibress Host is already versioned **1.2.0** in package manifests and follows [ADR-013 unified SemVer](../14-decisions/release-versioning-strategy.md). The first Framework code-first GA version is **TBD pending an explicit versioning decision**, and must not reuse or overwrite an existing Host release tag. [Release version and tested support matrix](RELEASE-VERSIONING-AND-SUPPORT-MATRIX.md).

**Versioned evidence:** [release evidence and GO/NO-GO ledger](RELEASE-EVIDENCE-AND-DECISION-REGISTER.md) defines implementation statuses and exact proof, including current *unverified* security/tenant/migration gates. A green documentation workflow is **not** product security evidence.

**Executable order:** [first nonproduction vertical slice](EXECUTION-FIRST-SLICE.md), CMS two-publication compatibility, new independently installed CRM, tenant/role negative tests, real upgrade/restore, then M08 GO/NO-GO. New user-facing multi-tenant app hosting must not bypass these gates.

**Review status:** historical reviews [R01–R39](FOURTH-PASS-REVIEW-2026-11-14.md) remain traceable; risks have proposed controls, **not guaranteed elimination**. The English roadmap is canonical; earlier Arabic overview is informational.

## Current provisional roadmap quality score — 9.1/10

The [weighted 9.1/10 design-quality reassessment](QUALITY-9-PLUS-ASSESSMENT.md) is **conditional, self-assessed and limited to the English development plan**. The earlier 8.0/10 reports are retained as historical snapshots. This score is **not** a certification of deployed Vibress, a claim of zero defects or proof that security vulnerabilities have been fixed. Independent owner review and real product/database testing remain mandatory.

**Major open finding R40:** the roadmap previously used “Platform v1.0” although the existing Host/Plugin SDK uses 1.2.0 and [ADR-013 unified SemVer](../14-decisions/release-versioning-strategy.md). This is now treated as a **code-first GA program**, with the real product tag and SDK namespace **TBD pending a signed versioning decision**.

## Vision and strategy

Turn Vibress into a **general-purpose, open-source application development framework**: CRM, SaaS, real estate, commerce, booking, education and publishing must be possible **without modifying platform kernel for each new project**. Preserve Vibress CMS and standalone Vibress Studio. Do not fork Payload or replace the existing TypeScript/Fastify/Drizzle/PostgreSQL/BullMQ stack without proven need.

Three coherent products: **Vibress Framework** (public code-first kernel + SDK), **Vibress Studio / App Builder** (independent Lexical editor and future schema-driven visual app builder), and **optional Vibress Cloud** (deployment control plane, never a dependency for self-hosted runtime).

## Second review and scored assessment

**Roadmap quality (editorial, not a software certification): [8.0 / 10](SECOND-REVIEW-AND-SCORECARD-2026-11-14.md).** The second review identified R17–R25, corrected internal scope inconsistencies and introduced the [code-first application runtime](APPLICATION-RUNTIME-AND-EXTENSIBILITY.md) and [data lifecycle and operational requirements](DATA-LIFECYCLE-AND-OPERATIONS.md). This score does **not** evaluate runtime quality, security certification, actual deployment or superiority over competitors. All implementation/approval blockers remain open until tested.

## Third-pass security and execution review

**Updated editorial rating: [8.0/10, unchanged](THIRD-REVIEW-AND-RATING-2026-11-14.md).** Findings **R26–R34** refine effective PostgreSQL privileges (including PUBLIC function EXECUTE), RLS policy composition and non-RLS operations, physical per-installation access controls, trusted application-code limits, rolling upgrade/version skew, external integrations and practical discovery/CI evidence. **These are roadmap design corrections, not fixes to the running software.**

Security/runtime designs: [PostgreSQL ACL and RLS threat model](POSTGRES-PRIVILEGE-AND-RLS-THREAT-MODEL.md), [installation trust and physical isolation](APP-INSTALLATION-TRUST-AND-OPERATIONS.md), and [rolling upgrade compatibility](UPGRADE-COMPATIBILITY-AND-DEPLOYMENT.md).

## Review and decision status

**Review result:** [PR #151 architecture/security findings (2026-11-14)](REVIEW-FINDINGS-2026-11-14.md) identifies high-impact planning gaps; the documentation has been revised, **not the runtime**. The review is advisory pending owner approval. [Mandatory ADR decisions](ARCHITECTURE-DECISION-GATES.md), [isolation and schema migration contract](DATA-ISOLATION-AND-MIGRATIONS.md), and the [explicit v1 scope](V1-SCOPE-AND-RELEASE-CRITERIA.md) must be approved before implementation is treated as ready. This English set is the **normative current plan**; the earlier Arabic overview is informational and may lag behind new gates.

**Recommended v1 deployment mode:** one Application per Installation; each application may host several isolated tenants in PostgreSQL when explicitly supported. Shared execution of unrelated customer apps in a privileged process is *not* an assumed v1 guarantee; see ADR-PLAT-001.

## Fourth-pass review and executable first slice

The focused [fourth-pass review R35–R39](FOURTH-PASS-REVIEW-2026-11-14.md) identifies unverified PostgreSQL **view-owner RLS**, incomplete RLS-scoped backups, nested transaction rollback assumptions, legacy CMS publication-to-application migration mapping, and program execution bloat. These are design findings **not fixes to the deployed code**.

- [PostgreSQL views, complete backups and nested transaction contract](RLS-VIEWS-BACKUP-AND-TRANSACTIONS.md)
- [Legacy CMS multi-publication identity and migration mapping](LEGACY-CMS-IDENTITY-AND-MIGRATION.md)
- [Priority P0/P1 first executable vertical slice using existing Epics](EXECUTION-FIRST-SLICE.md)

**Editorial quality score remains 8.0/10**, not a production certification. All 140 existing Epics remain the traceable backlog; these findings add testable criteria **without inventing new Epics or deadlines**.


## Core principles

1. Modular monolith before microservices; clear public contracts and dependency boundaries.
2. CMS is an optional module/application, not the runtime's root identity.
3. Project, Application, Installation, Environment, Organization, Tenant, Principal and Publication are distinct concepts.
4. Canonical **declarative** resource IR drives TypeScript, visual and AI schema tooling; arbitrary developer-owned TypeScript is not round-tripped through IR.
5. Secure by default: audited server-owned identity/RBAC, tested PostgreSQL RLS for supported tenant resources, effective PUBLIC/inherited role grants and SECURITY DEFINER review, physical inter-installation ACL/IAM isolation, and scoped trusted developer code. RLS/custom GUCs alone are not a malicious-code sandbox.
6. Reliable upgrades: SemVer, compatibility gates, expand/contract migrations, approvals, tested recovery and **measured** RPO/RTO; never promise zero loss for arbitrary downgrade or disaster.
7. Trusted reviewed plugins first; untrusted code isolation must be real OS/process isolation.
8. Preserve existing CMS/Studio semantics with adapters and pinned fixtures.
9. Evidence-based releases and independent review; never infer certification from a green CI check alone.
10. Open-source self-hosting remains complete; managed cloud is optional.

## Multi-agent execution checklist (2026-11-21 — draft, not certified)

The complete **140-Epic / 13-Milestone / five-Wave execution checklist**, current implementation evidence, Agent 01–12 specialty assignments (Agent 06 independently audits), milestone-end testing cadence, original A1–A8/G0–G7 gates and controlled reviewer/owner merge process are maintained in [the independent 2026-11-21 execution package](execution/universal-platform-2026-11-21/README.md).

This is a **new planning-branch execution overlay**, not a replacement for the original acceptance specification and **not** a certified change to the `main` branch. All formal milestone issues remain open until independently evidenced and owner-authorized. For source-verified implementation statuses, read [the separate evidence reconciliation](execution/universal-platform-2026-11-21/STATUS-AND-BASELINE.md) instead of treating the original 2026-11-14 'Proposed' planning table below as the current Git branch state.

## Waves

| Wave | Milestones | Business objective |
| --- | --- | --- |
| **1 — Foundation & Security** | M00–M02 | Stable baseline, general kernel, verified identity/isolation |
| **2 — Universal Application Engine** | M03–M06 | Generic resources → data/API/admin; plugins, workflows |
| **3 — Developer Platform & v1** | M07–M08 | CLI, SDK, templates, golden apps, independent GA acceptance |
| **4 — Visual & AI Development** | M09–M10 | No-code application construction and governed agent workflows |
| **5 — Cloud & Ecosystem** | M11–M12 | Optional hosting, marketplace and external ecosystem |

## Master milestones

| ID | Milestone | Size | Depends on | Status |
| --- | --- | --- | --- | --- |
| [M00](milestones/M00-engineering-baseline.md) | Engineering Baseline & Architecture Governance | M | None | **Proposed** |
| [M01](milestones/M01-universal-kernel.md) | Universal Application Kernel | XL | M00 | **Proposed** |
| [M02](milestones/M02-security-identity-tenancy.md) | Security, Identity & Multi-Tenancy | XL | M01 (audit from M00) | **Proposed** |
| [M03](milestones/M03-schema-data-engine.md) | Universal Schema & Data Engine | XL | M01–M02 | **Proposed** |
| [M04](milestones/M04-api-admin-generator.md) | API & Admin Generation Engine | XL | M03 | **Proposed** |
| [M05](milestones/M05-module-plugin-runtime.md) | Modular Runtime & Plugin Platform | XL | M01–M04 | **Proposed** |
| [M06](milestones/M06-actions-workflows.md) | Actions, Workflows & Business Services | L | M03–M05 | **Proposed** |
| [M07](milestones/M07-cli-sdk-templates.md) | Developer CLI, SDK & Application Templates | L | M03–M06 | **Proposed** |
| [M08](milestones/M08-v1-release.md) | v1 Production Readiness & GA Decision | XL | M00–M07 | **Proposed** |
| [M09](milestones/M09-visual-builder.md) | Visual Application Builder | XXL | M03,M04,M07; GA after M08 | **Proposed** |
| [M10](milestones/M10-ai-native.md) | AI-Native Development Platform | XL | M07; integrations with M09 | **Proposed** |
| [M11](milestones/M11-cloud-control-plane.md) | Vibress Cloud & Deployment Control Plane | XXL | M07,M08 | **Proposed** |
| [M12](milestones/M12-marketplace-ecosystem.md) | Marketplace, Ecosystem & Platform 2.0 | XL | M05,M08; M11 for cloud flows | **Proposed** |

## v1 minimum and expansion boundaries

**Document authority:** revised English master edition after PR #151 security/architecture review; normative review findings [R01–R16](REVIEW-FINDINGS-2026-11-14.md). Baseline SHA in this document is historical, not an assertion about current production branch after these documentation commits.

The first general-purpose release includes a **minimal authenticated custom action/HTTP endpoint and end-user web page** in addition to generated CRUD/Admin, proven by an external CRM that does not modify kernel. It is **not** blocked on five complete Golden Apps, a Wix-class builder or a complete PaaS. **Mandatory:** existing CMS compatibility plus a newly generated CRM; minimum trusted Module SDK, authenticated REST/OpenAPI/admin, PostgreSQL RLS, CLI, durable job/outbox and independent release review. Real Estate, Booking and Commerce are staged *reference tracks* rather than full GA gates unless a capability is explicitly marketed in GA. See [v1 scope](V1-SCOPE-AND-RELEASE-CRITERIA.md).

## Release boundaries

| Release target | Mandatory milestones | What ships |
| --- | --- | --- |
| **Platform Alpha** | M00–M04 | Nonproduction preview of resource→Postgres→REST/OpenAPI→admin; reviewed threat model and tenant gating |
| **Platform Beta** | M00–M07 | Minimum trusted modules/workflows, external SDK/CLI, CMS + CRM reference fixtures |
| **Framework code-first GA (SemVer TBD)** | M00–M08 | Explicit security/recovery assessment and GO/NO-GO for a self-hosted code-first v1 |
| **Platform Builder** | M09 | Visual model/forms/tables/page construction atop same IR |
| **Platform AI** | M10 | Scoped agents, MCP, skills, approvals and evaluation harness |
| **Vibress Cloud** | M11 | Optional projects and environment deployment control plane |
| **Platform 2.0** | M12 | Marketplace, publisher/revocation program and transparent benchmarks |

## Critical path and verification

`M00 (topology, identity and transaction security spike) → M01 (nonproduction application kernel) → M02 (proved tenant isolation and DB roles) → M03 → M04 → M05/M06/M07 → M08`. Early threat-model/CLI/design prototypes are allowed but do not bypass milestone gates. **First defining test:** a self-contained CRM app with customers/deals/activities, organizations/roles and RLS must boot via public contracts **without importing posts, publications or newsletters, or changing kernel**.

Every milestone requires typed public contracts; CI/build/typecheck; integration/negative tests; compatibility and data migration evidence; recovery/rollout plan; documented deployment and reviewer acceptance. See [Governance](DELIVERY-GOVERNANCE.md) and [Security gates](SECURITY-AND-RELEASE-GATES.md).

## Related documentation

- [Release version, runtime and Studio/Plugin SDK compatibility matrix](RELEASE-VERSIONING-AND-SUPPORT-MATRIX.md)
- [Release evidence, risk status and GO/NO-GO register](RELEASE-EVIDENCE-AND-DECISION-REGISTER.md)
- [Automated roadmap validation instructions](../../scripts/verify-platform-roadmap.mjs)
- [Third review: R26–R34 and 8.0/10 editorial rating](THIRD-REVIEW-AND-RATING-2026-11-14.md)
- [PostgreSQL ACL / RLS privilege threat model](POSTGRES-PRIVILEGE-AND-RLS-THREAT-MODEL.md)
- [App installation trust and external integration contract](APP-INSTALLATION-TRUST-AND-OPERATIONS.md)
- [Rolling upgrade/version-skew compatibility](UPGRADE-COMPATIBILITY-AND-DEPLOYMENT.md)
- [Second review with weighted score and R17–R25](SECOND-REVIEW-AND-SCORECARD-2026-11-14.md)
- [Code-first application runtime and extension contract](APPLICATION-RUNTIME-AND-EXTENSIBILITY.md)
- [Data lifecycle, privacy and operations](DATA-LIFECYCLE-AND-OPERATIONS.md)
- [Review findings and remediation register R01–R16](REVIEW-FINDINGS-2026-11-14.md)
- [Mandatory architecture decision gates](ARCHITECTURE-DECISION-GATES.md)
- [Tenant isolation and migration authority contract](DATA-ISOLATION-AND-MIGRATIONS.md)
- [Explicit v1 release scope and phased delivery](V1-SCOPE-AND-RELEASE-CRITERIA.md)
- [Earlier Arabic overview — informational, not authoritative until synchronized](README.ar.md)
- [Target architecture](PLATFORM-ARCHITECTURE.md)
- [Governance and Definition of Done](DELIVERY-GOVERNANCE.md)
- [Security and production gates](SECURITY-AND-RELEASE-GATES.md)
- [Risk register and dependencies](RISKS-AND-DEPENDENCIES.md)
- [Golden applications and benchmark methodology](GOLDEN-APPLICATIONS.md)
- [Existing-code traceability](EXISTING-ASSETS.md)
- [GitHub milestone issue tracker](MILESTONE-TRACKER.md)

## Evidence separation

Existing [CMS roadmap](../13-roadmap/implementation-phases.md), [plugin platform v3 plan](../08-plugins/plugin-platform-master-roadmap-v3.md), [dependency rules](../01-architecture/dependency-rules.md), [2026-11-13 security review](../archive/SECURITY-REVIEW.md), and [Studio readiness](https://github.com/AbdullahZaher/vibress-studio/blob/main/docs/production-readiness.md) remain authoritative for their own decisions and historical status. This master plan does **not** rewrite them or claim their gates are closed.
