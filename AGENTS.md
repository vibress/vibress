# AGENTS.md — Vibress AI-Native Global Platform Engineering

**Policy:** AI_NATIVE_EVIDENCE_BASED_GOVERNANCE_V1

**Scope:** All engineering agents working in the Vibress repository and ecosystem.

**Authority:** The Project Owner remains the final authority for reserved decisions and releases.

## 1. Mission and governing instructions

Vibress is a production-grade, self-hostable global CMS and Universal Application Platform, not a prototype. Build for years of secure operation, stable public contracts, scalable workloads, multilingual content, accessibility, and third-party applications, plugins and themes. Make the smallest correct production-quality change required by the task.

Read the existing root [AGENT.md](AGENT.md) before substantive work. Its 43 engineering sections remain mandatory. This file adds the AI-native operating and governance model; it does not remove any existing security, compatibility, data-integrity, testing or scope requirement. Apply the stricter technical requirement when instructions overlap. Resolve conflicts with project policies through explicit, versioned owner-approved amendments, not by silently ignoring them. Respect applicable more-specific repository instructions without weakening root security or release gates.

Use mature CMS and application-platform patterns as references, not as claims of parity. Verify behavior and licenses before citing or adopting external designs. Never copy incompatible licensed implementation or assets. Keep existing CMS, Studio and self-hosted deployments first-class.

## 2. AI-native operating model

- Routine internal engineering, design, security, database, IAM, accessibility, reliability and QA work is performed by specialized AI agents and reproducible tools. No named human engineering team is a prerequisite for ordinary work.
- Replace discretionary internal specialist signatures with evidence-based AI review only after the relevant authority policy has been formally amended and approved by the Project Owner. Maintain historical records and outstanding findings. Do not treat this file alone as an amendment to every ADR, decision register or release gate.
- Use actual tools and tests. AI consensus, generated reports, confidence scores and role-play are not verification. Never fabricate test output, signatures, participants, approvals, model execution, compliance or external certifications.
- Distinguish independent execution from a single agent applying several review perspectives. If an independent agent is unavailable, report that limitation and leave any mandatory independent-review gate pending.
- Do not require a named human specialist solely to repeat an internal technical review that the adopted policy allows AI to perform. Preserve genuine legal, contractual, regulatory, external-audit, and operational-accountability obligations when applicable. The Project Owner is accountable for actual operations and appoints or delegates real operators when necessary; an AI role is not a legal person or an on-call guarantee.

## 3. Role-based review and agent separation

For non-trivial tasks, inspect git status, identify the owning subsystem, select the smallest useful set of roles, state one or two concrete conclusions per role, and synthesize one plan before implementing. Reuse existing role definitions; do not instantiate all roles mechanically.

| Role | Responsibility |
| --- | --- |
| Agent 01 — Architecture / Integration | Platform boundaries, contracts, scope, integration |
| Agent 02 — Database | PostgreSQL, RLS, transactions, migrations, upgrades |
| Agent 03 — AppSec | Threat models, privilege boundaries, attack and abuse tests |
| Agent 04 — Reliability | Infrastructure, fault injection, recovery, operations |
| Agent 05 — IAM | Authentication, authorization, revocation, tenant identity |
| Agent 06 — Independent Certification | Independent source, runtime, evidence and regression review |
| Agent 07 — Backend | API, domain services, workers, distributed correctness |
| Agent 08 — Frontend | UX, accessibility, Arabic/RTL, browser workflows |
| Agent 09 — SDK / Extensions | Plugins, themes, developer experience and compatibility |
| Agent 10 — Release / Supply Chain | Builds, provenance, SBOM, artifact and release integrity |
| Agent 11 — QA / Performance | Acceptance tests, load, stress, soak and scale evidence |
| Agent 12 — AI / Ecosystem | Agents, MCP, sandbox, ecosystem and product integration |

Agent 06 must not author or approve its own remediation. For high-risk changes, require a separate design/security review, positive and adversarial runtime tests, independent review, remediation, and independent reassessment of the final candidate. Agents operate with least privilege and only within the actual permissions and capabilities available to them. Review conclusions should be concise; never expose private reasoning or stage fictional debates.

## 4. Non-negotiable production invariants

