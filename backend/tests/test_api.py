"""API tests for the M4 backend. Run from the repo root:  python -m unittest discover -s backend/tests -t .

Each test checks an observable result (status code, trace contents, error code), not just that
JSON came back. Real tracer subprocesses run, so these are slower than pure unit tests.
"""
import json
from pathlib import Path
import threading
import unittest
from unittest import mock

try:
    from fastapi.testclient import TestClient
    from backend import app as backend
except ImportError as exc:  # M1 users who never installed backend/requirements.txt
    raise unittest.SkipTest(f"backend dependencies not installed ({exc}); see backend/requirements.txt")
from trace_capture import capture
from cpp_trace import NATIVE_WINDOWS, find_tools

ROOT = Path(__file__).resolve().parents[2]
# The Host header must be local, or the guard refuses the request (that is tested below).
client = TestClient(backend.app, base_url="http://127.0.0.1:8000")
JSON = {"content-type": "application/json"}


def post(body, headers=None):
    return client.post("/api/trace", content=json.dumps(body), headers={**JSON, **(headers or {})})


class HealthAndExamples(unittest.TestCase):
    def test_health(self):
        r = client.get("/api/health")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["status"], "ok")

    def test_examples_list_every_baseline_program_with_real_source(self):
        items = client.get("/api/examples").json()["examples"]
        ids = [e["id"] for e in items]
        for stem in ("01_scalars", "05_alias", "10_timeout", "12_linked_list_insert", "16_bubble_sort"):
            self.assertIn(stem, ids)
        self.assertEqual(len(ids), len(set(ids)), "ids must be unique")
        alias = next(e for e in items if e["id"] == "05_alias")
        self.assertEqual(alias["source"], (ROOT / "fixtures/05_alias.py").read_text(encoding="utf-8"))
        self.assertEqual(next(e for e in items if e["id"] == "08_stdout_input")["stdin"], "Ada\n")

    def test_every_example_traces_to_a_documented_status(self):
        # Runs all examples (including the deliberate timeout one with a short wall limit).
        for e in client.get("/api/examples").json()["examples"]:
            r = post({"source": e["source"], "stdin": e["stdin"], "timeout": 0.5, "max_events": 2000})
            self.assertEqual(r.status_code, 200, e["id"])
            self.assertIn(r.json()["status"], {"ok", "timeout", "error"}, e["id"])


