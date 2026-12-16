"""Running a public server: counts for monitoring (/api/metrics), one log line per answer, the overload switch
(CODEVIZ_PAUSE_FILE), optional error reports (Sentry), and the Cloudflare Turnstile check.

None of these ever records a program's source, input or output, or a visitor's address or cookie."""
import json
import logging
import re
import threading
import time
import urllib.parse
import urllib.request

log = logging.getLogger("codeviz.backend")
run_log = logging.getLogger("codeviz.runs")

RUN_BUCKETS = (0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 20.0)
QUEUE_BUCKETS = (0.01, 0.1, 0.5, 1.0, 2.0, 5.0, 10.0, 20.0)


def start_run_log():
    """One line per answer on standard error (a container's log), unless logging was set up already."""
    if not run_log.handlers:
        handler = logging.StreamHandler()
        handler.setFormatter(logging.Formatter("%(asctime)s %(message)s"))
        run_log.addHandler(handler)
        run_log.setLevel(logging.INFO)
        run_log.propagate = False


def _label(value):
    return str(value).replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


def _labels(pairs):
    return "{" + ",".join(f'{k}="{_label(v)}"' for k, v in pairs) + "}" if pairs else ""


class Histogram:
    def __init__(self, buckets):
        self.buckets = buckets
        self.counts = [0] * (len(buckets) + 1)        # the last one is +Inf
        self.total = 0.0
        self.n = 0

    def observe(self, value):
        for i, edge in enumerate(self.buckets):
            if value <= edge:
                self.counts[i] += 1
                break
        else:
            self.counts[-1] += 1
        self.total += value
        self.n += 1

    def lines(self, name, pairs):
        out, running = [], 0
        for edge, count in zip([*map(str, self.buckets), "+Inf"], self.counts):
            running += count
            out.append(f"{name}_bucket{_labels([*pairs, ('le', edge)])} {running}")
        out.append(f"{name}_sum{_labels(pairs)} {self.total:.6f}")
        out.append(f"{name}_count{_labels(pairs)} {self.n}")
        return out


