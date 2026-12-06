// Shared lockfile-verified attribution helpers for Vibress build inventories.
// Build-time evidence only; not a release attestation by itself.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isBuiltin } from 'node:module';

export const PACKAGE_NAME_RE = /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/;
export const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export const sha256 = (value) => `sha256:${createHash('sha256').update(value).digest('hex')}`;

export function requireCondition(condition, message) {
  if (!condition) throw new Error(`Bundle inventory: ${message}`);
}

export function relativeInside(root, filename) {
  const relative = path.relative(root, filename);
  requireCondition(
    relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative),
    'path outside evidence root',
  );
  return relative;
}

export function fileInside(root, filename) {
  requireCondition(
    typeof filename === 'string' &&
      filename &&
      !path.isAbsolute(filename) &&
      !filename.includes('\\') &&
      filename.split('/').every((part) => part && part !== '.' && part !== '..'),
    'invalid relative file path',
  );
  const physical = fs.realpathSync(path.resolve(root, filename));
  relativeInside(root, physical);
  requireCondition(fs.statSync(physical).isFile(), 'expected regular file');
  return physical;
}

function unquoteYamlKey(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function splitPackageKey(pkgKey) {
  const atIndex = pkgKey.lastIndexOf('@');
  if (atIndex <= 0) return null;
  const name = pkgKey.slice(0, atIndex);
  const rest = pkgKey.slice(atIndex + 1);
  const parenIndex = rest.indexOf('(');
  const version = parenIndex >= 0 ? rest.slice(0, parenIndex) : rest;
  if (!PACKAGE_NAME_RE.test(name) || !SEMVER_RE.test(version)) return null;
  return { name, version, id: `${name}@${version}` };
}

/**
 * Parses pnpm-lock.yaml v9 packages and snapshots sections deterministically
 * without external YAML dependencies.
 */
export function parsePnpmLockfile(content) {
  requireCondition(typeof content === 'string' && content.length > 0, 'empty lockfile');
  const lines = content.split(/\r?\n/);
  let section = null;
  let currentPackageKey = null;
  const packages = new Map();
  const packageNames = new Set();
  const snapshots = new Set();

  for (const line of lines) {
    if (!line || line.startsWith('#')) continue;
    if (/^[a-zA-Z0-9_-]+:\s*$/.test(line)) {
      section = line.slice(0, line.indexOf(':'));
      currentPackageKey = null;
      continue;
    }
    if (section === 'packages') {
      const keyMatch = /^  ([^ ].*):\s*$/.exec(line);
      if (keyMatch) {
        const key = unquoteYamlKey(keyMatch[1]);
        const parsed = splitPackageKey(key);
        requireCondition(parsed !== null, `invalid lockfile package key: ${key}`);
        currentPackageKey = parsed.id;
        packageNames.add(parsed.name);
        if (!packages.has(currentPackageKey)) {
          packages.set(currentPackageKey, { name: parsed.name, version: parsed.version, integrity: null });
        }
        continue;
      }
      if (currentPackageKey && line.startsWith('    resolution:')) {
        const integrityMatch = /integrity:\s*([^\s,}]+)/.exec(line);
        if (integrityMatch) {
          packages.get(currentPackageKey).integrity = integrityMatch[1];
        }
      }
    } else if (section === 'snapshots') {
      const snapMatch = /^  ([^ ].*?):(?:\s*\{\})?\s*$/.exec(line);
      if (snapMatch) {
        snapshots.add(unquoteYamlKey(snapMatch[1]));
      }
    }
  }

  return {
    packages,
    packageNames,
    snapshots,
    hasPackageName: (name) => packageNames.has(name),
  };
}

export function loadVerifiedLockfile(root) {
  const lockfilePath = fileInside(root, 'pnpm-lock.yaml');
  const raw = fs.readFileSync(lockfilePath);
  const parsed = parsePnpmLockfile(raw.toString('utf8'));
  return {
    digest: sha256(raw),
    ...parsed,
  };
}

function normalizeLicense(manifest) {
  if (typeof manifest.license === 'string' && manifest.license.trim()) {
    return manifest.license.trim();
  }
  if (manifest.license && typeof manifest.license === 'object' && typeof manifest.license.type === 'string') {
    return manifest.license.type.trim();
  }
  return 'UNKNOWN';
}

