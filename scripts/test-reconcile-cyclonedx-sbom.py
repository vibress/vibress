#!/usr/bin/env python3
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("reconcile", Path(__file__).with_name("reconcile-cyclonedx-sbom.py"))
reconcile_mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reconcile_mod)

BASE_BOM = {
    "bomFormat": "CycloneDX",
    "specVersion": "1.6",
    "version": 1,
    "metadata": {"component": {"name": "vibress-api", "type": "container"}},
    "components": [
        {"name": "openssl", "version": "3.3.2", "type": "library", "purl": "pkg:apk/alpine/openssl@3.3.2"},
        {"name": "argon2", "version": "0.45.2", "type": "library", "purl": "pkg:npm/argon2@0.45.2"},
    ],
}


class ReconcileTests(unittest.TestCase):
    def test_reconciles_api_preserving_os_and_multiple_versions(self):
        inventory = {
            "schemaVersion": 2,
            "kind": "unsigned-server-bundle-attribution",
            "lockfileDigest": "sha256:" + "a" * 64,
            "outputs": [
                {
                    "path": p,
                    "packages": [
                        {
                            "kind": "npm",
                            "name": "ws",
                            "version": "8.23.0",
                            "license": "MIT",
                            "purl": "pkg:npm/ws@8.23.0",
                            "instance": "sha256:111111111111",
                            "declaredIntegrity": "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
                            "bytesInOutput": 129967,
                        },
                        {
                            "kind": "npm",
                            "name": "ws",
                            "version": "7.5.10",
                            "license": "MIT",
                            "purl": "pkg:npm/ws@7.5.10",
                            "instance": "sha256:222222222222",
                            "bytesInOutput": 100,
                        },
                    ],
                }
                for p in reconcile_mod.API_OUTPUTS
            ],
        }
        bom = reconcile_mod.reconcile(BASE_BOM, "api", inventory)
        reconcile_mod.validate_cyclonedx(bom)
        names_versions = {(c["name"], c["version"]) for c in bom["components"]}
        self.assertIn(("openssl", "3.3.2"), names_versions)
        self.assertIn(("argon2", "0.45.2"), names_versions)
        self.assertIn(("ws", "8.23.0"), names_versions)
        self.assertIn(("ws", "7.5.10"), names_versions)

    def test_rejects_missing_inventory_for_js_component(self):
        with self.assertRaises(ValueError):
            reconcile_mod.reconcile(BASE_BOM, "api", None)

    def test_allows_gateway_without_js_inventory(self):
        bom = reconcile_mod.reconcile(BASE_BOM, "gateway", None)
        self.assertEqual(len(bom["components"]), 2)


if __name__ == "__main__":
    unittest.main()
