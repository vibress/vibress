import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { collectServerBundleInventory, writeServerBundleInventory } from './server-bundle-inventory.mjs';

const digest = (value) => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const outfile = 'apps/api/dist/main.js';
const ws = 'node_modules/.pnpm/ws@8.23.0/node_modules/ws/index.js';
const older = 'node_modules/.pnpm/ws@7.5.10/node_modules/ws/index.js';
const scoped = 'node_modules/.pnpm/@scope+lib@1.2.3_peer@2.0.0/node_modules/@scope/lib/index.js';
const peer = 'node_modules/.pnpm/@scope+lib@1.2.3_peer@3.0.0/node_modules/@scope/lib/index.js';
const source = 'apps/api/src/main.ts';
const unused = 'node_modules/.pnpm/unused@1.0.0/node_modules/unused/index.js';

const LOCKFILE = [
  "lockfileVersion: '9.0'",
  '',
  'packages:',
  '',
  "  '@scope/lib@1.2.3':",
  '    resolution: {integrity: sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==}',
  '',
  "  'argon2@0.45.2':",
  '    resolution: {integrity: sha512-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB==}',
  '',
  "  'unused@1.0.0':",
  '    resolution: {integrity: sha512-CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC==}',
  '',
  "  'ws@7.5.10':",
  '    resolution: {integrity: sha512-DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD==}',
  '',
  "  'ws@8.23.0':",
  '    resolution: {integrity: sha512-EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE==}',
  '',
].join('\n');

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'server-inventory-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (filename, value) => {
    const full = path.join(root, filename);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, value);
  };
  const pkg = (directory, name, version, license = 'MIT') => put(`${directory}/package.json`, JSON.stringify({ name, version, license }));
  pkg('apps/api', '@vibress/api', '1.2.0');
  pkg('node_modules/.pnpm/ws@8.23.0/node_modules/ws', 'ws', '8.23.0');
  pkg('node_modules/.pnpm/ws@7.5.10/node_modules/ws', 'ws', '7.5.10');
  pkg(path.posix.dirname(scoped), '@scope/lib', '1.2.3', 'Apache-2.0');
  pkg(path.posix.dirname(peer), '@scope/lib', '1.2.3', 'Apache-2.0');
  for (const name of [ws, older, scoped, peer, source]) put(name, 'export {};');
  put('pnpm-lock.yaml', LOCKFILE);
  const content = 'x'.repeat(100);
  put(outfile, content);
  const inputs = Object.fromEntries([ws, older, scoped, peer, source, unused].map((name) => [name, { bytes: 10, imports: [] }]));
  const contributions = Object.fromEntries(Object.keys(inputs).map((name) => [name, { bytesInOutput: name === unused ? 0 : 5 }]));
  const output = {
    bytes: content.length,
    inputs: contributions,
    imports: [
      { path: 'node:fs', external: true },
      { path: 'argon2', kind: 'import-statement', external: true },
      { path: 'pg-native', kind: 'require-call', external: true },
    ],
  };
  const build = { outfile, metafile: { inputs, outputs: { [outfile]: output } } };
  const collect = () => collectServerBundleInventory(root, [build]);
  const addInput = (name, bytes = 5) => {
    inputs[name] = { bytes: 10, imports: [] };
    contributions[name] = { bytesInOutput: bytes };
  };
  return { root, put, pkg, build, output, inputs, contributions, collect, addInput, content };
}

test('attributes positive emitted bytes, scoped packages, multiple versions, lockfile integrity and distinct peer instances', (t) => {
  const f = fixture(t);
  const inventory = f.collect();
  assert.equal(inventory.schemaVersion, 2);
  assert.equal(inventory.kind, 'unsigned-server-bundle-attribution');
  assert.equal(inventory.lockfileDigest, digest(LOCKFILE));
  const [output] = inventory.outputs;
  assert.equal(output.digest, digest(f.content));
  assert.deepEqual(output.externalPackages, ['argon2']);
  assert.deepEqual(output.optionalUninstalledExternals, ['pg-native']);
  assert.deepEqual(output.packages.filter((p) => p.name === 'ws').map((p) => p.version).sort(), ['7.5.10', '8.23.0']);
  assert.equal(new Set(output.packages.filter((p) => p.name === '@scope/lib').map((p) => p.instance)).size, 2);
  assert.ok(output.packages.every((p) => p.kind !== 'npm' || (p.declaredIntegrity?.startsWith('sha512-') && p.purl.startsWith('pkg:npm/'))));
  assert.ok(output.packages.some((p) => p.kind === 'workspace' && p.name === '@vibress/api'));
  assert.ok(!output.packages.some((p) => p.name === 'unused'));
  assert.ok(!JSON.stringify(inventory).includes('node_modules'));
  assert.deepEqual(f.collect(), inventory);
});

