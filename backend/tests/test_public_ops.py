"""Running a public server (Phase 2): the visitor's address behind Cloudflare, the Turnstile check before a visitor
cookie, the security headers, the overload switch, /api/metrics, the run log and the terms and privacy pages.

Real servers on their own ports (test_public.Server), and a fake Turnstile siteverify endpoint on another."""
import base64
import hashlib
import http.server
import json
import os
from pathlib import Path
import re
import socket
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
import sandbox  # noqa: E402
from backend import ops  # noqa: E402
from backend.tests.test_public import HAVE_SERVER, SLOW, Server  # noqa: E402

CPP = "int main() {\n    int x = 1;\n    return x - 1;\n}\n"


class FakeSiteverify:
    """Cloudflare's siteverify, as far as the backend uses it: "good" passes, "elsewhere" passed on another widget
    (action), anything else fails."""
    def __init__(self):
        self.seen = []
        owner = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                form = urllib.parse.parse_qs(self.rfile.read(int(self.headers["content-length"])).decode())
                owner.seen.append({k: v[0] for k, v in form.items()})
                token = form.get("response", [""])[0]
                verdict = {"success": token in ("good", "elsewhere"), "action": "visitor" if token == "good" else "other"}
                body = json.dumps(verdict).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        self.http = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.http.server_address[1]}/siteverify"
        threading.Thread(target=self.http.serve_forever, daemon=True).start()

    def close(self):
        self.http.shutdown()
        self.http.server_close()


