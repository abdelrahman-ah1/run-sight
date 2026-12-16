"""Share links (feature 5): a small on-disk store for compressed trace recordings.

Each share is one gzip-compressed trace JSON file named by a random 22-character id (128 bits). The file's
modification time is its creation time; a share expires after `days` and is removed when read or by a sweep.
The folder is a Docker volume in public mode (deploy/compose.yaml), shared by the blue and green copies.

The server checks the gzip and unpacked sizes and the basic trace shape. It does not run the program, does not
decode or expand a pooled recording, and never treats the trace as markup. The browser still validates the full
trace with parseTrace before showing it. No trace-format change is made here.
"""
from __future__ import annotations

from contextlib import contextmanager
import json
import os
from pathlib import Path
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
MAX_COMPRESSED = 5 * 1024 * 1024      # upload limit, compressed
MAX_UNPACKED = 20 * 1024 * 1024       # same as the browser's replay limit (parseTrace.MAX_BYTES)
QUOTA_BYTES = 512 * 1024 * 1024       # total stored share files
DAY_SECONDS = 24 * 3600
TEMP_AGE = 3600                       # an interrupted write leaves a .tmp- file; remove it after an hour
MAX_EVENTS = 10_000


class ShareError(Exception):
    """A share request that cannot be completed. `status`, `code` and `message` fit the API's error JSON."""
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def _no_constant(value):
    raise ValueError(f"invalid JSON constant {value}")


def valid_id(share_id: str) -> bool:
    return isinstance(share_id, str) and bool(ID_RE.fullmatch(share_id))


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
    if len(raw) > max_unpacked or unpacker.unconsumed_tail or not unpacker.eof:
        raise ShareError(413, "too_large", f"The recording is larger than the {max_unpacked // 1048576} MiB share limit once unpacked.")
    if unpacker.unused_data:
        raise ShareError(422, "invalid_trace", "The upload has extra data after the gzip stream.")
    try:
        text = raw.decode("utf-8")
        data = json.loads(text, parse_constant=_no_constant)
    except (UnicodeDecodeError, ValueError, RecursionError) as exc:
        raise ShareError(422, "invalid_trace", "The upload is not a valid JSON trace.") from exc
    if not isinstance(data, dict) or data.get("schema_version") != "codeviz.trace/1.0" or not isinstance(data.get("events"), list):
        raise ShareError(422, "invalid_trace", "The upload is not a codeviz.trace/1.0 recording.")
    if len(data["events"]) > MAX_EVENTS:
        raise ShareError(422, "invalid_trace", f"The recording has more than {MAX_EVENTS:,} events.")


class ShareStore:
    """Files in one folder: atomic writes, expiry, quota and a sweep."""

    def __init__(self, folder, days: float = 30.0, quota_bytes: int = QUOTA_BYTES,
                 max_compressed: int = MAX_COMPRESSED, max_unpacked: int = MAX_UNPACKED,
                 clock=time.time):
        self.folder = Path(folder)
        self.days = float(days)
        self.max_age = self.days * DAY_SECONDS
        self.quota_bytes = int(quota_bytes)
        self.max_compressed = int(max_compressed)
        self.max_unpacked = int(max_unpacked)
        self.clock = clock
        self.lock = threading.Lock()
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

    def _sweep_locked(self, now: float):
        """Delete expired shares and old temp files. Returns (removed, entries, bytes)."""
        removed = entries = total = 0
        for path in list(self.folder.iterdir()):
            try:
                if path.name.startswith(".tmp-"):
                    if now - path.stat().st_mtime >= TEMP_AGE:
                        path.unlink(missing_ok=True)
                    continue
                name = path.name
                if not name.endswith(".json.gz"):
                    continue
                share_id = name[:-len(".json.gz")]
                if not valid_id(share_id) or not path.is_file():
                    continue
                stat = path.stat()
                if now - stat.st_mtime >= self.max_age:
                    path.unlink(missing_ok=True)
                    removed += 1
                else:
                    entries += 1
                    total += stat.st_size
            except FileNotFoundError:
                continue
            except OSError:
                continue
        return removed, entries, total

    def save(self, compressed: bytes):
        """Store one checked compressed trace. Returns (id, expiry time in seconds since the epoch)."""
        if len(compressed) > self.max_compressed:
            raise ShareError(413, "too_large", f"The compressed recording is larger than the {self.max_compressed // 1048576} MiB share limit.")
        now = self.clock()
        with self._locked():
            _, _, total = self._sweep_locked(now)
            if total + len(compressed) > self.quota_bytes:
                raise ShareError(507, "shares_full", "Share storage is full right now. Try again later.")
            share_id = ""
            for _ in range(10):
                candidate = secrets.token_urlsafe(ID_BYTES)
                if valid_id(candidate) and not (self.folder / f"{candidate}.json.gz").exists():
                    share_id = candidate
                    break
            if not share_id:
                raise ShareError(500, "share_failed", "Could not make a share link. Try again.")
            path = self.folder / f"{share_id}.json.gz"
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
            except OSError as exc:
                if tmp_name:
                    try:
                        os.unlink(tmp_name)
                    except OSError:
                        pass
                raise ShareError(500, "share_failed", "Could not save the share link. Try again.") from exc
            return share_id, now + self.max_age

    def get(self, share_id: str):
        """The stored gzip bytes, or None for a bad, missing or expired id (an expired file is removed)."""
        if not valid_id(share_id):
            return None
        path = self.folder / f"{share_id}.json.gz"
        try:
            stat = path.stat()
        except OSError:
            return None
        if self.clock() - stat.st_mtime >= self.max_age:
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
            return None
        try:
            return path.read_bytes()
        except OSError:
            return None

    def sweep(self):
        """Remove expired shares now. Returns counts for tests and monitoring."""
        now = self.clock()
        with self._locked():
            removed, entries, total = self._sweep_locked(now)
        return {"removed": removed, "entries": entries, "bytes": total}
