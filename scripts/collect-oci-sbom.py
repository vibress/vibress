#!/usr/bin/env python3
"""Bind candidate CycloneDX SBOMs to the exact promotion plan (not an attestation)."""
import argparse
import hashlib
import json
from pathlib import Path
import re

COMPONENTS = ("api", "worker", "web", "admin", "portal", "gateway")
ARCHITECTURES = ("amd64", "arm64")
DIGEST = r"sha256:[0-9a-f]{64}"
MAX_SBOM = 32 * 1024 * 1024


def require(condition, message):
    if not condition:
        raise ValueError(message)


def load(path, limit):
    require(path.is_file() and not path.is_symlink(), "Missing or unsafe file")
    require(path.stat().st_size <= limit, "File exceeds size limit")
    return json.loads(path.read_bytes())


def digest(path):
    with path.open("rb") as stream:
        return "sha256:" + hashlib.file_digest(stream, "sha256").hexdigest()


def write(path, value):
    with path.open("x", encoding="utf-8") as stream:
        json.dump(value, stream, sort_keys=True, separators=(",", ":"))
        stream.write("\n")


def valid_digest(value):
    return isinstance(value, str) and re.fullmatch(DIGEST, value) is not None


def sbom_metadata(path):
    bom = load(path, MAX_SBOM)
    require(bom.get("bomFormat") == "CycloneDX", "Expected CycloneDX")
    require(re.fullmatch(r"1\.[0-9]+", str(bom.get("specVersion", ""))), "Invalid CycloneDX version")
    require(type(bom.get("version")) is int and bom["version"] >= 1, "Invalid BOM revision")
    require(isinstance(bom.get("metadata", {}).get("component"), dict), "Missing root component")
    require(isinstance(bom.get("components"), list) and bool(bom["components"]), "Missing SBOM components")
    require(all(isinstance(c, dict) and isinstance(c.get("name"), str) and c["name"] for c in bom["components"]), "Malformed SBOM component")
    return {"digest": digest(path), "format": "CycloneDX", "specVersion": bom["specVersion"], "componentCount": len(bom["components"])}


def bind(evidence_path, sbom_path):
    evidence = load(evidence_path, 16384)
    require(evidence.get("schemaVersion") == 1, "Unknown evidence schema")
    require(evidence.get("component") in COMPONENTS, "Unknown component")
    require(evidence.get("platform") in ["linux/" + a for a in ARCHITECTURES], "Unknown platform")
    require(re.fullmatch(r"[0-9a-f]{40}", evidence.get("revision", "")), "Invalid revision")
    require(isinstance(evidence.get("version"), str) and bool(evidence["version"]), "Invalid version")
    require(valid_digest(evidence.get("manifest")), "Invalid manifest")
    return {"schemaVersion": 1, "component": evidence["component"], "platform": evidence["platform"],
            "revision": evidence["revision"], "version": evidence["version"],
            "manifest": evidence["manifest"], "sbom": sbom_metadata(sbom_path)}


def collect(plan_path, artifacts, revision, version, run_id, attempt):
    require(re.fullmatch(r"[0-9a-f]{40}", revision), "Invalid revision")
    require(re.fullmatch(r"[1-9][0-9]*", run_id) and re.fullmatch(r"[1-9][0-9]*", attempt), "Invalid run")
    plan = load(plan_path, 65536)
    require(plan.get("schemaVersion") == 1 and plan.get("revision") == revision and plan.get("version") == version and plan.get("runId") == run_id and plan.get("attempt") == attempt, "Plan identity mismatch")
    images = plan["images"]
    require(isinstance(images, list) and len(images) == 6 and {i["component"] for i in images} == set(COMPONENTS), "Incomplete or duplicate images")
    expected = {f"sbom-{c}-{a}-{revision}-{attempt}" for c in COMPONENTS for a in ARCHITECTURES}
    require(artifacts.is_dir() and not artifacts.is_symlink() and {p.name for p in artifacts.iterdir()} == expected, "Incomplete or mixed SBOM set")
    records = []
    for image in sorted(images, key=lambda i: i["component"]):
        component = image["component"]
        require(image["proposedRepository"] == "ghcr.io/vibress/" + component and valid_digest(image["index"]), "Invalid image destination or index")
        manifests = image["manifests"]
        require(len(manifests) == 2 and {m["platform"]["architecture"] for m in manifests} == set(ARCHITECTURES), "Incomplete or duplicate platforms")
        for descriptor in sorted(manifests, key=lambda m: m["platform"]["architecture"]):
            arch = descriptor["platform"]["architecture"]
            require(descriptor["platform"]["os"] == "linux" and valid_digest(descriptor["digest"]), "Invalid platform descriptor")
            folder = artifacts / f"sbom-{component}-{arch}-{revision}-{attempt}"
            require(folder.is_dir() and not folder.is_symlink() and {p.name for p in folder.iterdir()} == {"sbom.cdx.json", "binding.json"}, "Unexpected SBOM artifact files")
            record = load(folder / "binding.json", 16384)
            expected_record = {"schemaVersion": 1, "component": component, "platform": "linux/" + arch, "revision": revision, "version": version, "manifest": descriptor["digest"], "sbom": sbom_metadata(folder / "sbom.cdx.json")}
            require(record == expected_record, "SBOM binding mismatch")
            records.append(record)
    return {"schemaVersion": 1, "kind": "unsigned-candidate-supply-chain-evidence", "repository": "vibress/vibress", "revision": revision, "version": version, "runId": run_id, "attempt": attempt, "promotionPlan": digest(plan_path), "platformEvidence": records}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    bind_parser = sub.add_parser("bind")
    for name in ("evidence", "sbom", "output"):
        bind_parser.add_argument(name, type=Path)
    collect_parser = sub.add_parser("collect")
    for name in ("plan", "artifacts", "output"):
        collect_parser.add_argument(name, type=Path)
    for name in ("revision", "version", "run_id", "attempt"):
        collect_parser.add_argument(name)
    args = parser.parse_args()
    try:
        if args.command == "bind":
            result = bind(args.evidence, args.sbom)
        else:
            result = collect(args.plan, args.artifacts, args.revision, args.version, args.run_id, args.attempt)
        write(args.output, result)
    except (ValueError, OSError, KeyError, TypeError, AttributeError) as exc:
        parser.exit(1, "Supply chain evidence failed: " + str(exc) + "\n")


if __name__ == "__main__":
    main()
