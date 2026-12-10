"""The compile budgets (cpp_trace._compile): a build that uses the precompiled <bits/stdc++.h> gets the longer one, so a
slow machine finishes the compile a visitor is waiting for instead of reporting a timeout a second later; a build
without it keeps the 20 s. The header itself takes no request's cancel token: every run shares it, so a visitor who
gives up must not throw away a build the next one needs too."""
import inspect
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
import cpp_trace  # noqa: E402


class Budgets(unittest.TestCase):
    def compile_with(self, pch):
        seen = {}
        real = cpp_trace.run_limited

        def fake(argv, cwd, timeout, env, **kw):
            seen.update(timeout=timeout, cpu=kw.get("cpu"), readable=kw.get("readable"), cancel=kw.get("cancel"))
            return 1, False, None                     # the compiler "failed": the budget is the only thing read here

        cpp_trace.run_limited = fake
        try:
            with tempfile.TemporaryDirectory() as folder:
                out = cpp_trace._compile("g++", "int main() { return 0; }\n", "trace", ["-std=c++17"], Path(folder),
                                         {}, cached=False, pch=pch)
        finally:
            cpp_trace.run_limited = real
        return out, seen

    def test_a_build_that_uses_the_header_gets_the_longer_budget(self):
        pch = Path("/some/pch-folder")
        out, seen = self.compile_with(pch)
        self.assertGreater(cpp_trace.PRECOMPILED_COMPILE_TIMEOUT, cpp_trace.COMPILE_TIMEOUT)
        self.assertEqual(seen["timeout"], cpp_trace.PRECOMPILED_COMPILE_TIMEOUT)
        self.assertEqual(seen["cpu"], cpp_trace.PRECOMPILED_COMPILE_TIMEOUT + 5)
        self.assertEqual(seen["readable"], [pch])     # the header is readable inside the sandbox, nothing else changes
        self.assertEqual(out["budget"], cpp_trace.PRECOMPILED_COMPILE_TIMEOUT)

    def test_a_build_without_it_keeps_the_short_budget(self):
        out, seen = self.compile_with(None)
        self.assertEqual(seen["timeout"], cpp_trace.COMPILE_TIMEOUT)
        self.assertEqual(seen["cpu"], cpp_trace.COMPILE_TIMEOUT + 5)
        self.assertEqual(seen["readable"], ())
        self.assertEqual(out["budget"], cpp_trace.COMPILE_TIMEOUT)

    def test_the_header_takes_no_request_cancel_token(self):
        self.assertNotIn("cancel", inspect.signature(cpp_trace.precompiled_stdcxx).parameters)


if __name__ == "__main__":
    unittest.main()
