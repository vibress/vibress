#!/usr/bin/env node
// Fail-closed GitHub Release publisher with annotated-tag verification (DIST-R02)
// and immutable-asset partial-publication recovery (DIST-R01).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyReleaseDescriptor } from './release-descriptor.mjs';

const SHA_RE = /^[0-9a-f]{40}$/;
const SEMVER_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const GA_SIGNER_REGEX = '^https://github.com/vibress/vibress/.github/workflows/ghcr-publish.yml@refs/heads/main$';
const CORE_RC_SIGNER_REGEX = '^https://github.com/vibress/vibress/.github/workflows/ghcr-publish.yml@refs/heads/(main|readiness/production-go)$';
const SIGNER_REGEX = process.env.RELEASE_CHANNEL === 'core-rc' ? CORE_RC_SIGNER_REGEX : GA_SIGNER_REGEX;
const OIDC_ISSUER = 'https://token.actions.githubusercontent.com';

export function getReleaseCreateFlags(releaseTag, releaseChannel = process.env.RELEASE_CHANNEL) {
  return releaseTag.includes('-') || releaseChannel === 'core-rc'
    ? ['--prerelease', '--latest=false']
    : [];
}

function sha256Hex(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function requireCond(condition, message) {
  if (!condition) {
    throw new Error(`Release publisher error: ${message}`);
  }
}

function isConfirmedNotFoundError(err) {
  if (!err) return false;
  if (err.status === 404 || err.statusCode === 404) return true;
  const text = `${err.message ?? ''}\n${err.stderr ?? ''}`;
  return /\bHTTP 404\b/i.test(text) || /\b404\b.*Not Found/i.test(text) || /"status"\s*:\s*"404"/.test(text);
}

export function expectedAssetNames(releaseTag, cliReleaseTag = releaseTag) {
  const cliTag = cliReleaseTag || releaseTag;
  requireCond(SEMVER_TAG_RE.test(cliTag), `invalid semver cliReleaseTag: ${cliTag}`);
  return [
    'vibress-release-descriptor.json',
    'vibress-release-descriptor.json.pem',
    'vibress-release-descriptor.json.sig',
    `vibress-dist-${releaseTag}.tar.gz`,
    'SHA256SUMS',
    `vibress-cli-${cliTag}.zip`,
    `vibress-cli-${cliTag}.zip.pem`,
    `vibress-cli-${cliTag}.zip.sig`,
    `vibress-cli-${cliTag}.zip.sha256`,
  ];
}

export function lookupTagCommitSha({ repo, releaseTag, apiGetJson }) {
  let ref;
  try {
    ref = apiGetJson(`repos/${repo}/git/ref/tags/${releaseTag}`);
  } catch (err) {
    if (isConfirmedNotFoundError(err)) {
      return null;
    }
    throw new Error(`Tag lookup failed for ${releaseTag}: ${err instanceof Error ? err.message : String(err)}`);
  }

  let obj = ref?.object;
  let depth = 0;
  while (obj && obj.type === 'tag') {
    requireCond(depth < 8, `tag dereference depth exceeded for ${releaseTag}`);
    requireCond(SHA_RE.test(obj.sha ?? ''), `invalid tag object SHA for ${releaseTag}`);
    const tagObj = apiGetJson(`repos/${repo}/git/tags/${obj.sha}`);
    obj = tagObj?.object;
    depth += 1;
  }
  requireCond(obj?.type === 'commit' && SHA_RE.test(obj.sha ?? ''), `tag ${releaseTag} did not resolve to a commit`);
  return obj.sha;
}

export function resolveTagCommitSha({ repo, releaseTag, apiGetJson }) {
  const commit = lookupTagCommitSha({ repo, releaseTag, apiGetJson });
  requireCond(commit !== null, `tag ${releaseTag} does not exist`);
  return commit;
}

function defaultGhJson(args) {
  try {
    const out = execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return JSON.parse(out);
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr) : '';
    const wrapped = new Error(`${err instanceof Error ? err.message : String(err)}${stderr ? `\n${stderr}` : ''}`);
    wrapped.stderr = stderr;
    throw wrapped;
  }
}

