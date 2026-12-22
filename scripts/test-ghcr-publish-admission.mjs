import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { verifyPromotionArtifacts, verifyPublishAdmission } from './ghcr-publish-admission.mjs';
import { verifyCoreRcAcceptance } from './evaluate-release-gates.mjs';

const REV = 'a'.repeat(40);
const BASE_ENV = {
  repository: 'vibress/vibress',
  ref: 'refs/heads/main',
  refProtected: 'true',
  githubSha: REV,
  expectedSha: REV,
  approvedSha: REV,
  environmentSha: REV,
  publishEnabled: 'true',
  releaseTag: 'v1.2.0',
  packageVersion: '1.2.0',
  dryRun: false,
};

test('admits exact protected production release with matching pins and version', () => {
  const res = verifyPublishAdmission(BASE_ENV);
  assert.equal(res.mode, 'production');
  assert.equal(res.updateLatestTag, true);
});

test('disables latest tag update for prerelease tags and dry-run rehearsals', () => {
  assert.equal(verifyPublishAdmission({ ...BASE_ENV, releaseTag: 'v1.2.0-rc.1', packageVersion: '1.2.0-rc.1' }).updateLatestTag, false);
  assert.equal(
    verifyPublishAdmission({ ...BASE_ENV, publishEnabled: 'false', refProtected: 'false', dryRun: true }).mode,
    'rehearsal',
  );
});

test('admits Core M00-M08 RC release with separate RC authorization and never updates latest', () => {
  const res = verifyPublishAdmission({
    ...BASE_ENV,
    ref: 'refs/heads/readiness/production-go',
    publishEnabled: 'false',
    rcPublishEnabled: 'true',
    releaseChannel: 'core-rc',
    releaseTag: 'v1.2.0-rc.1',
    packageVersion: '1.2.0-rc.1',
  });
  assert.equal(res.mode, 'core-rc');
  assert.equal(res.releaseChannel, 'core-rc');
  assert.equal(res.requiredGateScope, '1_core_cms_framework_ga_m00_m08');
  assert.equal(res.updateLatestTag, false);
});

test('core-rc channel rejects stable GA tags and requires separate RC enablement', () => {
  assert.throws(
    () =>
      verifyPublishAdmission({
        ...BASE_ENV,
        rcPublishEnabled: 'true',
        releaseChannel: 'core-rc',
        releaseTag: 'v1.2.0',
        packageVersion: '1.2.0',
      }),
    /prerelease -rc\.N/,
  );
  assert.throws(
    () =>
      verifyPublishAdmission({
        ...BASE_ENV,
        publishEnabled: 'true',
        rcPublishEnabled: 'false',
        releaseChannel: 'core-rc',
        releaseTag: 'v1.2.0-rc.1',
        packageVersion: '1.2.0-rc.1',
      }),
    /GHCR_CORE_RC_PUBLISH_ENABLED/,
  );
});

