#!/usr/bin/env node
// Generates and verifies cryptographic bindings between the signed release descriptor,
// compose.dist.yml, promotion-plan.json, supply-chain-evidence.json, and OCI image digests.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const SHA_RE = /^[0-9a-f]{40}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const SEMVER_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const COMPONENTS = ['api', 'worker', 'web', 'admin', 'portal', 'gateway'];

function sha256File(filePath) {
  return `sha256:${createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')}`;
}

function requireCondition(condition, message) {
  if (!condition) throw new Error(`Release descriptor error: ${message}`);
}

export function buildReleaseDescriptor({
  planPath,
  sbomEvidencePath,
  composePath,
  releaseTag,
  readBackDigests,
  bundlePath,
  cliArchivePath,
  cliReleaseTag,
}) {
  requireCondition(SEMVER_TAG_RE.test(releaseTag ?? ''), 'invalid semver releaseTag');
  if (cliReleaseTag !== undefined && cliReleaseTag !== '') {
    requireCondition(SEMVER_TAG_RE.test(cliReleaseTag), 'invalid semver cliReleaseTag');
  }
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const sbom = JSON.parse(fs.readFileSync(sbomEvidencePath, 'utf8'));
  requireCondition(plan.schemaVersion === 1 && SHA_RE.test(plan.revision ?? ''), 'invalid promotion plan');
  requireCondition(sbom.schemaVersion === 1 && sbom.revision === plan.revision, 'sbom revision mismatch');
  requireCondition(plan.version === releaseTag.slice(1), 'plan version does not match releaseTag');

  const images = {};
  for (const component of COMPONENTS) {
    const entry = (plan.images ?? []).find((img) => img.component === component);
    requireCondition(entry && DIGEST_RE.test(entry.index ?? ''), `missing index digest for ${component}`);
    if (readBackDigests) {
      requireCondition(readBackDigests[component] === entry.index, `read-back digest mismatch for ${component}`);
    }
    images[component] = entry.index;
  }

  return {
    schemaVersion: 1,
    repository: 'vibress/vibress',
    version: plan.version,
    tag: releaseTag,
    revision: plan.revision,
    issuedAt: new Date().toISOString(),
    composeFile: 'compose.dist.yml',
    composeSha256: sha256File(composePath),
    ...(bundlePath ? { distBundleSha256: sha256File(bundlePath) } : {}),
    ...(cliArchivePath
      ? { cliArchive: path.basename(cliArchivePath), cliArchiveSha256: sha256File(cliArchivePath) }
      : {}),
    ...(cliReleaseTag ? { cliReleaseTag } : {}),
    promotionPlanSha256: sha256File(planPath),
    supplyChainEvidenceSha256: sha256File(sbomEvidencePath),
    images,
  };
}

export function verifyReleaseDescriptor({ descriptorPath, composePath, expectedVersion, bundlePath, cliArchivePath }) {
  const desc = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'));
  requireCondition(desc.schemaVersion === 1, 'unsupported descriptor schemaVersion');
  requireCondition(desc.repository === 'vibress/vibress', 'unexpected repository');
  requireCondition(SEMVER_TAG_RE.test(desc.tag ?? ''), 'invalid descriptor tag');
  requireCondition(desc.version === desc.tag.slice(1), 'descriptor version/tag mismatch');
  if (expectedVersion !== undefined) {
    requireCondition(desc.version === expectedVersion, `expected version ${expectedVersion}, got ${desc.version}`);
  }
  requireCondition(SHA_RE.test(desc.revision ?? ''), 'invalid descriptor revision');
  requireCondition(DIGEST_RE.test(desc.composeSha256 ?? ''), 'invalid composeSha256');
  requireCondition(sha256File(composePath) === desc.composeSha256, 'compose.dist.yml SHA-256 mismatch');
  if (bundlePath !== undefined) {
    requireCondition(DIGEST_RE.test(desc.distBundleSha256 ?? ''), 'invalid distBundleSha256');
    requireCondition(sha256File(bundlePath) === desc.distBundleSha256, 'distribution bundle SHA-256 mismatch');
  }
  if (cliArchivePath !== undefined) {
    requireCondition(typeof desc.cliArchive === 'string' && desc.cliArchive.length > 0, 'missing cliArchive');
    requireCondition(DIGEST_RE.test(desc.cliArchiveSha256 ?? ''), 'invalid cliArchiveSha256');
    requireCondition(sha256File(cliArchivePath) === desc.cliArchiveSha256, 'CLI archive SHA-256 mismatch');
  }
  if (desc.cliReleaseTag !== undefined) {
    requireCondition(SEMVER_TAG_RE.test(desc.cliReleaseTag), 'invalid descriptor cliReleaseTag');
  }
  for (const component of COMPONENTS) {
    requireCondition(DIGEST_RE.test(desc.images?.[component] ?? ''), `missing/invalid image digest for ${component}`);
  }
  return desc;
}

function isMainModule(metaUrl, entryArg) {
  if (!entryArg) return false;
  try {
    return metaUrl === pathToFileURL(fs.realpathSync(entryArg)).href;
  } catch {
    return metaUrl === pathToFileURL(path.resolve(entryArg)).href;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const cmd = process.argv[2];
  if (cmd === 'build') {
    const [, , , planPath, sbomEvidencePath, composePath, releaseTag, outPath, readBackJsonPath, bundlePath, cliArchivePath, cliReleaseTag] = process.argv;
    const readBackDigests = readBackJsonPath ? JSON.parse(fs.readFileSync(readBackJsonPath, 'utf8')) : undefined;
    const desc = buildReleaseDescriptor({
      planPath,
      sbomEvidencePath,
      composePath,
      releaseTag,
      readBackDigests,
      bundlePath,
      cliArchivePath,
      cliReleaseTag: cliReleaseTag || undefined,
    });
    fs.writeFileSync(outPath, `${JSON.stringify(desc, null, 2)}\n`, { flag: 'wx' });
    console.log(`Release descriptor written: ${outPath}`);
  } else if (cmd === 'verify') {
    const [, , , descriptorPath, composePath, expectedVersion, bundlePath, cliArchivePath] = process.argv;
    const desc = verifyReleaseDescriptor({ descriptorPath, composePath, expectedVersion, bundlePath, cliArchivePath });
    console.log(JSON.stringify(desc));
  } else {
    console.error('Usage: node scripts/release-descriptor.mjs <build|verify> ...');
    process.exit(1);
  }
}
