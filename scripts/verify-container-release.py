#!/usr/bin/env python3
"""Verify a candidate promotion plan against an independently trusted release pin.

This proposed policy is verification-only, not owner authorization or proof of
provenance/SBOM completeness. Requires a separately verified Cosign binary.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess

COMPONENTS = ("api", "worker", "web", "admin", "portal", "gateway")
ARCHITECTURES = ("amd64", "arm64")
INDEX = "application/vnd.oci.image.index.v1+json"
MANIFEST = "application/vnd.oci.image.manifest.v1+json"
ISSUER = "https://token.actions.githubusercontent.com"
WORKFLOW = "https://github.com/vibress/vibress/.github/workflows/container-release.yml"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def valid_digest(value):
    return isinstance(value, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", value) is not None


def sha256(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def release_targets(plan_path, expected_digest, revision, version):
    require(valid_digest(expected_digest), "Expected plan SHA-256 digest is required")
    require(re.fullmatch(r"[0-9a-f]{40}", revision), "Invalid trusted revision")
    require(re.fullmatch(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?", version), "Invalid release tag version")
    require(plan_path.is_file() and not plan_path.is_symlink() and plan_path.stat().st_size <= 65536, "Missing or unsafe plan")
    data = plan_path.read_bytes()
    require(sha256(data) == expected_digest, "Untrusted promotion plan digest")
    plan = json.loads(data)
    require(plan.get("schemaVersion") == 1 and plan.get("revision") == revision and plan.get("version") == version, "Plan release identity mismatch")
    images = plan["images"]
    require(isinstance(images, list) and len(images) == 6 and {i["component"] for i in images} == set(COMPONENTS), "Incomplete or duplicate components")
    targets = []
    for image in sorted(images, key=lambda item: item["component"]):
        repository = "ghcr.io/vibress/" + image["component"]
        require(image["proposedRepository"] == repository and valid_digest(image["index"]), "Unexpected repository or index")
        manifests = image["manifests"]
        require(isinstance(manifests, list) and len(manifests) == 2, "Expected two platform manifests")
        require([m["platform"]["architecture"] for m in manifests] == list(ARCHITECTURES), "Unexpected platforms or order")
        for descriptor in manifests:
            require(set(descriptor) == {"mediaType", "size", "digest", "platform"}, "Unexpected descriptor fields")
            require(descriptor["mediaType"] == MANIFEST and valid_digest(descriptor["digest"]) and type(descriptor["size"]) is int and descriptor["size"] > 0, "Invalid manifest descriptor")
            platform = descriptor["platform"]
            require(platform == {"os": "linux", "architecture": platform["architecture"]} or platform == {"os": "linux", "architecture": "arm64", "variant": "v8"}, "Unexpected platform metadata")
        require(len({m["digest"] for m in manifests}) == 2, "Duplicate platform manifest")
        index = {"schemaVersion": 2, "mediaType": INDEX, "manifests": manifests}
        encoded = json.dumps(index, sort_keys=True, separators=(",", ":")).encode("utf-8")
        require(sha256(encoded) == image["index"], "Index digest does not bind platform manifests")
        targets.append(repository + "@" + image["index"])
        targets.extend(repository + "@" + m["digest"] for m in manifests)
    require(len(targets) == 18 and len(set(targets)) == 18, "Incomplete release targets")
    return targets


def verify(plan_path, expected_digest, revision, version):
    targets = release_targets(plan_path, expected_digest, revision, version)
    identity = WORKFLOW + "@refs/tags/v" + version
    for target in targets:
        subprocess.run(["cosign", "verify", "--certificate-identity", identity,
                        "--certificate-oidc-issuer", ISSUER, target], check=True, timeout=120,
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
    return targets


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("plan", type=Path)
    parser.add_argument("--expected-plan-digest", required=True)
    parser.add_argument("--revision", required=True)
    parser.add_argument("--version", required=True)
    args = parser.parse_args()
    try:
        targets = verify(args.plan, args.expected_plan_digest, args.revision, args.version)
    except (ValueError, OSError, KeyError, TypeError, AttributeError, subprocess.SubprocessError) as exc:
        parser.exit(1, "Container signature verification failed: " + str(exc) + "\n")
    print(f"Verified {len(targets)} digest-pinned image signatures against the proposed identity policy.")
    print("This does not authorize publication, installation, or attest SBOM/provenance completeness.")


if __name__ == "__main__":
    main()
