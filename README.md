# Vibress

<img src="assets/brand/open-press-adaptive.svg" alt="Vibress Open Press" width="64" height="64" />

[Brand guidelines](docs/design/VIBRESS_BRAND_GUIDELINES.md)

[![CI](https://github.com/vibress/vibress/actions/workflows/ci.yml/badge.svg)](https://github.com/vibress/vibress/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/vibress/vibress?color=blue)](https://github.com/vibress/vibress/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Node: >=24.22.3](https://img.shields.io/badge/Node-%3E%3D24.22.3-brightgreen.svg)](package.json)
[![pnpm: >=11.17.0](https://img.shields.io/badge/pnpm-%3E%3D11.17.0-orange.svg)](package.json)

**Vibress** is an **early-development (`0.2.0`)**, open-source Content Management System (CMS) and publication platform designed as a self-hostable, full-stack alternative to existing CMS engines.

> **Early-Development Notice & SemVer Version Reset (`1.2.0-rc.*` → `0.2.0`)**
> Vibress `0.2.0` is active **early-development software** (not a mature `1.x` production release, and publication remains frozen pending explicit release authorization). The Core development version was intentionally reset from legacy `1.2.0-rc.*` pre-releases to `0.2.0`. Because SemVer orders `0.2.0 < 1.2.0-rc.2`, operators and automation must pin explicit digests/versions and **never** auto-select stale `1.x` pre-release tags or attempt destructive downgrades. Database migrations (`0000`–`0081`) remain strictly forward-only and immutable.

The name **Vibress** represents:
- **Vibe**: Modern, AI-assisted development and creator workflows.
- **Press**: Publishing, content management, and audience monetization.

---

## Key Capabilities

* **Containerized Full-Stack Architecture**: Decoupled Fastify REST API backend, Next.js Server-Side Rendered (SSR) public web, and Vite + React Admin & Member Portal SPAs.
* **Studio Block Editor**: Collaborative block editor supporting all 13 canonical Studio cards (`Callout`, `Button`, `Bookmark`, `Gallery`, `Video`, `Audio`, `File`, `Divider`, `Product`, `Embed`, `Header`, `Markdown`, `HTML`).
* **Arabic-First Multilingual & RTL**: Native RTL layout detection, Umm al-Qura Hijri calendar formatting, and multilingual translation management.
* **Subscriptions & Monetization**: Tiered subscription plans, member access gating, Stripe billing integration, and paid newsletters.
* **Search**: Full-text and fuzzy search powered by PostgreSQL `pg_trgm` GIN indexes.
* **Publication Social Links**: Publication-wide social profiles with local SVG icons, built-in theme footer rendering, and an additive React/Liquid theme contract.
* **Extensibility**: Trusted plugin architecture (Tier 1 bundled & Tier 2 admin-verified) with capability permission scoping, SHA-256 verified themes with Liquid templating, and Webhook event dispatching.
* **Reliability & Observability**: Real-time collaborative CRDT document editing (Yjs), transactional outbox event delivery, Prometheus metrics, and OpenTelemetry tracing.

---

## Architecture Overview

Vibress is built as a modular full-stack application with independently containerized runtime components:

```
                          ┌──────────────────────────┐
                          │   Host / Ingress Gateway │
                          │       (Port: 7777)       │
                          └─────────────┬────────────┘
                                        │
             ┌──────────────────────────┼──────────────────────────┐
             ▼                          ▼                          ▼
   ┌───────────────────┐      ┌───────────────────┐      ┌───────────────────┐
   │    apps/web       │      │    apps/admin     │      │   apps/portal     │
   │  Next.js 15 SSR   │      │  Vite/React SPA   │      │  Vite/React SPA   │
   │   (Port: 7778)    │      │   (Port: 7779)    │      │   (Port: 7781)    │
   └─────────┬─────────┘      └─────────┬─────────┘      └─────────┬─────────┘
             │                          │                          │
             └──────────────────────────┼──────────────────────────┘
                                        │
                                        ▼
                              ┌───────────────────┐
                              │     apps/api      │
                              │    Fastify REST   │
                              │   (Port: 7780)    │
                              └─────────┬─────────┘
                                        │
                     ┌──────────────────┴──────────────────┐
                     ▼                                     ▼
           ┌───────────────────┐                 ┌───────────────────┐
           │    PostgreSQL     │                 │   Redis / Queue   │
           │  (Drizzle ORM)    │                 │ (BullMQ / Worker) │
           └───────────────────┘                 └───────────────────┘
```

The production container topology isolates internal databases and caches on a dedicated, unexposed internal network (`internal: true`).

---

## Quick Start Guide

### Option 1: Docker Compose (Recommended)

**Prerequisites:** Docker Engine 24+ and Docker Compose v2.

1. **Clone the repository:**
   ```bash
   git clone https://github.com/vibress/vibress.git
   cd vibress
   ```

2. **Configure environment:**
   ```bash
   cp .env.example .env
   ```

3. **Start development infrastructure (Postgres, Redis, MinIO, Mailpit):**
   ```bash
   pnpm dev:infra
   ```

4. **Start all development servers:**
   ```bash
   pnpm dev
   ```

5. **Access services:**
   - **Public Website:** [http://localhost:7778](http://localhost:7778)
   - **Admin Dashboard:** [http://localhost:7779/admin/](http://localhost:7779/admin/)
   - **Core REST API:** [http://localhost:7780](http://localhost:7780)
   - **Member Portal:** [http://localhost:7781/portal/](http://localhost:7781/portal/)
   - **Gateway Ingress:** [http://localhost:7777](http://localhost:7777)

---

### Option 2: Local Node.js Development

**Prerequisites:** Node.js `>= 24.22.3 < 25`, `pnpm >= 11.17.0`, PostgreSQL 16+, Redis 7+.

1. **Install dependencies:**
   ```bash
   pnpm install --frozen-lockfile
   ```

2. **Run database migrations & seed baseline data:**
   ```bash
   pnpm db:migrate
   pnpm db:seed
   ```

3. **Start dev processes:**
   ```bash
   pnpm dev
   ```

---

## Verification & Quality Gates

Run the complete test and static analysis suite:

```bash
# Typecheck all packages
pnpm typecheck

# Lint all code
pnpm lint

# Run all unit and integration tests (1,250+ tests across 158 files)
pnpm vitest run

# Build all production bundles
pnpm build

# Run non-destructive production smoke tests
pnpm production:smoke
```

---

## Documentation & Operations

Public user, operator, theme, and developer guides live in [`vibress/docs`](https://github.com/vibress/docs/tree/main/guides). Core internal architecture, security, database, and governance documentation remains in [`docs/`](docs/):

- [**Self-Hosting Guide**](https://github.com/vibress/docs/blob/main/guides/deployment/SELF_HOSTING.md) — Step-by-step production deployment on VPS/bare-metal.
- [**Production Runbook**](https://github.com/vibress/docs/blob/main/guides/deployment/PRODUCTION.md) — Security hardening, environment configuration, and operational guidance.
- [**Docker Deployment**](https://github.com/vibress/docs/blob/main/guides/deployment/DOCKER.md) — Container topology, volumes, and health checks.
- [**Backup & Disaster Recovery**](https://github.com/vibress/docs/blob/main/guides/deployment/SELF_HOSTING.md#5-maintenance-backups--upgrades) — Transactional backup and restore procedures.
- [**Troubleshooting Runbooks**](https://github.com/vibress/docs/blob/main/guides/deployment/TROUBLESHOOTING.md) — Diagnostic guides and common remediation playbooks.
- [**Social Icons & Profiles**](https://github.com/vibress/docs/blob/main/guides/administration/SOCIAL_LINKS_GUIDE.md) ([الدليل العربي](https://github.com/vibress/docs/blob/main/guides/administration/SOCIAL_LINKS_GUIDE.ar.md)) — Configure accounts, icon appearance, and theme integration.
- [**Theme Developer Guide**](https://github.com/vibress/docs/blob/main/guides/themes/developer-guide.md) — Use publication social icons in third-party themes.
- [**Changelog & Release Notes**](CHANGELOG.md) — Release history and notes.

---

## Security

For security vulnerability reporting and policies, please review [SECURITY.md](SECURITY.md). Do not file public GitHub issues for security vulnerabilities.

---

## Contributing

We welcome community contributions! Please read [CONTRIBUTING.md](CONTRIBUTING.md) for contribution workflows, code quality guidelines, and testing requirements.

---

## License

Vibress is open-source software licensed under the [MIT License](LICENSE).
