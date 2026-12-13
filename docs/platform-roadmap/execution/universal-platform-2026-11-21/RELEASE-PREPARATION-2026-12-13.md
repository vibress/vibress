# Release Preparation — Frozen Candidate (no publication performed)

**Candidate:** `c66405c79f802a5b0c390bb233275227e6cc0baf` · tree `24a16576cb5efc8ae38b76a71be0d28f01695adf` · branch `readiness/production-go` · version `1.2.0` (`package.json`)
**Posture:** `PRODUCTION_NO_GO` · `RISK_ACCEPTANCE_NONE` · `RELEASE_AUTHORIZATION_PENDING` · `backupErasureClaim: NOT_CLAIMED`
**Scope:** Core M00–M08 only. This file prepares artifacts/procedures for post-authorization execution; **nothing here was published, tagged, merged, or deployed.**

## 1. Artifact inventory (existing, verified present in-tree)

| Artifact | Source | Notes |
| --- | --- | --- |
| API image | `docker/api.Dockerfile` | CI `container-scan` green; digest-pinned consumption via `compose.dist.yml` `${VIBRESS_API_DIGEST:?}` |
| Worker image | `docker/worker.Dockerfile` | `${VIBRESS_WORKER_DIGEST:?}` |
| Web image | `docker/web.Dockerfile` | `${VIBRESS_WEB_DIGEST:?}` |
| SPA images (admin/portal) | `docker/spa.Dockerfile` | `${VIBRESS_ADMIN_DIGEST:?}`, `${VIBRESS_PORTAL_DIGEST:?}` |
| Gateway image | `docker/gateway.Dockerfile` (base `nginxinc/nginx-unprivileged:1.31-alpine`) | `${VIBRESS_GATEWAY_DIGEST:?}` · compose base services `postgres:16-alpine`, `redis:7-alpine` are tag-pinned (not digest-pinned) |
| Deployment composition | `compose.dist.yml` | App images digest-required (fail-closed when digest env unset); base services tag-pinned |
| SDK pack | `@vibress/plugin-sdk` (`"private": true`, 72/72 packages private) | Publication requires Decision D5 |
| SBOM / descriptor tooling | `scripts/collect-oci-sbom.py`, `scripts/reconcile-cyclonedx-sbom.py`, `scripts/release-descriptor.mjs`, `scripts/release-publisher.mjs`, `scripts/preflight-container-release.py` | Bind plan↔SBOM↔compose↔OCI digests; run post-D5/D2 only |
| Gate evaluator | `scripts/evaluate-release-gates.mjs` | Run at handoff: sha/tree verified, `ledgerErrors: []`, posture `PRODUCTION_NO_GO` (saved as `the handoff workspace (gate-evaluation-core.json)` in the handoff workspace) |

Version note: root `package.json` is `1.2.0` (matches ADR-013 Host `1.2.0`); formal tag decision is D2. No `v1.0.0` tag must be issued.

## 2. Installation procedure (existing)

- **One-command installer:** `scripts/install.sh` (see `docs/deployment/INSTALLER.md`): linux/darwin × amd64/arm64 preflight (Docker Engine + Compose v2, OpenSSL, disk/memory), SHA-256 `SHA256SUMS` + Cosign verification hooks, secrets via `openssl rand` (24–32 B) into `.env` (`chmod 600`), idempotent with `.vibress-install.lock`, preserves existing `.env`/volumes, zero silent host mutation.
- **Developer quickstart:** `docs/DEVELOPER-QUICKSTART-AND-UPGRADE.md` (SDK scaffold via `cliInitApplication`, public-imports-only boundary).

Pre-authorization status: procedures exist and are documented; executing an install against production requires D8 (+ D1 operator designation).

## 3. Upgrade procedure (existing contract)

`docs/platform-roadmap/UPGRADE-COMPATIBILITY-AND-DEPLOYMENT.md` — proposed operational contract (not a verified automatic rollback mechanism):

1. Inventory/preflight (schema version, data volume, privileges, active jobs, module graph, backups, support window).
2. Expand (additive schema via distinct installer with lock/timeout + rollback/forward-fix path).
3. Deploy compatible code (rolling API/worker/web; old+new coexist).
4. Backfill (bounded/idempotent, stop/resume).
5. Contract only after old clients/workers retired (irreversibility + risk sign-off).
6. Observe/restore (measured RPO/RTO; prefer forward-fix for destructive changes).

Abort invariants: rollback only while schema remains compatible with the prior runtime; installer authorization separate from app credentials; permission errors abort activation. Evidence requirements: digests, version matrix, migration-plan SHA, signed approval, cross-boundary tests — at this candidate, CI/M03 green covers build/test/recovery-mechanism evidence; **signed approval (D8), rollback artifacts/thresholds, and staging recovery measurements remain outstanding** under D1/D8 and cannot be satisfied pre-authorization.

## 4. Rollback procedure (existing precedence; thresholds pending)

`docs/platform-roadmap/execution/INFRASTRUCTURE-DEPLOYMENT-AND-RECOVERY-RUNBOOK.md` §§D–E:

- **Precedence:** stop canary → roll back **image** (not irreversible schema/data) when compatible → forward-fix preferred for destructive changes → restore from verified backup only with disclosed data-loss risk.
- **Gaps requiring owner assignment before production rollout (D1):** concrete SLO numbers, named on-call owner, observation window, and automatic rollback thresholds are currently `UNSET` (runbook status `BLOCKED` for monitoring/rollback rows). No production rollout may proceed until D1 assigns these.
- Rollback is **tested, non-destructive, and correlated to immutable digest** as the acceptance bar (M03 physical PITR/recovery evidence at this candidate supports the mechanism; operational thresholds remain D1).

## 5. Post-authorization execution sequence (NOT executed)

1. Record D1–D8 outcomes in `FINAL-OWNER-DECISION-REGISTER.md` (updates evaluator inputs; re-run `evaluate-release-gates.mjs --scope=1_core_cms_framework_ga_m00_m08` — expect gates to move only with signed records).
2. D2: tag `v1.2.0` (no GA tag before D8 if sequencing requires `-rc` first per D5).
3. D5: build images from `docker/*.Dockerfile`, generate SBOM (`collect-oci-sbom.py`), promotion plan, publish with provenance, record digests into `.env` for `compose.dist.yml`.
4. D6: merge `readiness/production-go` → `main` via existing integration PR; re-run CI on merge result (evidence-based, required by D6 condition).
5. D1/D8: assign SLOs/on-call/thresholds; install via `scripts/install.sh` (checksums + signatures), then upgrade-contract phases §3 with monitoring window §4.
6. D7 (as authorized): external ASVS audit, benchmark environment, developer trials — archive reports as evidence; material findings return to owner before any scope expansion.

**Holds preserved throughout:** `M04 Batch 03 Runtime` `DISABLED`, `DELTA-08` disabled, `P07-RC-C` disabled, `backupErasureClaim: NOT_CLAIMED`, migration `0061` immutable.