test('Option B: admits exact approved initial v0.2.0 identity to core-rc without latest promotion or blanket exception', () => {
  const res = verifyPublishAdmission({
    ...BASE_ENV,
    publishEnabled: 'false',
    rcPublishEnabled: 'true',
    releaseChannel: 'core-rc',
    releaseTag: 'v0.2.0',
    packageVersion: '0.2.0',
  });
  assert.equal(res.mode, 'core-rc');
  assert.equal(res.releaseChannel, 'core-rc');
  assert.equal(res.requiredGateScope, '1_core_cms_framework_ga_m00_m08');
  assert.equal(res.updateLatestTag, false);
  assert.equal(res.releaseAsPrerelease, true);

  // Version mismatch rejected even for v0.2.0
  assert.throws(
    () =>
      verifyPublishAdmission({
        ...BASE_ENV,
        publishEnabled: 'false',
        rcPublishEnabled: 'true',
        releaseChannel: 'core-rc',
        releaseTag: 'v0.2.0',
        packageVersion: '0.2.1',
      }),
    /prerelease -rc\.N|does not match package\.json/,
  );

  // Arbitrary other stable-form versions remain rejected from core-rc
  for (const tag of ['v0.2.2', 'v0.3.0', 'v1.0.0']) {
    assert.throws(
      () =>
        verifyPublishAdmission({
          ...BASE_ENV,
          publishEnabled: 'false',
          rcPublishEnabled: 'true',
          releaseChannel: 'core-rc',
          releaseTag: tag,
          packageVersion: tag.slice(1),
        }),
      /prerelease -rc\.N/,
    );
  }

  // Decision 02: admits exact approved corrective v0.2.1 identity to core-rc without latest promotion
  const v021 = verifyPublishAdmission({
    ...BASE_ENV,
    publishEnabled: 'false',
    rcPublishEnabled: 'true',
    releaseChannel: 'core-rc',
    releaseTag: 'v0.2.1',
    packageVersion: '0.2.1',
  });
  assert.equal(v021.mode, 'core-rc');
  assert.equal(v021.releaseChannel, 'core-rc');
  assert.equal(v021.requiredGateScope, '1_core_cms_framework_ga_m00_m08');
  assert.equal(v021.updateLatestTag, false);
  assert.equal(v021.releaseAsPrerelease, true);

  assert.throws(
    () =>
      verifyPublishAdmission({
        ...BASE_ENV,
        publishEnabled: 'false',
        rcPublishEnabled: 'true',
        releaseChannel: 'core-rc',
        releaseTag: 'v0.2.1',
        packageVersion: '0.2.0',
      }),
    /prerelease -rc\.N|does not match package\.json/,
  );
  assert.throws(
    () =>
      verifyPublishAdmission({
        ...BASE_ENV,
        publishEnabled: 'true',
        rcPublishEnabled: 'false',
        releaseChannel: 'core-rc',
        releaseTag: 'v0.2.1',
        packageVersion: '0.2.1',
      }),
    /GHCR_CORE_RC_PUBLISH_ENABLED/,
  );
  assert.throws(
    () =>
      verifyPublishAdmission({
        ...BASE_ENV,
        publishEnabled: 'false',
        rcPublishEnabled: 'true',
        releaseChannel: 'core-rc',
        releaseTag: 'v0.2.1',
        packageVersion: '0.2.1',
        environmentSha: 'b'.repeat(40),
      }),
    /ENVIRONMENT_APPROVED_SHA/,
  );

  // Protected environment & RC enablement remain mandatory for v0.2.0
  assert.throws(
    () =>
      verifyPublishAdmission({
        ...BASE_ENV,
        publishEnabled: 'true',
        rcPublishEnabled: 'false',
        releaseChannel: 'core-rc',
        releaseTag: 'v0.2.0',
        packageVersion: '0.2.0',
      }),
    /GHCR_CORE_RC_PUBLISH_ENABLED/,
  );
  assert.throws(
    () =>
      verifyPublishAdmission({
        ...BASE_ENV,
        publishEnabled: 'false',
        rcPublishEnabled: 'true',
        releaseChannel: 'core-rc',
        releaseTag: 'v0.2.0',
        packageVersion: '0.2.0',
        environmentSha: 'b'.repeat(40),
      }),
    /ENVIRONMENT_APPROVED_SHA/,
  );

  // GA gate scope remains unchanged (M00-M12)
  const ga = verifyPublishAdmission({
    ...BASE_ENV,
    releaseTag: 'v0.2.0',
    packageVersion: '0.2.0',
    releaseChannel: 'ga',
  });
  assert.equal(ga.requiredGateScope, '4_complete_universal_platform_m00_m12');
  assert.equal(ga.updateLatestTag, true);
});

test('verifyCoreRcAcceptance fails closed without explicit RC evidence and passes with complete CI+M03+Agent06 evidence', () => {
  const baseResult = {
    selectedScope: '1_core_cms_framework_ga_m00_m08',
    candidate: { sha: REV, tree: 'b'.repeat(40), dirty: false },
    ledgerErrors: [],
    governanceAdoptionRecorded: true,
    scopes: { '1_core_cms_framework_ga_m00_m08': { authorityStatus: 'MISSING_AUTHORITATIVE_RECORD', reviewer: null } },
  };
  assert.throws(
    () => verifyCoreRcAcceptance({ result: baseResult, expectedSha: REV, rcEvidenceRaw: '' }),
    /CORE_RC_ACCEPTANCE_EVIDENCE_REQUIRED/,
  );
  const incomplete = JSON.stringify({
    schemaVersion: 1,
    scope: '1_core_cms_framework_ga_m00_m08',
    commit: REV,
    tree: 'b'.repeat(40),
    agent06ReviewVerdict: 'PASS',
    agent06ReviewSha: REV,
    passedChecks: ['build', 'e2e', 'container-scan'],
    m03PassedCount: 19,
    m03FailedCount: 0,
  });
  assert.throws(
    () => verifyCoreRcAcceptance({ result: baseResult, expectedSha: REV, rcEvidenceRaw: incomplete }),
    /CORE_RC_MISSING_REQUIRED_CHECK:platform-reference-e2e/,
  );
  const complete = JSON.stringify({
    schemaVersion: 1,
    scope: '1_core_cms_framework_ga_m00_m08',
    commit: REV,
    tree: 'b'.repeat(40),
    agent06ReviewVerdict: 'PASS',
    agent06ReviewSha: REV,
    passedChecks: ['build', 'e2e', 'container-scan', 'platform-reference-e2e'],
    m03PassedCount: 19,
    m03FailedCount: 0,
  });
  const ok = verifyCoreRcAcceptance({ result: baseResult, expectedSha: REV, rcEvidenceRaw: complete });
  assert.equal(ok.mode, 'verified_rc_evidence');
  assert.equal(ok.m03PassedCount, 19);
});

