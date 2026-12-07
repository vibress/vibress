#!/usr/bin/env python3
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("promotion", Path(__file__).with_name("prepare-oci-promotion.py"))
promotion = importlib.util.module_from_spec(spec)
spec.loader.exec_module(promotion)
oci = promotion.oci
REV = "a" * 40


class PromotionTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.artifacts = self.root / "artifacts"
        self.artifacts.mkdir()
        self.output = self.root / "output"
        for component in oci.COMPONENTS:
            for arch in oci.ARCHITECTURES:
                self.fixture(component, arch)

    def fixture(self, component, arch):
        package = self.artifacts / f"oci-{component}-{arch}-{REV}-1"
        package.mkdir()
        with tempfile.TemporaryDirectory(dir=self.root) as tmp:
            layout = Path(tmp)
            (layout / "blobs/sha256").mkdir(parents=True)
            promotion.write_json(layout / "oci-layout", {"imageLayoutVersion": "1.0.0"})

            def blob(data, media):
                if not isinstance(data, bytes):
                    data = json.dumps(data).encode()
                digest = hashlib.sha256(data).hexdigest()
                (layout / "blobs/sha256" / digest).write_bytes(data)
                return {"digest": "sha256:" + digest, "size": len(data), "mediaType": media}

            labels = {"source": "https://github.com/vibress/vibress", "revision": REV, "version": "1.2.0", "title": "vibress-" + component}
            config = blob({"os": "linux", "architecture": arch, "config": {"Labels": {"org.opencontainers.image." + k: v for k, v in labels.items()}}}, oci.CONFIG)
            layer = blob(b"fixture", "application/vnd.oci.image.layer.v1.tar+gzip")
            manifest = blob({"schemaVersion": 2, "mediaType": oci.MANIFEST, "config": config, "layers": [layer]}, oci.MANIFEST)
            manifest["platform"] = {"os": "linux", "architecture": arch}
            promotion.write_json(layout / "index.json", {"schemaVersion": 2, "manifests": [manifest]})
            promotion.write_json(package / "evidence.json", oci.verify(layout, component, arch, REV, "1.2.0"))
            with tarfile.open(package / "image.oci.tar", "w") as tar:
                for name in ("oci-layout", "index.json", "blobs"):
                    tar.add(layout / name, arcname=name)
        self.checksums(package)
        return package

    def checksums(self, package):
        (package / "SHA256SUMS").write_text("".join(promotion.digest(package / name) + "  " + name + "\n" for name in ("image.oci.tar", "evidence.json")))

    def prepare(self):
        promotion.prepare(self.artifacts, self.output, REV, "1.2.0", "123", "1")

    def invalid(self):
        with self.assertRaises(ValueError):
            self.prepare()
        self.assertFalse(self.output.exists())

    def package(self):
        return self.artifacts / f"oci-api-amd64-{REV}-1"

    def test_complete_set(self):
        self.prepare()
        plan = json.loads((self.output / "promotion-plan.json").read_text())
        self.assertEqual(len(plan["images"]), 6)
        for image in plan["images"]:
            self.assertEqual([m["platform"]["architecture"] for m in image["manifests"]], ["amd64", "arm64"])
            index = self.output / image["component"] / "blobs/sha256" / image["index"][7:]
            self.assertEqual(promotion.digest(index), image["index"][7:])
            for manifest in image["manifests"]:
                arch = manifest["platform"]["architecture"]
                package = self.artifacts / f'oci-{image["component"]}-{arch}-{REV}-1'
                self.assertEqual(manifest["digest"], json.loads((package / "evidence.json").read_text())["manifest"])

    def test_missing(self):
        self.package().rename(self.root / "missing")
        self.invalid()

    def test_mixed_attempt(self):
        self.package().rename(self.artifacts / f"oci-api-amd64-{REV}-2")
        self.invalid()

    def test_extra(self):
        (self.artifacts / "unexpected").mkdir()
        self.invalid()

    def test_checksum(self):
        (self.package() / "evidence.json").write_text("{}")
        self.invalid()

    def test_rehashed_wrong_evidence(self):
        (self.package() / "evidence.json").write_text("{}")
        self.checksums(self.package())
        self.invalid()

    def test_path_traversal(self):
        with tarfile.open(self.package() / "image.oci.tar", "a") as tar:
            entry = tarfile.TarInfo("../outside")
            entry.size = 1
            tar.addfile(entry, io.BytesIO(b"x"))
        self.checksums(self.package())
        self.invalid()
        self.assertFalse((self.root / "outside").exists())

    def test_symlink(self):
        with tarfile.open(self.package() / "image.oci.tar", "a") as tar:
            entry = tarfile.TarInfo("blobs/sha256/" + "b" * 64)
            entry.type = tarfile.SYMTYPE
            entry.linkname = "/etc/passwd"
            tar.addfile(entry)
        self.checksums(self.package())
        self.invalid()

    def test_existing_output(self):
        self.output.mkdir()
        with self.assertRaises(ValueError):
            self.prepare()


if __name__ == "__main__":
    unittest.main()