export function readPackageIdentity(root, directory, kind, expectedName, lockfile) {
  const manifestPath = path.join(directory, 'package.json');
  const relative = relativeInside(root, manifestPath).split(path.sep).join('/');
  requireCondition(fileInside(root, relative) === manifestPath, 'symlinked package manifest');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  requireCondition(
    typeof manifest.name === 'string' &&
      PACKAGE_NAME_RE.test(manifest.name) &&
      typeof manifest.version === 'string' &&
      SEMVER_RE.test(manifest.version),
    'invalid package identity',
  );
  requireCondition(!expectedName || manifest.name === expectedName, 'package name mismatch');

  const identity = {
    kind,
    name: manifest.name,
    version: manifest.version,
    license: normalizeLicense(manifest),
    purl: `pkg:npm/${manifest.name}@${manifest.version}`,
    // Retain separate installed instances (including peer variants) without raw paths.
    // This is a locator fingerprint, not package-content integrity.
    instance: sha256(relative),
  };

  if (kind === 'npm') {
    const lockRecord = lockfile.packages.get(`${manifest.name}@${manifest.version}`);
    requireCondition(lockRecord !== undefined, `missing lockfile record for ${manifest.name}@${manifest.version}`);
    requireCondition(
      typeof lockRecord.integrity === 'string' && lockRecord.integrity.length > 0,
      `missing lockfile integrity for ${manifest.name}@${manifest.version}`,
    );
    identity.declaredIntegrity = lockRecord.integrity;
  }

  return identity;
}

export function attributeInputFile(root, filename, lockfile) {
  const physical = fileInside(root, filename);
  const parts = relativeInside(root, physical).split(path.sep);
  const index = parts.lastIndexOf('node_modules');
  if (index >= 0) {
    const first = parts[index + 1];
    const depth = first?.startsWith('@') ? 2 : 1;
    const name = parts.slice(index + 1, index + 1 + depth).join('/');
    requireCondition(PACKAGE_NAME_RE.test(name) && !name.startsWith('.') && parts.length > index + 1 + depth, 'unknown installed package boundary');
    return readPackageIdentity(root, path.join(root, ...parts.slice(0, index + 1 + depth)), 'npm', name, lockfile);
  }
  // Match the explicit workspace patterns in pnpm-workspace.yaml, not arbitrary
  // ancestors with package.json. The root scripts belong to the monorepo.
  if (parts[0] === 'scripts' && parts.length > 1) return readPackageIdentity(root, root, 'workspace', null, lockfile);
  const depth = parts[0] === 'apps' ? 2 : parts[0] === 'packages' ? (parts[1] === 'domains' ? 3 : 2) : 0;
  requireCondition(depth && parts.length > depth, 'unknown workspace input');
  return readPackageIdentity(root, path.join(root, ...parts.slice(0, depth)), 'workspace', null, lockfile);
}

function packageNameFromSpecifier(specifier) {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split('/')[0];
}

function isInstalledInPnpmStore(root, pkgName) {
  const pnpmDir = path.join(root, 'node_modules', '.pnpm');
  if (!fs.existsSync(pnpmDir)) return false;
  const prefix = `${pkgName.replace('/', '+')}@`;
  return fs.readdirSync(pnpmDir).some((entry) => entry.startsWith(prefix));
}

export function classifyExternalImport(root, entry, lockfile, allowedRuntimeExternals) {
  requireCondition(entry?.external === true && typeof entry.path === 'string', 'unexpected output import');
  if (isBuiltin(entry.path)) return { category: 'builtin', path: entry.path };

  const pkgName = packageNameFromSpecifier(entry.path);
  if (allowedRuntimeExternals.has(pkgName)) {
    requireCondition(lockfile.hasPackageName(pkgName), `declared runtime external missing from lockfile: ${pkgName}`);
    return { category: 'runtime-external', path: pkgName };
  }

  // Optional native/transport packages inside try { require(...) } blocks are left
  // external by esbuild when absent from node_modules and pnpm-lock.yaml.
  if (
    entry.kind === 'require-call' &&
    PACKAGE_NAME_RE.test(pkgName) &&
    !pkgName.startsWith('.') &&
    !lockfile.hasPackageName(pkgName) &&
    !isInstalledInPnpmStore(root, pkgName)
  ) {
    return { category: 'optional-uninstalled', path: pkgName };
  }

  throw new Error(`Bundle inventory: unexpected non-builtin external: ${entry.path}`);
}
