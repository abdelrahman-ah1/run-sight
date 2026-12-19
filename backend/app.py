"""Backend: a thin FastAPI layer over the recorders (trace_capture.capture(), cpp_trace.capture_cpp()).

What it does: receive source code, run the recorder once, return the trace JSON.
What it does NOT do: lay anything out or keep state between requests.

Two ways to run it (see README):
- Local (default): bound to 127.0.0.1 for one person. Because a web page you visit could try to POST code to localhost,
  every /api request needs a local Host header, an allowed Origin when present, and this session's token.
- Public (CODEVIZ_PUBLIC=1): a server for anyone. Every run is sandboxed (sandbox.py; the server will not start without
  a working sandbox), each visitor gets a limited number of runs, runs wait briefly in a queue when all slots are busy,
  and the built frontend is served from the same address.
"""
import asyncio
import base64
import gzip
import hashlib
import hmac
import html
import ipaddress
import json
import logging
import os
import secrets
from pathlib import Path
import sys
import threading
import time
from urllib.parse import urlsplit

from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.responses import RedirectResponse
from starlette.concurrency import run_in_threadpool
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import HTMLResponse, JSONResponse, PlainTextResponse, Response
from fastapi.staticfiles import StaticFiles
from starlette.exceptions import HTTPException as StarletteHTTPException
from typing import Literal, Optional

from pydantic import BaseModel, Field

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
from trace_capture import capture, count, keep_warm  # noqa: E402  (needs ROOT on sys.path first)
from cpp_trace import NATIVE_WINDOWS, capture_cpp, count_cpp, find_gcov, find_tools, tool_version, warm_precompiled_headers  # noqa: E402
import cpp_trace  # noqa: E402
import sandbox  # noqa: E402
import trace_pool  # noqa: E402
from backend.run_cache import KEPT_STATUSES, RunCache, pack, status_of, unstable  # noqa: E402
from backend import ops  # noqa: E402
from backend import shares  # noqa: E402
from backend.traceversion import TRACE_SCHEMA, TRACE_VERSION  # noqa: E402
# The app version has one home: frontend/package.json, the same file the frontend build reads. A release bumps it there
# and both footers follow.
APP_VERSION = json.loads((ROOT / "frontend" / "package.json").read_text(encoding="utf-8"))["version"]
APP_VERSION_SHORT = ".".join(APP_VERSION.split(".")[:2])     # "1.2"
from backend.complexity import analyze as analyze_complexity  # noqa: E402
from backend.cpp_complexity import analyze as analyze_cpp_complexity  # noqa: E402

# Where the example programs live. Each .py file is one example.
EXAMPLE_DIRS = [ROOT / "fixtures", ROOT / "frontend" / "programs", ROOT / "backend" / "examples"]
CPP_EXAMPLE_DIR = ROOT / "backend" / "cpp_examples"
# Hosts the browser may use to reach this server, and pages allowed to call it.
# The Vite dev server proxies /api, so the Origin is the dev server's address.
LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1"}
DEFAULT_ORIGINS = ["http://127.0.0.1:5173", "http://localhost:5173",
                   "http://127.0.0.1:4173", "http://localhost:4173"]
MAX_BODY_BYTES = 300_000          # source is capped at 64 KiB and stdin at 8 KiB by capture()
PUBLIC = os.environ.get("CODEVIZ_PUBLIC", "").strip().lower() in ("1", "true", "yes", "on")
# Runs at once on the whole server: 2 keeps a laptop responsive; a public server uses its processors.
MAX_CONCURRENT_RUNS = int(os.environ.get("CODEVIZ_MAX_RUNS") or (max(2, os.cpu_count() or 2) if PUBLIC else 2))
# Public only: how long a run waits for a free slot before "busy", runs at once per visitor, runs per visitor per minute.
QUEUE_SECONDS = float(os.environ.get("CODEVIZ_QUEUE_SECONDS") or (20 if PUBLIC else 0))
RUNS_PER_CLIENT = int(os.environ.get("CODEVIZ_RUNS_PER_CLIENT") or 2)
RUNS_PER_MINUTE = int(os.environ.get("CODEVIZ_RUNS_PER_MINUTE") or 60)
# Public only: the same two limits for everyone behind one network address. Many visitors can share an address (a campus
# or lab network, a mobile carrier), and each visitor is told apart by an anonymous cookie, so these are much larger.
RUNS_PER_ADDRESS = int(os.environ.get("CODEVIZ_RUNS_PER_ADDRESS") or 32)
RUNS_PER_ADDRESS_MINUTE = int(os.environ.get("CODEVIZ_RUNS_PER_ADDRESS_MINUTE") or 600)
# Signs the visitor cookie. Random at each start by default (visitors then get new ids after a restart); servers behind
# one address share their visitors only if they are given the same CODEVIZ_SECRET.
VISITOR_SECRET = os.environ.get("CODEVIZ_SECRET", "").encode() or secrets.token_bytes(32)
VISITOR_COOKIE = "codeviz_visitor"
# Public only: the paths that run a program or create a share link. Without Turnstile, the visitor cookie is given on
# one of these, not when the browser only reads a page or calls /api/health.
VISITOR_RUN_PATHS = ("/api/trace", "/api/count", "/api/shares")
STATIC_DIR = Path(os.environ.get("CODEVIZ_STATIC") or ROOT / "frontend" / "dist")
# Memory for the repeat-run cache (backend/run_cache.py), in MB. On by default in public mode only: a local program may
# read your own files, which can change between two runs of the same source.
CACHE_MB = float(os.environ.get("CODEVIZ_CACHE_MB") or (64 if PUBLIC else 0))
CACHE_HOURS = float(os.environ.get("CODEVIZ_CACHE_HOURS") or 24)


def setting_on(name, default=False):
    value = (os.environ.get(name) or "").strip().lower()
    return value in ("1", "true", "yes", "on") if value else default


# Public only: the visitor's address, for the per-address limits. By default the connection's own address (or, with
# uvicorn's --proxy-headers, X-Forwarded-For from a proxy in FORWARDED_ALLOW_IPS). Behind Cloudflare, name the header it
# sets (CODEVIZ_CLIENT_IP_HEADER=CF-Connecting-IP): it is believed only on connections from CODEVIZ_TRUSTED_PROXIES (the
# local proxy that Cloudflare's tunnel talks to), so a visitor cannot pick an address by sending the header. IPv6
# addresses count by their /64 network, which one home or phone usually gets whole.
CLIENT_IP_HEADER = os.environ.get("CODEVIZ_CLIENT_IP_HEADER", "").strip().lower()
TRUSTED_PROXIES = [ipaddress.ip_network(p.strip(), strict=False)
                   for p in (os.environ.get("CODEVIZ_TRUSTED_PROXIES") or "127.0.0.1,::1").split(",") if p.strip()]
# Visitors reach this server over HTTPS through a proxy that ends TLS (Cloudflare): cookies get Secure, and answers ask
# browsers to keep using HTTPS (HSTS).
HTTPS = setting_on("CODEVIZ_HTTPS")
# Public only, optional: Cloudflare Turnstile. With both keys set, a browser gets its visitor cookie only after an
# invisible check (POST /api/visitor), and runs without a valid cookie are refused, so a script cannot become a new
# visitor, with fresh limits, on every request. The secret belongs in the server's environment file, never in the repo.
TURNSTILE_SITE_KEY = os.environ.get("CODEVIZ_TURNSTILE_SITE_KEY", "").strip()
TURNSTILE_SECRET = os.environ.get("CODEVIZ_TURNSTILE_SECRET", "").strip()
TURNSTILE = PUBLIC and bool(TURNSTILE_SITE_KEY) and bool(TURNSTILE_SECRET)
TURNSTILE_VERIFY_URL = os.environ.get("CODEVIZ_TURNSTILE_VERIFY_URL") or "https://challenges.cloudflare.com/turnstile/v0/siteverify"
CHECKS_PER_ADDRESS_MINUTE = int(os.environ.get("CODEVIZ_CHECKS_PER_ADDRESS_MINUTE") or 120)
# How long a visitor cookie lasts: a week when it proves a passed check, a year when it only tells browsers apart.
VISITOR_DAYS = float(os.environ.get("CODEVIZ_VISITOR_DAYS") or (7 if TURNSTILE else 365))
# Monitoring: GET /api/metrics answers only with "Authorization: Bearer <this>"; without it the endpoint does not exist.
METRICS_TOKEN = os.environ.get("CODEVIZ_METRICS_TOKEN", "").strip()
# The overload switch (backend/ops.py, Pause): a file naming the languages to pause. Unset: no switch.
PAUSE = ops.Pause(os.environ.get("CODEVIZ_PAUSE_FILE", "").strip())
# One log line per answer: endpoint, language, status, times and size, never code, input or addresses. On in public mode.
RUN_LOG = setting_on("CODEVIZ_RUN_LOG", PUBLIC)
# Named on the terms and privacy pages (public mode).
CONTACT = os.environ.get("CODEVIZ_CONTACT", "support@runsight.tech").strip()
# Optional error reports to Sentry, scrubbed of anything a visitor sent (backend/ops.py, scrub_event).
SENTRY_DSN = os.environ.get("CODEVIZ_SENTRY_DSN", "").strip()


