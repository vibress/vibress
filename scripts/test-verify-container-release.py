#!/usr/bin/env python3
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("release_verifier", Path(__file__).with_name("verify-container-release.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
REV = "a" * 40
VERSION = "1.2.0-beta.3"


class ReleaseVerification(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "plan.json"
        self.plan = {"schemaVersion": 1, "revision": REV, "version": VERSION, "images": []}
        for component in release.COMPONENTS:
            manifests = [{"mediaType": release.MANIFEST, "size": 100, "digest": "sha256:" + d * 64, "platform": {"os": "linux", "architecture": arch}} for d, arch in zip("bc", release.ARCHITECTURES)]
            index = {"schemaVersion": 2, "mediaType": release.INDEX, "manifests": manifests}
            digest = release.sha256(json.dumps(index, sort_keys=True, separators=(",", ":")).encode())
            self.plan["images"].append({"component": component, "proposedRepository": "ghcr.io/vibress/" + component, "index": digest, "manifests": manifests})
        self.save()

    def save(self):
        self.path.write_text(json.dumps(self.plan))
        self.pin = release.sha256(self.path.read_bytes())

    def targets(self):
        return release.release_targets(self.path, self.pin, REV, VERSION)

    def invalid(self):
        self.save()
        with self.assertRaises(ValueError):
            self.targets()

    def test_all_signatures_exact_identity(self):
        with patch.object(release.subprocess, "run") as run:
            targets = release.verify(self.path, self.pin, REV, VERSION)
            self.assertEqual(len(targets), 18)
            self.assertEqual(run.call_count, 18)
            for call, target in zip(run.call_args_list, targets):
                self.assertEqual(call.args[0], ["cosign", "verify", "--certificate-identity", release.WORKFLOW + "@refs/tags/v" + VERSION, "--certificate-oidc-issuer", release.ISSUER, target])
                self.assertTrue(call.kwargs["check"])
                self.assertNotIn(":latest", target)

    def test_failed_signature_stops(self):
        with patch.object(release.subprocess, "run", side_effect=subprocess.CalledProcessError(1, "cosign")) as run:
            with self.assertRaises(subprocess.CalledProcessError):
                release.verify(self.path, self.pin, REV, VERSION)
            self.assertEqual(run.call_count, 1)

    def test_untrusted_plan_stops_before_cosign(self):
        self.path.write_bytes(self.path.read_bytes() + b"\n")
        with patch.object(release.subprocess, "run") as run:
            with self.assertRaises(ValueError):
                release.verify(self.path, self.pin, REV, VERSION)
            run.assert_not_called()

    def test_wrong_revision(self):
        self.plan["revision"] = "b" * 40
        self.invalid()

    def test_wrong_version(self):
        self.plan["version"] = "2.0.0"
        self.invalid()

    def test_missing_component(self):
        self.plan["images"].pop()
        self.invalid()

    def test_duplicate_component(self):
        self.plan["images"][1] = self.plan["images"][0]
        self.invalid()

    def test_wrong_repository(self):
        self.plan["images"][0]["proposedRepository"] = "ghcr.io/other/api"
        self.invalid()

    def test_substituted_child_manifest(self):
        self.plan["images"][0]["manifests"][0]["digest"] = "sha256:" + "d" * 64
        self.invalid()

    def test_wrong_platform(self):
        self.plan["images"][0]["manifests"][0]["platform"]["os"] = "windows"
        self.invalid()

    def test_invalid_tag(self):
        with self.assertRaises(ValueError):
            release.release_targets(self.path, self.pin, REV, "../../main")

    def test_symlink(self):
        real = self.path.with_name("real.json")
        self.path.rename(real)
        self.path.symlink_to(real)
        with self.assertRaises(ValueError):
            self.targets()


if __name__ == "__main__":
    unittest.main()
