#!/usr/bin/env python3
"""Package compiled @vibress/cli into the deterministic archive expected by vibress/cli."""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import sys
import zipfile

MODULES = ('cli.js', 'doctor.js', 'i18n.js', 'lock.js')
MAX_FILE = 2 * 1024 * 1024
MAX_ARCHIVE = 16 * 1024 * 1024
VERSION_RE = re.compile(r'^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$', re.ASCII)
REVISION_RE = re.compile(r'^[0-9a-f]{40}$', re.ASCII)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha256_hex(data):
    return hashlib.sha256(data).hexdigest()


def read_regular(path, limit):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        require(stat.S_ISREG(os.fstat(stream.fileno()).st_mode), f'Expected regular file: {path}')
        data = stream.read(limit + 1)
    require(0 < len(data) <= limit, f'Empty or oversized file: {path}')
    return data


def validate_package(data, version):
    pkg = json.loads(data.decode('utf-8'))
    require(isinstance(pkg, dict), 'Expected JSON object in package.json')
    require(pkg.get('name') == '@vibress/cli' and pkg.get('version') == version, 'Core CLI package identity mismatch')
    require(pkg.get('type') == 'module' and pkg.get('bin') == {'vibress': './dist/cli.js'}, 'Unexpected Core CLI entrypoint')
    for field in ('dependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies', 'bundleDependencies'):
        require(not pkg.get(field), f'Unexpected runtime dependency field: {field}')


def package_cli(core: Path, version: str, revision: str, output: Path) -> str:
    require(len(version) <= 40 and bool(VERSION_RE.fullmatch(version)), 'Invalid CLI version')
    require(bool(REVISION_RE.fullmatch(revision)), 'Invalid 40-hex source revision')

    core = core.resolve()
    package_dir = core / 'packages' / 'cli'
    dist = package_dir / 'dist'
    for directory in (core, core / 'packages', package_dir, dist):
        require(directory.is_dir() and not directory.is_symlink(), f'Expected real directory: {directory}')

    actual_modules = {p.name for p in dist.glob('*.js') if p.is_file()}
    require(actual_modules == set(MODULES), f'Unexpected compiled JS inventory: {sorted(actual_modules)}')

    payload = {
        'LICENSE': read_regular(core / 'LICENSE', MAX_FILE),
        'package.json': read_regular(package_dir / 'package.json', MAX_FILE),
    }
    for name in MODULES:
        payload[f'dist/{name}'] = read_regular(dist / name, MAX_FILE)

    validate_package(payload['package.json'], version)

    manifest = {
        'schemaVersion': 1,
        'repository': 'vibress/vibress',
        'version': version,
        'revision': revision,
        'entrypoint': 'dist/cli.js',
        'files': {name: sha256_hex(data) for name, data in payload.items()},
    }
    payload['manifest.json'] = (json.dumps(manifest, sort_keys=True, separators=(',', ':')) + '\n').encode('utf-8')

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w', compression=zipfile.ZIP_STORED) as archive:
        for name, data in sorted(payload.items()):
            info = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = (stat.S_IFREG | 0o644) << 16
            archive.writestr(info, data)

    archive_bytes = buffer.getvalue()
    require(len(archive_bytes) <= MAX_ARCHIVE, 'CLI archive exceeds 16 MiB limit')

    fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(archive_bytes)
    except BaseException:
        if output.exists():
            output.unlink()
        raise

    return sha256_hex(archive_bytes)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--core', type=Path, required=True)
    parser.add_argument('--version', required=True)
    parser.add_argument('--revision', required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    digest = package_cli(args.core, args.version, args.revision, args.output)
    print(digest)


if __name__ == '__main__':
    main()
