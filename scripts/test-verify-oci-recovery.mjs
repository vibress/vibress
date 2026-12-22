import assert from 'node:assert/strict';
import test from 'node:test';
import {
  validateRecoveryInputs,
  verifyLiveDigestsMatchPlan,
  verifyRecoveryRunMetadata,
} from './verify-oci-recovery.mjs';

const SHA = 'bd159bfa8931c8fbee707e67d1a014996cf86bf7';
const OTHER_SHA = 'c1a8fd1e106f8886d710dda4ba73174d96a6d45a';
const COMPONENTS = ['api', 'worker', 'web', 'admin', 'portal', 'gateway'];
const ARCHS = ['amd64', 'arm64'];
const DIGEST = (n) => `sha256:${String(n).padStart(64, 'a')}`;

function makeExpected(overrides = {}) {
  return {
    reuseOciRunId: '51034529632',
    productSha: SHA,
    releaseTag: 'v0.2.0',
    releaseChannel: 'core-rc',
    repository: 'vibress/vibress',
    ...overrides,
  };
}

function makeRun(overrides = {}) {
  return {
    id: 51034529632,
    repository: { full_name: 'vibress/vibress' },
    path: '.github/workflows/ghcr-publish.yml',
    head_branch: 'main',
    head_sha: SHA,
    status: 'completed',
    conclusion: 'failure',
    run_attempt: 1,
    ...overrides,
  };
}

function makeJobs() {
  return [
    { name: 'admission', conclusion: 'success' },
    { name: 'validate-oci-and-sboms / dependency-audit', conclusion: 'success' },
    { name: 'validate-oci-and-sboms / promotion-rehearsal', conclusion: 'success' },
    ...COMPONENTS.flatMap((c) => ARCHS.map((a) => ({ name: `validate-oci-and-sboms / ${c} / ${a}`, conclusion: 'success' }))),
    { name: 'publish', conclusion: 'failure' },
  ];
}

function makeArtifacts() {
  return [
    { name: `promotion-plan-${SHA}-1`, expired: false },
    ...COMPONENTS.flatMap((c) => ARCHS.map((a) => ({ name: `sbom-${c}-${a}-${SHA}-1`, expired: false }))),
  ];
}

function makePlan() {
  return {
    schemaVersion: 1,
    revision: SHA,
    images: COMPONENTS.map((c, i) => ({
      component: c,
      proposedRepository: `ghcr.io/vibress/${c}`,
      index: DIGEST(i + 1),
    })),
  };
}

test('accepts valid partial-publication recovery run metadata', () => {
  const res = verifyRecoveryRunMetadata({
    run: makeRun(),
    jobs: makeJobs(),
    artifacts: makeArtifacts(),
    expected: makeExpected(),
  });
  assert.equal(res.verified, true);
  assert.equal(res.productSha, SHA);
  assert.equal(res.promotionPlanArtifact, `promotion-plan-${SHA}-1`);

  // When a run has run_attempt > 1, artifacts uploaded by attempt 1 remain valid
  // as long as the promotion plan and all 12 SBOMs match the same attempt <= run_attempt.
  const rerunRes = verifyRecoveryRunMetadata({
    run: makeRun({ run_attempt: 2 }),
    jobs: makeJobs(),
    artifacts: makeArtifacts(),
    expected: makeExpected(),
  });
  assert.equal(rerunRes.verified, true);
  assert.equal(rerunRes.attempt, '1');
  assert.equal(rerunRes.promotionPlanArtifact, `promotion-plan-${SHA}-1`);
});

test('rejects wrong repository, workflow, branch, sha, run id, and invalid inputs', () => {
  assert.throws(() => validateRecoveryInputs(makeExpected({ reuseOciRunId: '510;rm -rf /' })), /invalid reuse_oci_run_id/);
  assert.throws(() => validateRecoveryInputs(makeExpected({ productSha: 'not-a-sha' })), /invalid product_sha/);
  assert.throws(() => validateRecoveryInputs(makeExpected({ repository: 'evil/repo' })), /unexpected repository/);
  assert.throws(() => verifyRecoveryRunMetadata({ run: makeRun({ repository: { full_name: 'evil/repo' } }), jobs: makeJobs(), artifacts: makeArtifacts(), expected: makeExpected() }), /unexpected run repository/);
  assert.throws(() => verifyRecoveryRunMetadata({ run: makeRun({ path: '.github/workflows/other.yml' }), jobs: makeJobs(), artifacts: makeArtifacts(), expected: makeExpected() }), /unexpected workflow path/);
  assert.throws(() => verifyRecoveryRunMetadata({ run: makeRun({ head_branch: 'untrusted' }), jobs: makeJobs(), artifacts: makeArtifacts(), expected: makeExpected() }), /unauthorized source branch/);
  assert.throws(() => verifyRecoveryRunMetadata({ run: makeRun({ head_sha: OTHER_SHA }), jobs: makeJobs(), artifacts: makeArtifacts(), expected: makeExpected() }), /head_sha mismatch/);
});

test('rejects failed admission, failed validation job, or missing/expired artifact', () => {
  const badAdm = makeJobs().map((j) => (j.name === 'admission' ? { ...j, conclusion: 'failure' } : j));
  assert.throws(() => verifyRecoveryRunMetadata({ run: makeRun(), jobs: badAdm, artifacts: makeArtifacts(), expected: makeExpected() }), /admission/);

  const badVal = makeJobs().map((j) => (j.name === 'validate-oci-and-sboms / api / arm64' ? { ...j, conclusion: 'failure' } : j));
  assert.throws(() => verifyRecoveryRunMetadata({ run: makeRun(), jobs: badVal, artifacts: makeArtifacts(), expected: makeExpected() }), /api \/ arm64/);

  const expiredArt = makeArtifacts().map((a) => (a.name.startsWith('promotion-plan-') ? { ...a, expired: true } : a));
  assert.throws(() => verifyRecoveryRunMetadata({ run: makeRun(), jobs: makeJobs(), artifacts: expiredArt, expected: makeExpected() }), /expired/);

  const missingSbom = makeArtifacts().filter((a) => !a.name.startsWith('sbom-gateway-arm64-'));
  assert.throws(() => verifyRecoveryRunMetadata({ run: makeRun(), jobs: makeJobs(), artifacts: missingSbom, expected: makeExpected() }), /sbom-gateway-arm64/);
});

test('accepts exact live digests and rejects any digest mismatch', () => {
  const plan = makePlan();
  const live = Object.fromEntries(COMPONENTS.map((c, i) => [c, DIGEST(i + 1)]));
  const res = verifyLiveDigestsMatchPlan({ plan, liveDigests: live });
  assert.equal(res.api, DIGEST(1));
  assert.equal(res.gateway, DIGEST(6));

  const tampered = { ...live, web: DIGEST(999) };
  assert.throws(() => verifyLiveDigestsMatchPlan({ plan, liveDigests: tampered }), /live digest mismatch for web/);
});
