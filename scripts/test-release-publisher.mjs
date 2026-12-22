import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildReleaseDescriptor } from './release-descriptor.mjs';
import { expectedAssetNames, getReleaseCreateFlags, lookupTagCommitSha, reconcileAndPublishRelease, resolveTagCommitSha } from './release-publisher.mjs';

const REV = 'a'.repeat(40);
const OTHER_REV = 'b'.repeat(40);
const COMPONENTS = ['api', 'worker', 'web', 'admin', 'portal', 'gateway'];

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function makeFixture(dir) {
  const composePath = path.join(dir, 'compose.dist.yml');
  fs.writeFileSync(composePath, 'services:\n  api:\n    image: ghcr.io/vibress/api@sha256:' + '1'.repeat(64) + '\n');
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

  const originDir = path.join(dir, 'origin');
  fs.mkdirSync(originDir);
  const distPath = path.join(originDir, 'vibress-dist-v1.2.0.tar.gz');
  const cliPath = path.join(originDir, 'vibress-cli-v1.2.0.zip');
  fs.writeFileSync(distPath, 'dist-bytes');
  fs.writeFileSync(cliPath, 'cli-bytes');

  const desc = buildReleaseDescriptor({
    planPath,
    sbomEvidencePath: sbomPath,
    composePath,
    releaseTag: 'v1.2.0',
    readBackDigests: readBack,
    bundlePath: distPath,
    cliArchivePath: cliPath,
  });
  const descPath = path.join(originDir, 'vibress-release-descriptor.json');
  fs.writeFileSync(descPath, JSON.stringify(desc, null, 2) + '\n');
  fs.writeFileSync(`${descPath}.pem`, 'cert-desc');
  fs.writeFileSync(`${descPath}.sig`, 'sig-desc');
  fs.writeFileSync(`${cliPath}.pem`, 'cert-cli');
  fs.writeFileSync(`${cliPath}.sig`, 'sig-cli');
  fs.writeFileSync(
    path.join(originDir, 'SHA256SUMS'),
    `${sha256(fs.readFileSync(distPath))}  vibress-dist-v1.2.0.tar.gz\n${sha256(fs.readFileSync(descPath))}  vibress-release-descriptor.json\n`,
  );
  fs.writeFileSync(
    path.join(originDir, 'vibress-cli-v1.2.0.zip.sha256'),
    `${sha256(fs.readFileSync(cliPath))}  vibress-cli-v1.2.0.zip\n`,
  );
  return { composePath, originDir };
}

test('DIST-R02: resolves lightweight, annotated, nested tags, and distinguishes 404 from network/auth errors', () => {
  assert.equal(
    resolveTagCommitSha({
      repo: 'vibress/vibress',
      releaseTag: 'v1.2.0',
      apiGetJson: () => ({ object: { type: 'commit', sha: REV } }),
    }),
    REV,
  );

  // Nested annotated tags (tag -> tag -> commit)
  const tag1 = 'c'.repeat(40);
  const tag2 = 'd'.repeat(40);
  assert.equal(
    resolveTagCommitSha({
      repo: 'vibress/vibress',
      releaseTag: 'v1.2.0',
      apiGetJson: (endpoint) => {
        if (endpoint.includes('/git/ref/tags/')) return { object: { type: 'tag', sha: tag1 } };
        if (endpoint.endsWith(tag1)) return { object: { type: 'tag', sha: tag2 } };
        if (endpoint.endsWith(tag2)) return { object: { type: 'commit', sha: REV } };
        throw new Error(`unexpected endpoint: ${endpoint}`);
      },
    }),
    REV,
  );

  // Confirmed 404 returns null
  assert.equal(
    lookupTagCommitSha({
      repo: 'vibress/vibress',
      releaseTag: 'v1.2.0',
      apiGetJson: () => {
        const err = new Error('HTTP 404: Not Found');
        err.status = 404;
        throw err;
      },
    }),
    null,
  );

  // Network / auth 403 / 500 error MUST throw (never treated as absent tag)
  assert.throws(
    () =>
      lookupTagCommitSha({
        repo: 'vibress/vibress',
        releaseTag: 'v1.2.0',
        apiGetJson: () => {
          throw new Error('HTTP 403: Resource not accessible by integration');
        },
      }),
    /Tag lookup failed/,
  );
});

