"""Read and answer tab dialogs in the browser that started the host.

The first request enables session accessibility if needed. A dialog id is
the path suffix of its accessible. Its panel may have no readable DocURL.
"""
import json
import time

try:
    import gi

    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi, Gio, GLib
except Exception as e:  # depends on the system
    IMPORT_ERROR = f"{type(e).__name__}: {e}"
    Atspi = None
else:
    IMPORT_ERROR = None
    if hasattr(Atspi, "set_timeout"):
        Atspi.set_timeout(2000, 5000)

MAX_TEXT = 2000  # the most read out of a dialog
CLOSE_WAIT_S = 1.5  # how long a dialog may take to close once its button is pressed


class Failure(Exception):
    def __init__(self, code, msg):
        super().__init__(msg)
        self.code = code


# ---------- reading accessibles ----------
# A read that fails gives an empty value: an object can go away mid-read.
def role(a):
    try:
        return a.get_role_name() or ""
    except Exception:
        return ""


def name(a):
    try:
        return a.get_name() or ""
    except Exception:
        return ""


def states(a):
    try:
        return {Atspi.StateType(s).value_nick for s in a.get_state_set().get_states()}
    except Exception:
        return set()


def attrs(a):
    try:
        return a.get_attributes() or {}
    except Exception:
        return {}


def classes(a):
    return (attrs(a).get("class") or "").split()


def docurl(a):
    try:
        d = a.get_document_iface()
        return ((d.get_document_attributes() or {}).get("DocURL") or "") if d else ""
    except Exception:
        return ""


def children(a, limit=500):
    try:
        n = min(a.get_child_count(), limit)
    except Exception:
        return []
    out = []
    for i in range(n):
        try:
            c = a.get_child_at_index(i)
        except Exception:
            continue
        if c is not None:
            out.append(c)
    return out


def walk(a, depth=0, out=None):
    """a and what's under it, at most 12 levels and 400 objects."""
    if out is None:
        out = []
    out.append(a)
    if depth < 12 and len(out) < 400:
        for c in children(a):
            walk(c, depth + 1, out)
    return out


def related(a, nick):
    try:
        for r in a.get_relation_set():
            if Atspi.RelationType(r.get_relation_type()).value_nick == nick:
                return [r.get_target(i) for i in range(r.get_n_targets())]
    except Exception:
        pass
    return []


def text_of(a):
    try:
        return Atspi.Text.get_text(a, 0, -1) or ""
    except Exception:
        return ""


def ident(a):
    """The accessible's own number (the end of its object path)."""
    try:
        return a.path.rsplit("/", 1)[-1] or None
    except Exception:
        return None


# ---------- accessibility on, and Firefox ----------
def bus_call(method, args):
    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    return bus.call_sync("org.a11y.Bus", "/org/a11y/bus", "org.freedesktop.DBus.Properties", method, args, None, Gio.DBusCallFlags.NONE, 2000, None)


def enable_a11y():
    """Turns accessibility on for the session if it's off. True if it did."""
    if bus_call("Get", GLib.Variant("(ss)", ("org.a11y.Status", "IsEnabled"))).unpack()[0]:
        return False
    bus_call("Set", GLib.Variant("(ssv)", ("org.a11y.Status", "IsEnabled", GLib.Variant("b", True))))
    return True


APP = None  # the browser, as last found: asking every program for its process id takes a while


def firefox_app(pid, wait):
    """The accessible application of Firefox process pid (only that one)."""
    global APP
    end = time.time() + wait
    while True:
        for app in [APP] if APP else children(Atspi.get_desktop(0)):
            try:
                if app.get_process_id() == pid:
                    app.clear_cache()
                    APP = app
                    return app
            except Exception:
                continue
        if APP:
            APP = None  # it left the accessibility bus: looked for again
            continue
        if time.time() >= end:
            return None
        time.sleep(0.1)


# ---------- finding dialogs ----------
# A dialog frame's class attribute, whole: a page's dialogs and sign-in
# prompts, or (after the colon) the print dialog.
FRAME_CLASSES = "dialogFrame:dialogFrame printSettingsBrowser"
RULE = None


def dialog_frames(window):
    """The dialog frames in one Firefox window, searched for on Firefox's side.
    It reads the class only of what has the role, which makes the search quick."""
    global RULE
    if RULE is None:
        match = Atspi.CollectionMatchType
        RULE = Atspi.MatchRule.new(Atspi.StateSet.new([]), match.ALL, {"class": FRAME_CLASSES}, match.ANY,
                                   [Atspi.Role.INTERNAL_FRAME], match.ANY, [], match.ALL, False)
    try:
        return list(Atspi.Collection.get_matches(window, RULE, Atspi.CollectionSortOrder.CANONICAL, 0, True))
    except Exception:
        return []


