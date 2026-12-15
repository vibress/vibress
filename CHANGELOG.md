# Changelog

All notable changes to the **Vibress** publishing platform will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [0.2.0] - Unreleased (Upcoming First Official Public Release — PUBLICATION FROZEN)

### Summary
Vibress `0.2.0` is the upcoming first official public release line, reset from legacy pre-reset development versions (`v1.0.0`, `v1.1.0`, `v1.2.0-beta.2`, `v1.2.0-rc.1`, and `v1.2.0-rc.2`) to accurately reflect **early-development software**. Publication remains frozen (`RELEASE_PUBLICATION_FROZEN`); no `v0.2.0` Git tag, GitHub Release, npm publish, or GHCR image push is authorized yet.

Retired pre-reset release notes and historical development artifacts (`v1.0.0`, `v1.1.0`, `v1.2.0-beta.2`, `v1.2.0-rc.1`, and `v1.2.0-rc.2`) are preserved in Git history and the retired markdown archive (`ff608cdc`).

### SemVer Transition & Downgrade / Migration Protections
- **Explicit SemVer Ordering Reset**: Under strict SemVer precedence, `0.2.0 < 1.2.0-rc.2`. Operators, automation, and installers MUST treat `0.2.0` as the active successor development line and MUST NOT auto-select legacy `1.x` / `1.2.0-rc.*` pre-release tags or attempt automatic downgrades.
- **Forward-Only Database Migrations**: Released PostgreSQL migrations `0000`–`0081` (with `0061` unchanged) remain strictly forward-only and immutable. Never run destructive schema rollbacks when moving from a pre-reset development environment to `0.2.0`.
- **Independent Subsystem Versioning**: `@vibress/plugin-sdk`, `packages/studio-*`, `@vibress/platform-kernel`, themes, and plugins remain independently versioned and are not forcibly synchronized to `0.2.0`.

### Highlights
- **Containerized Full-Stack Architecture**: Decoupled Fastify REST API backend, Next.js Server-Side Rendered (SSR) public web, and Vite + React Admin & Member Portal SPAs.
- **Collaborative Studio Block Editor**: Lexical-based Studio block editor with real-time CRDT synchronization (Yjs) and 13 canonical Studio cards.
- **Arabic-First Multilingual & RTL**: Native RTL layout detection, Umm al-Qura Hijri calendar formatting, Arabic text search normalizer, and translation management.
- **Stripe-Optional Memberships & Self-Hosting**: Production startup, migrations, setup wizard, publishing, and free memberships work with or without Stripe credentials (`billing.enabled = false` when unconfigured).
- **Security & Multi-Publication Isolation**: Centralized `@vibress/security` RBAC guards, publication-scoped tenant isolation, fail-closed setup lock, and internal-network Docker Compose topology.
- **Documentation & Repository Alignment**: Consolidated core `docs/` around active architecture, domain, security, plugin SDK, and operational specs for the `v0.2.0` public release line.
