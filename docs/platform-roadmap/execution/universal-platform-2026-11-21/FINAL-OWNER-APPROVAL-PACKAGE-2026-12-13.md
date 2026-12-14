# Consolidated Project Owner Approval Package — Core GA (M00–M08)

**Candidate:** code `cd1bcb03c8dd7f96121620e6a01ec5ace6a2d85f`, frozen record `c66405c79f802a5b0c390bb233275227e6cc0baf` · tree `24a16576cb5efc8ae38b76a71be0d28f01695adf` · branch `readiness/production-go`
**Scope:** Core CMS & Code-First Framework GA (M00–M08). M09–M12 frozen/out-of-scope.
**Governance:** `GOV-AMEND-2026-11-30-V1` (adopted 2026-11-30). Internal specialist signatures replaced by AI Council + Agent 06 + deterministic tests; owner-reserved authority below is unchanged.
**Evidence at this candidate:** CI `49136653724` success (4/4 jobs) · M03 `49136661347` + `49136641368` (19/19 each) · M08 staging closure 3/3 · Agent 06 independent PASS · gate evaluator: `ledgerErrors: []`, all gates `PENDING_EPIC_EVIDENCE` pending signed records below.
**Current posture:** `PRODUCTION_NO_GO` · `RISK_ACCEPTANCE_NONE` · `RELEASE_AUTHORIZATION_PENDING` · `backupErasureClaim: NOT_CLAIMED`. **Nothing in this package is granted until the owner signs.**

---

## Decisions requested (exact actions, consequences, remaining conditions)

### D1 — Operational accountability designation
**Action:** Designate accountable human coverage (or named delegate) for privacy/offboarding execution, incident response, key revocation, organizational IdP operations, receipt retention/legal-hold policy, and support commitments — or restrict this release to self-hosted preview without hosted support claims.
**Consequence of GO:** Accountable coverage exists for `M00-E11`/`M08-E09` obligations; retention/legal-hold implementation (`M02-E11`, currently unimplemented by design) and key-rotation recertification (`M02-E14`, also needs D3) may proceed as follow-up changes under that coverage. Designation alone implements neither.
**Remaining conditions:** `backupErasureClaim` stays `NOT_CLAIMED` until physical backup erasure is proven; named coverage must be real people/processes, not AI roles.

### D2 — Version baseline `1.2.0`
**Action:** Authorize unified SemVer `1.2.0` (root `package.json` already `1.2.0`; Host `1.2.0`) and reconcile Compose `${VIBRESS_VERSION:-1.0.0}` fallback to `1.2.0`; prohibit any conflicting `v1.0.0` tag.
**Consequence of GO:** `R40`/`A2` metadata gates unblock; release descriptor can bind tag `v1.2.0`.
**Remaining conditions:** GA tag still requires D8; `-rc` artifacts require D5.

### D3 — Final security/topology policy acceptance (R26 · R35 · F-012 · M03 D-01/D-02/D-03)
**Action:** Accept, as final production policy: R26 least-privilege non-owner roles + `FUNCTION EXECUTE` allowlist; R35 `security_invoker = true` view surface; F-012 dual-identity topology with migration `0061` immutable; M03 D-01/D-02/D-03 technical acceptance. Authorize any resulting production grant/role-change ticket (no `SUPERUSER`/`BYPASSRLS`).
**Consequence of GO:** `M02-E10`, `M02-E12`, `M03-E06/E09/E10` policy blockers clear; `0061`/`0065` remain byte-immutable.
**Remaining conditions:** Grants executed only via change ticket with negative tests; holds in D4 unaffected.

### D4 — Feature-hold confirmation
**Action:** Confirm `M04 Batch 03 Runtime` stays `DISABLED` (503), `DELTA-08` disabled, and `P07-RC-C` disabled on `main`/production (or separately authorize isolated staging activation after `G1`/`G2`).
**Consequence of GO (confirm):** No runtime surface change; holds persist post-release.
**Remaining conditions:** Activation, if ever authorized, is a separate change with its own gates.

