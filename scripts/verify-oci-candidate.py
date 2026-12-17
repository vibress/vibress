#!/usr/bin/env python3
"""Verify a single-platform OCI build output without extracting or executing it."""
import argparse
import hashlib
import json
from pathlib import Path
import re

MANIFEST = "application/vnd.oci.image.manifest.v1+json"
CONFIG = "application/vnd.oci.image.config.v1+json"
COMPONENTS = ("api", "worker", "web", "admin", "portal", "gateway")
ARCHITECTURES = ("amd64", "arm64")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read_json(path):
    require(path.is_file() and not path.is_symlink(), "Missing or unsafe JSON file")
    return json.loads(path.read_bytes())


def verify_blob(root, descriptor):
    digest = descriptor.get("digest", "")
    require(isinstance(digest, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", digest), "Invalid digest")
    require(not descriptor.get("urls"), "External blobs are not allowed")
    path = root / "blobs" / "sha256" / digest[7:]
    require(path.is_file() and not path.is_symlink() and path.resolve().is_relative_to(root), "Missing or unsafe blob")
    size = descriptor.get("size")
    require(type(size) is int and size >= 0 and path.stat().st_size == size, "Blob size mismatch")
    with path.open("rb") as stream:
        actual = hashlib.file_digest(stream, "sha256").hexdigest()
    require(actual == digest[7:], "Blob digest mismatch")
    return path


def verify(layout, component, arch, revision, version):
    require(component in COMPONENTS and arch in ARCHITECTURES, "Unknown component or architecture")
    require(re.fullmatch(r"[0-9a-f]{40}", revision), "Invalid source revision")
    require(bool(version), "Missing version")
    root = Path(layout).resolve(strict=True)
    require(read_json(root / "oci-layout").get("imageLayoutVersion") == "1.0.0", "Unsupported OCI layout")
    index = read_json(root / "index.json")
    require(index.get("schemaVersion") == 2, "Invalid index schema")
    manifests = index["manifests"]
    require(len(manifests) == 1, "Expected exactly one platform manifest")
    descriptor = manifests[0]
    require(descriptor.get("mediaType") == MANIFEST, "Expected OCI image manifest")
    platform = descriptor.get("platform", {})
    require(platform.get("os") == "linux" and platform.get("architecture") == arch, "Index platform mismatch")
    manifest = read_json(verify_blob(root, descriptor))
    require(manifest.get("schemaVersion") == 2 and manifest.get("mediaType") == MANIFEST, "Invalid image manifest")
    config_descriptor = manifest["config"]
    require(config_descriptor.get("mediaType") == CONFIG, "Invalid config media type")
    config = read_json(verify_blob(root, config_descriptor))
    require(config.get("os") == "linux" and config.get("architecture") == arch, "Config platform mismatch")
    labels = config["config"]["Labels"]
    expected = {"source": "https://github.com/vibress/vibress", "revision": revision, "version": version, "title": "vibress-" + component}
    for key, value in expected.items():
        require(labels.get("org.opencontainers.image." + key) == value, "Incorrect image label: " + key)
    layers = manifest["layers"]
    require(bool(layers), "Empty image layers")
    for layer in layers:
        require(layer.get("mediaType") in ("application/vnd.oci.image.layer.v1.tar", "application/vnd.oci.image.layer.v1.tar+gzip", "application/vnd.oci.image.layer.v1.tar+zstd"), "Unsupported layer media type")
        verify_blob(root, layer)
    return {"schemaVersion": 1, "component": component, "platform": "linux/" + arch, "revision": revision, "version": version, "manifest": descriptor["digest"], "config": config_descriptor["digest"], "proposedRepository": "ghcr.io/vibress/" + component}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("layout", type=Path)
    parser.add_argument("component", choices=COMPONENTS)
    parser.add_argument("arch", choices=ARCHITECTURES)
    parser.add_argument("revision")
    parser.add_argument("version")
    args = parser.parse_args()
    try:
        print(json.dumps(verify(args.layout, args.component, args.arch, args.revision, args.version), sort_keys=True))
    except (ValueError, OSError, KeyError, TypeError, AttributeError) as exc:
        parser.exit(1, "OCI verification failed: " + str(exc) + "\n")


if __name__ == "__main__":
    main()
