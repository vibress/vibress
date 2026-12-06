# Container distribution — candidate validation and release gates

Status: **validation only; no production image distribution is authorized**.

The existing source-based deployment (`compose.prod.yml` and
`scripts/deploy-production.sh`) remains canonical. This change adds a read-only
validation workflow, not a replacement installation method. The workflow
uses manual dispatch only. The temporary same-repository integration PR
trigger has been removed following renewed evidence collection.

## Consolidated integration evidence

This draft candidate is based on Core main `f158735b055d0957833b324f79ed0ccf630dee71`. It
preserves the current dependency remediation, branding, and unrelated CI
changes. It imports the validated OCI/SBOM scripts and Web runtime security
fix from #236, plus the two pinned LMS repository-name corrections from
#229. The temporary same-repository PR trigger was restricted to
`ci/consolidated-container-validation-20261201` during evidence collection.
The consolidated candidate at `e0229ccbe6c0c28bc8e9f133f543be0817703216` passed all 14 OCI supply-chain
jobs (including 12 native image builds/scans) in run
[46697673114](https://github.com/vibress/vibress/actions/runs/46697673114).
That run used the GitHub-generated PR merge checkout, not the final source.
The trigger was removed at the prior frozen candidate
`1bec38c5a10e6812112465b24b4f2284b713a94e`, which passed ordinary CI run
[46702611893](https://github.com/vibress/vibress/actions/runs/46702611893).

## Renewed security integration (review candidate, not approval)

The four exact source blobs from #242 at `6c6d94ea6990fe585139d06b00da40e971185328` are combined with the
prior consolidated candidate without changing the application authentication
or WebSocket implementation. Security candidate ordinary CI
[46737337076](https://github.com/vibress/vibress/actions/runs/46737337076)
and M04 contracts [46737337082](https://github.com/vibress/vibress/actions/runs/46737337082)
passed: 2,998 unit tests and 886 integration tests passed (14 skipped),
production audit reported no known vulnerabilities, and ordinary container
and browser gates passed. Those results apply to the security candidate only.
The exact generated lockfile includes argon2 0.45.2, node-addon-api 8.9.2,
and ws 8.23.0. No temporary lockfile helper remains.

The two prior source heads remain traceable through the integration commit's
parents. The branch-restricted PR validation trigger was temporarily re-enabled
for fresh 12-platform OCI evidence on the combined checkout. All build, scan,
SBOM and loopback promotion job bodies remain unchanged. No new credentials,
registry-write permissions, OIDC or publishing are permitted. The temporary trigger has now been removed. Re-check applicable final-source
CI and require fresh manual OCI validation on the accepted source. Independent
review of the combined candidate, owner decisions, native runtime boot/upgrade
coverage and actual publication approval remain required. #242 is retained
as a historical reviewable security PR; integration into this draft does not
accept or merge it into main.
This candidate does not adopt the proposed detached trust policy from #238.
Follow decision and independent review handoff #239. The earlier successful
runs are historical evidence, not certification of this new source.

## Renewed OCI evidence — 2026-12-01

Combined review head `ce77628f14cc1ae6fd85151955c225719f2b78e6`, tree
`34aa76527ef7fe3bb9416a36ceb16d2405504db6`. Run
[46743641402](https://github.com/vibress/vibress/actions/runs/46743641402),
attempt 1, passed all 14 jobs (dependency audit, 12 native builds/scans,
aggregate promotion rehearsal); M04 run
[46743641467](https://github.com/vibress/vibress/actions/runs/46743641467)
also passed. The ordinary combined CI run 46743641656 was still in progress
when inspected; its result is not claimed here.

Actual PR merge checkout `91355947ba0acb49ad168bccee49ed1736a00459`
has the identical tree and parents main `f158735b055d0957833b324f79ed0ccf630dee71`
and combined head above. The image labels, plan, and unsigned evidence use the
actual merge checkout revision, not the head revision or the later cleanup SHA.
Dependency audit reported no known vulnerabilities; all 30 Python OCI verifier,
promotion and SBOM unit tests passed. Both architectures for all six components
passed the mandatory vulnerability/secret scan and SBOM jobs. The loopback
registry read-back and disposable-key positive/negative tests passed.

Artifact metadata contained exactly 25 unexpired artifacts at inspection:
12 OCI archives, 12 SBOM artifacts, and one aggregate plan/evidence archive.
Aggregate artifact 15539832728 was downloaded, its ZIP digest matched Actions
metadata, and the two JSON files were inspected locally.

| Evidence object | SHA-256 |
| --- | --- |
| ZIP | b20e6a235d700b27ee20a3645a27d9224741d05616da2038d335d69c05498834 |
| promotion-plan.json | e52cc088a999b283c2534222faf0f0c6d89a5c1f392f67614015c56d9fd18162 |
| supply-chain-evidence.json | c3a82b9d66f06da8680befd1bb9ac4eb58a58bf443f4cb179870bacc24379054 |

Local cross-check: six proposed repositories, six index digests, twelve unique
Linux AMD64/ARM64 manifest bindings, matching plan digest and exact run,
attempt, revision and version metadata (1.2.0). This is aggregate consistency
verification, not an independent rehash of all OCI blobs or twelve SBOM files.
The SBOM's component counts do not prove completeness, including bundled
JavaScript dependencies. Artifacts retain the existing one-day lifetime;
historical candidate evidence is not a release input or trusted signature.

The following cleanup restores the exact prior manual-only workflow blob
`1babdc4cba14677c87bd0a1494376dbfa686e670` and updates this document only.
No build, scan, SBOM, runtime, lockfile, migration or authorization changes.
No production package, tag, release or signature was created. Final ordinary CI,
independent review, approved source validation and production authority remain
outstanding. Keep PRODUCTION_NO_GO.

## Component mapping

| Candidate image | Dockerfile | Additional argument | Proposed GHCR package |
| --- | --- | --- | --- |
| api | `docker/api.Dockerfile` | `VIBRESS_VERSION`, `GIT_SHA` | `ghcr.io/vibress/api` |
| worker | `docker/worker.Dockerfile` | `VIBRESS_VERSION`, `GIT_SHA` | `ghcr.io/vibress/worker` |
| web | `docker/web.Dockerfile` | — | `ghcr.io/vibress/web` |
| admin | `docker/spa.Dockerfile` | `APP=admin` | `ghcr.io/vibress/admin` |
| portal | `docker/spa.Dockerfile` | `APP=portal` | `ghcr.io/vibress/portal` |
| gateway | `docker/gateway.Dockerfile` | — | `ghcr.io/vibress/gateway` |

The `migrate` service must use the exact API image digest in a future
image-based deployment; it is not a seventh independently built image.
PostgreSQL and Redis continue to use their existing upstream images.

## Candidate validation

The historical integration PR checked the actual GitHub-generated merge checkout.
Manual dispatch checks the selected source ref, with `GITHUB_SHA` recorded
in each candidate image. Evidence applies only to that exact source revision;
re-run on the final merged/release candidate.

Once the workflow exists on the default branch, use **Actions → OCI supply
chain evidence → Run workflow** and select the candidate ref. The
workflow checks the actual checkout SHA and requires the existing production
dependency audit threshold (`moderate`). An audit failure blocks the entire
matrix. The six components build and scan independently on native AMD64 and
ARM64 GitHub-hosted runners (12 jobs, at most four concurrent).

Each job builds one single-platform OCI layout. The standard-library verifier checks
manifest, config and referenced layer sizes and SHA-256 digests, source, component,
version and architecture. Trivy scans the layout at the exact platform manifest
digest and fails on HIGH or CRITICAL findings, including unfixed findings. After
scanning, the verifier runs again and the identity record must match. Successful
jobs retain an OCI tar, unsigned evidence JSON and SHA256SUMS as Actions artifacts
for one day. These artifacts may be accessible to signed-in users of the public
repository: do not supply private build inputs or credentials. Failed jobs do not
upload candidates. There is no registry login, package-write permission, OIDC token,
release tag or publication. Candidate metadata is not signed provenance, SBOM,
proof of runtime boot, or release authorization.

## Promotion rehearsal (candidate only)

The aggregate job requires all twelve build/scan jobs to succeed. It downloads
only this run and attempt's artifacts with digest mismatch treated as an error.
The preparer checks the exact set, archive checksums, safe tar paths, platform
identity and all referenced OCI blobs. It produces six deterministic indexes
without rebuilding or rewriting child manifests. Partial sets, mixed attempts,
wrong evidence and unsafe archive entries fail closed. Rerun all jobs rather
than reusing artifacts across attempts.

The job rehearses `skopeo copy --all --preserve-digests` to an ephemeral
registry bound to loopback. It compares registry read-back of the six index
and twelve child manifest byte streams with the local verified blobs, and
retains only an unsigned promotion plan. The loopback registry and runner
packages are test infrastructure; they are not pinned production dependencies.
This is not a GHCR publish, a signature, SBOM or a full runtime smoke test.
Production publication remains blocked pending the conditions below.

## Candidate SBOM and signature rehearsal

Trivy generates CycloneDX for the exact scanned platform manifest, separately
from the existing mandatory vulnerability and secret scan. Each successful
platform job retains its BOM and manifest binding separately from the OCI archive.
The aggregate job accepts exactly twelve BOM artifacts from the current run
and attempt, checks the format and required metadata, compares each binding
to the verified promotion plan, and records SHA-256 of the BOM and plan bytes.
This is a limited structure/identity check, not full CycloneDX schema or
inventory-completeness certification. The unsigned evidence is not provenance.

A disposable P-256 key is created in the runner's temporary directory only to
exercise detached evidence signing and verify rejection of modified evidence
and an unrelated key. The private key, test signature and public key are not
published or retained. This does not sign OCI images, establish a trusted
release identity, or create an attestation. Production signing still requires
an independently reviewed trust policy, authorized identity, and verified
registry digests. No OIDC or registry-write permissions have been granted.

## Production promotion handoff (not implemented)

The proposed GHCR repository in evidence.json is an allowlisted destination, not a
live package or instruction to publish. A later isolated, authorized publisher
must obtain exactly twelve verified platform candidates from the same approved
source/run, independently verify every archive and manifest, copy the exact
manifests with digest preservation, create six multi-platform indexes, and verify
registry read-back before signing and releasing a digest-pinned bundle. This
candidate deliberately emits no BuildKit attestations; the signed provenance and
SBOM must be implemented and reviewed before release. Partial artifacts or mixed
runs are not acceptable publication input. The temporary PR trigger has been removed; validation is manual-only. The previous local-image smoke
tests remain in CI.

## Required before publication (not implemented by this workflow)

- Resolve the current production dependency audit findings and pass all existing
  mandatory CI/release gates on the exact candidate SHA; no severity waiver or
  skipped test substitutes for success. Obtain independent review and owner
  authorization under the repository's release policy.
- Verify GHCR package names, visibility, repository linkage and least-privilege
  publishing permissions. Pin and review publishing actions and base images;
  no long-lived credentials in build arguments or logs.
- Build release candidates once, generate SBOM and provenance, scan those exact
  platform manifests, and promote the same digests without rebuilding. Publish
  immutable multi-platform indexes with version and revision metadata, signed
  by an approved identity. Verify both signature policy and digest references
  from a clean unauthenticated consumer for public images. Do not use `latest`
  for installation or upgrades. Prevent overwriting a released version.
- Distribute a complete, versioned and verified deployment bundle, including
  Compose configuration, initialization files, environment template, and
  operator lifecycle scripts. Use digest-pinned references and an explicit
  no-build path; retain the existing source-build path. Preserve the current
  database roles, migration ordering, network isolation, volumes, secrets,
  health checks, backup signing, and pre-upgrade backup enforcement.
- Test first-run setup, migration, backup/restore and an upgrade from supported
  releases using the actual pulled images on both architectures. Test missing,
  tampered, wrong-architecture and partially published artifacts; fail closed
  without replacing an existing installation. Rollback must respect database
  schema compatibility and must not automatically revert migrations.

Only after those checks and formal release authorization may a CLI consume the
release bundle. No published GHCR packages or installation commands are implied
by this candidate workflow.
