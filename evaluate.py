"""Technical evaluation: rerun the measurements behind docs/EVALUATION.md and print its tables as Markdown.

Run from the repository root (the C++ sections need g++ and gdb, and are skipped with a note without them):
    python3.12 evaluate.py                  # everything, about two minutes
    python3.12 evaluate.py --all-programs   # also compare every C++ test program across the installed g++ versions

Sections:
  1. Python correctness against the hand-written expectations in fixtures/*.expected.json (the tests' oracle).
  2. C++ steps: hand-worked step sequences, and the same steps with every g++ version installed (g++-11, g++-12...).
  3. Limits: what each limit does to a run (status, which limit, how many steps are kept).
  4. Recording cost as programs grow (time, events, size).
Writes nothing. Paste the output into docs/EVALUATION.md together with the environment it ran in (printed first).
"""
import argparse
import gzip
import json
import os
from pathlib import Path
import platform
import shutil
import statistics
import subprocess
import sys
import time
import unittest

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from trace_capture import capture  # noqa: E402
import cpp_trace  # noqa: E402

HAVE_CPP = all(cpp_trace.find_tools())


def table(header, rows):
    out = ["| " + " | ".join(header) + " |", "|" + "---|" * len(header)]
    out += ["| " + " | ".join(str(c) for c in r) + " |" for r in rows]
    print("\n".join(out) + "\n")


def tool_line(cmd):
    try:
        return subprocess.run([cmd, "--version"], capture_output=True, text=True, timeout=10).stdout.splitlines()[0]
    except (OSError, IndexError, subprocess.SubprocessError):
        return "not found"


def environment():
    print("## Environment\n")
    print(f"- {platform.system()} {platform.release()}, {os.cpu_count()} CPU(s), Python {platform.python_version()}")
    if HAVE_CPP:
        gdb, gpp = cpp_trace.find_tools()
        print(f"- {tool_line(gpp)}; {tool_line(gdb)}")
    else:
        print("- g++ and gdb not found: the C++ sections are skipped")
    print()


# ---------------------------------------------------------------- 1. Python correctness
CHECKS = {
    "before_line": "values just before a given line runs",
    "line_series": "a variable's value each time a line runs",
    "calls": "recursion: arguments of every call, return values, deepest stack",
    "same_ref": "two names keep sharing one object through a mutation",
    "different_ref": "a copy is a different object",
    "shared_first_item": "a shallow copy shares its inner list",
    "self_cycle": "an object that refers to itself",
    "stdout": "printed output, with given input",
    "exception_line": "the exception, its line and the state when it was raised",
    "last_line": "a run stopped by the time limit keeps the steps before",
    "final": "final values",
}


class Collect(unittest.TestResult):
    """Records the outcome of each subTest (one per fixture program) and of each test."""
    def __init__(self):
        super().__init__()
        self.sub, self.tests = {}, []

    def addSubTest(self, test, subtest, err):
        self.sub[subtest.params.get("program")] = err is None
        super().addSubTest(test, subtest, err)

    def addSuccess(self, test):
        self.tests.append((test.id(), True))

    def addFailure(self, test, err):
        self.tests.append((test.id(), False))

    def addError(self, test, err):
        self.tests.append((test.id(), False))


def python_correctness():
    print("## 1. Python: recorded states against hand-written expectations\n")
    import test_trace
    result = Collect()
    unittest.defaultTestLoader.loadTestsFromName("test_trace.Fixtures.test_ten_programs").run(result)
    rows = []
    for path in sorted((ROOT / "fixtures").glob("*.expected.json")):
        name = path.name[: -len(".expected.json")]
        keys = json.loads(path.read_text(encoding="utf-8"))
        what = "; ".join(text for key, text in CHECKS.items() if key in keys and not (key == "final" and len(keys) > 3))
        rows.append((name, what or "final values", "pass" if result.sub.get(name, False) else "FAIL"))
    table(["Program", "What is checked (besides the run status)", "Result"], rows)
    other = Collect()
    unittest.defaultTestLoader.loadTestsFromModule(test_trace).run(other)
    passed = sum(1 for _, ok in other.tests if ok)
    print(f"All Python tracer tests (`test_trace.py`, including edge cases and access marks): {passed} of {len(other.tests)} pass.\n")


