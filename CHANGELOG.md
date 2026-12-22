# Changelog

All notable changes to the **Vibress** publishing platform will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [0.2.1] - Unreleased (Corrective Release Candidate)

Corrective Release Candidate addressing the least-privilege disaster recovery defect discovered during published `v0.2.0` qualification. Not yet published and not production-certified (`PRODUCTION_NO_GO`).

### Fixed
- **Least-Privilege Disaster Recovery (`scripts/restore.sh`, PR #323)**:
  - Removed `GRANT ALL ON SCHEMA public TO public;` and replaced it with `REVOKE CREATE ON SCHEMA public FROM PUBLIC;` so non-owner runtime roles (`vibress_app`, `vibress_worker`) never inherit schema `CREATE` on PostgreSQL 15/16.
  - Added a transactional `REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC` loop across all non-`pg_trgm` functions in schema `public` after restoring `pg_dump --no-owner --no-privileges` archives, eliminating default `PUBLIC EXECUTE` grants that caused `provisionRuntimeRole` to fail closed.
  - Preserved invoker-only `pg_trgm` extension routines via strict `pg_depend` (`classid = 'pg_proc'`, `refclassid = 'pg_extension'`, `deptype = 'e'`, `extname = 'pg_trgm'`) filtering.
  - Added operator guidance to run `node dist/migrate.js` with owner credentials to reconcile `vibress_app` and `vibress_worker` before starting `api`/`worker` against a freshly restored database. Startup remains fail-closed (`assertDatabaseSchemaReady`) until roles are reconciled.
  - Existing signed backup archives remain compatible; zero released migrations or privilege verifiers changed.
- **Ecosystem Integration CI (`.github/workflows/ecosystem-integration.yml`)**: Poll `$BASE/api/health/ready` instead of `$BASE/nginx-health` after `cli restart` to prevent premature `502` responses before `api` finishes booting.

### Compatibility Notes
- **Published `v0.2.0` is NOT patched retroactively** and remains immutable (`bd159bfa8931c8fbee707e67d1a014996cf86bf7`).
- **Installer Cosign compatibility:** `vibress/installer` (`23913710cceec770174ee8cf7d2907746931e725`, PR #9) explicitly supports Cosign `v2.x` (tested `v2.6.1`) and `v3.x` (tested `v3.1.5` with `--new-bundle-format=false`) and rejects unsupported versions fail-closed.
- **Unchanged companion versions:** Studio `0.1.0`, CLI `0.2.0`, Plugin SDK `@vibress/plugin-sdk@1.2.0-rc.2`.

### Known RC Limitations
- `PRODUCTION_NO_GO`, `RISK_ACCEPTANCE_NONE`, `M09_M12_DEVELOPMENT_FROZEN`, `productionAuthorized: false`, `backupErasureClaim: "NOT_CLAIMED"`.
- Feature holds remain disabled (`M04_BATCH_03_RUNTIME`, `DELTA-08`, `P07-RC-C`); Migration `0061` unchanged.

---

## [0.2.0] - 2026-12-22 (Published RC Prerelease)

Initial published Release Candidate prerelease (`bd159bfa8931c8fbee707e67d1a014996cf86bf7`). Note: does **not** include the `v0.2.1` least-privilege `scripts/restore.sh` correction above.

### Highlights
- **Containerized Full-Stack Architecture**: Decoupled Fastify REST API backend, Next.js Server-Side Rendered (SSR) public web, and Vite + React Admin & Member Portal SPAs.
- **Collaborative Studio Block Editor**: Lexical-based Studio block editor with real-time CRDT synchronization (Yjs) and 13 canonical Studio cards.
- **Arabic-First Multilingual & RTL**: Native RTL layout detection, Umm al-Qura Hijri calendar formatting, Arabic text search normalizer, and translation management.
- **Stripe-Optional Memberships & Self-Hosting**: Production startup, migrations, setup wizard, publishing, and free memberships work with or without Stripe credentials (`billing.enabled = false` when unconfigured).
- **Security & Multi-Publication Isolation**: Centralized `@vibress/security` RBAC guards, publication-scoped tenant isolation, fail-closed setup lock, and internal-network Docker Compose topology.
- **Documentation & Repository Alignment**: Consolidated core `docs/` around active architecture, domain, security, plugin SDK, and operational specs for the `v0.2.0` public release line.