function defaultApiGetJson(endpoint) {
  return defaultGhJson(['api', endpoint]);
}

function defaultVerifyCosignBlob({ filePath, certPath, sigPath }) {
  execFileSync(
    'cosign',
    [
      'verify-blob',
      '--new-bundle-format=false',
      '--certificate',
      certPath,
      '--signature',
      sigPath,
      '--certificate-identity-regexp',
      SIGNER_REGEX,
      '--certificate-oidc-issuer',
      OIDC_ISSUER,
      filePath,
    ],
    { stdio: 'inherit' },
  );
}

function reverifyPublishedRelease({ repo, releaseTag, expectedSha, assetNames, getRelease, apiGetJson }) {
  const verifiedTagCommit = resolveTagCommitSha({ repo, releaseTag, apiGetJson });
  requireCond(
    verifiedTagCommit === expectedSha,
    `post-publish tag ${releaseTag} resolved to ${verifiedTagCommit}, expected ${expectedSha}`,
  );
  const published = getRelease(releaseTag);
  requireCond(published !== null, `post-publish release ${releaseTag} not found`);
  const publishedNames = new Set((published.assets ?? []).map((a) => a.name));
  for (const name of assetNames) {
    requireCond(publishedNames.has(name), `post-publish release ${releaseTag} missing asset ${name}`);
  }
}

