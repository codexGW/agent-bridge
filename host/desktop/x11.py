"""X11 operations for one desktop helper. No accessibility dependencies."""
from contextlib import contextmanager
from functools import cache
import json
import os
from pathlib import Path
import re
import sys


class Failure(Exception):
    def __init__(self, code, msg):
        super().__init__(msg)
        self.code = code


# ---------- X11: the keyboard grab, and keys to type ----------
def xlib():
    """libX11 through ctypes, with the calls used here; None if it can't be loaded."""
    try:
        import ctypes as c

        x = c.cdll.LoadLibrary("libX11.so.6")
    except Exception:
        return None
    P, W, I = c.c_void_p, c.c_ulong, c.c_int
    sig = {
        "XOpenDisplay": (P, [c.c_char_p]), "XCloseDisplay": (I, [P]), "XSync": (I, [P, I]), "XDefaultRootWindow": (W, [P]),
        "XGrabKeyboard": (I, [P, W, I, I, I, W]), "XUngrabKeyboard": (I, [P, W]),
        "XDisplayKeycodes": (I, [P, c.POINTER(I), c.POINTER(I)]), "XGetKeyboardMapping": (c.POINTER(W), [P, c.c_ubyte, I, c.POINTER(I)]),
        "XChangeKeyboardMapping": (I, [P, I, I, c.POINTER(W), I]), "XStringToKeysym": (W, [c.c_char_p]), "XFree": (I, [P]),
        "XSendEvent": (I, [P, W, I, c.c_long, P]), "XFlush": (I, [P]), "XTranslateCoordinates": (I, [P, W, W, I, I, c.POINTER(I), c.POINTER(I), c.POINTER(W)]),
        "XQueryPointer": (I, [P, W, c.POINTER(W), c.POINTER(W), c.POINTER(I), c.POINTER(I), c.POINTER(I), c.POINTER(I), c.POINTER(c.c_uint)]),
        "XCreateSimpleWindow": (W, [P, W, I, I, c.c_uint, c.c_uint, c.c_uint, W, W]), "XDestroyWindow": (I, [P, W]), "XSelectInput": (I, [P, W, c.c_long]),
        "XInternAtom": (W, [P, c.c_char_p, I]), "XChangeProperty": (I, [P, W, W, W, I, I, c.c_char_p, I]), "XWindowEvent": (I, [P, W, c.c_long, P]),
        "XSetErrorHandler": (P, [P]),
    }
    for fn, (res, args) in sig.items():
        getattr(x, fn).restype = res
        getattr(x, fn).argtypes = args
    return x


def on_display(fn):
    x = xlib()
    dpy = x.XOpenDisplay(None) if x else None
    if not dpy:
        raise Failure("NO_KEYS", "the X11 display can't be opened")
    try:
        return fn(x, dpy)
    finally:
        x.XCloseDisplay(dpy)


def grab_probe(x, dpy):
    """Takes the keyboard grab on the root window and gives it back at once:
    "busy" if another program holds it (keys would go there), "free", or
    None (couldn't tell). Taking and releasing it makes the X server tell the
    focused window that the focus left and came back, which brings a Firefox
    that missed the end of an earlier grab, and so counts its window as
    inactive, back in step with X11."""
    # GrabModeAsync = 1, CurrentTime = 0; GrabSuccess = 0, AlreadyGrabbed = 1, GrabFrozen = 4.
    r = x.XGrabKeyboard(dpy, x.XDefaultRootWindow(dpy), 0, 1, 1, 0)
    if r == 0:
        x.XUngrabKeyboard(dpy, 0)
    x.XSync(dpy, 0)
    return "free" if r == 0 else "busy" if r in (1, 4) else None


def keyboard_map(x, dpy):
    """Read the current keysyms by keycode, including temporary bindings."""
    import ctypes as c

    lo, hi, per = c.c_int(), c.c_int(), c.c_int()
    x.XDisplayKeycodes(dpy, c.byref(lo), c.byref(hi))
    n = hi.value - lo.value + 1
    m = x.XGetKeyboardMapping(dpy, lo.value, n, c.byref(per))
    if not m:
        raise Failure("NO_KEYS", "couldn't read the X11 keyboard map")
    try:
        width = per.value
        return {lo.value + i: m[i * width:(i + 1) * width] for i in range(n)}
    finally:
        x.XFree(m)


def find_in_levels(mapping, ks):
    """Match only unshifted (column 0) and shifted (column 1) keysyms.
    Higher columns need AltGr or another layout group and are bound to a
    spare keycode rather than guessing Shift on their base key."""
    for column in (0, 1):
        for kc, row in mapping.items():
            if len(row) > column and row[column] == ks:
                return kc, column == 1
    return None


