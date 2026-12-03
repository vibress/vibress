# M03 D-02-A — External recovery authority proof (bounded implementation slice)

**Status:** implementation evidence only; no D-02 completion, P01 acceptance, or production authorization.

## Frozen code and test result

- Implementation commit: `c8b20b56d413c243954eb461e5bde1ae3dca3e03`, tree `bbdcb8564e855854cf8ce601884f6dc947e26f44`.
- Reproducible isolated test-harness commit: `59f43d3bcd467eeb32193dd08ccdcc1b721503a3`, tree `44adcaa5db2db9499f23e39860b1af07be7adcc7`.
- Exact source+test-harness candidate used for the final test run: `59f43d3bcd467eeb32193dd08ccdcc1b721503a3` / `44adcaa5db2db9499f23e39860b1af07be7adcc7` on `readiness/production-go`.
- Test log: [M03-D02-A-RECOVERY-AUTHORITY-TEST-LOG.txt](M03-D02-A-RECOVERY-AUTHORITY-TEST-LOG.txt), SHA-256 `0c2d89fe566aff5b5636f86efdaac467c0da4b77a6d21afc0a68bda476f7e058`.
- Static log: [M03-D02-A-RECOVERY-AUTHORITY-STATIC-LOG.txt](M03-D02-A-RECOVERY-AUTHORITY-STATIC-LOG.txt), SHA-256 `02280a917b977416c8b1804b31922c5edbf1c18cb91bb5ee9af994229dee31bf`.
- Reproducible command: `RECOVERY_AUTHORITY_S3_DISPOSABLE=YES RECOVERY_AUTHORITY_S3_ENDPOINT=http://127.0.0.1:<ephemeral-port> pnpm exec vitest run --config vitest.recovery-authority.config.mjs --no-file-parallelism` (test credentials were ephemeral local-only values). Contract tests: 13 passed. Real S3-compatible persistence tests: 3 passed. Combined result: 2 files, 16 tests passed, 0 failed.
- Typechecks passed for `@vibress/security`, `@vibress/storage-core`, and `@vibress/storage-s3`; targeted ESLint completed with no findings. Toolchain was Node `v26.13.0` / pnpm `11.22.0`; repository engine requests Node `>=24.22.3 <25` (the runtime mismatch is recorded, not waived).
- Documentation evidence maintenance: isolated `scripts/__tests__/m00-completion.test.mjs` passed 6/6; `pnpm verify:m00-evidence` passed (73 artifacts, no errors); `pnpm docs:validate-links docs/platform-roadmap` passed (1,938 relative links). These checks do not expand the runtime acceptance scope.
- The S3-compatible test used a fresh local loopback Silo container, image `sha256:635197cb9f36d01bee221d34d1c7d7960f6a95c48b0b6c01d99cd13bdae51a46`, with a disposable random bucket. The test enables versioning and ten-year default COMPLIANCE object retention, exercises actual `If-None-Match` / `If-Match` writes, provider reconstruction, successor invalidation, and a signed historical-head replay. The container was removed after the run. No PostgreSQL cluster or production service was accessed.
- The two protected migrations, `0061_legacy_cms_publication_identity.sql` and `0065_platform_visual_and_cloud_persistence.sql`, remain unchanged from `origin/main` at this code checkpoint.

## Implemented boundary

`packages/security/src/recovery-authority.ts` adds an Ed25519-signed, runtime-validated proof contract and object-store-backed authority. It binds an unpredictable UUID challenge and short expiry (maximum five minutes) to PostgreSQL identity, backup identity/hash/system identifier/timeline/checkpoint, named PITR target/time/LSN, restored timeline and bounded ancestry digest, external-ledger identity/sequence/head, operation/tenant/resource/column, deterministic manifest/plan/row/receipt/progress digests, and previous/fresh epochs. The verifier checks the pinned public-key fingerprint, exact schema (unknown fields rejected), signature, expiry, exact expectation binding, current external head and revocation state.

The supported S3 adapter now supplies bounded version-history reads and conditional writes. Recovery-authority use fails closed unless the bucket has versioning, default COMPLIANCE retention of at least ten years, and active COMPLIANCE retention on each read/written version. Every signed head version is checked; a stale replay, same-sequence fork, missing history, delete marker, unavailable store, bad signature, or unprotected version is refused. A latest-head CAS is backed by retained S3 versions and append-only event objects. The real Silo test rewrites the signed historical genesis head as the latest object and verifies the authority detects `HEAD_ROLLBACK_OR_FORK`.

## Explicit limits — not satisfied by this slice

1. This module does **not** inspect a PostgreSQL data directory, `backup_label`, WAL archive, timeline history file, restore target, system identifier or `pg_control`. It verifies syntax, signatures, digests and cross-field lineage consistency; the proof issuer currently receives claims from its caller. A trusted restore inspector must derive and authenticate those facts before issuance. A plausible digest is not proof that archived WAL was actually replayed.
2. It does **not** inspect or advance the real independent BACKFILL operation ledger. Ledger values are bound as claims only. The exact plan, receipts, progress and unchanged-data projection still need a trusted source and reconciliation implementation.
3. It is not wired into supported application IAM/READY V2, the privileged operator, a recovery fence, PostgreSQL transactions, a durable repair journal, uncertain-COMMIT reconciliation or application read/write verification. No corrective BACKFILL was executed.
4. Key custody is injected as an Ed25519 `KeyObject`; this slice does not provision or attest a KMS/HSM or separate key owner. Deployment must pin the public key in the operator and keep the signing key, S3 account/bucket administration and credentials independent of the PostgreSQL recovery boundary. The code cannot establish cloud-account ownership or least privilege.
5. S3 retention is deliberately finite. When the configured protection expires, the provider refuses recovery operations; extending/deleting retention or loss of version-history capability is not auto-repaired. The operator must use a separately administered self-hosted S3-compatible service with protected compliance retention. A bucket colocated under the same restore/administrator boundary does not meet the trust assumption.
6. History is bounded at 100,000 versions; exceeding that limit fails closed. This limit and finite retention horizon need operational sizing/rotation design before acceptance.
7. The local Silo run is a persistence/CAS/proof test only—not a PostgreSQL PITR run, restore-lineage acceptance, D-02 acceptance, independent Agent 06 review, or production evidence.

The required next slice is a trusted disposable restore-evidence collector and authoritative external-ledger binding; only after that can the exact supported operator consume a proof. See [M03-D02-FROZEN-OPERATOR-PITR-VERIFICATION.md](M03-D02-FROZEN-OPERATOR-PITR-VERIFICATION.md) for the remaining forward-repair and crash/restart acceptance boundary. No independent Agent 06 review was available or performed for this candidate.
