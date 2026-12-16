"""Share links (feature 5, Phase 5.2): the on-disk store, upload checks, and the share API.

Store tests need no server. API tests start a local-mode server (no sandbox work) on a free port with its own
token and share folder. Public-mode cookie/visitor-check coverage is in `PublicShares`, which needs a working
sandbox like the other public-server tests.
"""
import asyncio
import gzip
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from backend import shares  # noqa: E402
import sandbox  # noqa: E402

try:
    import uvicorn  # noqa: F401
    HAVE_SERVER = os.name == "posix"
except ImportError:
    HAVE_SERVER = False

TRACE = {"schema_version": "codeviz.trace/1.0", "source": "x = 1\n", "events": []}


def gz(value=TRACE):
    return gzip.compress(json.dumps(value).encode("utf-8"), 6, mtime=0)


class StoreRules(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(prefix="codeviz-shares-")
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.now = [1000.0]
        self.store = shares.ShareStore(self.folder, days=30, clock=lambda: self.now[0])

    def test_save_and_get_round_trip_with_a_safe_id(self):
        blob = gz()
        saved = self.store.save(blob)
        self.assertRegex(saved.id, r"^[A-Za-z0-9_-]{22}$")
        self.assertEqual(saved.expires, 1000.0 + 30 * 86400)
        self.assertEqual(self.store.get(saved.id), blob)
        path = self.folder / f"{saved.id}.json.gz"
        self.assertEqual(path.read_bytes(), blob)
        self.assertEqual([p.name for p in self.folder.glob(".tmp-*")], [])   # atomic write leaves no temp file

    def test_the_delete_token_is_kept_as_a_hash_only(self):
        saved = self.store.save(gz())
        self.assertGreaterEqual(len(saved.token), 30)
        sidecar = self.folder / f"{saved.id}.delete"
        text = sidecar.read_text(encoding="utf-8").strip()
        self.assertEqual(text, shares.token_hash(saved.token))
        self.assertNotIn(saved.token, text)                        # the token itself is never on disk
        self.assertEqual(oct(sidecar.stat().st_mode)[-3:], "600")

    def test_bad_ids_never_reach_the_file_system(self):
        blob = gz()
        saved = self.store.save(blob)
        for bad in ("", "../secret", f"{saved.id}/x", saved.id + "A", "short", "A" * 23, "../" + saved.id, "A" * 22):
            self.assertIsNone(self.store.get(bad), bad)
            self.assertFalse(self.store.delete(bad, saved.token), bad)

    def test_missing_share_is_none(self):
        self.assertIsNone(self.store.get("A" * 22))
        self.assertIsNone(self.store.get("not-valid"))

    def test_expiry_is_checked_on_read_and_the_file_is_removed(self):
        blob = gz()
        saved = self.store.save(blob)
        self.now[0] += 30 * 86400 - 1
        self.assertEqual(self.store.get(saved.id), blob)             # using it does not renew it
        self.now[0] += 1
        self.assertIsNone(self.store.get(saved.id))
        self.assertFalse((self.folder / f"{saved.id}.json.gz").exists())
        self.assertFalse((self.folder / f"{saved.id}.delete").exists())

    def test_a_full_pool_refuses_and_keeps_every_stored_link(self):
        """A link someone already sent keeps working until it expires or is deleted: a full pool refuses, never evicts."""
        blob = gz()
        store = shares.ShareStore(self.folder, days=30, quota_bytes=len(blob) * 2 + 8, clock=lambda: self.now[0])
        first = store.save(blob)
        self.now[0] += 1
        second = store.save(blob)
        self.now[0] += 1
        with self.assertRaises(shares.ShareError) as caught:
            store.save(blob)                                         # no room: refused, nothing removed
        self.assertEqual((caught.exception.status, caught.exception.code), (507, "shares_full"))
        self.assertIsNotNone(store.get(first.id))
        self.assertIsNotNone(store.get(second.id))
        self.assertTrue((self.folder / f"{first.id}.delete").exists())

    def test_one_upload_larger_than_the_whole_pool_is_refused(self):
        store = shares.ShareStore(self.folder, days=30, quota_bytes=10, clock=lambda: self.now[0])
        with self.assertRaises(shares.ShareError) as caught:
            store.save(gz())
        self.assertEqual((caught.exception.status, caught.exception.code), (507, "shares_full"))

    def test_a_refused_visitor_cap_deletes_nothing_and_stores_nothing(self):
        blob = gz()
        size = len(blob)
        store = shares.ShareStore(self.folder, days=30, per_visitor_bytes=size * 2 + 8, clock=lambda: self.now[0])
        a1 = store.save(blob, owner="A")
        self.now[0] += 1
        store.save(blob, owner="A")
        before = sorted(p.name for p in self.folder.glob("*.json.gz"))
        with self.assertRaises(shares.ShareError) as caught:      # cancel: no confirmation, so nothing happens
            store.save(blob, owner="A")
        self.assertEqual((caught.exception.status, caught.exception.code), (429, "visitor_full"))
        self.assertEqual(caught.exception.extra["earliest"]["id"], a1.id)
        self.assertRegex(caught.exception.extra["earliest"]["created_at"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
        self.assertEqual(sorted(p.name for p in self.folder.glob("*.json.gz")), before)

    def test_the_confirmation_deletes_that_visitors_earliest_and_stores_the_new_one(self):
        blob = gz()
        size = len(blob)
        store = shares.ShareStore(self.folder, days=30, per_visitor_bytes=size * 2 + 8, clock=lambda: self.now[0])
        a1 = store.save(blob, owner="A")
        self.now[0] += 1
        a2 = store.save(blob, owner="A")
        self.now[0] += 1
        b1 = store.save(blob, owner="B")
        saved = store.save(blob, owner="A", confirm=a1.id)         # the visitor said yes to exactly this link
        self.assertIsNone(store.get(a1.id))
        self.assertIsNotNone(store.get(a2.id))
        self.assertIsNotNone(store.get(b1.id))                     # never another visitor's
        self.assertIsNotNone(store.get(saved.id))                  # and the new share is stored

    def test_a_confirmation_for_another_visitors_link_deletes_nothing(self):
        blob = gz()
        size = len(blob)
        store = shares.ShareStore(self.folder, days=30, per_visitor_bytes=size * 2 + 8, clock=lambda: self.now[0])
        a1 = store.save(blob, owner="A")
        self.now[0] += 1
        store.save(blob, owner="A")
        self.now[0] += 1
        b1 = store.save(blob, owner="B")
        with self.assertRaises(shares.ShareError) as caught:
            store.save(blob, owner="A", confirm=b1.id)
        self.assertEqual(caught.exception.code, "visitor_full")
        self.assertIsNotNone(store.get(b1.id))
        self.assertIsNotNone(store.get(a1.id))

    def test_a_stale_confirmation_removes_nothing_more(self):
        blob = gz()
        size = len(blob)
        store = shares.ShareStore(self.folder, days=30, per_visitor_bytes=size * 2 + 8, clock=lambda: self.now[0])
        a1 = store.save(blob, owner="A")
        self.now[0] += 1
        a2 = store.save(blob, owner="A")
        self.now[0] += 1
        store.save(blob, owner="A", confirm=a1.id)
        self.now[0] += 1
        with self.assertRaises(shares.ShareError):                 # the same id again: it is gone, so nothing goes
            store.save(blob, owner="A", confirm=a1.id)
        self.assertIsNotNone(store.get(a2.id))

    def test_a_visitor_over_their_cap_is_refused_and_loses_nothing(self):
        blob = gz()
        size = len(blob)
        store = shares.ShareStore(self.folder, days=30, per_visitor_bytes=size * 2 + 8, clock=lambda: self.now[0])
        a1 = store.save(blob, owner="A")
        self.now[0] += 1
        a2 = store.save(blob, owner="A")
        self.now[0] += 1
        b1 = store.save(blob, owner="B")
        self.now[0] += 1
        with self.assertRaises(shares.ShareError) as caught:
            store.save(blob, owner="A")                              # A is at the cap: refused, nothing removed
        self.assertEqual((caught.exception.status, caught.exception.code), (429, "visitor_full"))
        for kept in (a1, a2, b1):
            self.assertIsNotNone(store.get(kept.id))
        self.assertTrue((self.folder / f"{a1.id}.delete").exists())
        # Deleting one of its own, the way the page offers, is what makes room.
        self.assertTrue(store.delete(a1.id, a1.token))
        self.assertIsNotNone(store.save(blob, owner="A"))

    def test_a_visitor_upload_over_their_whole_cap_is_refused(self):
        blob = gz()
        store = shares.ShareStore(self.folder, days=30, per_visitor_bytes=len(blob) - 1, clock=lambda: self.now[0])
        with self.assertRaises(shares.ShareError) as caught:
            store.save(blob, owner="A")
        self.assertEqual((caught.exception.status, caught.exception.code), (429, "visitor_full"))
        self.assertIn("Sharing this needs your earliest link deleted first", caught.exception.message)

    def test_delete_with_the_right_token_removes_the_link(self):
        saved = self.store.save(gz())
        self.assertTrue(self.store.delete(saved.id, saved.token))
        self.assertIsNone(self.store.get(saved.id))
        self.assertFalse((self.folder / f"{saved.id}.json.gz").exists())
        self.assertFalse((self.folder / f"{saved.id}.delete").exists())
        self.assertFalse(self.store.delete(saved.id, saved.token))   # a second delete changes nothing

    def test_a_wrong_or_missing_token_deletes_nothing(self):
        one = self.store.save(gz())
        two = self.store.save(gz())
        for bad in ("", "x", one.token + "x", two.token, "A" * 43, one.token[:-1]):
            self.assertFalse(self.store.delete(one.id, bad), bad)
            self.assertIsNotNone(self.store.get(one.id))
        self.assertIsNotNone(self.store.get(two.id))

    def test_a_share_without_a_token_file_cannot_be_deleted(self):
        saved = self.store.save(gz())
        (self.folder / f"{saved.id}.delete").unlink()
        self.assertFalse(self.store.delete(saved.id, saved.token))
        self.assertIsNotNone(self.store.get(saved.id))

    def test_sweep_removes_expired_shares_and_old_temp_files(self):
        blob = gz()
        old = self.store.save(blob)
        self.now[0] += 29 * 86400
        fresh = self.store.save(blob)
        temp = self.folder / ".tmp-old"
        temp.write_bytes(b"partial")
        os.utime(temp, (self.now[0] - shares.TEMP_AGE - 1, self.now[0] - shares.TEMP_AGE - 1))
        self.now[0] += 2 * 86400
        result = self.store.sweep()
        self.assertEqual(result["removed"], 1)
        self.assertEqual(result["entries"], 1)
        self.assertGreater(result["bytes"], 0)
        self.assertFalse((self.folder / f"{old.id}.json.gz").exists())
        self.assertTrue((self.folder / f"{fresh.id}.json.gz").exists())
        self.assertFalse(temp.exists())

    def test_compressed_size_limit(self):
        store = shares.ShareStore(self.folder, max_compressed=10)
        with self.assertRaises(shares.ShareError) as caught:
            store.save(b"x" * 11)
        self.assertEqual((caught.exception.status, caught.exception.code), (413, "too_large"))

    def test_upload_shape_checks(self):
        shares.check_upload(gz())
        for bad in (b"", b"not gzip", gzip.compress(b"not json"),
                    gz({"schema_version": "other", "events": []}),
                    gz({"schema_version": "codeviz.trace/1.0", "events": {}}),
                    gz({"schema_version": "codeviz.trace/1.0", "events": [{}] * 10001})):
            with self.assertRaises(shares.ShareError) as caught:
                shares.check_upload(bad)
            self.assertEqual((caught.exception.status, caught.exception.code), (422, "invalid_trace"))

    def test_a_cut_off_gzip_stream_is_a_broken_upload_not_an_oversized_one(self):
        whole = gz()
        with self.assertRaises(shares.ShareError) as caught:
            shares.check_upload(whole[:len(whole) // 2])
        self.assertEqual((caught.exception.status, caught.exception.code), (422, "invalid_trace"))

    def test_unpacked_size_limit_stops_a_small_gzip_bomb(self):
        bomb = gzip.compress(b"a" * 1025)
        self.assertLess(len(bomb), 100)
        with self.assertRaises(shares.ShareError) as caught:
            shares.check_upload(bomb, max_unpacked=1024)
        self.assertEqual((caught.exception.status, caught.exception.code), (413, "too_large"))


class LocalServer:
    """A local-mode backend with its own token and share folder, for API tests that need no sandbox."""
    def __init__(self, share=True, **env):
        self.folder = tempfile.TemporaryDirectory(prefix="codeviz-local-")
        self.share_dir = Path(self.folder.name) / "shares"
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
        full = dict(os.environ)
        for key in ("CODEVIZ_PUBLIC", "CODEVIZ_SHARE_DIR", "CODEVIZ_SHARE_DAYS", "CODEVIZ_SHARE_QUOTA_MB",
                    "CODEVIZ_SHARE_VISITOR_MB", "CODEVIZ_SHARES_PER_VISITOR_HOUR", "CODEVIZ_SHARES_PER_ADDRESS_HOUR",
                    "CODEVIZ_METRICS_TOKEN", "CODEVIZ_RUN_LOG", "CODEVIZ_TURNSTILE_SITE_KEY", "CODEVIZ_TURNSTILE_SECRET"):
            full.pop(key, None)
        full["CODEVIZ_TOKEN_FILE"] = str(Path(self.folder.name) / "token")
        full["CODEVIZ_WARM_WORKERS"] = "0"
        if share:
            full["CODEVIZ_SHARE_DIR"] = str(self.share_dir)
        full.update({k: str(v) for k, v in env.items()})
        self.log = open(Path(self.folder.name) / "server.log", "w+b")
        self.proc = subprocess.Popen([sys.executable, "-m", "uvicorn", "backend.app:app", "--host", "127.0.0.1",
                                      "--port", str(self.port)], cwd=ROOT, env=full,
                                     stdout=subprocess.DEVNULL, stderr=self.log)
        self.token = ""
        for _ in range(100):
            if self.proc.poll() is not None:
                break
            try:
                self.token = (Path(self.folder.name) / "token").read_text().strip()
                if self.token and self.request("/api/health")[0] == 200:
                    break
            except OSError:
                pass
            time.sleep(0.1)

    def close(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            self.proc.wait(timeout=10)
        self.log.close()
        self.folder.cleanup()

    def stderr(self):
        self.log.flush()
        return (Path(self.folder.name) / "server.log").read_text(errors="replace")

    def request(self, path, body=None, headers=None):
        heads = {"x-codeviz-token": self.token, **(headers or {})}
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=body,
                                     method="GET" if body is None else "POST", headers=heads)
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.status, {k.lower(): v for k, v in r.headers.items()}, r.read()
        except urllib.error.HTTPError as e:
            return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read()

    def health(self):
        status, _, raw = self.request("/api/health")
        assert status == 200, raw
        return json.loads(raw)

    def post_share(self, value=TRACE, headers=None):
        blob = gz(value)
        heads = {"content-type": "application/json", "content-encoding": "gzip", **(headers or {})}
        return blob, self.request("/api/shares", body=blob, headers=heads)


@unittest.skipUnless(HAVE_SERVER, "needs uvicorn and a POSIX shell")
class ShareAPI(unittest.TestCase):
    def local(self, share=True, **env):
        s = LocalServer(share=share, **env)
        self.addCleanup(s.close)
        self.assertIsNone(s.proc.poll(), s.stderr() if s.proc.poll() is not None else "")
        return s

    def test_health_reports_whether_sharing_is_on(self):
        s = self.local()
        self.assertEqual(s.health()["share"], {"enabled": True, "days": 30})
        off = self.local(share=False)
        self.assertEqual(off.health()["share"], {"enabled": False, "days": 30})

    def test_create_then_read_the_same_compressed_trace(self):
        s = self.local()
        original, (status, headers, raw) = s.post_share()
        self.assertEqual(status, 201)
        body = json.loads(raw)
        share_id = body["id"]
        self.assertRegex(share_id, r"^[A-Za-z0-9_-]{22}$")
        self.assertEqual((body["url"], body["embed_url"]), (f"/s/{share_id}", f"/embed/{share_id}"))
        self.assertRegex(body["expires_at"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
        self.assertEqual((headers["cache-control"], headers["x-robots-tag"]), ("no-store", "noindex"))
        status, headers, stored = s.request(f"/api/shares/{share_id}")
        self.assertEqual(status, 200)
        self.assertEqual(stored, original)
        self.assertEqual(json.loads(gzip.decompress(stored)), TRACE)
        self.assertEqual(headers["content-encoding"], "gzip")
        self.assertEqual(headers["cache-control"], "private, no-store")
        self.assertEqual(headers["x-robots-tag"], "noindex")
        self.assertTrue(headers["content-type"].startswith("application/json"))
        status, headers, again = s.request(f"/api/shares/{share_id}", headers={"accept-encoding": "gzip"})
        self.assertEqual((status, headers["content-encoding"]), (200, "gzip"))
        self.assertEqual(gzip.decompress(again), gzip.decompress(original))

    def test_bad_missing_and_expired_links_are_the_same_404(self):
        s = self.local()
        for bad in ("not-valid-id", "A" * 22):
            status, _, raw = s.request(f"/api/shares/{bad}")
            self.assertEqual((status, json.loads(raw)["error"]["code"]), (404, "share_not_found"))
        _, (status, _, raw) = s.post_share()
        share_id = json.loads(raw)["id"]
        path = s.share_dir / f"{share_id}.json.gz"
        self.assertTrue(path.exists())
        os.utime(path, (0, 0))                                   # older than the 30-day limit
        status, _, raw = s.request(f"/api/shares/{share_id}")
        self.assertEqual((status, json.loads(raw)["error"]["code"]), (404, "share_not_found"))
        self.assertFalse(path.exists())                          # a read removes the expired file

    def test_invalid_uploads_and_bad_headers(self):
        s = self.local()
        no_encoding = s.request("/api/shares", body=gz(), headers={"content-type": "application/json"})
        self.assertEqual((no_encoding[0], json.loads(no_encoding[2])["error"]["code"]), (415, "bad_content_encoding"))
        wrong_type = s.post_share(headers={"content-type": "text/plain"})
        self.assertEqual((wrong_type[1][0], json.loads(wrong_type[1][2])["error"]["code"]), (415, "bad_content_type"))
        bad_gzip = s.request("/api/shares", body=b"not gzip", headers={"content-type": "application/json", "content-encoding": "gzip"})
        self.assertEqual((bad_gzip[0], json.loads(bad_gzip[2])["error"]["code"]), (422, "invalid_trace"))
        empty = s.request("/api/shares", body=b"", headers={"content-type": "application/json", "content-encoding": "gzip"})
        self.assertEqual((empty[0], json.loads(empty[2])["error"]["code"]), (422, "invalid_trace"))
        _, answer = s.post_share({"schema_version": "codeviz.trace/2.0", "events": []})
        self.assertEqual((answer[0], json.loads(answer[2])["error"]["code"]), (422, "invalid_trace"))
        bomb = gzip.compress(b"a" * (shares.MAX_UNPACKED + 1))
        status, _, raw = s.request("/api/shares", body=bomb,
                                   headers={"content-type": "application/json", "content-encoding": "gzip"})
        self.assertEqual((status, json.loads(raw)["error"]["code"]), (413, "too_large"))

    def test_a_full_pool_refuses_a_new_link_and_keeps_the_old_one(self):
        payload = gz()
        quota_mb = (len(payload) + 64) / (1024 * 1024)           # room for one share, not two
        s = self.local(CODEVIZ_SHARE_QUOTA_MB=repr(quota_mb))
        _, (first, _, first_raw) = s.post_share()
        self.assertEqual(first, 201)
        first_id = json.loads(first_raw)["id"]
        _, (second, _, raw) = s.post_share()
        self.assertEqual((second, json.loads(raw)["error"]["code"]), (507, "shares_full"))
        self.assertEqual(s.request(f"/api/shares/{first_id}")[0], 200)   # the stored link still works

    def test_a_visitor_over_their_own_cap_is_refused_with_the_link_a_yes_would_delete(self):
        payload = gz()
        visitor_mb = (len(payload) + 64) / (1024 * 1024)         # room for one link from this browser
        s = self.local(CODEVIZ_SHARE_VISITOR_MB=repr(visitor_mb))
        _, (status, _, raw) = s.post_share()
        self.assertEqual(status, 201)
        first_id = json.loads(raw)["id"]
        _, (status, _, raw) = s.post_share()                     # cancel: no confirmation header
        self.assertEqual((status, json.loads(raw)["error"]["code"]), (429, "visitor_full"))
        earliest = json.loads(raw)["error"]["earliest"]
        self.assertEqual(earliest["id"], first_id)
        self.assertRegex(earliest["created_at"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
        self.assertEqual(s.request(f"/api/shares/{first_id}")[0], 200)      # nothing was deleted
        _, (status, _, raw) = s.post_share(headers={"x-codeviz-confirm-delete": first_id})
        self.assertEqual(status, 201, raw)                       # yes: that link goes and the new one is stored
        self.assertEqual(s.request(f"/api/shares/{first_id}")[0], 404)
        self.assertEqual(s.request(f"/api/shares/{json.loads(raw)['id']}")[0], 200)

    def test_one_upload_larger_than_the_pool_is_still_refused(self):
        payload = gz()
        s = self.local(CODEVIZ_SHARE_QUOTA_MB=repr(len(payload) / 2 / (1024 * 1024)))
        _, (status, _, raw) = s.post_share()
        self.assertEqual((status, json.loads(raw)["error"]["code"]), (507, "shares_full"))

    def test_the_delete_token_removes_a_link_and_nothing_else_can(self):
        s = self.local()
        _, (status, _, raw) = s.post_share()
        self.assertEqual(status, 201)
        body = json.loads(raw)
        share_id, token = body["id"], body.get("delete_token", "")
        self.assertGreaterEqual(len(token), 30)
        _, (status, _, raw) = s.post_share()
        other_id = json.loads(raw)["id"]

        def delete(target, value):
            payload = json.dumps({"token": value}).encode()
            return s.request(f"/api/shares/{target}/delete", body=payload, headers={"content-type": "application/json"})

        # a wrong token, another link's token, and no token at all leave the link alone and answer the same 404
        for bad in ("", "x", token + "x"):
            status, _, raw = delete(share_id, bad)
            self.assertEqual((status, json.loads(raw)["error"]["code"]), (404, "share_not_found"), bad)
            self.assertEqual(s.request(f"/api/shares/{share_id}")[0], 200)
        status, _, raw = delete(other_id, token)                 # one link's token never removes another
        self.assertEqual(status, 404)
        self.assertEqual(s.request(f"/api/shares/{other_id}")[0], 200)
        status, _, raw = delete(share_id, token)
        self.assertEqual((status, json.loads(raw)), (200, {"deleted": True}))
        self.assertEqual(s.request(f"/api/shares/{share_id}")[0], 404)
        self.assertEqual(s.request(f"/api/shares/{other_id}")[0], 200)
        status, _, raw = delete(share_id, token)                 # a second delete changes nothing
        self.assertEqual(status, 404)

    def test_hourly_creation_limits_for_visitor_and_network(self):
        s = self.local(CODEVIZ_SHARES_PER_VISITOR_HOUR="2", CODEVIZ_SHARES_PER_ADDRESS_HOUR="10")
        self.assertEqual([s.post_share()[1][0] for _ in range(3)], [201, 201, 429])
        _, (status, _, raw) = s.post_share()
        self.assertEqual((status, json.loads(raw)["error"]["code"]), (429, "rate_limited"))
        self.assertIn("2 share links", json.loads(raw)["error"]["message"])
        network = self.local(CODEVIZ_SHARES_PER_VISITOR_HOUR="10", CODEVIZ_SHARES_PER_ADDRESS_HOUR="2")
        self.assertEqual([network.post_share()[1][0] for _ in range(3)], [201, 201, 429])
        _, (status, _, raw) = network.post_share()
        self.assertEqual((status, json.loads(raw)["error"]["code"]), (429, "rate_limited"))
        self.assertIn("from your network", json.loads(raw)["error"]["message"])

    def test_disabled_sharing_answers_clearly(self):
        s = self.local(share=False)
        status, _, raw = s.request("/api/shares", body=gz(), headers={"content-type": "application/json", "content-encoding": "gzip"})
        self.assertEqual((status, json.loads(raw)["error"]["code"]), (503, "share_disabled"))
        status, _, raw = s.request("/api/shares/" + "A" * 22)
        self.assertEqual((status, json.loads(raw)["error"]["code"]), (503, "share_disabled"))

    def test_one_log_line_and_metrics_without_the_trace_or_id(self):
        secret = "secret_homework_7f3a"
        s = self.local(CODEVIZ_RUN_LOG="1", CODEVIZ_METRICS_TOKEN="metrics-token-tests")
        blob, (status, _, raw) = s.post_share({"schema_version": "codeviz.trace/1.0", "source": f"print('{secret}')\n", "events": []})
        self.assertEqual(status, 201)
        share_id = json.loads(raw)["id"]
        self.assertEqual(s.request(f"/api/shares/{share_id}")[0], 200)
        log = s.stderr()
        self.assertRegex(log, r"share create status=ok bytes=\d+ total_ms=\d+")
        self.assertRegex(log, r"share read status=ok bytes=\d+ total_ms=\d+")
        for leak in (secret, "print(", share_id):
            self.assertNotIn(leak, log)
        status, _, raw = s.request("/api/metrics", headers={"authorization": "Bearer metrics-token-tests"})
        self.assertEqual(status, 200)
        text = raw.decode()
        self.assertIn('codeviz_shares_total{action="create",outcome="ok"} 1', text)
        self.assertIn('codeviz_shares_total{action="read",outcome="ok"} 1', text)
        # The 500 path too: an unhandled error and an error report name the route, never the id.
        try:
            from backend import app as backend
            from backend import ops as backend_ops
            from starlette.requests import Request
        except ImportError as exc:  # pragma: no cover
            self.skipTest(f"backend dependencies not installed ({exc})")
        report = backend_ops.scrub_event({"request": {"method": "GET", "url": f"https://runsight.tech/api/shares/{share_id}?x=1"},
                                          "user": {"id": "someone"}, "extra": {"note": share_id}})
        self.assertNotIn(share_id, json.dumps(report))
        self.assertEqual(report["request"]["url"], "https://runsight.tech/api/shares/<id>")
        scope = {"type": "http", "method": "GET", "path": f"/api/shares/{share_id}", "raw_path": b"", "query_string": b"",
                 "headers": [], "scheme": "https", "server": ("runsight.tech", 443), "root_path": ""}
        with self.assertLogs("codeviz.backend", level="ERROR") as caught:
            answer = asyncio.run(backend.unexpected_error(Request(scope), RuntimeError("boom")))
        self.assertEqual(answer.status_code, 500)
        self.assertNotIn(share_id, "\n".join(caught.output))
        self.assertIn("/api/shares/<id>", "\n".join(caught.output))

    def test_policy_page_uses_the_share_retention_setting(self):
        try:
            from backend import app as backend
        except ImportError as exc:  # pragma: no cover
            self.skipTest(f"backend dependencies not installed ({exc})")
        privacy = backend.policy_page("privacy").body.decode()
        terms = backend.policy_page("terms").body.decode()
        days = f"{backend.SHARE_DAYS:g}"
        self.assertIn(f"after {days} days", privacy)
        self.assertIn(f"for\n{days} days", terms.replace("\r\n", "\n"))
        self.assertNotIn("{{", privacy + terms)


@unittest.skipUnless(HAVE_SERVER and (sandbox.works() or sandbox.mode() == "on"),
                     "needs uvicorn and a working sandbox")
class PublicShares(unittest.TestCase):
    """Public mode: creating a share gets the visitor cookie, and Turnstile requires a passed check."""
    def test_visitor_cookie_and_turnstile(self):
        from backend.tests.test_public import Server

        def post_raw(server, body, headers=None):
            req = urllib.request.Request(f"http://127.0.0.1:{server.port}/api/shares", data=body, method="POST",
                                         headers={"content-type": "application/json", "content-encoding": "gzip", **(headers or {})})
            try:
                with urllib.request.urlopen(req, timeout=30) as r:
                    return r.status, {k.lower(): v for k, v in r.headers.items()}, r.read()
            except urllib.error.HTTPError as e:
                return e.code, {k.lower(): v for k, v in e.headers.items()}, e.read()

        folder = tempfile.TemporaryDirectory(prefix="codeviz-public-shares-")
        self.addCleanup(folder.cleanup)
        share_dir = str(Path(folder.name) / "shares")
        s = Server(CODEVIZ_SHARE_DIR=share_dir)
        self.addCleanup(s.close)
        status, headers, raw = post_raw(s, gz())
        self.assertEqual(status, 201, raw)
        self.assertIn("set-cookie", headers)
        self.assertRegex(headers["set-cookie"], r"^codeviz_visitor=[\w-]+")
        share_id = json.loads(raw)["id"]
        status, _, raw = s.get(f"/api/shares/{share_id}")
        self.assertEqual(status, 200)
        self.assertNotIn("set-cookie", s.get(f"/api/shares/{share_id}")[1])   # reading a link sets no cookie
        checked = Server(CODEVIZ_SHARE_DIR=share_dir, CODEVIZ_TURNSTILE_SITE_KEY="k", CODEVIZ_TURNSTILE_SECRET="s",
                         CODEVIZ_TURNSTILE_VERIFY_URL="http://127.0.0.1:9/siteverify")
        self.addCleanup(checked.close)
        status, _, raw = post_raw(checked, gz())
        self.assertEqual((status, json.loads(raw)["error"]["code"]), (403, "visitor_check"))


if __name__ == "__main__":
    unittest.main()
