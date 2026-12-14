"""Load test for a Code Visualizer server: runs arrive at random times at a steady average rate from many visitors,
half Python and half C++ by default, and the report says how long they took and how many failed.

Gate 2 asks for 3x the pilot's peak (3 runs a second, docs/LAUNCH_PLAN.md), so the default is 9 runs a second for a
minute. It passes when at least 99% of runs come back ok and the 95th-percentile time stays under 1 s for Python and
3 s for C++ (time from sending the run to having its whole recording, as the browser sees it).

    python -m backend.load_test http://127.0.0.1:8080
    python -m backend.load_test URL --rate 5 --duration 120 --cpp-share 0.3 --repeat-share 0.5 --json result.json

Point it at a server with no visitor check: with Turnstile on, every run needs a browser that passed it. On the real
server, that is a copy started with the Turnstile keys left out, never the one visitors use. All visitors here share
this computer's address, the way a class behind one campus address does, so the per-address limits apply as they
would there. Some runs repeat a program sent earlier (--repeat-share), the way students run the same example; the rest
are new programs, so they miss the repeat-run cache and the C++ build cache. Standard library only."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
import random
import sys
import threading
import time
import urllib.error
import urllib.request

PYTHON = [
    "def total(items):\n    s = 0\n    for x in items:\n        s += x\n    return s\n\nnums = [{k} + i for i in range(8)]\nprint(total(nums))\n",
    "words = ['tree', 'graph', 'list', 'stack']\ncount = {{}}\nfor w in words:\n    count[w] = len(w) + {k}\nprint(count)\n",
    "class Node:\n    def __init__(self, v, nxt=None):\n        self.v = v\n        self.nxt = nxt\n\n"
    "head = None\nfor i in range(5):\n    head = Node(i * {k}, head)\nwhile head:\n    print(head.v)\n    head = head.nxt\n",
]
CPP = [
    "#include <cstdio>\nint main() {{\n    int a[5] = {{{k}, 2, 3, 4, 5}};\n    int s = 0;\n"
    "    for (int i = 0; i < 5; i++) s += a[i];\n    printf(\"%d\\n\", s);\n}}\n",
    "#include <iostream>\n#include <vector>\nint main() {{\n    std::vector<int> v;\n    for (int i = 0; i < 6; i++) v.push_back(i * {k});\n"
    "    long s = 0;\n    for (int x : v) s += x;\n    std::cout << s << '\\n';\n}}\n",
    "#include <bits/stdc++.h>\nusing namespace std;\nint main() {{\n    map<string, int> m;\n    m[\"a\"] = {k};\n    m[\"b\"] = 2;\n"
    "    for (auto& [key, value] : m) cout << key << value << '\\n';\n}}\n",
]


def percentile(values, p):
    if not values:
        return None
    values = sorted(values)
    return values[min(len(values) - 1, int(round(p / 100 * (len(values) - 1))))]


class Visitor:
    """One browser: keeps the visitor cookie the server gives it."""
    def __init__(self):
        self.cookie = None
        self.lock = threading.Lock()


def send(base, visitor, language, source, timeout):
    body = json.dumps({"language": language, "source": source, "stdin": ""}).encode()
    headers = {"content-type": "application/json"}
    if visitor.cookie:
        headers["cookie"] = visitor.cookie
    started = time.monotonic()
    request = urllib.request.Request(base + "/api/trace", data=body, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as r:
            raw, status, answer_headers = r.read(), r.status, r.headers
    except urllib.error.HTTPError as e:
        raw, status, answer_headers = e.read(), e.code, e.headers
    except OSError as e:
        return {"seconds": time.monotonic() - started, "http": 0, "outcome": f"connection: {type(e).__name__}"}
    seconds = time.monotonic() - started
    for line in answer_headers.get_all("set-cookie") or []:
        if line.startswith("codeviz_visitor="):
            with visitor.lock:
                visitor.cookie = line.split(";")[0]          # sent back as is, even over plain HTTP
    try:
        answer = json.loads(raw)
    except ValueError:
        answer = {}
    if status == 200:
        outcome = answer.get("status", "?")
    else:
        outcome = (answer.get("error") or {}).get("code") or f"http_{status}"
    return {"seconds": seconds, "http": status, "outcome": outcome, "cache": answer_headers.get("x-codeviz-cache", "")}


def main():
    parser = argparse.ArgumentParser(description="Load test: runs at a steady rate, then a report and a verdict.")
    parser.add_argument("url", help="the server, such as http://127.0.0.1:8080")
    parser.add_argument("--rate", type=float, default=9.0, help="runs a second, on average (default 9: 3x the pilot's peak)")
    parser.add_argument("--duration", type=float, default=60.0, help="seconds of sending (default 60)")
    parser.add_argument("--cpp-share", type=float, default=0.5, help="share of runs that are C++ (default 0.5)")
    parser.add_argument("--repeat-share", type=float, default=0.3, help="share of runs that repeat an earlier program (default 0.3)")
    parser.add_argument("--visitors", type=int, default=40, help="browsers the runs come from (default 40)")
    parser.add_argument("--p95-python", type=float, default=1.0, help="pass only if 95%% of Python runs take at most this (s)")
    parser.add_argument("--p95-cpp", type=float, default=3.0, help="pass only if 95%% of C++ runs take at most this (s)")
    parser.add_argument("--timeout", type=float, default=60.0, help="give up on one run after this many seconds")
    parser.add_argument("--seed", type=int, default=None,
                        help="fixes the programs and timing; default: a new seed each time, so no run hits the cache of an earlier test")
    parser.add_argument("--json", help="also write every run's result to this file")
    args = parser.parse_args()
    base = args.url.rstrip("/")
    if args.seed is None:
        args.seed = int(time.time()) % 1_000_000
    rng = random.Random(args.seed)

    try:
        with urllib.request.urlopen(base + "/api/health", timeout=10) as r:
            health = json.loads(r.read())
        detail = {}                                     # the build and the run slots, when this shell has the token
        token = os.environ.get("CODEVIZ_METRICS_TOKEN", "").strip()
        if token:
            ask = urllib.request.Request(base + "/api/health/detail", headers={"authorization": f"Bearer {token}"})
            with urllib.request.urlopen(ask, timeout=10) as r:
                detail = json.loads(r.read())
    except (OSError, ValueError) as e:
        sys.exit(f"Cannot reach {base}/api/health: {e}")
    if health.get("visitor_check"):
        sys.exit("This server needs the Turnstile visitor check for every run; load-test a copy without the Turnstile keys.")
    print(f"Server: {'public' if health.get('public') else 'local'} mode, {detail.get('max_concurrent_runs', '?')} runs at once, "
          f"sandbox {'on' if (detail.get('sandbox') or {}).get('active') else 'off or unknown (set CODEVIZ_METRICS_TOKEN)'}.")
    print(f"Sending {args.rate:g} runs/s for {args.duration:g} s: {args.cpp_share:.0%} C++, {args.repeat_share:.0%} repeats, "
          f"from {args.visitors} visitors, seed {args.seed}...", flush=True)

    visitors = [Visitor() for _ in range(args.visitors)]
    sent = {"python": [], "cpp": []}                       # programs sent so far, for repeats
    counter = [0]
    results, futures = [], []
    pool = ThreadPoolExecutor(max_workers=256)
    start = time.monotonic()
    next_at = start

    def one(n, language, kind, source, at):
        r = send(base, visitors[n % len(visitors)], language, source, args.timeout)
        r.update(language=language, kind=kind, sent_at=round(at - start, 3))
        results.append(r)

    while True:
        next_at += rng.expovariate(args.rate)
        if next_at - start > args.duration:
            break
        time.sleep(max(0.0, next_at - time.monotonic()))
        at = next_at
        language = "cpp" if rng.random() < args.cpp_share else "python"
        if sent[language] and rng.random() < args.repeat_share:
            kind, source = "repeat", rng.choice(sent[language])
        else:
            counter[0] += 1
            templates = CPP if language == "cpp" else PYTHON
            kind, source = "new", templates[counter[0] % len(templates)].format(k=counter[0] + 100_000 * args.seed)
            sent[language].append(source)
        futures.append(pool.submit(one, len(futures), language, kind, source, at))
    for f in futures:
        f.result()
    pool.shutdown()
    took = time.monotonic() - start

    ok_rate = sum(r["outcome"] == "ok" for r in results) / max(1, len(results))
    print(f"\n{len(results)} runs in {took:.0f} s ({len(results) / args.duration:.1f}/s offered).")
    print(f"{'':8} {'runs':>5} {'ok':>5} {'refused':>8} {'failed':>7} {'p50':>7} {'p95':>7} {'p99':>7} {'max':>7}   repeats")
    verdict, reasons = True, []
    for language, label, limit in (("python", "Python", args.p95_python), ("cpp", "C++", args.p95_cpp)):
        mine = [r for r in results if r["language"] == language]
        ok = [r["seconds"] for r in mine if r["outcome"] == "ok"]
        refused = [r for r in mine if r["http"] in (429, 503)]
        failed = len(mine) - len(ok) - len(refused)
        fmt = lambda v: f"{v:6.2f}s" if v is not None else "      -"  # noqa: E731
        p95 = percentile(ok, 95)
        hits = sum(r.get("cache") == "hit" for r in mine)
        print(f"{label:8} {len(mine):5} {len(ok):5} {len(refused):8} {failed:7} {fmt(percentile(ok, 50))} {fmt(p95)} "
              f"{fmt(percentile(ok, 99))} {fmt(max(ok) if ok else None)}   {sum(r['kind'] == 'repeat' for r in mine)} ({hits} cache hits)")
        if mine and (p95 is None or p95 > limit):
            verdict = False
            reasons.append(f"{label} p95 {fmt(p95).strip()} over {limit:g} s")
    problems = {}
    for r in results:
        if r["outcome"] != "ok":
            problems[r["outcome"]] = problems.get(r["outcome"], 0) + 1
    if problems:
        print("Not ok: " + ", ".join(f"{k} {v}" for k, v in sorted(problems.items(), key=lambda kv: -kv[1])))
    if ok_rate < 0.99:
        verdict = False
        reasons.append(f"only {ok_rate:.1%} ok")
    print(f"\n{'PASS' if verdict else 'FAIL'}: {ok_rate:.1%} of runs ok" + (f"; {'; '.join(reasons)}" if reasons else
          f"; p95 under {args.p95_python:g} s for Python and {args.p95_cpp:g} s for C++."))
    if args.json:
        with open(args.json, "w") as f:
            json.dump({"args": vars(args), "results": results}, f, indent=1)
    return 0 if verdict else 1


if __name__ == "__main__":
    sys.exit(main())