test('DIST-R02: fresh publication checks existing tag identity and rejects unauthorized commit without creating release', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rel-pub-fresh-tag-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { composePath, originDir } = makeFixture(dir);
  let created = false;

  assert.throws(
    () =>
      reconcileAndPublishRelease({
        repo: 'vibress/vibress',
        releaseTag: 'v1.2.0',
        expectedSha: REV,
        expectedVersion: '1.2.0',
        composePath,
        stageDir: originDir,
        getRelease: () => null,
        apiGetJson: () => ({ object: { type: 'commit', sha: OTHER_REV } }),
        createRelease: () => {
          created = true;
        },
        uploadAssets: () => {},
        downloadAsset: () => {},
        verifyCosignBlob: () => {},
      }),
    /points to unauthorized commit/,
  );
  assert.equal(created, false);
});

test('DIST-R01: interrupted upload after any boundary recovers from pre-persisted original immutable assets', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rel-pub-recovery-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { composePath, originDir } = makeFixture(dir);
  const all = expectedAssetNames('v1.2.0');

  // Test interruption after 0, 1, 3, and 7 uploaded assets
  for (const count of [0, 1, 3, 7]) {
    const releaseAssets = new Set(all.slice(0, count));
    const stageDir = path.join(dir, `stage-${count}`);
    const uploaded = [];
    let tagCalls = 0;

    const result = reconcileAndPublishRelease({
      repo: 'vibress/vibress',
      releaseTag: 'v1.2.0',
      expectedSha: REV,
      expectedVersion: '1.2.0',
      composePath,
      stageDir,
      recoveryDir: originDir,
      buildFreshAssets: () => {
        throw new Error('Must NOT regenerate descriptor/certs/sigs on resume');
      },
      getRelease: () => ({ targetCommitish: REV, assets: [...releaseAssets].map((name) => ({ name })) }),
      apiGetJson: (ep) => {
        tagCalls += 1;
        return ep.includes('/git/ref/tags/')
          ? { object: { type: 'tag', sha: 'e'.repeat(40) } }
          : { object: { type: 'commit', sha: REV } };
      },
      downloadAsset: (_tag, name, outDir) => fs.copyFileSync(path.join(originDir, name), path.join(outDir, name)),
      createRelease: () => {
        throw new Error('Must NOT recreate existing release');
      },
      uploadAssets: (_tag, paths) => {
        for (const p of paths) {
          const name = path.basename(p);
          uploaded.push(name);
          releaseAssets.add(name);
        }
      },
      verifyCosignBlob: () => {},
    });

    assert.equal(result.mode, 'resumed');
    assert.deepEqual(uploaded.sort(), all.slice(count).sort());
    assert.equal(releaseAssets.size, all.length);
    assert.ok(tagCalls >= 4, 'Must verify tag before and after recovery');
  }
});

