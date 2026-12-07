// Opt-in Next.js standalone, static, traced, and vendored dependency attribution (#243).
// Build-time evidence only; not a standalone release attestation.
import fs from 'node:fs';
import path from 'node:path';
import {
  fileInside,
  loadVerifiedLockfile,
  PACKAGE_NAME_RE,
  readPackageIdentity,
  relativeInside,
  requireCondition,
  SEMVER_RE,
  sha256,
} from './lockfile-attribution.mjs';

function walkFiles(root, dir, predicate, results = []) {
  if (!fs.existsSync(dir)) return results;
  relativeInside(root, fs.realpathSync(dir));
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      walkFiles(root, full, predicate, results);
    } else if (entry.isFile() && predicate(full)) {
      results.push(full);
    }
  }
  return results;
}

function collectStandalonePackages(root, standaloneDir, lockfile) {
  const packages = new Map();
  const vendored = new Map();
  const pnpmStore = path.join(standaloneDir, 'node_modules', '.pnpm');
  if (fs.existsSync(pnpmStore)) {
    for (const storeEntry of fs.readdirSync(pnpmStore, { withFileTypes: true })) {
      if (!storeEntry.isDirectory() && !storeEntry.isSymbolicLink()) continue;
      if (storeEntry.name === 'node_modules') continue;
      const nmDir = path.join(pnpmStore, storeEntry.name, 'node_modules');
      if (!fs.existsSync(nmDir)) continue;
      for (const pkgEntry of fs.readdirSync(nmDir, { withFileTypes: true })) {
        if (pkgEntry.name.startsWith('.')) continue;
        if (pkgEntry.name.startsWith('@')) {
          const scopeDir = path.join(nmDir, pkgEntry.name);
          if (!fs.statSync(scopeDir).isDirectory()) continue;
          for (const scoped of fs.readdirSync(scopeDir, { withFileTypes: true })) {
            const pkgDir = path.join(scopeDir, scoped.name);
            if (!fs.existsSync(path.join(pkgDir, 'package.json'))) continue;
            const physicalPkgDir = fs.realpathSync(pkgDir);
            relativeInside(root, physicalPkgDir);
            const id = readPackageIdentity(root, physicalPkgDir, 'npm', `${pkgEntry.name}/${scoped.name}`, lockfile);
            packages.set(`${id.name}@${id.version}@${id.instance}`, { ...id, source: 'standalone-node-modules' });
          }
        } else {
          const pkgDir = path.join(nmDir, pkgEntry.name);
          if (!fs.existsSync(path.join(pkgDir, 'package.json'))) continue;
          const physicalPkgDir = fs.realpathSync(pkgDir);
          relativeInside(root, physicalPkgDir);
          const id = readPackageIdentity(root, physicalPkgDir, 'npm', pkgEntry.name, lockfile);
          packages.set(`${id.name}@${id.version}@${id.instance}`, { ...id, source: 'standalone-node-modules' });
          if (id.name === 'next') {
            collectNextVendored(root, physicalPkgDir, `${id.name}@${id.version}`, vendored);
          }
        }
      }
    }
  }
  return { packages, vendored };
}

