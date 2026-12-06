# Proposed container release trust and publication policy

**Status: PROPOSED — NOT APPROVED — PRODUCTION_NO_GO.**

This is an additive consumer verification slice, not a production publisher.
No existing release authority, signing pin, OIDC policy, GitHub environment,
package access or deployment contract changes. The source-build installation
remains canonical. PR #236's OCI/SBOM candidate workflow is not a release
workflow. Do not promote its pull-request merge checkout to a production tag.

## Proposed identity (requires owner and independent review)

- Registry destinations: exactly ghcr.io/vibress/{api,worker,web,admin,portal,gateway}.
- Source: the authorized immutable release revision on a protected version tag.
- Proposed signing workflow: .github/workflows/container-release.yml (read-only
  admission implemented; signer not implemented). Exact Sigstore certificate identity:
  https://github.com/vibress/vibress/.github/workflows/container-release.yml@refs/tags/vVERSION.
- Exact OIDC issuer: https://token.actions.githubusercontent.com.
- Sign each of the six index digests and twelve child manifest digests.
  Do not accept wildcard identities, mutable tags, PR identities, the old
  repository identity or disabled transparency-log/certificate checks.
- Protect release workflow source, tag creation/update/deletion and registry
  writers. An environment alone is not proof that the configuration exists or
  that an owner authorized the exact revision.

The verifier uses the proposed exact identity and issuer with Cosign's normal
signature verification. Its required plan digest, revision and version must
come from an independently authenticated, owner-authorized release record;
never calculate a new trusted pin from untrusted downloaded metadata. The
verifier is not a trust bootstrap, an approval evaluator, an inventory validator
or a provenance verifier. A matching identity does not alone prove the source
commit or approved build. The trusted release record, signed provenance,
SBOM attestations and trusted Cosign installation remain prerequisites.

## Read-only verifier

`scripts/verify-container-release.py` reads the candidate promotion-plan v1
format used by the OCI preparer. It verifies an externally pinned plan hash,
requires six allowlisted image repositories and two platforms per repository,
recomputes the deterministic index digest from child descriptors, then asks
Cosign to verify all eighteen digest-pinned images against the exact identity
for the supplied version tag. It stops on the first error. No writes to GHCR,
tag lookups, signing or installation.

Offline unit tests: `python3 -B scripts/test-verify-container-release.py`.
The tests mock the Cosign process; real verification against official images
and independently trusted installation of a pinned Cosign binary remain
required. Do not distribute a release or install based on the tests alone.

## Read-only publisher preflight

`scripts/preflight-container-release.py` reuses the plan validation contract,
checks the exact clean local checkout, root package version and tag, invokes
the existing canonical evaluator with `--require-go`, and verifies the returned
candidate SHA/tree and authorization. Only then does it check all six version
destinations via fixed HTTPS GET requests to GHCR. It requires a short-lived
registry-scoped read bearer in `GHCR_READ_TOKEN`, supplied by an authorized
operator (not a raw GitHub token). A successful repository tags-list response
must establish repository access before an explicit MANIFEST_UNKNOWN response
is accepted for the version tag. Existing tags, missing repositories, denied
access, redirects, unknown or malformed responses and network failures block.
There is no initial package provisioning or automatic recovery in this slice.
No credentials should be pasted into chat, source, or logs.

Preflight is read-only, not an atomic reservation or proof of exclusive
write access. Owner-approved package/environment provisioning and the
authenticated release record remain independent requirements. The caller
must supply an independently trusted plan digest; the script does not
authenticate that record or prove that all deployment gates are met.
Run only in the approved operator environment against the exact tagged
source after the canonical gate permits it. The current NO-GO is expected
to block before network access. Offline unit tests:
`python3 -B scripts/test-preflight-container-release.py`.
Registry and gate process calls are mocked in these tests; real registry
permissions and protected-release verification remain untested.

## Read-only release admission workflow

