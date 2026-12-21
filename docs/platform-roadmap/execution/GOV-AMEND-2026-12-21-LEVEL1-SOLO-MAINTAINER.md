# GOV-AMEND-2026-12-21-LEVEL1-SOLO-MAINTAINER

- **Policy ID:** `GOV-AMEND-2026-12-21-LEVEL1-SOLO-MAINTAINER`
- **Status:** `ADOPTED_FOR_RESTRICTED_CORE_RC` *(effective upon merge to `main`; does not authorize publication or production)*
- **Effective Date:** `2026-12-21`
- **Approving Authority:** Project Owner (under `AGENTS.md` §1–§2 reserved amendment authority)
- **Scope:** Prospective only — **Level 1 (Solo Maintainer)** governance for restricted `core-rc` Release Candidate distribution of **Vibress `v0.2.0`** (`1_core_cms_framework_ga_m00_m08`).
- **Frozen Engineering Baseline:** `vibress/vibress` `415af59fd4e5440f7b43e0ecc24130740c726544` (tree `ea178ddb97cf65eacad0ff0974b411f63b7a869c`), Core `0.2.0`, Studio `0.1.0` (`8191a94b6e4ba65b896301a3c73da5ed838c789b`), CLI `0.2.0` (`53abed4f94c4a67d40a8b8326d09263612c185be`), Plugins `catalog-v1` (`d896ec5f9788626e19ba4eb634fbf197f7fc959d`), Installer (`88ee57259a09f8ea33a539cb6340ec69567fc8b5`), Themes `1.1.0` (`8ec8d22e3c2132898e4756372bee97caf84f1d7d`), `@vibress/plugin-sdk` `1.2.0-rc.2` (unpublished).
- **Mandatory Holds Preserved:** `PRODUCTION_NO_GO`, `RISK_ACCEPTANCE_NONE`, `RELEASE_AUTHORIZATION_PENDING`, `CORE_RELEASE_PUBLICATION_FROZEN`, `ECOSYSTEM_PUBLICATION_FROZEN`, `M09_M12_DEVELOPMENT_FROZEN`, feature holds (`M04_BATCH_03_RUNTIME`, `DELTA-08`, `P07-RC-C`), `publicationAuthorized: false`, `productionAuthorized: false`, `backupErasureClaim: "NOT_CLAIMED"`.

---

## 1. Amendment Authority & Prospective Scope

Under `AGENTS.md` §1–§2:
- The Project Owner is the final authority for reserved decisions and versioned policy amendments.
- Discretionary internal specialist signatures may be replaced prospectively with evidence-based AI review and deterministic automated tests **only** via an explicit, versioned owner-approved amendment while preserving historical records and genuine legal, regulatory, external-audit, and operational-accountability obligations.
- This amendment applies **prospectively** to restricted `core-rc` Release Candidate distribution only. It does **not** retroactively reinterpret any historical failure or incomplete record, weaken any runtime security control or executable release gate, or waive independent human review for **Level 3 / Production / GA**.

---

## 2. Progressive Governance Levels

### Level 1 — Solo Maintainer *(Scope of this Amendment)*
- **Controls:** One accountable `Project Owner / Solo Maintainer`; mandatory automated CI (`CI` `50884660088` `17/17`, `M03` `50884661499` `19/19`); exact source SHA/tree verification; SHA-pinned independent technical AI reviews (Agent 06, A11); Cosign/OIDC signed artifacts, SBOMs, and provenance; protected release environments; explicit prerelease classification (`--prerelease --latest=false`); documented limitations.
- **Explicitly Prohibited:** Self-certifying as an independent AppSec/DBA/IAM specialist; fabricating human approvals or legal names; retrospective alteration of historical evidence; GA/enterprise/compliance/unrestricted-production claims; release-gate bypass; implicit risk acceptance.

### Level 2 — Maintainer Team *(Not Active)*
- **Transition Criteria:** >=1 additional independent human maintainer/reviewer; peer PR review; delegated repo ownership; documented escalation and security triage capacity.

### Level 3 — Production & Enterprise Governance *(Not Active)*
- **Transition Criteria:** Formal separation of duties; named independent human AppSec/DBA/IAM/Ops owners; active incident response; measured production RPO/RTO & load/soak evidence; external security audit where applicable; explicit contractual/support commitments.

---

## 3. Individual Decision Dispositions

