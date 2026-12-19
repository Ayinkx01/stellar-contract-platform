#!/usr/bin/env python3
"""Tests for the observatory action job summary renderer."""

import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import summary  # noqa: E402


class SummaryTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tempdir.cleanup)

    def write_report(self, name, document):
        path = os.path.join(self.tempdir.name, name)
        with open(path, "w", encoding="utf-8") as handle:
            json.dump(document, handle)
        return path

    def test_escapes_markdown_table_cells_and_control_characters(self):
        report = self.write_report(
            "inspect.json",
            {
                "kind": "inspect",
                "data": {
                    "audit": {
                        "status": "WARN",
                        "findings": [
                            {
                                "severity": "WARN",
                                "id": "a|b",
                                "path": "fn::x",
                                "message": "line one | two\nline three\\four",
                            }
                        ],
                    }
                },
            },
        )
        output = summary.render("inspect", 0, report)
        self.assertIn("| WARN | a\\|b | fn::x | line one \\| two line three\\\\four |", output)
        self.assertNotIn("line one | two", output)
        self.assertNotIn("two\nline three", output)

    def test_truncates_findings_and_points_to_full_log(self):
        findings = [
            {"severity": "WARN", "id": f"rule-{i}", "path": f"p{i}", "message": f"msg-{i}"}
            for i in range(25)
        ]
        report = self.write_report(
            "inspect.json",
            {"kind": "inspect", "data": {"audit": {"status": "WARN", "findings": findings}}},
        )
        output = summary.render("inspect", 0, report)
        self.assertIn("rule-0", output)
        self.assertIn("rule-9", output)
        self.assertNotIn("rule-10", output)
        self.assertIn("Showing the first 10 of 25 items", output)
        self.assertIn("full step log", output)

    def test_truncates_long_cells_deterministically(self):
        long_message = "x" * 500
        report = self.write_report(
            "inspect.json",
            {
                "kind": "inspect",
                "data": {
                    "audit": {
                        "status": "WARN",
                        "findings": [
                            {"severity": "WARN", "id": "rule", "path": "p", "message": long_message}
                        ],
                    }
                },
            },
        )
        first = summary.render("inspect", 0, report)
        second = summary.render("inspect", 0, report)
        self.assertEqual(first, second)
        self.assertNotIn(long_message, first)
        self.assertIn("x" * 100, first)
        self.assertTrue(all(len(line) < 400 for line in first.splitlines()))

    def test_error_report_never_dumps_message_or_secrets(self):
        report = self.write_report(
            "error.json",
            {
                "kind": "error",
                "code": "bad|request",
                "message": "token=super-secret-value at /home/user/private",
            },
        )
        output = summary.render("inspect", 2, report)
        self.assertIn("Error code: `bad\\|request`", output)
        self.assertNotIn("super-secret-value", output)
        self.assertNotIn("/home/user/private", output)

    def test_missing_and_malformed_reports_stay_bounded(self):
        missing = summary.render("diff", 1, os.path.join(self.tempdir.name, "missing.json"))
        self.assertIn("failed", missing)
        self.assertIn("Report unavailable", missing)

        malformed_path = os.path.join(self.tempdir.name, "malformed.json")
        with open(malformed_path, "w", encoding="utf-8") as handle:
            handle.write("{not json")
        malformed = summary.render("diff", 1, malformed_path)
        self.assertIn("Report unreadable", malformed)
        self.assertNotIn("{not json", malformed)

    def test_diff_and_compat_summaries_use_exit_code_status(self):
        diff_report = self.write_report(
            "diff.json",
            {
                "kind": "diff",
                "data": {
                    "summary": {"total": 1, "breaking": 1, "non_breaking": 0, "informational": 0},
                    "changes": [
                        {
                            "severity": "breaking",
                            "kind": "function_removed",
                            "path": "function::a|b",
                            "detail": "removed",
                        }
                    ],
                },
            },
        )
        diff_output = summary.render("diff", 0, diff_report)
        self.assertIn("| Result | Exit code | Report |", diff_output)
        self.assertIn("| passed | 0 | diff.json |", diff_output)
        self.assertIn("function::a\\|b", diff_output)
        self.assertIn("Changes: total 1 (breaking 1, non-breaking 0, informational 0).", diff_output)

        compat_report = self.write_report(
            "compat.json",
            {
                "kind": "compat",
                "data": {
                    "status": "incompatible",
                    "reasons": [
                        {"breaking": True, "path": "function::x", "message": "removed | bad"}
                    ],
                },
            },
        )
        compat_output = summary.render("compat", 6, compat_report)
        self.assertIn("| failed | 6 | compat.json |", compat_output)
        self.assertIn("Compatibility status: `incompatible`.", compat_output)
        self.assertIn("| yes | function::x | removed \\| bad |", compat_output)


if __name__ == "__main__":
    unittest.main()
