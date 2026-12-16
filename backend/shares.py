"""Share links (feature 5): a small on-disk store for compressed trace recordings.

Each share is one gzip-compressed trace JSON file named by a random 22-character id (128 bits). The file's
modification time is its creation time; a share expires after `days` and is removed when read or by a sweep.
A share also has a delete token: its hash is kept in a small `<id>.delete` file next to it, so whoever made the
link can remove it early, and a wrong or missing token changes nothing. The folder is a Docker volume in public
mode (deploy/compose.yaml), shared by the blue and green copies.

Storage is bounded twice, and nothing is ever deleted implicitly: a link someone has already sent keeps working
until it expires, its maker deletes it, or its maker says so in as many words. One visitor (the id the hourly
limits already use) may hold `per_visitor_bytes`. Past that, `save` refuses with the refusal carrying the id and
creation date of that visitor's earliest link, and a second request that names that same id may delete exactly it
and store the new share in one action; anything else (no confirmation, another visitor's id, a stale id) deletes
nothing. The pool itself is `quota_bytes`; when it is full, new links are refused and nothing is removed.

The server checks the gzip and unpacked sizes and the basic trace shape. It does not run the program, does not
decode or expand a pooled recording, and never treats the trace as markup. The browser still validates the full
trace with parseTrace before showing it. No trace-format change is made here.
"""
from __future__ import annotations

from collections import namedtuple
from contextlib import contextmanager
import hashlib
import hmac
import json
import os
from pathlib import Path
from backend.traceversion import TRACE_SCHEMA
import re
import secrets
import tempfile
import threading
import time
import zlib

try:  # POSIX only: one writer at a time across the blue and green containers; Windows has one process.
    import fcntl
except ImportError:  # pragma: no cover - Windows local development
    fcntl = None

ID_BYTES = 16                         # 128 bits -> 22 URL-safe characters
ID_RE = re.compile(r"^[A-Za-z0-9_-]{22}$")
TOKEN_BYTES = 24                      # 192 bits for the delete token: guessing one is not a thing to worry about
MAX_COMPRESSED = 5 * 1024 * 1024      # upload limit, compressed
MAX_UNPACKED = 20 * 1024 * 1024       # same as the browser's replay limit (parseTrace.MAX_BYTES)
QUOTA_BYTES = 512 * 1024 * 1024       # total stored share files
PER_VISITOR_BYTES = 20 * 1024 * 1024  # one visitor's own links
DAY_SECONDS = 24 * 3600
TEMP_AGE = 3600                       # an interrupted write leaves a .tmp- file; remove it after an hour
MAX_EVENTS = 10_000
DATA_SUFFIX = ".json.gz"
DELETE_SUFFIX = ".delete"             # a share's delete-token hash, next to it

# One stored share: what the API answers with, and what a sweep needs to know about a file.
Saved = namedtuple("Saved", "id expires token")
Entry = namedtuple("Entry", "id path size mtime")


class ShareError(Exception):
    """A share request that cannot be completed. `status`, `code` and `message` fit the API's error JSON; `extra` adds
    fields to it (the visitor cap's refusal names the link a confirmation would delete)."""
    def __init__(self, status: int, code: str, message: str, extra=None):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.extra = dict(extra or {})


def _no_constant(value):
    raise ValueError(f"invalid JSON constant {value}")


def valid_id(share_id: str) -> bool:
    return isinstance(share_id, str) and bool(ID_RE.fullmatch(share_id))


def iso_time(stamp: float) -> str:
    """A time for the API and the page: UTC, seconds, no locale. The share page prints dates the same way."""
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(stamp))


def token_hash(token: str) -> str:
    """What the server keeps of a delete token. The token itself is only ever in the answer to its creator."""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def check_upload(compressed: bytes, max_unpacked: int = MAX_UNPACKED) -> None:
    """Check one gzip-compressed trace upload, or raise ShareError.

    The gzip stream is unpacked with an output limit, so a small file cannot expand without bound. The JSON must
    be a trace object with the documented version and an events list. Full field checks stay in the browser's
    parseTrace, which rejects anything malformed before the replay starts.
    """
    if not compressed:
        raise ShareError(422, "invalid_trace", "The upload is empty.")
    unpacker = zlib.decompressobj(16 + zlib.MAX_WBITS)      # gzip header + deflate payload
    try:
        raw = unpacker.decompress(compressed, max_unpacked + 1)
    except zlib.error as exc:
        raise ShareError(422, "invalid_trace", "Send a valid gzip-compressed trace file.") from exc
    if len(raw) > max_unpacked or unpacker.unconsumed_tail:
        raise ShareError(413, "too_large", f"The recording is larger than the {max_unpacked // 1048576} MiB share limit once unpacked.")
    if not unpacker.eof:
        # A cut-off stream is a broken upload, not an oversized one: say which it is.
        raise ShareError(422, "invalid_trace", "Send a valid gzip-compressed trace file.")
    if unpacker.unused_data:
        raise ShareError(422, "invalid_trace", "The upload has extra data after the gzip stream.")
    try:
        text = raw.decode("utf-8")
        data = json.loads(text, parse_constant=_no_constant)
    except (UnicodeDecodeError, ValueError, RecursionError) as exc:
        raise ShareError(422, "invalid_trace", "The upload is not a valid JSON trace.") from exc
    if not isinstance(data, dict) or data.get("schema_version") != TRACE_SCHEMA or not isinstance(data.get("events"), list):
        raise ShareError(422, "invalid_trace", f"The upload is not a {TRACE_SCHEMA} recording.")
    if len(data["events"]) > MAX_EVENTS:
        raise ShareError(422, "invalid_trace", f"The recording has more than {MAX_EVENTS:,} events.")


