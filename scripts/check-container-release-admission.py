#!/usr/bin/env python3
"""Read-only release workflow admission. Never publishes or authorizes a release."""
import importlib.util
import os
from pathlib import Path
import re
import subprocess
import sys

spec = importlib.util.spec_from_file_location("preflight", Path(__file__).with_name("preflight-container-release.py"))
preflight = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preflight)

REPO = "vibress/vibress"
WORKFLOW_PATH = ".github/workflows/container-release.yml"
VERSION = r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?"


def check_context(env):
    require = preflight.release.require
    require(env.get("GITHUB_ACTIONS") == "true", "Not a GitHub Actions run")
    require(env.get("GITHUB_REPOSITORY") == REPO and env.get("GITHUB_SERVER_URL") == "https://github.com", "Unexpected repository")
    require(env.get("GITHUB_EVENT_NAME") == "workflow_dispatch", "Only an explicit manual release admission is supported")
    ref = env.get("GITHUB_REF", "")
    require(env.get("GITHUB_REF_TYPE") == "tag" and re.fullmatch(r"refs/tags/v" + VERSION, ref), "Expected a release version tag")
    version = ref.removeprefix("refs/tags/v")
    require(len("v" + version) <= 128, "Registry tag exceeds limit")
    require(env.get("GITHUB_REF_PROTECTED") == "true", "Release ref is not reported protected")
    revision = env.get("GITHUB_SHA", "")
    require(re.fullmatch(r"[0-9a-f]{40}", revision), "Invalid source revision")
    require(env.get("GITHUB_WORKFLOW_REF") == REPO + "/" + WORKFLOW_PATH + "@" + ref, "Unexpected workflow ref")
    require(env.get("GITHUB_WORKFLOW_SHA") == revision, "Workflow source revision mismatch")
    return revision, version


def admit(env, root=preflight.ROOT):
    revision, version = check_context(env)
    # Reuse the canonical evaluator, exact tag, package version, clean tree and
    # candidate/tree checks. Never accept an approval flag from workflow inputs.
    preflight.check_authorization(root, revision, version)
    return revision, version


def main():
    try:
        revision, version = admit(os.environ)
    except (ValueError, OSError, KeyError, TypeError, AttributeError, subprocess.SubprocessError):
        print("Container release admission blocked by context or canonical authorization.", file=sys.stderr)
        return 1
    print("Read-only source admission passed for v" + version + " at " + revision + ".")
    print("No images uploaded; environment, registry, artifact and signature checks remain mandatory.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
