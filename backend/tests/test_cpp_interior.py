"""A C++ pointer to a plain value inside an array is recorded as the array plus the cell (`cell` on a ref): the arrow
ends on that cell, instead of a separate one-value box (stack) or a second array starting mid-block (heap)."""
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
import cpp_trace  # noqa: E402

HAVE_CPP = all(cpp_trace.find_tools()) and not cpp_trace.NATIVE_WINDOWS


def at_return(src):
    r = cpp_trace.capture_cpp(src)
    line = max(i for i, text in enumerate(src.split("\n")) if text.strip() == "return 0;") + 1
    event = next(e for e in r["events"] if e["line"] == line and e["frames"][-1]["function"] == "main")
    return r["status"], event["frames"][-1]["locals"], event["heap"]


@unittest.skipUnless(HAVE_CPP, "needs g++ and gdb")
class PointersIntoArrays(unittest.TestCase):
    def test_stack_array(self):
        status, loc, heap = at_return("int main() {\n    int a[5] = {5, 3, 8, 1, 9};\n    int* p = &a[3];\n    *p = 4;\n    return 0;\n}\n")
        self.assertEqual((status, loc["p"]), ("ok", {"kind": "ref", "id": loc["a"]["id"], "cell": 3}))
        self.assertEqual(len(heap), 1)                                  # no separate box for a[3]

    def test_heap_array_after_pointer_arithmetic(self):
        status, loc, heap = at_return("int main() {\n    int* arr = new int[5]{1, 2, 3, 4, 5};\n    int* p = arr + 2;\n    p++;\n    return 0;\n}\n")
        self.assertEqual((status, loc["p"]), ("ok", {"kind": "ref", "id": loc["arr"]["id"], "cell": 3}))
        self.assertEqual(len(heap), 1)                                  # no second array starting at arr + 3

    def test_std_array_and_a_struct_field(self):
        status, loc, heap = at_return("#include <array>\nint main() {\n    std::array<int, 4> a = {1, 2, 3, 4};\n    int* p = &a[1];\n    return 0;\n}\n")
        self.assertEqual((status, loc["p"].get("cell"), loc["p"]["id"]), ("ok", 1, loc["a"]["id"]))
        status, loc, heap = at_return("struct S { int arr[3]; int* cur; };\nint main() {\n    S s{{7, 8, 9}, nullptr};\n"
                                      "    s.cur = &s.arr[2];\n    return 0;\n}\n")
        fields = heap[loc["s"]["id"]]["fields"]
        self.assertEqual((status, fields["cur"]), ("ok", {"kind": "ref", "id": fields["arr"]["id"], "cell": 2}))

    def test_a_cell_of_a_2d_array_points_into_its_row(self):
        status, loc, heap = at_return("int main() {\n    int g[2][3] = {{1, 2, 3}, {4, 5, 6}};\n    int* p = &g[1][2];\n    return 0;\n}\n")
        row = heap[loc["g"]["id"]]["items"][1]["id"]
        self.assertEqual((status, loc["p"]), ("ok", {"kind": "ref", "id": row, "cell": 2}))

    def test_a_lone_value_is_one_box_that_the_local_and_the_pointer_share(self):
        status, loc, heap = at_return("int main() {\n    int x = 7;\n    int* p = &x;\n    *p = 8;\n    return 0;\n}\n")
        self.assertEqual(status, "ok")
        self.assertNotIn("cell", loc["p"])
        # The pointer's box is the local's box: the int is drawn once, not once as a value and once as an object.
        self.assertEqual(loc["x"], {"kind": "ref", "id": loc["p"]["id"]})
        self.assertEqual(len(heap), 1)
        self.assertEqual(heap[loc["p"]["id"]]["fields"]["value"]["value"], 8)

    def test_a_cpp_reference_shares_the_box_of_the_value_it_refers_to(self):
        status, loc, heap = at_return("int main() {\n    int x = 7;\n    int& r = x;\n    r = 9;\n    return 0;\n}\n")
        self.assertEqual((status, loc["x"]), ("ok", {"kind": "ref", "id": loc["r"]["id"]}))
        self.assertEqual(heap[loc["r"]["id"]]["fields"]["value"]["value"], 9)

    def test_a_value_whose_address_was_never_taken_stays_a_plain_value(self):
        status, loc, heap = at_return("int main() {\n    int x = 7;\n    int y = 8;\n    int* p = &y;\n    return 0;\n}\n")
        self.assertEqual((status, loc["x"]), ("ok", {"kind": "scalar", "type": "int", "value": 7}))
        self.assertEqual(loc["y"], {"kind": "ref", "id": loc["p"]["id"]})


if __name__ == "__main__":
    unittest.main()