def is_print(root):
    return docurl(root).endswith("/content/print.html")


def dialog_root(frame):
    """The dialog document in a dialog frame. A page's dialog is named with
    the "dialog" ARIA role (its accessible role is "dialog", or "panel" in a
    background tab); the print dialog is Firefox's print.html."""
    for c in children(frame):
        a = attrs(c)
        if a.get("xml-roles") == "dialog" or a.get("id") == "commonDialogWindow" or "commonDialog" in docurl(c) or is_print(c):
            return c
    return None


def panel_of(a):
    """The tab panel a sits in, and its window, by walking up."""
    panel, p = None, a
    for _ in range(60):
        try:
            p = p.get_parent()
        except Exception:
            return None, None
        if p is None:
            return panel, None
        if panel is None and "browserSidebarContainer" in classes(p):
            panel = p
        if role(p) == "frame":
            return panel, p
    return panel, None


def panel_page(panel):
    """The address of the page a tab panel shows: its outermost web document,
    found level by level without looking inside documents, or None."""
    level = [panel]
    for _ in range(5):
        nxt = []
        for x in level:
            for c in children(x):
                if "dialogFrame" in classes(c):
                    continue
                if role(c) == "document web":
                    return docurl(c) or None
                nxt.append(c)
        level = nxt
    return None


def describe(root):
    """What a dialog shows and where it is, with the objects to act on; None
    while it's still filling in (no buttons yet)."""
    buttons, entries = [], []
    for x in walk(root):
        r = role(x)
        if r not in ("push button", "button", "entry", "password text"):
            continue
        st = states(x)
        # "visible", not "showing": a background tab's dialog isn't on screen.
        if "visible" not in st:
            continue
        if r == "entry" or r == "password text":
            entries.append({"password": r == "password text", "obj": x})
        else:
            buttons.append({"label": name(x)[:200], "default": "is-default" in st, "obj": x})
    printing = is_print(root)
    if printing:
        # Its own two buttons, by their ids; its settings are left alone.
        buttons = [b for b in buttons if attrs(b["obj"]).get("id") in ("print-button", "cancel-button")]
        entries = []
    if not buttons:
        return None
    panel, window = panel_of(root)
    if printing:
        kind = "print"
    elif any(e["password"] for e in entries):
        kind = "auth"
    elif entries:
        kind = "prompt"
    elif len(buttons) == 1:
        kind = "alert"
    else:
        kind = "confirm"
    d = {
        "id": ident(root),
        "kind": kind,
        "title": name(root)[:300],
        "message": " ".join(name(t) for t in related(root, "described-by")).strip()[:MAX_TEXT],
        "buttons": [{"label": b["label"], "default": b["default"]} for b in buttons],
        "value": text_of(entries[0]["obj"])[:MAX_TEXT] if kind == "prompt" else None,
        "front": panel is not None and "deck-selected" in classes(panel),
        "pageUrl": panel_page(panel) if panel is not None else None,
        "window": name(window)[:500] if window is not None else None,
    }
    if panel is None:
        d["front"] = None  # not in a tab: one of Firefox's own windows
    return d, {"buttons": buttons, "entries": entries}


def list_dialogs(app, settle=0.4):
    """Every dialog of this Firefox, waiting briefly for any still filling in."""
    end = time.time() + settle
    while True:
        found, waiting = [], 0
        for window in children(app):
            if role(window) != "frame":
                continue
            for frame in dialog_frames(window):
                root = dialog_root(frame)
                if root is None:
                    # A closed dialog leaves its frame behind, empty (about:blank);
                    # a new one has no document for a moment.
                    if not children(frame):
                        waiting += 1
                    continue
                d = describe(root)
                if d is None:
                    waiting += 1
                elif d[0]["id"]:
                    found.append(d)
        if not waiting or time.time() >= end:
            return found
        time.sleep(0.05)
        try:
            app.clear_cache()
        except Exception:
            pass


# ---------- answering ----------
def press(obj):
    try:
        act = obj.get_action_iface()
        return act is not None and act.get_n_actions() > 0 and bool(act.do_action(0))
    except Exception:
        return False


def find(app, did):
    hit = next((d for d in list_dialogs(app) if d[0]["id"] == did), None)
    if hit is None:
        raise Failure("DIALOG_GONE", "that dialog isn't open any more")
    return hit


