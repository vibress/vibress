#!/usr/bin/env python3
"""Prepare six multi-platform indexes from one complete, scanned OCI candidate set."""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import shutil
import tarfile
import tempfile

spec = importlib.util.spec_from_file_location("verify_oci", Path(__file__).with_name("verify-oci-candidate.py"))
oci = importlib.util.module_from_spec(spec)
spec.loader.exec_module(oci)

INDEX = "application/vnd.oci.image.index.v1+json"
MAX_BYTES = 2 * 1024**3
MAX_MEMBERS = 4096
FILES = {"image.oci.tar", "evidence.json", "SHA256SUMS"}


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def write_json(path, value):
    path.write_bytes(json.dumps(value, sort_keys=True, separators=(",", ":")).encode("utf-8"))


def extract_layout(archive, dest):
    """Allow only regular OCI layout files; never use tarfile.extractall."""
    oci.require(archive.stat().st_size <= MAX_BYTES, "Archive too large")
    dest.mkdir()
    seen = set()
    total = 0
    with tarfile.open(archive, "r:") as tar:
        for member in tar:
            name = member.name.rstrip("/")
            oci.require(name not in seen and len(seen) < MAX_MEMBERS, "Duplicate or excessive archive entries")
            seen.add(name)
            if member.isdir():
                oci.require(name in ("blobs", "blobs/sha256"), "Unexpected directory")
                (dest / name).mkdir(parents=True, exist_ok=True)
                continue
            oci.require(member.isfile() and not member.issparse(), "Unsafe archive entry")
            oci.require(name in ("index.json", "oci-layout") or re.fullmatch(r"blobs/sha256/[0-9a-f]{64}", name), "Unexpected archive path")
            total += member.size
            oci.require(0 <= member.size <= MAX_BYTES and total <= MAX_BYTES, "Archive size limit exceeded")
            if name in ("index.json", "oci-layout"):
                oci.require(member.size <= 1024 * 1024, "Metadata too large")
            target = dest / name
            target.parent.mkdir(parents=True, exist_ok=True)
            source = tar.extractfile(member)
            oci.require(source is not None, "Missing archive data")
            with source, target.open("xb") as stream:
                shutil.copyfileobj(source, stream)
            oci.require(target.stat().st_size == member.size, "Truncated archive entry")


def verify_package(package, layout, component, arch, revision, version):
    oci.require(package.is_dir() and not package.is_symlink(), "Invalid artifact directory")
    oci.require({p.name for p in package.iterdir()} == FILES, "Unexpected or missing artifact files")
    for name in FILES:
        p = package / name
        oci.require(p.is_file() and not p.is_symlink(), "Unsafe artifact file")
    oci.require((package / "SHA256SUMS").stat().st_size <= 1024 and (package / "evidence.json").stat().st_size <= 16384, "Artifact metadata too large")
    oci.require((package / "image.oci.tar").stat().st_size <= MAX_BYTES, "Archive too large")
    checksums = (package / "SHA256SUMS").read_text().splitlines()
    expected = [digest(package / name) + "  " + name for name in ("image.oci.tar", "evidence.json")]
    oci.require(checksums == expected, "Artifact checksum mismatch")
    extract_layout(package / "image.oci.tar", layout)
    evidence = oci.verify(layout, component, arch, revision, version)
    oci.require(oci.read_json(package / "evidence.json") == evidence, "Artifact evidence mismatch")
    descriptor = oci.read_json(layout / "index.json")["manifests"][0]
    manifest = oci.read_json(oci.verify_blob(layout, descriptor))
    blobs = [descriptor, manifest["config"], *manifest["layers"]]
    # Use only validated, referenced blobs (never arbitrary archive contents).
    return evidence, descriptor, [oci.verify_blob(layout, item) for item in blobs]


def prepare(root, output, revision, version, run_id, attempt):
    oci.require(re.fullmatch(r"[0-9a-f]{40}", revision), "Invalid revision")
    oci.require(re.fullmatch(r"[1-9][0-9]*", run_id) and re.fullmatch(r"[1-9][0-9]*", attempt), "Invalid run identity")
    oci.require(re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?", version), "Invalid version")
    expected = {f"oci-{c}-{a}-{revision}-{attempt}" for c in oci.COMPONENTS for a in oci.ARCHITECTURES}
    oci.require(root.is_dir() and not root.is_symlink() and {p.name for p in root.iterdir()} == expected, "Expected exactly twelve same-attempt artifacts")
    oci.require(not output.exists() and not output.is_symlink(), "Output already exists")
    # Stage the entire set first: incomplete or invalid sets have no promotion output.
    with tempfile.TemporaryDirectory(prefix=".oci-promotion-", dir=output.parent) as staging:
        stage = Path(staging) / "complete"
        stage.mkdir()
        images = []
        for component in oci.COMPONENTS:
            target = stage / component
            (target / "blobs/sha256").mkdir(parents=True)
            write_json(target / "oci-layout", {"imageLayoutVersion": "1.0.0"})
            manifests = []
            for arch in oci.ARCHITECTURES:
                package = root / f"oci-{component}-{arch}-{revision}-{attempt}"
                with tempfile.TemporaryDirectory(dir=staging) as scratch:
                    evidence, descriptor, blobs = verify_package(package, Path(scratch) / "layout", component, arch, revision, version)
                    for blob in blobs:
                        dest = target / "blobs/sha256" / blob.name
                        if not dest.exists():
                            shutil.copyfile(blob, dest)
                        oci.require(digest(dest) == blob.name, "Staged blob digest mismatch")
                    platform = {"os": "linux", "architecture": arch}
                    if arch == "arm64" and descriptor["platform"].get("variant"):
                        oci.require(descriptor["platform"]["variant"] == "v8", "Unexpected ARM64 variant")
                        platform["variant"] = "v8"
                    manifests.append({"mediaType": oci.MANIFEST, "size": descriptor["size"], "digest": evidence["manifest"], "platform": platform})
            index = {"schemaVersion": 2, "mediaType": INDEX, "manifests": manifests}
            data = json.dumps(index, sort_keys=True, separators=(",", ":")).encode("utf-8")
            index_hash = hashlib.sha256(data).hexdigest()
            (target / "blobs/sha256" / index_hash).write_bytes(data)
            write_json(target / "index.json", {"schemaVersion": 2, "manifests": [{"mediaType": INDEX, "digest": "sha256:" + index_hash, "size": len(data), "annotations": {"org.opencontainers.image.ref.name": "candidate"}}]})
            images.append({"component": component, "proposedRepository": "ghcr.io/vibress/" + component, "index": "sha256:" + index_hash, "manifests": manifests})
        write_json(stage / "promotion-plan.json", {"schemaVersion": 1, "revision": revision, "version": version, "runId": run_id, "attempt": attempt, "images": images})
        stage.rename(output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("artifacts", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("revision")
    parser.add_argument("version")
    parser.add_argument("run_id")
    parser.add_argument("attempt")
    args = parser.parse_args()
    try:
        prepare(args.artifacts, args.output, args.revision, args.version, args.run_id, args.attempt)
    except (ValueError, OSError, KeyError, TypeError, AttributeError, tarfile.TarError) as exc:
        parser.exit(1, "Promotion preparation failed: " + str(exc) + "\n")


if __name__ == "__main__":
    main()
