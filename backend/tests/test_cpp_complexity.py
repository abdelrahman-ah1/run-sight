"""Tests for the C++ reader: backend/cpp_complexity.py.

The reader answers a class only when it can read every loop and every operation in the program. When it meets
something outside the table it says so, with the line, rather than charging a guess.
"""
import unittest

from backend.cpp_complexity import analyze


def program(body, includes=("cstdio",), types=()):
    head = "".join(f"#include <{name}>\n" for name in includes)
    return head + "int main() {\n" + body + "\n  return 0;\n}\n"


class Loops(unittest.TestCase):
    def test_a_plain_counting_loop_over_a_size_is_linear(self):
        got = analyze(program("  int n;\n  scanf(\"%d\", &n);\n  int total = 0;\n"
                              "  for (int i = 0; i < n; i++) total += i;\n  printf(\"%d\", total);"))
        self.assertTrue(got["known"])
        self.assertEqual(got["class"], "n")
        self.assertEqual(got["size"], "n")
        self.assertEqual(got["entry"], "main")

    def test_two_nested_loops_over_the_same_size_are_quadratic(self):
        got = analyze(program("  int n;\n  scanf(\"%d\", &n);\n  int total = 0;\n"
                              "  for (int i = 0; i < n; i++) {\n    for (int j = 0; j < n; j++) total += i * j;\n  }"))
        self.assertEqual(got["class"], "n²")

    def test_a_loop_with_no_input_is_constant(self):
        got = analyze(program("  int total = 0;\n  for (int i = 0; i < 10; i++) total += i;"))
        self.assertEqual(got["class"], "constant")

    def test_a_loop_over_a_vector_is_linear_and_says_which_line(self):
        got = analyze(program("  int n;\n  scanf(\"%d\", &n);\n  std::vector<int> v(n);\n  int total = 0;\n"
                              "  for (int x : v) total += x;", includes=("cstdio", "vector")))
        self.assertEqual(got["class"], "n")
        loop = [row for row in got["lines"] if "loop that runs" in row["why"]]
        self.assertEqual(len(loop), 1)
        self.assertEqual(loop[0]["line"], 8)
        self.assertIn("loop that runs n times", loop[0]["why"])

    def test_a_statement_after_a_loop_on_the_same_line_keeps_the_loop_s_count(self):
        # One line holds a loop and a statement after it: the line still runs n times, so the loop's count is the line's.
        got = analyze(program("  int n;\n  scanf(\"%d\", &n);\n  int total = 0;\n"
                              "  for (int i = 0; i < n; i++) total += i; printf(\"%d\", total);"))
        self.assertTrue(got["known"], got)
        self.assertEqual({row["line"]: row["class"] for row in got["lines"]}[6], "n")

    def test_the_size_is_the_first_value_the_program_reads(self):
        got = analyze(program("  int n, k;\n  scanf(\"%d %d\", &n, &k);\n  int total = 0;\n"
                              "  for (int i = 0; i < n; i++) total += k;"))
        self.assertEqual(got["size"], "n")
        self.assertEqual(got["class"], "n")