def focus_field(app, req):
    """Gives a prompt's field the keyboard focus, for the host to type into
    it. Firefox's accessibility takes a request to set the field's text and
    changes nothing, so the text has to be typed."""
    d, objs = find(app, req.get("dialog"))
    if d["kind"] != "prompt" or not objs["entries"]:
        raise Failure("NO_FIELD", f"this {d['kind']} dialog has no text field; nothing was typed or pressed")
    entry = objs["entries"][0]["obj"]
    try:
        Atspi.Component.grab_focus(entry)
    except Exception:
        pass
    for _ in range(20):
        if "focused" in states(entry):
            return {}
        time.sleep(0.05)
    raise Failure("TEXT_NOT_SET", "the dialog's text field didn't take the keyboard focus, so nothing was typed or pressed")


def field_focused(app, req):
    d, objs = find(app, req.get("dialog"))
    return {"focused": bool(objs["entries"]) and "focused" in states(objs["entries"][0]["obj"])}


def answer(app, req):
    """Presses the button that accepts or dismisses a dialog. With text (typed
    into a prompt by the host), its field must read back exactly that first."""
    did, accept, text = req.get("dialog"), bool(req.get("accept")), req.get("text")
    d, objs = find(app, did)
    buttons = objs["buttons"]
    default = [b for b in buttons if b["default"]]
    other = [b for b in buttons if not b["default"]]
    if accept:
        target = default[0] if default else (buttons[0] if len(buttons) == 1 else None)
    else:
        target = other[0] if len(other) == 1 else (buttons[0] if len(buttons) == 1 else None)
    if target is None:
        raise Failure("NO_BUTTON", f"which of its buttons ({', '.join(b['label'] for b in buttons)}) would {'accept' if accept else 'dismiss'} it can't be told; nothing was pressed")
    if text is not None:
        if d["kind"] != "prompt" or not objs["entries"]:
            raise Failure("NO_FIELD", f"this {d['kind']} dialog has no text field; nothing was pressed")
        got = None
        for _ in range(20):
            got = text_of(objs["entries"][0]["obj"])
            if got == text:
                break
            time.sleep(0.05)
        else:
            raise Failure("TEXT_NOT_SET", f"the dialog's field reads back {json.dumps(got[:200])}, not the text typed, so nothing was pressed")
    if not press(target["obj"]):
        raise Failure("PRESS_FAILED", f"its {target['label']} button didn't respond")
    # Closed: this dialog (by its id) is no longer listed.
    end = time.time() + CLOSE_WAIT_S
    closed = False
    while time.time() < end:
        time.sleep(0.05)
        try:
            app.clear_cache()
        except Exception:
            pass
        if not any(x[0]["id"] == did for x in list_dialogs(app, settle=0)):
            closed = True
            break
    return {"kind": d["kind"], "button": target["label"], "closed": closed}


def handle(req):
    op = req.get("op")
    if op not in ("list", "focusField", "fieldFocused", "answer"):
        return {"ok": False, "code": "BAD_REQUEST", "error": "unknown op"}
    if Atspi is None:
        return {"ok": False, "code": "UNAVAILABLE", "error": f"Python's accessibility bindings aren't installed ({IMPORT_ERROR}); install python3-gi and gir1.2-atspi-2.0"}
    pid = req.get("pid")
    if not isinstance(pid, int):
        return {"ok": False, "code": "BAD_REQUEST", "error": "pid is required"}
    try:
        turned_on = enable_a11y()
    except Exception as e:
        return {"ok": False, "code": "UNAVAILABLE", "error": f"the desktop's accessibility service can't be reached ({str(e)[:200]})"}
    app = firefox_app(pid, 3.0 if turned_on else 1.0)
    if app is None:
        return {"ok": False, "code": "UNAVAILABLE", "error": "the browser isn't visible to the desktop's accessibility service (it may have accessibility turned off, with GNOME_ACCESSIBILITY=0 or accessibility.force_disabled)"}
    if turned_on:
        # Firefox fills in its windows for accessibility a moment after it's turned on.
        time.sleep(1.0)
        app.clear_cache()
    try:
        if op == "list":
            return {"ok": True, "dialogs": [d[0] for d in list_dialogs(app)]}
        if op == "focusField":
            return {"ok": True, **focus_field(app, req)}
        if op == "fieldFocused":
            return {"ok": True, **field_focused(app, req)}
        return {"ok": True, **answer(app, req)}
    except Failure as e:
        return {"ok": False, "code": e.code, "error": str(e)}
