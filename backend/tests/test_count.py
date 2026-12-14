"""Counting runs for the growth estimate (trace_capture.count, cpp_trace.count_cpp, POST /api/count).

Expected counts are worked out from the programs: a `for i in range(n)` line runs n + 1 times (the last check ends the
loop) and its body n times; fib(n) makes C(n) = C(n-1) + C(n-2) + 1 calls, so fib(10) makes 177.
"""
import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from trace_capture import count  # noqa: E402
import cpp_trace  # noqa: E402

HAVE_CPP = bool(cpp_trace.find_tools()[1] and cpp_trace.find_gcov(cpp_trace.find_tools()[1]))
PY_FIB = "def fib(n):\n    if n < 2:\n        return n\n    return fib(n - 1) + fib(n - 2)\n\nprint(fib({n}))\n"
CPP_FIB = "#include <cstdio>\nint fib(int n) {\n    if (n < 2) return n;\n    return fib(n - 1) + fib(n - 2);\n}\nint main() {\n    printf(\"%d\\n\", fib(N));\n    return 0;\n}\n"


class PythonCounts(unittest.TestCase):
    def test_loop_lines(self):
        r = count("total = 0\nfor i in range(50):\n    total += i\n")
        self.assertEqual(r["status"], "ok")
        self.assertEqual(r["per_line"], {"1": 1, "2": 51, "3": 50})
        self.assertEqual((r["lines"], r["calls"]), (102, 0))

    def test_recursive_calls(self):
        r = count(PY_FIB.format(n=10))
        self.assertEqual((r["status"], r["calls"], r["functions"]), ("ok", 177, {"fib": 177}))
        self.assertEqual(r["per_line"]["2"], 177)             # every call checks the base case

    def test_far_beyond_the_recording_limit(self):
        r = count("total = 0\nfor i in range(100000):\n    total += i\n", timeout=10)
        self.assertEqual((r["status"], r["lines"]), ("ok", 200002))

    def test_input_and_output(self):
        r = count("name = input()\nprint('hi', name)\n", stdin="Ada\n")
        self.assertEqual((r["status"], r["lines"]), ("ok", 2))

    def test_failures_are_statuses(self):
        self.assertEqual(count("x = [1]\nprint(x[3])\n")["error"], {"type": "IndexError"})
        bad = count("def f(:\n    pass\n")
        self.assertEqual((bad["status"], bad["error"]["type"], bad["lines"]), ("error", "SyntaxError", None))
        self.assertEqual(count("while True:\n    pass\n", max_lines=1000)["status"], "limit")
        self.assertEqual(count("while True:\n    pass\n", timeout=0.5)["status"], "timeout")

    def test_bounds_are_checked(self):
        with self.assertRaises(ValueError):
            count("x = 1\n", max_lines=0)
        with self.assertRaises(ValueError):
            count("x" * 70000)


@unittest.skipUnless(HAVE_CPP, "needs g++ and gcov")
class CppCounts(unittest.TestCase):
    def test_loop_lines(self):
        src = "int main() {\n    int t = 0;\n    for (int i = 0; i < 50; i++) {\n        t += i;\n    }\n    return t > 0 ? 0 : 1;\n}\n"
        r = cpp_trace.count_cpp(src, "", 5.0)
        self.assertEqual(r["status"], "ok")
        self.assertEqual(r["per_line"]["4"], 50)              # the loop body
        self.assertEqual(r["calls"], 0)                       # main is not counted

    def test_recursive_calls(self):
        r = cpp_trace.count_cpp(CPP_FIB.replace("N", "10"), "", 5.0)
        self.assertEqual((r["status"], r["calls"], r["functions"]), ("ok", 177, {"fib": 177}))

    def test_an_exit_code_is_the_programs_answer_not_a_failed_count(self):
        r = cpp_trace.count_cpp("int main() {\n    int t = 0;\n    t += 1;\n    return 3;\n}\n", "", 5.0)
        self.assertEqual((r["status"], r["exit_code"], r["per_line"]["3"]), ("ok", 3, 1))

    def test_failures_are_statuses(self):
        self.assertEqual(cpp_trace.count_cpp("int main() { int x = ; }", "", 5.0)["error"]["type"], "CompileError")
        crash = cpp_trace.count_cpp("int main() { int* p = nullptr; return *p; }", "", 5.0)
        self.assertEqual((crash["status"], crash["lines"]), ("error", None))
        self.assertEqual(cpp_trace.count_cpp("int main() { while (true) {} }", "", 0.5)["status"], "timeout")
        self.assertEqual(cpp_trace.count_cpp("#include <thread>\nint main() {}\n", "", 5.0)["status"], "unsupported")


try:
    from fastapi.testclient import TestClient
    from backend import app as backend
except ImportError as exc:
    TestClient = None


@unittest.skipIf(TestClient is None, "backend dependencies not installed")
class CountApi(unittest.TestCase):
    def post(self, body):
        client = TestClient(backend.app, base_url="http://127.0.0.1:8000")
        return client.post("/api/count", content=json.dumps(body), headers={"content-type": "application/json"})

    def test_python(self):
        r = self.post({"source": PY_FIB.format(n=10)})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["calls"], 177)

    @unittest.skipUnless(HAVE_CPP, "needs g++ and gcov")
    def test_cpp(self):
        r = self.post({"source": CPP_FIB.replace("N", "10"), "language": "cpp"})
        self.assertEqual((r.status_code, r.json()["calls"]), (200, 177))

    def test_a_failing_program_is_a_status_not_an_http_error(self):
        r = self.post({"source": "raise ValueError('x')\n"})
        self.assertEqual((r.status_code, r.json()["status"], r.json()["error"]), (200, "error", {"type": "ValueError"}))

    def test_request_bounds(self):
        self.assertEqual(self.post({"source": "x = 1\n", "max_lines": 0}).status_code, 422)
        self.assertEqual(self.post({"source": "x = 1\n", "timeout": 60}).status_code, 422)

    def test_health_says_whether_cpp_can_be_counted(self):
        client = TestClient(backend.app, base_url="http://127.0.0.1:8000")
        self.assertIn("available", client.get("/api/health").json()["cpp"])      # what the page enables C++ from
        old, backend.METRICS_TOKEN = backend.METRICS_TOKEN, "test-token"        # the tools themselves: /api/health/detail
        try:
            detail = client.get("/api/health/detail", headers={"authorization": "Bearer test-token"}).json()
        finally:
            backend.METRICS_TOKEN = old
        self.assertIn("gcov", detail["cpp"])


if __name__ == "__main__":
    unittest.main()
