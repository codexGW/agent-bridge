import io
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
                ("atspi", ["resync", "bind", "unbind", "pointer", "key", "type"], {"op": "list"}),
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

    def test_reclaim_discards_corrupt_journal_before_touching_display(self):
        corrupt = [
            '{"20":',
            '[]',
            '{"bad": 1}',
            '{"20": 1, "21": "2"}',
            '{"20": true}',
            '{"20": 1.5}',
            '{"5": 97}',
            '{"300": 97}',
            '{"20": 0}',
        ]
        with tempfile.TemporaryDirectory() as root, mock.patch.object(x11, "BOUND", {}), \
                mock.patch.object(x11, "journal", None), mock.patch.object(x11, "on_display") as display:
            file = Path(root) / "keys.json"
            for data in corrupt:
                with self.subTest(data=data), mock.patch("sys.stderr", new_callable=io.StringIO) as err:
                    file.write_text(data)
                    x11.reclaim(file)
                    self.assertIn("corrupt X11 key journal", err.getvalue())
                    self.assertFalse(file.exists())
                    self.assertEqual(x11.BOUND, {})
                    display.assert_not_called()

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
            lib.XStringToKeysym.side_effect = [1001, 1002, 1003]
            lib.XChangeKeyboardMapping.side_effect = change
            x11.reclaim(file)
            codes, left = x11.bind(lib, 1, ["U03E9", "U03EA", "U03EB"])
            self.assertEqual((codes, left), ([21, 20], []))
            self.assertEqual(json.loads(file.read_text()), {"21": 1001, "20": 1003})
            x11.BOUND.clear()  # new process after SIGKILL
            layout[20] = 99
            with mock.patch.object(x11, "xlib", return_value=lib):
                x11.reclaim(file)
            self.assertEqual(layout, {20: 99, 21: 0})
            self.assertFalse(file.exists())
            self.assertEqual(x11.BOUND, {})


