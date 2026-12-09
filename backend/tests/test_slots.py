"""Objects that keep their state in __slots__, and the stdlib mappings that are not plain dicts.

A slotted class has no __dict__, so every one of its instances used to be recorded as an opaque object: the treap program
that started this showed "TreapNode: internal data not captured" for every node, with no val, prio or left/right. An
OrderedDict used to come out as an object with no entries at all, so its contents were invisible.
"""
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from trace_capture import capture  # noqa: E402


def last(trace):
    return trace["events"][-1]


def node_of(trace, name, frame=0):
    event = last(trace)
    ref = event["frames"][frame]["locals"][name]
    return event["heap"][ref["id"]]


def fields(node):
    return {k: v.get("value", v.get("id")) for k, v in (node.get("fields") or {}).items()}


class Slots(unittest.TestCase):
    def test_a_slotted_object_is_captured_with_its_fields(self):
        src = ('class Node:\n'
               '    __slots__ = ("val", "prio", "left", "right")\n'
               '    def __init__(self, val, prio):\n'
               '        self.val = val\n'
               '        self.prio = prio\n'
               '        self.left = None\n'
               '        self.right = None\n'
               'a = Node(3, 7)\n'
               'b = Node(1, 2)\n'
               'a.left = b\n'
               'root = a\n')
        r = capture(src)
        self.assertEqual(r["status"], "ok")
        root = node_of(r, "root")
        self.assertNotIn("opaque", root)
        self.assertEqual((root["type"], fields(root)["val"], fields(root)["prio"]), ("Node", 3, 7))
        # The pointers are references to the other object, not copies: that is what draws the edge.
        left = root["fields"]["left"]
        self.assertEqual(left["kind"], "ref")
        self.assertEqual(last(r)["heap"][left["id"]]["type"], "Node")
        self.assertIsNone(root["fields"]["right"].get("id"))

    def test_slots_are_inherited_and_a_slot_never_assigned_is_left_out(self):
        src = ('class Base:\n'
               '    __slots__ = ("name",)\n'
               'class Child(Base):\n'
               '    __slots__ = ("size", "spare")\n'
               'c = Child()\n'
               'c.name = "x"\n'
               'c.size = 4\n'
               'obj = c\n')
        r = capture(src)
        self.assertEqual(r["status"], "ok")
        got = fields(node_of(r, "obj"))
        self.assertEqual(got, {"name": "x", "size": 4})   # spare was declared and never set: not invented

    def test_a_class_with_both_a_dict_and_slots_shows_each_field_once(self):
        src = ('class Both:\n'
               '    __slots__ = ("a", "__dict__")\n'
               'b = Both()\n'
               'b.a = 1\n'
               'b.extra = 2\n'
               'obj = b\n')
        r = capture(src)
        self.assertEqual(r["status"], "ok")
        node = node_of(r, "obj")
        self.assertEqual(fields(node), {"a": 1, "extra": 2})

    def test_an_object_with_no_state_is_still_opaque(self):
        r = capture("obj = object()\n")
        self.assertTrue(node_of(r, "obj").get("opaque"))


class Shapes(unittest.TestCase):
    """The same mechanism, on the other shapes an object can take: a namedtuple, a plain class, and a subclass of a
    built-in container that brings its own iteration."""

    def test_a_namedtuple_shows_its_fields_by_name(self):
        r = capture("from collections import namedtuple\nPoint = namedtuple('Point', 'x y')\np = Point(3, 4)\nobj = p\n")
        self.assertEqual(r["status"], "ok")
        node = node_of(r, "obj")
        self.assertEqual((node["type"], fields(node)), ("Point", {"x": 3, "y": 4}))

    def test_a_plain_class_still_shows_its_instance_dict(self):
        r = capture("class P:\n    pass\np = P()\np.x = 1\np.name = 'a'\nobj = p\n")
        node = node_of(r, "obj")
        self.assertEqual((node["type"], fields(node)), ("P", {"x": 1, "name": "a"}))

    def test_a_list_subclass_shows_its_items_without_running_its_own_iter(self):
        src = ('class Loud(list):\n'
               '    def __iter__(self):\n'
               '        raise RuntimeError("__iter__ ran")\n'
               '    def __len__(self):\n'
               '        raise RuntimeError("__len__ ran")\n'
               'x = Loud([1, 2, 3])\n'
               'obj = x\n')
        r = capture(src)
        self.assertEqual((r["status"], r["stderr"]), ("ok", ""))
        node = node_of(r, "obj")
        self.assertEqual((node["type"], [i.get("value") for i in node["items"]], node["length"]), ("Loud", [1, 2, 3], 3))

    def test_a_set_and_a_deque_subclass_show_their_items(self):
        src = ('from collections import deque\n'
               'class S(set):\n    pass\n'
               'class D(deque):\n    pass\n'
               's = S({7})\n'
               'd = D([1, 2])\n')
        r = capture(src)
        self.assertEqual(r["status"], "ok")
        self.assertEqual([i.get("value") for i in node_of(r, "s")["items"]], [7])
        self.assertEqual([i.get("value") for i in node_of(r, "d")["items"]], [1, 2])