The proposed signing workflow path now contains a manual-dispatch,
read-only source admission job. It serializes admission runs globally, requires
the canonical repository and GitHub server, a protected version tag context,
matching workflow ref and SHA, and the existing canonical release gate. Its
checkout action is pinned to the commit observed for v7.0.1 in the verifier CI.
No environment, secrets, inputs that assert approval, package-write, OIDC,
attestation permission, registry call or publication job is configured.

`GITHUB_REF_PROTECTED` is a necessary indicator, not proof that a tag ruleset
has all required controls. Before activation, inspect the actual ruleset and
protected environment. A named GitHub environment must not be referenced
until the owner has verified its protection settings; an unknown environment
may be created without protection. No branch or PR invocation is accepted.
The workflow requires a clean checkout and reuses the existing
`--require-go` gate, not an independent approval mechanism. The canonical
authority-record path was absent from main at
`f158735b055d0957833b324f79ed0ccf630dee71`. The current gate is expected
to block release admission. A candidate SHA stored in a tracked record on
the same candidate also raises a self-reference problem; the approval-record
binding model must be clarified and formally approved before enabling a
publisher. Do not solve it by ignoring the candidate SHA, synthesizing GO or
injecting untrusted approval records.

Offline tests: `python3 -B scripts/test-check-container-release-admission.py`.
Mocked authorization calls test control flow; they do not establish real
owner approval or tag protections. The actual admission workflow is
manual-only and cannot be dispatched until available on the default branch.
The GHCR publication job is deliberately absent pending these prerequisites.

## Proposed detached authority-record v1 contract — not activated

Freeze and review the source commit and tree first; place the authority record
outside that Git tree. Sign canonical record bytes using two distinct Ed25519
keys (owner and independent reviewer), with role-specific domain separation.
Bind the canonical repository, source SHA/tree, exact version, promotion-plan
digest, supply-chain-evidence digest, every existing DEC/A/G decision and its
evidence digest, independent review, merge and production authorization.
The proposed v1 accepts only complete affirmative records, no risk exceptions,
and an explicit UTC validity window of at most 24 hours. Keys, signatures and
record contents in tests are synthetic; they are not real approvals.

The verifier in `scripts/verify-detached-release-authority.mjs` requires
external trusted pins for the currently authorized record, distinct public
keys, candidate and artifact identity. It verifies real Ed25519 signatures
over the exact canonical bytes before parsing. It rejects malformed, duplicate
or conflicting fields, stale/expired/future records and replay against a
different current record pin. The record and keys cannot select their own
trusted pins. Key separation is necessary but not proof of independent people
or agents. Evidence digests bind references, not proof of their correctness.

The proposed serialization is sorted JSON object keys, UTF-8, no whitespace
or final newline (not a general JCS implementation). Signature message bytes
are UTF-8 of "vibress:release-authority:v1:owner" or "...:reviewer", followed
by NUL and the exact record bytes. Public keys are canonical DER SPKI,
signatures raw 64 bytes, pins SHA-256 of the corresponding exact bytes.
The verifier returns a non-authorizing evidence status only. It does not
return GO or feed records into the canonical evaluator. No authority file,
production key, trust pin, signature or approval is generated or installed.

Before activation, approve the key custody/rotation and independently
authenticated current-record distribution/revocation mechanism. The trusted
current-record pin must be checked fresh by the operator, not cached forever,
accepted from a PR, derived from the downloaded record, or provided through
an unprotected workflow input. The clock must be trusted. The 24-hour lifetime
is a proposed design decision, not adopted policy. Both independent review
and owner authorization of the actual candidate/evidence remain mandatory.
A separate approved adapter must pass only authenticated records into the
unchanged canonical evaluation logic, retaining all Epic evidence gates.
A signed record alone does not establish GO; no production publication is
enabled by this slice. A revoked record cannot be rejected if an operator
continues using a stale external pin: live trust distribution is still needed.

Run `node --test scripts/test-verify-detached-release-authority.mjs`.
The tests exercise real cryptographic verification with generated disposable
keys; they do not certify the production authority infrastructure.