class KeyboardTests(unittest.TestCase):
    def setUp(self):
        lib = self.lib = mock.Mock()
        lib.XOpenDisplay.return_value = 1
        lib.XDefaultRootWindow.return_value = 2
        lib.XSetErrorHandler.return_value = 123
        self.events = []
        # 'a' also appears in a shifted column before its unshifted key.
        self.rows = [(0, 97), (97, 65), (11, 0), (12, 0), (13, 0), (14, 0), (15, 0), (16, 0)]
        symbols = {
            b"a": 97, b"U0061": 97, b"A": 65, b"U0041": 65, b"Shift_L": 11,
            b"Control_L": 12, b"Alt_L": 13, b"Meta_L": 14, b"Super_L": 17,
            b"U1F984": 15, b"Tab": 16, b"U00E9": 18,
        }

        def keycodes(display, lo, hi):
            lo._obj.value, hi._obj.value = 20, 19 + len(self.rows)

        def mapping(display, start, n, width):
            self.assertEqual((start, n), (20, len(self.rows)))
            width._obj.value = len(self.rows[0])
            return [ks for row in self.rows for ks in row]

        def send(display, wid, propagate, mask, event):
            key = event._obj.key
            self.assertEqual((display, wid, propagate, mask), (1, 42, 0, 0))
            self.assertEqual((key.window, key.root, key.same_screen, key.time), (42, 2, 1, 456))
            self.events.append((key.type, key.keycode, key.state))
            return 1

        lib.XDisplayKeycodes.side_effect = keycodes
        lib.XGetKeyboardMapping.side_effect = mapping
        lib.XStringToKeysym.side_effect = lambda name: symbols.get(name, 0)
        lib.XSendEvent.side_effect = send
        for patch in (mock.patch.object(x11, "xlib", return_value=lib),
                      mock.patch.object(x11, "server_time", return_value=456)):
            patch.start()
            self.addCleanup(patch.stop)

    def test_modifier_order_state_and_meta_fallback(self):
        result = x11.handle({"id": 5, "op": "key", "wid": 42, "sym": "ctrl+alt+super+a"})
        self.assertEqual(result, {"ok": True, "released": 4})
        self.assertEqual(self.events, [
            (2, 23, 0), (2, 24, 4), (2, 25, 12), (2, 21, 76),
            (3, 21, 76), (3, 25, 76), (3, 24, 12), (3, 23, 4),
        ])
        self.lib.XSetErrorHandler.assert_called_with(123)
        self.lib.XFree.assert_called_once()

    def test_explicit_shift_and_automatic_shift_never_double(self):
        for sym, code in [("shift+Tab", 27), ("shift+A", 21), ("A", 21)]:
            with self.subTest(sym=sym):
                self.events.clear()
                self.assertEqual(x11.handle({"op": "key", "wid": 42, "sym": sym}), {"ok": True, "released": 2})
                self.assertEqual(self.events, [(2, 22, 0), (2, code, 1), (3, code, 1), (3, 22, 1)])

    def test_type_shift_and_unicode(self):
        result = x11.handle({"op": "type", "wid": 42, "text": "A🦄a"})
        self.assertEqual(result, {"ok": True, "released": 4})
        self.assertEqual(self.events, [
            (2, 22, 0), (2, 21, 1), (3, 21, 1), (3, 22, 1),
            (2, 26, 0), (3, 26, 0), (2, 21, 0), (3, 21, 0),
        ])

    def test_higher_column_keysyms_reject_until_bound_to_spare_keys(self):
        # German AltGr (@ on q col 2, € on e col 2) and second layout (ж on j col 2)
        # must never fall back to Shift on their base keycodes (which would type Q/E/J).
        self.rows = [
            (113, 81, 64, 0),     # keycode 20: q, Q, @
            (101, 69, 8364, 0),   # keycode 21: e, E, €
            (106, 74, 1078, 0),   # keycode 22: j, J, ж
            (11, 0, 0, 0),        # keycode 23: Shift_L
            (0, 0, 0, 0),         # keycode 24: spare
            (0, 0, 0, 0),         # keycode 25: spare
        ]
        symbols = {
            b"q": 113, b"Q": 81, b"U0040": 64,
            b"e": 101, b"E": 69, b"U20AC": 8364,
            b"j": 106, b"J": 74, b"U0436": 1078,
            b"Shift_L": 11,
        }
        self.lib.XStringToKeysym.side_effect = lambda name: symbols.get(name, 0)
        for sym in ("U0040", "U20AC", "U0436"):
            result = x11.handle({"op": "key", "wid": 42, "sym": sym})
            self.assertEqual(result["code"], "NOT_SENT")
        self.assertEqual(self.events, [])

        def change(_display, code, width, values, _n):
            self.rows[code - 20] = (*values, 0, 0, 0)[:4]
            self.assertEqual(width, len(values))

        self.lib.XChangeKeyboardMapping.side_effect = change
        with tempfile.TemporaryDirectory() as root, mock.patch.object(x11, "BOUND", {}), mock.patch.object(x11, "journal", Path(root) / "keys.json"):
            bound = x11.handle({"op": "bind", "keysyms": ["q", "Q", "U0040", "U20AC", "U0436"]})
            self.assertEqual(bound, {"ok": True, "codes": [25, 24], "left": []})
            typed = x11.handle({"op": "type", "wid": 42, "text": "@€ж"})
            self.assertEqual(typed, {"ok": True, "released": 4})
            # Two on each spare key, the second with Shift.
            self.assertEqual(self.events, [
                (2, 25, 0), (3, 25, 0),
                (2, 23, 0), (2, 25, 1), (3, 25, 1), (3, 23, 1),
                (2, 24, 0), (3, 24, 0),
            ])

    def test_bind_with_too_few_spare_keycodes_fails_whole_or_binds_what_comes_first(self):
        self.rows = [(97, 65), (0, 0)]
        symbols = {b"a": 97, b"U0061": 97, b"U0040": 64, b"U20AC": 8364, b"U0436": 1078}
        self.lib.XStringToKeysym.side_effect = lambda name: symbols.get(name, 0)

        def change(_display, code, _width, values, _n):
            self.rows[code - 20] = (*values, 0)[:2]

        def mapping(_display, start, n, width):
            width._obj.value = 2
            return [ks for row in self.rows[start - 20:start - 20 + n] for ks in row]

        self.lib.XGetKeyboardMapping.side_effect = mapping
        self.lib.XChangeKeyboardMapping.side_effect = change
        with tempfile.TemporaryDirectory() as root, mock.patch.object(x11, "BOUND", {}), mock.patch.object(x11, "journal", Path(root) / "keys.json"):
            bind = lambda names, **more: x11.handle({"op": "bind", "keysyms": names, **more})
            result = bind(["U0040", "U20AC", "U0436"])
            self.assertEqual(result["code"], "NOT_SENT")
            self.lib.XChangeKeyboardMapping.assert_not_called()
            self.assertEqual(x11.BOUND, {})
            result = bind(["a", "U0040", "U0061", "U20AC", "U0436"], part=True)
            self.assertEqual(result, {"ok": True, "codes": [21], "left": ["U0436"]})
            self.assertEqual((self.rows[1], x11.BOUND), ((64, 8364), {21: 64}))
            # What is there already stays as it is...
            changes = self.lib.XChangeKeyboardMapping.call_count
            self.assertEqual(bind(["U20AC", "a"], part=True), {"ok": True, "codes": [], "left": []})
            self.assertEqual(self.lib.XChangeKeyboardMapping.call_count, changes)
            # ...and otherwise makes way, but only for the next part of a text.
            self.assertEqual(bind(["U0436"])["code"], "NOT_SENT")
            self.assertEqual(self.rows[1], (64, 8364))
            self.assertEqual(bind(["U0436"], part=True), {"ok": True, "codes": [21], "left": []})
            self.assertEqual((self.rows[1], x11.BOUND), ((1078, 0), {21: 1078}))
            # A key that another program has put something on is no spare one.
            x11.BOUND.clear()
            self.assertEqual(bind(["U0040"], part=True)["code"], "NOT_SENT")
            self.assertEqual(self.rows[1], (1078, 0))

    def test_unbind_clears_case_expanded_uppercase_letter_bindings(self):
        # XKB expands a single-symbol uppercase Latin/Latin-1 bind (e.g. É or Q)
        # into [lower, UPPER], so unbind must inspect both columns 0 and 1.
        self.rows = [(11, 0), (0, 0), (0, 0)]
        symbols = {b"Shift_L": 11, b"U00C9": 0xC9, b"U0051": 0x51}
        expanded = {0xC9: (0xE9, 0xC9), 0x51: (0x71, 0x51)}
        self.lib.XStringToKeysym.side_effect = lambda name: symbols.get(name, 0)

        def mapping(_display, start, n, width):
            width._obj.value = 2
            return [ks for row in self.rows[start - 20:start - 20 + n] for ks in row]

        def change(_display, code, _width, values, _n):
            val = values[0]
            self.rows[code - 20] = (0, 0) if val == 0 else expanded.get(val, (val, 0))

        self.lib.XGetKeyboardMapping.side_effect = mapping
        self.lib.XChangeKeyboardMapping.side_effect = change
        with tempfile.TemporaryDirectory() as root, mock.patch.object(x11, "BOUND", {}), mock.patch.object(x11, "journal", Path(root) / "keys.json"):
            bound = [x11.handle({"op": "bind", "keysyms": [name]}) for name in ("U00C9", "U0051")]
            self.assertEqual(bound, [{"ok": True, "codes": [code], "left": []} for code in (22, 21)])
            self.assertEqual(self.rows[1:], [(0x71, 0x51), (0xE9, 0xC9)])
            typed = x11.handle({"op": "type", "wid": 42, "text": "ÉQ"})
            self.assertEqual(typed, {"ok": True, "released": 4})
            self.assertEqual(self.events, [
                (2, 20, 0), (2, 22, 1), (3, 22, 1), (3, 20, 1),
                (2, 20, 0), (2, 21, 1), (3, 21, 1), (3, 20, 1),
            ])
            unbound = x11.handle({"op": "unbind", "codes": [22, 21]})
            self.assertEqual(unbound["ok"], True)
            self.assertEqual(self.rows[1:], [(0, 0), (0, 0)])
            self.assertEqual(x11.BOUND, {})

    def test_a_failure_tells_how_many_keys_went_before(self):
        send = self.lib.XSendEvent.side_effect
        refused = "the X server didn't take the key event"
        for events, error in [(0, refused), (1, refused), (2, f"{refused}, after 1 of 3 keys"), (5, f"{refused}, after 2 of 3 keys")]:
            with self.subTest(events=events):
                self.events.clear()
                self.lib.XSendEvent.side_effect = lambda *args: len(self.events) < events and send(*args)
                result = x11.handle({"op": "type", "wid": 42, "text": "aaa"})
                self.assertEqual(result, {"ok": False, "code": "NOT_SENT", "error": error})
                self.assertEqual(len(self.events), events)

    def test_a_line_break_goes_as_shift_enter_and_select_goes_first(self):
        self.rows += [(19, 0), (20, 0)]  # keycodes 28: Return, 29: BackSpace
        symbols = self.lib.XStringToKeysym.side_effect
        self.lib.XStringToKeysym.side_effect = lambda name: {b"Return": 19, b"BackSpace": 20}.get(name) or symbols(name)
        select = [(2, 23, 0), (2, 21, 4), (3, 21, 4), (3, 23, 4)]
        enter = [(2, 22, 0), (2, 28, 1), (3, 28, 1), (3, 22, 1)]
        a = [(2, 21, 0), (3, 21, 0)]
        for req, events in [
            ({"text": "a\na"}, a + enter + a),
            ({"text": "a", "select": True}, select + a),
            ({"text": "", "select": True}, select + [(2, 29, 0), (3, 29, 0)]),
            ({"text": "a", "select": False}, a),
        ]:
            with self.subTest(req=req):
                self.events.clear()
                result = x11.handle({"op": "type", "wid": 42, **req})
                self.assertEqual(self.events, events)
                self.assertEqual(result, {"ok": True, "released": len(events) // 2})

    def test_unmapped_keysym_stops_before_typing(self):
        result = x11.handle({"op": "type", "wid": 42, "text": "aé"})
        self.assertEqual(result["code"], "NOT_SENT")
        self.assertIn("'U00E9' has no keycode", result["error"])
        self.assertEqual(self.events, [])

    def test_invalid_requests_never_open_the_display(self):
        key = {"op": "key", "wid": 42, "sym": "a"}
        text = {"op": "type", "wid": 42, "text": "a"}
        invalid = [dict(req, wid=wid) for req in (key, text) for wid in (None, True, -1, 0, "42", 1.5)]
        invalid += [dict(key, text="a"), dict(text, sym="a")]
        invalid += [dict(key, sym=s) for s in (None, 1, "", "ctrl+", "+a", "ctrl+ctrl+a", "mod+a", "a\0b")]
        invalid += [dict(text, text=s) for s in (None, 1, "", "a\tb", "a\rb", "\x1f", "\x7f", "a" * 501)]
        invalid += [dict(text, select=s) for s in (None, 1, "yes")] + [dict(key, select=True)]
        for req in invalid:
            with self.subTest(req=req):
                self.assertEqual(x11.handle(req)["code"], "BAD_REQUEST")
        self.lib.XOpenDisplay.assert_not_called()

    def test_send_and_async_x_errors_restore_handler(self):
        for failure in ("send", "sync"):
            with self.subTest(failure=failure):
                self.lib.XSendEvent.side_effect = None
                self.lib.XSendEvent.return_value = int(failure != "send")
                if failure == "sync":
                    self.lib.XSync.side_effect = lambda *_: x11.X_ERRORS.append(1)
                result = x11.handle({"op": "key", "wid": 42, "sym": "a"})
                self.assertEqual(result["code"], "NOT_SENT")
                self.lib.XSetErrorHandler.assert_called_with(123)
                self.lib.XCloseDisplay.assert_called_with(1)