### D5 — Public SDK/OCI publication (`-rc`)
**Action:** Authorize flipping approved public SDK packages from `"private": true` and publishing controlled `1.2.0-rc.x` artifacts (npm with provenance, signed OCI digests) after D2.
**Consequence of GO:** `M07-E09` unblocks; external developer trials (`M07-E11`) become schedulable.
**Remaining conditions:** No GA tag before D8; descriptor/SBOM bindings must verify (`scripts/release-descriptor.mjs`).

### D6 — Remote submission & merge into `main`
**Action:** Explicitly authorize controlled remote submission and merging `readiness/production-go` @ `c66405c7` into `main` via the existing integration PR path.
**Consequence of GO:** `main` carries the frozen candidate; further work branches from it.
**Remaining conditions:** Merge only after D3/D8 as the owner directs; CI must be green on the merge result (re-run then is evidence-based, not repetition).

### D7 — External spend authorization
**Action:** Authorize (a) external OWASP ASVS 5.0.0 audit engagement (`M08-E01`) and (b) dedicated Linux benchmark environment (`M08-E03/E04`: 4 vCPU/8 GiB + generator VM, ~\$0.50–\$3 ephemeral, destroyed after archival) and (c) external trial facilitation (`M07-E11`).
**Consequence of GO:** External evidence collection may proceed; findings feed D8 re-confirmation if material.
**Remaining conditions:** Zero spend without this signature; benchmark/audit reports must be archived as evidence.

### D8 — Core GA release authorization + formal epic closure
**Action:** Record explicit `GO`/`NO-GO` for Core GA `G7`; if `GO`, record `ownerAuthorization` references per epic (enabling `formallyClosed: true` for epics whose blockers are resolved per `RELEASE-LEDGER-RECONCILIATION-2026-12-13.md`) and any explicit risk acceptance.
**Consequence of GO:** `PRODUCTION_NO_GO` lifts for the Core scope only. Formal epic closure additionally requires recording per-epic `ownerAuthorization` references (D8 action) — GO alone closes nothing. `NO-GO` leaves all holds intact.
**Remaining conditions:** M09–M12 remain frozen; `backupErasureClaim` remains `NOT_CLAIMED` until separately proven.

---

## What approval does NOT do

- Does not publish packages/images, deploy to production, merge, or spend — each requires its decision above (D5/D6/D7/D8 respectively) plus the release-preparation sequence in `RELEASE-PREPARATION-2026-12-13.md`.
- Does not activate `M04 Batch 03`, `DELTA-08`, or `P07-RC-C` (D4).
- Does not create backup-erasure claims, risk acceptance, or hosted-support promises beyond D1 designations.

## Authorization record (to be completed by the Project Owner)

| Decision | GO / NO-GO | Record URL / signature reference | Date |
| --- | --- | --- | --- |
| D1 Operational accountability | ☐ GO ☐ NO-GO | | |
| D2 Version `1.2.0` baseline | ☐ GO ☐ NO-GO | | |
| D3 R26/R35/F-012/M03 policy | ☐ GO ☐ NO-GO | | |
| D4 Feature holds confirmed | ☐ GO ☐ NO-GO | | |
| D5 SDK/OCI `-rc` publication | ☐ GO ☐ NO-GO | | |
| D6 Merge into `main` | ☐ GO ☐ NO-GO | | |
| D7 External spend | ☐ GO ☐ NO-GO | | |
| D8 Core GA authorization + closure | ☐ GO ☐ NO-GO | | |

*Prepared for Project Owner decision. Technical evidence: CI `49136653724`, M03 `49136661347`/`49136641368`, M08 3/3, Agent 06 PASS — see `RELEASE-LEDGER-RECONCILIATION-2026-12-13.md`. No authorization is represented as granted by preparation of this package.*
