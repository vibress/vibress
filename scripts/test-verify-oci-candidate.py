#!/usr/bin/env python3
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("verify_oci", Path(__file__).with_name("verify-oci-candidate.py"))
oci = importlib.util.module_from_spec(spec)
spec.loader.exec_module(oci)
REV = "a" * 40


class TestCandidate(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        (self.root / "blobs/sha256").mkdir(parents=True)
        (self.root / "oci-layout").write_text('{"imageLayoutVersion":"1.0.0"}')

    def blob(self, data, media):
        if not isinstance(data, bytes):
            data = json.dumps(data).encode()
        digest = hashlib.sha256(data).hexdigest()
        (self.root / "blobs/sha256" / digest).write_bytes(data)
        return {"digest": "sha256:" + digest, "size": len(data), "mediaType": media}

    def fixture(self, arch="amd64", revision=REV, version="1.2.0", component="api"):
        config = self.blob({"os": "linux", "architecture": arch, "config": {"Labels": {"org.opencontainers.image.source": "https://github.com/vibress/vibress", "org.opencontainers.image.revision": revision, "org.opencontainers.image.version": version, "org.opencontainers.image.title": "vibress-" + component}}}, oci.CONFIG)
        self.layer = self.blob(b"test layer", "application/vnd.oci.image.layer.v1.tar+gzip")
        manifest = self.blob({"schemaVersion": 2, "mediaType": oci.MANIFEST, "config": config, "layers": [self.layer]}, oci.MANIFEST)
        manifest["platform"] = {"os": "linux", "architecture": arch}
        self.index = {"schemaVersion": 2, "manifests": [manifest]}
        self.write_index()
        return manifest

    def write_index(self):
        (self.root / "index.json").write_text(json.dumps(self.index))

    def verify(self, component="api", arch="amd64"):
        return oci.verify(self.root, component, arch, REV, "1.2.0")

    def test_all_components_and_architectures(self):
        for arch in oci.ARCHITECTURES:
            for component in oci.COMPONENTS:
                with self.subTest(arch=arch, component=component):
                    manifest = self.fixture(arch=arch, component=component)
                    result = self.verify(component, arch)
                    self.assertEqual(result["manifest"], manifest["digest"])
                    self.assertEqual(result["proposedRepository"], "ghcr.io/vibress/" + component)

    def test_wrong_component(self):
        self.fixture(component="worker")
        with self.assertRaises(ValueError):
            self.verify()

    def test_wrong_architecture(self):
        self.fixture(arch="arm64")
        with self.assertRaises(ValueError):
            self.verify()

    def test_wrong_revision(self):
        self.fixture(revision="b" * 40)
        with self.assertRaises(ValueError):
            self.verify()

    def test_wrong_version(self):
        self.fixture(version="2.0.0")
        with self.assertRaises(ValueError):
            self.verify()

    def test_tampered_layer_same_size(self):
        self.fixture()
        (self.root / "blobs/sha256" / self.layer["digest"][7:]).write_bytes(b"evil layer")
        with self.assertRaises(ValueError):
            self.verify()

    def test_missing_layer(self):
        self.fixture()
        (self.root / "blobs/sha256" / self.layer["digest"][7:]).unlink()
        with self.assertRaises(ValueError):
            self.verify()

    def test_multiple_manifests(self):
        manifest = self.fixture()
        self.index["manifests"].append(manifest)
        self.write_index()
        with self.assertRaises(ValueError):
            self.verify()

    def test_external_url(self):
        self.fixture()
        self.index["manifests"][0]["urls"] = ["https://example.invalid/blob"]
        self.write_index()
        with self.assertRaises(ValueError):
            self.verify()

    def test_invalid_digest(self):
        self.fixture()
        self.index["manifests"][0]["digest"] = "sha256:../../index.json"
        self.write_index()
        with self.assertRaises(ValueError):
            self.verify()

    def test_unrecognized_component(self):
        self.fixture()
        with self.assertRaises(ValueError):
            self.verify("migrate")


if __name__ == "__main__":
    unittest.main()