function collectNextVendored(root, nextDir, parentId, vendored) {
  const compiledDir = path.join(nextDir, 'dist', 'compiled');
  if (!fs.existsSync(compiledDir)) return;
  relativeInside(root, fs.realpathSync(compiledDir));
  for (const entry of fs.readdirSync(compiledDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const manifestPath = path.join(compiledDir, entry.name, 'package.json');
    if (!fs.existsSync(manifestPath)) continue;
    const relManifest = relativeInside(root, manifestPath).split(path.sep).join('/');
    const physicalManifest = fileInside(root, relManifest);
    const manifest = JSON.parse(fs.readFileSync(physicalManifest, 'utf8'));
    const fallbackName = PACKAGE_NAME_RE.test(entry.name) ? entry.name : 'unknown-vendored';
    const name = typeof manifest.name === 'string' && PACKAGE_NAME_RE.test(manifest.name) ? manifest.name : fallbackName;
    const version = typeof manifest.version === 'string' && SEMVER_RE.test(manifest.version) ? manifest.version : '0.0.0-vendored';
    const license = typeof manifest.license === 'string' ? manifest.license : 'UNKNOWN';
    const key = `${name}@${version}`;
    vendored.set(key, {
      kind: 'vendored',
      name,
      version,
      license,
      parent: parentId,
    });
  }
}

export function collectNextBundleInventory({ rootPath, appDir = 'apps/web' }) {
  const root = fs.realpathSync(rootPath);
  const absAppDir = fs.realpathSync(path.resolve(root, appDir));
  const nextDir = path.join(absAppDir, '.next');
  const standaloneDir = path.join(nextDir, 'standalone');
  requireCondition(fs.existsSync(nextDir), 'missing .next build directory');
  requireCondition(fs.existsSync(standaloneDir), 'missing .next/standalone output');

  const lockfile = loadVerifiedLockfile(root);
  const { packages, vendored } = collectStandalonePackages(root, standaloneDir, lockfile);
  requireCondition(packages.size > 0, 'empty standalone package inventory');

  // Attribute workspace app and its transpiled workspace packages
  const appIdentity = readPackageIdentity(root, absAppDir, 'workspace', null, lockfile);
  packages.set(`workspace:${appIdentity.name}@${appIdentity.version}`, { ...appIdentity, source: 'workspace-app' });

  const appManifest = JSON.parse(fs.readFileSync(path.join(absAppDir, 'package.json'), 'utf8'));
  for (const depName of Object.keys(appManifest.dependencies ?? {})) {
    if (!depName.startsWith('@vibress/')) continue;
    const shortName = depName.slice('@vibress/'.length);
    for (const candidateDir of [path.join(root, 'packages', shortName), path.join(root, 'packages', 'domains', shortName)]) {
      if (fs.existsSync(path.join(candidateDir, 'package.json'))) {
        const wsId = readPackageIdentity(root, candidateDir, 'workspace', depName, lockfile);
        packages.set(`workspace:${wsId.name}@${wsId.version}`, { ...wsId, source: 'transpiled-workspace' });
        break;
      }
    }
  }

  // Verify .nft.json trace files
  const nftFiles = walkFiles(root, nextDir, (file) => file.endsWith('.nft.json'));
  requireCondition(nftFiles.length > 0, 'missing Next.js .nft.json trace files');
  let tracedFileCount = 0;
  for (const nftFile of nftFiles) {
    const physicalNft = fileInside(root, relativeInside(root, nftFile).split(path.sep).join('/'));
    const trace = JSON.parse(fs.readFileSync(physicalNft, 'utf8'));
    requireCondition(Array.isArray(trace.files), `malformed .nft.json: ${relativeInside(root, nftFile)}`);
    tracedFileCount += trace.files.length;
  }

  // Hash emitted standalone server + static client chunks
  const outputFiles = [
    path.join(standaloneDir, appDir, 'server.js'),
    ...walkFiles(root, path.join(nextDir, 'static', 'chunks'), (file) => file.endsWith('.js')),
  ].filter((file) => fs.existsSync(file));
  requireCondition(outputFiles.length > 0, 'missing Next.js emitted JS outputs');

  const outputs = outputFiles
    .map((file) => {
      const rel = relativeInside(root, file).split(path.sep).join('/');
      const physical = fileInside(root, rel);
      const content = fs.readFileSync(physical);
      return {
        path: relativeInside(root, physical).split(path.sep).join('/'),
        digest: sha256(content),
        bytes: content.length,
      };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const sortedPackages = [...packages.values()].sort((a, b) =>
    `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`),
  );
  const sortedVendored = [...vendored.values()].sort((a, b) =>
    `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`),
  );

  return {
    schemaVersion: 2,
    kind: 'unsigned-next-bundle-attribution',
    app: 'web',
    lockfileDigest: lockfile.digest,
    tracedFileCount,
    outputs,
    packages: sortedPackages,
    vendoredPackages: sortedVendored,
    limitations: [
      'Client and server webpack chunks are hash-verified as outputs; per-chunk byte attribution of transpiled dependencies requires a webpack stats plugin.',
      'Native optional sharp binaries in standalone runtime package store reflect the build host architecture unless built inside the target platform OCI container.',
    ],
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--output' || !args[1]) {
    console.error('Usage: node scripts/next-bundle-inventory.mjs --output <new-file>');
    process.exit(1);
  }
  const inventory = collectNextBundleInventory({ rootPath: process.cwd() });
  fs.writeFileSync(args[1], `${JSON.stringify(inventory, null, 2)}\n`, { flag: 'wx' });
  console.log(`Next.js web inventory written: ${inventory.outputs.length} outputs, ${inventory.packages.length} packages, ${inventory.vendoredPackages.length} vendored.`);
}
