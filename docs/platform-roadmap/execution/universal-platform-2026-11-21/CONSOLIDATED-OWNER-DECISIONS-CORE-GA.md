# Consolidated Project Owner Decision Package — Core CMS GA (M00–M08)

- **Governance Policy:** `AI_NATIVE_EVIDENCE_BASED_GOVERNANCE_V1` (`GOV-AMEND-2026-11-30-V1`, adopted 2026-11-30)
- **Release Scope:** Core CMS & Code-First Framework GA (`M00–M08` only; M09–M12 frozen/out-of-scope)
- **Verified Baseline:** `readiness/production-go` · `393b2000ad2e79e77f66cb2468f097b22f3934ee` (M03 `48963545725` 19/19 PASS) + Wave 2 Core integration
- **Current Posture:** `PRODUCTION_NO_GO` · `RISK_ACCEPTANCE_NONE` · `RELEASE_AUTHORIZATION_PENDING` · `backupErasureClaim: "NOT_CLAIMED"`

---

## 1. Internal Specialist Reviews Resolved Under `GOV-AMEND-2026-11-30-V1` (No Redundant Human Signatures)

Per `GOV-AMEND-2026-11-30-V1`, discretionary internal human-specialist signatures for `DEC-01`, `DEC-03` (internal engineering ops), `DEC-04`, `DEC-05`, `DEC-06`, and `DEC-07` are replaced by AI Council assessments (Agents 01–12), deterministic automated tests, and independent read-only Agent 06 certification:

- **`DEC-01` (`M00-E02`, `A1`):** Boundary/contract checks (`m00-boundary-contract.test.ts`, `verify:m00-evidence`, `verify:repository-inventory`) + Agent 06 review.
- **`DEC-03` (internal engineering ops):** Assigned to AI operational roles (`Agents 02–05, 07–12`); genuine legal/privacy/on-call accountability preserved in Decision #1 below.
- **`DEC-04` (`R26`, `M02-E10`, `M02-E12`):** Real PG16 non-owner denial tests (`platform-function-privileges.test.ts`, `platform-r26-revocation.test.ts`, `verify:pg-security-inventory`) + Agent 02/03/06 review.
- **`DEC-05` (`R35`):** `platform-view-surface.test.ts`, `FORCE RLS`, and `0078_platform_worker_effect_receipts_retention_rls.sql` + Agent 02/03/06 review.
- **`DEC-06` (`F-012`, `M03-E10`):** Migration `0061` byte-for-byte immutable; live PG16 two-publication CMS+Studio upgrade & `pg_dump`/`pg_restore` parity verified (`m03-e10-two-pub-f012-upgrade-restore.test.ts` PASS).
- **`DEC-07` (`M03 D-01/D-02/D-03`):** Live PG16.16 + MinIO S3 PITR rewind to timeline 2 + authenticated `FORWARD_REPAIR` verified (`m03-backfill-pitr-forward-repair.test.ts` 4/4 PASS, 0 skipped; M03 CI `48963545725` 19/19 PASS).

---

## 2. Genuine Project Owner Decisions Required (Reserved Authority Only)