@unittest.skipUnless(HAVE_SERVER and (sandbox.works() or sandbox.mode() == "on"), "needs uvicorn and a working sandbox")
class PublicOps(unittest.TestCase):
    def server(self, **env):
        s = Server(**env)
        self.addCleanup(s.close)
        self.assertIsNone(s.proc.poll(), s.stderr() if s.proc.poll() is not None else "")
        return s

    def test_security_headers(self):
        s = self.server(CODEVIZ_HTTPS="1")
        status, headers, _ = s.get("/")
        csp = headers["content-security-policy"]
        for part in ("default-src 'self'", "script-src 'self'", "connect-src 'self'", "frame-src 'none'",
                     "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'"):
            self.assertIn(part, csp)
        # No Turnstile on this server, so its host is absent. Other outside hosts are allowed by design: Clarity,
        # Tag Manager and Cloudflare's own Web Analytics beacon.
        self.assertNotIn("challenges.cloudflare.com", csp)
        # Every inline script on the home page has to be named by hash, or it does nothing: the two analytics loaders
        # and the intro's line that reads the stored theme before the page paints.
        for script in re.findall(r"<script>(.*?)</script>", s.get("/")[2].decode(), re.S):
            digest = base64.b64encode(hashlib.sha256(script.encode()).digest()).decode()
            self.assertIn(f"'sha256-{digest}'", csp)
        self.assertEqual(headers["strict-transport-security"], "max-age=15552000")
        self.assertEqual(headers["cross-origin-opener-policy"], "same-origin")
        self.assertIn("; Secure", s.request("/api/trace", {"source": "x = 1\n", "timeout": 5})[1]["set-cookie"])
        # Only /embed/ may be framed, and its policy names no analytics host.
        status, headers, _ = s.get("/embed/AbC123_-AbC123_-AbC123")
        self.assertEqual(status, 200)
        self.assertNotIn("x-frame-options", headers)
        csp = headers["content-security-policy"]
        self.assertIn("frame-ancestors *", csp)
        for host in ("clarity", "googletagmanager", "google-analytics", "doubleclick"):
            self.assertNotIn(host, csp)
        for path in ("/", "/s/AbC123_-AbC123_-AbC123", "/api/health", "/privacy"):
            headers = s.get(path)[1]
            self.assertEqual(headers.get("x-frame-options"), "DENY", path)
            self.assertIn("frame-ancestors 'none'", headers["content-security-policy"], path)

    def test_an_expired_visitor_cookie_is_replaced(self):
        s = self.server(CODEVIZ_VISITOR_DAYS="0.00002")            # under 2 seconds
        mine = s.visitor()
        run = {"source": "x = 1\n", "timeout": 5}
        self.assertNotIn("set-cookie", s.request("/api/trace", run, {"cookie": mine})[1])
        time.sleep(2)
        self.assertIn("set-cookie", s.request("/api/trace", run, {"cookie": mine})[1])

    def test_the_address_header_counts_only_from_a_trusted_proxy(self):
        # One run at a time per address: a second address may run while the first is busy, the same address may not.
        def busy_second_run(s, first, second):
            slow = threading.Thread(target=s.run, args=(SLOW,), kwargs={"cf-connecting-ip": first})
            slow.start()
            time.sleep(0.5)
            status, body = s.run("x = 1\n", **{"cf-connecting-ip": second})
            slow.join()
            return status == 429 and body["error"]["code"] == "busy"

        trusted = self.server(CODEVIZ_RUNS_PER_ADDRESS="1", CODEVIZ_CLIENT_IP_HEADER="CF-Connecting-IP")
        self.assertFalse(busy_second_run(trusted, "203.0.113.7", "198.51.100.9"))      # two visitors' addresses
        self.assertTrue(busy_second_run(trusted, "203.0.113.7", "203.0.113.7"))        # the same one
        self.assertTrue(busy_second_run(trusted, "2001:db8:1:2::7", "2001:db8:1:2::9"))   # one IPv6 /64
        self.assertFalse(busy_second_run(trusted, "2001:db8:1:2::7", "2001:db8:1:3::7"))
        self.assertTrue(busy_second_run(trusted, "not an address", "999.1.1.1"))       # nonsense: the connection's own

        untrusted = self.server(CODEVIZ_RUNS_PER_ADDRESS="1", CODEVIZ_CLIENT_IP_HEADER="CF-Connecting-IP",
                                CODEVIZ_TRUSTED_PROXIES="10.0.0.1")
        self.assertTrue(busy_second_run(untrusted, "203.0.113.7", "198.51.100.9"))     # anyone may send the header

    def test_turnstile_check_before_the_visitor_cookie(self):
        fake = FakeSiteverify()
        self.addCleanup(fake.close)
        s = self.server(CODEVIZ_TURNSTILE_SITE_KEY="site-key-for-tests", CODEVIZ_TURNSTILE_SECRET="secret-for-tests",
                        CODEVIZ_TURNSTILE_VERIFY_URL=fake.url)
        status, headers, raw = s.get("/api/health")
        health = json.loads(raw)
        self.assertEqual((health["visitor_check"], health["visitor"]), ({"turnstile": "site-key-for-tests"}, False))
        self.assertNotIn("set-cookie", headers)                   # no cookie without a check
        self.assertIn("https://challenges.cloudflare.com", headers["content-security-policy"])
        status, body = s.run("x = 1\n")
        self.assertEqual((status, body["error"]["code"]), (403, "visitor_check"))
        for token in ("bad", "elsewhere"):                        # failed, or passed on another site's widget
            status, _, raw = s.request("/api/visitor", {"token": token})
            self.assertEqual((status, json.loads(raw)["error"]["code"]), (403, "visitor_check_failed"))
        status, headers, raw = s.request("/api/visitor", {"token": "good"})
        self.assertEqual((status, json.loads(raw)), (200, {"ok": True}))
        self.assertIn("Max-Age=604800", headers["set-cookie"])   # a week
        self.assertEqual({k: fake.seen[-1].get(k) for k in ("secret", "response", "remoteip")},
                         {"secret": "secret-for-tests", "response": "good", "remoteip": "127.0.0.1"})
        cookie = headers["set-cookie"].split(";")[0]
        self.assertEqual(s.run("x = 1\n", cookie=cookie)[1]["status"], "ok")
        self.assertTrue(json.loads(s.request("/api/health", headers={"cookie": cookie})[2])["visitor"])
        fake.close()                                              # Cloudflare cannot be reached
        status, _, raw = s.request("/api/visitor", {"token": "good"})
        self.assertEqual((status, json.loads(raw)["error"]["code"]), (503, "visitor_check_unavailable"))

    def test_checks_per_address_are_limited(self):
        fake = FakeSiteverify()
        self.addCleanup(fake.close)
        s = self.server(CODEVIZ_TURNSTILE_SITE_KEY="k", CODEVIZ_TURNSTILE_SECRET="s", CODEVIZ_TURNSTILE_VERIFY_URL=fake.url,
                        CODEVIZ_CHECKS_PER_ADDRESS_MINUTE="2")
        self.assertEqual([s.request("/api/visitor", {"token": "good"})[0] for _ in range(3)], [200, 200, 429])

    def test_half_a_turnstile_setup_does_not_start(self):
        s = Server(CODEVIZ_TURNSTILE_SITE_KEY="only-the-site-key")
        self.addCleanup(s.close)
        self.assertNotEqual(s.proc.wait(timeout=20), 0)
        self.assertIn("CODEVIZ_TURNSTILE_SECRET", s.stderr())

    def test_the_overload_switch(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        switch = Path(folder.name) / "pause"
        s = self.server(CODEVIZ_PAUSE_FILE=str(switch))
        python = {"source": "x = 1\n"}
        cpp = {"source": CPP, "language": "cpp"}

        def run(body):
            status, _, raw = s.request("/api/trace", body)
            return status, json.loads(raw)

        self.assertEqual(run(python)[0], 200)
        switch.write_text("cpp\n")
        time.sleep(1.1)                                           # read again at most once a second
        status, body = run(cpp)
        self.assertEqual((status, body["error"]["code"]), (503, "language_off"))
        self.assertIn("Python runs still work", body["error"]["message"])
        self.assertEqual(run(python)[0], 200)
        self.assertEqual(json.loads(s.get("/api/health")[2])["paused"], ["cpp"])
        self.assertRegex(s.stderr(), r"trace cpp status=language_off cache=- queue_ms=- run_ms=- ")   # refused before the cache
        switch.write_text("all\nBack at 3 pm,\nafter the exam.\n")
        time.sleep(1.1)
        status, body = run(python)
        self.assertEqual((status, body["error"]["message"]), (503, "Back at 3 pm, after the exam."))
        switch.unlink()
        time.sleep(1.1)
        self.assertEqual(run(cpp)[0], 200)

    def test_metrics_need_their_token(self):
        self.assertEqual(self.server(CODEVIZ_METRICS_TOKEN="").get("/api/metrics")[0], 404)   # no token: no endpoint
        s = self.server(CODEVIZ_METRICS_TOKEN="metrics-token-for-tests", CODEVIZ_MAX_RUNS="1", CODEVIZ_QUEUE_SECONDS="0")
        self.assertEqual(s.get("/api/metrics")[0], 401)
        self.assertEqual(s.request("/api/metrics", headers={"authorization": "Bearer wrong"})[0], 401)
        run = {"source": "a = [2, 1]\na.sort()\n", "pooled": True}
        s.cached("/api/trace", run)
        s.cached("/api/trace", run)                                # a repeat: from the cache
        slow = threading.Thread(target=s.run, args=(SLOW,))
        slow.start()
        time.sleep(0.5)
        self.assertEqual(s.run("y = 2\n")[1]["error"]["code"], "busy")   # the only slot is taken
        slow.join()
        status, headers, raw = s.request("/api/metrics", headers={"authorization": "Bearer metrics-token-for-tests"})
        text = raw.decode()
        self.assertEqual(status, 200)
        self.assertTrue(headers["content-type"].startswith("text/plain"))
        for line in ('codeviz_runs_total{endpoint="trace",language="python",status="ok"} 2',
                     'codeviz_cache_hits_total{endpoint="trace",language="python"} 1',
                     'codeviz_refusals_total{endpoint="trace",language="python",code="busy"} 1',
                     'codeviz_run_seconds_count{language="python"} 2', "codeviz_runs_in_progress 0", "codeviz_sandbox_active 1"):
            self.assertIn(line, text)

    def test_the_run_log_has_no_code_and_no_address(self):
        s = self.server()
        secret = "print('my secret homework 7f3a')\n"
        self.assertEqual(s.run(secret, **{"cf-connecting-ip": "203.0.113.77"})[1]["status"], "ok")
        s.run("raise ValueError('boom 7f3a')\n")
        log = "\n".join(line for line in s.stderr().splitlines() if not line.startswith("INFO:"))   # uvicorn's own start lines
        self.assertRegex(log, r"trace python status=ok cache=miss queue_ms=\d+ run_ms=\d+ total_ms=\d+ bytes=\d+")
        self.assertRegex(log, r"trace python status=error ")
        for leak in ("7f3a", "homework", "127.0.0.1", "203.0.113.77", "codeviz_visitor"):
            self.assertNotIn(leak, log)

    def test_terms_and_privacy_pages(self):
        s = self.server(CODEVIZ_CONTACT="help@example.org", CODEVIZ_CACHE_HOURS="12", CODEVIZ_BUILD_CACHE_HOURS="6")
        status, headers, raw = s.get("/privacy")
        page = raw.decode()
        self.assertEqual(status, 200)
        self.assertTrue(headers["content-type"].startswith("text/html"))
        self.assertIn('<a href="mailto:help@example.org">help@example.org</a>', page)
        self.assertIn("At most 12 hours", page)                  # the cache's real limit
        self.assertIn("Deleted after 6 hours without use", page)  # and the C++ build folders
        self.assertIn("codeviz_visitor", page)
        self.assertNotIn("Error reports", page)                   # no Sentry on this server
        self.assertNotIn("{{", page)
        status, _, raw = s.get("/terms")
        self.assertEqual((status, "{{" in raw.decode(), "help@example.org" in raw.decode()), (200, False, True))
        # The cookies page names every cookie the site actually sets, and the footer links to it from the other pages.
        status, headers, raw = s.get("/cookies")
        page = raw.decode()
        self.assertEqual(status, 200)
        self.assertTrue(headers["content-type"].startswith("text/html"))
        for name in ("codeviz_visitor", "_ga", "_ga_XQWE0R0039", "_clck", "_clsk",
                     "CLID", "MUID", "SRM_B", "MR", "SM", "ANONCHK"):
            self.assertIn(name, page)
        self.assertIn("help@example.org", page)
        self.assertNotIn("{{", page)
        self.assertIn('href="/cookies"', s.get("/privacy")[2].decode())
        self.assertIn('href="/cookies"', s.get("/terms")[2].decode())
        # The clear button's script is inline, so the policy has to name it by hash or the button does nothing at all.
        self.assertIn("Clear these cookies and settings", page)
        csp = headers["content-security-policy"]
        for script in re.findall(r"<script>(.*?)</script>", (ROOT / "backend/pages/cookies.html").read_text(), re.S):
            digest = base64.b64encode(hashlib.sha256(script.encode()).digest()).decode()
            self.assertIn(f"'sha256-{digest}'", csp)
        unnamed = self.server(CODEVIZ_CONTACT="")   # the fallback is for a server that names no address at all
        self.assertIn("no contact address has been set", unnamed.get("/privacy")[2].decode())

    def test_learn_pages(self):
        s = self.server()
        for slug in ("python-visualizer", "cpp-visualizer", "aliasing"):
            status, headers, raw = s.get(f"/learn/{slug}")
            page = raw.decode()
            self.assertEqual(status, 200, slug)
            self.assertTrue(headers["content-type"].startswith("text/html"), slug)
            self.assertIn(f'<link rel="canonical" href="https://runsight.tech/learn/{slug}"', page)
            self.assertIn('href="/?example=', page)             # the page opens a real recording
            self.assertNotIn("{{", page)
        for missing in ("/learn/nope", "/learn/..%2fapp", "/learn/python_visualizer"):
            status, headers, _ = s.get(missing)
            self.assertEqual(status, 404, missing)               # no page, no path escape
            self.assertTrue(headers["content-type"].startswith("application/json"), missing)


    def test_every_page_the_server_writes_says_what_using_it_means(self):
        # One sentence in the footer, linking the three documents it names: the policy pages, the learn pages, the first
        # screen and the 404 page all carry it, and the app draws the same one for the pages React builds.
        # The first screen is served from a page with a body, because that is where the server appends its own text
        # (and the footer line with it); the other pages carry the line in their own footer.
        static = Path(tempfile.mkdtemp(prefix="codeviz-acceptance-")) / "dist"
        static.mkdir()
        (static / "index.html").write_text('<!doctype html><html><body><div id="root"></div></body></html>', encoding="utf-8")
        (static / "embed.html").write_text('<!doctype html><title>RunSight | Shared recording</title>', encoding="utf-8")
        s = self.server(CODEVIZ_STATIC=str(static))
        for path, expected in (("/", 200), ("/terms", 200), ("/privacy", 200), ("/cookies", 200),
                               ("/learn/aliasing", 200), ("/no-such-page", 404)):
            status, _, raw = s.get(path)
            page = raw.decode()
            self.assertEqual(status, expected, path)
            self.assertIn("By using RunSight you accept the", page, path)
            for href in ("/terms", "/privacy", "/cookies"):
                self.assertIn(f'<a href="{href}">', page, path)


class Pieces(unittest.TestCase):
    def test_error_reports_keep_nothing_a_visitor_sent(self):
        event = {"request": {"method": "POST", "url": "https://site/api/trace?x=1", "data": {"source": "secret code"},
                             "headers": {"Cookie": "codeviz_visitor=abc"}, "cookies": {"codeviz_visitor": "abc"},
                             "env": {"REMOTE_ADDR": "203.0.113.5"}},
                 "user": {"ip_address": "203.0.113.5"}, "extra": {"source": "secret code"},
                 "exception": {"values": [{"type": "ValueError", "value": "bad source: secret code",
                                           "stacktrace": {"frames": [{"function": "trace", "vars": {"source": "secret code"}}]}}]},
                 "breadcrumbs": {"values": [{"message": "Tracer failed", "data": {"source": "secret code"}}]}}
        scrubbed = ops.scrub_event(event)
        self.assertNotIn("secret code", json.dumps(scrubbed))
        self.assertNotIn("203.0.113.5", json.dumps(scrubbed))
        self.assertEqual(scrubbed["request"], {"method": "POST", "url": "https://site/api/trace"})
        self.assertEqual(scrubbed["exception"]["values"][0]["type"], "ValueError")
        self.assertEqual(scrubbed["exception"]["values"][0]["stacktrace"]["frames"][0]["function"], "trace")

    def test_error_reports_need_a_dsn_and_the_package(self):
        self.assertFalse(ops.start_error_reports("", "test"))
        saved = sys.modules.get("sentry_sdk")
        sys.modules["sentry_sdk"] = None                          # as if not installed
        try:
            with self.assertLogs("codeviz.backend", "WARNING"):
                self.assertFalse(ops.start_error_reports("https://key@example.invalid/1", "test"))
        finally:
            if saved is None:
                sys.modules.pop("sentry_sdk", None)
            else:
                sys.modules["sentry_sdk"] = saved

    def test_pause_file_words(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "pause"
            pause = ops.Pause(str(path))
            self.assertEqual(pause.now(), (frozenset(), ""))       # no file: nothing paused
            for text, languages in (("cpp", {"cpp"}), ("Python, C++ cpp", {"python", "cpp"}), ("ALL", {"python", "cpp"}),
                                    ("off", set()), ("", set())):
                path.write_text(text + "\n")
                pause.checked = None                                # read now, not a second later
                self.assertEqual(pause.now()[0], languages, text)
            self.assertIsNone(ops.Pause("").refusal("cpp"))

    def test_per_minute(self):
        limit = ops.PerMinute(2)
        self.assertEqual([limit.allow("a"), limit.allow("a"), limit.allow("a"), limit.allow("b")], [True, True, False, True])

    def test_histogram_lines(self):
        h = ops.Histogram((0.1, 1.0))
        for value in (0.05, 0.5, 3):
            h.observe(value)
        self.assertEqual(h.lines("t", [("language", "cpp")]),
                         ['t_bucket{language="cpp",le="0.1"} 1', 't_bucket{language="cpp",le="1.0"} 2',
                          't_bucket{language="cpp",le="+Inf"} 3', 't_sum{language="cpp"} 3.550000', 't_count{language="cpp"} 3'])


class CookieTable(unittest.TestCase):
    """The cookies page counts its own table, and the count has to match: a reader who opens their browser's cookies has
    to find what the page said. Three Microsoft names are set on both clarity.ms and bing.com, so six names come to nine
    cookies."""

    def page(self):
        return (ROOT / "backend" / "pages" / "cookies.html").read_text(encoding="utf-8")

    def rows(self):
        """(cookie, the domains it is set on): a row with no domain is set on this site."""
        return [(name, sorted(set(re.findall(r"<code>([^<]+)</code>", set_by))))
                for name, set_by in re.findall(r'<td><code>(\w+)</code></td><td data-label="Set by">(.*?)</td>', self.page())]

    def test_the_microsoft_cookie_count_matches_the_table(self):
        cookies = {name: domains for name, domains in self.rows() if domains}
        self.assertEqual(len(cookies), 6, cookies)
        self.assertEqual(sum(1 for domains in cookies.values() if len(domains) == 2), 3, cookies)
        self.assertEqual(sum(len(domains) for domains in cookies.values()), 9, cookies)
        self.assertIn("three of those appear on both", self.page())
        self.assertIn("nine Microsoft cookies from six names", self.page())

    def test_five_of_them_are_set_on_this_site(self):
        first_party = [name for name, domains in self.rows() if not domains]
        self.assertEqual(first_party, ["codeviz_visitor", "_ga", "_ga_XQWE0R0039", "_clck", "_clsk"])
        self.assertIn("Five of these are set on this site", self.page())


if __name__ == "__main__":
    unittest.main()
