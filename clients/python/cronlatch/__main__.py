# SPDX-License-Identifier: MIT
"""python -m cronlatch ping <url> [start|fail|<code>]
python -m cronlatch run --url <ping-url> -- <command> [args...]"""

import argparse
import collections
import os
import subprocess
import sys
import time

from . import ping


def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv[:1] == ["run"]:
        rest = argv[1:]
        cmd = rest[rest.index("--") + 1:] if "--" in rest else []
        own = rest[: rest.index("--")] if "--" in rest else rest
        p = argparse.ArgumentParser(prog="python -m cronlatch run")
        p.add_argument("--url", default=os.environ.get("CRONLATCH_PING_URL"))
        p.add_argument("--no-start", action="store_true")
        a = p.parse_args(own)
        if not a.url or not cmd:
            p.error("usage: python -m cronlatch run --url <ping-url> -- <command> [args...]")
        if not a.no_start:
            ping(a.url, "start")
        started = time.time()
        tail = collections.deque(maxlen=200)
        try:
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
        except OSError as e:
            ping(a.url, 127, body=f"could not start {cmd[0]}: {e}")
            print(f"cronlatch: could not start {cmd[0]}: {e}", file=sys.stderr)
            return 127
        with proc:
            assert proc.stdout is not None
            for line in proc.stdout:
                sys.stdout.write(line)
                tail.append(line)
        code = proc.returncode
        code = code if code >= 0 else 128 - code
        # The summary goes last: the server keeps the end of the body.
        body = f"{''.join(tail).rstrip(chr(10))}\n\n$ {' '.join(cmd)}\nexit {code} after {time.time() - started:.1f}s"
        if not ping(a.url, min(code, 255), body=body):
            print("cronlatch: warning: could not report the result", file=sys.stderr)
        return code
    p = argparse.ArgumentParser(prog="python -m cronlatch")
    sub = p.add_subparsers(dest="cmd", required=True)
    sp = sub.add_parser("ping")
    sp.add_argument("url")
    sp.add_argument("signal", nargs="?", default="success")
    sp.add_argument("--body")
    sub.add_parser("run", help="run a command and report it (options before --)")
    a = p.parse_args(argv)
    sig = int(a.signal) if a.signal.isdigit() else a.signal
    return 0 if ping(a.url, sig, body=a.body) else 1


if __name__ == "__main__":
    sys.exit(main())