| # | Decision / Gate | Exact Owner Decision Required | Current Hold |
| --- | --- | --- | --- |
| **1** | **Legal, Privacy, Incident & Support Accountability** (`DEC-03`, `M00-E11`, `A7`, `M08-E09`) | Designate accountable human escalation/operator coverage for GDPR/privacy offboarding, security incident response, key revocation, organizational IdP operations, worker-receipt retention/legal-hold policy, and customer-facing support commitments (or restrict release scope to self-hosted preview). | `PENDING` (`backupErasureClaim: "NOT_CLAIMED"`) |
| **2** | **Product & Version Alignment** (`DEC-02`, `R40`, `A2`, `M08-E09`) | Authorize unified `1.2.0` SemVer baseline matching `ADR-013` Host `1.2.0`, `@vibress/*` namespace, and Compose `${VIBRESS_VERSION:-1.0.0}` reconciliation (do not issue a conflicting `v1.0.0` tag). | `UNCHANGED_PENDING_AUTHORIZED_OWNER_APPROVAL` |
| **3** | **Production DB Privilege/Grant & Final `R26`/`R35`/`F-012`/`M03` Policy** (`DEC-04/05/06/07`, `M02-E10`, `M02-E12`, `G0`) | Authorize permanent `R26` least-privilege non-owner role & `FUNCTION EXECUTE` allowlist policy, `R35` `security_invoker = true` view policy, `F-012` dual-identity topology (`0061` immutable), `M03 D-01/D-02/D-03` final acceptance, and any production DB grant/role change ticket. | `PENDING` (`0061` & `0065` immutable; no `SUPERUSER`) |
| **4** | **M04 Batch 03 Runtime & Feature Holds** (`DEC-11`) | Confirm keeping `M04 Batch 03 Runtime` `"DISABLED"` (`503`), `DELTA-08` disabled, and `P07-RC-C` disabled on `main`/production (or separately authorize isolated staging activation after `G1`/`G2`). | `DISABLED` |
| **5** | **Public npm SDK & OCI Publication** (`DEC-10`, `M07-E09`, `G6`) | Authorize transitioning approved public SDK packages from `"private": true` to publishable and publishing controlled `1.2.0-rc.x` artifacts (npm with provenance + signed OCI) after `DEC-02`. GA tags remain prohibited before `G7`. | `PENDING` (`72/72` private) |
| **6** | **Remote Submission & Merge to `main`** (`FINAL-OWNER-AUTHORIZATION-PACKAGE.md`) | Explicitly authorize controlled remote submission and merge of the frozen Core GA candidate into `main`. | `PENDING` |
| **7** | **External Procurement / Spending** (`M08-E01`, `M07-E11`) | Authorize external third-party OWASP ASVS 5.0.0 security audit engagement and external human developer trial recruitment/facilitation. | `PENDING` |
| **8** | **Final Core GA Release Authorization & Formal Closure** (`DEC-08` `A1–A8`, `DEC-09` `G0–G7`, `M08-E07`, `M08-E08`) | Record explicit Project Owner `GO`/`NO-GO` decision on `G7` for Core GA (`M00–M08`), record `ownerAuthorization` URLs for formal Epic closure (`formallyClosed: true`), and approve any explicit risk acceptance. | `PRODUCTION_NO_GO` · `RISK_ACCEPTANCE_NONE` · `RELEASE_AUTHORIZATION_PENDING` |

---

## 3. External Dependencies Preparation Summary

- **External OWASP ASVS 5.0.0 Audit (`M08-E01`):** Scoped runtime security evidence pack, `POSTGRES-SECURITY-INVENTORY.json` (78 migrations, 0 public/default/truncate/references grants), `SECURITY-FINDINGS-REGISTER.md`, and live PG16/Redis/S3 isolation/PITR suites are ready on `readiness/production-go`. Blocked on final frozen candidate CI + external auditor engagement (Decision #7) + `R26`/`R35`/`F-012` production policy (Decision #3).
- **External Developer Trials (`M07-E11`):** `DX-01`–`DX-09` harness (`scripts/platform/dx/crm-adoption-baseline.mjs`) is prepared; requires ≥3 independent clean installs by external developers. Blocked on public SDK `-rc` publication (`DX-08`, Decision #5) and external participant facilitation (Decision #7).
- **Public SDK / OCI Publication (`M07-E09`, `R40`):** All 72 packages are currently `"private": true`, `@vibress/platform-kernel` and `@vibress/schema-engine` require compiled declared entrypoints if published, Compose fallback `${VIBRESS_VERSION:-1.0.0}` requires `R40` alignment (Decision #2), and signed npm/OCI provenance requires Decision #5.
- **Dedicated Linux Benchmark Environment Proposal (`M08-E03` / `M08-E04` — Pending Owner Approval, Zero Spend Incurred):**
  - **Target host (per immutable `M08-E03-A11-PERFORMANCE-BUDGETS-v1.md`):** 1× dedicated Linux VM, **4 vCPU / 8 GiB RAM / 40 GB NVMe SSD**, Ubuntu 24.04 LTS, Docker Engine 24+ / Compose v2, Node `24.22.3`, PostgreSQL `16.16`, Redis `7`.
  - **Load generator host:** 1× separate Linux VM in the same region/LAN, **2 vCPU / 4 GiB RAM**, p95 RTT ≤5 ms, generator CPU <70%.
  - **Estimated ephemeral cost (6–8 hours wall time covering setup + 3h 35m load phases + M08-E04 physical RPO/RTO drill + teardown):** ~\$1.50–\$3.00 total on-demand (e.g., AWS `c7i.xlarge` ~\$0.178/hr + `c7i.large` ~\$0.089/hr ≈ \$2.15 for 8h; or Hetzner `cpx31` + `cpx21` hourly ≈ <\$0.50). Destroyed immediately after raw artifact archival. No external spending will be incurred without explicit Project Owner authorization.