test('fails closed on missing approval, unprotected ref, mismatched SHA, version mismatch, or mutable tag', () => {
  assert.throws(() => verifyPublishAdmission({ ...BASE_ENV, publishEnabled: 'false' }), /GHCR_PUBLISH_ENABLED/);
  assert.throws(() => verifyPublishAdmission({ ...BASE_ENV, refProtected: 'false' }), /unprotected ref/);
  assert.throws(() => verifyPublishAdmission({ ...BASE_ENV, environmentSha: 'b'.repeat(40) }), /ENVIRONMENT_APPROVED_SHA/);
  assert.throws(() => verifyPublishAdmission({ ...BASE_ENV, releaseTag: 'latest' }), /invalid semver/);
  assert.throws(() => verifyPublishAdmission({ ...BASE_ENV, packageVersion: '9.9.9' }), /does not match package\.json/);
  assert.throws(() => verifyPublishAdmission({ ...BASE_ENV, repository: 'fork/vibress' }), /unexpected repository/);
});

test('verifies bound promotion plan and 1-to-1 12 platform SBOMs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ghcr-admit-'));
  try {
    const components = ['api', 'worker', 'web', 'admin', 'portal', 'gateway'];
    const plan = {
      schemaVersion: 1,
      revision: REV,
      version: '1.2.0',
      images: components.map((c) => ({
        component: c,
        proposedRepository: `ghcr.io/vibress/${c}`,
        index: `sha256:${'d'.repeat(64)}`,
        manifests: [
          { platform: { os: 'linux', architecture: 'amd64' }, digest: `sha256:${'b'.repeat(64)}` },
          { platform: { os: 'linux', architecture: 'arm64' }, digest: `sha256:${'c'.repeat(64)}` },
        ],
      })),
    };
    const planPath = path.join(dir, 'promotion-plan.json');
    fs.writeFileSync(planPath, JSON.stringify(plan));
    const planDigest = `sha256:${createHash('sha256').update(fs.readFileSync(planPath)).digest('hex')}`;
    const platformEvidence = components.flatMap((c) => [
      { component: c, platform: 'linux/amd64', manifest: `sha256:${'b'.repeat(64)}` },
      { component: c, platform: 'linux/arm64', manifest: `sha256:${'c'.repeat(64)}` },
    ]);
    const sbomPath = path.join(dir, 'supply-chain-evidence.json');
    fs.writeFileSync(
      sbomPath,
      JSON.stringify({
        schemaVersion: 1,
        revision: REV,
        version: '1.2.0',
        promotionPlan: planDigest,
        platformEvidence,
      }),
    );
    const res = verifyPromotionArtifacts({
      planPath,
      sbomEvidencePath: sbomPath,
      expectedRevision: REV,
      expectedVersion: '1.2.0',
    });
    assert.equal(res.verified, true);
    assert.equal(res.imageCount, 6);
    assert.equal(res.platformSbomCount, 12);

    // Tamper one binding and verify it fails closed
    platformEvidence[0].manifest = `sha256:${'f'.repeat(64)}`;
    fs.writeFileSync(sbomPath, JSON.stringify({ schemaVersion: 1, revision: REV, version: '1.2.0', promotionPlan: planDigest, platformEvidence }));
    assert.throws(
      () => verifyPromotionArtifacts({ planPath, sbomEvidencePath: sbomPath, expectedRevision: REV, expectedVersion: '1.2.0' }),
      /1-to-1/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