def bind(x, dpy, names, part=False):
    """Keep keysyms absent from levels 0-1 on spare keycodes until the browser reads them:
    two on each, as every key that changes has it read the whole map again (some 20 ms).
    part: if there are too few spare keycodes, the last ones make way, as the browser has read
    them, and if that isn't enough, those that come first get them. Returns the keycodes used
    and the names left out."""
    import ctypes as c

    keysyms = {str(name): x.XStringToKeysym(str(name).encode()) for name in names}

    def absent():
        mapping = keyboard_map(x, dpy)
        missing = [ks for ks in dict.fromkeys(keysyms.values()) if ks and not find_in_levels(mapping, ks)]
        return missing, [kc for kc, row in mapping.items() if not any(row)]

    missing, free = absent()
    if part and BOUND and len(missing) > 2 * len(free):
        unbind(x, dpy, list(BOUND))
        missing, free = absent()
    room = 2 * len(free)
    if len(missing) > room and not (part and room):
        raise Failure("NOT_SENT", "not enough spare keycodes on the X11 keyboard map")
    used = []
    for i in range(0, min(len(missing), room), 2):
        pair = missing[i:i + 2]
        kc = free.pop()
        # Record intent before X can see it, even if killed during XSync.
        BOUND[kc] = pair[0]
        save_bindings()
        x.XChangeKeyboardMapping(dpy, kc, len(pair), (c.c_ulong * len(pair))(*pair), 1)
        used.append(kc)
    if used:
        x.XSync(dpy, 0)
    return used, [name for name, ks in keysyms.items() if ks in missing[room:]]


def unbind(x, dpy, codes):
    import ctypes as c

    for kc in list(codes):
        if type(kc) is not int or kc not in BOUND:
            continue
        # A new display or another program may have repurposed this key.
        # XKB expands a single-symbol uppercase letter binding to [lower, UPPER],
        # placing the recorded keysym in column 1 rather than column 0.
        width = c.c_int()
        mapping = x.XGetKeyboardMapping(dpy, kc, 1, c.byref(width))
        if not mapping:
            raise Failure("NO_KEYS", "couldn't check a spare key")
        levels = [mapping[i] for i in range(min(width.value, 2))]
        x.XFree(mapping)
        if BOUND[kc] in levels:
            x.XChangeKeyboardMapping(dpy, kc, 1, (c.c_ulong * 1)(0), 1)
    x.XSync(dpy, 0)
    for kc in codes:
        BOUND.pop(kc, None)
    save_bindings()


BOUND = {}  # keycode -> the first keysym put on it
journal = None


def save_bindings():
    if not BOUND:
        journal.unlink(missing_ok=True)
        return
    tmp = journal.with_suffix(".tmp")
    tmp.write_text(json.dumps(BOUND))
    tmp.replace(journal)


def reclaim(path=None):
    """Recover interrupted writes only on the display where they were made."""
    global journal
    sock = os.environ.get("AGENT_BRIDGE_SOCKET")
    runtime = Path(sock).parent if sock else Path(os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}")
    display = os.environ.get("DISPLAY", "").replace("/", "_")
    journal = Path(path) if path else runtime / f"agent-bridge-keys-{display}.json"
    if journal.exists():
        try:
            saved = json.loads(journal.read_text())
            if not isinstance(saved, dict) or any(
                not k.isdecimal() or not (8 <= int(k) <= 255) or type(v) is not int or v <= 0
                for k, v in saved.items()
            ):
                raise ValueError("expected X11 keycodes (8-255) and positive keysyms")
            bindings = {int(k): v for k, v in saved.items()}
        except ValueError:
            print("Discarding corrupt X11 key journal", file=sys.stderr)
            journal.unlink(missing_ok=True)
            return
        BOUND.update(bindings)
        on_display(lambda x, d: unbind(x, d, list(BOUND)))


# ---------- Window-targeted input ----------
# A zero XSendEvent mask delivers events to the window's owner even when
# the browser selects input exclusively via XInput2. Use the server's own
# time so the browser can count clicks and track the last user action.
KEY_PRESS, KEY_RELEASE = 2, 3
ENTER, LEAVE, MOTION, PRESS, RELEASE, PROPERTY_NOTIFY = 7, 8, 6, 4, 5, 28
PROPERTY_CHANGE = 1 << 22  # PropertyChangeMask
X_ERRORS = []
_events = None
_on_error = None


