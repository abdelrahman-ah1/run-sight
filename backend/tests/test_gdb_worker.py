"""The C++ recorder's own Python, for the parts that read bytes and printers rather than a running program.

cpp_gdb_worker.py is executed by gdb, and it calls run() at the end of the file, so nothing can import it as it is. These
tests run its source without that last call, with a stand-in `gdb` module and a directory of its own. What is left is
testable: how the program's output is decoded, and how long a container says it is when the capture was cut short. The
capture path itself still needs a real gdb and a real program (see backend/tests/test_cpp.py, which CI runs with both).
"""
import json
import os
from pathlib import Path
import re
import tempfile
import types
import unittest

ROOT = Path(__file__).resolve().parents[2]
WORKER = ROOT / "cpp_gdb_worker.py"


def load(directory):
    """cpp_gdb_worker's definitions, run with a stand-in gdb and its request read from `directory`."""
    Path(directory, "request.json").write_text(
        json.dumps({"source_path": str(Path(directory) / "program.cpp"), "max_events": 50, "max_output": 1000}),
        encoding="utf-8")
    Path(directory, "program.cpp").write_text("int main() { return 0; }\n", encoding="utf-8")

    class Breakpoint:
        def __init__(self, *args, **kwargs):
            pass

    stub = types.ModuleType("gdb")
    stub.error = type("error", (Exception,), {})
    stub.Breakpoint = Breakpoint
    stub.FinishBreakpoint = Breakpoint
    stub.events = types.SimpleNamespace(stop=types.SimpleNamespace(connect=lambda fn: None),
                                        exited=types.SimpleNamespace(connect=lambda fn: None))
    source = WORKER.read_text(encoding="utf-8")
    source, calls = re.subn(r"\nrun\(\)\s*$", "\n", source)      # the entry point: it needs a live program
    assert calls == 1, "cpp_gdb_worker.py no longer ends with run()"
    module = types.ModuleType("cpp_gdb_worker_under_test")
    module.__file__ = str(WORKER)
    saved = os.environ.get("CODEVIZ_DIR")
    os.environ["CODEVIZ_DIR"] = str(directory)
    sys_modules = __import__("sys").modules
    sys_modules["gdb"] = stub
    try:
        exec(compile(source, str(WORKER), "exec"), module.__dict__)
    finally:
        sys_modules.pop("gdb", None)
        if saved is None:
            os.environ.pop("CODEVIZ_DIR", None)
        else:
            os.environ["CODEVIZ_DIR"] = saved
    return module


class OutputStreams(unittest.TestCase):
    """The program's output is UTF-8, and a read can end in the middle of a character."""

    def test_a_character_split_across_two_reads_is_decoded_whole(self):
        with tempfile.TemporaryDirectory() as directory:
            worker = load(directory)
            text = "café".encode("utf-8")
            path = Path(directory, "stdout.txt")
            path.write_bytes(text[:-1])                      # the last byte of é is not there yet
            worker.OUT.poll()
            self.assertEqual(worker.OUT.text["stdout"], "caf")   # the half a character waits, it is not replaced
            with path.open("ab") as fh:
                fh.write(text[-1:])
            worker.OUT.poll()
            self.assertEqual(worker.OUT.text["stdout"], "café")

    def test_both_streams_keep_their_own_half_character(self):
        with tempfile.TemporaryDirectory() as directory:
            worker = load(directory)
            for name in ("stdout", "stderr"):
                Path(directory, name + ".txt").write_bytes("é".encode("utf-8")[:1])
            worker.OUT.poll()
            for name in ("stdout", "stderr"):
                self.assertEqual(worker.OUT.text[name], "")
                with Path(directory, name + ".txt").open("ab") as fh:
                    fh.write("é".encode("utf-8")[1:])
            worker.OUT.poll()
            self.assertEqual((worker.OUT.text["stdout"], worker.OUT.text["stderr"]), ("é", "é"))


class ContainerLength(unittest.TestCase):
    """A capture stops at MAX_ITEMS; the length it reports is still the container's own."""

    class Printer:
        def __init__(self, size):
            self._size = size

        def size(self):
            return self._size

    def test_a_truncated_container_reports_its_real_length(self):
        with tempfile.TemporaryDirectory() as directory:
            worker = load(directory)
            self.assertEqual(worker.container_length(self.Printer(1000), 40), 1000)

    def test_a_printer_that_cannot_say_leaves_the_number_captured(self):
        with tempfile.TemporaryDirectory() as directory:
            worker = load(directory)
            self.assertEqual(worker.container_length(object(), 40), 40)

    def test_a_printer_without_a_size_is_counted_through_its_children(self):
        # libstdc++'s vector printer has no size(), so the length comes from walking what it would draw.
        with tempfile.TemporaryDirectory() as directory:
            worker = load(directory)

            class Printer:
                def children(self):
                    for i in range(100):
                        yield str(i), i

            self.assertEqual(worker.container_length(Printer(), 40), 100)

    def test_counting_stops_at_the_ceiling(self):
        with tempfile.TemporaryDirectory() as directory:
            worker = load(directory)

            class Endless:
                def children(self):
                    i = 0
                    while True:
                        yield str(i), i
                        i += 1

            self.assertEqual(worker.container_length(Endless(), 40), worker.LENGTH_COUNT_CEILING)

    def test_a_printer_that_raises_leaves_the_number_captured(self):
        with tempfile.TemporaryDirectory() as directory:
            worker = load(directory)

            class Broken:
                def size(self):
                    raise RuntimeError("no debug information")

            self.assertEqual(worker.container_length(Broken(), 40), 40)


if __name__ == "__main__":
    unittest.main()