def positive_env(name, default, cast=float):
    """A positive number from the environment, or `default` when it is unset or unusable."""
    try:
        value = cast(os.environ.get(name) or default)
    except (TypeError, ValueError):
        return default
    return value if value > 0 else default


# Share links (feature 5). Off unless CODEVIZ_SHARE_DIR names a folder; deploy/compose.yaml sets it to the shared volume.
SHARE_DIR = os.environ.get("CODEVIZ_SHARE_DIR", "").strip()
SHARE_DAYS = positive_env("CODEVIZ_SHARE_DAYS", 30.0, float)
SHARE_QUOTA_BYTES = int(positive_env("CODEVIZ_SHARE_QUOTA_MB", 512.0, float) * 1024 * 1024)
SHARE_VISITOR_BYTES = int(positive_env("CODEVIZ_SHARE_VISITOR_MB", 20.0, float) * 1024 * 1024)
SHARE_PER_VISITOR_HOUR = int(positive_env("CODEVIZ_SHARES_PER_VISITOR_HOUR", 20, int))
SHARE_PER_ADDRESS_HOUR = int(positive_env("CODEVIZ_SHARES_PER_ADDRESS_HOUR", 200, int))


log = logging.getLogger("codeviz.backend")

# A missing, read-only or wrongly owned share folder leaves sharing off; it never stops the server, because runs,
# replays and every page work without it, and /api/health says so (share.enabled false).
_share_store = None
if SHARE_DIR:
    try:
        _share_store = shares.ShareStore(SHARE_DIR, days=SHARE_DAYS, quota_bytes=SHARE_QUOTA_BYTES,
                                         per_visitor_bytes=SHARE_VISITOR_BYTES)
    except OSError as exc:
        log.warning("Share links are off: cannot use %s (%s: %s)", SHARE_DIR, type(exc).__name__, exc)


def share_info():
    """What the page may show about share links. The folder itself and its quota stay private."""
    days = int(SHARE_DAYS) if SHARE_DAYS.is_integer() else SHARE_DAYS
    return {"enabled": _share_store is not None, "days": days}


def start_share_sweeper():
    """Sweep expired shares at startup and once an hour. Returns a stop function for shutdown."""
    if _share_store is None:
        return lambda: None
    try:
        _share_store.sweep()
    except Exception as exc:  # a storage problem must not stop the server from serving runs
        log.warning("Could not sweep share links at startup (%s)", type(exc).__name__)
    stop = threading.Event()

    def loop():
        while not stop.wait(3600):
            try:
                _share_store.sweep()
            except Exception as exc:
                log.warning("Could not sweep share links (%s)", type(exc).__name__)

    threading.Thread(target=loop, name="codeviz-share-sweep", daemon=True).start()
    return stop.set


def allowed_origins():
    extra = os.environ.get("CODEVIZ_ORIGINS", "")
    return set(DEFAULT_ORIGINS) | {o.strip() for o in extra.split(",") if o.strip()}


# One tracer run is a whole Python process. A small cap keeps a laptop responsive.
# acquire(blocking=False) means extra requests get a quick 429 instead of piling up.
_slots = threading.BoundedSemaphore(MAX_CONCURRENT_RUNS)

# Per-session token. At startup the server makes a random token and writes it to a file only
# your user can read; the Vite dev/preview proxy reads that file and adds it to every /api
# request. A web page cannot read your files, so a page that reaches the backend without going
# through your own proxy (for example another local app on an allowed port) is refused.
# This does not stop programs already running as your user: they can read the file too.
TOKEN_HEADER = "x-codeviz-token"


def token_path():
    return Path(os.environ.get("CODEVIZ_TOKEN_FILE") or ROOT / ".codeviz-token")