def xevents():
    """The Xlib event structures used here, as ctypes types."""
    global _events
    if _events is None:
        import ctypes as c

        P, W, I = c.c_void_p, c.c_ulong, c.c_int
        head = [("type", I), ("serial", W), ("send_event", I), ("display", P), ("window", W), ("root", W), ("subwindow", W), ("time", W), ("x", I), ("y", I), ("x_root", I), ("y_root", I)]

        class Key(c.Structure):
            _fields_ = head + [("state", c.c_uint), ("keycode", c.c_uint), ("same_screen", I)]

        class Button(c.Structure):
            _fields_ = head + [("state", c.c_uint), ("button", c.c_uint), ("same_screen", I)]

        class Motion(c.Structure):
            _fields_ = head + [("state", c.c_uint), ("is_hint", c.c_char), ("same_screen", I)]

        class Crossing(c.Structure):
            _fields_ = head + [("mode", I), ("detail", I), ("same_screen", I), ("focus", I), ("state", c.c_uint)]

        class Property(c.Structure):
            _fields_ = [("type", I), ("serial", W), ("send_event", I), ("display", P), ("window", W), ("atom", W), ("time", W), ("state", I)]

        class Event(c.Union):
            _fields_ = [("pad", c.c_long * 24), ("key", Key)]

        _events = (Button, Motion, Crossing, Property, Event)
    return _events


def catch_x_errors(x):
    """X errors (a window that went away) are noted, not fatal: Xlib's
    default handler would end this helper. Returns the handler it replaced,
    to put back."""
    global _on_error
    import ctypes as c

    if _on_error is None:
        _on_error = c.CFUNCTYPE(c.c_int, c.c_void_p, c.c_void_p)(lambda d, e: X_ERRORS.append(1) or 0)
    return x.XSetErrorHandler(c.cast(_on_error, c.c_void_p))


@contextmanager
def input_errors(x, dpy):
    X_ERRORS.clear()
    before = catch_x_errors(x)
    try:
        yield
    finally:
        try:
            x.XSync(dpy, 0)
        finally:
            x.XSetErrorHandler(before)
    check_x_errors()


def check_x_errors():
    if X_ERRORS:
        raise Failure("NOT_SENT", "the X server refused the event (the window may have closed)")


def server_time(x, dpy):
    """The X server's time now: the time of a property change on a window of
    our own, which the server stamps."""
    import ctypes as c

    _, _, _, Property, Event = xevents()
    w = x.XCreateSimpleWindow(dpy, x.XDefaultRootWindow(dpy), 0, 0, 1, 1, 0, 0, 0)
    try:
        x.XSelectInput(dpy, w, PROPERTY_CHANGE)
        x.XChangeProperty(dpy, w, x.XInternAtom(dpy, b"AGENT_BRIDGE_TIME", 0), 31, 8, 2, b"", 0)  # XA_STRING, PropModeAppend
        e = Event()
        x.XWindowEvent(dpy, w, PROPERTY_CHANGE, c.byref(e))
        return c.cast(c.byref(e), c.POINTER(Property)).contents.time
    finally:
        x.XDestroyWindow(dpy, w)


MODIFIERS = {"shift": ("Shift_L", 1), "ctrl": ("Control_L", 4), "alt": ("Alt_L", 8), "super": ("Super_L", 64)}


def check_keys(req):
    """Validate the whole request before opening the display.
    Returns the strokes it asks for, each its modifiers and a keysym name."""
    wid = req.get("wid")
    field, more = ("sym", set()) if req["op"] == "key" else ("text", {"select"})
    value, select = req.get(field), req.get("select", False)
    if type(wid) is not int or wid <= 0 or type(select) is not bool or req.keys() - {"op", "id", "wid", field} - more:
        raise Failure("BAD_REQUEST", "bad keyboard request")
    if not isinstance(value, str) or not (value or select):
        raise Failure("BAD_REQUEST", f"expected a non-empty {field} string")
    if field == "text":
        if len(value) > 500 or any(ord(ch) < 0x20 and ch != "\n" or ord(ch) == 0x7f for ch in value):
            raise Failure("BAD_REQUEST", "expected at most 500 characters without control characters")
        # select: over all that is there, or with no text, instead of it. A line
        # break goes as Shift+Enter: Enter alone sends what is typed in a chat.
        strokes = [([], f"U{ord(ch):04X}") if ch != "\n" else (["shift"], "Return") for ch in value]
        return [(["ctrl"], "a"), *(strokes or [([], "BackSpace")])] if select else strokes
    *mods, name = value.split("+")
    if not re.fullmatch(r"[A-Za-z0-9_]+", name):
        raise Failure("BAD_REQUEST", "bad keysym name")
    if len(set(mods)) != len(mods) or any(mod not in MODIFIERS for mod in mods):
        raise Failure("BAD_REQUEST", "unknown or repeated key modifier")
    return [(mods, name)]


