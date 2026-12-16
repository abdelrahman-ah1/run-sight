"""Public mode (CODEVIZ_PUBLIC=1): no token, the frontend served from the same address, other sites' pages refused,
each visitor limited, a short queue when the server is busy, and no start at all without a working sandbox.

Real servers on their own ports, because the limits depend on real connections and client addresses."""
import gzip
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
import sandbox  # noqa: E402

try:
    import uvicorn  # noqa: F401
    HAVE_SERVER = os.name == "posix"
except ImportError:
    HAVE_SERVER = False

SLOW = "import time\ntime.sleep(1.5)\n"
BUSY = "x = sum(range(40_000_000))\n"        # slow too, but without the clock, so the repeat-run cache may keep it


class Server:
    TOKEN = "test-metrics-token"        # /api/health/detail and /api/metrics answer only with it

    def __init__(self, **env):
        self.folder = tempfile.TemporaryDirectory(prefix="codeviz-public-")
        static = Path(self.folder.name) / "dist"
        static.mkdir()
        (static / "index.html").write_text("<!doctype html><title>Code Visualizer</title>")
        (static / "embed.html").write_text("<!doctype html><title>RunSight | Shared recording</title>")
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        full = dict(os.environ, CODEVIZ_PUBLIC="1", CODEVIZ_STATIC=str(static),
                    CODEVIZ_TOKEN_FILE=str(Path(self.folder.name) / "token"))
        full["CODEVIZ_METRICS_TOKEN"] = self.TOKEN
        full.update(env)                     # a test may pass CODEVIZ_METRICS_TOKEN="" to run without one
        # The server's log goes to a file: a pipe nobody reads would stop the server once it filled up (one line per run).
        self.log = open(Path(self.folder.name) / "server.log", "w+b")
        self.proc = subprocess.Popen([sys.executable, "-m", "uvicorn", "backend.app:app", "--host", "127.0.0.1", "--port", str(self.port)],
                                     cwd=ROOT, env=full, stdout=subprocess.DEVNULL, stderr=self.log)
        for _ in range(100):
            if self.proc.poll() is not None:
                break
            try:
                self.get("/api/health")
                break
            except OSError:
                time.sleep(0.1)

    def close(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            self.proc.wait(timeout=10)
        self.log.close()
        self.folder.cleanup()

    def stderr(self):
        """What the server has logged so far."""
        self.log.flush()
        return (Path(self.folder.name) / "server.log").read_text(errors="replace")

    def request(self, path, body=None, headers=None):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=data, method="GET" if body is None else "POST",
                                     headers={"content-type": "application/json", **(headers or {})})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.status, dict(r.headers), r.read()
        except urllib.error.HTTPError as e:
            return e.code, dict(e.headers), e.read()

    def get(self, path):
        return self.request(path)

    def run(self, source, cookie=None, **headers):
        if cookie is not None:
            headers["cookie"] = cookie
        status, _, body = self.request("/api/trace", {"source": source, "timeout": 5}, headers)
        return status, json.loads(body)

    def cached(self, path, body, **headers):
        """(was it answered from the repeat-run cache, the answer) for one request."""
        status, got, raw = self.request(path, body, headers)
        assert status == 200, (status, raw)
        if got.get("content-encoding") == "gzip":
            raw = gzip.decompress(raw)
        return got.get("x-codeviz-cache") == "hit", json.loads(raw)

    def detail(self):
        """The server's own build, sandbox and cache state: /api/health/detail, which needs the metrics token."""
        status, _, body = self.request("/api/health/detail", headers={"authorization": f"Bearer {self.TOKEN}"})
        assert status == 200, (status, body)
        return json.loads(body)

    def cache(self):
        return self.detail()["cache"]

    def visitor(self):
        """A new browser's cookie, got the way the page gets it: on a run."""
        status, headers, body = self.request("/api/trace", {"source": "x = 1\n", "timeout": 5})
        assert status == 200, (status, body)
        return headers["set-cookie"].split(";")[0]


