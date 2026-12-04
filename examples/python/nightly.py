# SPDX-License-Identifier: MIT
# pip install cronlatch   ·   PING_URL=https://cronlatch.you.workers.dev/ping/<key> python nightly.py
import os

from cronlatch import monitor


@monitor(os.environ["PING_URL"])
def nightly() -> None:
    # An exception is reported as a failure, with the traceback, and re-raised.
    print("exporting…")


if __name__ == "__main__":
    nightly()