def resolve_key(x, dpy, mapping, name):
    ks = x.XStringToKeysym(name.encode())
    if ks:
        found = find_in_levels(mapping, ks)
        if found:
            return found
    if name == "Super_L":
        return resolve_key(x, dpy, mapping, "Meta_L")
    raise Failure("NOT_SENT", f"keysym {name!r} has no keycode on the X11 keyboard map")


def tap(x, dpy, wid, kc, held):
    """Each event carries the modifier state immediately before that event."""
    import ctypes as c

    *_, Event = xevents()
    e = Event()
    key = e.key
    key.send_event, key.display, key.window = 1, dpy, wid
    key.root, key.time, key.same_screen = x.XDefaultRootWindow(dpy), server_time(x, dpy), 1

    def send(kind, code):
        key.type, key.keycode = kind, code
        if not x.XSendEvent(dpy, wid, 0, 0, c.byref(e)):
            raise Failure("NOT_SENT", "the X server didn't take the key event")
        x.XSync(dpy, 0)
        check_x_errors()

    for code, bit in held:
        send(KEY_PRESS, code)
        key.state |= bit
    send(KEY_PRESS, kc)
    send(KEY_RELEASE, kc)
    for code, bit in reversed(held):
        send(KEY_RELEASE, code)
        key.state &= ~bit


def send_keys(x, dpy, wid, strokes):
    """Returns how many keys were released, modifiers included."""
    with input_errors(x, dpy):
        mapping = keyboard_map(x, dpy)

        @cache
        def key(name):
            return resolve_key(x, dpy, mapping, name)

        # Resolve the entire sequence first so an unmapped character can't
        # leave a partially typed text or a modifier held down.
        taps = []
        for mods, name in strokes:
            kc, shift = key(name)
            held = [MODIFIERS[mod] for mod in (mods if "shift" in mods or not shift else [*mods, "shift"])]
            taps.append((kc, [(key(sym)[0], bit) for sym, bit in held]))
        for i, (kc, held) in enumerate(taps):
            try:
                tap(x, dpy, wid, kc, held)
            except Failure as e:
                raise Failure(e.code, f"{e}, after {i} of {len(taps)} keys") if i else e
    return sum(1 + len(held) for _, held in taps)


def pointer_over(x, dpy, wid):
    """Whether the real pointer is over window wid (wid, or a window inside
    it, is the one under it, not another window above it), and where it is
    on the screen."""
    import ctypes as c

    w = x.XDefaultRootWindow(dpy)
    r, ch, rx, ry, wx, wy, mask = c.c_ulong(), c.c_ulong(), c.c_int(), c.c_int(), c.c_int(), c.c_int(), c.c_uint()
    for _ in range(30):
        if not x.XQueryPointer(dpy, w, c.byref(r), c.byref(ch), c.byref(rx), c.byref(ry), c.byref(wx), c.byref(wy), c.byref(mask)):
            return False, rx.value, ry.value
        if w == wid or ch.value == wid:
            return True, rx.value, ry.value
        if not ch.value:
            return False, rx.value, ry.value
        w = ch.value
    return False, rx.value, ry.value


# The fields each pointer action takes. A field, a button or a state this
# helper doesn't know is refused, not ignored, so a newer host never gets a
# plain left press from it by mistake.
POINTER_FIELDS = {"hover": ("x", "y"), "press": ("x", "y"), "pressButton": ("x", "y", "button", "state"), "unhover": ()}
MODIFIER_BITS = 1 | 4 | 8 | 64  # ShiftMask, ControlMask, Mod1Mask (Alt), Mod4Mask (Super)


def check_pointer(req):
    """Refuses a pointer request this helper doesn't fully know, before the
    display is opened."""
    wid, action = req.get("wid"), req.get("action")
    if not isinstance(wid, int) or wid <= 0 or action not in POINTER_FIELDS:
        raise Failure("BAD_REQUEST", "bad pointer request")
    unknown = [k for k in req if k not in ("op", "id", "action", "wid") + POINTER_FIELDS[action]]
    if unknown:
        raise Failure("BAD_REQUEST", f"unknown pointer field {str(unknown[0])[:40]!r}")
    if action == "pressButton":
        button, state = req.get("button"), req.get("state")
        if type(button) is not int or button not in (1, 2, 3):
            raise Failure("BAD_REQUEST", "bad button")
        if type(state) is not int or state & ~MODIFIER_BITS:
            raise Failure("BAD_REQUEST", "bad modifier state")