class Metrics:
    """Counts since the server started, in Prometheus' text format (GET /api/metrics)."""
    def __init__(self):
        self.lock = threading.Lock()
        self.started = time.time()
        self.runs = {}            # (endpoint, language, status) -> answers that ran the program
        self.hits = {}            # (endpoint, language) -> answers from the repeat-run cache
        self.refusals = {}        # (endpoint, language, code) -> runs refused before they started
        self.checks = {}          # outcome -> visitor checks (Turnstile)
        self.shares = {}          # (action, outcome) -> share links made and read
        self.run_seconds = {}     # language -> Histogram of time spent running
        self.queue_seconds = Histogram(QUEUE_BUCKETS)
        self.running = 0
        self.waiting = 0

    def answered(self, endpoint, language, cache, status, run_seconds, queue_seconds):
        with self.lock:
            if cache == "hit":
                key = (endpoint, language)
                self.hits[key] = self.hits.get(key, 0) + 1
            elif run_seconds is None:
                key = (endpoint, language, status)
                self.refusals[key] = self.refusals.get(key, 0) + 1
            else:
                key = (endpoint, language, status)
                self.runs[key] = self.runs.get(key, 0) + 1
                self.run_seconds.setdefault(language, Histogram(RUN_BUCKETS)).observe(run_seconds)
            if queue_seconds is not None:
                self.queue_seconds.observe(queue_seconds)

    def checked(self, outcome):
        with self.lock:
            self.checks[outcome] = self.checks.get(outcome, 0) + 1

    def share(self, action, outcome):
        with self.lock:
            key = (action, outcome)
            self.shares[key] = self.shares.get(key, 0) + 1

    def change(self, running=0, waiting=0):
        with self.lock:
            self.running += running
            self.waiting += waiting

    def render(self, gauges=()):
        """gauges: (name, help, value) read at the time of the request (cache size, slots)."""
        out = []

        def family(name, kind, text, lines):
            out.extend([f"# HELP {name} {text}", f"# TYPE {name} {kind}", *lines])

        with self.lock:
            family("codeviz_runs_total", "counter", "Programs run, by endpoint, language and the run's status.",
                   [f"codeviz_runs_total{_labels(zip(('endpoint', 'language', 'status'), k))} {v}" for k, v in sorted(self.runs.items())])
            family("codeviz_cache_hits_total", "counter", "Answers sent from the repeat-run cache.",
                   [f"codeviz_cache_hits_total{_labels(zip(('endpoint', 'language'), k))} {v}" for k, v in sorted(self.hits.items())])
            family("codeviz_refusals_total", "counter", "Runs refused before they started, by reason (busy, rate_limited, language_off...).",
                   [f"codeviz_refusals_total{_labels(zip(('endpoint', 'language', 'code'), k))} {v}" for k, v in sorted(self.refusals.items())])
            family("codeviz_visitor_checks_total", "counter", "Turnstile checks, by outcome.",
                   [f"codeviz_visitor_checks_total{_labels([('outcome', k)])} {v}" for k, v in sorted(self.checks.items())])
            family("codeviz_shares_total", "counter", "Share links made and read, by action and outcome.",
                   [f"codeviz_shares_total{_labels(zip(('action', 'outcome'), k))} {v}" for k, v in sorted(self.shares.items())])
            family("codeviz_run_seconds", "histogram", "Time spent running a program (recording or counting), by language.",
                   [line for language, h in sorted(self.run_seconds.items()) for line in h.lines("codeviz_run_seconds", [("language", language)])])
            family("codeviz_queue_seconds", "histogram", "Time a run waited for a free slot.", self.queue_seconds.lines("codeviz_queue_seconds", []))
            family("codeviz_runs_in_progress", "gauge", "Programs running now.", [f"codeviz_runs_in_progress {self.running}"])
            family("codeviz_runs_waiting", "gauge", "Runs waiting for a free slot now.", [f"codeviz_runs_waiting {self.waiting}"])
        for name, text, value in gauges:
            family(name, "gauge", text, [f"{name} {value}"])
        family("codeviz_start_time_seconds", "gauge", "When this server started (Unix time).", [f"codeviz_start_time_seconds {self.started:.0f}"])
        return "\n".join(out) + "\n"


class Pause:
    """The overload switch. The file's first line names what is paused: "cpp", "python" or "all" (several may be given);
    any further lines are the message visitors see instead of the standard one. No file, an empty first line or "off":
    nothing is paused. The file is read again at most once a second, so switching needs no restart."""
    MESSAGES = {
        frozenset({"cpp"}): "C++ runs are paused for a while because the server is busy. Python runs still work; try C++ again later.",
        frozenset({"python"}): "Python runs are paused for a while because the server is busy. C++ runs still work; try Python again later.",
        frozenset({"cpp", "python"}): "Runs are paused for a while. Saved recordings and the examples still open; try again later.",
    }

    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()
        self.checked = None
        self.state = (frozenset(), "")

    def now(self):
        """(the languages paused, the custom message or "")."""
        if not self.path:
            return self.state
        with self.lock:
            if self.checked is not None and time.monotonic() - self.checked < 1:
                return self.state
            self.checked = time.monotonic()
            try:
                with open(self.path, encoding="utf-8") as f:
                    text = f.read(4096)
            except FileNotFoundError:
                self.state = (frozenset(), "")
                return self.state
            except (OSError, UnicodeDecodeError) as exc:      # keep the last state rather than guess
                log.warning("Cannot read CODEVIZ_PAUSE_FILE (%s)", type(exc).__name__)
                return self.state
            first, _, rest = text.partition("\n")
            words = {w.lower() for w in first.replace(",", " ").split()}
            languages = frozenset({"python", "cpp"}) if "all" in words else frozenset(words & {"python", "cpp"})
            self.state = (languages, " ".join(rest.split())[:500])
            return self.state

    def refusal(self, language):
        """The message for a refused run in this language, or None when it may run."""
        languages, message = self.now()
        if language not in languages:
            return None
        return message or self.MESSAGES[languages]


