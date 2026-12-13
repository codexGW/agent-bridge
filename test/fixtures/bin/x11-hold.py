#!/usr/bin/env python3
"""Log and pause X11 key and text requests at the same barrier as xdotool."""
import os
from pathlib import Path
import sys
import time

args = sys.argv[1:]
while args and args[0] == "-I":
    args.pop(0)
sys.argv = args
sys.path.insert(0, str(Path(args[0]).resolve().parent))
import helper
import x11

directory = Path(os.environ["XDOTOOL_HOLD_DIR"])
original = x11.handle


def log_and_hold(line):
    with (directory / "calls").open("a") as calls:
        print(line, file=calls)
    hold = directory / "hold"
    holding = directory / "holding"
    release = directory / "release"
    try:
        if hold.read_text().rstrip("\n") not in f" {line} ":
            return
        hold.rename(holding)
    except FileNotFoundError:
        return  # No hold, or another call claimed it.
    try:
        (directory / "held").write_text(line + "\n")
        for _ in range(400):
            if release.is_file():
                break
            time.sleep(0.05)
    finally:
        release.unlink(missing_ok=True)
        holding.unlink(missing_ok=True)


def handle(req):
    if req.get("op") == "key":
        log_and_hold(f"key --window {req.get('wid')} {req.get('sym')}")
    elif req.get("op") == "type":
        log_and_hold(f"type --window {req.get('wid')} --delay 2 -- {req.get('text')}")
    return original(req)


x11.handle = handle
helper.main()
