# Repository Protection Policy (`vibress/vibress`)

**Status:** PROPOSED — Pending Project Owner Authorization (no repository settings modified in this session).  
**Observed Baseline (`2026-12-02`):**
- `GET /repos/vibress/vibress/branches/main/protection` → `404 Branch not protected`
- `GET /repos/vibress/vibress/rulesets` → `[]`
- `GET /repos/vibress/vibress/environments` → `total_count: 0`

## Minimum Enforceable Protection Policy (AI-Native Governance Compatible)

1. **`main` Branch Ruleset (GitHub Rulesets API)**
   - **Restrict deletions & force pushes:** Enabled (`non_fast_forward`, `deletion` blocked).
   - **Require pull request before merging:** Enabled; `required_approving_review_count: 1` (human Project Owner or designated approver), `dismiss_stale_reviews_on_push: true`, `require_last_push_approval: true`, `require_review_thread_resolution: true`.
   - **Bypass list:** Empty (`[]`) — no silent admin bypass on `main` without logged emergency override.
   - **Require linear/signed history:** Require signed commits or verified merge commits (`merge_queue` optional).
   - **Required status checks (`strict_required_status_checks_policy: true`):**
     - `CI / build (pull_request)`
     - `CI / e2e (pull_request)`
     - `CI / container-scan (pull_request)`
     - `CI / platform-reference-e2e (pull_request)`
     - `M04-S01 Pure Contract Evidence`
     - `W1-T06 Disposable Resource Lifecycle`
     - `Platform Roadmap Documentation`

2. **Protected Release Tags (`v*` / `core-v*`)**
   - Create a tag ruleset blocking creation/update/deletion of `v*` and `core-v*` tags except by explicit Project Owner / release-operator role after `RELEASE_AUTHORIZATION_PENDING` is cleared.
   - Preserve `.github/workflows/release.yml` as `workflow_dispatch`-only (non-publishing) until GHCR/npm release trust (Issue #239) is separately authorized.

3. **Deployment & Release Environments**
   - Create `release-promotion` and `production` GitHub Environments with `required_reviewers` (Project Owner) and `prevent_self_review: true` (`deployment_branch_policy: protected_branches` on `main` only).
   - Verify GitHub plan enforcement (GitHub Team/Enterprise vs Free private repo limitations) before enabling production OIDC/cosign secrets.

4. **Owner Authorization Required**
   - Applying any of rulesets 1–3, creating environments, or configuring GHCR package visibility/writers requires explicit Project Owner authorization and repository-admin credentials.