test('DIST-R01/R02: rejects missing asset without recoveryDir, tampered existing asset, and wrong annotated tag SHA', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rel-pub-fail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { composePath, originDir } = makeFixture(dir);

  // 1. Missing signed asset when no recoveryDir is available -> fail closed
  assert.throws(
    () =>
      reconcileAndPublishRelease({
        repo: 'vibress/vibress',
        releaseTag: 'v1.2.0',
        expectedSha: REV,
        expectedVersion: '1.2.0',
        composePath,
        stageDir: path.join(dir, 's1'),
        recoveryDir: null,
        getRelease: () => ({
          targetCommitish: REV,
          assets: expectedAssetNames('v1.2.0')
            .filter((n) => n !== 'vibress-cli-v1.2.0.zip.sig')
            .map((name) => ({ name })),
        }),
        apiGetJson: () => ({ object: { type: 'commit', sha: REV } }),
        downloadAsset: (_tag, name, outDir) => fs.copyFileSync(path.join(originDir, name), path.join(outDir, name)),
        createRelease: () => {},
        uploadAssets: () => {},
        verifyCosignBlob: () => {},
      }),
    /missing immutable signed asset vibress-cli-v1\.2\.0\.zip\.sig/,
  );

  // 2. Tampered existing asset on release vs recoveryDir -> fail closed without overwriting
  assert.throws(
    () =>
      reconcileAndPublishRelease({
        repo: 'vibress/vibress',
        releaseTag: 'v1.2.0',
        expectedSha: REV,
        expectedVersion: '1.2.0',
        composePath,
        stageDir: path.join(dir, 's2'),
        recoveryDir: originDir,
        getRelease: () => ({
          targetCommitish: REV,
          assets: expectedAssetNames('v1.2.0').map((name) => ({ name })),
        }),
        apiGetJson: () => ({ object: { type: 'commit', sha: REV } }),
        downloadAsset: (_tag, name, outDir) => {
          if (name === 'vibress-cli-v1.2.0.zip') {
            fs.writeFileSync(path.join(outDir, name), 'tampered-cli-bytes');
          } else {
            fs.copyFileSync(path.join(originDir, name), path.join(outDir, name));
          }
        },
        createRelease: () => {},
        uploadAssets: () => {},
        verifyCosignBlob: () => {},
      }),
    /does not match original immutable artifact/,
  );

  // 3. Wrong annotated tag commit SHA
  assert.throws(
    () =>
      reconcileAndPublishRelease({
        repo: 'vibress/vibress',
        releaseTag: 'v1.2.0',
        expectedSha: REV,
        expectedVersion: '1.2.0',
        composePath,
        stageDir: path.join(dir, 's3'),
        recoveryDir: originDir,
        getRelease: () => ({ targetCommitish: 'main', assets: [] }),
        apiGetJson: (ep) =>
          ep.includes('/git/ref/tags/')
            ? { object: { type: 'tag', sha: 'e'.repeat(40) } }
            : { object: { type: 'commit', sha: OTHER_REV } },
        downloadAsset: () => {},
        createRelease: () => {},
        uploadAssets: () => {},
        verifyCosignBlob: () => {},
      }),
    /resolves to b{40}, expected a{40}/,
  );
});

test('core-rc channel marks v0.2.0 as prerelease and never promotes latest', () => {
  assert.deepEqual(getReleaseCreateFlags('v0.2.0', 'core-rc'), ['--prerelease', '--latest=false']);
  assert.deepEqual(getReleaseCreateFlags('v0.2.1', 'core-rc'), ['--prerelease', '--latest=false']);
  assert.deepEqual(getReleaseCreateFlags('v1.2.0-rc.1', 'ga'), ['--prerelease', '--latest=false']);
  assert.deepEqual(getReleaseCreateFlags('v1.2.0', 'ga'), []);
});

