# Plugin Extensibility & SDK Documentation

Vibress supports trusted, operator-installed plugins (Tier 1 bundled & Tier 2 admin-verified) with capability permission scoping. The platform is **not declared generally supported for untrusted third-party plugins** or complete for external SDK release.

## Active Specifications & References

1. [Plugin System Overview](plugin-system.md) — Current plugin lifecycle, host registry, and capability model.
2. [Plugin SDK Reference](plugin-sdk.md) — `@vibress/plugin-sdk` (`SDK_VERSION = "1.0.0"`), manifest validation, and hooks.
3. [Plugin Developer Reference](plugin-developer-reference.md) — Developer guide for building and testing plugins.
4. [Plugin SDK Compatibility Policy](plugin-sdk-compatibility-policy.md) — ABI compatibility rules and version pinning.
5. [External Extensions Architecture](external-extensions-architecture.md) — Trust boundary, service ownership, lifecycle, and deployment.
6. [External Extensions Contracts](external-extensions-contracts.md) — Proposed extension manifests, routes, UI slots, and capability definitions.
7. [External Extensions SDK Compatibility](external-extensions-sdk-compatibility.md) — Adapter and compatibility alignment between `@vibress/plugin-sdk` and `@vibress/plugin-core`.
8. [External Extension Operator Runbook](external-extension-operator-runbook.md) — Operator preflight, Ed25519 lockfile signing, and recovery procedures.
9. [Native Admin UI SDK Spec v1](plugin-native-admin-sdk-spec-v1.md) — Declarative Host-rendered Admin UI descriptor contract.
10. [Native Admin UI Developer Guide](native-admin-ui-developer-guide.md) — Building default-off Native Admin UI descriptors.
11. [Tier 2 Runtime Isolation ADR](plugin-runtime-tier2-isolation-adr.md) — Architecture decision record for untrusted plugin runtime isolation.

## Related References

- [Accepted Extension Host ADR](../14-decisions/2026-10-19-external-extension-host-vnext.md)
- [Plugin Trust Model ADR](../14-decisions/plugin-trust-model.md)
- [Sample Liquid Extension Slot](examples/extension.liquid)
- [SDK Reference Plugin Fixture](../../tests/fixtures/plugins/hello-public/src/index.ts)
- [Examples Overview](../../examples/README.md)
