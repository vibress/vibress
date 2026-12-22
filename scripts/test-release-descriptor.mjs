import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildReleaseDescriptor, verifyReleaseDescriptor } from './release-descriptor.mjs';

const REV = 'a'.repeat(40);
const COMPONENTS = ['api', 'worker', 'web', 'admin', 'portal', 'gateway'];

test('builds and verifies cryptographically bound release descriptor', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rel-desc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const composePath = path.join(dir, 'compose.dist.yml');
  fs.writeFileSync(composePath, 'services:\n  api:\n    image: ghcr.io/vibress/api@sha256:...\n');
  const planPath = path.join(dir, 'promotion-plan.json');
  const readBack = Object.fromEntries(COMPONENTS.map((c, i) => [c, `sha256:${String(i).repeat(64)}`]));
  fs.writeFileSync(
    planPath,
    JSON.stringify({
      schemaVersion: 1,
      revision: REV,
      version: '1.2.0',
      images: COMPONENTS.map((c) => ({ component: c, index: readBack[c] })),
    }),
  );
  const sbomPath = path.join(dir, 'supply-chain-evidence.json');
  fs.writeFileSync(sbomPath, JSON.stringify({ schemaVersion: 1, revision: REV }));

  const bundlePath = path.join(dir, 'vibress-dist-v1.2.0.tar.gz');
  fs.writeFileSync(bundlePath, 'fake-tarball-content');
  const cliArchivePath = path.join(dir, 'vibress-cli-v1.2.0.zip');
  fs.writeFileSync(cliArchivePath, 'fake-cli-zip-content');

  const desc = buildReleaseDescriptor({
    planPath,
    sbomEvidencePath: sbomPath,
    composePath,
    releaseTag: 'v1.2.0',
    readBackDigests: readBack,
    bundlePath,
    cliArchivePath,
  });
  const descPath = path.join(dir, 'vibress-release-descriptor.json');
  fs.writeFileSync(descPath, JSON.stringify(desc, null, 2));

  const verified = verifyReleaseDescriptor({
    descriptorPath: descPath,
    composePath,
    expectedVersion: '1.2.0',
    bundlePath,
    cliArchivePath,
  });
  assert.equal(verified.images.api, readBack.api);
  assert.equal(verified.distBundleSha256, desc.distBundleSha256);
  assert.equal(verified.cliArchive, 'vibress-cli-v1.2.0.zip');
  assert.equal(verified.cliArchiveSha256, desc.cliArchiveSha256);

  // Tamper CLI archive -> must fail closed
  fs.writeFileSync(cliArchivePath, 'tampered-cli-zip-content');
  assert.throws(
    () => verifyReleaseDescriptor({ descriptorPath: descPath, composePath, expectedVersion: '1.2.0', bundlePath, cliArchivePath }),
    /CLI archive SHA-256 mismatch/,
  );

  // Tamper bundle -> must fail closed
  fs.writeFileSync(bundlePath, 'tampered-tarball-content');
  assert.throws(
    () => verifyReleaseDescriptor({ descriptorPath: descPath, composePath, expectedVersion: '1.2.0', bundlePath }),
    /distribution bundle SHA-256 mismatch/,
  );

  // Tamper compose.dist.yml -> must fail closed
  fs.writeFileSync(composePath, 'services:\n  api:\n    image: evil:latest\n');
  assert.throws(
    () => verifyReleaseDescriptor({ descriptorPath: descPath, composePath, expectedVersion: '1.2.0' }),
    /compose\.dist\.yml SHA-256 mismatch/,
  );
});

test('release-descriptor CLI executes from paths with spaces and Arabic characters', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rel desc مسار '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scriptCopy = path.join(dir, 'release-descriptor.mjs');
  fs.copyFileSync(path.resolve('scripts/release-descriptor.mjs'), scriptCopy);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
  let exitCode = 0;
  try {
    execFileSync(process.execPath, [scriptCopy], { stdio: 'pipe' });
  } catch (err) {
    exitCode = err.status;
  }
  assert.equal(exitCode, 1);
});

test('supports optional additive cliReleaseTag for independent CLI versioning', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rel-desc-cli-tag-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const composePath = path.join(dir, 'compose.dist.yml');
  fs.writeFileSync(composePath, 'services:\n  api:\n    image: ghcr.io/vibress/api@sha256:...\n');
  const planPath = path.join(dir, 'promotion-plan.json');
  const readBack = Object.fromEntries(COMPONENTS.map((c, i) => [c, `sha256:${String(i).repeat(64)}`]));
  fs.writeFileSync(
    planPath,
    JSON.stringify({
      schemaVersion: 1,
      revision: REV,
      version: '0.2.1',
      images: COMPONENTS.map((c) => ({ component: c, index: readBack[c] })),
    }),
  );
  const sbomPath = path.join(dir, 'supply-chain-evidence.json');
  fs.writeFileSync(sbomPath, JSON.stringify({ schemaVersion: 1, revision: REV }));
  const bundlePath = path.join(dir, 'vibress-dist-v0.2.1.tar.gz');
  fs.writeFileSync(bundlePath, 'fake-dist');
  const cliArchivePath = path.join(dir, 'vibress-cli-v0.2.0.zip');
  fs.writeFileSync(cliArchivePath, 'fake-cli-v020');

  const desc = buildReleaseDescriptor({
    planPath,
    sbomEvidencePath: sbomPath,
    composePath,
    releaseTag: 'v0.2.1',
    readBackDigests: readBack,
    bundlePath,
    cliArchivePath,
    cliReleaseTag: 'v0.2.0',
  });
  assert.equal(desc.schemaVersion, 1);
  assert.equal(desc.tag, 'v0.2.1');
  assert.equal(desc.version, '0.2.1');
  assert.equal(desc.cliReleaseTag, 'v0.2.0');
  assert.equal(desc.cliArchive, 'vibress-cli-v0.2.0.zip');

  const descPath = path.join(dir, 'vibress-release-descriptor.json');
  fs.writeFileSync(descPath, JSON.stringify(desc, null, 2));
  const verified = verifyReleaseDescriptor({
    descriptorPath: descPath,
    composePath,
    expectedVersion: '0.2.1',
    bundlePath,
    cliArchivePath,
  });
  assert.equal(verified.cliReleaseTag, 'v0.2.0');

  // Invalid or path-traversal cliReleaseTag must fail closed
  for (const badTag of ['../v0.2.0', '0.2.0', 'v0.2.0;rm', 'v0.2.0/extra']) {
    assert.throws(
      () =>
        buildReleaseDescriptor({
          planPath,
          sbomEvidencePath: sbomPath,
          composePath,
          releaseTag: 'v0.2.1',
          readBackDigests: readBack,
          bundlePath,
          cliArchivePath,
          cliReleaseTag: badTag,
        }),
      /invalid semver cliReleaseTag/,
    );
  }
});