test('attributes nested module files to the installed package root, not nested type-only manifests', (t) => {
  const f = fixture(t);
  const nested = `${path.posix.dirname(ws)}/lib/deep.js`;
  f.put(nested, 'export {};');
  f.put(`${path.posix.dirname(nested)}/package.json`, '{"type":"module"}');
  f.addInput(nested);
  assert.equal(f.collect().outputs[0].packages.find((p) => p.name === 'ws' && p.version === '8.23.0').bytesInOutput, 10);
});

test('resolves pnpm alias symlinks to the installed package identity', (t) => {
  const f = fixture(t);
  fs.symlinkSync(path.join(f.root, path.posix.dirname(ws)), path.join(f.root, 'node_modules/alias'), 'dir');
  f.addInput('node_modules/alias/index.js');
  assert.equal(f.collect().outputs[0].packages.find((p) => p.name === 'ws' && p.version === '8.23.0').bytesInOutput, 10);
});

test('rejects missing package metadata or missing lockfile record for emitted input', (t) => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.root, path.posix.dirname(ws), 'package.json'));
  assert.throws(f.collect);
  f.pkg(path.posix.dirname(ws), 'ws', '8.99.0');
  assert.throws(f.collect, /missing lockfile record/);
});

test('rejects inconsistent installed package identity', (t) => {
  const f = fixture(t);
  f.pkg(path.posix.dirname(ws), 'other', '8.23.0');
  assert.throws(f.collect, /package name mismatch/);
});

test('rejects path traversal and absolute input paths', (t) => {
  const f = fixture(t);
  f.addInput('apps/api/src/../src/main.ts');
  assert.throws(f.collect, /invalid relative/);
  delete f.contributions['apps/api/src/../src/main.ts'];
  f.addInput(path.join(f.root, source));
  assert.throws(f.collect, /invalid relative/);
});

test('rejects a symlink escaping the checkout', (t) => {
  const f = fixture(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-inventory-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'input.js'), 'export {};');
  fs.symlinkSync(path.join(outside, 'input.js'), path.join(f.root, 'apps/api/src/escaped.js'));
  f.addInput('apps/api/src/escaped.js');
  assert.throws(f.collect, /outside evidence root/);
});

test('rejects unexpected workspace roots', (t) => {
  const f = fixture(t);
  f.put('vendor/unknown.js', 'export {};');
  f.addInput('vendor/unknown.js');
  assert.throws(f.collect, /unknown workspace input/);
});

test('rejects unexpected runtime externals and hard import-statement externals', (t) => {
  const f = fixture(t);
  f.output.imports.push({ path: 'ws', kind: 'require-call', external: true });
  assert.throws(f.collect, /unexpected non-builtin external/);
  f.output.imports.pop();
  f.output.imports.push({ path: 'untracked-package', kind: 'import-statement', external: true });
  assert.throws(f.collect, /unexpected non-builtin external/);
});

test('rejects missing or empty attribution', (t) => {
  const f = fixture(t);
  for (const item of Object.values(f.contributions)) item.bytesInOutput = 0;
  assert.throws(f.collect, /empty emitted package attribution/);
  f.build.metafile = undefined;
  assert.throws(f.collect, /missing or unexpected output metadata/);
  assert.throws(() => collectServerBundleInventory(f.root, []), /missing build results/);
});

test('rejects invalid contribution and unknown input key', (t) => {
  const f = fixture(t);
  f.contributions[ws].bytesInOutput = -1;
  assert.throws(f.collect, /invalid input contribution/);
  f.contributions[ws].bytesInOutput = 5;
  delete f.inputs[ws];
  assert.throws(f.collect, /invalid input contribution/);
});

test('rejects attribution larger than output', (t) => {
  const f = fixture(t);
  f.contributions[ws].bytesInOutput = 101;
  assert.throws(f.collect, /attributed bytes exceed output size/);
});

test('hashes the actual output and rejects size mismatch', (t) => {
  const f = fixture(t);
  const first = f.collect();
  f.put(outfile, 'y'.repeat(f.content.length));
  assert.notEqual(f.collect().outputs[0].digest, first.outputs[0].digest);
  f.put(outfile, 'short');
  assert.throws(f.collect, /output size mismatch/);
});

test('rejects duplicate outputs and additional undeclared output metadata', (t) => {
  const f = fixture(t);
  assert.throws(() => collectServerBundleInventory(f.root, [f.build, f.build]), /duplicate output/);
  f.build.metafile.outputs['untracked.js'] = f.output;
  assert.throws(f.collect, /unexpected output metadata/);
});

test('does not overwrite existing evidence', (t) => {
  const f = fixture(t);
  const destination = path.join(f.root, 'inventory.json');
  writeServerBundleInventory(destination, f.collect());
  assert.deepEqual(JSON.parse(fs.readFileSync(destination, 'utf8')), f.collect());
  assert.throws(() => writeServerBundleInventory(destination, f.collect()), { code: 'EEXIST' });
});