@unittest.skipUnless(HAVE_SERVER and (sandbox.works() or sandbox.mode() == "on"), "needs uvicorn and a working sandbox")
class Public(unittest.TestCase):
    def server(self, **env):
        s = Server(**env)
        self.addCleanup(s.close)
        self.assertIsNone(s.proc.poll(), s.stderr() if s.proc.poll() is not None else "")
        return s

    def test_serves_the_page_and_runs_without_a_token(self):
        s = self.server()
        status, headers, body = s.get("/")
        self.assertEqual((status, b"Code Visualizer" in body), (200, True))
        self.assertEqual(headers.get("x-frame-options"), "DENY")
        health = json.loads(s.get("/api/health")[2])
        self.assertEqual((health["public"], s.detail()["sandbox"]["active"]), (True, True))
        self.assertEqual(s.run("x = 1\n")[1]["status"], "ok")
        self.assertFalse((Path(s.folder.name) / "token").exists())          # no token file in public mode

    def test_health_publishes_nothing_about_the_machine(self):
        s = self.server()
        health = json.loads(s.get("/api/health")[2])
        self.assertEqual(health["status"], "ok")
        for key in ("python", "max_concurrent_runs", "warm_workers", "sandbox", "cache"):
            self.assertNotIn(key, health)
        self.assertEqual(sorted(health["cpp"]), ["available"])       # only what the page enables C++ from

    def test_health_detail_needs_the_metrics_token(self):
        s = self.server()
        self.assertEqual(s.request("/api/health/detail")[0], 401)
        self.assertEqual(s.request("/api/health/detail", headers={"authorization": "Bearer wrong"})[0], 401)
        detail = s.detail()
        for key in ("python", "max_concurrent_runs", "warm_workers", "sandbox", "cache"):
            self.assertIn(key, detail)

    def test_health_detail_does_not_exist_without_a_metrics_token(self):
        s = self.server(CODEVIZ_METRICS_TOKEN="")
        self.assertEqual(s.request("/api/health/detail")[0], 404)

    def test_other_sites_cannot_use_it(self):
        s = self.server()
        self.assertEqual(s.run("x = 1\n", origin="https://evil.example")[0], 403)
        self.assertEqual(s.run("x = 1\n", origin=f"http://127.0.0.1:{s.port}")[0], 200)   # its own page

    def test_one_visitor_gets_a_limited_number_of_runs(self):
        s = self.server(CODEVIZ_RUNS_PER_CLIENT="1", CODEVIZ_RUNS_PER_MINUTE="4")
        me = s.visitor()
        slow = threading.Thread(target=s.run, args=(SLOW,), kwargs={"cookie": me})
        slow.start()
        time.sleep(0.5)
        status, body = s.run("x = 1\n", cookie=me)
        self.assertEqual((status, body["error"]["code"]), (429, "busy"))       # one at a time
        slow.join()
        self.assertEqual([s.run("x = 1\n", cookie=me)[0] for _ in range(2)], [200, 200])   # runs 2 and 3 (the refused one did not count)
        status, body = s.run("x = 1\n", cookie=me)                             # the 4th within a minute
        self.assertEqual((status, body["error"]["code"]), (429, "rate_limited"))

    def test_visitors_sharing_an_address_are_limited_one_by_one(self):
        # A class behind one campus address: each browser has its own limits, not one set for the whole room.
        s = self.server(CODEVIZ_RUNS_PER_CLIENT="1", CODEVIZ_RUNS_PER_MINUTE="3")
        first, second = s.visitor(), s.visitor()
        self.assertNotEqual(first, second)
        slow = threading.Thread(target=s.run, args=(SLOW,), kwargs={"cookie": first})
        slow.start()
        time.sleep(0.5)
        self.assertEqual(s.run("x = 1\n", cookie=first)[1]["error"]["code"], "busy")    # the same browser: one at a time
        self.assertEqual(s.run("x = 1\n", cookie=second)[1]["status"], "ok")            # another browser, same address
        slow.join()
        self.assertEqual(s.run("x = 1\n", cookie=first)[0], 200)
        self.assertEqual(s.run("x = 1\n", cookie=first)[1]["error"]["code"], "rate_limited")
        self.assertEqual(s.run("x = 1\n", cookie=second)[0], 200)                       # its minute is its own

    def test_one_address_is_still_limited(self):
        # A client that drops its cookie is a new visitor on every run, so the address limits are what bound it.
        s = self.server(CODEVIZ_RUNS_PER_ADDRESS="1", CODEVIZ_RUNS_PER_ADDRESS_MINUTE="3")
        slow = threading.Thread(target=s.run, args=(SLOW,))
        slow.start()
        time.sleep(0.5)
        status, body = s.run("x = 1\n")
        self.assertEqual((status, body["error"]["code"]), (429, "busy"))
        self.assertIn("your network", body["error"]["message"])
        slow.join()
        self.assertEqual([s.run("x = 1\n")[0] for _ in range(2)], [200, 200])
        status, body = s.run("x = 1\n")
        self.assertEqual((status, body["error"]["code"]), (429, "rate_limited"))
        self.assertIn("your network", body["error"]["message"])

    def test_the_visitor_cookie(self):
        s = self.server()
        run = {"source": "x = 1\n", "timeout": 5}
        self.assertNotIn("set-cookie", s.get("/api/health")[1])                 # reading the page does not set it
        self.assertNotIn("set-cookie", s.request("/api/complexity", {"source": "x = 1\n"})[1])   # nor reading the code
        status, headers, _ = s.request("/api/trace", run)                      # the first run does
        self.assertEqual(status, 200)
        cookie = headers["set-cookie"]
        self.assertRegex(cookie, r"^codeviz_visitor=[\w-]+\.[0-9a-f]+\.[\w-]+; Path=/api; Max-Age=31536000; HttpOnly; SameSite=Lax$")
        mine = cookie.split(";")[0]
        self.assertNotIn("set-cookie", s.request("/api/trace", run, {"cookie": mine})[1])   # a valid one is kept
        ident = mine.split("=", 1)[1].split(".")[0]
        forged = s.request("/api/trace", run, {"cookie": f"codeviz_visitor={ident}.AAAAAAAA"})[1]
        self.assertIn("set-cookie", forged)                                                # a wrong signature: a new id
        self.assertNotIn(ident, forged["set-cookie"])
        self.assertNotIn("set-cookie", s.get("/")[1])                                        # page answers never carry it

    def test_a_busy_server_queues_runs_briefly(self):
        s = self.server(CODEVIZ_MAX_RUNS="1", CODEVIZ_QUEUE_SECONDS="10")
        slow = threading.Thread(target=s.run, args=(SLOW,))
        slow.start()
        time.sleep(0.5)
        started = time.monotonic()
        status, body = s.run("x = 1\n")                     # waits for the slow run's slot instead of a 429
        self.assertEqual((status, body["status"]), (200, "ok"))
        self.assertGreater(time.monotonic() - started, 0.5)
        slow.join()

    def test_repeat_runs_come_from_the_cache(self):
        s = self.server()
        run = {"source": "a = [3, 1, 2]\na.sort()\nprint(a)\n", "stdin": "", "pooled": True}
        first, answer = s.cached("/api/trace", run)
        again, repeat = s.cached("/api/trace", run)
        self.assertEqual((first, again, answer["status"]), (False, True, "ok"))
        self.assertEqual(repeat, answer)
        self.assertFalse(s.cached("/api/trace", dict(run, stdin="other input"))[0])       # anything else: a new run
        self.assertFalse(s.cached("/api/trace", dict(run, max_events=100))[0])
        self.assertFalse(s.cached("/api/trace", dict(run, pooled=False))[0])
        status, headers, raw = s.request("/api/trace", run, {"accept-encoding": "gzip"})  # sent as kept, compressed once
        self.assertEqual((status, headers.get("content-encoding"), headers.get("x-codeviz-cache")), (200, "gzip", "hit"))
        self.assertEqual(json.loads(gzip.decompress(raw)), answer)
        counted = {"source": "def f(n):\n    return n\nfor i in range(9):\n    f(i)\n"}
        self.assertEqual([s.cached("/api/count", counted)[0] for _ in range(2)], [False, True])
        self.assertEqual(s.cache()["hits"], 3)

    def test_runs_that_can_differ_are_never_cached(self):
        s = self.server()
        shuffle = {"source": "import random\nprint(random.random())\n"}
        self.assertEqual([s.cached("/api/trace", shuffle)[0] for _ in range(2)], [False, False])
        timeout = {"source": "x = sum(range(10 ** 10))\n", "timeout": 0.3}
        hit, answer = s.cached("/api/trace", timeout)
        self.assertEqual((hit, answer["status"]), (False, "timeout"))
        self.assertFalse(s.cached("/api/trace", timeout)[0])
        self.assertEqual(s.cache()["entries"], 0)

    def test_identical_runs_at_once_share_one_run(self):
        # A class pressing Run on the same example together: one run, the others wait for it.
        s = self.server(CODEVIZ_MAX_RUNS="4")
        answers = []
        runs = [threading.Thread(target=lambda: answers.append(s.cached("/api/trace", {"source": BUSY})), daemon=True)
                for _ in range(3)]
        for run in runs:
            run.start()
            time.sleep(0.05)
        for run in runs:
            run.join()
        self.assertEqual(sorted(hit for hit, _ in answers), [False, True, True])
        self.assertEqual({answer["status"] for _, answer in answers}, {"ok"})
        self.assertEqual((s.cache()["misses"], s.cache()["waits"]), (1, 2))

    def test_cache_off(self):
        s = self.server(CODEVIZ_CACHE_MB="0")
        self.assertEqual([s.cached("/api/trace", {"source": "x = 1\n"})[0] for _ in range(2)], [False, False])
        self.assertFalse(s.cache()["on"])

    def test_does_not_start_without_a_working_sandbox(self):
        s = Server(CODEVIZ_BWRAP="/nonexistent/bwrap")
        self.addCleanup(s.close)
        self.assertNotEqual(s.proc.wait(timeout=20), 0)
        self.assertIn("needs a working sandbox", s.stderr())


if __name__ == "__main__":
    unittest.main()
