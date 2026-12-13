"""The encoder budgets one snapshot's visible heap, not the whole run.

An id names one object for as long as the run can reach it; a snapshot that would draw more than
MAX_NODES_PER_SNAPSHOT keeps what fits and reports the rest; a program that keeps creating objects runs to its
event limit instead of stopping at a count of everything it has ever touched.
"""
import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from trace_capture import capture  # noqa: E402
import worker  # noqa: E402


def run(source, **kw):
    text = capture(source, as_json=True, **kw)
    return json.loads(text)


def refs(event):
    """Every id an event names, from its heap and from the references its locals and nodes make."""
    found = set(event.get("heap", {}))

    def walk(value):
        if isinstance(value, dict):
            if value.get("kind") == "ref" and "id" in value:
                found.add(value["id"])
            for item in value.values():
                walk(item)
        elif isinstance(value, list):
            for item in value:
                walk(item)
    walk(event.get("frames", []))
    walk(event.get("heap", {}))
    return found


class LiveHeap(unittest.TestCase):
    def test_a_program_that_creates_and_drops_objects_runs_to_its_event_limit(self):
        r = run("for i in range(1500):\n    xs = [[i]]\nprint('done')\n", max_events=3000)
        self.assertEqual(r["status"], "trace_limit")
        self.assertEqual(r["limit_hit"], {"kind": "events", "limit": 3000})
        self.assertEqual(len(r["events"]), 3000)

    def test_an_object_keeps_its_id_while_it_stays_reachable(self):
        r = run("xs = [1, 2]\nfor i in range(5):\n    xs.append(i)\nprint(len(xs))\n", max_events=200)
        seen = [e["frames"][-1]["locals"].get("xs") for e in r["events"] if e["frames"]]
        ids = {v["id"] for v in seen if isinstance(v, dict) and v.get("kind") == "ref"}
        self.assertEqual(len(ids), 1, "one live list must keep one id for the whole run")

    def test_an_id_is_never_reused_for_a_different_object(self):
        # Each iteration drops the previous list, so the run creates hundreds of objects. A number is never handed out
        # twice, so an id must keep one type for the whole run: a second type would mean it named two objects.
        r = run("for i in range(300):\n    xs = [[i]]\nprint('done')\n", max_events=2000)
        types = {}
        for e in r["events"]:
            for oid, node in e.get("heap", {}).items():
                kind = node.get("type")
                if oid in types:
                    self.assertEqual(types[oid], kind, f"{oid} named a {types[oid]} and then a {kind}")
                else:
                    types[oid] = kind
        self.assertGreater(len(types), 100, "the program really did create many objects")

    def test_a_snapshot_over_the_budget_reports_unreached_heap(self):
        src = ("class N:\n    def __init__(self, v):\n        self.v = v\n"
               "grid = [[N(i * 40 + j) for j in range(40)] for i in range(40)]\nprint(len(grid))\n")
        r = run(src, max_events=10000)
        self.assertEqual(r["status"], "ok")
        drawn = [e for e in r["events"] if e["line"] == 5]
        self.assertTrue(drawn, "the line after the grid is built must be recorded")
        last = drawn[0]
        self.assertEqual(len(last["heap"]), worker.MAX_NODES_PER_SNAPSHOT)
        self.assertIn("orphans", last["truncated"])
        self.assertGreater(last["unreached_heap"]["count"], 0)
        self.assertGreater(last["unreached_heap"]["bytes"], 0)

    def test_a_snapshot_inside_the_budget_carries_no_note(self):
        r = run("xs = [1, 2, 3]\nprint(len(xs))\n", max_events=100)
        self.assertTrue(all("unreached_heap" not in e for e in r["events"]))

    def test_every_reference_resolves_to_a_node_in_the_same_snapshot_or_is_marked_truncated(self):
        r = run("xs = [[i] for i in range(30)]\nprint(len(xs))\n", max_events=500)
        for e in r["events"]:
            heap = set(e.get("heap", {}))
            for name, value in (e["frames"][-1]["locals"].items() if e["frames"] else []):
                if isinstance(value, dict) and value.get("kind") == "ref":
                    self.assertIn(value["id"], heap, f"{name} points at a node missing from its own snapshot")


if __name__ == "__main__":
    unittest.main()


class Frame:
    """Just enough of a frame for Encoder.snapshot: a code object with a name and locals."""
    def __init__(self, locals_, name="f", line=1):
        self.f_locals = locals_
        self.f_globals = {}
        self.f_lineno = line
        code = type("Code", (), {"co_name": name, "co_flags": 0x0001, "co_nlocals": len(locals_),
                                 "co_filename": worker.FILENAME, "co_firstlineno": 1})
        self.f_code = code()


class TrackingBounds(unittest.TestCase):
    """What the tracker holds, and what makes it let go."""

    def test_it_holds_at_most_the_id_budget(self):
        enc = worker.Encoder()
        for i in range(3000):
            enc.snapshot([Frame({"x": [i]})])
        self.assertLessEqual(len(enc.ids), worker.MAX_TRACKED_IDS)
        self.assertGreater(len(enc.ids), 0)

    def test_it_holds_at_most_the_byte_budget_when_objects_are_large(self):
        enc = worker.Encoder()
        for _ in range(60):
            enc.snapshot([Frame({"x": list(range(50000))})])   # about 400 KiB each
        self.assertLessEqual(enc.bytes, worker.MAX_TRACKED_BYTES)

    def test_a_retired_object_is_released_and_collected(self):
        import gc
        import weakref

        class Box:
            pass

        enc = worker.Encoder()
        first = Box()
        watched = weakref.ref(first)
        enc.snapshot([Frame({"b": first})])
        del first
        # Fill the budget so the oldest unreached object is retired.
        for i in range(worker.MAX_TRACKED_IDS + 50):
            enc.snapshot([Frame({"x": [i]})])
        gc.collect()
        self.assertIsNone(watched(), "a retired object must not stay alive through the tracker")

    def test_an_object_held_only_by_a_closure_keeps_its_id_across_the_gap(self):
        # Between calls the only reference to the list is inside a closure, which the walk cannot see, so the object
        # is not drawn; the tracker keeps its id, so the same list is the same node when it comes back.
        r = run("def make():\n    box = [1]\n    def f():\n        return box\n    return f\n"
                "f = make()\ny = f()\nz = 1\nw = f()\n", max_events=200)
        ids = {v["id"] for e in r["events"] if e["frames"] for v in e["frames"][-1]["locals"].values()
               if isinstance(v, dict) and v.get("kind") == "ref"}
        self.assertEqual(len(ids), 1, f"the closed-over list must keep one id, saw {sorted(ids)}")

    def test_a_generator_program_is_refused_rather_than_recorded_halfway(self):
        # Generators are outside the supported contract, so there is no suspended-frame case to draw: the run comes
        # back as unsupported instead of silently losing the objects a suspended frame holds.
        r = run("def g():\n    x = [1, 2]\n    yield len(x)\n", max_events=100)
        self.assertEqual(r["status"], "unsupported")
