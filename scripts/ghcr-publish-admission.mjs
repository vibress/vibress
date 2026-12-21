#!/usr/bin/env node
// Fail-closed admission and promotion plan verifier for GHCR publication (#239 / Phase 15).
import fs from 'node:fs';
import { createHash } from 'node:crypto';

const SHA_RE = /^[0-9a-f]{40}$/;
const SEMVER_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const CORE_RC_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-rc\.[1-9]\d*$/;
// Owner-approved Option B (2026-12-21): narrowly scoped initial Core v0.2.0
// Release Candidate identity on the restricted core-rc channel only.
const APPROVED_INITIAL_CORE_RC_TAG = 'v0.2.0';
const APPROVED_INITIAL_CORE_RC_VERSION = '0.2.0';
const RELEASE_CHANNELS = new Set(['ga', 'core-rc']);
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const COMPONENTS = ['api', 'worker', 'web', 'admin', 'portal', 'gateway'];
const ARCHITECTURES = ['amd64', 'arm64'];

function requireCondition(condition, message) {
  if (!condition) throw new Error(`GHCR admission failed: ${message}`);
}

export function verifyPublishAdmission({
  repository,
  ref,
  refProtected,
  githubSha,
  expectedSha,
  approvedSha,
  environmentSha,
  publishEnabled,
  rcPublishEnabled,
  releaseChannel = 'ga',
  releaseTag,
  packageVersion,
  dryRun = false,
}) {
  requireCondition(repository === 'vibress/vibress', 'unexpected repository');
  requireCondition(RELEASE_CHANNELS.has(releaseChannel), `invalid releaseChannel: ${releaseChannel}`);
  const isCoreRc = releaseChannel === 'core-rc';
  const allowedRefs = isCoreRc
    ? ['refs/heads/main', 'refs/heads/readiness/production-go', `refs/tags/${releaseTag}`]
    : ['refs/heads/main', `refs/tags/${releaseTag}`];
  requireCondition(allowedRefs.includes(ref), 'invalid ref context');
  requireCondition(SHA_RE.test(githubSha ?? ''), 'invalid githubSha');
  requireCondition(SHA_RE.test(expectedSha ?? ''), 'invalid expectedSha');
  requireCondition(githubSha === expectedSha, 'githubSha != expectedSha');
  requireCondition(SEMVER_TAG_RE.test(releaseTag ?? ''), 'invalid semver releaseTag');

  const isApprovedInitialCoreRc =
    isCoreRc &&
    releaseTag === APPROVED_INITIAL_CORE_RC_TAG &&
    packageVersion === APPROVED_INITIAL_CORE_RC_VERSION;
  if (isCoreRc && !isApprovedInitialCoreRc) {
    requireCondition(
      CORE_RC_TAG_RE.test(releaseTag ?? ''),
      `core-rc channel requires a prerelease -rc.N tag (got ${releaseTag})`,
    );
  }

  if (packageVersion !== undefined) {
    requireCondition(releaseTag.slice(1) === packageVersion, `releaseTag ${releaseTag} does not match package.json version ${packageVersion}`);
  }

  if (!dryRun) {
    requireCondition(refProtected === 'true', 'unprotected ref cannot publish');
    if (isCoreRc) {
      requireCondition(rcPublishEnabled === 'true', 'GHCR_CORE_RC_PUBLISH_ENABLED is not true');
    } else {
      requireCondition(publishEnabled === 'true', 'GHCR_PUBLISH_ENABLED is not true');
    }
    requireCondition(SHA_RE.test(approvedSha ?? ''), 'invalid GHCR_APPROVED_SHA');
    requireCondition(SHA_RE.test(environmentSha ?? ''), 'invalid GHCR_ENVIRONMENT_APPROVED_SHA');
    requireCondition(approvedSha === githubSha, 'GHCR_APPROVED_SHA mismatch');
    requireCondition(environmentSha === githubSha, 'GHCR_ENVIRONMENT_APPROVED_SHA mismatch');
  }

  const isPrerelease = releaseTag.includes('-') || isCoreRc;
  return {
    schemaVersion: 1,
    mode: dryRun ? 'rehearsal' : isCoreRc ? 'core-rc' : 'production',
    releaseChannel,
    requiredGateScope: isCoreRc ? '1_core_cms_framework_ga_m00_m08' : '4_complete_universal_platform_m00_m12',
    repository,
    revision: githubSha,
    releaseTag,
    releaseAsPrerelease: isPrerelease,
    updateLatestTag: !isPrerelease && !isCoreRc && !dryRun,
    components: COMPONENTS,
    architectures: ARCHITECTURES,
  };
}