def pointer(x, dpy, req):
    """A real click's events to window wid: hover (EnterNotify and
    MotionNotify at the screen point x, y), press (ButtonPress and
    ButtonRelease of the left button there), pressButton (the same for
    button 1, 2 or 3, with state's modifier bits on both events: no key is
    pressed) or unhover (MotionNotify at the real pointer if it's over the
    window, so the browser tracks it again at once, or else LeaveNotify,
    which clears the hover)."""
    with input_errors(x, dpy):
        return send_pointer(x, dpy, req, req["wid"], req["action"])


def send_pointer(x, dpy, req, wid, action):
    import ctypes as c

    Button, Motion, Crossing, Property, Event = xevents()
    root = x.XDefaultRootWindow(dpy)
    t = server_time(x, dpy)
    if action == "unhover":
        inside, rx, ry = pointer_over(x, dpy, wid)
    else:
        rx, ry = req.get("x"), req.get("y")
        if not isinstance(rx, int) or not isinstance(ry, int):
            raise Failure("BAD_REQUEST", "bad point")
    wx, wy, ch = c.c_int(), c.c_int(), c.c_ulong()
    x.XTranslateCoordinates(dpy, root, wid, rx, ry, c.byref(wx), c.byref(wy), c.byref(ch))
    at = dict(send_event=1, display=dpy, window=wid, root=root, subwindow=0, time=t, x=wx.value, y=wy.value, x_root=rx, y_root=ry, same_screen=1)

    def send(ev):
        e = Event()
        c.memmove(c.byref(e), c.byref(ev), c.sizeof(ev))
        if not x.XSendEvent(dpy, wid, 1, 0, c.byref(e)):
            raise Failure("NOT_SENT", "the X server didn't take the event")
        x.XFlush(dpy)

    def motion():
        # GTK holds a motion event back until its frame clock ticks or a
        # later event of another kind comes; a minimized window's clock
        # doesn't tick. So a PropertyNotify follows it, for a property of
        # our own, which the browser ignores.
        send(Motion(type=MOTION, state=0, is_hint=b"\0", **at))
        send(Property(type=PROPERTY_NOTIFY, send_event=1, display=dpy, window=wid, atom=x.XInternAtom(dpy, b"AGENT_BRIDGE_FLUSH", 0), time=t, state=0))

    out = {}
    if action == "hover":
        # The pointer comes into the window (it isn't taken as over it
        # otherwise), and to the point (if it was over the window already).
        send(Crossing(type=ENTER, mode=0, detail=0, focus=0, state=0, **at))
        motion()
    elif action == "press":
        send(Button(type=PRESS, state=0, button=1, **at))
        send(Button(type=RELEASE, state=1 << 8, button=1, **at))  # Button1Mask: the button was down
    elif action == "pressButton":
        # The modifiers are flags on both events (Firefox reads them from
        # the event's state); the release also carries the button's own
        # bit (Button1Mask is 1 << 8, Button3Mask 1 << 10): it was down.
        button, held = req["button"], req["state"]
        send(Button(type=PRESS, state=held, button=button, **at))
        send(Button(type=RELEASE, state=held | 1 << (7 + button), button=button, **at))
    elif inside:
        motion()
        out["pointer"] = "over the window"
    else:
        send(Crossing(type=LEAVE, mode=0, detail=0, focus=0, state=0, **at))
        out["pointer"] = "elsewhere"
    return out


def unbind_all():
    if BOUND:
        try:
            on_display(lambda x, d: unbind(x, d, list(BOUND)))
        except Exception:
            pass


# ---------- requests ----------
def handle(req):
    op = req.get("op")
    try:
        if op == "resync":
            return {"ok": True, "grab": on_display(grab_probe)}
        if op == "bind":
            part = req.get("part") is True
            codes, left = on_display(lambda x, d: bind(x, d, req.get("keysyms") or [], part))
            return {"ok": True, "codes": codes, "left": left}
        if op == "unbind":
            return {"ok": True, "codes": on_display(lambda x, d: unbind(x, d, req.get("codes") or []))}
        if op in ("key", "type"):
            strokes = check_keys(req)
            return {"ok": True, "released": on_display(lambda x, d: send_keys(x, d, req["wid"], strokes))}
        if op == "pointer":
            check_pointer(req)
            return {"ok": True, **on_display(lambda x, d: pointer(x, d, req))}
    except Failure as e:
        return {"ok": False, "code": e.code, "error": str(e)}
    return {"ok": False, "code": "BAD_REQUEST", "error": "unknown op"}
