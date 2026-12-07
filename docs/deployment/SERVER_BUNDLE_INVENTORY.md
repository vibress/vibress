# Bundle Attribution & CycloneDX SBOM Reconciliation (#243)

This pipeline produces opt-in, lockfile-verified build attribution and reconciles it
into CycloneDX 1.6 SBOMs bound to exact OCI platform manifests.

## Components Covered

- **Server (`api`, `worker`)**: `scripts/build-production-bundles.mjs --inventory <file>` + `scripts/server-bundle-inventory.mjs`
  - Attributes all emitted JS inputs via esbuild `metafile` against `pnpm-lock.yaml` (`packages:` integrity + `package.json` identity/license/purl).
  - Classifies declared runtime externals (`argon2`) separately from uninstalled optional `require-call` externals (`pg-native`, `bufferutil`, `utf-8-validate`, `@opentelemetry/winston-transport`, `@valkey/valkey-glide`).
  - Fails closed on unknown inputs, symlink escapes, path traversal, size/digest mismatches, or unexpected externals.
- **SPA (`admin`, `portal`)**: `VIBRESS_BUNDLE_INVENTORY_OUTPUT=<file> pnpm --filter @vibress/<app> build` + `scripts/vite-bundle-inventory.mjs`
  - Uses Vite/Rolldown `writeBundle` (`enforce: 'post'`) to verify emitted chunk/asset SHA-256 on disk and attribute all `renderedLength > 0` modules (including lazy dynamic chunks and `@vibress/studio-*` workspace packages) against `pnpm-lock.yaml`.
- **Next.js (`web`)**: `scripts/next-bundle-inventory.mjs --output <file>`
  - Attributes `.next/standalone` runtime packages, `next/dist/compiled/*` vendored packages, transpiled `@vibress/*` workspace packages, `.nft.json` output traces, and `.next/static/chunks` + `server.js` SHA-256 digests.
- **Reconciliation**: `scripts/reconcile-cyclonedx-sbom.py`
  - Merges Trivy's OS/runtime-filesystem CycloneDX SBOM with the verified JS bundle inventory without false deduplication, preserving multiple versions, peer variants, SHA-512 integrity hashes, licenses, and dependency links.
  - Bound to the exact OCI platform manifest via `scripts/collect-oci-sbom.py bind`.

## Verification Commands

```sh
pnpm --filter @vibress/plugin-sdk build
node --test scripts/test-server-bundle-inventory.mjs
node --test scripts/test-vite-bundle-inventory.mjs
node --test scripts/test-next-bundle-inventory.mjs
python3 -B scripts/test-reconcile-cyclonedx-sbom.py
python3 -B scripts/test-verify-oci-candidate.py
python3 -B scripts/test-prepare-oci-promotion.py
python3 -B scripts/test-collect-oci-sbom.py
```

## Remaining Governance Requirements

- Run `.github/workflows/container-distribution-validation.yml` on native `amd64` and `arm64` runners to produce and verify all 12 OCI platform manifests and reconciled SBOMs.
- Independent review of the exact candidate SHA before closing Issue #243 or activating GHCR publication.
