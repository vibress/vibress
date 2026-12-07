// Opt-in Vite/Rolldown bundle attribution (#243).
// Build-time evidence only; not a standalone release attestation.
import fs from 'node:fs';
import path from 'node:path';
import {
  attributeInputFile,
  fileInside,
  loadVerifiedLockfile,
  relativeInside,
  requireCondition,
  sha256,
} from './lockfile-attribution.mjs';

const VIRTUAL_MODULE_RE = /^(?:\0|vite\/|rolldown:|commonjsHelpers\.js$|__vite-browser-external)/;

function cleanModuleId(id) {
  const queryIndex = id.indexOf('?');
  return queryIndex >= 0 ? id.slice(0, queryIndex) : id;
}

export function collectViteBundleInventory({ rootPath, appName, distDir, bundleEntries }) {
  const root = fs.realpathSync(rootPath);
  requireCondition(typeof appName === 'string' && appName.length > 0, 'missing appName');
  requireCondition(Array.isArray(bundleEntries) && bundleEntries.length > 0, 'missing Vite bundle entries');
  const lockfile = loadVerifiedLockfile(root);
  const relDist = relativeInside(root, fs.realpathSync(distDir)).split(path.sep).join('/');

  const outputs = [];
  const seen = new Set();

  for (const entry of bundleEntries) {
    requireCondition(typeof entry.fileName === 'string' && entry.fileName.length > 0, 'invalid bundle fileName');
    requireCondition(!seen.has(entry.fileName), `duplicate bundle output: ${entry.fileName}`);
    seen.add(entry.fileName);

    const outRel = `${relDist}/${entry.fileName}`;
    const physical = fileInside(root, outRel);
    const diskBytes = fs.readFileSync(physical);
    const diskDigest = sha256(diskBytes);
    requireCondition(
      diskBytes.length === entry.bytes && diskDigest === entry.digest,
      `output digest/size mismatch on disk for ${outRel}`,
    );

    if (entry.type === 'chunk') {
      const packages = new Map();
      let virtualModules = 0;
      let attributedModules = 0;

      for (const [rawId, modInfo] of Object.entries(entry.modules ?? {})) {
        const renderedBytes = modInfo?.renderedLength ?? 0;
        if (!Number.isSafeInteger(renderedBytes) || renderedBytes < 0) {
          throw new Error(`Bundle inventory: invalid renderedLength for module in ${entry.fileName}`);
        }
        if (renderedBytes === 0) continue;

        if (VIRTUAL_MODULE_RE.test(rawId)) {
          virtualModules += 1;
          continue;
        }

        const cleaned = cleanModuleId(rawId);
        if (VIRTUAL_MODULE_RE.test(cleaned)) {
          virtualModules += 1;
          continue;
        }

        requireCondition(path.isAbsolute(cleaned), `unexpected non-virtual module id: ${cleaned}`);
        const relInput = relativeInside(root, fs.realpathSync(cleaned)).split(path.sep).join('/');
        const identity = attributeInputFile(root, relInput, lockfile);
        const key = JSON.stringify(identity);
        const existing = packages.get(key);
        packages.set(key, {
          ...identity,
          renderedBytes: (existing?.renderedBytes ?? 0) + renderedBytes,
        });
        attributedModules += 1;
      }

      requireCondition(
        attributedModules > 0 || virtualModules > 0,
        `empty module attribution for chunk ${entry.fileName}`,
      );

      const sortedPackages = [...packages.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([, value]) => value);

      outputs.push({
        type: 'chunk',
        path: outRel,
        digest: diskDigest,
        bytes: diskBytes.length,
        isEntry: Boolean(entry.isEntry),
        isDynamicEntry: Boolean(entry.isDynamicEntry),
        virtualModules,
        packages: sortedPackages,
      });
    } else if (entry.type === 'asset') {
      const assetSources = [];
      for (const orig of entry.originalFileNames ?? []) {
        if (!orig || VIRTUAL_MODULE_RE.test(orig)) continue;
        const cleaned = cleanModuleId(orig);
        const relOrig = path.isAbsolute(cleaned)
          ? relativeInside(root, fs.realpathSync(cleaned)).split(path.sep).join('/')
          : cleaned;
        if (fs.existsSync(path.resolve(root, relOrig))) {
          assetSources.push(attributeInputFile(root, relOrig, lockfile));
        }
      }
      outputs.push({
        type: 'asset',
        path: outRel,
        digest: diskDigest,
        bytes: diskBytes.length,
        packages: assetSources,
      });
    } else {
      throw new Error(`Bundle inventory: unsupported Vite bundle entry type: ${entry.type}`);
    }
  }

  outputs.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    schemaVersion: 2,
    kind: 'unsigned-spa-bundle-attribution',
    app: appName,
    lockfileDigest: lockfile.digest,
    outputs,
  };
}

export function vibressBundleInventoryPlugin(appName, rootPath) {
  const outputPath = process.env.VIBRESS_BUNDLE_INVENTORY_OUTPUT;
  if (!outputPath) return null;

  let resolvedOutDir = null;

  return {
    name: 'vibress-bundle-inventory',
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      resolvedOutDir = path.resolve(config.root, config.build.outDir);
    },
    writeBundle(_options, bundle) {
      const capturedEntries = [];
      for (const item of Object.values(bundle)) {
        if (item.type === 'chunk') {
          const buf = Buffer.from(item.code, 'utf8');
          capturedEntries.push({
            type: 'chunk',
            fileName: item.fileName,
            isEntry: item.isEntry,
            isDynamicEntry: item.isDynamicEntry,
            bytes: buf.length,
            digest: sha256(buf),
            modules: item.modules,
          });
        } else if (item.type === 'asset') {
          const buf = typeof item.source === 'string' ? Buffer.from(item.source, 'utf8') : Buffer.from(item.source);
          capturedEntries.push({
            type: 'asset',
            fileName: item.fileName,
            bytes: buf.length,
            digest: sha256(buf),
            originalFileNames: item.originalFileNames ?? [],
          });
        }
      }
      const inventory = collectViteBundleInventory({
        rootPath,
        appName,
        distDir: resolvedOutDir,
        bundleEntries: capturedEntries,
      });
      fs.writeFileSync(outputPath, `${JSON.stringify(inventory, null, 2)}\n`, { flag: 'wx' });
    },
  };
}
