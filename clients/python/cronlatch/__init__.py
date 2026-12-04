# SPDX-License-Identifier: MIT
"""cronlatch client for Python: heartbeat pings, a monitor() wrapper, the HTTP API, and
Standard Webhooks signature verification. Standard library only, Python 3.8+."""

from __future__ import annotations

import base64
import binascii
import functools
import hashlib
import hmac
import json
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Dict, List, Mapping, Optional, TypeVar, Union

__version__ = "0.1.0rc4"
__all__ = ["ping", "monitor", "signal_url", "Client", "CronlatchError", "verify_signature", "sign", "__version__"]

USER_AGENT = f"cronlatch-python/{__version__}"
MAX_BODY = 10 * 1024
Signal = Union[str, int]
F = TypeVar("F", bound=Callable[..., Any])


def signal_url(ping_url: str, signal: Signal = "success") -> str:
    """URL for a signal: the ping URL, /start, /fail, or /<exit code 0-255>."""
    base = ping_url.rstrip("/")
    tail = base.rsplit("/", 1)[-1]
    if tail in ("start", "fail") or (tail.isdigit() and len(tail) <= 3):
        base = base.rsplit("/", 1)[0]
    if signal == "success":
        return base
    if signal in ("start", "fail"):
        return f"{base}/{signal}"
    if isinstance(signal, int) and not isinstance(signal, bool) and 0 <= signal <= 255:
        return f"{base}/{signal}"
    raise ValueError("signal must be 'success', 'start', 'fail' or an exit code 0-255")


def _tail(text: str) -> bytes:
    data = text.encode("utf-8", "replace")
    if len(data) <= MAX_BODY:
        return data
    return "…".encode() + data[-(MAX_BODY - 4):].decode("utf-8", "ignore").encode()


def ping(ping_url: str, signal: Signal = "success", body: Optional[str] = None, timeout: float = 10.0, retries: int = 2) -> bool:
    """Send a ping. Never raises: monitoring must not break the job. Returns True when accepted."""
    url = signal_url(ping_url, signal)
    data = _tail(body) if body is not None else None
    for attempt in range(retries + 1):
        req = urllib.request.Request(url, data=data, method="POST" if data is not None else "GET",
                                     headers={"User-Agent": USER_AGENT, **({"Content-Type": "text/plain; charset=utf-8"} if data is not None else {})})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as res:
                return 200 <= res.status < 300
        except urllib.error.HTTPError as e:
            if e.code < 500 and e.code != 429:
                return False
        except Exception:  # network errors, timeouts
            pass
        if attempt < retries:
            time.sleep(0.5 * 2 ** attempt)
    return False


class monitor:  # noqa: N801 - used like a function
    """Report a unit of work. Use as a context manager or a decorator::

        with monitor(PING_URL):
            run_backup()

        @monitor(PING_URL)
        def nightly(): ...

    Sends /start, then success, or /fail with the traceback. Exceptions propagate unchanged.
    """

    def __init__(self, ping_url: str, timeout: float = 10.0, retries: int = 2) -> None:
        self.ping_url = ping_url
        self.timeout = timeout
        self.retries = retries

    def __enter__(self) -> "monitor":
        ping(self.ping_url, "start", timeout=self.timeout, retries=self.retries)
        return self

    def __exit__(self, exc_type, exc, tb) -> bool:
        if exc_type is None:
            ping(self.ping_url, "success", timeout=self.timeout, retries=self.retries)
        else:
            text = "".join(traceback.format_exception(exc_type, exc, tb))
            ping(self.ping_url, "fail", body=text, timeout=self.timeout, retries=self.retries)
        return False

    def __call__(self, fn: F) -> F:
        @functools.wraps(fn)
        def wrapper(*args: Any, **kwargs: Any) -> Any:
            with monitor(self.ping_url, self.timeout, self.retries):
                return fn(*args, **kwargs)
        return wrapper  # type: ignore[return-value]


# ───────────── Standard Webhooks ─────────────

def sign(secret: str, msg_id: str, timestamp: Union[int, str], body: Union[str, bytes]) -> str:
    key = base64.b64decode(secret[6:] if secret.startswith("whsec_") else secret)
    payload = body if isinstance(body, bytes) else body.encode()
    mac = hmac.new(key, f"{msg_id}.{timestamp}.".encode() + payload, hashlib.sha256).digest()
    return "v1," + base64.b64encode(mac).decode()


