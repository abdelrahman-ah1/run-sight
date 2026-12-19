"""One address per page: a trailing slash, or the home page's file name, is a 301 to the address the site uses.

The pages live at /learn/<slug>, /terms, /privacy and /cookies, and "/" is the built app with the intro a crawler reads;
none of them answers at a second address. A link from outside the site (hand-typed, or a stale search result) used to
land on the 404 page, and /index.html used to serve the app shell with no heading at all. These tests drive the whole
app, so they cover the middleware and the routes behind it together.
"""
import sys
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

try:
    from backend import app as backend
    from fastapi.testclient import TestClient
except ImportError as exc:  # M1 users who never installed backend/requirements.txt
    raise unittest.SkipTest(f"backend dependencies not installed ({exc}); see backend/requirements.txt")


class OneAddressPerPage(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.client = TestClient(backend.app, follow_redirects=False)

    def test_a_trailing_slash_redirects_to_the_page(self):
        for path in ("/learn/cpp-visualizer/", "/learn/python-visualizer/", "/learn/aliasing/",
                     "/terms/", "/privacy/", "/cookies/"):
            with self.subTest(path=path):
                response = self.client.get(path)
                self.assertEqual(response.status_code, 301, path)
                self.assertEqual(response.headers["location"], path.rstrip("/"))

    def test_the_home_page_file_name_redirects_to_the_home_page(self):
        response = self.client.get("/index.html")
        self.assertEqual(response.status_code, 301)
        self.assertEqual(response.headers["location"], "/")

    def test_the_addresses_the_site_uses_are_not_redirected(self):
        for path in ("/", "/learn/cpp-visualizer", "/terms", "/api/health"):
            with self.subTest(path=path):
                self.assertNotEqual(self.client.get(path).status_code, 301, path)

    def test_a_query_string_survives_the_redirect(self):
        response = self.client.get("/learn/aliasing/?from=newsletter")
        self.assertEqual(response.status_code, 301)
        self.assertEqual(response.headers["location"], "/learn/aliasing?from=newsletter")

    def test_a_post_is_not_redirected(self):
        # A page address is a GET; an API call that happens to end in a slash keeps its own answer rather than a 301,
        # which a client would follow as a GET and lose the body with.
        response = self.client.post("/api/run/", json={})
        self.assertNotEqual(response.status_code, 301)


class CanonicalPath(unittest.TestCase):
    """The rule itself, without a request: what is sent where, and what is left alone."""

    def test_trailing_slashes_are_dropped(self):
        self.assertEqual(backend.canonical_path("/learn/aliasing/"), "/learn/aliasing")
        self.assertEqual(backend.canonical_path("/terms/"), "/terms")

    def test_the_home_page_file_name_is_the_home_page(self):
        self.assertEqual(backend.canonical_path("/index.html"), "/")

    def test_canonical_addresses_and_the_api_are_left_alone(self):
        for path in ("/", "/learn/aliasing", "/terms", "/api/", "/api/run/", "/assets/app.js"):
            with self.subTest(path=path):
                self.assertIsNone(backend.canonical_path(path), path)


if __name__ == "__main__":
    unittest.main()
