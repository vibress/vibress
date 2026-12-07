import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
import zipfile

SPEC = importlib.util.spec_from_file_location('package_cli', Path(__file__).with_name('package-cli.py'))
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


class PackageCliTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.core = self.root / 'core'
        dist = self.core / 'packages' / 'cli' / 'dist'
        dist.mkdir(parents=True)
        (self.core / 'LICENSE').write_text('MIT\n')
        (self.core / 'packages' / 'cli' / 'package.json').write_text(json.dumps({
            'name': '@vibress/cli',
            'version': '1.2.0',
            'type': 'module',
            'bin': {'vibress': './dist/cli.js'},
        }))
        for name in MOD.MODULES:
            (dist / name).write_text(f'// {name}\n')

    def test_deterministic_zip_stored_archive_and_manifest(self):
        rev = 'a' * 40
        out1 = self.root / 'cli-1.zip'
        out2 = self.root / 'cli-2.zip'
        d1 = MOD.package_cli(self.core, '1.2.0', rev, out1)
        d2 = MOD.package_cli(self.core, '1.2.0', rev, out2)
        self.assertEqual(d1, d2)
        self.assertEqual(out1.read_bytes(), out2.read_bytes())

        with zipfile.ZipFile(out1) as zf:
            names = [i.filename for i in zf.infolist()]
            self.assertEqual(names, ['LICENSE', 'dist/cli.js', 'dist/doctor.js', 'dist/i18n.js', 'dist/lock.js', 'manifest.json', 'package.json'])
            for info in zf.infolist():
                self.assertEqual(info.compress_type, zipfile.ZIP_STORED)
            manifest = json.loads(zf.read('manifest.json'))
            self.assertEqual(manifest['schemaVersion'], 1)
            self.assertEqual(manifest['repository'], 'vibress/vibress')
            self.assertEqual(manifest['entrypoint'], 'dist/cli.js')
            self.assertEqual(manifest['version'], '1.2.0')
            self.assertEqual(manifest['revision'], rev)
            self.assertEqual(set(manifest['files']), {'LICENSE', 'package.json', 'dist/cli.js', 'dist/doctor.js', 'dist/i18n.js', 'dist/lock.js'})

    def test_rejects_unexpected_module_or_runtime_dependency(self):
        dist = self.core / 'packages' / 'cli' / 'dist'
        (dist / 'extra.js').write_text('// extra\n')
        with self.assertRaisesRegex(ValueError, 'Unexpected compiled JS inventory'):
            MOD.package_cli(self.core, '1.2.0', 'a' * 40, self.root / 'bad1.zip')
        (dist / 'extra.js').unlink()

        (self.core / 'packages' / 'cli' / 'package.json').write_text(json.dumps({
            'name': '@vibress/cli',
            'version': '1.2.0',
            'type': 'module',
            'bin': {'vibress': './dist/cli.js'},
            'dependencies': {'evil': '1.0.0'},
        }))
        with self.assertRaisesRegex(ValueError, 'Unexpected runtime dependency field'):
            MOD.package_cli(self.core, '1.2.0', 'a' * 40, self.root / 'bad2.zip')


if __name__ == '__main__':
    unittest.main()
