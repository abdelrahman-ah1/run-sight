"""Recording must not change what a program computes: comprehensions in Python 3.12 (PEP 709).

Python 3.12 runs comprehensions inline, with their loop variables as hidden fast locals of the enclosing frame. Reading
frame.f_locals from a trace function in a module or class-body frame made Python write those variables back as None:
a nested comprehension at the top level failed with a TypeError, and a dict comprehension computed a wrong result.
Each program here asserts its own answer, so a recording that changes it ends in an error.

The same holds for the access notes: `v[i] = x` and `v[i] += x` are rewritten to record which cell moved, and a rewrite
that evaluated the container or the index a second time, or in another order, would change what the program computes.
"""
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from trace_capture import capture  # noqa: E402

CASES = {
    "nested at the top level": "m = [[1, 2, 3], [4, 5, 6]]\nt = [[m[r][c] for r in range(2)] for c in range(3)]\nassert t == [[1, 4], [2, 5], [3, 6]]\n",
    "dict and set at the top level": ("d = {k: [v for v in range(k)] for k in range(3)}\ns = {(a, b) for a in range(2) for b in range(2)}\n"
                                      "assert d == {0: [], 1: [0], 2: [0, 1]} and len(s) == 4\n"),
    "in a class body": ("class K:\n    t = [[c * 10 + r for r in range(2)] for c in range(3)]\n    d = {k: [v for v in range(k)] for k in range(3)}\n"
                        "assert K.t == [[0, 1], [10, 11], [20, 21]] and K.d == {0: [], 1: [0], 2: [0, 1]}\n"),
    "in a function": "def f():\n    m = [[1, 2], [3, 4]]\n    return [[m[r][c] for r in range(2)] for c in range(2)]\nassert f() == [[1, 3], [2, 4]]\n",
}


class Comprehensions(unittest.TestCase):
    def test_recording_does_not_change_the_result(self):
        for name, src in CASES.items():
            with self.subTest(name):
                r = capture(src, max_events=2000)
                self.assertEqual((r["status"], r.get("error")), ("ok", None))

    def test_top_level_variables_are_still_shown(self):
        r = capture(CASES["nested at the top level"], max_events=2000)
        self.assertEqual(sorted(r["events"][-1]["frames"][0]["locals"]), ["m", "t"])

    def test_a_class_body_with_a_comprehension_is_marked_as_left_out(self):
        r = capture(CASES["in a class body"], max_events=2000)
        inside = [e for e in r["events"] if e["frames"][-1]["function"] == "K"]
        self.assertTrue(inside and all("locals" in e["truncated"] for e in inside))


class SubscriptRewrites(unittest.TestCase):
    """`v[i] = x` and `v[i] += x`, rewritten to note the cell. The note is a recording detail; the program's own result is
    not, and Python evaluates the value before the container and the index, once each."""

    def test_an_augmented_assignment_evaluates_its_container_once(self):
        source = ("calls = []\n"
                  "a = [0]\n"
                  "i = 0\n"
                  "def container():\n"
                  "    calls.append(1)\n"
                  "    return a\n"
                  "container()[i] += 5\n"
                  "assert calls == [1], calls\n"
                  "assert a == [5], a\n")
        r = capture(source, max_events=200)
        self.assertEqual((r["status"], r.get("error")), ("ok", None))

    def test_an_augmented_assignment_on_a_plain_subscript_is_still_noted(self):
        r = capture("a = [0, 0]\na[1] += 3\nassert a == [0, 3]\n", max_events=200)
        self.assertEqual((r["status"], r.get("error")), ("ok", None))
        modes = [note["mode"] for event in r["events"] for note in event.get("accesses", [])]
        self.assertIn("readwrite", modes)

    def test_an_assignment_evaluates_value_then_container_then_index(self):
        source = ("order = []\n"
                  "a = [0]\n"
                  "def value():\n"
                  "    order.append('value')\n"
                  "    return 7\n"
                  "def container():\n"
                  "    order.append('container')\n"
                  "    return a\n"
                  "def index():\n"
                  "    order.append('index')\n"
                  "    return 0\n"
                  "container()[index()] = value()\n"
                  "assert order == ['value', 'container', 'index'], order\n")
        r = capture(source, max_events=200)
        self.assertEqual((r["status"], r.get("error")), ("ok", None))


if __name__ == "__main__":
    unittest.main()
