// Build-time evidence only. This is not a standalone release attestation.
import fs from 'node:fs';
import path from 'node:path';
import {
  attributeInputFile,
  classifyExternalImport,
  fileInside,
  loadVerifiedLockfile,
  requireCondition,
  sha256,
} from './lockfile-attribution.mjs';

const ALLOWED_RUNTIME_EXTERNALS = new Set(['argon2']);

export function collectServerBundleInventory(rootPath, builds) {
  const root = fs.realpathSync(rootPath);
  requireCondition(Array.isArray(builds) && builds.length > 0, 'missing build results');
  const lockfile = loadVerifiedLockfile(root);
  const outputs = [];
  const seen = new Set();

  for (const { outfile, metafile } of builds) {
    requireCondition(
      metafile &&
        metafile.inputs &&
        metafile.outputs &&
        Object.keys(metafile.outputs).length === 1 &&
        Object.hasOwn(metafile.outputs, outfile),
      'missing or unexpected output metadata',
    );
    requireCondition(!seen.has(outfile), 'duplicate output');
    seen.add(outfile);

    const output = metafile.outputs[outfile];
    const physical = fileInside(root, outfile);
    requireCondition(physical === path.resolve(root, outfile), 'symlinked output');
    const content = fs.readFileSync(physical);
    requireCondition(content.length > 0 && output.bytes === content.length, 'output size mismatch');
    requireCondition(output.inputs && Object.keys(output.inputs).length > 0 && Array.isArray(output.imports), 'missing output attribution');

    const packages = new Map();
    let attributedBytes = 0;
    for (const [filename, contribution] of Object.entries(output.inputs)) {
      requireCondition(
        Object.hasOwn(metafile.inputs, filename) && Number.isSafeInteger(contribution?.bytesInOutput) && contribution.bytesInOutput >= 0,
        'invalid input contribution',
      );
      if (contribution.bytesInOutput === 0) continue;
      attributedBytes += contribution.bytesInOutput;
      requireCondition(attributedBytes <= content.length, 'attributed bytes exceed output size');
      const identity = attributeInputFile(root, filename, lockfile);
      const key = JSON.stringify(identity);
      const existing = packages.get(key);
      packages.set(key, { ...identity, bytesInOutput: (existing?.bytesInOutput ?? 0) + contribution.bytesInOutput });
    }
    requireCondition(packages.size > 0, 'empty emitted package attribution');

    const externals = new Set();
    const optionalUninstalledExternals = new Set();
    for (const entry of output.imports) {
      const classified = classifyExternalImport(root, entry, lockfile, ALLOWED_RUNTIME_EXTERNALS);
      if (classified.category === 'runtime-external') {
        externals.add(classified.path);
      } else if (classified.category === 'optional-uninstalled') {
        optionalUninstalledExternals.add(classified.path);
      }
    }

    const sortedPackages = [...packages.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, value]) => value);
    outputs.push({
      path: outfile,
      digest: sha256(content),
      bytes: content.length,
      packages: sortedPackages,
      externalPackages: [...externals].sort(),
      optionalUninstalledExternals: [...optionalUninstalledExternals].sort(),
    });
  }

  outputs.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    schemaVersion: 2,
    kind: 'unsigned-server-bundle-attribution',
    lockfileDigest: lockfile.digest,
    outputs,
  };
}

export function writeServerBundleInventory(filename, inventory) {
  fs.writeFileSync(filename, `${JSON.stringify(inventory, null, 2)}\n`, { flag: 'wx' });
}
