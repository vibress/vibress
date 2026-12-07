# Protected GHCR Publication Runbook (Phase 15)

Status: **Workflow & admission controls implemented; production publication requires explicit Owner Authorization.**

## Security Controls

1. **Protected GitHub Environment (`ghcr-production`)**:
   - Required reviewers enabled; self-review and admin bypass disabled.
   - Deployment branch policy restricted to `main`.
2. **Dual SHA Pinning**:
   - Repository variable `GHCR_APPROVED_SHA` and environment-scoped `GHCR_ENVIRONMENT_APPROVED_SHA` must both match `github.sha` and `inputs.expected_sha`.
   - `GHCR_PUBLISH_ENABLED` must be `'true'` (otherwise only `dry_run: true` rehearsal is permitted).
3. **Immutable Digest-Based Promotion**:
   - Images are never rebuilt during publication; the exact 12 verified platform manifests and 6 OCI indexes from `container-distribution-validation.yml` are promoted by digest.
4. **Signing & Provenance**:
   - Keyless OIDC `cosign sign` + `cosign verify` against `https://token.actions.githubusercontent.com` and exact workflow identity.
   - `actions/attest-build-provenance` bound to `promotion-plan.json`.
5. **Idempotency & Replay Protection**:
   - Re-running after partial failure promotes by immutable digest without mutating already-signed manifests.
   - Pre-release tags (`-rc`, `-alpha`, `-beta`) never update `latest`.
