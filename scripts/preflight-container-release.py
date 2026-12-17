#!/usr/bin/env python3
"""Read-only GHCR publication preflight; never uploads or signs an image."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import urllib.error
import urllib.request

spec = importlib.util.spec_from_file_location("verify_release", Path(__file__).with_name("verify-container-release.py"))
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)
ROOT = Path(__file__).resolve().parents[1]
MAX_RESPONSE = 1024 * 1024
ACCEPT = ", ".join((release.INDEX, release.MANIFEST,
                    "application/vnd.docker.distribution.manifest.list.v2+json",
                    "application/vnd.docker.distribution.manifest.v2+json"))


def run_checked(args, root):
    return subprocess.run(args, cwd=root, check=True, capture_output=True,
                          text=True, timeout=120, stdin=subprocess.DEVNULL).stdout.strip()


def check_authorization(root, revision, version):
    release.require(run_checked(["git", "rev-parse", "HEAD"], root) == revision, "Checkout revision mismatch")
    release.require(not run_checked(["git", "status", "--porcelain", "--untracked-files=all"], root), "Dirty release checkout")
    release.require(run_checked(["git", "rev-parse", "--verify", "refs/tags/v" + version + "^{commit}"], root) == revision, "Release tag mismatch")
    package = json.loads((root / "package.json").read_text())
    release.require(package["version"] == version, "Root package version mismatch")
    result = json.loads(run_checked(["node", "scripts/evaluate-release-gates.mjs", "--require-go"], root))
    release.require(result.get("evaluationMode") == "AUTHORITATIVE_FAIL_CLOSED_GATE_EVALUATOR" and result.get("finalPosture") == "GO" and result.get("authorizationStatus") == "AUTHORIZED", "Canonical authorization not satisfied")
    candidate = result["candidate"]
    release.require(candidate["sha"] == revision and candidate["dirty"] is False and not result["ledgerErrors"], "Stale or invalid release evidence")
    release.require(candidate["tree"] == run_checked(["git", "rev-parse", "HEAD^{tree}"], root), "Candidate tree mismatch")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def ghcr_get(component, suffix, token):
    """Fixed HTTPS origin, no redirects/proxy, no token in command lines or logs."""
    release.require(component in release.COMPONENTS, "Unknown component")
    release.require(suffix == "tags/list?n=1" or re.fullmatch(r"manifests/v[0-9A-Za-z.-]{1,127}", suffix), "Invalid registry path")
    release.require(isinstance(token, str) and 0 < len(token) <= 16384 and re.fullmatch(r"[A-Za-z0-9._~+/=-]+", token), "Missing or malformed scoped registry bearer")
    req = urllib.request.Request("https://ghcr.io/v2/vibress/" + component + "/" + suffix,
                                 headers={"Authorization": "Bearer " + token, "Accept": ACCEPT}, method="GET")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    try:
        response = opener.open(req, timeout=30)
    except urllib.error.HTTPError as exc:
        response = exc
    with response:
        data = response.read(MAX_RESPONSE + 1)
        release.require(len(data) <= MAX_RESPONSE, "Registry response too large")
        return response.code, data


def require_unused_version(version, token, get=ghcr_get):
    # A missing/hidden repository is not proof of availability. Initial package
    # provisioning and permission checks require separate operator authorization.
    for component in release.COMPONENTS:
        status, body = get(component, "tags/list?n=1", token)
        release.require(status == 200, "Registry repository access not established: " + component)
        listing = json.loads(body)
        release.require(listing.get("name") == "vibress/" + component and "tags" in listing and (listing["tags"] is None or isinstance(listing["tags"], list)), "Unexpected repository listing: " + component)
        status, body = get(component, "manifests/v" + version, token)
        if status == 200:
            raise ValueError("Version already exists; explicit reconciliation required: " + component)
        release.require(status == 404, "Registry availability indeterminate: " + component)
        errors = json.loads(body).get("errors")
        release.require(isinstance(errors, list) and len(errors) == 1 and errors[0].get("code") == "MANIFEST_UNKNOWN", "Registry absence not established: " + component)


def preflight(plan, pin, revision, version, root=ROOT):
    release.require(len("v" + version) <= 128, "Registry tag exceeds limit")
    targets = release.release_targets(plan, pin, revision, version)
    check_authorization(root, revision, version)
    token = os.environ.get("GHCR_READ_TOKEN", "")
    release.require(bool(token), "Scoped GHCR read bearer required")
    require_unused_version(version, token)
    return targets


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("plan", type=Path)
    parser.add_argument("--expected-plan-digest", required=True)
    parser.add_argument("--revision", required=True)
    parser.add_argument("--version", required=True)
    args = parser.parse_args()
    try:
        targets = preflight(args.plan, args.expected_plan_digest, args.revision, args.version)
    except (ValueError, OSError, KeyError, TypeError, AttributeError, subprocess.SubprocessError):
        # Do not print response bodies, environment values or subprocess stderr.
        parser.exit(1, "Container publication preflight blocked. Check trusted plan, canonical approval, tag and registry access.\n")
    print(f"Read-only preflight passed for six version destinations and {len(targets)} digest targets.")
    print("Not an atomic reservation or permission to publish. No images were uploaded.")


if __name__ == "__main__":
    main()
