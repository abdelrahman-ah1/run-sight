"""A missing address gets the site's own page; a missing asset or API path stays a plain 404.

The page itself is backend/pages/404.html, served by the static mount's miss handler. These tests drive that handler
directly, so they need neither a public-mode server nor a working sandbox.
"""
import asyncio
from pathlib import Path
import tempfile
import unittest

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
        self.assertNotIn("<script", page)                                # it reads with no JavaScript at all

    def test_a_missing_asset_or_api_path_stays_a_plain_404(self):
        for path in ("/assets/gone.js", "/brand/gone.svg", "/api/no-such-endpoint"):
            response = self.get(path)
            self.assertEqual(response.status_code, 404, path)
            self.assertFalse(response.headers["content-type"].startswith("text/html"), path)

    def test_a_real_file_is_still_served(self):
        scope = {"type": "http", "method": "GET", "path": "/", "headers": [(b"accept", b"text/html")]}
        response = asyncio.run(self.frontend().get_response("index.html", scope))
        self.assertEqual(response.status_code, 200)
        self.assertNotIn("This page isn't here", response.path)   # the app itself, not the 404 page


if __name__ == "__main__":
    unittest.main()