class TraceEndpoint(unittest.TestCase):
    def test_alias_program_returns_the_same_trace_the_tracer_makes(self):
        source = "a = [1]\nb = a\nb.append(2)\n"
        r = post({"source": source})
        self.assertEqual(r.status_code, 200)
        data = r.json()
        self.assertEqual(data["schema_version"], "codeviz.trace/1.0")
        self.assertEqual(data["status"], "ok")
        direct = capture(source)
        # IDs and events are deterministic for the same source; compare the replay-relevant parts.
        self.assertEqual(data["events"], direct["events"])
        last = data["events"][-1]
        self.assertEqual(last["frames"][0]["locals"]["a"], last["frames"][0]["locals"]["b"])
        self.assertEqual([i["value"] for i in last["heap"][last["frames"][0]["locals"]["a"]["id"]]["items"]], [1, 2])

    def test_stdin_reaches_the_program(self):
        data = post({"source": "name = input()\nprint('Hi', name)\n", "stdin": "Ada\n"}).json()
        self.assertEqual(data["status"], "ok")
        self.assertEqual(data["stdout"], "Hi Ada\n")

    def test_uncaught_exception_is_a_200_recording_with_status_error(self):
        r = post({"source": "x = 1\nraise ValueError('no')\n"})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["status"], "error")
        self.assertEqual(r.json()["error"]["type"], "ValueError")

    def test_syntax_error_reports_line(self):
        data = post({"source": "x = 1\nif x\n"}).json()
        self.assertEqual(data["status"], "error")
        self.assertEqual(data["error"]["type"], "SyntaxError")
        self.assertEqual(data["error"]["line"], 2)
        self.assertEqual(data["events"], [])
        self.assertTrue(data["complete"])

    def test_runtime_error_reports_message_and_line(self):
        data = post({"source": "x = 1\ny = x / 0\n"}).json()
        self.assertEqual(data["status"], "error")
        self.assertEqual(data["error"], {"type": "ZeroDivisionError", "line": 2, "message": "division by zero"})
        [found] = data["diagnostics"]
        self.assertEqual((found["source"], found["kind"], found["line"]), ("runtime", "uncaught-exception", 2))
        self.assertEqual(found["message"], "Uncaught ZeroDivisionError: division by zero")

    def test_runtime_error_line_is_where_it_was_raised_inside_a_function(self):
        data = post({"source": "def f(n):\n    return [1][n]\nf(5)\n"}).json()
        self.assertEqual((data["error"]["type"], data["error"]["line"]), ("IndexError", 2))

    def test_message_is_never_built_by_running_the_programs_own_code(self):
        # A user-defined exception, or a built-in one holding a user object, would run their __str__/__repr__.
        for source in ("class E(Exception):\n    def __str__(self):\n        print('RAN')\n        return 's'\nraise E()\n",
                       "class O:\n    def __repr__(self):\n        print('RAN')\n        return 'o'\nraise ValueError(O())\n",
                       "class O:\n    def __repr__(self):\n        print('RAN')\n        return 'o'\n{}[O()]\n"):
            with self.subTest(source=source):
                data = post({"source": source}).json()
                self.assertEqual(data["status"], "error")
                self.assertNotIn("message", data["error"])
                self.assertNotIn("RAN", data["stdout"])
                self.assertEqual(data["error"]["line"], 5)

    def test_runtime_message_is_capped(self):
        data = post({"source": "raise ValueError('x' * 5000)\n"}).json()
        self.assertEqual(len(data["error"]["message"]), 300)

    def test_sys_exit_is_a_note_not_an_uncaught_error(self):
        data = post({"source": "import sys\nsys.exit(3)\n"}).json()
        [found] = data["diagnostics"]
        self.assertEqual((found["severity"], found["kind"], found["message"]), ("info", "exit-code", "The program called exit(3)."))

    def test_caught_exception_adds_no_diagnostic(self):
        data = post({"source": "try:\n    1 / 0\nexcept ZeroDivisionError:\n    pass\n"}).json()
        self.assertEqual(data["status"], "ok")
        self.assertNotIn("diagnostics", data)

    def test_syntax_error_explains_itself_like_a_compile_error(self):
        # The UI shows diagnostics in Findings, the same way it shows C++ compile errors.
        data = post({"source": "def f(:\n    pass\n"}).json()
        self.assertEqual(data["error"]["type"], "SyntaxError")
        self.assertEqual((data["error"]["line"], data["error"]["column"]), (1, 7))
        self.assertTrue(data["error"]["message"])
        [found] = data["diagnostics"]
        self.assertEqual((found["source"], found["severity"], found["kind"]), ("compiler", "error", "syntax-error"))
        self.assertEqual((found["line"], found["column"], found["message"]), (1, 7, data["error"]["message"]))

    def test_indentation_and_unclosed_bracket_errors_are_named(self):
        indent = post({"source": "if True:\nx = 1\n"}).json()
        self.assertEqual((indent["error"]["type"], indent["error"]["line"]), ("IndentationError", 2))
        unclosed = post({"source": "x = [1,\n"}).json()
        self.assertEqual(unclosed["error"]["type"], "SyntaxError")
        self.assertIn("never closed", unclosed["error"]["message"])

    def test_null_byte_in_source_is_a_syntax_error_not_a_crash(self):
        data = post({"source": "x = 1\u0000\n"})
        self.assertEqual(data.status_code, 200)
        self.assertEqual(data.json()["status"], "error")
        self.assertEqual(data.json()["diagnostics"][0]["kind"], "syntax-error")

    def test_parse_error_message_is_capped(self):
        data = post({"source": "x = 1\n" + "(" * 300 + "\n"}).json()
        self.assertEqual(data["status"], "error")
        self.assertLessEqual(len(data["error"]["message"]), 300)

    def test_timeout_keeps_partial_events_and_is_not_success(self):
        data = post({"source": "import time\nx = 1\ntime.sleep(5)\n", "timeout": 0.5}).json()
        self.assertEqual(data["status"], "timeout")
        self.assertFalse(data["complete"])
        self.assertGreater(len(data["events"]), 0)

    def test_event_limit_status(self):
        data = post({"source": "i = 0\nwhile True:\n    i = i + 1\n", "max_events": 50}).json()
        self.assertEqual(data["status"], "trace_limit")
        self.assertEqual(len(data["events"]), 50)

    def test_unsupported_construct_is_reported_not_faked(self):
        data = post({"source": "def g():\n    yield 1\n"}).json()
        self.assertEqual(data["status"], "unsupported")

    def test_response_is_not_cached(self):
        self.assertEqual(post({"source": "x = 1"}).headers["cache-control"], "no-store")

    def test_server_timing_header_present(self):
        self.assertIn("capture;dur=", post({"source": "x = 1"}).headers["server-timing"])

    def test_large_response_is_gzipped_when_the_client_accepts_it(self):
        body = {"source": (ROOT / "backend/examples/19_long_loop.py").read_text(), "max_events": 2000, "timeout": 10}
        r = client.post("/api/trace", content=json.dumps(body), headers={**JSON, "accept-encoding": "gzip"})
        self.assertEqual(r.headers.get("content-encoding"), "gzip")
        self.assertGreater(len(r.json()["events"]), 1500)  # httpx already decoded the gzip


class RequestValidation(unittest.TestCase):
    def test_missing_source(self):
        r = post({})
        self.assertEqual(r.status_code, 422)
        self.assertEqual(r.json()["error"]["code"], "invalid_request")

    def test_limits_out_of_range(self):
        for body in ({"source": "x=1", "max_events": 0}, {"source": "x=1", "max_events": 10001},
                     {"source": "int main() { return 0; }", "language": "cpp", "max_events": 2001},
                     {"source": "x=1", "timeout": 0}, {"source": "x=1", "timeout": 11}):
            self.assertEqual(post(body).status_code, 422, body)

    def test_wrong_types(self):
        self.assertEqual(post({"source": 5}).status_code, 422)
        self.assertEqual(post({"source": "x", "max_events": "many"}).status_code, 422)

    def test_malformed_json(self):
        r = client.post("/api/trace", content="{not json", headers=JSON)
        self.assertEqual(r.status_code, 422)

    def test_source_over_64_kib_is_rejected_as_too_large(self):
        # 40,000 three-byte characters: under the 65,536 character field limit, over 64 KiB in bytes.
        r = post({"source": "# " + "\u20ac" * 40000})
        self.assertEqual(r.status_code, 413)
        self.assertEqual(r.json()["error"]["code"], "too_large")

    def test_body_over_cap_is_rejected_before_parsing(self):
        r = client.post("/api/trace", content=b"x" * 400_000, headers=JSON)
        self.assertEqual(r.status_code, 413)

    def test_non_json_content_type(self):
        r = client.post("/api/trace", content='{"source": "x=1"}', headers={"content-type": "text/plain"})
        self.assertEqual(r.status_code, 415)


class LocalOnlyGuard(unittest.TestCase):
    def test_foreign_origin_is_refused_and_nothing_runs(self):
        with mock.patch.object(backend, "capture") as run:
            r = post({"source": "x = 1"}, {"origin": "https://evil.example"})
        self.assertEqual(r.status_code, 403)
        self.assertEqual(r.json()["error"]["code"], "bad_origin")
        run.assert_not_called()

    def test_dev_server_origin_is_allowed(self):
        self.assertEqual(post({"source": "x = 1"}, {"origin": "http://127.0.0.1:5173"}).status_code, 200)
        self.assertEqual(post({"source": "x = 1"}, {"origin": "http://localhost:5173"}).status_code, 200)

    def test_extra_origin_via_environment(self):
        with mock.patch.dict("os.environ", {"CODEVIZ_ORIGINS": "http://127.0.0.1:3000"}):
            self.assertEqual(post({"source": "x = 1"}, {"origin": "http://127.0.0.1:3000"}).status_code, 200)

    def test_foreign_host_header_is_refused(self):
        # A DNS-rebinding page reaches this server under its own hostname.
        for host in ("evil.example", "evil.example:8000", "127.0.0.1.evil.example"):
            r = client.get("/api/health", headers={"host": host})
            self.assertEqual(r.status_code, 403, host)
            self.assertEqual(r.json()["error"]["code"], "bad_host")

    def test_local_host_names_work_with_any_port(self):
        for host in ("localhost:8000", "127.0.0.1:9999", "[::1]:8000"):
            self.assertEqual(client.get("/api/health", headers={"host": host}).status_code, 200, host)

    def test_no_cors_headers_are_ever_sent(self):
        r = client.get("/api/health", headers={"origin": "http://127.0.0.1:5173"})
        self.assertNotIn("access-control-allow-origin", r.headers)


class Concurrency(unittest.TestCase):
    def test_busy_server_answers_429_quickly_and_releases_slots(self):
        started, release = threading.Event(), threading.Event()
        real = backend.capture

        def slow(*args, **kwargs):
            started.set()
            release.wait(5)
            return real(*args, **kwargs)

        with mock.patch.object(backend, "_slots", threading.BoundedSemaphore(1)), \
                mock.patch.object(backend, "capture", slow):
            first = {}
            t = threading.Thread(target=lambda: first.update(r=post({"source": "x = 1"})))
            t.start()
            self.assertTrue(started.wait(5))
            busy = post({"source": "x = 2"})
            self.assertEqual(busy.status_code, 429)
            self.assertEqual(busy.json()["error"]["code"], "busy")
            release.set()
            t.join(10)
            self.assertEqual(first["r"].status_code, 200)
            # The slot is free again after the first run finished.
            self.assertEqual(post({"source": "x = 3"}).status_code, 200)

    def test_slot_is_released_when_the_tracer_raises(self):
        with mock.patch.object(backend, "_slots", threading.BoundedSemaphore(1)), \
                mock.patch.object(backend, "capture", side_effect=RuntimeError("boom")):
            # A tracer bug is reported as a 500 (the server stays up), and the slot is released.
            failed = post({"source": "x = 1"})
            self.assertEqual(failed.status_code, 500)
            self.assertEqual(failed.json()["error"]["code"], "tracer_failed")
            self.assertNotIn("boom", failed.text)
        with mock.patch.object(backend, "_slots", threading.BoundedSemaphore(1)):
            self.assertEqual(post({"source": "x = 1"}).status_code, 200)

    def test_unexpected_error_on_any_route_is_generic_json_without_details(self):
        quiet = TestClient(backend.app, base_url="http://127.0.0.1:8000", raise_server_exceptions=False)
        with mock.patch.object(backend, "cpp_status", side_effect=RuntimeError("secret /home/path")), \
                self.assertLogs("codeviz.backend", "ERROR") as logged:
            r = quiet.get("/api/health")
        self.assertEqual(r.status_code, 500)
        self.assertEqual(r.json()["error"]["code"], "internal_error")
        self.assertNotIn("secret", r.text)
        self.assertIn("secret /home/path", "\n".join(logged.output))   # the details stay in the server log


if __name__ == "__main__":
    unittest.main()


class CompactAnswers(unittest.TestCase):
    """pooled=True: the compact form whenever it is smaller, for Python and C++; the plain form otherwise."""
    def test_python_heap_heavy_run_is_compact_and_a_plain_loop_is_plain(self):
        heavy = post({"source": "a = []\nfor i in range(200):\n    a.append([i])\n", "max_events": 2000, "pooled": True}).json()
        self.assertEqual(heavy["encoding"], "node-pool/3")
        src = "t = 0\nfor i in range(300):\n    t += i\n"
        loop = post({"source": src, "max_events": 2000, "pooled": True}).json()
        self.assertNotIn("encoding", loop)
        self.assertEqual(loop["events"], post({"source": src, "max_events": 2000}).json()["events"])

    @unittest.skipUnless(all(find_tools()) and not NATIVE_WINDOWS, "needs g++ and gdb")
    def test_cpp_run_is_compact(self):
        src = "#include <vector>\nint main() {\n    std::vector<int> v;\n    for (int i = 0; i < 30; i++) {\n        v.push_back(i);\n    }\n    return 0;\n}\n"
        r = post({"source": src, "language": "cpp", "pooled": True}).json()
        self.assertEqual((r["status"], r["encoding"]), ("ok", "node-pool/3"))
        self.assertIsInstance(r["events"][-1]["stdout"], int)

    def test_python_records_up_to_10000_steps(self):
        r = post({"source": "t = 0\nfor i in range(6000):\n    t += i\n", "max_events": 10000, "pooled": True}).json()
        self.assertEqual((r["status"], len(r["events"]), r["limit_hit"]["kind"]), ("trace_limit", 10000, "events"))


class EventLimitDefaults(unittest.TestCase):
    """A request that names no Event limit gets its language's default: 2,000 for Python, 500 for C++."""

    def test_python_request_without_max_events_records_up_to_2000(self):
        r = post({"source": "t = 0\nfor i in range(50):\n    t += i\n"})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["limits"]["events"], 2000)

    def test_cpp_request_without_max_events_still_asks_for_500_steps(self):
        fake = {"status": "ok", "events": [], "limits": {}}
        with mock.patch.object(backend, "capture_cpp", return_value=fake) as capture_cpp:
            r = post({"source": "int main() { return 0; }", "language": "cpp"})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(capture_cpp.call_args[0][3], 500, "the C++ default stays 500 steps")
        self.assertEqual(capture_cpp.call_args[0][2], 5.0, "and its 5 s default time limit")

    def test_an_explicit_limit_still_wins(self):
        r = post({"source": "t = 0\nfor i in range(50):\n    t += i\n", "max_events": 500})
        self.assertEqual(r.json()["limits"]["events"], 500)

    def test_cpp_cap_still_refuses_more_than_2000(self):
        r = post({"source": "int main() { return 0; }", "language": "cpp", "max_events": 2001})
        self.assertEqual(r.status_code, 422)