# ---------------------------------------------------------------- 2. C++ steps
def steps(result):
    return [(e["event"], e["line"], len(e["frames"])) for e in result["events"]]


def compilers():
    found = {"g++ (default)": cpp_trace.find_tools()[1]}
    for v in range(9, 20):
        path = shutil.which(f"g++-{v}")
        if path:
            found[f"g++-{v}"] = path
    return found


def cpp_steps(all_programs):
    print("## 2. C++: the same steps whichever g++ compiles the program\n")
    if not HAVE_CPP:
        print("Skipped: g++ and gdb are not installed.\n")
        return
    result = Collect()
    unittest.defaultTestLoader.loadTestsFromName("backend.tests.test_cpp_steps.CppSteps").run(result)
    hand = [t for t in result.tests if "recursion" in t[0] or "library" in t[0]]
    print("Hand-worked step sequences (`backend/tests/test_cpp_steps.py`): "
          + ", ".join(f"{t[0].rsplit('.', 1)[1]}: {'pass' if t[1] else 'FAIL'}" for t in hand) + ".\n")
    examples = sorted((ROOT / "backend" / "cpp_examples").glob("*.cpp"))
    programs = sorted((ROOT / "backend" / "tests" / "cpp_programs").glob("*.cpp")) if all_programs else []
    recorded = {p.stem: steps(json.loads((ROOT / "frontend" / "public" / "examples" / f"cpp_{p.stem}.trace.json").read_text()))
                for p in examples}
    rows, reference = [], {}
    old = os.environ.get("CODEVIZ_GPP")
    try:
        for label, path in compilers().items():
            os.environ["CODEVIZ_GPP"] = path
            same = sum(steps(cpp_trace.capture_cpp(p.read_text(encoding="utf-8"), "", 5.0, 500)) == recorded[p.stem] for p in examples)
            row = [label, cpp_trace.tool_version(path), f"{same} of {len(examples)}"]
            if programs:
                got = {p.stem: steps(cpp_trace.capture_cpp(p.read_text(encoding="utf-8"), "", 5.0, 500)) for p in programs}
                reference = reference or got
                differ = [k for k in got if got[k] != reference[k]]
                row.append(f"{len(got) - len(differ)} of {len(programs)}" + (f" (differs: {', '.join(differ)})" if differ else ""))
            rows.append(row)
    finally:
        if old is None:
            os.environ.pop("CODEVIZ_GPP", None)
        else:
            os.environ["CODEVIZ_GPP"] = old
    header = ["Compiler", "Version", "Bundled examples with the recorded steps"]
    if programs:
        header.append("Test programs with the same steps as the default compiler")
    table(header, rows)


# ---------------------------------------------------------------- 3. Limits
PY_LIMITS = [
    ("events", "for i in range(100):\n    a = i\n", {"max_events": 10}),
    # One snapshot's heap is budgeted, not the whole run: this grid needs about 1,600 nodes in a single snapshot, so the
    # snapshot keeps 300 and reports the rest instead of ending the run (worker.py MAX_NODES_PER_SNAPSHOT).
    ("snapshot heap", "class N:\n    def __init__(self, v):\n        self.v = v\n"
                      "grid = [[N(i * 40 + j) for j in range(40)] for i in range(40)]\nprint(len(grid))\n",
     {"max_events": 10000}),
    ("stack depth", "def f(n):\n    return f(n + 1)\nf(0)\n", {"max_events": 2000}),
    ("output", "for i in range(100):\n    print('x' * 50)\n", {"max_output": 100}),
    ("time", "x = sum(range(10 ** 10))\n", {"timeout": 0.4}),
    ("memory", "x = bytearray(10 ** 9)\n", {}),
]
CPP_LIMITS = [
    ("events", "int main() {\n    int t = 0;\n    for (int i = 0; i < 100; i++) {\n        t += i;\n    }\n    return t > 0 ? 0 : 1;\n}\n", 10, 5.0),
    ("stack depth", "int f(int n) {\n    return f(n + 1);\n}\nint main() {\n    return f(0);\n}\n", 2000, 5.0),
    ("output", (ROOT / "backend/tests/cpp_programs/big_output.cpp").read_text(), 2000, 5.0),
    ("one line forever", (ROOT / "backend/tests/cpp_programs/infinite_oneline.cpp").read_text(), 2000, 5.0),
    ("time", "int main() {\n    long t = 0;\n    for (long i = 0; i < 100000; i++) {\n        t += i;\n    }\n    return t > 0 ? 0 : 1;\n}\n", 2000, 1.0),
]


