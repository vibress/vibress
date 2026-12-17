#!/usr/bin/env python3
"""Reconcile Trivy OCI CycloneDX SBOMs with verified JS bundle attribution (#243)."""
import argparse
import base64
import binascii
import copy
import json
from pathlib import Path
import re
import uuid

COMPONENTS_REQUIRING_JS = ("api", "worker", "web", "admin", "portal")
ALL_COMPONENTS = COMPONENTS_REQUIRING_JS + ("gateway",)

API_OUTPUTS = {
    "apps/api/dist/main.js",
    "apps/api/dist/migrate.js",
    "apps/api/dist/plugins-admit.js",
    "apps/api/dist/plugins-preflight.js",
    "apps/api/dist/tier2-sandbox-worker.js",
}
WORKER_OUTPUTS = {
    "apps/worker/dist/main.js",
    "apps/worker/dist/plugins-admit.js",
    "apps/worker/dist/tier2-sandbox-worker.js",
}


def require(condition, message):
    if not condition:
        raise ValueError(f"SBOM reconciliation failed: {message}")


def sri_sha512_to_hex(sri):
    if not isinstance(sri, str) or not sri.startswith("sha512-"):
        return None
    try:
        raw = base64.b64decode(sri[7:], validate=True)
        return raw.hex()
    except (binascii.Error, ValueError):
        return None


def validate_cyclonedx(bom):
    require(isinstance(bom, dict), "BOM must be an object")
    require(bom.get("bomFormat") == "CycloneDX", "Expected bomFormat=CycloneDX")
    require(re.fullmatch(r"1\.[4-7]", str(bom.get("specVersion", ""))), "Unsupported CycloneDX specVersion")
    require(type(bom.get("version")) is int and bom["version"] >= 1, "Invalid BOM version")
    meta = bom.get("metadata")
    require(isinstance(meta, dict) and isinstance(meta.get("component"), dict), "Missing metadata.component")
    comps = bom.get("components")
    require(isinstance(comps, list) and len(comps) > 0, "Missing or empty components")
    seen_refs = set()
    for comp in comps:
        require(isinstance(comp, dict) and isinstance(comp.get("name"), str) and comp["name"], "Malformed component")
        ref = comp.get("bom-ref")
        if ref is not None:
            require(isinstance(ref, str) and ref not in seen_refs, f"Duplicate bom-ref: {ref}")
            seen_refs.add(ref)
            if ref.startswith("vibress:"):
                require("node_modules" not in json.dumps(comp), "Raw node_modules path leaked into Vibress SBOM component")


def add_or_merge_component(existing_by_ref, new_comp):
    ref = new_comp["bom-ref"]
    if ref in existing_by_ref:
        return existing_by_ref[ref]
    existing_by_ref[ref] = new_comp
    return new_comp


def build_js_component(pkg, attribution_source):
    name = pkg["name"]
    version = pkg["version"]
    kind = pkg.get("kind", "npm")
    instance = pkg.get("instance", "")
    short_instance = instance.split(":")[-1][:12] if instance else ""
    if kind == "vendored":
        parent = pkg.get("parent", "unknown")
        bom_ref = f"vibress:vendored:{parent}:{name}@{version}"
    elif short_instance:
        bom_ref = f"vibress:{kind}:{name}@{version}:{short_instance}"
    else:
        bom_ref = f"vibress:{kind}:{name}@{version}"

    comp = {
        "bom-ref": bom_ref,
        "type": "application" if kind == "workspace" else "library",
        "name": name,
        "version": version,
        "properties": [
            {"name": "vibress:attribution:source", "value": attribution_source},
            {"name": "vibress:attribution:kind", "value": kind},
        ],
    }
    if pkg.get("purl"):
        comp["purl"] = pkg["purl"]
    if pkg.get("license") and pkg["license"] != "UNKNOWN":
        comp["licenses"] = [{"license": {"id": pkg["license"]}}]
    hex_hash = sri_sha512_to_hex(pkg.get("declaredIntegrity"))
    if hex_hash:
        comp["hashes"] = [{"alg": "SHA-512", "content": hex_hash}]
    if pkg.get("bytesInOutput") is not None:
        comp["properties"].append({"name": "vibress:attribution:bytesInOutput", "value": str(pkg["bytesInOutput"])})
    if pkg.get("renderedBytes") is not None:
        comp["properties"].append({"name": "vibress:attribution:renderedBytes", "value": str(pkg["renderedBytes"])})
    if pkg.get("parent"):
        comp["properties"].append({"name": "vibress:attribution:parent", "value": pkg["parent"]})
    return comp


