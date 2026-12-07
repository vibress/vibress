import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { collectViteBundleInventory } from './vite-bundle-inventory.mjs';

const sha256 = (value) => `sha256:${createHash('sha256').update(value).digest('hex')}`;

const LOCKFILE = [
  "lockfileVersion: '9.0'",
  '',
  'packages:',
  '',
  "  'react@18.3.1':",
  '    resolution: {integrity: sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==}',
  '',
  "  'lucide-react@1.72.0':",
  '    resolution: {integrity: sha512-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB==}',
  '',
].join('\n');

function setupFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vite-inventory-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (rel, value) => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, value);
    return full;
  };
  put('pnpm-lock.yaml', LOCKFILE);
  put('apps/admin/package.json', JSON.stringify({ name: '@vibress/admin', version: '1.2.0', license: 'MIT' }));
  put('packages/studio-core/package.json', JSON.stringify({ name: '@vibress/studio-core', version: '1.2.0', license: 'MIT' }));
  put('node_modules/.pnpm/react@18.3.1/node_modules/react/package.json', JSON.stringify({ name: 'react', version: '18.3.1', license: 'MIT' }));
  put('node_modules/.pnpm/lucide-react@1.72.0/node_modules/lucide-react/package.json', JSON.stringify({ name: 'lucide-react', version: '1.72.0', license: 'ISC' }));

  const reactFile = put('node_modules/.pnpm/react@18.3.1/node_modules/react/index.js', 'export const version = "18.3.1";');
  const unusedLucide = put('node_modules/.pnpm/lucide-react@1.72.0/node_modules/lucide-react/unused.js', 'export const Unused = 1;');
  const studioFile = put('packages/studio-core/src/index.ts', 'export const studio = true;');
  const appFile = put('apps/admin/src/main.tsx', 'console.log(1);');

  const chunkCode = 'console.log("chunk");';
  const lazyCode = 'console.log("lazy");';
  const cssCode = 'body{color:black}';
  put('apps/admin/dist/assets/index.js', chunkCode);
  put('apps/admin/dist/assets/lazy.js', lazyCode);
  put('apps/admin/dist/assets/index.css', cssCode);

  return {
    root,
    put,
    reactFile,
    unusedLucide,
    studioFile,
    appFile,
    bundleEntries: [
      {
        type: 'chunk',
        fileName: 'assets/index.js',
        isEntry: true,
        isDynamicEntry: false,
        bytes: Buffer.byteLength(chunkCode),
        digest: sha256(chunkCode),
        modules: {
          '\0vite/preload-helper.js': { renderedLength: 42 },
          [`${reactFile}?v=123`]: { renderedLength: 100 },
          [unusedLucide]: { renderedLength: 0 },
          [appFile]: { renderedLength: 50 },
        },
      },
      {
        type: 'chunk',
        fileName: 'assets/lazy.js',
        isEntry: false,
        isDynamicEntry: true,
        bytes: Buffer.byteLength(lazyCode),
        digest: sha256(lazyCode),
        modules: {
          [studioFile]: { renderedLength: 80 },
        },
      },
      {
        type: 'asset',
        fileName: 'assets/index.css',
        bytes: Buffer.byteLength(cssCode),
        digest: sha256(cssCode),
        originalFileNames: [],
      },
    ],
  };
}

test('attributes Vite entry chunks, dynamic lazy chunks, workspace studio packages, and virtual modules', (t) => {
  const f = setupFixture(t);
  const inv = collectViteBundleInventory({
    rootPath: f.root,
    appName: 'admin',
    distDir: path.join(f.root, 'apps/admin/dist'),
    bundleEntries: f.bundleEntries,
  });
  assert.equal(inv.schemaVersion, 2);
  assert.equal(inv.kind, 'unsigned-spa-bundle-attribution');
  assert.equal(inv.app, 'admin');
  assert.equal(inv.outputs.length, 3);
  const entry = inv.outputs.find((o) => o.path === 'apps/admin/dist/assets/index.js');
  assert.equal(entry.virtualModules, 1);
  assert.ok(entry.packages.some((p) => p.name === 'react' && p.version === '18.3.1' && p.renderedBytes === 100));
  assert.ok(!entry.packages.some((p) => p.name === 'lucide-react'));
  const lazy = inv.outputs.find((o) => o.path === 'apps/admin/dist/assets/lazy.js');
  assert.equal(lazy.isDynamicEntry, true);
  assert.ok(lazy.packages.some((p) => p.kind === 'workspace' && p.name === '@vibress/studio-core'));
  assert.ok(!JSON.stringify(inv).includes('node_modules'));
});

test('rejects tampered output on disk', (t) => {
  const f = setupFixture(t);
  f.put('apps/admin/dist/assets/index.js', 'console.log("tampered");');
  assert.throws(
    () =>
      collectViteBundleInventory({
        rootPath: f.root,
        appName: 'admin',
        distDir: path.join(f.root, 'apps/admin/dist'),
        bundleEntries: f.bundleEntries,
      }),
    /output digest\/size mismatch/,
  );
});

test('rejects unknown non-virtual module outside root', (t) => {
  const f = setupFixture(t);
  f.bundleEntries[0].modules['/tmp/untracked.js'] = { renderedLength: 10 };
  assert.throws(
    () =>
      collectViteBundleInventory({
        rootPath: f.root,
        appName: 'admin',
        distDir: path.join(f.root, 'apps/admin/dist'),
        bundleEntries: f.bundleEntries,
      }),
    /ENOENT|outside evidence root/,
  );
});
