#!/usr/bin/env python3
"""Checks a Code Visualizer server the way a visitor's browser would, and, given its container, runs the sandbox tests
inside it. deploy/update.sh runs this on the new copy before any visitor reaches it, and again through Caddy after the
switch.

    python3 deploy/smoke.py http://127.0.0.1:8001 --container ID --wait 120 --https
    python3 deploy/smoke.py http://127.0.0.1:8080 --quick            # through Caddy: up, and sandboxed
    python3 deploy/smoke.py http://127.0.0.1:8080 --paused cpp       # the overload switch is on for C++

With the Turnstile check on, a run needs a browser that passed it, so the runs are checked inside the container instead
(and the check itself is: a run without it must be refused). Standard library only, so it runs on the server's own
python3. Exits with 0 when every check passed."""
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

PYTHON = 'n = 4\ntotal = 0\nfor i in range(n):\n    total += i\nprint("total", total)\n'
CPP = ('#include <cstdio>\nint main() {\n    int a[3] = {1, 2, 3};\n    int s = 0;\n'
       '    for (int i = 0; i < 3; i++) s += a[i];\n    printf("sum %d\\n", s);\n}\n')
EXPECTED = {"python": "total 6\n", "cpp": "sum 6\n"}

# Recorded inside the container with the server's own recorders, sandbox on: for a server whose runs need Turnstile.
IN_CONTAINER = f"""
import sys
sys.path.insert(0, "/app")
import sandbox, trace_capture, cpp_trace
assert sandbox.active(), "sandbox not active"
py = trace_capture.capture({PYTHON!r}, "", 5, 200)
assert py["status"] == "ok" and py["events"][-1]["stdout"] == {EXPECTED["python"]!r}, py.get("error")
cpp = cpp_trace.capture_cpp({CPP!r}, "", 10, 200)
assert cpp["status"] == "ok" and cpp["events"][-1]["stdout"] == {EXPECTED["cpp"]!r}, cpp.get("error")
print("python and C++ recorded, sandboxed")
"""

failures = []


def check(ok, what, detail=""):
    print(f"{'ok  ' if ok else 'FAIL'} {what}{f': {detail}' if detail else ''}", flush=True)
    if not ok:
        failures.append(what)
    return ok


