import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { collectNextBundleInventory } from './next-bundle-inventory.mjs';

const LOCKFILE = [
  "lockfileVersion: '9.0'",
  '',
  'packages:',
  '',
  "  'next@15.5.29':",
  '    resolution: {integrity: sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==}',
  '',
  "  'react@18.3.1':",
  '    resolution: {integrity: sha512-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB==}',
  '',
].join('\n');

function setupNextFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'next-inventory-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (rel, value) => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, value);
    return full;
  };
  put('pnpm-lock.yaml', LOCKFILE);
  put('apps/web/package.json', JSON.stringify({ name: '@vibress/web', version: '1.2.0', license: 'MIT', dependencies: { '@vibress/i18n': 'workspace:*' } }));
  put('packages/i18n/package.json', JSON.stringify({ name: '@vibress/i18n', version: '1.2.0', license: 'MIT' }));
  put('apps/web/.next/standalone/apps/web/server.js', 'console.log("server");');
  put('apps/web/.next/static/chunks/main.js', 'console.log("client");');
  put('apps/web/.next/next-server.js.nft.json', JSON.stringify({ version: 1, files: ['server.js'] }));
  put('apps/web/.next/standalone/node_modules/.pnpm/next@15.5.29/node_modules/next/package.json', JSON.stringify({ name: 'next', version: '15.5.29', license: 'MIT' }));
  put('apps/web/.next/standalone/node_modules/.pnpm/next@15.5.29/node_modules/next/dist/compiled/undici/package.json', JSON.stringify({ name: 'undici', version: '6.0.0', license: 'MIT' }));
  put('apps/web/.next/standalone/node_modules/.pnpm/react@18.3.1/node_modules/react/package.json', JSON.stringify({ name: 'react', version: '18.3.1', license: 'MIT' }));
  return { root, put };
}

test('collects standalone, transpiled workspace, vendored, static chunks and nft traces', (t) => {
  const f = setupNextFixture(t);
  const inv = collectNextBundleInventory({ rootPath: f.root });
  assert.equal(inv.schemaVersion, 2);
  assert.equal(inv.kind, 'unsigned-next-bundle-attribution');
  assert.equal(inv.outputs.length, 2);
  assert.equal(inv.tracedFileCount, 1);
  assert.ok(inv.packages.some((p) => p.name === 'next' && p.version === '15.5.29'));
  assert.ok(inv.packages.some((p) => p.name === 'react' && p.version === '18.3.1'));
  assert.ok(inv.packages.some((p) => p.name === '@vibress/i18n' && p.source === 'transpiled-workspace'));
  assert.ok(inv.vendoredPackages.some((p) => p.name === 'undici' && p.parent === 'next@15.5.29'));
  assert.ok(!JSON.stringify(inv).includes('node_modules'));
});

test('fails when standalone output or nft trace is missing', (t) => {
  const f = setupNextFixture(t);
  fs.rmSync(path.join(f.root, 'apps/web/.next/next-server.js.nft.json'));
  assert.throws(() => collectNextBundleInventory({ rootPath: f.root }), /missing Next\.js \.nft\.json/);
});

test('rejects symlinked server.js escaping evidence root', (t) => {
  const f = setupNextFixture(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-next-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'secret.js'), 'console.log("secret");');
  const serverJs = path.join(f.root, 'apps/web/.next/standalone/apps/web/server.js');
  fs.rmSync(serverJs);
  fs.symlinkSync(path.join(outside, 'secret.js'), serverJs);
  assert.throws(() => collectNextBundleInventory({ rootPath: f.root }), /outside evidence root/);
});