class PerMinute:
    """At most `limit` events per key in any 60 seconds."""
    def __init__(self, limit):
        self.limit = limit
        self.lock = threading.Lock()
        self.times = {}

    def allow(self, key):
        now = time.monotonic()
        with self.lock:
            recent = [t for t in self.times.get(key, ()) if now - t < 60]
            if len(recent) >= self.limit:
                self.times[key] = recent
                return False
            recent.append(now)
            self.times[key] = recent
            if len(self.times) > 10000:
                self.times = {k: v for k, v in self.times.items() if v and now - v[-1] < 60}
            return True


def verify_turnstile(url, secret, token, remote_ip=None, timeout=5.0):
    """True when Cloudflare confirms the token is a passed, unused check made by this site's widget (action "visitor"),
    False when it says no. Raises OSError or ValueError when Cloudflare could not be asked or answered nonsense."""
    fields = {"secret": secret, "response": token}
    if remote_ip:
        fields["remoteip"] = remote_ip
    request = urllib.request.Request(url, data=urllib.parse.urlencode(fields).encode(), method="POST",
                                     headers={"content-type": "application/x-www-form-urlencoded"})
    with urllib.request.urlopen(request, timeout=timeout) as answer:
        verdict = json.loads(answer.read(65536))
    if not isinstance(verdict, dict):
        raise ValueError("unexpected answer from siteverify")
    return verdict.get("success") is True and verdict.get("action") == "visitor"


# A share id is a key to a recording: it must never appear in a log line or an error report. These two helpers put
# "<id>" in its place, for /s/<id>, /embed/<id> and /api/shares/<id>.
SHARE_API_RE = re.compile(r"(/api/shares/)[^/?#\s]+")
SHARE_PAGE_RE = re.compile(r"(/(?:s|embed)/)[^/?#\s]+")


def scrub_share_path(value):
    """The same path or URL with any share id replaced by "<id>"."""
    return SHARE_PAGE_RE.sub(r"\1<id>", SHARE_API_RE.sub(r"\1<id>", str(value)))


def route_label(request):
    """What to call this request in a log: its route template when it has one, else its path with share ids removed."""
    template = getattr(request.scope.get("route"), "path", None)
    return template or scrub_share_path(request.url.path)


def scrub_event(event, hint=None):
    """An error report keeps where the server failed, never what a visitor sent: no request body, headers, cookies or
    query, no user or address, no local variables, and no exception messages (they can quote a program)."""
    request = event.get("request")
    if isinstance(request, dict):
        url = scrub_share_path(str(request.get("url", "")).split("?")[0])
        event["request"] = {"method": request.get("method"), "url": url}
    for key in ("user", "extra"):
        event.pop(key, None)
    for exception in (event.get("exception") or {}).get("values", []) or []:
        exception.pop("value", None)
        for frame in (exception.get("stacktrace") or {}).get("frames", []) or []:
            frame.pop("vars", None)
    for thread in (event.get("threads") or {}).get("values", []) or []:
        for frame in (thread.get("stacktrace") or {}).get("frames", []) or []:
            frame.pop("vars", None)
    for crumb in (event.get("breadcrumbs") or {}).get("values", []) or []:
        crumb.pop("data", None)
    return event


def scrub_breadcrumb(crumb, hint=None):
    crumb.pop("data", None)
    return crumb


def start_error_reports(dsn, environment):
    """Send server errors to Sentry when a DSN is given and sentry-sdk is installed (backend/requirements-server.txt,
    in the Docker image). Returns whether reports are on."""
    if not dsn:
        return False
    try:
        import sentry_sdk
    except ImportError:
        log.warning("CODEVIZ_SENTRY_DSN is set, but sentry-sdk is not installed (pip install -r backend/requirements-server.txt); "
                    "error reports are off.")
        return False
    sentry_sdk.init(dsn=dsn, environment=environment, send_default_pii=False, include_local_variables=False,
                    max_request_body_size="never", before_send=scrub_event, before_breadcrumb=scrub_breadcrumb,
                    traces_sample_rate=0.0)
    return True
