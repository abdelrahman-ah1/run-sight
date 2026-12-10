"""The memory copy of the precompiled header (cpp_trace.pch_in_memory): on the server the header is built and kept on the
volume and read from tmpfs, because reading the 120 MB .gch off the volume was 12 s of a 15 s first C++ run. Where
there is no memory folder, or the copy cannot be made, the build reads the volume's copy exactly as before."""
import os
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
import cpp_trace  # noqa: E402


class MemoryCopy(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        self.cache = Path(self.dir.name) / "cache" / "pch-0123456789abcdef01234567"
        self.cache.mkdir(parents=True)
        self.header = self.cache / "stdc++.h"
        self.gch = self.cache / "stdc++.h.gch"
        self.header.write_text("#include <bits/stdc++.h>\n", encoding="utf-8")
        self.gch.write_bytes(b"precompiled header" * 200)
        os.utime(self.header, (1_700_000_000, 1_700_000_000))     # an old header: the copy must keep this time
        os.utime(self.gch, (1_700_000_000, 1_700_000_000))
        self.memory = Path(self.dir.name) / "memory"
        self.real = cpp_trace.pch_memory_dir
        cpp_trace.pch_memory_dir = lambda: self.memory
        self.addCleanup(setattr, cpp_trace, "pch_memory_dir", self.real)

    def test_the_header_and_its_precompiled_form_are_copied_into_memory(self):
        folder = cpp_trace.pch_in_memory(self.cache, self.gch)
        self.assertEqual(folder, self.memory / self.cache.name)
        self.assertEqual((folder / "stdc++.h.gch").read_bytes(), self.gch.read_bytes())
        self.assertEqual((folder / "stdc++.h").read_text(encoding="utf-8"), self.header.read_text(encoding="utf-8"))

    def test_the_copy_keeps_the_header_time_gcc_compares(self):
        folder = cpp_trace.pch_in_memory(self.cache, self.gch)
        self.assertEqual((folder / "stdc++.h").stat().st_mtime_ns, self.header.stat().st_mtime_ns)

    def test_a_copy_already_there_is_left_alone(self):
        first = cpp_trace.pch_in_memory(self.cache, self.gch)
        stamp = (first / "stdc++.h.gch").stat().st_mtime_ns
        second = cpp_trace.pch_in_memory(self.cache, self.gch)
        self.assertEqual(second, first)
        self.assertEqual((second / "stdc++.h.gch").stat().st_mtime_ns, stamp)

    def test_a_rebuilt_header_replaces_the_copy(self):
        first = cpp_trace.pch_in_memory(self.cache, self.gch)
        self.gch.write_bytes(b"rebuilt" * 300)                    # a new .gch, larger and newer
        second = cpp_trace.pch_in_memory(self.cache, self.gch)
        self.assertEqual(second, first)
        self.assertEqual((second / "stdc++.h.gch").read_bytes(), self.gch.read_bytes())

    def test_no_memory_folder_keeps_the_volume_copy(self):
        cpp_trace.pch_memory_dir = lambda: None
        self.assertEqual(cpp_trace.pch_in_memory(self.cache, self.gch), self.cache)

    def test_a_copy_that_cannot_be_made_keeps_the_volume_copy(self):
        self.memory.write_text("not a folder\n", encoding="utf-8")   # the memory folder cannot be made
        self.assertEqual(cpp_trace.pch_in_memory(self.cache, self.gch), self.cache)


if __name__ == "__main__":
    unittest.main()
