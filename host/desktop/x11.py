"""X11 operations for one desktop helper. No accessibility dependencies."""
import json
import os
from pathlib import Path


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
        "XChangeKeyboardMapping": (I, [P, I, I, c.POINTER(W), I]), "XStringToKeysym": (W, [c.c_char_p]), "XKeysymToKeycode": (c.c_ubyte, [P, W]), "XFree": (I, [P]),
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


def bind(x, dpy, names):
    """Puts each keysym (xdotool's names, such as U00EB) that no key has on a
    free keycode, so key events sent to a window can carry it: a window
    reads a key event's keycode by the keyboard map when it handles it, and
    xdotool's own binding is gone by then. The keycodes it used, to unbind."""
    import ctypes as c

    lo, hi = c.c_int(), c.c_int()
    x.XDisplayKeycodes(dpy, c.byref(lo), c.byref(hi))
    per = c.c_int()
    n = hi.value - lo.value + 1
    m = x.XGetKeyboardMapping(dpy, lo.value, n, c.byref(per))
    free = [lo.value + i for i in range(n) if not any(m[i * per.value + j] for j in range(per.value))]
    x.XFree(m)
    used = []
    for name in names:
        ks = x.XStringToKeysym(str(name).encode())
        if not ks or x.XKeysymToKeycode(dpy, ks):
            continue
        if not free:
            break
        kc = free.pop()
        # Record intent before X can see it, even if killed during XSync.
        BOUND[kc] = ks
        save_bindings()
        x.XChangeKeyboardMapping(dpy, kc, 1, (c.c_ulong * 1)(ks), 1)
        used.append(kc)
    x.XSync(dpy, 0)
    return used


def unbind(x, dpy, codes):
    import ctypes as c

    for kc in list(codes):
        if type(kc) is not int or kc not in BOUND:
            continue
        # A new display or another program may have repurposed this key.
        width = c.c_int()
        mapping = x.XGetKeyboardMapping(dpy, kc, 1, c.byref(width))
        if not mapping:
            raise Failure("NO_KEYS", "couldn't check a spare key")
        current = mapping[0]
        x.XFree(mapping)
        if current == BOUND[kc]:
            x.XChangeKeyboardMapping(dpy, kc, 1, (c.c_ulong * 1)(0), 1)
    x.XSync(dpy, 0)
    for kc in codes:
        BOUND.pop(kc, None)
    save_bindings()


BOUND = {}  # keycode -> keysym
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
        BOUND.update({int(k): v for k, v in json.loads(journal.read_text()).items()})
        on_display(lambda x, d: unbind(x, d, list(BOUND)))


# ---------- X11: a real click ----------
# Pointer events built here and sent with XSendEvent to one window, the
# browser's toplevel (its title mark found it), with no event mask: the X
# server delivers them to the program that made the window, the browser,
# however it selects its input (XInput2 included), as events at the point
# they carry. The pointer itself doesn't move, and the keyboard focus stays
# where it is. They are stamped with the X server's own time, as the
# server's own events are, so the browser counts clicks (a double click)
# and the user's last action as it would for the mouse's.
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

        class Button(c.Structure):
            _fields_ = head + [("state", c.c_uint), ("button", c.c_uint), ("same_screen", I)]

        class Motion(c.Structure):
            _fields_ = head + [("state", c.c_uint), ("is_hint", c.c_char), ("same_screen", I)]

        class Crossing(c.Structure):
            _fields_ = head + [("mode", I), ("detail", I), ("same_screen", I), ("focus", I), ("state", c.c_uint)]

        class Property(c.Structure):
            _fields_ = [("type", I), ("serial", W), ("send_event", I), ("display", P), ("window", W), ("atom", W), ("time", W), ("state", I)]

        class Event(c.Union):
            _fields_ = [("pad", c.c_long * 24)]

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
    which clears the hover). X errors are caught only while it runs:
    elsewhere one still ends the helper, as before."""
    wid, action = req["wid"], req["action"]
    before = catch_x_errors(x)
    try:
        return send_pointer(x, dpy, req, wid, action)
    finally:
        try:
            x.XSync(dpy, 0)
        finally:
            x.XSetErrorHandler(before)


def send_pointer(x, dpy, req, wid, action):
    import ctypes as c

    Button, Motion, Crossing, Property, Event = xevents()
    del X_ERRORS[:]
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
    x.XSync(dpy, 0)
    if X_ERRORS:
        raise Failure("NOT_SENT", "the X server refused the event (the window may have closed)")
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
            return {"ok": True, "codes": on_display(lambda x, d: bind(x, d, req.get("keysyms") or []))}
        if op == "unbind":
            return {"ok": True, "codes": on_display(lambda x, d: unbind(x, d, req.get("codes") or []))}
        if op == "pointer":
            check_pointer(req)
            return {"ok": True, **on_display(lambda x, d: pointer(x, d, req))}
    except Failure as e:
        return {"ok": False, "code": e.code, "error": str(e)}
    return {"ok": False, "code": "BAD_REQUEST", "error": "unknown op"}