def request(url, body=None, headers=None, timeout=60):
    """(status, headers, text) for a GET, or a POST of `body` as JSON."""
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, headers={**({"content-type": "application/json"} if data else {}), **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.headers, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read().decode("utf-8", "replace")


def error_code(text):
    try:
        return (json.loads(text).get("error") or {}).get("code")
    except (ValueError, AttributeError):
        return None


def wait_for_health(base, seconds):
    deadline, last = time.monotonic() + seconds, "no answer"
    while True:
        try:
            status, _, text = request(base + "/api/health", timeout=5)
            if status == 200:
                return json.loads(text)
            last = f"HTTP {status}"
        except (OSError, ValueError) as e:
            last = type(e).__name__
        if time.monotonic() >= deadline:
            check(False, "server answers /api/health", f"{last} after {seconds:.0f} s")
            return None
        time.sleep(1)


def health_detail(base):
    """The server's own build, sandbox and cache state: /api/health/detail, which the public /api/health no longer
    publishes. It needs the same token as /api/metrics, read from this script's own environment."""
    token = os.environ.get("CODEVIZ_METRICS_TOKEN", "").strip()
    if not token:                               # on the server: the file the container itself reads
        try:
            for line in open("/etc/codeviz/app.env", encoding="utf-8"):
                if line.strip().startswith("CODEVIZ_METRICS_TOKEN="):
                    token = line.split("=", 1)[1].strip().strip("'\"")
        except OSError:
            token = ""
    if not token:
        return {}
    status, _, text = request(base + "/api/health/detail", headers={"authorization": f"Bearer {token}"})
    try:
        return json.loads(text) if status == 200 else {}
    except ValueError:
        return {}


def check_health(health, detail, quick):
    check(health.get("status") == "ok", "server up", health.get("status", "?"))
    if not detail:
        print("note the sandbox, cache and build checks need CODEVIZ_METRICS_TOKEN in this script's environment")
        return
    sandbox = detail.get("sandbox") or {}
    check(sandbox.get("active") is True, "every run sandboxed",
          f"sandbox {sandbox.get('mode')}, {'active' if sandbox.get('active') else 'NOT active'}")
    if quick:
        return
    check(sandbox.get("nested_namespaces") == "blocked", "runs cannot make namespaces of their own", sandbox.get("nested_namespaces", "?"))
    check(detail.get("public") is True, "public mode (per-visitor limits, sandbox required)")
    cpp = detail.get("cpp") or {}
    check(cpp.get("available", True) is not False, "C++ tools found", ", ".join(f"{k} {v}" for k, v in cpp.items() if k != "available")[:120])


def check_page(base, https):
    status, headers, text = request(base + "/")
    check(status == 200 and "<div id=\"root\"" in text, "the page", f"HTTP {status}")
    csp = headers.get("content-security-policy", "")
    check("default-src 'self'" in csp and "frame-ancestors 'none'" in csp and "object-src 'none'" in csp,
          "Content-Security-Policy", csp[:60] + ("..." if len(csp) > 60 else "") or "missing")
    check(headers.get("x-content-type-options") == "nosniff" and bool(headers.get("referrer-policy")), "other security headers")
    if https:
        check("max-age=" in headers.get("strict-transport-security", ""), "HSTS (the site is served over HTTPS)")
    for path, heading in (("/terms", "<h1>Terms of use</h1>"), ("/privacy", "<h1>Privacy</h1>")):
        status, _, text = request(base + path)
        check(status == 200 and heading in text, f"{path} page", f"HTTP {status}")
        if status == 200 and "no contact address has been set" in text:
            print(f"note {path} has no contact address yet: set CODEVIZ_CONTACT in /etc/codeviz/app.env")


def run(base, language, source):
    body = {"language": language, "source": source, "stdin": "", "max_events": 200}
    started = time.monotonic()
    status, _, text = request(base + "/api/trace", body)
    return status, text, time.monotonic() - started


def check_runs(base, health, paused):
    if health.get("visitor_check"):
        status, text, _ = run(base, "python", PYTHON)
        check(status == 403 and error_code(text) == "visitor_check", "a run without the visitor check is refused", f"HTTP {status}")
        print("note runs need a browser that passed Turnstile; they are checked inside the container (--container)")
        return
    for language, source in (("python", PYTHON), ("cpp", CPP), ("python", PYTHON)):
        status, text, seconds = run(base, language, source)
        if language in paused:
            check(status == 503 and error_code(text) == "language_off", f"{language} run refused while paused", f"HTTP {status}")
            continue
        try:
            trace = json.loads(text) if status == 200 else {}
        except ValueError:
            trace = {}
        events = trace.get("events") or [{}]
        check(status == 200 and trace.get("status") == "ok" and events[-1].get("stdout") == EXPECTED[language],
              f"{language} run", f"HTTP {status}, {trace.get('status') or error_code(text)}, {seconds:.2f} s")


def check_metrics(base):
    token = os.environ.get("CODEVIZ_METRICS_TOKEN", "").strip()
    if not token:
        return
    status, _, _ = request(base + "/api/metrics")
    check(status == 401, "metrics need the token", f"HTTP {status}")
    status, _, text = request(base + "/api/metrics", headers={"authorization": f"Bearer {token}"})
    check(status == 200 and "codeviz_runs_total" in text, "metrics with the token", f"HTTP {status}")


def check_container(container):
    def docker(*args, timeout=600):
        return subprocess.run(["docker", "exec", *args], capture_output=True, text=True, timeout=timeout)
    tests = docker("-e", "CODEVIZ_PUBLIC=0", "-w", "/app", container, "python3", "-m", "unittest", "-q", "backend.tests.test_sandbox")
    summary = [line for line in tests.stderr.splitlines() if line.startswith(("Ran ", "OK", "FAILED"))]
    if not check(tests.returncode == 0, "sandbox tests inside the image", " ".join(summary)):
        print(tests.stderr[-3000:])
    direct = docker(container, "python3", "-c", IN_CONTAINER, timeout=120)
    if not check(direct.returncode == 0, "Python and C++ recorded inside the image", direct.stdout.strip() or direct.stderr.strip()[-300:]):
        print(direct.stderr[-3000:])


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("url", help="the server, such as http://127.0.0.1:8001")
    parser.add_argument("--container", help="also run the sandbox tests inside this container (docker exec)")
    parser.add_argument("--wait", type=float, default=0, help="seconds to wait for the server to answer")
    parser.add_argument("--quick", action="store_true", help="only: up, and sandboxed")
    parser.add_argument("--https", action="store_true", help="the server is set up for HTTPS (expects HSTS)")
    parser.add_argument("--paused", default="", help="languages the overload switch should have paused, such as cpp")
    args = parser.parse_args()
    base = args.url.rstrip("/")
    paused = {w for w in args.paused.lower().replace(",", " ").split() if w in ("python", "cpp", "all")}
    paused = {"python", "cpp"} if "all" in paused else paused

    health = wait_for_health(base, args.wait)
    if health is None:
        return 1
    check_health(health, health_detail(base), args.quick)
    if not args.quick:
        check(set(health.get("paused") or []) == paused, "overload switch", f"paused: {', '.join(health.get('paused') or []) or 'nothing'}")
        check_page(base, args.https)
        check_runs(base, health, paused)
        check_metrics(base)
        if args.container:
            check_container(args.container)
    print(f"{'All checks passed.' if not failures else f'{len(failures)} check(s) failed: ' + '; '.join(failures)}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
