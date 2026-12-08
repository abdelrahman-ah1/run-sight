"""The static time complexity of a Python program (backend/complexity.py, POST /api/complexity).

The reader walks the syntax tree: a loop contributes its own count in terms of the input size, nesting multiplies, and a
recursive call contributes the depth its argument walks. What it cannot express it refuses, with the line: a wrong class
would teach the wrong thing.
"""
import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from backend.complexity import analyze  # noqa: E402

try:
    from fastapi.testclient import TestClient
    from backend import app as backend
except ImportError as exc:  # M1 users who never installed backend/requirements.txt
    raise unittest.SkipTest(f"backend dependencies not installed ({exc}); see backend/requirements.txt")
client = TestClient(backend.app, base_url="http://127.0.0.1:8000")
JSON = {"content-type": "application/json"}

NESTED = """n = int(input())
total = 0
for i in range(n):
    for j in range(n):
        total += i * j
print(total)
"""
SINGLE = """n = int(input())
total = 0
for i in range(n):
    total += i
print(total)
"""
FACTORIAL = """def main():
    n = int(input())
    print(fact(n))

def fact(k):
    if k <= 1:
        return 1
    return k * fact(k - 1)
"""
FIB = """def fib(k):
    if k < 2:
        return k
    return fib(k - 1) + fib(k - 2)

n = int(input())
print(fib(n))
"""
PERMUTATIONS = """def main():
    n = int(input())
    print(perm(n))

def perm(k):
    if k == 0:
        return 1
    total = 0
    for i in range(k):
        total += perm(k - 1)
    return total
"""
BINARY_SEARCH = """def main():
    n = int(input())
    low, high = 0, n
    while low <= high:
        mid = (low + high) // 2
        if mid * mid > n:
            high = mid - 1
        else:
            low = mid + 1
    print(high)
"""
SQRT = """n = int(input())
count = 0
i = 1
while i * i <= n:
    count += 1
    i += 1
print(count)
"""
HALVING = """n = int(input())
while n > 0:
    n = n // 2
print(n)
"""
HELPER = """def main():
    n = int(input())
    total = 0
    for i in range(n):
        total += scan(n)
    print(total)

def scan(k):
    s = 0
    for j in range(k):
        s += j
    return s
"""
REFUSED = """n = int(input())
stack = [n]
while stack:
    x = stack.pop()
print(x)
"""


class Classes(unittest.TestCase):
    def test_nested_loops_are_quadratic(self):
        r = analyze(NESTED)
        self.assertTrue(r["known"])
        self.assertEqual(r["class"], "n²")
        self.assertEqual(r["size"], "n")
        self.assertEqual(r["entry"], "program")
        by_line = {l["line"]: l["class"] for l in r["lines"]}
        self.assertEqual(by_line[3], "n")       # the outer loop itself
        self.assertEqual(by_line[5], "n²")      # the body of both

    def test_one_loop_is_linear(self):
        r = analyze(SINGLE)
        self.assertEqual((r["known"], r["class"]), (True, "n"))

    def test_a_recursion_that_shrinks_by_one_is_linear(self):
        r = analyze(FACTORIAL)
        self.assertEqual((r["known"], r["class"]), (True, "n"))
        self.assertEqual(r["entry"], "main")

    def test_two_recursive_calls_are_exponential(self):
        r = analyze(FIB)
        self.assertEqual((r["known"], r["class"]), (True, "exponential"))

    def test_a_recursive_call_inside_a_loop_is_factorial(self):
        r = analyze(PERMUTATIONS)
        self.assertEqual((r["known"], r["class"]), (True, "n!"))

    def test_binary_search_halves(self):
        r = analyze(BINARY_SEARCH)
        self.assertEqual((r["known"], r["class"]), (True, "log n"))

    def test_a_square_root_loop(self):
        r = analyze(SQRT)
        self.assertEqual((r["known"], r["class"]), (True, "√n"))

    def test_a_counter_that_halves_is_logarithmic(self):
        r = analyze(HALVING)
        self.assertEqual((r["known"], r["class"]), (True, "log n"))

    def test_a_helper_called_inside_a_loop_multiplies(self):
        r = analyze(HELPER)
        self.assertEqual((r["known"], r["class"]), (True, "n²"))
        self.assertTrue(any(l["why"].startswith("in scan()") for l in r["lines"]))

    def test_a_program_that_reads_no_input_is_constant(self):
        r = analyze("total = 0\nfor i in range(10):\n    total += i\nprint(total)\n")
        self.assertEqual((r["known"], r["class"], r["size"]), (True, "constant", None))

    def test_a_loop_that_runs_until_the_data_is_empty_is_refused(self):
        r = analyze(REFUSED)
        self.assertFalse(r["known"])
        self.assertIsNone(r["class"])
        self.assertEqual(r["refused"]["line"], 3)
        self.assertIn("condition on the data", r["refused"]["reason"])

    def test_recursion_that_does_not_move_towards_its_base_case_is_refused(self):
        r = analyze("def f(k):\n    return f(k)\n\nn = int(input())\nprint(f(n))\n")
        self.assertFalse(r["known"])
        self.assertIn("same size", r["refused"]["reason"])

    def test_a_program_that_does_not_parse_is_refused_not_raised(self):
        r = analyze("def broken(:\n")
        self.assertFalse(r["known"])
        self.assertIn("does not parse", r["refused"]["reason"])

    def test_a_data_dependent_bound_does_not_hide_a_later_line(self):
        r = analyze("n = int(input())\nfor i in range(n):\n    pass\nwhile n > 0:\n    n -= 1\n")
        self.assertTrue(r["known"])
        self.assertEqual(r["class"], "n")


class Endpoint(unittest.TestCase):
    def post(self, body):
        return client.post("/api/complexity", content=json.dumps(body), headers=JSON)

    def test_python_source_comes_back_as_a_class(self):
        r = self.post({"source": NESTED, "language": "python"})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["class"], "n²")
        self.assertEqual(r.headers.get("cache-control"), "no-store")

    def test_cpp_says_it_cannot_tell_yet(self):
        r = self.post({"source": "#include <iostream>\nint main() { return 0; }\n", "language": "cpp"})
        self.assertEqual(r.status_code, 200)
        body = r.json()
        self.assertFalse(body["known"])
        self.assertIn("C++", body["refused"]["reason"])
        self.assertEqual(body["lines"], [])

    def test_the_language_defaults_to_python(self):
        r = self.post({"source": SINGLE})
        self.assertEqual(r.json()["class"], "n")
