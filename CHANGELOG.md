# Changelog

All notable changes to the **Vibress** publishing platform will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [0.2.0] - Unreleased (Early-Development Version Reset — PUBLICATION FROZEN)

### Summary
Vibress Core development version has been reset from legacy pre-release `1.2.0-rc.2` to `0.2.0` to accurately reflect **early-development software** rather than a mature `1.x` production release. Publication remains frozen (`RELEASE_PUBLICATION_FROZEN`); no `v0.2.0` Git tag, GitHub Release, npm publish, or GHCR image push is authorized by this reset.

### SemVer Transition & Downgrade / Migration Protections (`1.2.0-rc.2` → `0.2.0`)
- **Explicit SemVer Ordering Reset**: Under strict SemVer precedence, `0.2.0 < 1.2.0-rc.2`. Operators, automation, and installers MUST treat `0.2.0` as the active successor development line and MUST NOT auto-select legacy `1.x` / `1.2.0-rc.*` pre-release tags or attempt automatic downgrades.
- **Forward-Only Database Migrations**: Released PostgreSQL migrations `0000`–`0081` (with `0061` unchanged) remain strictly forward-only and immutable. Never run destructive schema rollbacks when moving from a `1.2.0-rc.*` development environment to `0.2.0`.
- **Independent Subsystem Versioning**: `@vibress/plugin-sdk`, `packages/studio-*`, `@vibress/platform-kernel`, themes, and plugins remain independently versioned and are not forcibly synchronized to `0.2.0`.

### Changed
- **Core Package & Runtime Version Defaults**: Updated root `package.json`, Core apps (`apps/{api,admin,web,worker,portal}/package.json`), `@vibress/config` default `VIBRESS_VERSION`, API health/OpenAPI/What's New fallbacks, `.github/whats-new.json`, `compose.prod.yml` fallback, `docker/{api,worker}.Dockerfile`, `.env.example`, `infrastructure/env.prod.example`, and `scripts/install.sh` default to `0.2.0`.
- **Preserved Contracts & Historical Artifacts**: Preserved API path versions (`/v1/`), `compose.dist.yml` fail-closed `${VIBRESS_VERSION:?...}` requirement, historical `v1.1.0` upgrade verification scripts, and all prior `CHANGELOG.md` entries verbatim.

---

## [1.2.0-rc.2] - Unreleased Candidate (RELEASE_PUBLICATION_FROZEN)

### Summary
Release Candidate 2 prepares a clean, Stripe-optional self-hosted CMS installation, consolidated ecosystem repository boundaries, and separated Core host-only modules from embedded Studio packages. Publication remains frozen pending explicit Project Owner authorization.

