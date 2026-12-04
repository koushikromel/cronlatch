import io
import json
import sys
import threading
import unittest
from contextlib import redirect_stdout
from http.server import BaseHTTPRequestHandler, HTTPServer

sys.path.insert(0, __import__("os").path.join(__import__("os").path.dirname(__file__), ".."))
import cronlatch  # noqa: E402
from cronlatch import Client, CronlatchError, monitor, ping, sign, signal_url, verify_signature  # noqa: E402
from cronlatch.__main__ import main  # noqa: E402

REF = dict(secret="whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", id="msg_p5jXN8AQM9LWM0D4loKWxJek", ts=1614265330,
           body='{"test": 2432232314}', sig="v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=")


class Recorder(BaseHTTPRequestHandler):
    calls = []
    statuses = []
    monitors = []

    def _handle(self):
        n = int(self.headers.get("content-length") or 0)
        body = self.rfile.read(n).decode() if n else None
        Recorder.calls.append((self.command, self.path, body, dict(self.headers)))
        if self.path.startswith("/api/v1/monitors"):
            return self._api(body)
        status = Recorder.statuses.pop(0) if Recorder.statuses else 200
        self.send_response(status)
        self.end_headers()
        self.wfile.write(b"OK")

    def _api(self, body):
        def send(code, obj):
            raw = json.dumps(obj).encode()
            self.send_response(code)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
        if self.headers.get("authorization") != "Bearer clt_test":
            return send(401, {"title": "Unauthorized", "status": 401, "code": "unauthorized", "detail": "missing or invalid credentials"})
        if self.command == "GET":
            return send(200, Recorder.monitors)
        if self.command == "POST":
            m = dict(json.loads(body), id=f"mon_{len(Recorder.monitors) + 1}")
            Recorder.monitors.append(m)
            return send(201, m)
        if self.command == "PATCH":
            mid = self.path.rsplit("/", 1)[-1]
            m = next(x for x in Recorder.monitors if x["id"] == mid)
            m.update(json.loads(body))
            return send(200, m)
        return send(403, {"code": "limit_exceeded", "detail": "monitor limit reached (3)", "status": 403})

    do_GET = do_POST = do_PATCH = do_DELETE = _handle

    def log_message(self, *a):
        pass


class Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.srv = HTTPServer(("127.0.0.1", 0), Recorder)
        cls.base = f"http://127.0.0.1:{cls.srv.server_address[1]}"
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()

    def setUp(self):
        Recorder.calls.clear()
        Recorder.statuses.clear()
        Recorder.monitors.clear()


class TestSigning(unittest.TestCase):
    def test_reference_vector(self):
        self.assertEqual(sign(REF["secret"], REF["id"], REF["ts"], REF["body"]), REF["sig"])
        h = {"Webhook-Id": REF["id"], "Webhook-Timestamp": str(REF["ts"]), "Webhook-Signature": "v1,nope " + REF["sig"]}
        self.assertTrue(verify_signature(REF["secret"], h, REF["body"], now=REF["ts"]))
        self.assertTrue(verify_signature(REF["secret"], h, REF["body"].encode(), now=REF["ts"]))

    def test_rejects(self):
        h = {"webhook-id": REF["id"], "webhook-timestamp": str(REF["ts"]), "webhook-signature": REF["sig"]}
        self.assertFalse(verify_signature(REF["secret"], h, '{"test": 1}', now=REF["ts"]))
        self.assertFalse(verify_signature(REF["secret"], h, REF["body"], now=REF["ts"] + 301))
        self.assertFalse(verify_signature(REF["secret"], {**h, "webhook-timestamp": "x"}, REF["body"], now=REF["ts"]))
        self.assertFalse(verify_signature("whsec_!!!", h, REF["body"], now=REF["ts"]))
        self.assertFalse(verify_signature(REF["secret"], {}, REF["body"]))


