"""A missing address gets the site's own page; a missing asset or API path stays a plain 404.

The page itself is backend/pages/404.html, served by the static mount's miss handler. These tests drive that handler
directly, so they need neither a public-mode server nor a working sandbox.
"""
import asyncio
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]

try:
    from backend import app as backend
except ImportError as exc:  # M1 users who never installed backend/requirements.txt
    raise unittest.SkipTest(f"backend dependencies not installed ({exc}); see backend/requirements.txt")


class NotFoundPage(unittest.TestCase):
    def frontend(self):
        static = tempfile.TemporaryDirectory()
        self.addCleanup(static.cleanup)
        Path(static.name, "index.html").write_text("<!doctype html><title>app</title>", encoding="utf-8")
        return backend.Frontend(directory=static.name, html=True)

    def get(self, path):
        scope = {"type": "http", "method": "GET", "path": path, "headers": [(b"accept", b"text/html")]}
        return asyncio.run(self.frontend().get_response(path.lstrip("/"), scope))

    def test_a_missing_page_is_the_sites_own_page(self):
        response = self.get("/no-such-page")
        self.assertEqual(response.status_code, 404)
        self.assertTrue(response.headers["content-type"].startswith("text/html"))
        self.assertEqual(response.headers["cache-control"], "no-store")
        page = response.body.decode()
        # Structure, not wording: the copy and layout are being chosen, so the test checks what the page must always
        # have (a heading, the ways back, a no-index marker) rather than the sentence that happens to be on it today.
        self.assertIn("<h1", page)
        self.assertIn('href="/"', page)                                  # a way back into the app
        self.assertIn('href="/learn/cpp-visualizer"', page)
        self.assertIn('<meta name="robots" content="noindex,follow">', page)   # not a page to index
        self.assertNotIn("<script src", page)                            # nothing loaded from anywhere: no external script
        self.assertEqual(page.count("<script"), 1, "one line, the theme choice")
        self.assertIn("codeviz.theme.v1", page)                          # dark only when the reader chose it in the app
        self.assertNotIn("prefers-color-scheme: dark", page)              # light is the default, not the system's answer

    def test_a_missing_asset_or_api_path_stays_a_plain_404(self):
        for path in ("/assets/gone.js", "/brand/gone.svg", "/api/no-such-endpoint"):
            response = self.get(path)
            self.assertEqual(response.status_code, 404, path)
            self.assertFalse(response.headers["content-type"].startswith("text/html"), path)

    def test_a_path_that_tries_to_escape_is_not_a_page(self):
        # /learn/..%2fapp arrives here decoded as a path with a dot-segment; it must answer like the rest of the app
        # (JSON, the same shape the /learn route uses) rather than with the site's page.
        response = self.get("/learn/../app")
        self.assertEqual(response.status_code, 404)
        self.assertTrue(response.headers["content-type"].startswith("application/json"))
        # An asset path keeps the bare 404 it always had, whatever it tries to reach.
        response = self.get("/assets/../app")
        self.assertEqual(response.status_code, 404)
        self.assertFalse(response.headers["content-type"].startswith("text/html"))

    def test_a_real_file_is_still_served(self):
        scope = {"type": "http", "method": "GET", "path": "/", "headers": [(b"accept", b"text/html")]}
        response = asyncio.run(self.frontend().get_response("index.html", scope))
        self.assertEqual(response.status_code, 200)
        self.assertNotIn("This page isn't here", response.path)   # the app itself, not the 404 page


class SharedPage(unittest.TestCase):
    def test_the_share_shell_is_noindex_and_titled_for_a_recording(self):
        source = ('<!doctype html><title>RunSight | Python and C++ code visualizer</title>'
                  '<meta name="robots" content="index,follow,max-image-preview:large,max-snippet:-1"/>')
        page = backend.shared_page(source)
        self.assertIn('<title>RunSight | Shared recording</title>', page)
        self.assertIn('<meta name="robots" content="noindex"/>', page)
        self.assertNotIn("index,follow", page)

    def test_the_embed_shell_has_no_analytics_scripts(self):
        page = (ROOT / "frontend" / "embed.html").read_text(encoding="utf-8")
        for needle in ("googletagmanager", "GTM-", "clarity", "doubleclick", "google-analytics"):
            self.assertNotIn(needle, page)
        self.assertIn("/src/main.tsx", page)
        self.assertIn('<meta name="robots" content="noindex"/>', page)

    def test_only_the_embed_headers_allow_framing(self):
        main = {k.decode(): v.decode() for k, v in backend.SECURITY_HEADERS}
        embed = {k.decode(): v.decode() for k, v in backend.EMBED_SECURITY_HEADERS}
        self.assertEqual(main["x-frame-options"], "DENY")
        self.assertIn("frame-ancestors 'none'", main["content-security-policy"])
        self.assertNotIn("x-frame-options", embed)
        self.assertIn("frame-ancestors *", embed["content-security-policy"])
        for host in ("clarity", "googletagmanager", "google-analytics", "doubleclick"):
            self.assertNotIn(host, embed["content-security-policy"])


if __name__ == "__main__":
    unittest.main()