class ShareStore:
    """Files in one folder: atomic writes, expiry, quotas, delete tokens and a sweep."""

    def __init__(self, folder, days: float = 30.0, quota_bytes: int = QUOTA_BYTES,
                 max_compressed: int = MAX_COMPRESSED, max_unpacked: int = MAX_UNPACKED,
                 per_visitor_bytes: int = PER_VISITOR_BYTES, clock=time.time):
        self.folder = Path(folder)
        self.days = float(days)
        self.max_age = self.days * DAY_SECONDS
        self.quota_bytes = int(quota_bytes)
        self.max_compressed = int(max_compressed)
        self.max_unpacked = int(max_unpacked)
        self.per_visitor_bytes = int(per_visitor_bytes)
        self.clock = clock
        self.lock = threading.Lock()
        # Which visitor made which share, so their own cap can be counted. Kept in memory only: it names a browser,
        # and the privacy page says the server does not store that. After a restart the links it held count as
        # nobody's, so a visitor starts again with an empty cap while the pool check still holds.
        self.owners = {}
        self.folder.mkdir(parents=True, exist_ok=True)

    @contextmanager
    def _locked(self):
        """One writer at a time in this process and, where flock works, across the two containers."""
        with self.lock:
            fd = None
            if fcntl is not None:
                try:
                    fd = os.open(self.folder / ".lock", os.O_CREAT | os.O_RDWR, 0o600)
                    fcntl.flock(fd, fcntl.LOCK_EX)
                except OSError:
                    if fd is not None:
                        os.close(fd)
                    fd = None
            try:
                yield
            finally:
                if fd is not None:
                    try:
                        fcntl.flock(fd, fcntl.LOCK_UN)
                    finally:
                        os.close(fd)

    def _data_path(self, share_id: str) -> Path:
        return self.folder / f"{share_id}{DATA_SUFFIX}"

    def _token_path(self, share_id: str) -> Path:
        return self.folder / f"{share_id}{DELETE_SUFFIX}"

    def _scan_locked(self, now: float):
        """Remove expired shares and old temp files. Returns (live entries oldest first, removed count)."""
        removed = 0
        live = []
        expired = []
        for path in list(self.folder.iterdir()):
            try:
                name = path.name
                if name.startswith(".tmp-"):
                    if now - path.stat().st_mtime >= TEMP_AGE:
                        path.unlink(missing_ok=True)
                    continue
                if name.endswith(DELETE_SUFFIX):
                    continue                                   # swept with its share
                if not name.endswith(DATA_SUFFIX):
                    continue
                share_id = name[:-len(DATA_SUFFIX)]
                if not valid_id(share_id) or not path.is_file():
                    continue
                stat = path.stat()
                if now - stat.st_mtime >= self.max_age:
                    expired.append(share_id)
                else:
                    live.append(Entry(share_id, path, stat.st_size, stat.st_mtime))
            except FileNotFoundError:
                continue
            except OSError:
                continue
        for share_id in expired:
            self._remove_locked(share_id)
            removed += 1
        live.sort(key=lambda e: (e.mtime, e.id))
        return live, removed

    def _remove_locked(self, share_id: str) -> None:
        """Delete one share and its delete token. Missing files are fine: a delete may race a sweep."""
        for path in (self._data_path(share_id), self._token_path(share_id)):
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
        self.owners.pop(share_id, None)

    def _check_room_locked(self, size: int, owner: str | None, confirm: str | None) -> None:
        """Refuse a share that does not fit, or return.

        A visitor at their own cap is refused, and the refusal names their earliest link. Only a request that names
        that same id deletes it, and only then is it deleted, in the same action that stores the new share. A missing
        confirmation, another visitor's id, or an id that is no longer the earliest all delete nothing.
        """
        entries, _ = self._scan_locked(self.clock())
        total = sum(e.size for e in entries)

        if owner is not None and self.per_visitor_bytes > 0:
            mine = [e for e in entries if self.owners.get(e.id) == owner]
            held = sum(e.size for e in mine)
            if held + size > self.per_visitor_bytes:
                earliest = min(mine, key=lambda e: (e.mtime, e.id)) if mine else None
                if earliest is not None and confirm == earliest.id:
                    self._remove_locked(earliest.id)      # the visitor named this link, so exactly this one goes
                    total -= earliest.size
                    held -= earliest.size
                if held + size > self.per_visitor_bytes:
                    limit = self.per_visitor_bytes // 1048576
                    raise ShareError(429, "visitor_full",
                                     f"Your share links already hold {limit} MiB, which is as much as one visitor may keep. "
                                     "Sharing this needs your earliest link deleted first.",
                                     extra={"earliest": {"id": earliest.id, "created_at": iso_time(earliest.mtime)}
                                            if earliest is not None else None})

        if total + size > self.quota_bytes:
            raise ShareError(507, "shares_full", "Share storage is full right now. Try again later.")

    def save(self, compressed: bytes, owner: str | None = None, confirm: str | None = None):
        """Store one checked compressed trace. Returns Saved(id, expiry time, delete token).

        `confirm` is the id of the visitor's own earliest link, taken from a previous refusal: giving it is how the
        visitor agrees that link may be deleted to make room. It is checked against the store, never trusted.
        """
        if len(compressed) > self.max_compressed:
            raise ShareError(413, "too_large", f"The compressed recording is larger than the {self.max_compressed // 1048576} MiB share limit.")
        now = self.clock()
        with self._locked():
            self._check_room_locked(len(compressed), owner, confirm)
            share_id = ""
            for _ in range(10):
                candidate = secrets.token_urlsafe(ID_BYTES)
                if valid_id(candidate) and not self._data_path(candidate).exists():
                    share_id = candidate
                    break
            if not share_id:
                raise ShareError(500, "share_failed", "Could not make a share link. Try again.")
            token = secrets.token_urlsafe(TOKEN_BYTES)
            path = self._data_path(share_id)
            tmp_name = ""
            try:
                with tempfile.NamedTemporaryFile(dir=self.folder, prefix=".tmp-", delete=False) as tmp:
                    tmp_name = tmp.name
                    tmp.write(compressed)
                    tmp.flush()
                    os.fsync(tmp.fileno())
                os.chmod(tmp_name, 0o600)
                os.utime(tmp_name, (now, now))
                os.replace(tmp_name, path)
                token_path = self._token_path(share_id)
                with open(token_path, "w", encoding="utf-8") as handle:
                    handle.write(token_hash(token))
                os.chmod(token_path, 0o600)
                os.utime(token_path, (now, now))
            except OSError as exc:
                if tmp_name:
                    try:
                        os.unlink(tmp_name)
                    except OSError:
                        pass
                self._remove_locked(share_id)
                raise ShareError(500, "share_failed", "Could not save the share link. Try again.") from exc
            if owner is not None:
                self.owners[share_id] = owner
            return Saved(share_id, now + self.max_age, token)

    def get(self, share_id: str):
        """The stored gzip bytes, or None for a bad, missing or expired id (an expired file is removed)."""
        if not valid_id(share_id):
            return None
        path = self._data_path(share_id)
        try:
            stat = path.stat()
        except OSError:
            return None
        if self.clock() - stat.st_mtime >= self.max_age:
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
            self._remove_locked(share_id)
            return None
        try:
            return path.read_bytes()
        except OSError:
            return None

    def delete(self, share_id: str, token: str) -> bool:
        """Remove one share when `token` is its delete token. Anything else changes nothing and returns False."""
        if not valid_id(share_id) or not isinstance(token, str) or not token:
            return False
        with self._locked():
            if self.get(share_id) is None:
                return False
            try:
                kept = self._token_path(share_id).read_text(encoding="utf-8").strip()
            except OSError:
                return False                                  # no token on file: nothing can delete it
            if not hmac.compare_digest(kept.encode("utf-8"), token_hash(token).encode("utf-8")):
                return False
            self._remove_locked(share_id)
            return True

    def sweep(self):
        """Remove expired shares now. Returns counts for tests and monitoring."""
        now = self.clock()
        with self._locked():
            live, removed = self._scan_locked(now)
            total = sum(e.size for e in live)
        return {"removed": removed, "entries": len(live), "bytes": total}