class Containers(unittest.TestCase):
    def test_insert_into_a_set_inside_a_loop_is_n_log_n(self):
        got = analyze(program("  int n;\n  scanf(\"%d\", &n);\n  std::set<int> s;\n"
                              "  for (int i = 0; i < n; i++) s.insert(i);", includes=("cstdio", "set")))
        self.assertTrue(got["known"], got)
        self.assertEqual(got["class"], "n log n")
        self.assertIsNone(got["refused"])
        charged = [row for row in got["lines"] if row["class"] == "n log n"]
        self.assertEqual(len(charged), 1)
        self.assertEqual(charged[0]["line"], 7)
        self.assertIn("insert() on a set", charged[0]["why"])

    def test_push_back_on_a_vector_inside_a_loop_is_linear(self):
        got = analyze(program("  int n;\n  scanf(\"%d\", &n);\n  std::vector<int> v;\n"
                              "  for (int i = 0; i < n; i++) v.push_back(i);", includes=("cstdio", "vector")))
        self.assertEqual(got["class"], "n")
        self.assertIn("push_back() on a vector", got["lines"][-2]["why"])

    def test_insert_into_an_unordered_set_inside_a_loop_is_linear(self):
        got = analyze(program("  int n;\n  scanf(\"%d\", &n);\n  std::unordered_set<int> s;\n"
                              "  for (int i = 0; i < n; i++) s.insert(i);",
                              includes=("cstdio", "unordered_set")))
        self.assertEqual(got["class"], "n")

    def test_sort_inside_a_loop_is_n_squared_log_n(self):
        got = analyze(program("  int n;\n  scanf(\"%d\", &n);\n  std::vector<int> v(n);\n"
                              "  for (int i = 0; i < n; i++) std::sort(v.begin(), v.end());",
                              includes=("cstdio", "vector", "algorithm")))
        self.assertTrue(got["known"], got)
        self.assertEqual(got["class"], "n² log n")

    def test_a_sorted_container_is_not_the_same_cost_as_an_unsorted_one(self):
        lines = {"set": "std::set<int> s;", "unordered_set": "std::unordered_set<int> s;"}
        classes = {}
        for name, decl in lines.items():
            got = analyze(program(f"  int n;\n  scanf(\"%d\", &n);\n  {decl}\n"
                                  "  for (int i = 0; i < n; i++) s.count(i);",
                                  includes=("cstdio", name)))
            classes[name] = got["class"]
        self.assertEqual(classes["set"], "n log n")
        self.assertEqual(classes["unordered_set"], "n")


class Algorithms(unittest.TestCase):
    def test_a_binary_search_inside_a_loop_is_n_log_n(self):
        got = analyze(program("  int n;\n  scanf(\"%d\", &n);\n  std::vector<int> v(n);\n"
                              "  for (int i = 0; i < n; i++) std::lower_bound(v.begin(), v.end(), i);",
                              includes=("cstdio", "vector", "algorithm")))
        self.assertTrue(got["known"], got)
        self.assertEqual(got["class"], "n log n")
        self.assertIn("lower_bound(), the STL algorithm",
                      next(row for row in got["lines"] if row["line"] == 8)["why"])

    def test_a_linear_scan_inside_a_loop_is_quadratic(self):
        got = analyze(program("  int n;\n  scanf(\"%d\", &n);\n  std::vector<int> v(n);\n"
                              "  for (int i = 0; i < n; i++) std::find(v.begin(), v.end(), i);",
                              includes=("cstdio", "vector", "algorithm")))
        self.assertTrue(got["known"], got)
        self.assertEqual(got["class"], "n²")
        self.assertIn("find(), the STL algorithm",
                      next(row for row in got["lines"] if row["line"] == 8)["why"])

    def test_a_map_lookup_is_logarithmic_while_a_list_scan_is_linear(self):
        classes = {}
        cases = (("map", ("cstdio", "map"), "std::map<int, int> m;", "m.find(i);"),
                 ("list", ("cstdio", "list", "algorithm"), "std::list<int> xs;",
                  "std::find(xs.begin(), xs.end(), i);"))
        for name, includes, decl, call in cases:
            got = analyze(program(f"  int n;\n  scanf(\"%d\", &n);\n  {decl}\n"
                                  f"  for (int i = 0; i < n; i++) {call}", includes=includes))
            self.assertTrue(got["known"], got)
            classes[name] = got["class"]
        self.assertEqual(classes["map"], "n log n")
        self.assertEqual(classes["list"], "n²")

    def test_a_priority_queue_push_inside_a_loop_is_n_log_n(self):
        got = analyze(program("  int n;\n  scanf(\"%d\", &n);\n  std::priority_queue<int> pq;\n"
                              "  for (int i = 0; i < n; i++) pq.push(i);", includes=("cstdio", "queue")))
        self.assertTrue(got["known"], got)
        self.assertEqual(got["class"], "n log n")
        self.assertIn("push() on a priority_queue",
                      next(row for row in got["lines"] if row["line"] == 7)["why"])

    def test_a_known_container_with_an_unknown_method_is_refused(self):
        got = analyze(program("  int n;\n  scanf(\"%d\", &n);\n  std::set<int> s;\n"
                              "  for (int i = 0; i < n; i++) s.mystery(i);", includes=("cstdio", "set")))
        self.assertFalse(got["known"])
        self.assertEqual(got["refused"]["line"], 7)
        self.assertIn("not in the table for a set", got["refused"]["reason"])

    def test_an_unknown_stl_algorithm_is_refused(self):
        got = analyze(program("  int n;\n  scanf(\"%d\", &n);\n  std::vector<int> v(n);\n"
                              "  for (int i = 0; i < n; i++) std::mystery(v.begin(), v.end());",
                              includes=("cstdio", "vector", "algorithm")))
        self.assertFalse(got["known"])
        self.assertEqual(got["refused"]["line"], 8)
        self.assertIn("mystery()", got["refused"]["reason"])
        self.assertIn("not in the table", got["refused"]["reason"])