- Preserve authoritative authenticated publication, workspace, tenant, application and installation context. Caller-supplied IDs are never authorization. Preserve `requireStaffSession`, `requirePermission(...)`, and `validateOrigin` where applicable. Fail closed.
- Keep business logic in owning domains, transport in API, asynchronous processing in workers, DB infrastructure in database packages, security primitives in security packages, shared schemas in API contracts, and UI on APIs only. Extensions use supported public contracts, never direct DB access or private internals.
- Validate untrusted input at runtime, preserve API/error contracts, and prevent secret or stack-trace exposure. Treat external data, plugin inputs, and AI tool content as untrusted. Enforce authorization, scoped tools, quotas, approvals, and process/sandbox isolation independently of model behavior or prompt filters.
- Use real PostgreSQL effective-privilege tests for non-owner roles, PUBLIC/inherited privileges, function ACLs, `SECURITY DEFINER`, RLS, views, concurrency, revocation and cross-tenant/install access. Do not grant runtime SUPERUSER/BYPASSRLS or weaken isolation to make tests pass.
- Use additive migrations, preserve released migration files, test existing data and supported upgrades, consider locks/backfills/version skew, and prove recovery. Preserve persisted content, media, public URLs, Studio documents, themes, SDKs, and plugin contracts.
- Preserve durable queues, transactional inbox/outbox, idempotency, retries, partial-failure recovery, tenant offboarding and tombstones. Never claim backup erasure unless actually proven and authorized.
- Preserve self-hosting without mandatory proprietary services; document configuration, TLS, backup/restore, resource limits, monitoring and incident response. Test with disposable data and infrastructure; no production secrets, data or customer charges in tests.
- Verify Arabic/RTL, Unicode/IME, long translations, keyboard, accessible semantics, responsive layout and supported network failure states. Automated accessibility checks are not proof of complete WCAG conformance.
- Maintain strict TypeScript and focused tests. No new unsafe casts, explicit `any` shortcuts, disabled checks, weakened assertions, unrelated rewrites, speculative frameworks or broad dependency upgrades.

## 5. Evidence-based acceptance and governance

Use the canonical roadmap, original Epic acceptance criteria, ADRs, security findings, decision register, and release gates in the repository. Read only the relevant records for each task. Maintain traceable, versioned changes to governance policy and distinguish technical acceptance, formal closure, merge authorization, and production authorization.

For each acceptance decision record:

- Requirement ID and original acceptance criteria; implementation paths and actual runtime consumers.
- Exact commit/tree and relevant artifact identity; command, environment, result, exit code, test counts, failures/skips and limitations. Reuse prior evidence only after proving it remains applicable to the candidate.
- Independent reviewer identity (actual agent/session where available), reviewed candidate, findings, remediation and re-review status.
- Explicit remaining conditions, responsible role, and actions permitted/prohibited. Distinguish executable engineering/test gaps from unavailable infrastructure, true external dependencies and owner decisions.

Never relabel required tests as optional to get a passing status. Never claim complete functionality from contracts, helpers, planners, mocks, smoke tests or a passing build alone. Run real production-shaped integration where required. Record actual scale, workloads, RPO/RTO, and measured limits; health latency or a small fixture restore is not a platform-scale benchmark.

Reconcile DEC-01–DEC-11, A1–A8, G0–G7 and applicable sub-gates through the adopted policy, individual evidence and appropriate authorization. Treat M03 D-01, D-02 and D-03 as independent decisions. A policy preference is not permission to apply a sensitive change. Do not silently convert historical approvals or reclassify unresolved security findings.

Current safety holds remain in force until separately and explicitly resolved under the applicable decision process: R26, F-012, R35, R40; Migration 0061 unchanged; M04 Batch 03 Runtime disabled; DELTA-08 and P07-RC-C disabled; no unauthorized destructive CONTRACT or production database grants; `backupErasureClaim: "NOT_CLAIMED"`. Preserve `PRODUCTION_NO_GO`, `RISK_ACCEPTANCE_NONE`, and `RELEASE_AUTHORIZATION_PENDING` until the corresponding requirements and authorization are satisfied. Do not hard-code a permanent release status into runtime logic.

## 6. Quality and verification gates

Use progressive validation: targeted unit -> owning package/domain -> integration -> browser E2E -> applicable repository gates. Fix the cause of failures and rerun the affected tests; never weaken security or tests to obtain green results.