## Detached authority evaluator integration rehearsal

The test-only module `scripts/rehearse-detached-release-evaluation.mjs`
connects the detached verifier to the existing exported `evaluateEvidence`
function. It snapshots and verifies the signed bytes before parsing their
authorityRecords, binds them to the same clean candidate SHA/tree and rejects
caller-supplied authority records. It invokes the existing canonical logic,
not a duplicate gate implementation, and returns diagnostic blockers and
incomplete scopes only. It never returns the canonical GO/authorization
result, the records, or permission to publish. A positive fixture is still
a rehearsal. This module has no production CLI or caller; do not use its
diagnostics as admission or release authorization.

The synthetic test harness supplies ledger entries and evidence callbacks,
external trust pins and a fixed test clock. These are not a trusted production
context. Tests use real Ed25519 signatures, and verify that valid signatures
do not override blocked/missing Epics, missing source, stale independent
review, ledger errors or dirty/mismatched candidates. They also cover
invalid signatures, expiry, replaced record pins, direct record injection
and scope gaps. The canonical evaluator can report its gate conditions
satisfied while a scope or formal Epic closure remains incomplete; this
rehearsal explicitly reports those conditions separately, without changing
the existing semantics or declaring a release authorized.

Run `node --test scripts/test-rehearse-detached-release-evaluation.mjs`.
The canonical evaluator CLI and release admission workflow are unchanged.
Before production integration, an independently reviewed and owner-approved
adapter must obtain the canonical ledger and real Git/source evidence from
the exact frozen checkout, authenticate live trust/revocation data and
clock, validate the actual referenced evidence and release scope, and
enforce all existing authorization and publication requirements. Do not
wire a test fixture or caller-controlled evidence callbacks into production.

## Proposed short-lived trust and revocation snapshot

The release trust verifier reuses detached Ed25519 and operator-pinned
identity patterns from the existing plugin trust model, without sharing
plugin keys or permissions. A separate root signs canonical JSON bytes with
the domain prefix UTF-8 "vibress:release-trust:v1" followed by NUL.
The snapshot binds the canonical repository, monotonic positive sequence,
UTC issuance/expiry (proposed maximum five minutes), one active authority
record digest, distinct owner and reviewer key digests, and sorted unique
lists of revoked key/record digests (each bounded at 256). The root key,
owner key and reviewer key must be distinct. All pins use SHA-256.
The verifier requires independently authenticated root-key digest, exact
current snapshot digest, minimum accepted sequence and trusted clock.
It rejects stale pins, rollback, wrong scope, bad signatures, expired or
future snapshots, malformed lists and active revoked keys/records.

The rehearsal bridge derives authority pins only from verified snapshot
bytes and checks the separate expected source and artifact identities.
It does not accept authority-supplied trust pins or clock. Rotating a role
key or changing the active record invalidates the old authority for this
snapshot. The unchanged canonical evaluator still reports missing evidence.
No output is production admission. Tests use disposable keys and fixtures.

Not implemented in the snapshot verifier itself: durable monotonic state storage, live authenticated snapshot
retrieval, root custody/rotation or recovery, actual key revocation operations,
and synchronization of the trust check with registry publication. A stale
external pin and clock can still permit a stale snapshot; a signed snapshot
does not prove that it is the latest. Before activation require a fresh
authenticated current pin and rollback floor, persist the accepted sequence
with equivocation detection in operator-controlled state, fail on unavailable
trust service, and recheck immediately before privileged operations. Expiry
bounds a cache window, not instant revocation or cancellation of an in-flight
write. Five minutes, one active record, and the root/role separation are
proposed design choices, not adopted governance. No production keys, trust
service, signer, publisher or credentials are provisioned.

Run `node --test scripts/test-verify-release-trust-snapshot.mjs`.

## Proposed local persistent trust checkpoint and file handoff