class Refusals(unittest.TestCase):
    def test_an_unknown_call_is_refused_at_its_line_rather_than_guessed(self):
        got = analyze(program("  int n;\n  scanf(\"%d\", &n);\n"
                              "  for (int i = 0; i < n; i++) mystery(i);"))
        self.assertFalse(got["known"])
        self.assertIsNone(got["class"])
        self.assertEqual(got["refused"]["line"], 5)
        self.assertIn("mystery()", got["refused"]["reason"])
        self.assertIn("not in the table", got["refused"]["reason"])

    def test_a_call_to_another_function_is_refused_and_says_why(self):
        source = ("#include <cstdio>\n"
                  "int total(int n) { int s = 0; for (int i = 0; i < n; i++) s += i; return s; }\n"
                  "int main() {\n  int n;\n  scanf(\"%d\", &n);\n  printf(\"%d\", total(n));\n  return 0;\n}\n")
        got = analyze(source)
        self.assertFalse(got["known"])
        self.assertEqual(got["refused"]["line"], 6)
        self.assertIn("reading other functions is not built", got["refused"]["reason"])

    def test_a_method_on_a_value_of_unknown_type_is_refused(self):
        got = analyze(program("  int n;\n  scanf(\"%d\", &n);\n"
                              "  for (int i = 0; i < n; i++) mystery_table.insert(i);"))
        self.assertFalse(got["known"])
        self.assertIn("mystery_table", got["refused"]["reason"])

    def test_goto_is_refused(self):
        got = analyze(program("  int n;\n  scanf(\"%d\", &n);\n  goto end;\n  end: return;"))
        self.assertFalse(got["known"])
        self.assertIn("goto", got["refused"]["reason"])

    def test_an_empty_program_is_constant_not_an_error(self):
        got = analyze("int main() {\n  return 0;\n}\n")
        self.assertTrue(got["known"])
        self.assertEqual(got["class"], "constant")

    def test_comments_and_strings_do_not_confuse_the_reader(self):
        got = analyze(program("  int n;\n  scanf(\"%d\", &n);\n  // for (int i = 0; i < n; i++) { }\n"
                              "  /* for (int j = 0; j < n; j++) { } */\n  int total = 0;\n"
                              "  for (int i = 0; i < n; i++) total += i;"))
        self.assertEqual(got["class"], "n")

    def test_the_answer_has_the_same_shape_as_the_python_reader(self):
        got = analyze(program("  int n;\n  scanf(\"%d\", &n);\n  int total = 0;\n"
                              "  for (int i = 0; i < n; i++) total += i;"))
        self.assertEqual(set(got), {"known", "class", "size", "entry", "lines", "refused"})


if __name__ == "__main__":
    unittest.main()
