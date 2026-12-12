import subprocess
import sys
import unittest
from pathlib import Path

HELPER = Path(__file__).resolve().parents[2] / "host/desktop/helper.py"


class HelperTests(unittest.TestCase):
    def test_invalid_role(self):
        result = subprocess.run(
            [sys.executable, HELPER, "--role", "unknown"],
            capture_output=True,
            text=True,
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("--role", result.stderr)

    def test_roles_with_parent(self):
        for role in ("atspi", "x11"):
            with self.subTest(role=role):
                subprocess.run(
                    [sys.executable, HELPER, "--role", role, "--parent", "123"],
                    capture_output=True,
                    check=True,
                )