The Linux-only checkpoint module accepts a bounded, signed snapshot file
set (snapshot.json, root.der, snapshot.sig) from a separate operator-controlled
distribution directory. Both directories must be canonical, owned by the
operator UID and mode 0700; files must be regular, singly linked, mode 0600,
and read through a bounded no-follow descriptor. The operator must protect
all ancestor directories and use a local filesystem with atomic rename and
fsync semantics. This is a local handoff contract, not an authenticated
network service. Exact independent current snapshot/root pins, minimum
sequence and trusted time are still required. Mixed files fail verification.

The explicit bootstrap function initializes a missing checkpoint once; normal
acceptance never bootstraps or resets missing/corrupt state. An exclusive
directory lock serializes local callers. A new checkpoint is written to a
private exclusive temporary file, fsynced, atomically renamed and its parent
directory fsynced before returning. Older sequence numbers, conflicting
snapshot digests at the same sequence, removal of prior revocations, and
root-pin changes are refused. Existing locks fail closed, including a lock
left after a crash. Do not automatically delete a lock or reset state; an
authorized operator must establish that no writer is active and reconcile
the checkpoint against a separately authenticated current pin and rollback
floor. Back up state and use a verified current floor during recovery; a
compromised operator UID, filesystem rollback or deletion can defeat local
state alone. This is not distributed locking, hardware-backed monotonic
storage, or defense against a malicious privileged local operator.

No trust root is created or rotated and no real current-pin service,
network transport, recovery automation or release publisher is installed.
Revocations are cumulative within the bounded v1 lists; reaching the limit
requires an approved successor policy rather than pruning old entries.
This module returns non-authorizing diagnostics only and is not connected
to production admission. The local file handoff cannot prove live freshness:
the separately authenticated latest pin and clock must be refreshed before
each future privileged operation. The proposed single-host local checkpoint
requires independent review and owner approval before any deployment.

Run `node --test scripts/test-release-trust-checkpoint.mjs` on Linux.
The tests use temporary directories and ephemeral keys, including a
separate Node process to check persisted rollback refusal.

## Publication activation checklist (not implemented)

1. Require the existing canonical `scripts/evaluate-release-gates.mjs`
   production authorization evaluation to return GO for the exact clean
   candidate, plus the actual owner authorization and independent review.
   A successful CI run or a candidate evidence file is not an approval.
2. Verify package ownership, visibility, repository linkage and registry
   writers, configure a protected environment with required human review,
   restrict deployments to approved release tags, prevent self-review
   where a separate authorized operator is available, and disallow bypass.
   Do not assume referencing a new environment automatically protects it.
3. Pin and independently verify production actions, registry client, Cosign
   and build bases. Keep read-only build/scan jobs separate from the approved
   publication/signing job. Grant only that job the necessary package-write
   and OIDC permissions. Do not grant such permissions to a PR workflow.
4. Rebuild and scan only the approved release source, retain all twelve
   artifacts from a single successful run/attempt and verify the complete
   set before any registry writes. Promote the exact scanned manifests with
   digest preservation; verify remote read-back. Generate and authenticate
   source-bound provenance and per-platform SBOM attestations.
5. Serialize releases, restrict other registry writers, preflight all version
   destinations, and reject existing incompatible version bindings. Do not
   treat a failed lookup as absence. A registry tag preflight is not an atomic
   compare-and-set; GHCR multi-package writes cannot be assumed transactional.
   Stage by unique candidate references; never overwrite an authorized
   version. Fail closed on conflicts; handle partial writes through explicit
   reconciliation and owner-approved recovery, not destructive cleanup.
6. Only expose the final signed, complete release descriptor after all six
   indexes, twelve child manifests, trusted signatures, provenance, SBOMs,
   registry read-back, and clean consumer verification succeed. Require
   digest-pinned install/upgrade bundles, and actual fresh-install, supported
   upgrade and backup/restore tests on both architectures. Do not publish or
   consume a partial release or use latest as an installation contract.

## References

- https://docs.sigstore.dev/quickstart/quickstart-ci/
- https://docs.sigstore.dev/certificate_authority/oidc-in-fulcio/
- https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments
