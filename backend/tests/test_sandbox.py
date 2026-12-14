"""The sandbox (sandbox.py): a program cannot use the network, read files outside its run, write outside its run, or see
the server's processes. Each check is done by a Python program and by a C++ program; the C++ ones also go through the
compiler (an #include of a secret file must fail) and gdb."""
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
import cpp_trace  # noqa: E402
import sandbox  # noqa: E402
import trace_capture  # noqa: E402

HAVE_CPP = all(cpp_trace.find_tools()) and not cpp_trace.NATIVE_WINDOWS


def stdout_of(trace):
    return "".join(e.get("stdout", "") for e in trace["events"][-1:]) or trace.get("stdout", "")


@unittest.skipUnless(sandbox.works() or sandbox.mode() == "on", "bubblewrap cannot start a sandbox here")   # required: fail, not skip
class Sandboxed(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.old = os.environ.get("CODEVIZ_SANDBOX")
        os.environ["CODEVIZ_SANDBOX"] = "on"
        cls.secret_dir = tempfile.TemporaryDirectory(prefix="codeviz-secret-", dir=str(Path.home()) if os.access(Path.home(), os.W_OK) else None)
        cls.secret = Path(cls.secret_dir.name) / "secret.txt"
        cls.secret.write_text("TOPSECRET\n")
        cls.outside = Path(cls.secret_dir.name) / "written.txt"

    @classmethod
    def tearDownClass(cls):
        cls.secret_dir.cleanup()
        if cls.old is None:
            os.environ.pop("CODEVIZ_SANDBOX", None)
        else:
            os.environ["CODEVIZ_SANDBOX"] = cls.old

    def python(self, body):
        r = trace_capture.capture(body, timeout=5, max_events=2000)
        self.assertEqual(r["status"], "ok", r.get("error"))
        return stdout_of(r)

    def test_python_has_no_network(self):
        out = self.python("import socket\ntry:\n    socket.create_connection(('1.1.1.1', 80), timeout=2)\n    print('connected')\n"
                          "except OSError as e:\n    print('refused')\n")
        self.assertIn("refused", out)

    def test_python_cannot_read_or_write_outside_its_run(self):
        out = self.python(f"for p in [{str(self.secret)!r}, {str(ROOT / '.codeviz-token')!r}, '/etc/passwd', {str(ROOT / 'worker.py')!r}]:\n"
                          "    try:\n        open(p).read()\n        print('read', p)\n    except OSError:\n        print('hidden')\n"
                          f"try:\n    open({str(self.outside)!r}, 'w').write('x')\n    print('wrote')\nexcept OSError:\n    print('blocked')\n")
        self.assertNotIn("read /", out.replace(f"read {ROOT / 'worker.py'}", ""))   # the worker script itself is readable
        self.assertNotIn("TOPSECRET", out)
        self.assertIn("blocked", out)
        self.assertFalse(self.outside.exists())

    def test_python_sees_only_its_own_processes(self):
        out = self.python("import os\nprint(len([p for p in os.listdir('/proc') if p.isdigit()]))\n")
        self.assertLess(int(out.strip().splitlines()[-1]), 6)

    @unittest.skipUnless(sandbox.blocks_namespaces(sandbox.bwrap_path() or "bwrap"), "needs bwrap 0.8 or later")
    def test_python_cannot_make_namespaces_of_its_own(self):
        # A user namespace of its own would let the program administer a network namespace too: kernel code (netfilter
        # and more) that unprivileged programs otherwise never reach.
        out = self.python("import os\nfor flag in [os.CLONE_NEWUSER, os.CLONE_NEWNET, os.CLONE_NEWNS]:\n"
                          "    try:\n        os.unshare(flag)\n        print('made')\n    except OSError:\n        print('refused')\n")
        self.assertEqual(out.split(), ["refused"] * 3)
        self.assertEqual(sandbox.status()["nested_namespaces"], "blocked")

    @unittest.skipUnless(sandbox.sizes_tmpfs(sandbox.bwrap_path() or "bwrap"), "needs bwrap 0.7 or later for --size")
    def test_private_tmp_is_capped(self):
        # tmpfs defaults to half of physical RAM: two runs writing hard would fill it between them and push the container
        # into swap. The cap keeps one run's scratch space to a fraction of the machine.
        out = self.python("import os\nst = os.statvfs('/tmp')\nprint(st.f_blocks * st.f_frsize // (1024 * 1024))\n")
        self.assertLessEqual(int(out.strip().splitlines()[-1]), sandbox.SANDBOX_TMP_BYTES // (1024 * 1024))

    def test_programs_never_see_the_servers_secrets(self):
        # A public server keeps its keys in its environment (deploy/env.example); runs get only a short allowlist.
        os.environ["CODEVIZ_TURNSTILE_SECRET"] = "server-secret-4d2c"
        self.addCleanup(os.environ.pop, "CODEVIZ_TURNSTILE_SECRET", None)
        out = self.python("import os\nprint(sorted(os.environ))\nprint(open('/proc/1/environ', 'rb').read())\n")
        self.assertNotIn("4d2c", out)
        self.assertNotIn("CODEVIZ", out)
        if HAVE_CPP:
            r = cpp_trace.capture_cpp('#include <cstdio>\n#include <cstdlib>\nint main() {\n    const char* s = getenv("CODEVIZ_TURNSTILE_SECRET");\n'
                                      '    printf("%s\\n", s ? s : "none");\n}\n', timeout=10, max_events=200)
            self.assertIn("none", r.get("stdout", "") + stdout_of(r))

    def test_counting_runs_are_sandboxed_too(self):
        r = trace_capture.count(f"open({str(self.outside)!r}, 'w').write('x')\n", timeout=5)
        self.assertEqual(r["status"], "error")
        self.assertFalse(self.outside.exists())

    @unittest.skipUnless(HAVE_CPP, "needs g++ and gdb")
    def test_cpp_program_has_no_network_and_no_files(self):
        # The source scanner turns away obvious network code; it is not a security filter, so this goes around it.
        src = ("#include <cstdio>\n#include <cstring>\n"
               "extern \"C\" int socket(int, int, int);\nextern \"C\" int connect(int, const void*, unsigned);\n"
               "int main() {\n"
               "    int s = socket(2, 1, 0);\n"
               "    unsigned char a[16] = {2, 0, 0, 80, 1, 1, 1, 1};\n"
               "    printf(\"net %d\\n\", s < 0 ? -1 : connect(s, a, sizeof a));\n"
               f"    printf(\"read %d\\n\", fopen(\"{self.secret}\", \"r\") != nullptr);\n"
               f"    printf(\"write %d\\n\", fopen(\"{self.outside}\", \"w\") != nullptr);\n"
               "    return 0;\n}\n")
        r = cpp_trace.capture_cpp(src, timeout=10, max_events=2000)
        out = r.get("stdout", "") + stdout_of(r)
        self.assertIn("net -1", out)
        self.assertIn("read 0", out)
        self.assertIn("write 0", out)
        self.assertFalse(self.outside.exists())

    @unittest.skipUnless(HAVE_CPP and sandbox.blocks_namespaces(sandbox.bwrap_path() or "bwrap"), "needs g++, gdb, bwrap 0.8")
    def test_cpp_program_cannot_make_namespaces_of_its_own(self):
        src = ("#include <cstdio>\nextern \"C\" int unshare(int);\n"
               "int main() {\n    printf(\"user %d\\n\", unshare(0x10000000));\n    printf(\"net %d\\n\", unshare(0x40000000));\n    return 0;\n}\n")
        r = cpp_trace.capture_cpp(src, timeout=10, max_events=2000)
        out = r.get("stdout", "") + stdout_of(r)
        self.assertIn("user -1", out)
        self.assertIn("net -1", out)

    @unittest.skipUnless(HAVE_CPP, "needs g++ and gdb")
    def test_the_compiler_cannot_include_a_secret_file(self):
        # `#include NAME` gets past the scanner's own check on include paths; the sandbox is what stops it.
        r = cpp_trace.capture_cpp(f'#define NAME "{self.secret}"\n#include NAME\nint main() {{ return 0; }}\n', timeout=10)
        self.assertNotIn("TOPSECRET", json.dumps(r))
        self.assertIn("No such file", json.dumps(r["diagnostics"]))            # the file is not there at all


class Refused(unittest.TestCase):
    def test_a_required_sandbox_that_cannot_start_refuses_to_run(self):
        old = {k: os.environ.get(k) for k in ("CODEVIZ_SANDBOX", "CODEVIZ_BWRAP")}
        os.environ.update(CODEVIZ_SANDBOX="on", CODEVIZ_BWRAP="/nonexistent/bwrap")
        sandbox.works.cache_clear()
        try:
            with self.assertRaises(sandbox.SandboxUnavailable):
                trace_capture.capture("x = 1\n")
        finally:
            for k, v in old.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
            sandbox.works.cache_clear()


if __name__ == "__main__":
    unittest.main()