export function verifyPromotionArtifacts({ planPath, sbomEvidencePath, expectedRevision, expectedVersion }) {
  requireCondition(SHA_RE.test(expectedRevision ?? ''), 'invalid expectedRevision');
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const sbom = JSON.parse(fs.readFileSync(sbomEvidencePath, 'utf8'));

  requireCondition(plan.schemaVersion === 1 && plan.revision === expectedRevision, 'promotion plan revision mismatch');
  requireCondition(sbom.schemaVersion === 1 && sbom.revision === expectedRevision, 'sbom evidence revision mismatch');
  if (expectedVersion !== undefined) {
    requireCondition(plan.version === expectedVersion && sbom.version === expectedVersion, 'plan/sbom version mismatch');
  }

  const planSha = `sha256:${createHash('sha256').update(fs.readFileSync(planPath)).digest('hex')}`;
  requireCondition(sbom.promotionPlan === planSha, 'sbom evidence not bound to promotion plan');

  const images = plan.images ?? [];
  requireCondition(images.length === COMPONENTS.length, 'incomplete image set in promotion plan');
  const seenComponents = new Set();
  const expectedBindings = new Set();

  for (const img of images) {
    requireCondition(COMPONENTS.includes(img.component) && !seenComponents.has(img.component), `invalid/duplicate component: ${img.component}`);
    seenComponents.add(img.component);
    requireCondition(img.proposedRepository === `ghcr.io/vibress/${img.component}`, `unexpected repository: ${img.proposedRepository}`);
    requireCondition(DIGEST_RE.test(img.index ?? ''), `invalid index digest for ${img.component}`);
    const manifests = img.manifests ?? [];
    requireCondition(manifests.length === ARCHITECTURES.length, `incomplete manifests for ${img.component}`);
    const archs = new Set();
    for (const m of manifests) {
      requireCondition(m.platform?.os === 'linux' && ARCHITECTURES.includes(m.platform?.architecture), `invalid platform for ${img.component}`);
      requireCondition(DIGEST_RE.test(m.digest ?? ''), `invalid manifest digest for ${img.component}`);
      archs.add(m.platform.architecture);
      expectedBindings.add(`${img.component}|linux/${m.platform.architecture}|${m.digest}`);
    }
    requireCondition(archs.size === ARCHITECTURES.length, `duplicate architecture for ${img.component}`);
  }

  const evidenceList = sbom.platformEvidence ?? [];
  requireCondition(Array.isArray(evidenceList) && evidenceList.length === 12, 'expected 12 platform SBOM bindings');
  const actualBindings = new Set(evidenceList.map((e) => `${e.component}|${e.platform}|${e.manifest}`));
  requireCondition(
    actualBindings.size === 12 && [...expectedBindings].every((b) => actualBindings.has(b)),
    'platformEvidence does not match promotion plan manifests 1-to-1',
  );

  return {
    verified: true,
    revision: expectedRevision,
    promotionPlanDigest: planSha,
    imageCount: images.length,
    platformSbomCount: evidenceList.length,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const mode = process.argv[2];
  const pkgVersion = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
  if (mode === 'admit') {
    const result = verifyPublishAdmission({
      repository: process.env.GITHUB_REPOSITORY,
      ref: process.env.GITHUB_REF,
      refProtected: process.env.GITHUB_REF_PROTECTED,
      githubSha: process.env.GITHUB_SHA,
      expectedSha: process.env.EXPECTED_SHA,
      approvedSha: process.env.APPROVED_SHA,
      environmentSha: process.env.ENVIRONMENT_SHA,
      publishEnabled: process.env.GHCR_PUBLISH_ENABLED,
      rcPublishEnabled: process.env.GHCR_CORE_RC_PUBLISH_ENABLED,
      releaseChannel: process.env.RELEASE_CHANNEL || 'ga',
      releaseTag: process.env.RELEASE_TAG,
      packageVersion: pkgVersion,
      dryRun: process.env.DRY_RUN === 'true',
    });
    console.log(JSON.stringify(result, null, 2));
  } else if (mode === 'verify-plan') {
    const [, , , planPath, sbomEvidencePath, expectedRevision] = process.argv;
    const result = verifyPromotionArtifacts({
      planPath,
      sbomEvidencePath,
      expectedRevision,
      expectedVersion: pkgVersion,
    });
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.error('Usage: node scripts/ghcr-publish-admission.mjs <admit|verify-plan> ...');
    process.exit(1);
  }
}
