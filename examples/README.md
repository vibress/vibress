# Vibress Examples & Reference Plugins

Standalone developer examples and reference plugins have been extracted to their canonical ecosystem repositories:

- **Application & consumer examples:** [`vibress/examples`](https://github.com/vibress/examples) (including the External CRM Consumer example)
- **Official & reference plugins:** [`vibress/plugins`](https://github.com/vibress/plugins) (including the `hello-public` `@vibress/plugin-sdk` reference plugin)
- **Public guides & tutorials:** [`vibress/docs`](https://github.com/vibress/docs) (mirrored from Core; Core guides remain live under `docs/` until public hosting is authorized)

## Public Contract Boundaries

External applications and plugins must depend only on supported public contracts:

- **Platform Kernel contract:** `@vibress/platform-kernel` ([`packages/platform-kernel`](../packages/platform-kernel))
- **Plugin SDK contract:** `@vibress/plugin-sdk` ([`packages/plugin-sdk`](../packages/plugin-sdk))

Do not import private Vibress monorepo internals (`@vibress/database`, `@vibress/security`, `@vibress/domains/*`, Fastify internals, or relative workspace paths).

## Core Offline Contract Fixtures

Minimal self-contained offline test fixtures remain in Core solely for deterministic architecture, DX, and compatibility verification with zero network access:

- [`tests/fixtures/external-crm-consumer/src/app.ts`](../tests/fixtures/external-crm-consumer/src/app.ts) — packed-kernel external consumer contract fixture (`scripts/verify-external-consumer.mjs`)
- [`tests/fixtures/plugins/hello-public/src/index.ts`](../tests/fixtures/plugins/hello-public/src/index.ts) — Plugin SDK ABI reference fixture (`tests/integration/external-plugin-reference-contract.test.ts`)