class Mappings(unittest.TestCase):
    def test_an_ordered_dict_keeps_its_type_its_order_and_its_entries(self):
        src = ('from collections import OrderedDict\n'
               'cache = OrderedDict()\n'
               'cache["a"] = 1\n'
               'cache["b"] = 2\n'
               'cache["c"] = 3\n'
               'cache.move_to_end("a")\n')
        r = capture(src)
        self.assertEqual(r["status"], "ok")
        node = node_of(r, "cache")
        self.assertEqual(node["type"], "OrderedDict")
        self.assertEqual(node["length"], 3)
        self.assertNotIn("opaque", node)
        # move_to_end puts "a" last: the recorded order is the OrderedDict's own, not the underlying dict's.
        self.assertEqual([k.get("value") for k, _ in node["entries"]], ["b", "c", "a"])

    def test_defaultdict_and_counter_keep_their_entries(self):
        src = ('from collections import Counter, defaultdict\n'
               'counts = Counter("aab")\n'
               'groups = defaultdict(list)\n'
               'groups["x"].append(1)\n')
        r = capture(src)
        self.assertEqual(r["status"], "ok")
        counts, groups = node_of(r, "counts"), node_of(r, "groups")
        self.assertEqual((counts["type"], counts["length"]), ("Counter", 2))
        self.assertEqual({k.get("value"): v.get("value") for k, v in counts["entries"]}, {"a": 2, "b": 1})
        self.assertEqual((groups["type"], [k.get("value") for k, _ in groups["entries"]]), ("defaultdict", ["x"]))

    def test_a_user_dict_subclass_shows_its_entries_without_running_its_own_items(self):
        # items() is program code and could do anything, so it is never called: the entries come from dict.items().
        src = ('class Loud(dict):\n'
               '    def items(self):\n'
               '        raise RuntimeError("items() ran")\n'
               'd = Loud()\n'
               'd["k"] = 1\n'
               'obj = d\n')
        r = capture(src)
        self.assertEqual((r["status"], r["stderr"]), ("ok", ""))
        node = node_of(r, "obj")
        self.assertEqual([k.get("value") for k, _ in node["entries"]], ["k"])
        self.assertEqual(node["type"], "Loud")


if __name__ == "__main__":
    unittest.main()
"""Objects that keep their state in __slots__, and the stdlib mappings that are not plain dicts.

A slotted class has no __dict__, so every one of its instances used to be recorded as an opaque object: the treap program
that started this showed "TreapNode: internal data not captured" for every node, with no val, prio or left/right. An
OrderedDict used to come out as an object with no entries at all, so its contents were invisible.
"""
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from trace_capture import capture  # noqa: E402


def last(trace):
    return trace["events"][-1]


def node_of(trace, name, frame=0):
    event = last(trace)
    ref = event["frames"][frame]["locals"][name]
    return event["heap"][ref["id"]]


def fields(node):
    return {k: v.get("value", v.get("id")) for k, v in (node.get("fields") or {}).items()}


class Slots(unittest.TestCase):
    def test_a_slotted_object_is_captured_with_its_fields(self):
        src = ('class Node:\n'
               '    __slots__ = ("val", "prio", "left", "right")\n'
               '    def __init__(self, val, prio):\n'
               '        self.val = val\n'
               '        self.prio = prio\n'
               '        self.left = None\n'
               '        self.right = None\n'
               'a = Node(3, 7)\n'
               'b = Node(1, 2)\n'
               'a.left = b\n'
               'root = a\n')
        r = capture(src)
        self.assertEqual(r["status"], "ok")
        root = node_of(r, "root")
        self.assertNotIn("opaque", root)
        self.assertEqual((root["type"], fields(root)["val"], fields(root)["prio"]), ("Node", 3, 7))
        # The pointers are references to the other object, not copies: that is what draws the edge.
        left = root["fields"]["left"]
        self.assertEqual(left["kind"], "ref")
        self.assertEqual(last(r)["heap"][left["id"]]["type"], "Node")
        self.assertIsNone(root["fields"]["right"].get("id"))

    def test_slots_are_inherited_and_a_slot_never_assigned_is_left_out(self):
        src = ('class Base:\n'
               '    __slots__ = ("name",)\n'
               'class Child(Base):\n'
               '    __slots__ = ("size", "spare")\n'
               'c = Child()\n'
               'c.name = "x"\n'
               'c.size = 4\n'
               'obj = c\n')
        r = capture(src)
        self.assertEqual(r["status"], "ok")
        got = fields(node_of(r, "obj"))
        self.assertEqual(got, {"name": "x", "size": 4})   # spare was declared and never set: not invented

    def test_a_class_with_both_a_dict_and_slots_shows_each_field_once(self):
        src = ('class Both:\n'
               '    __slots__ = ("a", "__dict__")\n'
               'b = Both()\n'
               'b.a = 1\n'
               'b.extra = 2\n'
               'obj = b\n')
        r = capture(src)
        self.assertEqual(r["status"], "ok")
        node = node_of(r, "obj")
        self.assertEqual(fields(node), {"a": 1, "extra": 2})

    def test_an_object_with_no_state_is_still_opaque(self):
        r = capture("obj = object()\n")
        self.assertTrue(node_of(r, "obj").get("opaque"))


