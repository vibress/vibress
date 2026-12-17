#!/usr/bin/env python3
import importlib.util
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("preflight", Path(__file__).with_name("preflight-container-release.py"))
preflight = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preflight)
REV = "a" * 40
TREE = "b" * 40
VERSION = "1.2.0"


class PreflightTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "package.json").write_text(json.dumps({"version": VERSION}))
        self.result = {"evaluationMode": "AUTHORITATIVE_FAIL_CLOSED_GATE_EVALUATOR",
                       "finalPosture": "GO", "authorizationStatus": "AUTHORIZED",
                       "candidate": {"sha": REV, "tree": TREE, "dirty": False}, "ledgerErrors": []}

    def command(self, args, root):
        self.assertEqual(root, self.root)
        commands = {
            ("git", "rev-parse", "HEAD"): REV,
            ("git", "status", "--porcelain", "--untracked-files=all"): "",
            ("git", "rev-parse", "--verify", "refs/tags/v1.2.0^{commit}"): REV,
            ("git", "rev-parse", "HEAD^{tree}"): TREE,
            ("node", "scripts/evaluate-release-gates.mjs", "--require-go"): json.dumps(self.result),
        }
        return commands[tuple(args)]

    def check(self):
        with patch.object(preflight, "run_checked", side_effect=self.command):
            preflight.check_authorization(self.root, REV, VERSION)

    def response(self, component, suffix, token):
        self.assertEqual(token, "fixture-token")
        if suffix == "tags/list?n=1":
            return 200, json.dumps({"name": "vibress/" + component, "tags": []}).encode()
        self.assertEqual(suffix, "manifests/v1.2.0")
        return 404, b'{"errors":[{"code":"MANIFEST_UNKNOWN"}]}'

    def test_canonical_gate(self):
        self.check()

    def test_no_go(self):
        self.result["finalPosture"] = "PRODUCTION_NO_GO"
        with self.assertRaises(ValueError):
            self.check()

    def test_stale_authorization(self):
        self.result["candidate"]["sha"] = "c" * 40
        with self.assertRaises(ValueError):
            self.check()

    def test_dirty_authorization(self):
        self.result["candidate"]["dirty"] = True
        with self.assertRaises(ValueError):
            self.check()

    def test_tree_mismatch(self):
        self.result["candidate"]["tree"] = "c" * 40
        with self.assertRaises(ValueError):
            self.check()

    def test_gate_process_failure(self):
        with patch.object(preflight, "run_checked", side_effect=subprocess.CalledProcessError(1, "node")):
            with self.assertRaises(subprocess.CalledProcessError):
                preflight.check_authorization(self.root, REV, VERSION)

    def test_wrong_package_version(self):
        (self.root / "package.json").write_text('{"version":"2.0.0"}')
        with self.assertRaises(ValueError):
            self.check()

    def test_all_six_destinations(self):
        calls = []
        def get(component, suffix, token):
            calls.append((component, suffix))
            return self.response(component, suffix, token)
        preflight.require_unused_version(VERSION, "fixture-token", get)
        self.assertEqual(len(calls), 12)
        self.assertEqual({c for c, _ in calls}, set(preflight.release.COMPONENTS))

    def reject_response(self, status, body, path="manifests/v1.2.0"):
        def get(component, suffix, token):
            return (status, body) if suffix == path else self.response(component, suffix, token)
        with self.assertRaises(ValueError):
            preflight.require_unused_version(VERSION, "fixture-token", get)

    def test_existing_version(self):
        self.reject_response(200, b"{}")

    def test_unknown_repository(self):
        self.reject_response(404, b'{"errors":[{"code":"NAME_UNKNOWN"}]}')

    def test_hidden_repository(self):
        self.reject_response(404, b'{"errors":[{"code":"MANIFEST_UNKNOWN"}]}', "tags/list?n=1")

    def test_auth_failure(self):
        self.reject_response(401, b"{}")

    def test_rate_limited(self):
        self.reject_response(429, b"{}")

    def test_registry_failure(self):
        self.reject_response(503, b"{}")

    def test_ambiguous_missing_response(self):
        self.reject_response(404, b'{"errors":[{"code":"MANIFEST_UNKNOWN"},{"code":"DENIED"}]}')

    def test_unexpected_origin_rejected_before_network(self):
        with self.assertRaises(ValueError):
            preflight.ghcr_get("../other", "tags/list?n=1", "fixture-token")

    def test_redirect_path_rejected_before_network(self):
        with self.assertRaises(ValueError):
            preflight.ghcr_get("api", "https://example.invalid/", "fixture-token")


if __name__ == "__main__":
    unittest.main()