def reconcile(base_bom, component, inventory):
    require(component in ALL_COMPONENTS, f"Unknown component: {component}")
    validate_cyclonedx(base_bom)
    bom = copy.deepcopy(base_bom)
    if str(bom.get("specVersion", "")) not in ("1.6", "1.7"):
        bom["specVersion"] = "1.6"
    if not bom.get("serialNumber"):
        bom["serialNumber"] = f"urn:uuid:{uuid.uuid4()}"

    if component == "gateway":
        validate_cyclonedx(bom)
        return bom

    require(isinstance(inventory, dict), f"Missing JS bundle inventory for {component}")
    require(inventory.get("schemaVersion") == 2, "Unsupported inventory schemaVersion")
    require(isinstance(inventory.get("lockfileDigest"), str) and inventory["lockfileDigest"].startswith("sha256:"), "Missing lockfileDigest")

    existing_by_ref = {}
    for idx, comp in enumerate(bom["components"]):
        ref = comp.get("bom-ref") or f"trivy:{idx}:{comp.get('purl') or comp['name']}"
        comp["bom-ref"] = ref
        existing_by_ref[ref] = comp

    added_refs = []
    kind = inventory.get("kind")

    if kind == "unsigned-server-bundle-attribution":
        require(component in ("api", "worker"), f"Server inventory cannot be used for {component}")
        allowed_paths = API_OUTPUTS if component == "api" else WORKER_OUTPUTS
        selected = [o for o in inventory.get("outputs", []) if o.get("path") in allowed_paths]
        require(
            len(selected) == len(allowed_paths) and {o.get("path") for o in selected} == allowed_paths,
            f"Incomplete server outputs for {component}",
        )
        for out in selected:
            for pkg in out.get("packages", []):
                comp = build_js_component(pkg, "esbuild-metafile")
                add_or_merge_component(existing_by_ref, comp)
                added_refs.append(comp["bom-ref"])
    elif kind == "unsigned-spa-bundle-attribution":
        require(component in ("admin", "portal") and inventory.get("app") == component, f"SPA inventory app mismatch for {component}")
        outputs = inventory.get("outputs", [])
        require(len(outputs) > 0, f"Empty SPA outputs for {component}")
        for out in outputs:
            for pkg in out.get("packages", []):
                comp = build_js_component(pkg, "vite-rolldown")
                add_or_merge_component(existing_by_ref, comp)
                added_refs.append(comp["bom-ref"])
    elif kind == "unsigned-next-bundle-attribution":
        require(component == "web" and inventory.get("app") == "web", f"Next inventory cannot be used for {component}")
        for pkg in inventory.get("packages", []):
            comp = build_js_component(pkg, "next-standalone")
            add_or_merge_component(existing_by_ref, comp)
            added_refs.append(comp["bom-ref"])
        for pkg in inventory.get("vendoredPackages", []):
            comp = build_js_component(pkg, "next-vendored")
            add_or_merge_component(existing_by_ref, comp)
            added_refs.append(comp["bom-ref"])
    else:
        raise ValueError(f"SBOM reconciliation failed: unsupported inventory kind: {kind}")

    require(len(added_refs) > 0, f"No JS components attributed for {component}")

    bom["components"] = sorted(existing_by_ref.values(), key=lambda c: (c.get("name", ""), c.get("version", ""), c["bom-ref"]))
    meta_props = bom.setdefault("metadata", {}).setdefault("properties", [])
    meta_props.append({"name": "vibress:lockfile:digest", "value": inventory["lockfileDigest"]})
    meta_props.append({"name": "vibress:component", "value": component})

    root_ref = bom["metadata"]["component"].get("bom-ref") or f"vibress:image:{component}"
    bom["metadata"]["component"]["bom-ref"] = root_ref
    deps = bom.setdefault("dependencies", [])
    root_dep = next((d for d in deps if d.get("ref") == root_ref), None)
    if root_dep is None:
        root_dep = {"ref": root_ref, "dependsOn": []}
        deps.append(root_dep)
    root_dep["dependsOn"] = sorted(set(root_dep.get("dependsOn", [])) | set(added_refs))

    validate_cyclonedx(bom)
    return bom


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-sbom", type=Path, required=True)
    parser.add_argument("--component", choices=ALL_COMPONENTS, required=True)
    parser.add_argument("--inventory", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()

    try:
        base_bom = json.loads(args.base_sbom.read_bytes())
        inventory = json.loads(args.inventory.read_bytes()) if args.inventory else None
        reconciled = reconcile(base_bom, args.component, inventory)
        with args.output.open("x", encoding="utf-8") as stream:
            json.dump(reconciled, stream, indent=2)
            stream.write("\n")
    except (ValueError, OSError, KeyError, TypeError) as exc:
        parser.exit(1, f"{exc}\n")


if __name__ == "__main__":
    main()