def acquire_token_file(path):
    """Make a random token and write it to `path`, holding an exclusive lock on the file for as long
    as this process lives. The operating system drops the lock when the process ends, even if it
    crashes, so there is no pid to go stale and two backends cannot both own one file.
    Returns (token, open file descriptor). Raises RuntimeError when another backend holds it."""
    fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        if os.name == "nt":
            import msvcrt
            # Lock one byte far past the token, so reading the token (the Vite proxy) stays possible.
            os.lseek(fd, 1 << 20, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            os.lseek(fd, 0, os.SEEK_SET)
        else:
            import fcntl
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        os.close(fd)
        raise RuntimeError(
            f"Another Code Visualizer backend is already running with the token file {path}. "
            "Stop it, or give this one its own CODEVIZ_TOKEN_FILE and start its Vite server with the same variable.")
    token = secrets.token_urlsafe(32)
    os.ftruncate(fd, 0)
    os.write(fd, token.encode("ascii"))
    return token, fd


# Make the precompiled <bits/stdc++.h> (cpp_trace.precompiled_stdcxx) in the background at start, so the first visitor
# whose program includes it does not wait about 10 s for it. On by default in public mode; CODEVIZ_WARM=1/0 overrides.
WARM_AT_START = os.environ.get("CODEVIZ_WARM", "1" if PUBLIC else "0").strip().lower() in ("1", "true", "yes", "on")
# Python workers kept started and waiting (trace_capture.WarmPool), for recording and for counting each: a small run then
# skips the interpreter start and the worker's imports. Each still serves one run and ends. 2 by default in public mode.
WARM_WORKERS = int(os.environ.get("CODEVIZ_WARM_WORKERS") or (2 if PUBLIC else 0))


@asynccontextmanager
async def lifespan(_app):
    if RUN_LOG:
        ops.start_run_log()
    ops.start_error_reports(SENTRY_DSN, os.environ.get("CODEVIZ_ENVIRONMENT") or ("production" if PUBLIC else "local"))
    if WARM_AT_START:
        threading.Thread(target=warm_precompiled_headers, name="codeviz-warm", daemon=True).start()
    if PUBLIC:
        # Nothing to share with a local proxy: no token. But never run strangers' code outside the sandbox.
        if not sandbox.works() or sandbox.mode() == "off":
            raise RuntimeError("CODEVIZ_PUBLIC=1 needs a working sandbox, and bubblewrap cannot start one here "
                               "(see backend/README.md, Deploying). The server will not start without it.")
        if bool(TURNSTILE_SITE_KEY) != bool(TURNSTILE_SECRET):
            raise RuntimeError("Set both CODEVIZ_TURNSTILE_SITE_KEY and CODEVIZ_TURNSTILE_SECRET to turn on the visitor "
                               "check, or neither.")
        if sandbox.status()["nested_namespaces"] != "blocked":
            log.warning("This bubblewrap cannot stop runs from making namespaces of their own (it needs version 0.8 or "
                        "later); runs are sandboxed without that guard.")
        if not CONTACT:
            log.warning("CODEVIZ_CONTACT is not set: the terms and privacy pages show no contact address.")
        os.environ["CODEVIZ_SANDBOX"] = "on"     # and if it stops working later, runs are refused, never unsandboxed
        _app.state.token = None
        keep_warm(WARM_WORKERS)
        stop_shares = start_share_sweeper()
        try:
            yield
        finally:
            keep_warm(0)
            stop_shares()
        return
    token, fd = acquire_token_file(token_path())
    _app.state.token = token
    keep_warm(WARM_WORKERS)
    stop_shares = start_share_sweeper()
    try:
        yield
    finally:
        keep_warm(0)
        stop_shares()
        # The file stays on exit (a leftover token opens nothing without a backend); closing the
        # descriptor releases the lock so the next backend can take over.
        _app.state.token = None
        os.close(fd)


app = FastAPI(title="Code Visualizer local backend", docs_url=None, redoc_url=None, openapi_url=None,
              lifespan=lifespan)
# Traces are repetitive JSON (about 4 MB for 1,800 events), so compression pays off.
app.add_middleware(GZipMiddleware, minimum_size=1024, compresslevel=4)


def fail(status, code, message, **extra):
    response = JSONResponse({"error": {"code": code, "message": message, **extra}}, status_code=status)
    response.codeviz_code = code          # for the run log and /api/metrics
    return response


def same_origin(request: Request, origin: str):
    """Is `origin` the address this request was sent to (the page this server serves)?"""
    parts = urlsplit(origin)
    return bool(parts.netloc) and parts.netloc.lower() == (request.headers.get("host") or "").lower()


def refusal(request: Request):
    """Why this request is refused (a JSON error response), or None. Local mode: a CSRF / DNS-rebinding defence, so only
    requests that came from a local page, with this session's token, get through. Public mode: pages on other sites
    (other Origins) cannot use this server from their visitors' browsers."""
    if PUBLIC:
        origin = request.headers.get("origin")
        if origin is not None and not same_origin(request, origin) and origin not in allowed_origins():
            return fail(403, "bad_origin", "This page is not allowed to call this server.")
        return body_refusal(request)
    host = urlsplit("//" + (request.headers.get("host") or "")).hostname  # drops the port, handles [::1]
    if host not in LOCAL_HOSTS:
        return fail(403, "bad_host", "This server only answers requests addressed to localhost.")
    origin = request.headers.get("origin")
    if origin is not None and origin not in allowed_origins():
        return fail(403, "bad_origin", "This page is not allowed to call the local backend.")
    token = getattr(request.app.state, "token", None)
    if token is not None and not hmac.compare_digest(
            (request.headers.get(TOKEN_HEADER) or "").encode(), token.encode()):
        return fail(401, "bad_token", "Missing or wrong session token. Use the page served by npm run dev "
                                      "(or npm run preview) from this repository, and restart both after restarting the backend.")
    return body_refusal(request)


def body_refusal(request: Request):
    # Share uploads have their own 5 MiB compressed limit (read in create_share); every other POST keeps the small
    # JSON-body limit, so a run or count request cannot grow.
    if request.method == "POST" and request.scope.get("path") != "/api/shares":
        if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
            return fail(415, "bad_content_type", "Send application/json.")
        length = request.headers.get("content-length")
        if length is None or not length.isdigit() or int(length) > MAX_BODY_BYTES:
            return fail(413, "too_large", "Request body is missing a length or is too large.")
    return None


class Guard:
    """The guard as a plain ASGI middleware. It reads headers only, and passes the connection through untouched, so an
    endpoint can notice when the browser goes away (run_cancellable). Starlette's @app.middleware("http") wrapper hid
    that disconnect, and a cancelled run kept going to its time limit."""
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            if PUBLIC:
                send = with_security_headers(send, scope["path"].startswith("/embed/"))
            request = Request(scope)
            refused = refusal(request)
            if refused is not None:
                return await refused(scope, receive, send)
            # Without Turnstile, only a run or share creation gives a visitor cookie. With Turnstile on, /api/visitor gives it
            # after a passed check; the other paths only read an existing cookie.
            if PUBLIC and scope["path"].startswith("/api/") and (TURNSTILE or scope["path"] in VISITOR_RUN_PATHS):
                send = with_visitor(request, send)
        await self.app(scope, receive, send)


def content_security_policy():
    """Public mode: the page and everything it loads come from this server, except Cloudflare's Turnstile check when it
    is on, Microsoft Clarity's session recorder, and Google Tag Manager. Both loaders are inline scripts written into every
    page (frontend/index.html and backend/pages/*.html): each is allowed by the hash of that exact script text, so change a
    snippet and its hash here must change with it. The hosts below are the ones those loaders fetch: Clarity's, and Google
    Tag Manager with the Google Analytics tag configured inside the container (googletagmanager.com for the container,
    google-analytics.com and analytics.google.com for the hits, plus the two /g/collect paths on analytics.google.com
    and www.google.com that GA4 posts to, and doubleclick for its advertising identifiers). Cloudflare's
    edge adds its Web Analytics beacon to the page (static.cloudflareinsights.com); it reports to this site's own
    /cdn-cgi/rum, so it needs no connect-src host of its own.
    No other site may frame the page. Styles may be inline (React and the editor set them)."""
    turnstile = "https://challenges.cloudflare.com" if TURNSTILE else ""
    return "; ".join([
        "default-src 'self'",
        f"script-src 'self' 'sha256-zdThrPlc0bwvIUJaNPuVhDtnT3DwgwADT3bMg+Hdr8c=' "
        f"'sha256-aReOhw8Ewim/vJLvMFE1kCCCR5T0cmnTd8EjZVUbwhw=' "
        # backend/pages/404.html: the one line that reads the reader's theme choice before the page paints.
        f"'sha256-eXXaqKkQUGViZACGsIR7rMWOWdDE1H5+gt/ka11BsB8=' "
        # backend/app.py HOME_INTRO: the same line for the home page's intro and footer, which the app block above it
        # would otherwise leave on the system's colours while the app follows the stored one.
        f"'sha256-KSUhst0jW7zkTV4tBVVP1Q3WJCWcMugQjxcfUPJsks4=' "
        # backend/pages/cookies.html: the button that clears this site's analytics cookies and the stored settings.
        f"'sha256-fs9qtk/inaiW/NbF004De+1rVJRTKbnVzT+V8SJLQPo=' https://*.clarity.ms https://www.googletagmanager.com "
        f"https://static.cloudflareinsights.com {turnstile}".strip(),
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob: https://*.clarity.ms https://c.bing.com https://www.googletagmanager.com "
        "https://*.google-analytics.com https://*.g.doubleclick.net",
        "font-src 'self' data:",
        "connect-src 'self' https://*.clarity.ms https://www.googletagmanager.com https://*.google-analytics.com "
        "https://*.analytics.google.com https://*.g.doubleclick.net "
        # GA4 sends its hits to these two paths, which the wildcard hosts above do not cover: *.analytics.google.com
        # is a subdomain match and does not include analytics.google.com itself, and www.google.com is not a Google
        # Analytics host at all. Measured from the CI run of the public-page CSP test, which refused both.
        "https://analytics.google.com/g/collect https://www.google.com/g/collect",
        f"frame-src {turnstile or chr(39) + 'none' + chr(39)}",
        "worker-src 'self' blob:",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
    ])


def embed_security_policy():
    """Public mode, embed page: the replay only. No analytics hosts, and any site may frame it (D5)."""
    return "; ".join([
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "connect-src 'self'",
        "frame-src 'none'",
        "worker-src 'self' blob:",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors *",
    ])


def security_headers(embed=False):
    """The public security headers. Only the embed page omits X-Frame-Options and allows framing (D5); every other
    answer keeps frame-ancestors 'none' and X-Frame-Options: DENY."""
    headers = [(b"x-content-type-options", b"nosniff"), (b"referrer-policy", b"no-referrer")]
    if not embed:
        headers.append((b"x-frame-options", b"DENY"))
    headers += [(b"content-security-policy", (embed_security_policy() if embed else content_security_policy()).encode()),
                (b"cross-origin-opener-policy", b"same-origin"),
                (b"permissions-policy", b"camera=(), microphone=(), geolocation=(), payment=(), usb=()")]
    if HTTPS:
        headers.append((b"strict-transport-security", b"max-age=15552000"))
    return headers


SECURITY_HEADERS = security_headers(False)
EMBED_SECURITY_HEADERS = security_headers(True)


def with_security_headers(send, embed=False):
    headers = EMBED_SECURITY_HEADERS if embed else SECURITY_HEADERS

    async def wrapped(message):
        if message["type"] == "http.response.start":
            message = dict(message, headers=[*message.get("headers", []), *headers])
        await send(message)
    return wrapped


def visitor_signature(body):
    return base64.urlsafe_b64encode(hmac.new(VISITOR_SECRET, body.encode(), hashlib.sha256).digest()[:18]).decode()


def visitor_cookie(request: Request):
    """(a new visitor id, the Set-Cookie value naming it): the id, when it was made, and their signature."""
    ident = secrets.token_urlsafe(16)
    body = f"{ident}.{int(time.time()):x}"
    secure = HTTPS or request.scope.get("scheme") == "https"
    return ident, (f"{VISITOR_COOKIE}={body}.{visitor_signature(body)}; Path=/api; Max-Age={int(VISITOR_DAYS * 86400)}; "
                   f"HttpOnly; SameSite=Lax" + ("; Secure" if secure else ""))


def visitor_from(cookie):
    """The visitor id in a cookie value made by visitor_cookie, or None: no cookie, a forged or expired one, or one
    signed with another secret (for example before a restart)."""
    parts = (cookie or "").split(".")
    if len(parts) != 3 or not all(parts):
        return None
    ident, made, signature = parts
    if not hmac.compare_digest(signature.encode(), visitor_signature(f"{ident}.{made}").encode()):
        return None
    try:
        age = time.time() - int(made, 16)
    except ValueError:
        return None
    return ident if -300 < age < VISITOR_DAYS * 86400 else None


def with_visitor(request: Request, send):
    """Public mode: name the browser behind this request, so visitors who share one network address are limited one by
    one. A valid cookie names the visitor. Without one (a first visit, an old or forged cookie, or a client that drops
    cookies) a new anonymous id is made and set on the answer; such a client is a new visitor each time, so it is the
    per-address limits that bound it. Without Turnstile, Guard calls this only on run and share creation requests
    (/api/trace, /api/count, /api/shares), so the cookie is given on the first run or share link and not when the browser
    only reads a page. With Turnstile on, only a passed check gives a cookie (/api/visitor), and runs and share links
    without one are refused (admit)."""
    ident = visitor_from(request.cookies.get(VISITOR_COOKIE))
    request.state.visitor = ident
    if ident is not None or TURNSTILE:
        return send
    ident, cookie = visitor_cookie(request)
    request.state.visitor = ident

    async def wrapped(message):
        if message["type"] == "http.response.start":
            message = dict(message, headers=[*message.get("headers", []), (b"set-cookie", cookie.encode())])
        await send(message)
    return wrapped


app.add_middleware(Guard)   # added after GZip, so it runs first, as the decorator did


@app.exception_handler(RequestValidationError)
async def validation_error(request: Request, exc: RequestValidationError):
    first = exc.errors()[0] if exc.errors() else {}
    where = ".".join(str(p) for p in first.get("loc", [])[1:]) or "request"
    return fail(422, "invalid_request", f"{where}: {first.get('msg', 'invalid value')}")


@app.exception_handler(Exception)
async def unexpected_error(request: Request, exc: Exception):
    """Last line of defence for any route: log the details here, send the client only a generic JSON error.
    A traceback in a response would leak file paths and internals once this runs anywhere but your own machine."""
    # The route, not the address: a share id is a key to a recording and never goes in a log or an error report.
    log.exception("Unhandled error on %s %s", request.method, ops.route_label(request))
    return fail(500, "internal_error", "Something went wrong on the server. Try again.")


class TraceRequest(BaseModel):
    # Bounds mirror trace_capture.capture(); it re-validates them, this gives early clear errors.
    source: str = Field(max_length=65536)
    stdin: str = Field(default="", max_length=8192)
    language: Literal["python", "cpp"] = "python"
    timeout: Optional[float] = Field(default=None, ge=0.05, le=10)   # default: 2 s Python; C++ by step limit (cpp_default_timeout)
    max_events: Optional[int] = Field(default=None, ge=1, le=10000)   # None: the language's default (default_events); C++ at most CPP_MAX_EVENTS (checked in trace())
    pooled: bool = False   # answer in the compact form (node-pool/2 or /3) when it is smaller; default is the plain 1.0 shape
    start_line: Optional[int] = Field(default=None, ge=1, le=100000)   # record only from the first time this line is about to run


CPP_MAX_EVENTS = 2000
PYTHON_DEFAULT_EVENTS = 2000    # what a request that names no limit records; docs/EVALUATION.md section 7
CPP_DEFAULT_EVENTS = 500


def default_events(language):
    """The Event limit a request that names none gets. Python opens at 2,000 steps: 500 stopped the linked-list
    benchmark (1,509 steps) and most real programs in their first second, and 2,000 still records in about 0.4 s with a
    2.56 MB worst case. C++ stays at 500, because a step costs about 1 ms under gdb, so 2,000 would add about 2 s of
    recording and a 10 s time limit to every run."""
    return CPP_DEFAULT_EVENTS if language == "cpp" else PYTHON_DEFAULT_EVENTS


def python_default_timeout(max_events):
    """Python records 10,000 steps in 0.3 s (a few numbers visible) to 2.5 s (a 250-node list visible): 2 s covers 2,000
    steps of anything, 5 s covers 10,000."""
    return 2.0 if max_events <= 2000 else 5.0


def cpp_default_timeout(max_events):
    """C++ records at about 2-3 ms a step under gdb, plus about half a second to build and start. 5 s covers 500 steps;
    beyond that 5 s ran out before the step limit (2,000 steps took 4.4-4.8 s), so the run ended as a timeout instead of
    "stopped after N steps". The largest allowed limit then: 10 s."""
    return 5.0 if max_events <= 500 else 10.0


class CountRequest(BaseModel):
    # One counting run for the growth estimate: no recording, just line runs and calls (trace_capture.count, cpp_trace.count_cpp).
    source: str = Field(max_length=65536)
    stdin: str = Field(default="", max_length=8192)
    language: Literal["python", "cpp"] = "python"
    timeout: float = Field(default=5.0, ge=0.05, le=10)
    max_lines: int = Field(default=20_000_000, ge=1, le=50_000_000)   # Python only; C++ counts at native speed


def cpp_status():
    """Is the C++ toolchain installed? Looked up on every call so installing gdb needs no restart."""
    gdb, gpp = find_tools()
    out = {"available": bool(gdb and gpp), "gpp": bool(gpp), "gdb": bool(gdb), "gcov": bool(gpp and find_gcov(gpp))}
    if NATIVE_WINDOWS:
        out["unsupported_platform"] = True   # not a missing install: C++ mode needs Linux or WSL2
    return out


def health_body(request: Request) -> dict:
    """Everything the health endpoints can report: the build, the limits, the sandbox and the cache."""
    return {"status": "ok", "python": sys.version.split()[0], "max_concurrent_runs": MAX_CONCURRENT_RUNS, "cpp": cpp_status(),
            "public": PUBLIC, "sandbox": sandbox.status(), "cache": _cache.status(), "warm_workers": WARM_WORKERS,
            "paused": sorted(PAUSE.now()[0]), "visitor_check": {"turnstile": TURNSTILE_SITE_KEY} if TURNSTILE else None,
            "visitor": getattr(request.state, "visitor", None) is not None, "share": share_info()}


@app.get("/api/health")
def health(request: Request):
    """What the page and an uptime check need, and nothing about the machine: visitor_check (the Turnstile site key
    when runs need a passed check first), visitor (whether this browser has a valid visitor cookie), paused (languages
    switched off for now, CODEVIZ_PAUSE_FILE), public, and whether C++ works here. The build, the run slots, the
    sandbox and the cache are at /api/health/detail, which needs the metrics token."""
    cpp = cpp_status()
    return {"status": "ok", "public": PUBLIC, "paused": sorted(PAUSE.now()[0]),
            "visitor_check": {"turnstile": TURNSTILE_SITE_KEY} if TURNSTILE else None,
            "visitor": getattr(request.state, "visitor", None) is not None, "share": share_info(),
            "cpp": {"available": cpp["available"],
                    **({"unsupported_platform": True} if cpp.get("unsupported_platform") else {})}}


@app.get("/api/health/detail")
def health_detail(request: Request):
    """The whole health body: python version, run slots, sandbox, cache, warm workers. Like /api/metrics it does not
    exist unless CODEVIZ_METRICS_TOKEN is set, and then needs "Authorization: Bearer <token>"."""
    if not METRICS_TOKEN:
        return fail(404, "not_found", "Not found.")
    if not hmac.compare_digest((request.headers.get("authorization") or "").encode(), f"Bearer {METRICS_TOKEN}".encode()):
        return fail(401, "bad_token", "Missing or wrong metrics token.")
    return health_body(request)


def title_of(stem: str) -> str:
    return stem.replace("_", " ")


@app.get("/api/examples")
def examples():
    """Built-in example programs. The ids are file names without .py; sources are plain text."""
    found = {}
    for folder in EXAMPLE_DIRS:
        for path in sorted(folder.glob("*.py")):
            if path.stem not in found and path.stat().st_size <= 65536:
                found[path.stem] = path
    stdin = {"08_stdout_input": "Ada\n"}  # the one baseline program that reads input
    items = [{"id": stem, "title": title_of(stem), "source": path.read_text(encoding="utf-8"),
              "stdin": stdin.get(stem, ""), "language": "python"} for stem, path in sorted(found.items())]
    for path in sorted(CPP_EXAMPLE_DIR.glob("*.cpp")):
        if path.stat().st_size <= 65536:
            items.append({"id": "cpp_" + path.stem, "title": "C++ " + title_of(path.stem), "source": path.read_text(encoding="utf-8"),
                          "stdin": "", "language": "cpp"})
    return {"examples": items}


class Visitors:
    """Public mode: how many runs each visitor and each network address have going, and have started in the last minute.

    A visitor is one browser, named by its cookie (with_visitor). Each visitor has small limits (RUNS_PER_CLIENT,
    RUNS_PER_MINUTE) and each address large ones (RUNS_PER_ADDRESS, RUNS_PER_ADDRESS_MINUTE), so a class behind one
    campus address is not limited as if it were one person, while one address still cannot take the whole server.
    Behind a proxy, start uvicorn with --proxy-headers --forwarded-allow-ips=<the proxy> so the address is the
    visitor's, not the proxy's."""
    def __init__(self):
        self.lock = threading.Lock()
        self.running = {}
        self.recent = {}

    @staticmethod
    def limits(visitor, address):
        """(key, runs at once, runs per minute, message when busy, message when rate limited) for each limit a run counts
        against."""
        return [(("visitor", visitor), RUNS_PER_CLIENT, RUNS_PER_MINUTE,
                 f"You already have {RUNS_PER_CLIENT} runs going. Wait for one to finish.",
                 f"You started {RUNS_PER_MINUTE} runs in the last minute. Wait a moment and try again."),
                (("address", address), RUNS_PER_ADDRESS, RUNS_PER_ADDRESS_MINUTE,
                 f"{RUNS_PER_ADDRESS} runs are already going from your network. Try again in a moment.",
                 f"{RUNS_PER_ADDRESS_MINUTE} runs were started from your network in the last minute. Wait a moment and try again.")]

    def admit(self, visitor, address):
        """None when the run may start now (and it is counted for the visitor and the address), else the error response.
        A refused run counts against nothing."""
        now = time.monotonic()
        limits = self.limits(visitor, address)
        with self.lock:
            for key, at_once, per_minute, busy, rate_limited in limits:
                times = [t for t in self.recent.get(key, ()) if now - t < 60]
                self.recent[key] = times
                if len(times) >= per_minute:
                    return fail(429, "rate_limited", rate_limited)
                if self.running.get(key, 0) >= at_once:
                    return fail(429, "busy", busy)
            for key, *_ in limits:
                self.recent[key].append(now)
                self.running[key] = self.running.get(key, 0) + 1
            if len(self.recent) > 10000:                 # forget visitors and addresses quiet for a minute
                self.recent = {k: v for k, v in self.recent.items() if v and now - v[-1] < 60 or k in self.running}
            return None

    def leave(self, visitor, address):
        with self.lock:
            for key in (("visitor", visitor), ("address", address)):
                left = self.running.get(key, 1) - 1
                if left > 0:
                    self.running[key] = left
                else:
                    self.running.pop(key, None)


_visitors = Visitors()


def peer_address(request: Request):
    """The visitor's own address: the connection's, or the header CODEVIZ_CLIENT_IP_HEADER names when the connection
    comes from a trusted proxy."""
    peer = request.client.host if request.client else "unknown"
    if CLIENT_IP_HEADER:
        try:
            trusted = any(ipaddress.ip_address(peer) in network for network in TRUSTED_PROXIES)
            if trusted:
                return str(ipaddress.ip_address((request.headers.get(CLIENT_IP_HEADER) or "").strip()))
        except ValueError:
            pass
    return peer


def client_of(request: Request):
    """The address the per-address limits count: the visitor's address, or its /64 network for IPv6."""
    address = peer_address(request)
    try:
        ip = ipaddress.ip_address(address)
    except ValueError:
        return address
    return str(ipaddress.ip_network(f"{ip}/64", strict=False)) if ip.version == 6 else address


def visitor_of(request: Request):
    """The visitor named by with_visitor; a request it did not see counts as its address alone."""
    return getattr(request.state, "visitor", None) or "address:" + client_of(request)


def admit(request: Request, language):
    """None when this request may go on (call leave afterwards), else the error response: runs switched off, this
    language paused (CODEVIZ_PAUSE_FILE), or (public mode) no passed visitor check when one is required, or the visitor's
    or the network's limits reached. An answer from the repeat-run cache counts against the visitor's limits too,
    though it needs no slot."""
    if sandbox.refused():
        return fail(503, "sandbox_unavailable", "Runs are switched off: the sandbox they need is not working on this server.")
    paused = PAUSE.refusal(language)
    if paused:
        return fail(503, "language_off", paused)
    if PUBLIC:
        if TURNSTILE and getattr(request.state, "visitor", None) is None:
            return fail(403, "visitor_check", "This browser has not passed the visitor check yet. Reload the page, then run again.")
        return _visitors.admit(visitor_of(request), client_of(request))
    return None


def leave(request: Request):
    if PUBLIC:
        _visitors.leave(visitor_of(request), client_of(request))


async def wait_for_slot(request: Request):
    """Take one of the server's run slots: None when taken (release _slots afterwards), else the error response. Local
    mode: a free slot or 429 at once. Public mode: a wait of up to QUEUE_SECONDS, given up when the browser leaves."""
    if _slots.acquire(blocking=False):
        return None
    deadline = time.monotonic() + QUEUE_SECONDS
    _metrics.change(waiting=1)
    try:
        while not _slots.acquire(blocking=False):
            if time.monotonic() >= deadline or await request.is_disconnected():
                return fail(429, "busy", f"{MAX_CONCURRENT_RUNS} runs are already in progress. Try again in a moment.")
            await asyncio.sleep(0.1)
    finally:
        _metrics.change(waiting=-1)
    return None


_cache = RunCache(CACHE_MB * 1024 * 1024, CACHE_HOURS * 3600)
_metrics = ops.Metrics()


class ShareLimits:
    """Creation limits for share links: a sliding hour for each visitor and each network address."""
    def __init__(self, visitor_limit, address_limit):
        self.visitor_limit = visitor_limit
        self.address_limit = address_limit
        self.lock = threading.Lock()
        self.recent = {}

    def admit(self, visitor, address):
        """None when a new share may be kept now, else the 429 response. A refused request counts against nothing."""
        now = time.monotonic()
        limits = [(("visitor", visitor), self.visitor_limit,
                   f"You made {self.visitor_limit} share links in the last hour. Wait a while, then try again."),
                  (("address", address), self.address_limit,
                   f"{self.address_limit} share links were made from your network in the last hour. Wait a while, then try again.")]
        with self.lock:
            for key, limit, message in limits:
                recent = [t for t in self.recent.get(key, ()) if now - t < 3600]
                self.recent[key] = recent
                if len(recent) >= limit:
                    return fail(429, "rate_limited", message)
            for key, _, _ in limits:
                self.recent[key].append(now)
            if len(self.recent) > 10000:
                self.recent = {k: v for k, v in self.recent.items() if v and now - v[-1] < 3600}
            return None


_share_limits = ShareLimits(SHARE_PER_VISITOR_HOUR, SHARE_PER_ADDRESS_HOUR)


def cache_key(endpoint, language, source, *rest):
    """The repeat-run cache's key for this run, or None when it must run every time (cache off, or a program that reads
    the clock or random numbers)."""
    if not _cache.on or unstable(language, source):
        return None
    return RunCache.key(endpoint, language, source, *rest)


def packed_response(request: Request, packed, timing, hit):
    """An answer kept gzip-compressed: sent as it is to a browser that accepts gzip (all do), so neither a repeat nor the
    first run compresses it twice; unpacked for a client that does not."""
    headers = {"Cache-Control": "no-store", "Vary": "Accept-Encoding", "X-Codeviz-Cache": "hit" if hit else "miss"}
    if timing:
        headers["Server-Timing"] = timing
    if "gzip" in (request.headers.get("accept-encoding") or "").lower():
        return Response(packed, media_type="application/json", headers=dict(headers, **{"Content-Encoding": "gzip"}))
    return Response(gzip.decompress(packed), media_type="application/json", headers=headers)


async def answer(request: Request, key, run, endpoint, language):
    """Run a program once and answer, through the repeat-run cache when `key` is not None. `run()` returns an error
    response, or (the run's status, the answer's JSON text, a Server-Timing value or None). Every answer is counted for
    /api/metrics and, with the run log on, logged in one line (never the code, the input or the visitor's address)."""
    started = time.perf_counter()
    note = {"cache": "off" if key is None else "-", "status": None, "queue": None, "run": None}   # "-": refused first
    response = await answer_once(request, key, run, language, note)
    status = note["status"] or getattr(response, "codeviz_code", None) or f"http_{response.status_code}"
    _metrics.answered(endpoint, language, note["cache"], status, note["run"], note["queue"])
    if RUN_LOG:
        ms = lambda s: "-" if s is None else f"{s * 1000:.0f}"
        ops.run_log.info("%s %s status=%s cache=%s queue_ms=%s run_ms=%s total_ms=%s bytes=%d", endpoint, language, status,
                         note["cache"], ms(note["queue"]), ms(note["run"]), ms(time.perf_counter() - started),
                         len(getattr(response, "body", b"") or b""))
    return response


async def answer_once(request: Request, key, run, language, note):
    refused = admit(request, language)
    if refused is not None:
        return refused
    try:
        done = None
        while key is not None:
            packed = _cache.get(key)
            if packed is not None:
                note["cache"] = "hit"
                return packed_response(request, packed, "cache;desc=hit", hit=True)
            note["cache"] = "miss"
            done = await _cache.lead_or_wait(key)        # an identical run already going: wait for it, then look again
            if done is not None:
                break
        try:
            waited = time.perf_counter()
            refused = await wait_for_slot(request)
            note["queue"] = time.perf_counter() - waited
            if refused is not None:
                return refused
            _metrics.change(running=1)
            ran = time.perf_counter()
            try:
                result = await run()
            finally:
                _slots.release()
                _metrics.change(running=-1)
            note["run"] = time.perf_counter() - ran
            if isinstance(result, Response):
                return result
            status, body, timing = result
            note["status"] = status or "unknown"
            if done is None:
                headers = {"Cache-Control": "no-store", **({"Server-Timing": timing} if timing else {})}
                return Response(body, media_type="application/json", headers=headers)
            packed = await run_in_threadpool(pack, body)
            if status in KEPT_STATUSES:
                _cache.put(key, packed)
            return packed_response(request, packed, timing, hit=False)
        finally:
            if done is not None:
                _cache.finish(key, done)
    finally:
        leave(request)


async def run_cancellable(request: Request, work):
    """Run `work(cancel)` in a worker thread. While it runs, watch the connection: when the browser goes away (Cancel,
    a closed tab, a page reload), set `cancel`, and the launchers kill the program's process group at once. Before this,
    a cancelled run kept its slot and its CPU until its own time limit, and with two slots it could block the next run."""
    cancel = threading.Event()

    async def watch():
        while not cancel.is_set():
            if await request.is_disconnected():
                cancel.set()
                return
            await asyncio.sleep(0.2)

    watcher = asyncio.create_task(watch())
    try:
        return await run_in_threadpool(work, cancel)
    finally:
        watcher.cancel()


COMPARE_BELOW = 2_000_000
ALWAYS_COMPARE_BELOW = 64_000


def smaller_python(compact):
    """The Python recorder writes the compact form while it runs. For a run whose visible state is a few numbers there is
    nothing to share and the compact form is no smaller, so send the plain one then. Rebuilding the plain form to compare
    costs about 10 ms per MB of it (35 ms for the 1,806-step loop example), so it is done only when the answer is in
    doubt: a small text, or a run without heap objects (only frames to share, and those change at every step). A run with
    heap objects shares them between steps, and its compact form was the shorter one in every example (2-6 times)."""
    if len(compact) >= COMPARE_BELOW:
        return compact
    if len(compact) >= ALWAYS_COMPARE_BELOW and '"node_pool":[]' not in compact:   # quotes inside strings are escaped
        return compact
    try:
        plain = json.dumps(trace_pool.decode(json.loads(compact)), ensure_ascii=True, allow_nan=False, separators=(",", ":"))
    except (ValueError, KeyError, IndexError, TypeError):
        return compact
    return plain if len(plain) <= len(compact) else compact


@app.post("/api/trace")
async def trace(req: TraceRequest, request: Request):
    """Run the tracer once and return the canonical trace (codeviz.trace/1.0) unchanged.

    The tracer's own statuses (error, timeout, trace_limit...) come back as HTTP 200 with that
    status inside the trace: a run that failed is still a recording the UI can replay.
    HTTP errors are reserved for requests that never reached the tracer.
    """
    max_events = req.max_events if req.max_events is not None else default_events(req.language)
    if req.language == "cpp" and max_events > CPP_MAX_EVENTS:
        return fail(422, "invalid_request", f"max_events: C++ records at most {CPP_MAX_EVENTS} steps (about 1 ms each under gdb)")
    timeout = req.timeout or (cpp_default_timeout if req.language == "cpp" else python_default_timeout)(max_events)

    async def run():
        started = time.perf_counter()
        try:
            if req.language == "cpp":
                result = await run_cancellable(request, lambda cancel: capture_cpp(
                    req.source, req.stdin, timeout, max_events, start_line=req.start_line, cancel=cancel))
            else:
                result = await run_cancellable(request, lambda cancel: capture(
                    req.source, req.stdin, timeout, max_events, as_json=True, pooled=req.pooled, start_line=req.start_line, cancel=cancel))
        except sandbox.SandboxUnavailable:
            return fail(503, "sandbox_unavailable", "Runs are switched off: the sandbox they need is not working on this server.")
        except ValueError as exc:  # size limits checked in bytes by the launchers
            return fail(413, "too_large", str(exc))
        except Exception as exc:  # a launcher bug must not take the server down: report it, stay up
            log.exception("Tracer failed (language=%s)", req.language)
            return fail(500, "tracer_failed", f"The tracer failed unexpectedly ({type(exc).__name__}). The server is still running; try again.")
        captured = time.perf_counter()
        # json.dumps directly: returning the dict would make FastAPI walk all ~100k values first.
        if isinstance(result, str):
            status = status_of(result)
            body = smaller_python(result) if req.pooled else result
        else:
            status = result.get("status")
            if req.pooled:
                body = trace_pool.smaller(result)[0]        # C++: compact form made here, when it is smaller
            else:
                body = json.dumps(result, ensure_ascii=True, allow_nan=False)
        encoded = time.perf_counter()
        return status, body, f"capture;dur={(captured - started) * 1000:.1f}, encode;dur={(encoded - captured) * 1000:.1f}"

    return await answer(request, cache_key("trace", req.language, req.source, req.stdin, timeout, max_events, req.pooled,
                                           req.start_line), run, "trace", req.language)


@app.post("/api/count")
async def count_run(req: CountRequest, request: Request):
    """Run a program once without recording and return its counts (status, lines, calls, per_line, functions).

    The growth estimate calls this once per input size. Like /api/trace, a program's own failure (an exception, a
    timeout, a crash) comes back as HTTP 200 with that status; HTTP errors are for requests that never ran."""
    async def run():
        try:
            if req.language == "cpp":
                result = await run_cancellable(request, lambda cancel: count_cpp(req.source, req.stdin, req.timeout, cancel=cancel))
            else:
                result = await run_cancellable(request, lambda cancel: count(req.source, req.stdin, req.timeout, req.max_lines, cancel=cancel))
        except sandbox.SandboxUnavailable:
            return fail(503, "sandbox_unavailable", "Runs are switched off: the sandbox they need is not working on this server.")
        except ValueError as exc:
            return fail(413, "too_large", str(exc))
        except Exception as exc:  # a launcher bug must not take the server down
            log.exception("Counter failed (language=%s)", req.language)
            return fail(500, "counter_failed", f"The counter failed unexpectedly ({type(exc).__name__}). The server is still running; try again.")
        return result.get("status"), json.dumps(result, ensure_ascii=True, allow_nan=False), None

    return await answer(request, cache_key("count", req.language, req.source, req.stdin, req.timeout, req.max_lines), run,
                        "count", req.language)


class ComplexityRequest(BaseModel):
    # The source only: reading a syntax tree runs nothing, so this needs no sandbox, no slot and no timeout.
    source: str = Field(max_length=65536)
    language: Literal["python", "cpp"] = "python"


@app.post("/api/complexity")
def complexity(req: ComplexityRequest, request: Request):
    """The time complexity of a program, read from its source (backend/complexity.py).

    This is the other half of the growth estimate: that one measures by rerunning at growing sizes, this one reads the
    loops and the recursion: backend/complexity.py for Python, backend/cpp_complexity.py for C++. Either one answers
    "no fixed class" with the reason when it meets something it cannot read."""
    if PUBLIC and TURNSTILE and getattr(request.state, "visitor", None) is None:
        return fail(403, "visitor_check", "This browser has not passed the visitor check yet. Reload the page, then try again.")
    reader = analyze_cpp_complexity if req.language == "cpp" else analyze_complexity
    return JSONResponse(reader(req.source), headers={"Cache-Control": "no-store"})


class VisitorRequest(BaseModel):
    token: str = Field(min_length=1, max_length=4096)


_checks = ops.PerMinute(CHECKS_PER_ADDRESS_MINUTE)


@app.post("/api/visitor")
async def visitor_check(req: VisitorRequest, request: Request):
    """Public mode with Turnstile on: ask Cloudflare whether the browser's token is a passed check, and if so give the
    browser its visitor cookie, which runs then need."""
    if not TURNSTILE:
        return fail(404, "no_visitor_check", "This server has no visitor check.")
    if not _checks.allow(client_of(request)):
        _metrics.checked("rate_limited")
        return fail(429, "rate_limited", "Too many browser checks came from your network in the last minute. Wait a moment, then reload the page.")
    try:
        passed = await run_in_threadpool(ops.verify_turnstile, TURNSTILE_VERIFY_URL, TURNSTILE_SECRET, req.token, peer_address(request))
    except (OSError, ValueError) as exc:
        log.warning("Turnstile could not confirm a check (%s)", type(exc).__name__)
        _metrics.checked("unconfirmed")
        return fail(503, "visitor_check_unavailable", "The browser check could not be confirmed right now. Try again in a minute.")
    _metrics.checked("passed" if passed else "failed")
    if not passed:
        return fail(403, "visitor_check_failed", "The browser check did not pass. Reload the page to try again.")
    _, cookie = visitor_cookie(request)
    return JSONResponse({"ok": True}, headers={"set-cookie": cookie, "cache-control": "no-store"})


def share_answer(action, response, started, size=0):
    """Count one share answer, and log one line without the trace, the id or the visitor."""
    code = getattr(response, "codeviz_code", None)
    outcome = "ok" if response.status_code < 400 else (code or f"http_{response.status_code}")
    _metrics.share(action, outcome)
    if RUN_LOG:
        ops.run_log.info("share %s status=%s bytes=%d total_ms=%d", action, outcome, size,
                         round((time.perf_counter() - started) * 1000))
    return response


async def read_share_upload(request: Request):
    """Read up to 5 MiB of gzip trace from the request stream. Returns (bytes, None) or (None, error response)."""
    if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
        return None, fail(415, "bad_content_type", "Send application/json.")
    if request.headers.get("content-encoding", "").strip().lower() != "gzip":
        return None, fail(415, "bad_content_encoding", "Send the trace with Content-Encoding: gzip.")
    length = request.headers.get("content-length")
    if length is not None and (not length.isdigit() or int(length) > shares.MAX_COMPRESSED):
        return None, fail(413, "too_large", f"The compressed recording is larger than the {shares.MAX_COMPRESSED // 1048576} MiB share limit.")
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > shares.MAX_COMPRESSED:
            return None, fail(413, "too_large", f"The compressed recording is larger than the {shares.MAX_COMPRESSED // 1048576} MiB share limit.")
        data.extend(chunk)
    if not data:
        return None, fail(422, "invalid_trace", "The upload is empty.")
    return bytes(data), None


@app.post("/api/shares")
async def create_share(request: Request):
    """Store a gzip-compressed trace for 30 days and return its link. Never runs the program and never edits it."""
    started = time.perf_counter()
    if _share_store is None:
        return share_answer("create", fail(503, "share_disabled", "Share links are not enabled on this server."), started)
    if PUBLIC and TURNSTILE and getattr(request.state, "visitor", None) is None:
        return share_answer("create", fail(403, "visitor_check", "This browser has not passed the visitor check yet. Reload the page, then try again."), started)
    refused = _share_limits.admit(visitor_of(request), client_of(request))
    if refused is not None:
        return share_answer("create", refused, started)
    compressed, refused = await read_share_upload(request)
    if refused is not None:
        return share_answer("create", refused, started)
    try:
        await run_in_threadpool(shares.check_upload, compressed, shares.MAX_UNPACKED)
    except shares.ShareError as exc:
        return share_answer("create", fail(exc.status, exc.code, exc.message), started)
    try:
        # The confirmation is an explicit, per-request header naming the visitor's own earliest link: a retry after
        # that link is gone names nothing, so it deletes nothing.
        saved = _share_store.save(compressed, owner=visitor_of(request),
                                  confirm=request.headers.get("x-codeviz-confirm-delete") or None)
    except shares.ShareError as exc:
        return share_answer("create", fail(exc.status, exc.code, exc.message, **exc.extra), started)
    body = {"id": saved.id, "url": f"/s/{saved.id}", "embed_url": f"/embed/{saved.id}",
            "expires_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(saved.expires)),
            # The only copy of the delete token: whoever made the link can remove it early. The server keeps its hash.
            "delete_token": saved.token}
    response = JSONResponse(body, status_code=201, headers={"cache-control": "no-store", "x-robots-tag": "noindex"})
    return share_answer("create", response, started, len(compressed))


@app.get("/api/shares/{share_id:path}")
def get_share(share_id: str):
    """The stored gzip trace for one share link. Bad, missing and expired ids all answer the same 404."""
    started = time.perf_counter()
    if _share_store is None:
        return share_answer("read", fail(503, "share_disabled", "Share links are not enabled on this server."), started)
    blob = _share_store.get(share_id)
    if blob is None:
        return share_answer("read", fail(404, "share_not_found", "This share link does not exist or has expired."), started)
    response = Response(blob, media_type="application/json",
                        headers={"cache-control": "private, no-store", "x-robots-tag": "noindex", "content-encoding": "gzip"})
    return share_answer("read", response, started, len(blob))


class DeleteShareRequest(BaseModel):
    token: str = Field(default="", max_length=200)


@app.post("/api/shares/{share_id:path}/delete")
async def delete_share(share_id: str, body: DeleteShareRequest):
    """Remove one share link when its delete token is given. A wrong or missing token answers the same 404 as a link
    that does not exist, so the answer never says whether one does."""
    started = time.perf_counter()
    if _share_store is None:
        return share_answer("delete", fail(503, "share_disabled", "Share links are not enabled on this server."), started)
    removed = await run_in_threadpool(_share_store.delete, share_id, body.token)
    if not removed:
        return share_answer("delete", fail(404, "share_not_found",
                                           "This share link does not exist, has expired, or the delete token does not match."), started)
    response = JSONResponse({"deleted": True}, headers={"cache-control": "no-store", "x-robots-tag": "noindex"})
    return share_answer("delete", response, started)


@app.get("/api/metrics")
def metrics(request: Request):
    """Counts for monitoring, in Prometheus' text format: runs by status, cache hits, refusals by reason, run and queue
    times. It does not exist unless CODEVIZ_METRICS_TOKEN is set, and then needs "Authorization: Bearer <token>"."""
    if not METRICS_TOKEN:
        return fail(404, "not_found", "Not found.")
    if not hmac.compare_digest((request.headers.get("authorization") or "").encode(), f"Bearer {METRICS_TOKEN}".encode()):
        return fail(401, "bad_token", "Missing or wrong metrics token.")
    cache = _cache.status()
    text = _metrics.render([("codeviz_cache_entries", "Answers in the repeat-run cache.", cache["entries"]),
                            ("codeviz_cache_bytes", "Memory the repeat-run cache uses, compressed.", cache["bytes"]),
                            ("codeviz_run_slots", "Programs this server runs at once at most.", MAX_CONCURRENT_RUNS),
                            ("codeviz_paused_languages", "Languages switched off by the overload switch.", len(PAUSE.now()[0])),
                            ("codeviz_sandbox_active", "1 when runs are sandboxed.", int(sandbox.active()))])
    return Response(text, media_type="text/plain; version=0.0.4; charset=utf-8", headers={"cache-control": "no-store"})


PAGES_DIR = ROOT / "backend" / "pages"

# Using the site means accepting its three documents, and every page the server writes says so in one line in its footer.
# The app draws the same sentence in its own footer (frontend/src/App.tsx) for the pages React builds.
ACCEPTANCE = ('By using RunSight you accept the <a href="/terms">terms of use</a>, the <a href="/privacy">privacy notice</a> '
              'and the <a href="/cookies">cookies page</a>.')


def with_acceptance(page: str) -> str:
    """The acceptance line, last in the page's own footer, so it takes that footer's size and colour.

    The policy pages, the learn pages and the 404 page all end with the same footer element, so one insertion here keeps
    the sentence out of eight copies of the markup; a page without a footer is left alone."""
    return page.replace("</footer>", f"<br>{ACCEPTANCE}</footer>", 1)


def policy_page(name):
    text = (PAGES_DIR / f"{name}.html").read_text(encoding="utf-8")
    contact = (f'<a href="mailto:{html.escape(CONTACT, quote=True)}">{html.escape(CONTACT)}</a>' if "@" in CONTACT
               else html.escape(CONTACT) if CONTACT else "(no contact address has been set for this server yet)")
    reports = ('<h2>Error reports</h2>\n<p>When the server itself fails, a report of where it failed (the server\'s own code, never your '
               'program, its input or output, your address or your cookie) goes to Sentry, an error-tracking service, so that the problem '
               'can be fixed. See <a href="https://sentry.io/privacy/">Sentry\'s privacy policy</a>.</p>\n') if SENTRY_DSN else ""
    for key, value in (("contact", contact), ("cache_hours", f"{CACHE_HOURS:g}"), ("build_hours", f"{cpp_trace.BUILD_CACHE_HOURS:g}"),
                       ("share_days", f"{SHARE_DAYS:g}"), ("share_visitor_mb", f"{SHARE_VISITOR_BYTES / 1048576:g}"),
                       ("error_reports", reports)):
        text = text.replace("{{" + key + "}}", value)
    return HTMLResponse(with_acceptance(text), headers={"cache-control": "no-cache"})


LEARN_DIR = PAGES_DIR / "learn"


if PUBLIC:
    @app.get("/terms", response_class=HTMLResponse)
    def terms():
        return policy_page("terms")

    @app.get("/privacy", response_class=HTMLResponse)
    def privacy():
        return policy_page("privacy")

    @app.get("/cookies", response_class=HTMLResponse)
    def cookies():
        return policy_page("cookies")

    @app.get("/learn/{slug}", response_class=HTMLResponse)
    def learn(slug: str):
        # One hand-written page per topic in backend/pages/learn/ (what a search engine can read, since the app itself
        # is drawn in the browser). The slug is checked, so a URL cannot reach any other file on the server.
        if not (slug.isascii() and slug.replace("-", "").isalnum()):
            return JSONResponse({"detail": "Not Found"}, status_code=404)
        page = LEARN_DIR / f"{slug}.html"
        if not page.is_file():
            return JSONResponse({"detail": "Not Found"}, status_code=404)
        return HTMLResponse(with_acceptance(page.read_text(encoding="utf-8")), headers={"cache-control": "no-cache"})


# What a visitor without JavaScript, and a crawler that does not run it, should still read on the first screen: the
# page's own heading and text, and the way from it to the pages under /learn.
HOME_INTRO = """<script>/* The intro and the footer follow the theme the reader chose in the app (codeviz.theme.v1), with the operating
system as the fallback. The app block above draws itself from that stored theme, so without this the page around it keeps
the system's colours and a reader with a dark system and a light choice sees a hard seam at the edge of the app. The same
pattern 404.html uses. */
try{var t=localStorage.getItem('codeviz.theme.v1');if(t==='dark'||t==='light'){document.documentElement.setAttribute('data-theme',t);var c=t==='dark'?'#0d0f12':'#f6f7f9';document.querySelectorAll('meta[name="theme-color"]').forEach(function(m){m.setAttribute('content',c)})}}catch(e){}</script>
<section id="intro" class="rs-intro">
<div class="rs-intro-inner">
<p class="rs-eyebrow">What this is</p>
<h1>RunSight: a Python and C++ code visualizer</h1>
<p class="rs-lede">Record a Python or C++ program once, then step through it forwards and backwards. Every variable, object and pointer is drawn where it lives, and replaying never runs your code again.</p>
<nav class="rs-links" aria-label="Pages">
<a href="/learn/python-visualizer">Python visualizer</a>
<a href="/learn/cpp-visualizer">C++ visualizer</a>
<a href="/learn/aliasing">Python aliasing</a>
</nav>
__HOME_FOOTER__
</div>
<style>
.rs-intro { --bg:#f6f7f9; --panel:#fff; --raised:#f0f2f5; --ink:#15181d; --muted:#555e6b; --line:#d5dae1; --accent:#2f5fd0; --signal-ink:#8a5a00;
  background:var(--bg); color:var(--ink); font-family:'Inter Variable', Inter, system-ui, sans-serif; font-size:14px; line-height:1.55; }
/* The stored theme wins over the system's, so the intro matches the app: the media query only decides when the reader
   has not chosen one. */
@media (prefers-color-scheme: dark) { :root:not([data-theme]) .rs-intro { --bg:#0d0f12; --panel:#14171c; --raised:#1b2027; --ink:#e8eaed; --muted:#9aa3ae; --line:#2e3540; --accent:#7aa8ff; --signal-ink:#f5b544; } }
:root[data-theme="dark"] .rs-intro { --bg:#0d0f12; --panel:#14171c; --raised:#1b2027; --ink:#e8eaed; --muted:#9aa3ae; --line:#2e3540; --accent:#7aa8ff; --signal-ink:#f5b544; }
.rs-intro { padding:36px 28px 44px; }
.rs-intro-inner { max-width:1500px; margin:auto; padding:32px 28px 34px; border:1px solid var(--line); border-radius:16px; background:var(--panel); }
.rs-intro-inner > * { max-width:44rem; }
.rs-eyebrow { margin:0 0 6px; font:500 11px 'JetBrains Mono Variable', ui-monospace, monospace; letter-spacing:.08em; text-transform:uppercase; color:var(--signal-ink); }
.rs-intro h1 { margin:0 0 10px; font-family:'Space Grotesk Variable', 'Inter Variable', Inter, system-ui, sans-serif; font-size:clamp(20px,2.2vw,26px); font-weight:600; letter-spacing:-.02em; line-height:1.2; }
.rs-lede { margin:0 0 18px; color:var(--muted); }
.rs-links { display:flex; flex-wrap:wrap; gap:10px; }
.rs-links a { display:inline-block; border:1px solid var(--line); border-radius:10px; background:var(--raised); color:var(--ink);
  padding:10px 14px; min-height:44px; font-size:13px; font-weight:500; text-decoration:none; }
.rs-links a:hover { border-color:color-mix(in srgb, var(--ink) 35%, var(--line)); }
.rs-links a:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
.rs-version { margin:16px 0 0; color:var(--muted); font-size:11px; line-height:1.5; }
.rs-version a { color:var(--accent); font-weight:500; text-decoration:underline; text-underline-offset:2px; text-decoration-thickness:1px; }
.rs-version a:hover { text-decoration-thickness:2px; }
.rs-version a:focus-visible { outline:2px solid var(--accent); outline-offset:2px; border-radius:2px; }
/* The legal row: copyright left, acceptance and its links at the far end; two clean lines when the width runs out. */
/* width:100% because the intro's own container lays its children out at content width. */
.rs-legal { display:flex; flex-wrap:wrap; align-items:baseline; justify-content:space-between; gap:2px 18px; margin:16px 0 0; width:100%; max-width:none; }
.rs-legal .rs-copyright, .rs-legal .rs-acceptance { margin:0; }
/* The build facts: a quieter footnote under the legal row. */
.rs-build { margin:6px 0 0; color:var(--muted); font-size:11px; line-height:1.5; opacity:.75; }
.rs-copyright { margin:8px 0 0; color:var(--muted); font-size:11px; line-height:1.5; }
.rs-copyright a { color:var(--accent); font-weight:600; text-decoration:underline; text-underline-offset:2px; }
.rs-acceptance { margin:8px 0 0; color:var(--muted); font-size:11px; line-height:1.5; }
.rs-acceptance a { color:var(--accent); font-weight:500; text-decoration:underline; text-underline-offset:2px; }
@media (max-width:640px) { .rs-intro { padding:24px 14px 32px; } .rs-intro-inner { padding:22px 18px 26px; border-radius:14px; } }
</style>
</section>
"""

# One legal row: the copyright, then the acceptance sentence with its three links at the far end of the row. Under it,
# a quieter line of build facts. The version numbers come from the two files that own them, so a release changes each
# once: frontend/package.json for the app, backend/traceversion.py for the trace format.
_HOME_FOOTER = (
    '<div class="rs-legal">'
    '<p class="rs-copyright">© 2026 <a href="https://www.linkedin.com/in/abdelrahman-a-azeez" target="_blank" rel="noopener noreferrer"><strong>Abdelrahman Ahmed Abdelazeez</strong></a>. All rights reserved.</p>'
    f'<p class="rs-acceptance">{ACCEPTANCE}</p>'
    '</div>'
    f'<p class="rs-build">RunSight v{APP_VERSION_SHORT} &middot; Trace v{TRACE_VERSION} (Python and C++)</p>'
)
HOME_INTRO = HOME_INTRO.replace("__HOME_FOOTER__", _HOME_FOOTER)


# One address per page. A page written with a trailing slash (/learn/cpp-visualizer/) or as the home page's file name
# (/index.html) is the same page as the one the site links to, and both used to land on the 404 page: the pages live at
# /learn/<slug>, /terms and so on, and only "/" serves the built app with its intro. Nothing on the site links that way,
# so this is for addresses from outside it - a hand-typed one, or a stale search result. A 301 sends the reader to the
# address the site itself uses, and leaves one address per page for a crawler.
#
# /api/ is left alone: an API answer is not a page, and its own routes decide what a trailing slash means.
NOT_REDIRECTED = ("/api/",)


def canonical_path(path: str) -> str | None:
    """The address this one should be sent to, or None when it is already the one the site uses."""
    if path == "/index.html":
        return "/"
    if len(path) > 1 and path.endswith("/") and not path.startswith(NOT_REDIRECTED):
        return path.rstrip("/")
    return None


class OneAddressPerPage:
    """The redirect, as plain ASGI rather than a BaseHTTPMiddleware.

    A middleware built from `@app.middleware("http")` runs the app in a task of its own and does not pass a dropped
    connection through the way the server does: a run cancelled by a closed tab then keeps going until its own time
    limit instead of being killed at once (backend/tests/test_cancel.py measures exactly that). This one answers the
    redirect itself and hands every other request to the app untouched, so a disconnect reaches it as it always did."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http" and scope.get("method") in ("GET", "HEAD"):
            target = canonical_path(scope.get("path", ""))
            if target is not None:
                query = scope.get("query_string", b"").decode()
                await RedirectResponse(f"{target}?{query}" if query else target, status_code=301)(scope, receive, send)
                return
        await self.app(scope, receive, send)


app.add_middleware(OneAddressPerPage)


# Public mode: the built frontend (npm run build) from the same address, so the page and /api share one origin. Mounted
# last, so every /api route above wins.
def shared_page(page):
    """The served app for a share link: no search indexing and a title that names the shared recording."""
    page = page.replace('<meta name="robots" content="index,follow,max-image-preview:large,max-snippet:-1"/>',
                        '<meta name="robots" content="noindex"/>', 1)
    return page.replace('<title>RunSight | Python and C++ code visualizer</title>',
                        '<title>RunSight | Shared recording</title>', 1)


if PUBLIC and (STATIC_DIR / "index.html").is_file():
    @app.get("/", response_class=HTMLResponse)
    def home():
        page = (STATIC_DIR / "index.html").read_text(encoding="utf-8")
        if 'id="intro"' not in page:                       # the text lives in the page, not only in the app's JavaScript
            page = page.replace("</body>", HOME_INTRO + "</body>", 1)
        return HTMLResponse(page, headers={"cache-control": "no-cache"})

    @app.get("/s/{share_id}", response_class=HTMLResponse)
    def shared_page_route(share_id: str):
        # The app reads the id from the address and fetches GET /api/shares/<id>. The shell itself is read-only and
        # not indexed; a malformed, missing or expired id gets the app's clear error message from that API answer.
        page = shared_page((STATIC_DIR / "index.html").read_text(encoding="utf-8"))
        return HTMLResponse(page, headers={"cache-control": "no-cache", "x-robots-tag": "noindex"})

    @app.get("/embed/{share_id}", response_class=HTMLResponse)
    def embed_page_route(share_id: str):
        # A minimal shell with no analytics scripts. Guard picks EMBED_SECURITY_HEADERS for /embed/ paths, so this
        # page may be framed by another site. The app reads the id and shows the trace read-only, or the clear 404.
        path = STATIC_DIR / "embed.html"
        if not path.is_file():
            raise StarletteHTTPException(404, "Not Found")
        return HTMLResponse(path.read_text(encoding="utf-8"), headers={"cache-control": "no-cache", "x-robots-tag": "noindex"})


NOT_FOUND_HTML = with_acceptance((PAGES_DIR / "404.html").read_text(encoding="utf-8"))
# A miss on one of these is not a page: a missing script or brand file should stay a bare 404, and an unknown API path
# must answer in JSON rather than with the site's HTML.
NOT_A_PAGE = ("/api/", "/assets/", "/brand/", "/examples/")


class Frontend(StaticFiles):
    """The built app, with the site's own page for an address that does not exist.

    StaticFiles answers a miss with a bare "Not Found". A visitor who mistypes a URL, or follows a stale link from
    somewhere else, should get a page that looks like the site and leads back into it, with the 404 status so a crawler
    still knows the address is not a page."""

    async def get_response(self, path, scope):
        try:
            response = await super().get_response(path, scope)
        except StarletteHTTPException as exc:
            if exc.status_code != 404:
                raise
            return self.missing(scope)
        if response.status_code == 404:
            return self.missing(scope)
        return response

    def missing(self, scope):
        path = scope.get("path", "")
        if path.startswith(NOT_A_PAGE):
            return PlainTextResponse("Not Found", status_code=404)
        # A path that tries to walk out of the site is not a page either: answer the way the rest of the app does for a
        # rejected path, in JSON, so a traversal attempt never gets the site's page back.
        if ".." in path.split("/") or "\\" in path:
            return JSONResponse({"detail": "Not Found"}, status_code=404)
        return HTMLResponse(NOT_FOUND_HTML, status_code=404, headers={"cache-control": "no-store"})


if PUBLIC and STATIC_DIR.is_dir():
    app.mount("/", Frontend(directory=STATIC_DIR, html=True), name="frontend")