def limits():
    print("## 3. What each limit does to a run\n")
    rows = []
    for name, src, kw in PY_LIMITS:
        r = capture(src, **kw)
        over = next((e["unreached_heap"]["count"] for e in r["events"] if e.get("unreached_heap")), 0)
        rows.append(("Python", name, r["status"], json.dumps(r.get("limit_hit")), len(r["events"]), over or ""))
    if HAVE_CPP:
        for name, src, events, timeout in CPP_LIMITS:
            r = cpp_trace.capture_cpp(src, "", timeout, events)
            rows.append(("C++", name, r["status"], json.dumps(r.get("limit_hit")), len(r["events"])))
    table(["Language", "Limit reached", "Status", "limit_hit", "Steps kept", "Not drawn"], rows)


# ---------------------------------------------------------------- 4. Cost
def cost(repeats):
    print("## 4. Recording cost as programs grow\n")
    rows = []
    loop = "total = 0\nfor i in range({n}):\n    total += i\nprint(total)\n"
    chain = "class Node:\n    def __init__(self, v, nxt):\n        self.v = v\n        self.next = nxt\nhead = None\nfor i in range({n}):\n    head = Node(i, head)\n"
    for label, template, sizes in (("Python loop", loop, (50, 250, 500, 990)), ("Python linked list (heap grows)", chain, (25, 100, 250))):
        for n in sizes:
            times, r = [], None
            for _ in range(repeats):
                t0 = time.perf_counter()
                text = capture(template.format(n=n), timeout=10, max_events=2000, as_json=True)
                times.append(time.perf_counter() - t0)
            r = json.loads(text)
            ms = statistics.median(times) * 1000
            rows.append((label, n, r["status"], len(r["events"]), f"{ms:.0f}", f"{ms * 1000 / max(1, len(r['events'])):.0f}",
                         f"{len(text) / 1024:.0f}", f"{len(gzip.compress(text.encode(), 4)) / 1024:.1f}"))
    if HAVE_CPP:
        src = "#include <cstdio>\nint main() {{\n    int total = 0;\n    for (int i = 0; i < {n}; i++) {{\n        total += i;\n    }}\n    printf(\"%d\\n\", total);\n    return 0;\n}}\n"
        for n in (20, 100, 400):
            t0 = time.perf_counter()
            r = cpp_trace.capture_cpp(src.format(n=n), "", 10.0, 2000)
            ms = (time.perf_counter() - t0) * 1000
            text = json.dumps(r)
            rows.append(("C++ loop (compile, trace, memory check)", n, r["status"], len(r["events"]), f"{ms:.0f}",
                         f"{r['trace_ms'] * 1000 / max(1, len(r['events'])):.0f}", f"{len(text) / 1024:.0f}",
                         f"{len(gzip.compress(text.encode(), 4)) / 1024:.1f}"))
    table(["Program", "Size n", "Status", "Events", "Record ms", "µs per event", "JSON KiB", "gzip KiB"], rows)
    print(f"Python times are the median of {repeats} runs and include starting the worker process. C++ times are one run of"
          " the whole pipeline; its µs per event divides the gdb part alone (which includes starting gdb) by the events.\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--all-programs", action="store_true", help="also compare every C++ test program across compilers")
    parser.add_argument("--repeats", type=int, default=3, help="runs per Python cost measurement (median is shown)")
    args = parser.parse_args()
    environment()
    python_correctness()
    cpp_steps(args.all_programs)
    limits()
    cost(args.repeats)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