class Shapes(unittest.TestCase):
    """The same mechanism, on the other shapes an object can take: a namedtuple, a plain class, and a subclass of a
    built-in container that brings its own iteration."""

    def test_a_namedtuple_shows_its_fields_by_name(self):
        r = capture("from collections import namedtuple\nPoint = namedtuple('Point', 'x y')\np = Point(3, 4)\nobj = p\n")
        self.assertEqual(r["status"], "ok")
        node = node_of(r, "obj")
        self.assertEqual((node["type"], fields(node)), ("Point", {"x": 3, "y": 4}))

    def test_a_plain_class_still_shows_its_instance_dict(self):
        r = capture("class P:\n    pass\np = P()\np.x = 1\np.name = 'a'\nobj = p\n")
        node = node_of(r, "obj")
        self.assertEqual((node["type"], fields(node)), ("P", {"x": 1, "name": "a"}))

    def test_a_list_subclass_shows_its_items_without_running_its_own_iter(self):
        src = ('class Loud(list):\n'
               '    def __iter__(self):\n'
               '        raise RuntimeError("__iter__ ran")\n'
               '    def __len__(self):\n'
               '        raise RuntimeError("__len__ ran")\n'
               'x = Loud([1, 2, 3])\n'
               'obj = x\n')
        r = capture(src)
        self.assertEqual((r["status"], r["stderr"]), ("ok", ""))
        node = node_of(r, "obj")
        self.assertEqual((node["type"], [i.get("value") for i in node["items"]], node["length"]), ("Loud", [1, 2, 3], 3))

    def test_a_set_and_a_deque_subclass_show_their_items(self):
        src = ('from collections import deque\n'
               'class S(set):\n    pass\n'
               'class D(deque):\n    pass\n'
               's = S({7})\n'
               'd = D([1, 2])\n')
        r = capture(src)
        self.assertEqual(r["status"], "ok")
        self.assertEqual([i.get("value") for i in node_of(r, "s")["items"]], [7])
        self.assertEqual([i.get("value") for i in node_of(r, "d")["items"]], [1, 2])


class Mappings(unittest.TestCase):
    def test_an_ordered_dict_keeps_its_type_its_order_and_its_entries(self):
        src = ('from collections import OrderedDict\n'
               'cache = OrderedDict()\n'
               'cache["a"] = 1\n'
               'cache["b"] = 2\n'
               'cache["c"] = 3\n'
               'cache.move_to_end("a")\n')
        r = capture(src)
        self.assertEqual(r["status"], "ok")
        node = node_of(r, "cache")
        self.assertEqual(node["type"], "OrderedDict")
        self.assertEqual(node["length"], 3)
        self.assertNotIn("opaque", node)
        # move_to_end puts "a" last: the recorded order is the OrderedDict's own, not the underlying dict's.
        self.assertEqual([k.get("value") for k, _ in node["entries"]], ["b", "c", "a"])

    def test_defaultdict_and_counter_keep_their_entries(self):
        src = ('from collections import Counter, defaultdict\n'
               'counts = Counter("aab")\n'
               'groups = defaultdict(list)\n'
               'groups["x"].append(1)\n')
        r = capture(src)
        self.assertEqual(r["status"], "ok")
        counts, groups = node_of(r, "counts"), node_of(r, "groups")
        self.assertEqual((counts["type"], counts["length"]), ("Counter", 2))
        self.assertEqual({k.get("value"): v.get("value") for k, v in counts["entries"]}, {"a": 2, "b": 1})
        self.assertEqual((groups["type"], [k.get("value") for k, _ in groups["entries"]]), ("defaultdict", ["x"]))

    def test_a_user_dict_subclass_shows_its_entries_without_running_its_own_items(self):
        # items() is program code and could do anything, so it is never called: the entries come from dict.items().
        src = ('class Loud(dict):\n'
               '    def items(self):\n'
               '        raise RuntimeError("items() ran")\n'
               'd = Loud()\n'
               'd["k"] = 1\n'
               'obj = d\n')
        r = capture(src)
        self.assertEqual((r["status"], r["stderr"]), ("ok", ""))
        node = node_of(r, "obj")
        self.assertEqual([k.get("value") for k, _ in node["entries"]], ["k"])
        self.assertEqual(node["type"], "Loud")


if __name__ == "__main__":
    unittest.main()