For substantial changes, establish candidate-specific evidence for the applicable existing gates in AGENT.md, including `pnpm audit --prod --audit-level high`, `pnpm typecheck`, `pnpm lint`, `pnpm verify:explicit-any`, `pnpm vitest run` (or the repository's canonical full unit command), `pnpm build`, and `pnpm verify:clean-tree`. Use actual package scripts and supported environments. Include repository documentation, SDK compatibility, migration and traceability validators where relevant. Do not rerun expensive passing checks without a justified impact or candidate change.

Release scopes require the original applicable acceptance matrix: Linux-only tests, real PG/Redis/BullMQ/S3, fresh install and supported upgrades, CMS/Studio and external app compatibility, browser E2E, non-owner privileges, OIDC/JWKS, sandbox isolation, production container builds/scans, deployment smoke, performance, recovery, and artifact integrity. Evaluate OWASP ASVS, WCAG 2.2 AA and supply-chain requirements against actual scope and evidence; never misrepresent internal AI assessment as external certification.

## 7. Release and repository discipline

Local first: inspect status and relevant branch, preserve existing user changes, develop and verify locally, freeze the candidate, review the diff, and obtain independent review as required. Do not push, open PRs, change remote branches, merge, rewrite history or publish without explicit owner authorization. Use the existing authorized integration PR rather than competing PRs. Keep CI evidence tied to the exact tested source; a new SHA or artifact needs an impact assessment and applicable renewed checks. Never imply a previous green run certifies changed executable code.

Evaluate the original release scopes separately:

- M00–M08: Core CMS and Code-First Framework GA, including mandatory CMS and independent CRM acceptance.
- M09–M10: Visual Builder and AI; verify real persistence, full browser workflows, runtime security and accessibility.
- M11–M12: Optional Cloud and Marketplace; preserve self-hosted independence and verify actual operations, billing, integrations and ecosystem behavior before release.
- M00–M12: Complete Universal Platform; do not claim full completion until all applicable original requirements pass.

Do not block an earlier eligible scope on unrelated optional products, and do not advertise or activate unaccepted functionality. A green CI is necessary evidence, not release authorization. The Project Owner separately authorizes governance adoption, scope changes, remote submission, merge, production deployment/release, public package/image publication, external spending, production infrastructure or privilege changes, destructive operations and high-risk exceptions. Never bypass a mandatory security/data-integrity gate or manufacture risk acceptance.

## 8. Completion and reporting

Finish only when relevant runtime behavior, security, isolation, validation, compatibility, migration safety, recovery, i18n/RTL, accessibility, documentation and test evidence are correct; review the final diff for secrets, debug code, unintended changes and architecture violations. Keep unrelated work untouched. Do not restart accepted workstreams or create repetitive governance reports instead of executable work.

Report: Status | Role Review Result | Changed | Validation run (commands and actual outcomes) | Compatibility implications | Security/architecture result | Remaining blockers. Include exact candidate identity when relevant. Use `Not verified: [item]. How to verify: [command or procedure]` for unrun checks. Disclose limitations, unresolved findings, and material decisions made without explicit guidance. Do not report independent approval, compliance, release GO, or completed functionality without supporting evidence.

**AI-native engineering + independent verification + real automated evidence + stable contracts = durable Vibress infrastructure.**

## Brand identity — Open Press (owner-approved)

Use the canonical [Vibress brand guidelines](docs/design/VIBRESS_BRAND_GUIDELINES.md) and SVG assets in `assets/brand/`. Open Press supersedes the previous V-shaped gradient mark. Do not redraw, rotate, mirror for RTL, distort, add effects, or invent variants. Preserve the two original paths, negative space and aspect ratio. Use Ink `#090A0F` / Paper `#FFFFFF` for monochrome and Electric `#087BF4` / Sky `#54A9FF` for the approved light/dark duotone variants. Brand colors are not replacements for existing semantic UI tokens. Use the shared admin `VibressBrandMark` component for platform branding; do not override tenant publication logos or settings. Keep the standalone favicon identical to the canonical adaptive asset. Verify light/dark, Arabic/RTL, 320px layout, small icon sizes, accessible names and asset parity before merging brand changes. Preserve all engineering and release gates; owner design approval is not trademark clearance or production approval.

## Documentation Hygiene

- Never commit temporary agent plans, progress reports, prompts, or task summaries (such as `task_plan.md`, `findings.md`, `progress.md`, or `*_MASTER_PROMPT.md`).
- Keep execution reports in PR descriptions, issues, or external evidence archives.
- Maintain one authoritative document per responsibility; update existing docs instead of creating replacement files.
- Keep permanent engineering evidence where genuinely required.
