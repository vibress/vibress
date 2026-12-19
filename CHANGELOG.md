# Changelog

All notable changes to the **Vibress** publishing platform will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [0.2.0] - Unreleased

Initial development version of Vibress. This version is planned as the first public release.

### Highlights
- **Containerized Full-Stack Architecture**: Decoupled Fastify REST API backend, Next.js Server-Side Rendered (SSR) public web, and Vite + React Admin & Member Portal SPAs.
- **Collaborative Studio Block Editor**: Lexical-based Studio block editor with real-time CRDT synchronization (Yjs) and 13 canonical Studio cards.
- **Arabic-First Multilingual & RTL**: Native RTL layout detection, Umm al-Qura Hijri calendar formatting, Arabic text search normalizer, and translation management.
- **Stripe-Optional Memberships & Self-Hosting**: Production startup, migrations, setup wizard, publishing, and free memberships work with or without Stripe credentials (`billing.enabled = false` when unconfigured).
- **Security & Multi-Publication Isolation**: Centralized `@vibress/security` RBAC guards, publication-scoped tenant isolation, fail-closed setup lock, and internal-network Docker Compose topology.
- **Documentation & Repository Alignment**: Consolidated core `docs/` around active architecture, domain, security, plugin SDK, and operational specs for the `v0.2.0` public release line.
