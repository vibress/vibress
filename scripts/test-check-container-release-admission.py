#!/usr/bin/env python3
import importlib.util
from pathlib import Path
import subprocess
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("admission", Path(__file__).with_name("check-container-release-admission.py"))
admission = importlib.util.module_from_spec(spec)
spec.loader.exec_module(admission)

REV = "a" * 40
REF = "refs/tags/v1.2.0-beta.3"


class AdmissionTests(unittest.TestCase):
    def setUp(self):
        self.env = {
            "GITHUB_ACTIONS": "true", "GITHUB_REPOSITORY": "vibress/vibress",
            "GITHUB_SERVER_URL": "https://github.com", "GITHUB_EVENT_NAME": "workflow_dispatch",
            "GITHUB_REF": REF, "GITHUB_REF_TYPE": "tag", "GITHUB_REF_PROTECTED": "true",
            "GITHUB_SHA": REV, "GITHUB_WORKFLOW_SHA": REV,
            "GITHUB_WORKFLOW_REF": "vibress/vibress/.github/workflows/container-release.yml@" + REF,
        }

    def rejects(self, **changes):
        self.env.update(changes)
        with patch.object(admission.preflight, "check_authorization") as gate:
            with self.assertRaises(ValueError):
                admission.admit(self.env)
            gate.assert_not_called()

    def test_context_and_canonical_gate(self):
        with patch.object(admission.preflight, "check_authorization") as gate:
            self.assertEqual(admission.admit(self.env), (REV, "1.2.0-beta.3"))
            gate.assert_called_once_with(admission.preflight.ROOT, REV, "1.2.0-beta.3")

    def test_no_local_execution(self):
        self.rejects(GITHUB_ACTIONS="false")

    def test_wrong_repository(self):
        self.rejects(GITHUB_REPOSITORY="other/vibress")

    def test_wrong_server(self):
        self.rejects(GITHUB_SERVER_URL="https://example.invalid")

    def test_pr_event(self):
        self.rejects(GITHUB_EVENT_NAME="pull_request")

    def test_automatic_tag_event(self):
        self.rejects(GITHUB_EVENT_NAME="push")

    def test_branch(self):
        self.rejects(GITHUB_REF="refs/heads/main", GITHUB_REF_TYPE="branch")

    def test_unprotected_tag(self):
        self.rejects(GITHUB_REF_PROTECTED="false")

    def test_missing_protection_context(self):
        self.env.pop("GITHUB_REF_PROTECTED")
        self.rejects()

    def test_bad_version(self):
        self.rejects(GITHUB_REF="refs/tags/latest")

    def test_invalid_revision(self):
        self.rejects(GITHUB_SHA="HEAD")

    def test_workflow_ref_mismatch(self):
        self.rejects(GITHUB_WORKFLOW_REF="vibress/vibress/.github/workflows/other.yml@" + REF)

    def test_workflow_sha_mismatch(self):
        self.rejects(GITHUB_WORKFLOW_SHA="b" * 40)

    def test_gate_failure_propagates(self):
        with patch.object(admission.preflight, "check_authorization", side_effect=subprocess.CalledProcessError(1, "node")):
            with self.assertRaises(subprocess.CalledProcessError):
                admission.admit(self.env)

    def test_input_cannot_override_authorization(self):
        self.env["INPUT_APPROVED"] = "true"
        with patch.object(admission.preflight, "check_authorization", side_effect=ValueError("NO-GO")):
            with self.assertRaises(ValueError):
                admission.admit(self.env)


if __name__ == "__main__":
    unittest.main()