### Fixed
- **Stripe-Free Installation & Optional Billing (PR #257)**: Production startup, migrations, setup wizard, publishing, and free memberships work with zero Stripe credentials (`billing.enabled = false`, `UnconfiguredBillingProvider`). Partial, malformed, test-mode, or placeholder Stripe configs fail closed. Admin settings UI reflects authoritative `capabilities.billing.enabled` with EN/AR translations and RTL support.
- **Built-In Theme Asset Drift & Canonical Serving (PR #261)**: Eliminated stale/drifted `molten.css` and `casper.css` copies under `apps/web/public/theme-assets/`; all built-in theme CSS/JS URLs and `/theme-assets/shared/studio-cards.css` serve directly from canonical `apps/web/src/themes/*`, and `/theme-assets/student.html` rewrites to `/student.html`.
- **Visual Regression Hydration Stability**: Awaited `networkidle` before full-page screenshot capture in `tests/e2e/visual/multilingual-visual-regression.test.ts` so async `CommentSection` hydration settles deterministically.

### Changed
- **Ecosystem Consolidation & Core Hygiene (PRs #258, #259, #260, #261, #262, #263)**:
  - Removed unused deprecated `@vibress/files` and `@vibress/ui` packages; consolidated `@vibress/testing` into `tests/helpers/testing.ts` (`78` → `75` workspace packages).
  - Consolidated production smoke runners onto `scripts/production-smoke-tests.mjs` and converted `scripts/backup-database.sh` / `scripts/restore-database.sh` into thin backward-compatible wrappers with legacy path-prefixed `.sha256` support in `scripts/restore.sh`.
  - Transferred Morrowe Magazine & Theme Designer Kit to `vibress/themes`, public plugin/CRM examples to `vibress/plugins` & `vibress/examples`, public guides to `vibress/docs`, and reconciled Studio bidi/IME fixes into `vibress/studio`.
  - Separated Core host-only `visual-app-ir.ts` (`@vibress/api-contracts`) and `forensic-logger.ts` (`apps/admin`) out of embedded `packages/studio-*`.
  - Decoupled Core theme/ZIP tests to deterministic temporary ZIP generation while retaining the 3 tracked ZIP archives under `RELEASE_PUBLICATION_FROZEN`.

### Upgrade & Rollback (`v1.2.0-rc.1` → `v1.2.0-rc.2`)
- **Upgrade:** Back up PostgreSQL via `scripts/backup.sh` before upgrading. Pull verified `v1.2.0-rc.2` digests (once published), run `docker compose -f compose.dist.yml run --rm migrate` (additive migrations `0000`–`0081`; `0061` unchanged), and restart services. Existing Stripe-enabled `.env` files require no changes; new installations may omit `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`.
- **Rollback:** Pin `compose.dist.yml` back to the immutable `v1.2.0-rc.1` digests and restore the pre-upgrade database backup via `scripts/restore.sh` if needed.

---

## [1.2.0-beta.2] - 2026-11-09

### Milestone Summary
Vibress v1.2.0-beta.2 provides critical operational safeguards for local media storage migration, ensuring late-arriving legacy assets remain accessible following marker generation until explicit operational cutover.

### Changed
- **Media Migration Safety (PR #147)**:
  - Decoupled runtime HTTP media streaming route (`apps/api/src/routes/media-stream.ts`) from `.media-storage-migrated.json`, treating the marker strictly as an inventory verification artifact rather than an automatic cutover switch.
  - Required explicit operator setting `VIBRESS_STORAGE_LEGACY_FALLBACK=0` to disable legacy storage fallback.
  - Maintained canonical-first precedence, strict `realpath` containment, and publication authorization (`canStreamLocalMedia`) across all media streaming requests.

### Documentation & Operations
- **Legacy Media Cutover Runbook**: Added `docs/07-storage/legacy-media-cutover.md` detailing the 7-stage operational cutover and rollback sequence before setting `VIBRESS_STORAGE_LEGACY_FALLBACK=0`.

### Fixed
- **Media Test Fixture Alignment**: Corrected byte-length specification for late legacy asset fixture in `apps/api/src/__tests__/media-stream-publication.test.ts` to match payload length (23 bytes).

---

## [1.2.0-beta.1] - 2026-11-08

### Milestone Summary
First v1.2.0 Beta release implementing Gate G2 security and supply-chain hardening, fail-closed privacy secrets, and verified media storage synchronization.

### Security
- **Fail-Closed Privacy Secret**: Enforced strict production validation for site privacy secret tokens in API and media streaming services.
- **Dependency Hardening**: Applied scoped overrides for `brace-expansion`, `nanoid`, and development dependencies to eliminate all high-severity advisories.
- **Media Storage Verification**: Added `--verify` and `--dry-run` modes with SHA-256 integrity checks in `scripts/sync-media-storage.ts`.

---

## [1.1.0] - 2026-09-17

### Milestone Summary
Vibress v1.1.0 brings multi-publication tenant isolation (Migration 0026), dedicated workspace domain service, bundled trusted plugin registry, remote "What's New" notification subsystem, CRDT 64KB/rate-limited collaboration security controls, 740px Studio reading measure redesign, and full Playwright E2E browser verification.

### Added
- **Multi-Publication Tenant Isolation**: Added Migration `0026_multi_publication_tenant_isolation.sql` introducing `publication_id` scoping with foreign keys across all database tables (posts, pages, media, tags, themes, products, plans, billing, translations, automations, newsletters).
- **Workspace Domain Service (`@vibress/workspaces`)**: Introduced workspace management domain package with `DrizzleWorkspaceRepository`, `WorkspaceService`, and cross-tenant isolation enforcement.
- **In-App "What's New" Notification System**: Added remote notification subsystem (`@vibress/utils`, `@vibress/api-contracts`, `@vibress/api`) with semver-aware targeting and user dismiss tracking.
- **Bundled Trusted Plugin Registry**: Deprecated dynamic vm sandbox in favor of an explicit bundled plugin registry (`@vibress/plugin-core`) with prototype protection and capability-scoped access.
- **CRDT State Exchange Controls**: Implemented strict 64KB message cap, Base64 validation, and rate limiting for real-time collaborative editing sessions.

### Changed
- **Studio Editorial Workspace**: Redesigned canvas reading measure to 740px typography alignment, refined floating formatting toolbar, block handle gutter, and card action toolbars.
- **Studio Document Hydration**: Initialized Lexical editor state synchronously from parsed Studio JSON documents during `initialConfig` initialization prior to collaborative bootstrap.
- **Security Base Dependencies**: Upgraded container base packages and `smol-toml` to resolve Trivy security scan findings.

### Fixed
- **Multilingual E2E Database Seeds**: Added missing `publicationId` foreign key references to direct test seed inserts in `multilingual-browser-qa.test.ts`.
- **Post & Page Editor Hydration**: Corrected asynchronous loading lifecycle and component instance keying in `PostEditor.tsx` and `PageEditor.tsx` to prevent blank editor canvas on post reload.
- **Dynamic Site Locale Resolution**: Fixed content resolution in API to dynamically resolve site locale settings instead of hardcoding `en`.

### Infrastructure
- **Container Registry Pull Reliability**: Switched CI workflow to `quay.io/minio/minio` to eliminate Docker Hub unauthenticated pull rate limits.
- **Repository Cleanliness**: Hardened `.gitignore` and added automated clean-tree verification check (`scripts/verify-clean-tree.mjs`).

---

## [1.0.0] - 2026-09-13

### Milestone Summary
Official General Availability (v1.0.0) open-source release of the Vibress publication platform. Hardening across security, authorization, disaster recovery, multilingual RTL publishing, trigram search indexing, containerized deployment architecture, and open-source release automation.

### Added
- **Containerized Full-Stack Architecture**: Decoupled Fastify REST API backend, Next.js Server-Side Rendered (SSR) public web, and Vite + React Admin & Member Portal SPAs.
- **Collaborative Block Editor**: Studio block editor with real-time CRDT synchronization (Yjs), 7-stage editorial lifecycle, and all 13 canonical Studio cards (`Callout`, `Button`, `Bookmark`, `Gallery`, `Video`, `Audio`, `File`, `Divider`, `Product`, `Embed`, `Header`, `Markdown`, `HTML`).
- **Memberships & Subscriptions**: Member tiers, Stripe payment integration, gated premium posts, and transactional email newsletters.
- **Visual Automations Engine**: Event-driven automation workflows with visual builder in Admin, conditional execution branches, and execution inspector.
- **Content Modeler**: Visual Schema Builder supporting 18 canonical field types, dynamic collections, schema validation, and REST delivery.

### Security
- **Role-Based Access Control**: Centralized `@vibress/security` authorization guards enforcing role permissions across Owner, Admin, Editor, Author, and Contributor roles.
- **Ownership & Content Isolation**: Ownership checks ensuring Authors and Contributors can only edit and view their own unpublished posts and pages.
- **Tenant & Boundary Defense**: Gateway-level stripping of spoofable tenant headers (`x-publication-id`, `x-workspace-id`, `x-tenant-id`), isolating multi-publication data.
- **Staff Lifecycle Hardening**: Secure single-use hashed password reset tokens, token invalidation on use, and session revocation across active devices.
- **First-Run Setup Lock**: Fail-closed one-time setup wizard locked permanently once the primary Owner account is created (`OWNER_ALREADY_EXISTS`).
- **Webhook HMAC Verification**: Timing-safe signature verification for Stripe and email webhook endpoints.

### Publishing
- **Dynamic Routing & Liquid Themes**: Sandboxed Liquid template rendering engine supporting customizable themes, live previews, and SHA-256 package verification.
- **Syndication & Distribution**: Automatic generation of RSS 2.0, JSON Feed 1.1, `/sitemap.xml`, `/robots.txt`, `/llms.txt`, and ActivityPub federation endpoints.
- **Responsive Media Platform**: Automated multi-variant image generation (`300w`, `600w`, `1200w`, `1920w`) in WebP/AVIF formats with focal point cropping.

### Localization
- **Arabic-First Multilingual & RTL**: Built-in RTL layout detection, Umm al-Qura Hijri calendar formatting, Arabic text search normalizer, and multi-lingual translation matrix with stale revision tracking.

### Infrastructure
- **Network Isolation**: Production Docker Compose topology (`compose.prod.yml`) isolating PostgreSQL 16 and Redis 7 on an internal network (`internal: true`) with zero public exposure.
- **Non-Root Containers**: Unprivileged execution across all containerized services (`node` user, unprivileged NGINX uid 101, postgres/redis non-root).
- **Transactional Outbox Dispatcher**: Asynchronous event delivery decoupled via BullMQ queue worker with failure retries and dead-letter handling.
- **Full-Text & Trigram Search**: Text search powered by PostgreSQL `pg_trgm` GIN indexes over indexed document contents (observed low-latency query results in release verification benchmarks).

### Developer Experience
- **Monorepo Tooling**: pnpm workspace tooling with Nx coordination, frozen lockfile validation, and zero-error TypeScript/ESLint gates.
- **OpenAPI 3.1 Specification**: Comprehensive REST API schema definitions generated for all core public and administrative endpoints.
- **Community Templates**: Standardized GitHub issue templates (`bug_report.md`, `feature_request.md`), pull request template, and security disclosure policy (`SECURITY.md`).

### Deployment
- **Canonical Deployment Script**: Deterministic 6-phase deployment pipeline (`scripts/deploy-production.sh`) executing preflight, backup, migration, container build/rollout, health polling, and smoke tests.
- **Automated Backup & Restore**: Transactional PostgreSQL dump tooling (`scripts/backup.sh`, `scripts/restore.sh`) generating gzip-compressed SQL dumps with SHA-256 checksums.
- **Operational Runbooks**: Comprehensive self-hosting (`docs/deployment/SELF_HOSTING.md`), production guide (`docs/deployment/PRODUCTION.md`), Docker topology (`docs/deployment/DOCKER.md`), and troubleshooting guides (`docs/deployment/TROUBLESHOOTING.md`).

### Validation
- **Vitest Unit & Integration Suite**: 135/135 test files passed (1,074/1,074 tests, 100% pass rate in verification environment).
- **TypeScript Static Verification**: 71/71 workspace projects passed (`pnpm typecheck`, 0 errors).
- **ESLint Code Quality**: 74/74 packages passed (`pnpm -r lint`, 0 warnings, 0 errors).
- **Production Smoke Tests**: 10/10 endpoints verified on local gateway (observed latencies between 2ms and 80ms during release verification).
- **Security Vulnerabilities**: 0 vulnerabilities (`pnpm audit --prod`).

---

## [1.0.0-rc.1] - 2026-08-16

### Milestone Summary
First official Release Candidate of the Vibress publication platform. Complete implementation, integration, and verification across all 18 phases of the Vibress Master Execution Plan.