test('Decision 03: supports independent cliReleaseTag v0.2.0 for Core v0.2.1 and rejects unsafe inputs or mismatches', (t) => {
  const names = expectedAssetNames('v0.2.1', 'v0.2.0');
  assert.ok(names.includes('vibress-dist-v0.2.1.tar.gz'));
  assert.ok(names.includes('vibress-cli-v0.2.0.zip'));
  assert.ok(names.includes('vibress-cli-v0.2.0.zip.pem'));
  assert.ok(names.includes('vibress-cli-v0.2.0.zip.sig'));
  assert.ok(names.includes('vibress-cli-v0.2.0.zip.sha256'));
  assert.ok(!names.includes('vibress-cli-v0.2.1.zip'));

  for (const bad of ['../v0.2.0', '0.2.0', 'v0.2.0/foo']) {
    assert.throws(() => expectedAssetNames('v0.2.1', bad), /invalid semver cliReleaseTag/);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rel-pub-cli-reuse-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const composePath = path.join(dir, 'compose.dist.yml');
  fs.writeFileSync(composePath, 'services:\n  api:\n    image: ghcr.io/vibress/api@sha256:' + '1'.repeat(64) + '\n');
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
  const originDir = path.join(dir, 'origin');
  fs.mkdirSync(originDir);
  const distPath = path.join(originDir, 'vibress-dist-v0.2.1.tar.gz');
  const cliPath = path.join(originDir, 'vibress-cli-v0.2.0.zip');
  fs.writeFileSync(distPath, 'dist-021');
  fs.writeFileSync(cliPath, 'cli-020');
  const desc = buildReleaseDescriptor({
    planPath,
    sbomEvidencePath: sbomPath,
    composePath,
    releaseTag: 'v0.2.1',
    readBackDigests: readBack,
    bundlePath: distPath,
    cliArchivePath: cliPath,
    cliReleaseTag: 'v0.2.0',
  });
  const descPath = path.join(originDir, 'vibress-release-descriptor.json');
  fs.writeFileSync(descPath, JSON.stringify(desc, null, 2) + '\n');
  fs.writeFileSync(`${descPath}.pem`, 'cert-desc');
  fs.writeFileSync(`${descPath}.sig`, 'sig-desc');
  fs.writeFileSync(`${cliPath}.pem`, 'cert-cli');
  fs.writeFileSync(`${cliPath}.sig`, 'sig-cli');
  fs.writeFileSync(
    path.join(originDir, 'SHA256SUMS'),
    `${sha256(fs.readFileSync(distPath))}  vibress-dist-v0.2.1.tar.gz\n${sha256(fs.readFileSync(descPath))}  vibress-release-descriptor.json\n`,
  );
  fs.writeFileSync(
    path.join(originDir, 'vibress-cli-v0.2.0.zip.sha256'),
    `${sha256(fs.readFileSync(cliPath))}  vibress-cli-v0.2.0.zip\n`,
  );

  // Resume succeeds with cliReleaseTag: v0.2.0
  const releaseAssets = new Set(names.slice(0, 3));
  const res = reconcileAndPublishRelease({
    repo: 'vibress/vibress',
    releaseTag: 'v0.2.1',
    cliReleaseTag: 'v0.2.0',
    expectedSha: REV,
    expectedVersion: '0.2.1',
    composePath,
    stageDir: path.join(dir, 'stage-ok'),
    recoveryDir: originDir,
    getRelease: () => ({ targetCommitish: REV, isPrerelease: true, assets: [...releaseAssets].map((name) => ({ name })) }),
    apiGetJson: () => ({ object: { type: 'commit', sha: REV } }),
    downloadAsset: (_tag, name, outDir) => fs.copyFileSync(path.join(originDir, name), path.join(outDir, name)),
    createRelease: () => {
      throw new Error('must not recreate');
    },
    uploadAssets: (_tag, paths) => {
      for (const p of paths) releaseAssets.add(path.basename(p));
    },
    verifyCosignBlob: () => {},
  });
  assert.equal(res.mode, 'resumed');
  assert.equal(releaseAssets.size, names.length);

  // Descriptor cliReleaseTag mismatch must fail closed
  const mismatchDir = path.join(dir, 'mismatch');
  fs.cpSync(originDir, mismatchDir, { recursive: true });
  fs.writeFileSync(
    path.join(mismatchDir, 'vibress-release-descriptor.json'),
    JSON.stringify({ ...desc, cliReleaseTag: 'v0.1.9' }, null, 2) + '\n',
  );
  assert.throws(
    () =>
      reconcileAndPublishRelease({
        repo: 'vibress/vibress',
        releaseTag: 'v0.2.1',
        cliReleaseTag: 'v0.2.0',
        expectedSha: REV,
        expectedVersion: '0.2.1',
        composePath,
        stageDir: path.join(dir, 'stage-bad'),
        recoveryDir: mismatchDir,
        getRelease: () => ({ targetCommitish: REV, isPrerelease: true, assets: [] }),
        apiGetJson: () => ({ object: { type: 'commit', sha: REV } }),
        downloadAsset: () => {},
        createRelease: () => {},
        uploadAssets: () => {},
        verifyCosignBlob: () => {},
      }),
    /descriptor cliReleaseTag v0\.1\.9 !== v0\.2\.0/,
  );
});
