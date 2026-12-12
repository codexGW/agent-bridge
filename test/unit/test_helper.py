import json
import os
import runpy
import tempfile
from unittest import mock
import subprocess
import sys
import unittest
from pathlib import Path

HELPER = Path(__file__).resolve().parents[2] / "host/desktop/helper.py"
sys.path.insert(0, str(HELPER.parent))
import x11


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

    def test_isolated_imports_and_role_dispatch(self):
        with tempfile.TemporaryDirectory() as root:
            for role, forbidden, own in [
                ("atspi", ["resync", "bind", "unbind", "pointer"], {"op": "list"}),
                ("x11", ["list", "answer", "focusField", "fieldFocused"], {"op": "resync"}),
            ]:
                with self.subTest(role=role):
                    requests = [{"op": op} for op in forbidden] + [own]
                    result = subprocess.run(
                        [sys.executable, "-I", HELPER, "--role", role, "--parent", str(os.getpid())],
                        input="".join(json.dumps(dict(req, id=i)) + "\n" for i, req in enumerate(requests)),
                        env={"HOME": root, "XDG_RUNTIME_DIR": root},
                        cwd=root,
                        capture_output=True, text=True, check=True, timeout=5,
                    )
                    replies = list(map(json.loads, result.stdout.splitlines()))
                    self.assertEqual([r["id"] for r in replies], list(range(len(requests))))
                    self.assertEqual([r["code"] for r in replies[:-1]], ["BAD_REQUEST"] * len(forbidden))
                    if role == "x11":
                        self.assertEqual(replies[-1]["code"], "NO_KEYS")
                    else:
                        # Missing pid or missing bindings, without contacting a real bus.
                        self.assertIn(replies[-1]["code"], ("BAD_REQUEST", "UNAVAILABLE"))

    def test_missing_gi_does_not_disable_x11(self):
        with mock.patch.dict(sys.modules, {"gi": None}):
            atspi = runpy.run_path(str(HELPER.with_name("atspi.py")))
            self.assertEqual(atspi["handle"]({"op": "list", "pid": 1})["code"], "UNAVAILABLE")
            with mock.patch.object(x11, "on_display", return_value="free"):
                self.assertEqual(x11.handle({"op": "resync"}), {"ok": True, "grab": "free"})

    def test_pointer_restores_error_handler(self):
        for failure in (None, "send", "sync"):
            with self.subTest(failure=failure):
                lib = mock.Mock()
                previous = object()
                lib.XSetErrorHandler.return_value = previous
                if failure == "sync":
                    lib.XSync.side_effect = RuntimeError("sync")
                with mock.patch.object(x11, "send_pointer", return_value={}) as send:
                    if failure == "send":
                        send.side_effect = RuntimeError("send")
                    req = {"wid": 12, "action": "hover"}
                    if failure:
                        with self.assertRaisesRegex(RuntimeError, failure):
                            x11.pointer(lib, 1, req)
                    else:
                        self.assertEqual(x11.pointer(lib, 1, req), {})
                self.assertEqual(lib.XSetErrorHandler.call_count, 2)
                lib.XSetErrorHandler.assert_called_with(previous)
                lib.XSync.assert_called_once_with(1, 0)

    def test_reclaim_interrupted_binding_preserves_reassigned_key(self):
        with tempfile.TemporaryDirectory() as root, mock.patch.object(x11, "BOUND", {}), mock.patch.object(x11, "journal", None):
            file = Path(root) / "bindings.json"
            layout = {20: 0, 21: 0}
            lib = mock.Mock()

            def keycodes(display, lo, hi):
                lo._obj.value, hi._obj.value = 20, 21

            def mapping(display, start, n, width):
                width._obj.value = 1
                return [layout[i] for i in range(start, start+n)]

            def change(display, code, width, values, n):
                # Crash at this point must already be recoverable.
                self.assertIn(str(code), json.loads(file.read_text()))
                layout[code] = values[0]

            lib.XDisplayKeycodes.side_effect = keycodes
            lib.XGetKeyboardMapping.side_effect = mapping
            lib.XStringToKeysym.side_effect = [1001, 1002]
            lib.XKeysymToKeycode.return_value = 0
            lib.XChangeKeyboardMapping.side_effect = change
            x11.reclaim(file)
            codes = x11.bind(lib, 1, ["U03E9", "U03EA"])
            self.assertEqual(codes, [21, 20])
            self.assertEqual(json.loads(file.read_text()), {"21": 1001, "20": 1002})
            x11.BOUND.clear()  # new process after SIGKILL
            layout[20] = 99
            with mock.patch.object(x11, "xlib", return_value=lib):
                x11.reclaim(file)
            self.assertEqual(layout, {20: 99, 21: 0})
            self.assertFalse(file.exists())
            self.assertEqual(x11.BOUND, {})