| ID | Canonical Requirement | Owner Action | Technical Evidence | Final Disposition (`core-rc`) | Production / GA Requirement |
| --- | --- | --- | --- | --- | --- |
| `DEC-01` | Architecture & topology | Scoped ratification | Manifest (`14` repos, `19` Studio pins), Linux runtime | `SATISFIED_WITH_VERIFIED_EVIDENCE` | Full production topology qualification |
| `DEC-02 / R40` | Identity & classification | **Release Candidate** (`0.2.0`) | PR #314 Option B (`61/61` JS, `15/15` Py) | `SATISFIED_WITH_VERIFIED_EVIDENCE` | Separate GA version/classification decision |
| `R26` | Function `EXECUTE` Option A allowlist | Ratified Option A | `publicGrants: 0`; PG16 denial tests; CI `17/17` | `PROSPECTIVELY_RESCOPED_FOR_RESTRICTED_RC` | `OWNER_RATIFIED_CONCURRENCE_PENDING` (Named human AppSec + DBA) |
| `R35` | Restricted SQL / views / `FORCE RLS` / `TRUNCATE` denied | Ratified restricted posture | `views: 0`, `forceRls: 18`, `truncateGrants: 0`; CI `17/17` | `PROSPECTIVELY_RESCOPED_FOR_RESTRICTED_RC` | `OWNER_RATIFIED_CONCURRENCE_PENDING` (Named human DBA) |
| `F-012` | Dual-identity topology (`0061` immutable) | Ratified dual-identity | `0061` blob `f7639997…`; two-pub tests | `PROSPECTIVELY_RESCOPED_FOR_RESTRICTED_RC` | `OWNER_RATIFIED_CONCURRENCE_PENDING` (Named human AppSec) |
| `M03 D-01` | Restricted deferral of generic `READY V2` fence | Approved restricted deferral | Agent 05 + Agent 06 concurrence; `M04_BATCH_03_RUNTIME` `503` disabled | `PROSPECTIVELY_RESCOPED_FOR_RESTRICTED_RC` | Explicit M04/M08 completion before enabling |
| `M03 D-02` | Real operator physical recovery | Authorized qualification | `m03-actual-component-pitr.yml` `50884661499` (`19/19`) | `PROSPECTIVELY_RESCOPED_FOR_RESTRICTED_RC` | `OWNER_RATIFIED_CONCURRENCE_PENDING` (Named human DBA + IAM) |
| `M03 D-03` | Trusted-owner posture (`0061` immutable, no `TRUNCATE`) | Ratified restricted posture | `0061` unchanged; no new migration/grants | `PROSPECTIVELY_RESCOPED_FOR_RESTRICTED_RC` | `OWNER_RATIFIED_CONCURRENCE_PENDING` (Named human DBA + IAM) |
| `DEC-03` | Operational accountability | Accepted role: `Project Owner / Solo Maintainer` (RC scope) | Legal identity not inferred; `backupErasureClaim: "NOT_CLAIMED"` | `RC_COORDINATION_ACCEPTED_PROD_REQUIRED` | Named legal operator + incident/privacy accountability before production |
| `DEC-10` | Plugin SDK npm RC publish | **Frozen** | Tarball verified (`1.2.0-rc.2`); `NPM_CORE_RC_PUBLISH_ENABLED=false` | `PENDING_OWNER_PUBLICATION_AUTHORIZATION` | Separate owner publication authorization required (not an independent review) |
| `DEC-11` | Feature holds (`M04_BATCH_03_RUNTIME`, `DELTA-08`, `P07-RC-C`) | Continued freeze | All 3 disabled; `M09–M12` frozen | `SATISFIED_WITH_VERIFIED_EVIDENCE` | Separate review before any activation |
| `G7` | Release & production GO | Preparation only | `GHCR_CORE_RC_PUBLISH_ENABLED=false`; `0` tags/`0` releases | `PENDING_OWNER_RELEASE_AUTHORIZATION` | Separate release GO before RC publish + separate production GO before production |

> Note: Executable release gates (`scripts/evaluate-release-gates.mjs`, `npm-sdk-rc-publish.yml`, `ghcr-publish.yml`) are **unchanged**. Updating `CORE_RC_AGENT06_REVIEW_SHA`, `GHCR_APPROVED_SHA`, `NPM_APPROVED_SHA`, and detached signed release authority remains mandatory before any future publication.

---

## 4. `DEC-03` Restricted RC Accountability Acceptance

- **Accepted Role (RC scope only):** `Project Owner / Solo Maintainer` (legal identity **not** inferred from GitHub username, commit metadata, or prior reports; owner may record legal identity separately when authorizing publication or production).
- **Responsibilities Accepted (coordination level, RC scope only):** Project ownership, product direction, lead maintenance, release management, security coordination, vulnerability reporting & triage, database maintenance coordination, IAM coordination, project infrastructure coordination, monitoring & alerting coordination, backup & recovery coordination, privacy coordination, community support, incident communications, and emergency escalation.
- **Explicitly NOT Established:** Independent AppSec/DBA/IAM certification, unverified specialist qualifications, contractual support/SLA/availability commitments, production RPO/RTO guarantees, or backup-erasure certification (`backupErasureClaim: "NOT_CLAIMED"`).
- **Self-Hosting Operator Boundary:** Independent self-hosting operators remain responsible for their own host OS, TLS/HTTPS, secrets, SMTP, scheduled backups, monitoring, privacy/GDPR compliance, and recovery drills.

---

## 5. Conditional Publication Authorization Stages (`DRAFT — NOT AUTHORIZED FOR EXECUTION`)

Bound to **verified eligible release SHA** (note: integrating this documentation-only file onto `main` creates a new commit SHA; **do not** silently transfer SHA-pinned approvals from `415af59fd4e5440f7b43e0ecc24130740c726544` without owner refresh).

- **P1:** `vibress/cli` `v0.2.0` archive (`53abed4f`) + 64-hex `cli_archive_sha256`.
- **P2:** `@vibress/plugin-sdk@1.2.0-rc.2` via `npm-sdk-rc-publish.yml` (`tag: rc`, OIDC provenance, `npm-production`).
- **P3:** `vibress/plugins/catalog/plugins.json` alignment after P2 only.
- **P4/P5:** Core `v0.2.0` via `ghcr-publish.yml` (`release_channel=core-rc`, `cli_archive_sha256`, `linux/amd64` + `linux/arm64`, 12 SBOMs, Cosign, provenance, GitHub Release created **inside** `ghcr-publish.yml` with `--prerelease --latest=false`).
- **P6:** Official signed installer smoke (`vibress-fetch-release` → `prepare_bootstrap.py` → `install.sh`).
- **P7:** Separate production qualification and separate production GO.