export function reconcileAndPublishRelease({
  repo,
  releaseTag,
  cliReleaseTag = releaseTag,
  expectedSha,
  expectedVersion,
  composePath,
  stageDir,
  recoveryDir = null,
  buildFreshAssets = null,
  getRelease,
  apiGetJson = defaultApiGetJson,
  downloadAsset,
  createRelease,
  uploadAssets,
  verifyCosignBlob = defaultVerifyCosignBlob,
}) {
  const cliTag = cliReleaseTag || releaseTag;
  requireCond(SHA_RE.test(expectedSha ?? ''), 'expectedSha must be a 40-char commit SHA');
  requireCond(SEMVER_TAG_RE.test(cliTag), `invalid semver cliReleaseTag: ${cliTag}`);
  const assetNames = expectedAssetNames(releaseTag, cliTag);
  const existing = getRelease(releaseTag);

  if (!existing) {
    // DIST-R02: Check existing tag identity before fresh release creation.
    // Distinguishes confirmed 404 absence from auth/network failures; never force-updates tags.
    const existingTagCommit = lookupTagCommitSha({ repo, releaseTag, apiGetJson });
    if (existingTagCommit !== null) {
      requireCond(
        existingTagCommit === expectedSha,
        `existing tag ${releaseTag} points to unauthorized commit ${existingTagCommit}, expected ${expectedSha}`,
      );
    }

    if (buildFreshAssets) {
      buildFreshAssets(stageDir);
    }
    const assetPaths = assetNames.map((name) => path.join(stageDir, name));
    for (const p of assetPaths) {
      requireCond(fs.existsSync(p), `missing staged asset: ${path.basename(p)}`);
    }
    createRelease(releaseTag, assetPaths);
    reverifyPublishedRelease({ repo, releaseTag, expectedSha, assetNames, getRelease, apiGetJson });
    return { mode: 'fresh', uploaded: assetNames };
  }

  // DIST-R02: Always resolve the actual release tag (including annotated tags) to its commit SHA.
  const resolvedTagCommit = resolveTagCommitSha({ repo, releaseTag, apiGetJson });
  requireCond(
    resolvedTagCommit === expectedSha,
    `existing release tag ${releaseTag} resolves to ${resolvedTagCommit}, expected ${expectedSha}`,
  );
  const isPrereleaseChannel =
    releaseTag.includes('-') || process.env.RELEASE_CHANNEL === 'core-rc';
  if (isPrereleaseChannel && existing.isPrerelease === false) {
    throw new Error(`Release publisher error: existing prerelease tag ${releaseTag} is marked as non-prerelease`);
  }
  if (SHA_RE.test(existing.targetCommitish ?? '')) {
    requireCond(
      existing.targetCommitish === expectedSha,
      `existing release targetCommitish ${existing.targetCommitish} !== ${expectedSha}`,
    );
  }

  // DIST-R01: Resume using ONLY the original immutable signed asset set
  // (from the release itself and/or the pre-publication durable recoveryDir).
  // Never regenerate timestamps, certificates, or signatures during recovery.
  const existingNames = new Set((existing.assets ?? []).map((a) => a.name));
  const mandatorySigned = [
    'vibress-release-descriptor.json',
    'vibress-release-descriptor.json.pem',
    'vibress-release-descriptor.json.sig',
    `vibress-dist-${releaseTag}.tar.gz`,
    `vibress-cli-${cliTag}.zip`,
    `vibress-cli-${cliTag}.zip.pem`,
    `vibress-cli-${cliTag}.zip.sig`,
  ];

  fs.mkdirSync(stageDir, { recursive: true });
  const missingSignedToUpload = [];

  for (const name of assetNames) {
    const stagePath = path.join(stageDir, name);
    const recoveryPath = recoveryDir ? path.join(recoveryDir, name) : null;
    const hasRecovery = Boolean(recoveryPath && fs.existsSync(recoveryPath));

    if (existingNames.has(name)) {
      downloadAsset(releaseTag, name, stageDir);
      requireCond(fs.existsSync(stagePath), `failed to download existing asset ${name}`);
      if (hasRecovery) {
        requireCond(
          sha256Hex(stagePath) === sha256Hex(recoveryPath),
          `existing release asset ${name} does not match original immutable artifact`,
        );
      }
    } else if (hasRecovery) {
      fs.copyFileSync(recoveryPath, stagePath);
      if (mandatorySigned.includes(name)) {
        missingSignedToUpload.push(stagePath);
      }
    } else if (mandatorySigned.includes(name)) {
      throw new Error(
        `Release publisher error: cannot resume interrupted release ${releaseTag}: missing immutable signed asset ${name}`,
      );
    }
  }

  const descPath = path.join(stageDir, 'vibress-release-descriptor.json');
  const distPath = path.join(stageDir, `vibress-dist-${releaseTag}.tar.gz`);
  const cliPath = path.join(stageDir, `vibress-cli-${cliTag}.zip`);

  verifyCosignBlob({
    filePath: descPath,
    certPath: `${descPath}.pem`,
    sigPath: `${descPath}.sig`,
  });
  verifyCosignBlob({
    filePath: cliPath,
    certPath: `${cliPath}.pem`,
    sigPath: `${cliPath}.sig`,
  });

  const desc = verifyReleaseDescriptor({
    descriptorPath: descPath,
    composePath,
    expectedVersion,
    bundlePath: distPath,
    cliArchivePath: cliPath,
  });
  requireCond(desc.revision === expectedSha, `descriptor revision ${desc.revision} !== ${expectedSha}`);
  if (desc.cliReleaseTag !== undefined) {
    requireCond(desc.cliReleaseTag === cliTag, `descriptor cliReleaseTag ${desc.cliReleaseTag} !== ${cliTag}`);
  }

  const expectedSums = `${sha256Hex(distPath)}  vibress-dist-${releaseTag}.tar.gz\n${sha256Hex(descPath)}  vibress-release-descriptor.json\n`;
  const expectedCliSum = `${sha256Hex(cliPath)}  vibress-cli-${cliTag}.zip\n`;

  const sumsPath = path.join(stageDir, 'SHA256SUMS');
  const cliSumPath = path.join(stageDir, `vibress-cli-${cliTag}.zip.sha256`);

  const missingToUpload = [...missingSignedToUpload];
  if (existingNames.has('SHA256SUMS')) {
    requireCond(fs.readFileSync(sumsPath, 'utf8') === expectedSums, 'existing SHA256SUMS does not match verified immutable assets');
  } else {
    if (fs.existsSync(sumsPath)) {
      requireCond(fs.readFileSync(sumsPath, 'utf8') === expectedSums, 'recovered SHA256SUMS does not match verified immutable assets');
    } else {
      fs.writeFileSync(sumsPath, expectedSums, 'utf8');
    }
    missingToUpload.push(sumsPath);
  }

  if (existingNames.has(`vibress-cli-${cliTag}.zip.sha256`)) {
    requireCond(
      fs.readFileSync(cliSumPath, 'utf8') === expectedCliSum,
      `existing vibress-cli-${cliTag}.zip.sha256 does not match verified CLI archive`,
    );
  } else {
    if (fs.existsSync(cliSumPath)) {
      requireCond(
        fs.readFileSync(cliSumPath, 'utf8') === expectedCliSum,
        `recovered vibress-cli-${cliTag}.zip.sha256 does not match verified CLI archive`,
      );
    } else {
      fs.writeFileSync(cliSumPath, expectedCliSum, 'utf8');
    }
    missingToUpload.push(cliSumPath);
  }

  if (missingToUpload.length > 0) {
    uploadAssets(releaseTag, missingToUpload);
  }
  reverifyPublishedRelease({ repo, releaseTag, expectedSha, assetNames, getRelease, apiGetJson });
  return { mode: 'resumed', uploaded: missingToUpload.map((p) => path.basename(p)) };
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
  const [, , mode, releaseTag, expectedSha, composePath, stageDir, recoveryDirArg, cliReleaseTagArg] = process.argv;
  const repo = process.env.GITHUB_REPOSITORY || 'vibress/vibress';
  const getRelease = (tag) => {
    try {
      return defaultGhJson(['release', 'view', tag, '--json', 'targetCommitish,assets,isPrerelease']);
    } catch (err) {
      const text = `${err?.message ?? ''}\n${err?.stderr ?? ''}`;
      if (/release not found/i.test(text) || isConfirmedNotFoundError(err)) {
        return null;
      }
      throw err;
    }
  };

  if (mode === 'publish') {
    const result = reconcileAndPublishRelease({
      repo,
      releaseTag,
      cliReleaseTag: cliReleaseTagArg || process.env.CLI_RELEASE_TAG || releaseTag,
      expectedSha,
      expectedVersion: releaseTag.replace(/^v/, ''),
      composePath,
      stageDir,
      recoveryDir: recoveryDirArg || stageDir,
      getRelease,
      downloadAsset: (tag, name, dir) => {
        execFileSync('gh', ['release', 'download', tag, '--pattern', name, '--dir', dir], { stdio: 'inherit' });
      },
      createRelease: (tag, assetPaths) => {
        const prereleaseFlags = getReleaseCreateFlags(tag, process.env.RELEASE_CHANNEL);
        execFileSync(
          'gh',
          [
            'release',
            'create',
            tag,
            ...assetPaths,
            ...prereleaseFlags,
            '--target',
            expectedSha,
            '--title',
            `Vibress ${tag}`,
            '--notes',
            `Signed release assets for ${tag} (${expectedSha}).`,
          ],
          { stdio: 'inherit' },
        );
      },
      uploadAssets: (tag, paths) => {
        execFileSync('gh', ['release', 'upload', tag, ...paths], { stdio: 'inherit' });
      },
    });
    console.log(JSON.stringify(result));
  } else {
    console.error('Usage: node scripts/release-publisher.mjs publish <tag> <sha> <composePath> <stageDir> [recoveryDir] [cliReleaseTag]');
    process.exit(2);
  }
}