class TestPing(Base):
    def test_signal_urls(self):
        u = "https://c.example/ping/abc"
        self.assertEqual(signal_url(u + "/"), u)
        self.assertEqual(signal_url(u + "/start", "fail"), u + "/fail")
        self.assertEqual(signal_url(u, 0), u + "/0")
        self.assertEqual(signal_url(u + "/12", 3), u + "/3")
        with self.assertRaises(ValueError):
            signal_url(u, 300)
        with self.assertRaises(ValueError):
            signal_url(u, True)

    def test_ping_retries_and_never_raises(self):
        Recorder.statuses[:] = [503, 200]
        self.assertTrue(ping(self.base + "/ping/k", retries=2))
        self.assertEqual([c[1] for c in Recorder.calls], ["/ping/k", "/ping/k"])
        Recorder.statuses[:] = [404]
        self.assertFalse(ping(self.base + "/ping/k", retries=3))
        self.assertFalse(ping("http://127.0.0.1:9/ping/x", retries=0, timeout=1))

    def test_body_is_posted_and_truncated_to_tail(self):
        ping(self.base + "/ping/k", 1, body="x" * 20000 + "END")
        method, path, body, _ = Recorder.calls[0]
        self.assertEqual((method, path), ("POST", "/ping/k/1"))
        self.assertTrue(body.endswith("END"))
        self.assertLessEqual(len(body.encode()), 10 * 1024)

    def test_monitor_context_and_decorator(self):
        with monitor(self.base + "/ping/k"):
            pass
        self.assertEqual([c[1] for c in Recorder.calls], ["/ping/k/start", "/ping/k"])
        Recorder.calls.clear()

        @monitor(self.base + "/ping/k")
        def job():
            raise RuntimeError("disk full")

        with self.assertRaises(RuntimeError):
            job()
        self.assertEqual([c[1] for c in Recorder.calls], ["/ping/k/start", "/ping/k/fail"])
        self.assertIn("RuntimeError: disk full", Recorder.calls[1][2])


class TestCli(Base):
    def test_run_reports_exit_code_and_output(self):
        with redirect_stdout(io.StringIO()) as out:
            code = main(["run", "--url", self.base + "/ping/k", "--", sys.executable, "-c", "print('hello'); raise SystemExit(4)"])
        self.assertEqual(code, 4)
        self.assertIn("hello", out.getvalue())
        self.assertEqual([c[1] for c in Recorder.calls], ["/ping/k/start", "/ping/k/4"])
        self.assertIn("hello", Recorder.calls[1][2])

    def test_run_missing_command(self):
        code = main(["run", "--url", self.base + "/ping/k", "--no-start", "--", "definitely-not-a-command-xyz"])
        self.assertEqual(code, 127)
        self.assertEqual([c[1] for c in Recorder.calls], ["/ping/k/127"])

    def test_ping_command(self):
        self.assertEqual(main(["ping", self.base + "/ping/k", "fail", "--body", "bad"]), 0)
        self.assertEqual(Recorder.calls[0][:3], ("POST", "/ping/k/fail", "bad"))


class TestClient(Base):
    def test_errors_and_ensure(self):
        with self.assertRaises(CronlatchError) as e:
            Client(self.base, "wrong").list_monitors()
        self.assertEqual((e.exception.status, e.exception.code), (401, "unauthorized"))
        c = Client(self.base + "/", "clt_test")
        fields = dict(kind="heartbeat", name="backup", schedule={"kind": "period", "periodSec": 3600})
        self.assertEqual(c.ensure_monitor(**fields)["id"], "mon_1")
        c.ensure_monitor(**fields, graceSec=60)
        self.assertEqual(len(Recorder.monitors), 1)
        self.assertEqual(Recorder.monitors[0]["graceSec"], 60)
        method, path, body, _ = Recorder.calls[-1]
        self.assertEqual(method, "PATCH")
        self.assertNotIn("kind", json.loads(body))
        with self.assertRaises(CronlatchError) as e2:
            c.delete_monitor("mon_1")
        self.assertEqual(e2.exception.code, "limit_exceeded")

    def test_version(self):
        self.assertEqual(cronlatch.__version__, "0.1.0rc3")


if __name__ == "__main__":
    unittest.main()
