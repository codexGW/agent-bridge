"""One JSON request and reply per line for a single desktop service."""

import argparse
import ctypes
import json
import os
from pathlib import Path
import signal
import sys


def stop(*_):
    raise SystemExit(0)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--role", required=True, choices=("atspi", "x11"))
    parser.add_argument("--parent", type=int, metavar="PID")
    args = parser.parse_args()
    signal.signal(signal.SIGTERM, stop)
    if args.parent is not None:
        ctypes.CDLL(None).prctl(1, signal.SIGKILL)  # Linux PR_SET_PDEATHSIG
        if os.getppid() != args.parent:
            return

    # -I omits the script directory. Load only this role's dependencies.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    if args.role == "x11":
        import x11 as service
    else:
        import atspi as service
    try:
        if args.role == "x11":
            service.reclaim()
        for line in sys.stdin:
            if not line.strip():
                continue
            try:
                req = json.loads(line)
                if not isinstance(req, dict):
                    raise ValueError
            except ValueError:
                print(json.dumps({"id": None, "ok": False, "code": "BAD_REQUEST", "error": "expected a JSON object"}), flush=True)
                continue
            try:
                res = service.handle(req)
            except Exception as e:
                res = {"ok": False, "code": "ERROR", "error": f"{type(e).__name__}: {str(e)[:300]}"}
            print(json.dumps({**res, "id": req.get("id")}), flush=True)
    finally:
        if args.role == "x11":
            service.unbind_all()


if __name__ == "__main__":
    main()
