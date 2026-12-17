#!/usr/bin/env python3
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("evidence", Path(__file__).with_name("collect-oci-sbom.py"))
evidence = importlib.util.module_from_spec(spec)
spec.loader.exec_module(evidence)
REV = "a" * 40
VERSION = "1.2.0"


class EvidenceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.artifacts = self.root / "artifacts"
        self.artifacts.mkdir()
        images = []
        self.bom = {"bomFormat": "CycloneDX", "specVersion": "1.6", "version": 1,
                    "metadata": {"component": {"name": "fixture"}}, "components": [{"name": "package"}]}
        for component in evidence.COMPONENTS:
            manifests = []
            for arch in evidence.ARCHITECTURES:
                folder = self.artifacts / f"sbom-{component}-{arch}-{REV}-1"
                folder.mkdir()
                descriptor = {"digest": "sha256:" + ("b" if arch == "amd64" else "c") * 64, "platform": {"os": "linux", "architecture": arch}}
                manifests.append(descriptor)
                evidence.write(folder / "sbom.cdx.json", self.bom)
                source = {"schemaVersion": 1, "component": component, "platform": "linux/" + arch, "revision": REV, "version": VERSION, "manifest": descriptor["digest"]}
                path = self.root / "source.json"
                path.write_text(json.dumps(source))
                evidence.write(folder / "binding.json", evidence.bind(path, folder / "sbom.cdx.json"))
            images.append({"component": component, "proposedRepository": "ghcr.io/vibress/" + component, "index": "sha256:" + "d" * 64, "manifests": manifests})
        self.plan = {"schemaVersion": 1, "revision": REV, "version": VERSION, "runId": "123", "attempt": "1", "images": images}
        self.plan_path = self.root / "promotion-plan.json"
        self.plan_path.write_text(json.dumps(self.plan))

    def collect(self):
        return evidence.collect(self.plan_path, self.artifacts, REV, VERSION, "123", "1")

    def folder(self):
        return self.artifacts / f"sbom-api-amd64-{REV}-1"

    def edit(self, path, fn):
        value = json.loads(path.read_text())
        fn(value)
        path.write_text(json.dumps(value))

    def test_complete(self):
        record = self.collect()
        self.assertEqual(len(record["platformEvidence"]), 12)
        self.assertEqual(record["promotionPlan"], evidence.digest(self.plan_path))
        self.assertEqual(record, self.collect())

    def test_missing(self):
        self.folder().rename(self.root / "missing")
        with self.assertRaises(ValueError):
            self.collect()

    def test_mixed_attempt(self):
        self.folder().rename(self.artifacts / f"sbom-api-amd64-{REV}-2")
        with self.assertRaises(ValueError):
            self.collect()

    def test_modified_bom(self):
        self.edit(self.folder() / "sbom.cdx.json", lambda v: v["components"].append({"name": "extra"}))
        with self.assertRaises(ValueError):
            self.collect()

    def test_wrong_manifest(self):
        self.edit(self.folder() / "binding.json", lambda v: v.update(manifest="sha256:" + "e" * 64))
        with self.assertRaises(ValueError):
            self.collect()

    def test_wrong_revision(self):
        self.edit(self.folder() / "binding.json", lambda v: v.update(revision="f" * 40))
        with self.assertRaises(ValueError):
            self.collect()

    def test_empty_sbom(self):
        self.edit(self.folder() / "sbom.cdx.json", lambda v: v.update(components=[]))
        with self.assertRaises(ValueError):
            self.collect()

    def test_duplicate_plan_component(self):
        self.plan["images"][1] = self.plan["images"][0]
        self.plan_path.write_text(json.dumps(self.plan))
        with self.assertRaises(ValueError):
            self.collect()

    def test_wrong_repository(self):
        self.plan["images"][0]["proposedRepository"] = "example.invalid/api"
        self.plan_path.write_text(json.dumps(self.plan))
        with self.assertRaises(ValueError):
            self.collect()

    def test_symlink(self):
        path = self.folder() / "sbom.cdx.json"
        path.rename(self.root / "actual.json")
        path.symlink_to(self.root / "actual.json")
        with self.assertRaises(ValueError):
            self.collect()


if __name__ == "__main__":
    unittest.main()