def verify_signature(secret: str, headers: Mapping[str, str], body: Union[str, bytes], tolerance: int = 300, now: Optional[float] = None) -> bool:
    """Verify a signed request from cronlatch (Standard Webhooks). `headers` may be any
    mapping (Flask's request.headers, Django's request.headers, a dict). Never raises."""
    h = {k.lower(): v for k, v in headers.items()}
    msg_id, ts, sigs = h.get("webhook-id"), h.get("webhook-timestamp"), h.get("webhook-signature")
    if not (secret and msg_id and ts and sigs):
        return False
    try:
        ts_int = int(ts)
        expected = sign(secret, msg_id, ts_int, body)
    except (ValueError, TypeError, binascii.Error):
        return False
    if abs((now if now is not None else time.time()) - ts_int) > tolerance:
        return False
    return any(s.startswith("v1,") and hmac.compare_digest(s, expected) for s in sigs.split(" "))


# ───────────── HTTP API ─────────────

class CronlatchError(Exception):
    def __init__(self, status: int, code: str, detail: str, problem: Optional[Dict[str, Any]] = None) -> None:
        super().__init__(detail)
        self.status = status
        self.code = code
        self.detail = detail
        self.problem = problem or {}


class Client:
    """Minimal client for the cronlatch API (/api/v1)."""

    def __init__(self, url: str, token: str, timeout: float = 30.0) -> None:
        self.url = url.rstrip("/")
        self.token = token
        self.timeout = timeout

    def request(self, method: str, path: str, body: Any = None, query: Optional[Dict[str, Any]] = None) -> Any:
        q = {k: ("true" if v is True else v) for k, v in (query or {}).items() if v is not None and v is not False}
        url = f"{self.url}/api/v1{path}" + (f"?{urllib.parse.urlencode(q)}" if q else "")
        data = json.dumps(body).encode() if body is not None else None
        headers = {"Authorization": f"Bearer {self.token}", "Accept": "application/json", "User-Agent": USER_AGENT}
        if data is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as res:
                raw = res.read()
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as e:
            raw = e.read()
            try:
                p = json.loads(raw)
            except ValueError:
                p = {}
            raise CronlatchError(e.code, p.get("code", "error"), p.get("detail") or raw.decode("utf-8", "replace")[:300] or f"HTTP {e.code}", p) from None

    # monitors
    def list_monitors(self, tag: Optional[str] = None, kind: Optional[str] = None) -> List[Dict[str, Any]]:
        return self.request("GET", "/monitors", query={"tag": tag, "kind": kind})

    def get_monitor(self, monitor_id: str) -> Dict[str, Any]:
        return self.request("GET", f"/monitors/{urllib.parse.quote(monitor_id)}")

    def create_monitor(self, **fields: Any) -> Dict[str, Any]:
        return self.request("POST", "/monitors", fields)

    def update_monitor(self, monitor_id: str, **fields: Any) -> Dict[str, Any]:
        return self.request("PATCH", f"/monitors/{urllib.parse.quote(monitor_id)}", fields)

    def delete_monitor(self, monitor_id: str) -> None:
        self.request("DELETE", f"/monitors/{urllib.parse.quote(monitor_id)}")

    def pause(self, monitor_id: str) -> Dict[str, Any]:
        return self.request("POST", f"/monitors/{urllib.parse.quote(monitor_id)}/pause", {})

    def resume(self, monitor_id: str) -> Dict[str, Any]:
        return self.request("POST", f"/monitors/{urllib.parse.quote(monitor_id)}/resume", {})

    def run(self, monitor_id: str) -> Dict[str, Any]:
        return self.request("POST", f"/monitors/{urllib.parse.quote(monitor_id)}/run", {})

    def ensure_monitor(self, **fields: Any) -> Dict[str, Any]:
        """Create a monitor, or update the one with the same name and kind."""
        for m in self.list_monitors():
            if m["name"] == fields.get("name") and m["kind"] == fields.get("kind"):
                patch = {k: v for k, v in fields.items() if k not in ("kind", "paused")}
                return self.update_monitor(m["id"], **patch)
        return self.create_monitor(**fields)

    # data
    def export(self, secrets: bool = False) -> Dict[str, Any]:
        return self.request("GET", "/export", query={"secrets": secrets})

    def import_data(self, data: Dict[str, Any], keep_slugs: bool = False) -> Dict[str, Any]:
        return self.request("POST", "/import", data, query={"keepSlugs": keep_slugs})
