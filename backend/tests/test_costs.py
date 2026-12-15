"""The cost table for library calls (backend/costs.py), for Python and C++.

Both complexity readers charge a known call from this table instead of one unit of work, and refuse a call the table
does not know. Every row is applied now: the Python half by backend/complexity.py, the STL half by
backend/cpp_complexity.py.
"""
import unittest

from backend import costs


class Coverage(unittest.TestCase):
    def test_every_row_has_a_cost_a_note_and_is_applied(self):
        rows = costs.coverage()
        self.assertGreater(len(rows), 20)
        allowed = {costs.CONSTANT, costs.LOG, costs.LINEAR, costs.NLOGN, costs.QUADRATIC}
        for row in rows:
            self.assertIn(row["cost"], allowed, row["operation"])
            self.assertTrue(row["note"], row["operation"])
            self.assertTrue(row["applied"], row["operation"])

    def test_python_and_stl_rows_are_both_listed(self):
        rows = costs.coverage()
        families = {row["family"] for row in rows}
        for family in ("Python builtin", "Python method", "Python string method", "Python membership",
                       "STL container", "STL algorithm"):
            self.assertIn(family, families)
        ops = {row["operation"] for row in rows}
        self.assertIn("sorted()", ops)
        self.assertIn("list.sort()", ops)
        self.assertIn("v in <set>", ops)
        self.assertTrue(any(op.startswith("std::sort") for op in ops))
        stl = [row for row in rows if row["family"].startswith("STL")]
        self.assertEqual(len(stl), len(costs.STL_CONTAINERS) + len(costs.STL_ALGORITHMS))

    def test_both_languages_have_their_reader_tables(self):
        self.assertEqual(costs.PYTHON_BUILTINS["sorted"][0], costs.NLOGN)
        self.assertEqual(costs.PYTHON_MEMBERSHIP["list"][0], costs.LINEAR)
        self.assertEqual(costs.STL_ALGO["sort"], costs.NLOGN)
        self.assertEqual(costs.STL_MEMBER[("set", "insert")], costs.LOG)
        self.assertEqual(costs.STL_MEMBER[("unordered_set", "find")], costs.CONSTANT)


if __name__ == "__main__":
    unittest.main()
