"""M5 C++ launcher: compile with g++, trace through gdb, run a separate memory-error check.

    from cpp_trace import capture_cpp      # same call shape as trace_capture.capture()

Pipeline (see docs in backend/README.md and CPP_LIMITS.md):
  1. scan      : refuse programs that use threads, child processes, sockets or inline assembly.
  2. compile   : g++ -g -O0. Compiler errors end the run here as status "error", with line numbers.
  3. trace     : gdb steps the program line by line (cpp_gdb_worker.py) and writes events.
  4. check     : IN PARALLEL, a second build with AddressSanitizer + UBSan runs natively and its
                 reports become diagnostics. This is how memory errors are found.

RELIABILITY, NOT SECURITY. Everything here contains honest mistakes (crash, endless loop, huge
output, runaway memory, huge source). None of it stops a hostile program. Run trusted code only.
"""
import json
import os
from pathlib import Path
import re
import select
try:
    import resource   # Unix only: there is no such module on Windows
except ImportError:
    resource = None
import shutil
import signal
import subprocess
import sys
import hashlib
import tempfile
import threading
import time

import sandbox

SCHEMA = "codeviz.trace/1.0"
HERE = Path(__file__).resolve().parent
WORKER = HERE / "cpp_gdb_worker.py"
SOURCE_NAME = "main.cpp"
COMPILE_TIMEOUT = 20.0
# The whole-run memory check's floor, in seconds. The Time limit is the user's recording budget; a sub-second limit must not
# also starve the check that runs the program once from start to finish. See sanitizer_check.
SANITIZER_MIN_TIMEOUT = 2.0
# A build that uses the precompiled <bits/stdc++.h> spends its time instantiating templates, not parsing: the same
# small program has measured 4-22 s on the server, either side of the 20 s above. It gets the 2x the header build itself
# gets, so a slow machine finishes the compile a visitor is waiting for instead of reporting a timeout a second later.
PRECOMPILED_COMPILE_TIMEOUT = COMPILE_TIMEOUT * 2
MAX_DIAGNOSTICS = 25

# Things the tracer cannot follow or contain. A heuristic text scan, not a security filter.
UNSUPPORTED = [
    (r"#\s*include\s*<\s*(thread|future|atomic|barrier|latch|semaphore|stop_token|execution)\s*>", "threads",
     "Multi-threaded programs are not supported (found #include <{0}>). The tracer follows one thread."),
    (r"\b(std\s*::\s*(thread|jthread|async)|pthread_\w+|thrd_create)\b", "threads",
     "Multi-threaded programs are not supported ({0})."),
    (r"#\s*pragma\s+omp\b", "threads", "OpenMP programs are not supported."),
    (r"\b(fork|vfork|execv|execvp|execve|execl|execlp|execle|system|popen|posix_spawn|posix_spawnp|clone)\s*\(", "process",
     "Starting other programs or processes is not supported ({0})."),
    (r"#\s*include\s*<\s*(sys/socket\.h|netinet/in\.h|arpa/inet\.h|netdb\.h)\s*>", "network",
     "Network programs are not supported (found #include <{0}>)."),
    (r"\b(asm|__asm__|__asm)\s*(volatile\s*)?\(", "assembly", "Inline assembly is not supported."),
]
INCLUDE = re.compile(r'#\s*include\s*([<"])([^>"\n]*)[>"]')
# `using namespace std;` brings the thread names into the bare form (`thread t(f)`, `jthread j(f)`, `async(f)`), which the
# std:: pattern above cannot see. Only the std names follow a using-directive: `thread` alone is still just a word.
USING_STD = re.compile(r'\busing\s+namespace\s+std\s*;')
BARE_THREAD = re.compile(r'\b(thread|jthread|async)\b\s*[A-Za-z_(<{&*]')


def strip_comments_and_strings(text):
    """Blank out comments and string/char literals, keeping line structure."""
    out, i, n = [], 0, len(text)
    while i < n:
        c = text[i]
        if text.startswith("//", i):
            j = text.find("\n", i)
            j = n if j < 0 else j
            out.append(" " * (j - i)); i = j
        elif text.startswith("/*", i):
            j = text.find("*/", i + 2)
            j = n if j < 0 else j + 2
            out.append(re.sub(r"[^\n]", " ", text[i:j])); i = j
        elif c in "\"'" and not (c == "'" and i > 0 and text[i - 1].isalnum()):
            j = i + 1
            while j < n and text[j] != c and text[j] != "\n":
                j += 2 if text[j] == "\\" else 1
            j = min(j + 1, n)
            out.append(c + " " * (j - i - 2) + c if j - i >= 2 else c); i = j
        else:
            out.append(c); i += 1
    return "".join(out)


def scan_source(source):
    """Return a list of diagnostics for unsupported features, or []."""
    found = []
    clean = strip_comments_and_strings(source)
    using_std = bool(USING_STD.search(clean))
    for lineno, (raw, line) in enumerate(zip(source.splitlines(), clean.splitlines()), 1):
        m = INCLUDE.search(raw)
        if m and line.lstrip().startswith("#"):
            kind, name = m.group(1), m.group(2).strip()
            if kind == '"':
                found.append(diag("scanner", "error", "multi-file", lineno,
                                  'Only single-file programs are supported (found #include "%s"). Paste everything into one file.' % name))
                continue
            if name.startswith("/") or ".." in name:
                found.append(diag("scanner", "error", "include-path", lineno, "Include paths that leave the standard library are not supported."))
                continue
        before = len(found)
        for pattern, kind, message in UNSUPPORTED:
            mm = re.search(pattern, raw if pattern.startswith("#") else line)
            if mm and (not pattern.startswith("#") or line.lstrip().startswith("#")):
                found.append(diag("scanner", "error", kind, lineno, message.format(*(g for g in mm.groups() if g) or [mm.group(0)])))
        if using_std and len(found) == before:               # one diagnostic per line: std::thread is already named above
            bare = BARE_THREAD.search(line)
            if bare:
                found.append(diag("scanner", "error", "threads", lineno,
                                  "Multi-threaded programs are not supported (%s, brought in by `using namespace std`). "
                                  "The tracer follows one thread." % bare.group(1)))
    return found[:MAX_DIAGNOSTICS]


def diag(source, severity, kind, line, message, column=None, extra=None):
    d = {"source": source, "severity": severity, "kind": kind, "message": message}
    if line:
        d["line"] = int(line)
    if column:
        d["column"] = int(column)
    if extra:
        d.update(extra)
    return d


# ---------------------------------------------------------------- toolchain discovery
NATIVE_WINDOWS = os.name == "nt"   # C++ mode needs Unix (gdb under ptrace, setsid, rlimits, process groups); on Windows use WSL2


def find_tools():
    if NATIVE_WINDOWS:
        return None, None   # reported as toolchain missing, even if a Windows g++ or gdb happens to be on PATH
    env_gdb = os.environ.get("CODEVIZ_GDB")
    gdb = env_gdb or shutil.which("gdb")
    gpp = os.environ.get("CODEVIZ_GPP") or shutil.which("g++")
    return gdb, gpp


VERSION_FILE_BYTES = 1024 * 1024


_versions = {}


def tool_version(cmd, env=None):
    """tool_version_uncached, remembered per tool file (path, size, modification time) and environment: asking every
    run cost about 60 ms (two processes) of a ~340 ms C++ run."""
    try:
        real = os.path.realpath(shutil.which(cmd) or cmd)
        st = os.stat(real)
        key = (real, st.st_size, st.st_mtime_ns, tuple(sorted((env or {}).items())))
    except OSError:
        return tool_version_uncached(cmd, env)
    if key not in _versions:
        _versions[key] = tool_version_uncached(cmd, env)
    return _versions[key]


_worker_codes = {}
_worker_code_lock = threading.Lock()


def worker_code(gdb_path, gdb_env):
    """cpp_gdb_worker.py compiled by gdb's own Python (marshal, the format of .pyc files), or None when that fails. gdb
    compiled the recorder's 1,700 lines on every run: about 20 ms, a seventh of a short run. It is compiled once per
    recorder version and gdb (whose Python may not be the server's), beside the builds."""
    try:
        source = WORKER.read_bytes()
    except OSError:
        return None
    version = tool_version(gdb_path, gdb_env)
    key = hashlib.sha256(source + b"\0" + str(gdb_path).encode() + b"\0" + version.encode()).hexdigest()[:24]
    with _worker_code_lock:
        known = _worker_codes.get(key)
        if known is not None and known.exists():
            return known
        folder = build_cache_dir()
        if folder is None:
            folder = Path(tempfile.gettempdir()) / ("codeviz-gdb-code-%d" % os.getuid())
        target = folder / ("gdb-worker-%s.marshal" % key)
        if not target.exists():
            try:
                folder.mkdir(parents=True, exist_ok=True)
                tmp = folder / ("gdb-worker-%s.%d.tmp" % (key, os.getpid()))
                script = ("python import marshal; code = compile(open(%r, 'rb').read(), %r, 'exec'); "
                          "open(%r, 'wb').write(marshal.dumps(code))" % (str(WORKER), str(WORKER), str(tmp)))
                code, timed_out, _ = run_limited([gdb_path, "-nx", "-batch", "-q", "-ex", script], folder, 30, gdb_env,
                                                 cpu=35, writable=[folder], readable=[WORKER])
                if code != 0 or timed_out or not tmp.exists() or tmp.stat().st_size == 0:
                    tmp.unlink(missing_ok=True)
                    return None
                os.replace(tmp, target)
            except OSError:
                return None
        _worker_codes[key] = target
        return target


def tool_version_uncached(cmd, env=None):
    """First version number printed by `cmd --version`. Runs with the same guards as a real run: its own process group
    (so a timeout kills everything it started), a file-size cap and a throwaway working folder. Without them a broken
    or substituted tool could leave a child behind that writes until the disk is full."""
    with tempfile.TemporaryDirectory(prefix="codeviz-version-") as cwd:
        try:
            proc = subprocess.Popen([cmd, "--version"], cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                    stderr=subprocess.DEVNULL, text=True, errors="replace",
                                    preexec_fn=None if NATIVE_WINDOWS else limiter(3, file_bytes=VERSION_FILE_BYTES))
        except (OSError, subprocess.SubprocessError):
            return "unknown"
        try:
            out, _ = proc.communicate(timeout=3)
        except subprocess.TimeoutExpired:
            out = ""
        finally:
            if not NATIVE_WINDOWS:
                kill_group(proc)   # also ends anything it left running in the background
            if proc.poll() is None:
                proc.kill()
            proc.wait()
    m = re.search(r"(\d+\.\d+(?:\.\d+)?)", out.splitlines()[0]) if out else None
    return m.group(1) if m else "unknown"


def child_env(extra=None):
    keep = ("PATH", "LANG", "LD_LIBRARY_PATH", "HOME", "TMPDIR")
    env = {k: os.environ[k] for k in keep if k in os.environ}
    env["LC_ALL"] = "C.UTF-8"
    if extra:
        env.update(extra)
    return env


FILE_LIMIT_BYTES = 16 * 1024 * 1024


def limiter(cpu_seconds, address_space=None, file_bytes=FILE_LIMIT_BYTES):
    """Best-effort Unix limits applied to child processes. They stop accidents, not attackers."""
    def apply():
        os.setsid()
        for res, value in ((resource.RLIMIT_CPU, int(cpu_seconds) + 1), (resource.RLIMIT_FSIZE, file_bytes),
                           (resource.RLIMIT_CORE, 0), (resource.RLIMIT_AS, address_space)):
            if value is None:
                continue
            try:
                resource.setrlimit(res, (value, value))
            except (ValueError, OSError):
                pass
    return apply


def kill_group(proc):
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    try:
        proc.wait(timeout=5)
    except subprocess.SubprocessError:
        pass


def child_pids(pid):
    """Direct children of pid, read from /proc (Linux)."""
    out = []
    try:
        for name in os.listdir("/proc"):
            if name.isdigit():
                try:
                    with open(f"/proc/{name}/stat") as fh:
                        stat = fh.read()
                    if int(stat.rsplit(")", 1)[1].split()[1]) == pid:
                        out.append(int(name))
                except (OSError, ValueError, IndexError):
                    continue
    except OSError:
        pass
    return out


def exit_waiter(proc):
    """wait(seconds): sleep up to `seconds`, but return as soon as `proc` exits (Linux pidfd); wait(None) cleans up.
    A plain 20 ms sleep noticed a finished child up to 20 ms late, once per tool in a run."""
    try:
        fd = os.pidfd_open(proc.pid)
    except (AttributeError, OSError):
        return lambda seconds: seconds is not None and time.sleep(seconds)
    poller = select.poll()
    poller.register(fd, select.POLLIN)

    def wait(seconds):
        nonlocal fd
        if seconds is None:
            if fd is not None:
                os.close(fd)
                fd = None
        elif fd is not None:
            poller.poll(seconds * 1000)
    return wait


def leaf_pids(pid):
    """The processes at the bottom of pid's tree: under gdb, the traced program (gdb itself may sit inside the sandbox's
    own processes, so it is not always pid's direct child)."""
    kids = child_pids(pid)
    if not kids:
        return []
    return [leaf for kid in kids for leaf in (leaf_pids(kid) or [kid])]


class AnyEvent:
    """Set as soon as any of the given threading.Events is set (None entries are ignored): the `cancel` run_limited and
    build take, when a run may be stopped for more than one reason."""
    def __init__(self, *events):
        self.events = [e for e in events if e is not None]

    def is_set(self):
        return any(e.is_set() for e in self.events)


def run_limited(cmd, cwd, timeout, env, stdin=None, stdout=None, stderr=None, watch=None, cpu=None, address_space=None, cancel=None,
                writable=(), readable=(), file_bytes=None):
    """Run a child in its own process group, in the sandbox (sandbox.py) when one is in use. Returns (returncode, timed_out, reason).

    watch: optional callable polled every 50 ms; returning a string kills the child with that reason.
    cancel: optional threading.Event; once set (the browser gave up on the request), the child is killed, reason "cancelled".
    writable / readable: the folders and files the child may change / only read inside the sandbox; cwd is always writable.
    """
    cmd = sandbox.wrap(cmd, writable=[cwd, *writable], readable=readable, cwd=cwd)
    proc = subprocess.Popen(cmd, cwd=cwd, env=env, stdin=stdin or subprocess.DEVNULL, stdout=stdout or subprocess.DEVNULL,
                            stderr=stderr or subprocess.DEVNULL, preexec_fn=limiter(cpu or timeout + 2, address_space) if file_bytes is None
                            else limiter(cpu or timeout + 2, address_space, file_bytes))
    deadline, reason = time.monotonic() + timeout, None
    exited = exit_waiter(proc)
    try:
        while proc.poll() is None:
            if time.monotonic() > deadline:
                reason = "timeout"
                break
            if cancel is not None and cancel.is_set():
                reason = "cancelled"
                break
            if watch is not None:
                reason = watch()
                if reason == "interrupt":   # ask the traced program (gdb's child) to stop, then let gdb report it
                    for child in leaf_pids(proc.pid):
                        try:
                            os.kill(child, signal.SIGINT)
                        except OSError:
                            pass
                    reason = None
                    time.sleep(0.1)
                elif reason:
                    break
            exited(0.02)
    finally:
        exited(None)
        kill_group(proc)
    return proc.returncode, reason == "timeout", reason


# ---------------------------------------------------------------- compiler output
GCC_LINE = re.compile(r"^(?P<file>[^\s:][^:]*):(?P<line>\d+):(?:(?P<col>\d+):)?\s*(?P<sev>fatal error|error|warning):\s*(?P<msg>.*)$")


def parse_compiler(text, source_name=SOURCE_NAME):
    out = []
    for raw in text.splitlines():
        m = GCC_LINE.match(raw)
        if not m or os.path.basename(m["file"]) != source_name:
            continue
        sev = "error" if m["sev"] in ("error", "fatal error") else "warning"
        msg = m["msg"].strip()
        kind = "compile-error" if sev == "error" else "compiler-warning"
        if "No such file or directory" in msg and "fatal" in m["sev"]:
            kind = "missing-include"
        out.append(diag("compiler", sev, kind, m["line"], msg, column=m["col"]))
        if len(out) >= MAX_DIAGNOSTICS:
            break
    return out


# ---------------------------------------------------------------- sanitizer reports
ASAN_HEAD = re.compile(r"ERROR: AddressSanitizer: (?P<kind>[\w-]+)(?P<rest>[^\n]*)")
FRAME = re.compile(r"#\d+ 0x[0-9a-f]+ in (?P<fn>\S.*?) (?:\S*/)?%s:(?P<line>\d+)(?::(?P<col>\d+))?" % re.escape(SOURCE_NAME))
ASAN_TEXT = {
    "heap-use-after-free": "Memory used after it was freed",
    "heap-buffer-overflow": "Read or write past the end of a heap block",
    "stack-buffer-overflow": "Read or write past the end of a local array or variable",
    "stack-buffer-underflow": "Read or write before the start of a local array",
    "global-buffer-overflow": "Read or write past the end of a global array",
    "stack-use-after-return": "Pointer to a local variable used after its function returned",
    "stack-use-after-scope": "Pointer to a local variable used after its block ended",
    "double-free": "Memory freed twice",
    "invalid-free": "free() or delete on memory that was not allocated that way",
    "alloc-dealloc-mismatch": "Memory freed with the wrong operator (new/delete, new[]/delete[], malloc/free)",
    "SEGV": "Invalid memory access (segmentation fault)",
    "stack-overflow": "Stack overflow (endless or very deep recursion)",
    "FPE": "Arithmetic error (such as integer division by zero)",
    "negative-size-param": "Negative size passed to a memory function",
    "memcpy-param-overlap": "Overlapping memory passed to memcpy",
}


def section_line(report, header):
    """First user-code line inside the block that starts with `header` (e.g. 'freed by thread T0 here:')."""
    i = report.find(header)
    if i < 0:
        return None
    for raw in report[i + len(header):].splitlines()[1:12]:
        if raw.strip() == "":
            break
        m = FRAME.search(raw)
        if m:
            return int(m["line"])
        if not raw.lstrip().startswith("#"):
            break
    return None


def parse_sanitizer(text):
    out = []
    # AddressSanitizer: one fatal report per run.
    m = ASAN_HEAD.search(text)
    if m:
        kind = m["kind"]
        if kind == "attempting":  # "attempting double-free" / "attempting free on address which was not malloc()-ed"
            kind = "double-free" if "double-free" in m["rest"] else "invalid-free"
        report = text[m.start():]
        first = FRAME.search(report)
        base = ASAN_TEXT.get(kind, "Memory error detected (%s)" % kind)
        extra = {}
        freed = section_line(report, "freed by thread T0 here:")
        alloc = section_line(report, "previously allocated by thread T0 here:") or section_line(report, "allocated by thread T0 here:")
        notes = []
        if freed:
            notes.append("freed on line %d" % freed)
            extra["freed_line"] = freed
        if alloc:
            notes.append("allocated on line %d" % alloc)
            extra["allocated_line"] = alloc
        where = re.search(r"\b(READ|WRITE) of size (\d+)", report)
        message = base + (" (%s of %s bytes)" % (where[1].lower(), where[2]) if where else "")
        if notes:
            message += "; " + ", ".join(notes)
        out.append(diag("sanitizer", "error", "asan-" + kind, first["line"] if first else None, message,
                        column=first["col"] if first and first["col"] else None, extra=extra))
    # UndefinedBehaviorSanitizer: many runtime errors possible.
    seen = set()
    for um in re.finditer(r"(?:^|\n)(?:\S*/)?%s:(\d+):(\d+): runtime error: ([^\n]+)" % re.escape(SOURCE_NAME), text):
        key = (um[1], um[3][:40])
        if key in seen:
            continue
        seen.add(key)
        out.append(diag("sanitizer", "error", "undefined-behavior", um[1], "Undefined behavior: " + um[3].strip(), column=um[2]))
        if len(out) > 8:
            break
    # LeakSanitizer.
    if "LeakSanitizer: detected memory leaks" in text:
        direct = [0, 0]      # bytes, objects: blocks nothing points to any more
        indirect = [0, 0]    # blocks only reachable through a direct leak
        shown = 0
        for lm in re.finditer(r"(Direct|Indirect) leak of (\d+) byte\(s\) in (\d+) object\(s\) allocated from:\n((?:\s+#\d+[^\n]*\n?)+)", text):
            fm = FRAME.search(lm[4])
            if lm[1] == "Direct":
                direct[0] += int(lm[2]); direct[1] += int(lm[3])
                if shown < 5:
                    out.append(diag("sanitizer", "warning", "memory-leak", fm["line"] if fm else None,
                                    "Memory leak (direct): %s bytes in %s object(s) lost, never freed. Objects only reachable through them are counted in the total below" % (lm[2], lm[3])))
                    shown += 1
            else:
                indirect[0] += int(lm[2]); indirect[1] += int(lm[3])
        if direct[1] == 0:
            out.append(diag("sanitizer", "warning", "memory-leak", None, "Memory leak: some allocated memory was never freed"))
        else:
            out.append(diag("sanitizer", "warning", "memory-leak", None,
                            "Total never freed: %d bytes in %d object(s) (%d bytes in %d directly lost, %d bytes in %d reachable only through those)"
                            % (direct[0] + indirect[0], direct[1] + indirect[1], direct[0], direct[1], indirect[0], indirect[1])))
    return out[:MAX_DIAGNOSTICS]


# ---------------------------------------------------------------- the pipeline
def read_text(path, limit=200000):
    try:
        with open(path, "rb") as fh:
            return fh.read(limit).decode("utf-8", "replace")
    except OSError:
        return ""


PRELUDE = """\
#include <cstdio>
// Added by the visualizer: stdout and stderr unbuffered, so output shows up at the line that printed it.
__attribute__((constructor)) static void codeviz_unbuffer() { setvbuf(stdout, nullptr, _IONBF, 0); setvbuf(stderr, nullptr, _IONBF, 0); }
"""
STD_FLAGS = ["-std=c++17", "-g", "-fno-omit-frame-pointer", "-D_GLIBCXX_ASSERTIONS", "-Wall", "-Wextra"]


# ---------------------------------------------------------------- build cache
# Compiling is the slowest part of a short C++ run (about 80 ms warm, about a second cold, twice per run: the traced build
# and the sanitizer build), and the growth estimate compiles once per input size. A build is reused when the source,
# the prelude, the compiler and the flags are all the same. Each source gets one folder named after that hash; it holds
# main.cpp, prelude.h and, per kind of build, the program, the compiler output and the exit status. Builds happen inside
# that folder, so the debug information names its main.cpp, and gdb (which matches the user's file by that path) sees
# the same file in every run that reuses it. Runs never write there: input, output and the recording stay in each run's
# own temporary folder (a coverage build's counters too, through GCOV_PREFIX). One lock file per kind of build makes two
# runs of the same program wait for one compile instead of racing. The oldest folders are removed beyond BUILD_CACHE_MAX,
# and any folder not used for BUILD_CACHE_HOURS (CODEVIZ_BUILD_CACHE_HOURS, 24): each holds a program's source, and the
# privacy page (backend/pages/privacy.html) promises it is gone after a day without use.
# CODEVIZ_BUILD_CACHE picks the folder; CODEVIZ_BUILD_CACHE=off compiles every time, as before.
BUILD_CACHE_MAX = 64
BUILD_CACHE_HOURS = float(os.environ.get("CODEVIZ_BUILD_CACHE_HOURS") or 24)
_last_sweep = [0.0]
# The traced build is linked statically: gdb then has no shared libraries to load and follow while the program starts
# (the dynamic loader, libc, libstdc++, libm), which took about 115 ms of every traced run. The program's own debug
# information is the same; the libraries' code inside it has none, as before. gold links it about 70 ms faster than
# the default linker (a new program's build is on the path to its first step); without gold the default one is used.
LINK_FLAGS = ["-fuse-ld=gold"] if shutil.which("ld.gold") else []
BUILD_FLAGS = {
    "trace": ["-O0", "-fno-inline", "-static", *LINK_FLAGS, "-include", "prelude.h"],
    "san": ["-O0", "-fsanitize=address,undefined", "-fno-sanitize-recover=address", "-fno-inline", "-include", "prelude.h"],
    "count": ["-O0", "-fno-inline", "--coverage"],
}


def build_cache_dir():
    where = os.environ.get("CODEVIZ_BUILD_CACHE", "")
    if where.lower() in ("off", "0", "no", "false"):
        return None
    return Path(where) if where else Path(tempfile.gettempdir()) / ("codeviz-builds-%d" % os.getuid() if hasattr(os, "getuid") else "codeviz-builds")


def _evict(cache, keep):
    _last_sweep[0] = time.monotonic()
    try:
        entries = sorted(((e.stat().st_mtime, e) for e in cache.iterdir()
                          if e.is_dir() and e.name != keep and not e.name.startswith("pch-")), key=lambda x: x[0])
    except OSError:
        return
    unused = time.time() - BUILD_CACHE_HOURS * 3600
    old = [e for used, e in entries if used < unused]
    for folder in old + [e for _, e in entries[:max(0, len(entries) + 1 - BUILD_CACHE_MAX)]]:
        shutil.rmtree(folder, ignore_errors=True)


# Precompiled <bits/stdc++.h>. It pulls in the whole standard library, and compiling it takes about a second, every time
# a new program includes it (programs for contests nearly always do). It is compiled once per compiler and kind of build
# (the flags must match) into the cache folder, and used only by programs that include it themselves, so what compiles,
# and how, does not change. If the precompiled file cannot be made or used, g++ quietly reads the header as before.
STDCXX = re.compile(r"^\s*#\s*include\s*<\s*bits/stdc\+\+\.h\s*>", re.M)


def _compiler_id(gpp):
    real = os.path.realpath(gpp)
    try:
        st = os.stat(real)
        return [real, st.st_size, st.st_mtime_ns]      # changes when the compiler is upgraded or replaced
    except OSError:
        return [real]


PCH_FILE_BYTES = 1024 ** 3    # a precompiled <bits/stdc++.h> is about 100-250 MB (with -g and the sanitizers), over the usual 16 MB cap


def _mount_type(path):
    """The type of the filesystem mounted at or above `path` ("tmpfs", "ext4", ...), read from /proc/self/mounts;
    None when that cannot be read."""
    best, kind = "", None
    try:
        with open("/proc/self/mounts", encoding="utf-8") as mounts:
            for line in mounts:
                parts = line.split()
                if len(parts) < 3:
                    continue
                point = parts[1].replace("\\040", " ")
                if (str(path) == point or str(path).startswith(point.rstrip("/") + "/")) and len(point) >= len(best):
                    best, kind = point, parts[2]
    except OSError:
        return None
    return kind


def pch_memory_dir():
    """The folder the precompiled header is read from: a memory filesystem beside the volume that keeps it. On the
    server the build cache is a volume and /tmp is tmpfs, and reading the 120 MB .gch off the volume was 12 s of a 15 s
    first C++ run (measured on runsight.tech, Dec 9 2026). None when there is no memory folder to gain from - a
    developer's machine, where /tmp is the same filesystem as the cache, or Windows - and the volume's copy is read
    directly, exactly as before."""
    if NATIVE_WINDOWS or not hasattr(os, "getuid"):
        return None
    cache = build_cache_dir()
    if cache is None:
        return None
    folder = Path(tempfile.gettempdir()) / ("codeviz-pch-%d" % os.getuid())
    try:
        if os.stat(folder.parent).st_dev == os.stat(cache).st_dev:     # one filesystem: a copy would be read off the same disk
            return None
    except OSError:
        return None
    return folder if _mount_type(folder.parent) == "tmpfs" else None


def pch_in_memory(folder, gch):
    """Put stdc++.h and its precompiled stdc++.h.gch in the memory folder and return that folder; `folder` itself when
    there is no memory folder or the copy fails, so the build falls back to the volume's copy. The copy keeps the
    header's modification time, which is what g++ compares to decide the precompiled form still matches it."""
    memory = pch_memory_dir()
    if memory is None:
        return folder
    target = memory / folder.name
    copy = target / "stdc++.h.gch"
    try:
        target.mkdir(parents=True, exist_ok=True)
        if copy.exists() and copy.stat().st_size == gch.stat().st_size and copy.stat().st_mtime_ns >= gch.stat().st_mtime_ns:
            return target                                              # already there, from this start or the last run
        shutil.copy2(folder / "stdc++.h", target / "stdc++.h")        # g++ looks for the .gch beside the header it is given
        tmp = target / ("stdc++.h.gch.%d.tmp" % os.getpid())
        shutil.copy2(gch, tmp)
        os.replace(tmp, copy)
        return target
    except OSError:
        return folder


def pch_flags(kind):
    """The flags a precompiled header must share with the builds that use it: everything but the -include of prelude.h
    and the link options (-static, -fuse-ld: the header is the same with or without them)."""
    flags, out, skip = [*STD_FLAGS, *BUILD_FLAGS[kind]], [], False
    for f in flags:
        if skip:
            skip = False
        elif f == "-include":
            skip = True
        elif f != "-static" and not f.startswith("-fuse-ld="):
            out.append(f)
    return out


def precompiled_stdcxx(gpp, kind, env):
    """The folder holding stdc++.h and its precompiled stdc++.h.gch for this compiler and kind, made on first use;
    None without a cache folder or when it fails. Takes no request's cancel token: the header is shared by every run,
    so a visitor who gives up must not throw away a build of 10-20 s that the next visitor needs too. The header is
    built and kept on the volume and read from memory when there is one (pch_in_memory)."""
    cache = build_cache_dir()
    if cache is None:
        return None
    flags = pch_flags(kind)
    folder = cache / ("pch-" + hashlib.sha256(json.dumps([_compiler_id(gpp), flags]).encode()).hexdigest()[:24])
    gch = folder / "stdc++.h.gch"
    try:
        import fcntl
        folder.mkdir(parents=True, exist_ok=True)
        with open(folder / "lock", "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            failed = folder / "failed"
            if gch.exists():
                return pch_in_memory(folder, gch)
            if failed.exists():
                return None
            (folder / "stdc++.h").write_text("#include <bits/stdc++.h>\n", encoding="utf-8")
            with open(folder / "pch.log", "wb") as log:
                code, timed_out, reason = run_limited([gpp, *flags, "-x", "c++-header", "stdc++.h", "-o", "stdc++.h.gch.tmp"], folder,
                                                      COMPILE_TIMEOUT * 2, env, stdout=log, stderr=log, cpu=COMPILE_TIMEOUT * 2 + 5,
                                                      file_bytes=PCH_FILE_BYTES)
            if code == 0 and not timed_out and reason is None:
                os.replace(folder / "stdc++.h.gch.tmp", gch)
                return pch_in_memory(folder, gch)
            if reason is None and not timed_out:
                failed.write_text(str(code))           # this compiler cannot: do not try again on every run
            return None
    except (OSError, ImportError):
        return None


def warm_precompiled_headers():
    """Make the precompiled headers ahead of the first visitor that needs them (called once at server start)."""
    gdb, gpp = find_tools()
    if gpp and not NATIVE_WINDOWS:
        for kind in BUILD_FLAGS:
            try:
                precompiled_stdcxx(gpp, kind, child_env())
            except Exception as exc:      # one kind failing must not stop the others, or leave the server with none of them
                print("precompiled header for %s failed: %s: %s" % (kind, type(exc).__name__, exc), file=sys.stderr)


def build(gpp, source, kind, env, scratch, cancel=None):
    """Compile `source` as `kind` (BUILD_FLAGS), reusing an earlier identical build when there is one.

    Returns {"exe": Path or None, "source": Path of the main.cpp the debug information names, "folder": Path,
    "code": exit status, "timed_out": bool, "log": compiler output, "cached": bool}. Without a cache folder (or when it
    cannot be used) the build happens in `scratch`, the run's own folder, exactly as before."""
    flags = [*STD_FLAGS, *BUILD_FLAGS[kind]]
    # Every run of every visitor shares one precompiled header, so this request's cancel is not passed to it: a browser
    # that gives up would otherwise throw away a build of 10-20 s that the next visitor needs as well, and pay it again.
    pch = precompiled_stdcxx(gpp, kind, env) if STDCXX.search(source) else None
    if pch is not None:
        flags = [*STD_FLAGS, "-include", str(pch / "stdc++.h"), *BUILD_FLAGS[kind]]   # before prelude.h: a precompiled header must come first
    cache = build_cache_dir()
    folder = scratch
    if cache is not None:
        compiler = _compiler_id(gpp)
        key = hashlib.sha256(json.dumps([compiler, STD_FLAGS, BUILD_FLAGS, source, PRELUDE]).encode()).hexdigest()[:24]
        folder = cache / key
        try:
            folder.mkdir(parents=True, exist_ok=True)
            os.utime(folder)                                  # recently used: kept by _evict
            if time.monotonic() - _last_sweep[0] > 60:        # builds unused for a day go even when nothing new is built
                _evict(cache, key)
        except OSError:
            folder = scratch
    if folder != scratch:
        try:
            import fcntl
        except ImportError:                                   # no file locks here: build privately
            folder = scratch
    if folder == scratch:
        return dict(_compile(gpp, source, kind, flags, folder, env, cached=False, cancel=cancel, pch=pch), precompiled=pch is not None)
    with open(folder / (kind + ".lock"), "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        done = folder / (kind + ".json")
        if done.exists():
            try:
                saved = json.loads(done.read_text(encoding="utf-8"))
                exe = folder / (kind + ".exe")
                return {"exe": exe if saved["code"] == 0 and exe.exists() else None, "source": folder / SOURCE_NAME, "folder": folder,
                        "code": saved["code"], "timed_out": False, "cancelled": False, "log": read_text(folder / (kind + ".log"), 100000), "cached": True,
                        "precompiled": bool(saved.get("precompiled"))}
            except (ValueError, KeyError, OSError):
                pass
        result = dict(_compile(gpp, source, kind, flags, folder, env, cached=False, cancel=cancel, pch=pch), precompiled=pch is not None)
        if not result["timed_out"] and not result["cancelled"]:   # a timeout may be a busy machine; a cancelled build is unfinished
            done.write_text(json.dumps({"code": result["code"], "precompiled": result["precompiled"]}), encoding="utf-8")
        _evict(folder.parent, folder.name)
        return result


def _write_same(path, text):
    """Write `text` to `path` unless it holds exactly that already, by replacing the file whole. The traced build and the
    memory check's build of one program run at the same time in the same folder; rewriting the file in place could let
    one compiler read it half-written."""
    try:
        if path.read_text(encoding="utf-8") == text:
            return
    except (OSError, UnicodeDecodeError):
        pass
    tmp = path.with_name(".%s.%d.%d.tmp" % (path.name, os.getpid(), threading.get_ident()))
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def _compile(gpp, source, kind, flags, folder, env, cached, cancel=None, pch=None):
    _write_same(folder / SOURCE_NAME, source)
    _write_same(folder / "prelude.h", PRELUDE)
    exe, log_path = folder / (kind + ".exe"), folder / (kind + ".log")
    budget = PRECOMPILED_COMPILE_TIMEOUT if pch else COMPILE_TIMEOUT
    with open(log_path, "wb") as log:
        code, timed_out, reason = run_limited([gpp, *flags, SOURCE_NAME, "-o", exe.name], folder, budget, env,
                                              stdout=log, stderr=log, cpu=budget + 5, cancel=cancel,
                                              readable=[pch] if pch else ())
    ok = code == 0 and exe.exists() and reason != "cancelled"
    return {"exe": exe if ok else None, "source": folder / SOURCE_NAME, "folder": folder, "code": code if ok or code else 1,
            "timed_out": timed_out, "cancelled": reason == "cancelled", "budget": budget,
            "log": read_text(log_path, 100000), "cached": cached}


# One row of `objdump --dwarf=decodedline`: file, line, address, optional view number, and "x" for a statement start.
LINE_ROW = re.compile(r"^(\S+)\s+(\d+)\s+0x([0-9a-fA-F]+)(?:\s+\d+)?\s+x\s*$")


def statement_starts(exe, scratch, env):
    """Addresses where the compiler marked the start of a statement in the user's file, read from the compiled
    program's own line table (objdump comes with binutils, which g++ needs). Returns a sorted list, or None when
    objdump is missing or fails: the worker then relies on gdb's view alone, as before.

    Why: gdb hides some of these. g++ 13 and later tag calls with a "discriminator", and gdb then drops a second
    line-table entry for the same line, such as the one right after `fact(n - 1)` returns in `return n * fact(n - 1);`.
    Without it the step back into the caller disappears (see cpp_gdb_worker.ReturnStop and CPP_LIMITS.md)."""
    objdump = os.environ.get("CODEVIZ_OBJDUMP") or shutil.which("objdump")
    if not objdump:
        return None
    saved = Path(str(exe) + ".starts.json")       # beside a cached build: read once per build, not once per run
    if saved.exists() and saved.stat().st_mtime_ns >= exe.stat().st_mtime_ns:
        try:
            return json.loads(saved.read_text(encoding="utf-8"))
        except (ValueError, OSError):
            pass
    starts = _read_statement_starts(objdump, exe, scratch, env)
    if exe.parent != scratch:
        try:
            tmp = saved.with_name(saved.name + ".%d.tmp" % os.getpid())
            tmp.write_text(json.dumps(starts), encoding="utf-8")
            os.replace(tmp, saved)
        except OSError:
            pass
    return starts


def _read_statement_starts(objdump, exe, scratch, env):
    with open(scratch / "lines.txt", "wb") as out:
        code, timed_out, _ = run_limited([objdump, "--dwarf=decodedline", str(exe)], scratch, 10.0, env, stdout=out, cpu=10,
                                     readable=[exe])
    if code != 0 or timed_out:
        return None
    starts = set()
    for row in read_text(scratch / "lines.txt", 50_000_000).splitlines():
        m = LINE_ROW.match(row)
        if m and m.group(1) == SOURCE_NAME:
            starts.add(int(m.group(3), 16))
    return sorted(starts) or None


def base_result(source, timeout, max_events, max_output, runtime):
    return {"schema_version": SCHEMA, "runtime": runtime, "source": source,
            "limits": {"wall_seconds": timeout, "events": max_events, "output_chars": max_output}}


def capture_cpp(source, stdin="", timeout=5.0, max_events=500, max_output=8192, start_line=None, cancel=None):
    if len(source.encode("utf-8")) > 65536:
        raise ValueError("Source exceeds 64 KiB")
    if len(stdin.encode("utf-8")) > 8192:
        raise ValueError("Input exceeds 8 KiB")
    if not 0.05 <= timeout <= 10 or not 1 <= max_events <= 2000 or not 1 <= max_output <= 65536:
        raise ValueError("Limits out of range")
    if start_line is not None and not 1 <= start_line <= 100000:
        raise ValueError("Start line out of range")
    gdb_path, gpp = find_tools()
    runtime = {"implementation": "g++ + gdb", "version": "unavailable"}
    if NATIVE_WINDOWS:
        r = base_result(source, timeout, max_events, max_output, runtime)
        r.update(events=[], status="worker_error", complete=False,
                 diagnostics=[diag("toolchain", "error", "unsupported-platform", None,
                                   "C++ tracing does not run on native Windows (it needs gdb under Linux). Use WSL2 (see WSL_SETUP.md), or record Python here.")])
        return r
    if not gdb_path or not gpp:
        missing = [n for n, p in (("g++", gpp), ("gdb", gdb_path)) if not p]
        r = base_result(source, timeout, max_events, max_output, runtime)
        r.update(events=[], status="worker_error", complete=False,
                 diagnostics=[diag("toolchain", "error", "toolchain-missing", None,
                                   "C++ tracing needs %s on PATH. On Ubuntu or WSL: sudo apt install g++ gdb." % " and ".join(missing))])
        return r
    env = child_env()
    gdb_env = child_env({k[len("CODEVIZ_GDB_ENV_"):]: v for k, v in os.environ.items() if k.startswith("CODEVIZ_GDB_ENV_")})
    runtime = {"implementation": "g++ + gdb", "version": "g++ %s, gdb %s" % (tool_version(gpp), tool_version(gdb_path, gdb_env))}
    result = base_result(source, timeout, max_events, max_output, runtime)
    scan = scan_source(source)
    if scan:
        result.update(events=[], status="unsupported", complete=False, diagnostics=scan)
        return result

    with tempfile.TemporaryDirectory(prefix="codeviz-cpp-") as folder:
        root = Path(folder)
        (root / "stdin.txt").write_text(stdin, encoding="utf-8")

        # The memory check (a second build, with the sanitizers, run natively) starts at once, beside the traced build:
        # it needs nothing from it. It used to wait for the traced build, so a new program waited for two compiles.
        check, stop_check = {}, threading.Event()
        checker = threading.Thread(target=sanitizer_check, args=(gpp, root, source, timeout, env, check, AnyEvent(cancel, stop_check)),
                                   daemon=True)
        checker.start()

        def give_up_check():
            stop_check.set()
            checker.join(timeout=COMPILE_TIMEOUT + 2)

        # 1. compile for tracing (or reuse an identical earlier build)
        t0 = time.perf_counter()
        built = build(gpp, source, "trace", env, root, cancel)
        if cancel is not None and cancel.is_set():
            give_up_check()
            result.update(events=[], status="worker_error", complete=False, error={"type": "Cancelled"})
            return result
        code, timed_out, log_text = built["code"], built["timed_out"], built["log"]
        compile_ms = (time.perf_counter() - t0) * 1000
        result["compile_cached"] = built["cached"]
        result["compile_precompiled"] = built.get("precompiled", False)
        (root / "request.json").write_text(json.dumps({
            "source_path": str(built["source"]), "max_events": max_events, "max_output": max_output,
            "start_line": start_line}), encoding="utf-8")
        diags = parse_compiler(log_text)
        if timed_out:
            diags.append(diag("compiler", "error", "compile-timeout", None, "The compiler took longer than %d seconds." % built.get("budget", COMPILE_TIMEOUT)))
        if built["exe"] is None:
            give_up_check()                          # the program does not compile: nothing to check
            errors = [d for d in diags if d["severity"] == "error"]
            if not errors:
                errors = [diag("compiler", "error", "compile-error", None, (log_text.strip().splitlines() or ["The compiler failed."])[-1][:300])]
                diags += errors
            missing = [d for d in errors if d["kind"] == "missing-include"]
            result.update(events=[], diagnostics=diags, compile_ms=round(compile_ms, 1))
            if missing:
                for d in missing:
                    d["message"] += " (extra libraries and your own headers are not supported)"
                result.update(status="unsupported", complete=False)
            else:
                first = errors[0]
                err = {"type": "CompileError"}
                if first.get("line"):
                    err["line"] = first["line"]
                result.update(status="error", complete=True, error=err)
            return result

        starts = statement_starts(built["exe"], root, env)
        if starts is not None:
            (root / "stmt_starts.json").write_text(json.dumps(starts), encoding="utf-8")

        # 2+3. trace under gdb, while the memory check goes on
        t1 = time.perf_counter()
        gdb_cmd = [gdb_path, "-nx", "-batch", "-q"]
        data_dir = os.environ.get("CODEVIZ_GDB_DATA")
        if data_dir:
            gdb_cmd += ["--data-directory", data_dir]
        code = worker_code(gdb_path, gdb_env)
        if code is not None:   # the recorder compiled once (worker_code); else gdb compiles the file itself, as before
            gdb_cmd += ["-ex", "python import marshal; exec(marshal.load(open(%r, 'rb')), {'__name__': '__main__', '__file__': %r})"
                        % (str(code), str(WORKER))]
        else:
            gdb_cmd += ["-x", str(WORKER)]
        gdb_cmd.append(str(built["exe"]))
        gdb_env["CODEVIZ_DIR"] = str(root)
        stdout_file = root / "stdout.txt"
        events_file = root / "events.jsonl"
        progress = {"size": -1, "at": time.monotonic(), "sent": 0}
        step_budget = min(1.5, max(0.3, timeout * 0.4))

        def watch():
            try:
                if stdout_file.stat().st_size > max_output * 8 + 4096:
                    return "output_limit"
            except OSError:
                pass
            try:
                size = events_file.stat().st_size
            except OSError:
                size = 0
            now = time.monotonic()
            if size != progress["size"]:
                progress.update(size=size, at=now, sent=0)
            elif size > 0 and now - progress["at"] > step_budget and progress["sent"] < 3:
                progress["sent"] += 1           # one source line is taking too long: interrupt the program
                progress["at"] = now
                return "interrupt"
            return None

        trace_cwd = root / "run_trace"   # the program's own working folder; the checker run gets a different one
        trace_cwd.mkdir(exist_ok=True)
        with open(root / "gdb.log", "wb") as log:
            gcode, timed_out, reason = run_limited(gdb_cmd, trace_cwd, timeout, gdb_env, stdout=log, stderr=log, watch=watch,
                                                   cpu=timeout + 5, address_space=6 * 1024 ** 3, cancel=cancel,
                                                   writable=[root], readable=[WORKER, built["folder"], *([code] if code else [])])
        if reason == "cancelled":                  # nobody is waiting for this recording any more: stop the memory check too
            checker.join(timeout=COMPILE_TIMEOUT + 2)
            result.update(events=[], status="worker_error", complete=False, error={"type": "Cancelled"})
            return result
        trace_ms = (time.perf_counter() - t1) * 1000
        events = []
        stream = root / "events.jsonl"
        if stream.exists():
            for line in stream.read_text(encoding="utf-8").splitlines():
                try:
                    events.append(json.loads(line))
                except json.JSONDecodeError:
                    break  # a kill can cut the last write
        final = {}
        fpath = root / "final.json"
        if fpath.exists():
            try:
                final = json.loads(fpath.read_text(encoding="utf-8"))
            except json.JSONDecodeError:
                final = {}
        if reason == "output_limit":
            final = {"status": "output_limit", "complete": False}
        elif timed_out:
            final = {"status": "timeout", "complete": False}
            stuck_line = None
        elif not final:
            final = {"status": "worker_error", "complete": False, "worker_exit_code": gcode}
            tail = read_text(root / "gdb.log", 4000).strip().splitlines()
            if tail:
                diags.append(diag("tracer", "error", "worker-failed", None, "The tracer process ended without a result. Last output: " + tail[-1][:200]))
        stuck_line = final.pop("stuck_line", None)
        limit_kind = final.pop("limit", None)
        detail = final.pop("detail", None)
        exit_code = final.pop("exit_code", None)
        signal_name = final.pop("signal", None)
        not_reached = final.pop("start_not_reached", False)
        no_code = final.pop("start_no_code", False)
        if start_line:
            final["start_line"] = start_line
        if not_reached:
            diags.append(diag("runtime", "info", "start-line-not-reached", start_line,
                              ("Line %d holds no code, so nothing was recorded. Choose a line with a statement." % start_line) if no_code else
                              ("Line %d never ran, so nothing was recorded. Choose a line the program reaches." % start_line)))
        # Which limit ended the run, in the shared recording field (see TRACE_FORMAT.md "limit_hit").
        status_now = final.get("status")
        if status_now == "trace_limit" and limit_kind == "events":
            final["limit_hit"] = {"kind": "events", "limit": max_events}
        elif status_now == "trace_limit" and limit_kind == "frames":
            final["limit_hit"] = {"kind": "stack_depth", "limit": 32}
        elif status_now == "trace_limit" and limit_kind == "file":
            final["limit_hit"] = {"kind": "recording_size", "limit": FILE_LIMIT_BYTES}
        elif status_now == "output_limit":
            final["limit_hit"] = {"kind": "output_chars", "limit": max_output}
        elif status_now == "timeout":
            # Two different clocks: one line that never finishes (step budget), or the whole run's time limit.
            final["limit_hit"] = {"kind": "step_time", "limit": step_budget} if stuck_line else {"kind": "wall_time", "limit": timeout}
        if final.get("status") == "worker_error" and detail:
            diags.append(diag("tracer", "error", "worker-failed", None, "Tracer failure: " + detail))
        checker.join(timeout=timeout + 8)
        if os.environ.get("CODEVIZ_KEEP_DIR"):  # developer aid: keep the work folder for inspection
            shutil.copytree(root, os.environ["CODEVIZ_KEEP_DIR"], dirs_exist_ok=True)
        diags += check.get("diagnostics", [])
        if final.get("status") == "error" and signal_name:
            diags.append(diag("runtime", "error", "signal-" + signal_name, final.get("error", {}).get("line"),
                              runtime_message(final["error"]["type"], signal_name)))
        elif exit_code:
            diags.append(diag("runtime", "info", "exit-code", None, "The program finished with exit code %d." % exit_code))
        if final.get("status") in ("trace_limit",):
            diags.append(diag("tracer", "info", "trace-limit", None,
                              ("Recording stopped because the call stack grew deeper than 32 frames (endless recursion?)."
                               if limit_kind == "frames" else
                               ("Recording stopped after %d steps because the recording reached its %d MiB file limit. The program may have continued; the steps shown are a valid beginning of the run. A separate memory check covered the whole run." % (len(events), FILE_LIMIT_BYTES // 1048576))
                               if limit_kind == "file" else
                               "Recording stopped after %d steps. The program may have continued. A separate memory check covered the whole run." % max_events)))
        if final.get("status") == "timeout":
            diags.append(diag("tracer", "warning", "timeout", stuck_line,
                              ("The program stayed on this line without finishing it (for %.1f seconds). This usually means an endless loop. Recording stopped." % step_budget)
                              if stuck_line else
                              ("Recording stopped at its %.1f second time limit after %d steps, so the capture is incomplete. The steps shown are a valid beginning of the run. Raise the Time limit to record further; this alone does not show whether the program would finish." % (timeout, len(events)))
                              if events else
                              ("Line %d was not reached within the %.1f second time limit, so nothing was recorded. The program may run longer than that before getting there, or never reach it." % (start_line, timeout))
                              if start_line else
                              # Zero steps means gdb had not reached the program yet when the limit hit: an endless
                              # loop would have produced steps or the stuck-line message above, so do not suggest one.
                              "Recording stopped at its %.1f second time limit before the first step was recorded, so the capture is incomplete. Starting the recorder can take longer on a slow or busy machine; raise the Time limit to record the run." % timeout))
        if check.get("timed_out"):
            diags.append(diag("sanitizer", "info", "check-timeout", None, "The separate memory-check run timed out, so it may have missed later problems."))
        diags = merge_runtime(diags)
        diags = dedupe(diags)[:MAX_DIAGNOSTICS]
        result.update(events=events, diagnostics=diags, compile_ms=round(compile_ms, 1), trace_ms=round(trace_ms, 1), **final)
        if exit_code is not None:
            result["exit_code"] = exit_code
        return result


def runtime_message(kind, sig):
    pretty = {"SIGSEGV": "The program crashed with a segmentation fault (invalid memory access).",
              "SIGFPE": "The program crashed on an arithmetic error such as integer division by zero.",
              "SIGABRT": "The program aborted (an uncaught exception, a failed assert, or a heap error detected by the C library).",
              "SIGBUS": "The program crashed on a bad memory access (bus error).",
              "SIGILL": "The program executed an illegal instruction.",
              "SIGXCPU": "The program used too much CPU time.", "SIGXFSZ": "The program wrote too much data to a file.",
              "SIGTERM": "The program was terminated."}.get(sig, "The program stopped with signal %s." % sig)
    if kind != sig:
        pretty = "The program ended with an uncaught C++ exception (%s)." % kind
    return pretty


def merge_runtime(items):
    """One crash should read as one finding: drop sanitizer lines that only repeat the crash itself."""
    crash_lines = {d.get("line") for d in items if d["kind"].startswith("signal-")}
    out, per_line = [], set()
    for d in items:
        if d["kind"] in ("asan-SEGV", "asan-FPE", "asan-ABRT", "asan-BUS", "asan-ILL") and crash_lines:
            continue
        if d["kind"] == "undefined-behavior" and "insufficient space" in d["message"] and (d.get("line"), "ub") in per_line:
            continue
        if d["kind"] == "undefined-behavior":
            per_line.add((d.get("line"), "ub"))
        out.append(d)
    return out


def dedupe(items):
    seen, out = set(), []
    for d in items:
        key = (d["severity"], d.get("line"), d["message"])
        if key not in seen:
            seen.add(key)
            out.append(d)
    return out


def sanitizer_check(gpp, root, source, timeout, env, result, cancel=None):
    """Second build with AddressSanitizer + UBSan (reused when identical), run natively. Reports become diagnostics."""
    try:
        built = build(gpp, source, "san", env, root, cancel)
        diags = [d for d in parse_compiler(built["log"]) if d["severity"] == "warning"]
        if built["exe"] is None:
            result["diagnostics"] = diags
            return
        san_env = dict(env)
        san_env["ASAN_OPTIONS"] = ("detect_leaks=1:abort_on_error=0:detect_stack_use_after_return=1:allocator_may_return_null=1:"
                                   "max_allocation_size_mb=512:hard_rss_limit_mb=1024:symbolize=1:handle_segv=1:color=0")
        san_env["UBSAN_OPTIONS"] = "print_stacktrace=0:color=0"
        san_env["LSAN_OPTIONS"] = "color=0"
        san_cwd = root / "run_san"
        san_cwd.mkdir(exist_ok=True)
        # The Time limit is the user's choice about how long to record, not a budget for this whole-run check: a recording
        # cut to a fraction of a second still needs the program run once from start to finish to find a leak. Measured here,
        # a small program under ASan takes about 20 ms, but a loaded machine pays for the sandbox and ASan startup out of the
        # same clock, so the check gets a floor. A program that really does run long still hits it and still says so.
        san_budget = max(timeout, SANITIZER_MIN_TIMEOUT)
        with open(root / "stdin.txt", "rb") as fin, open(root / "san_out.txt", "wb") as out, open(root / "san_err.txt", "wb") as err:
            def watch():
                try:
                    return "output_limit" if (root / "san_out.txt").stat().st_size > 1_000_000 else None
                except OSError:
                    return None
            _, timed_out, _ = run_limited([str(built["exe"])], san_cwd, san_budget, san_env, stdin=fin, stdout=out, stderr=err, watch=watch,
                                          cpu=san_budget + 5, cancel=cancel, writable=[root], readable=[built["exe"]])
        result["timed_out"] = timed_out
        result["diagnostics"] = diags + parse_sanitizer(read_text(root / "san_err.txt", 400000))
    except Exception as exc:  # the checker must never take the trace down with it
        result["diagnostics"] = [diag("sanitizer", "info", "check-failed", None, "The memory check could not run: %s" % type(exc).__name__)]


# ---------------------------------------------------------------- counting (growth estimate)
def find_gcov(gpp):
    """The gcov that belongs to this g++ (gcov reads the compiler's own counter files, so the versions must match):
    CODEVIZ_GCOV, else gcov-N next to g++-N, else plain gcov."""
    explicit = os.environ.get("CODEVIZ_GCOV")
    if explicit:
        return explicit
    m = re.search(r"g\+\+(-\d+)?$", os.path.basename(gpp or ""))
    return (m and m.group(1) and shutil.which("gcov" + m.group(1))) or shutil.which("gcov")


def count_cpp(source, stdin="", timeout=5.0, cancel=None):
    """Run a C++ program once at full speed and count line runs and function calls, with the compiler's own counters.

    The program is compiled with --coverage, run natively (no gdb, no sanitizers) under the usual limits, and gcov
    reads the counters it wrote at exit. A line count is how many times the line's code ran; a call count how many times
    a function was entered (main not counted). Same answer shape as trace_capture.count(). A program that crashes or is
    killed writes no counters, so it reports its status without counts."""
    if len(source.encode("utf-8")) > 65536:
        raise ValueError("Source exceeds 64 KiB")
    if len(stdin.encode("utf-8")) > 8192:
        raise ValueError("Input exceeds 8 KiB")
    if not 0.05 <= timeout <= 10:
        raise ValueError("Limits out of range")
    started = time.perf_counter()
    done = lambda **r: {"lines": None, "calls": None, **r, "ms": round((time.perf_counter() - started) * 1000, 1)}
    gdb, gpp = find_tools()
    gcov = find_gcov(gpp)
    if NATIVE_WINDOWS or not gpp or not gcov:
        return done(status="worker_error", error={"type": "ToolchainMissing"},
                    message="Counting C++ needs g++ and gcov on PATH (gcov comes with g++).")
    scan = scan_source(source)
    if scan:
        return done(status="unsupported", diagnostics=scan)
    env = child_env()
    with tempfile.TemporaryDirectory(prefix="codeviz-cpp-count-") as folder:
        root = Path(folder)
        (root / "stdin.txt").write_text(stdin, encoding="utf-8")
        built = build(gpp, source, "count", env, root, cancel)
        if cancel is not None and cancel.is_set():
            return done(status="worker_error", error={"type": "Cancelled"})
        if built["exe"] is None:
            errors = [d for d in parse_compiler(built["log"]) if d["severity"] == "error"]
            return done(status="error", error={"type": "CompileError", **({"line": errors[0]["line"]} if errors and errors[0].get("line") else {})})
        # The counters (.gcda) go to this run's folder, never the shared build folder: GCOV_PREFIX puts them under `root`,
        # GCOV_PREFIX_STRIP drops the build folder's own path. gcov then reads them with a copy of the build's notes (.gcno).
        folder = built["folder"]
        for note in folder.glob("*.gcno"):
            if folder != root:
                shutil.copy(note, root / note.name)
        run_env = dict(env, GCOV_PREFIX=str(root), GCOV_PREFIX_STRIP=str(len(Path(os.path.realpath(folder)).parts) - 1))
        run_dir = root / "run_count"
        run_dir.mkdir()
        with open(root / "stdin.txt", "rb") as fin, open(os.devnull, "wb") as sink:
            code, timed_out, reason = run_limited([str(built["exe"])], run_dir, timeout, run_env, stdin=fin, stdout=sink, stderr=sink,
                                                  cpu=timeout + 1, address_space=1024 ** 3, cancel=cancel,
                                                  writable=[root], readable=[built["exe"]])
        if reason == "cancelled":
            return done(status="worker_error", error={"type": "Cancelled"})
        if timed_out:
            return done(status="timeout", limit_hit={"kind": "wall_time", "limit": timeout})
        gcda = sorted(root.glob("*.gcda"))
        if not gcda:                                  # killed by a signal before exit: no counters were written
            return done(status="error", error={"type": "Crash" if code and code < 0 else "NoCounts"}, exit_code=code)
        with open(root / "gcov.json", "wb") as out:
            gcode, gtimeout, _ = run_limited([gcov, "--json-format", "--stdout", gcda[0].name], root, 10.0, env, stdout=out, cpu=10,
                                             readable=[built["folder"]])
        try:
            report = json.loads(read_text(root / "gcov.json", 20_000_000))
            mine = next(f for f in report["files"] if os.path.basename(f["file"]) == SOURCE_NAME)
        except (ValueError, KeyError, StopIteration):
            return done(status="worker_error", error={"type": "GcovFailed"})
    per_line = {str(l["line_number"]): l["count"] for l in mine["lines"]}
    functions = {}
    for f in mine["functions"]:
        name = re.sub(r"\(.*$", "", f.get("demangled_name") or f["name"])
        if name != "main":
            functions[name] = functions.get(name, 0) + f["execution_count"]
    # The program finished (its counters were written at exit), whatever exit code it chose: an exit code is the
    # program's own answer (e.g. `return r == 24 ? 0 : 1;` is 1 at other sizes), not a failure of the count.
    return done(status="ok", lines=sum(per_line.values()), calls=sum(functions.values()), per_line=per_line,
                functions=dict(sorted(functions.items())), **({"exit_code": code} if code else {}))


def main():
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("-o", "--output", type=Path, default=Path("trace.json"))
    parser.add_argument("--stdin-file", type=Path)
    parser.add_argument("--timeout", type=float, default=5.0)
    parser.add_argument("--max-events", type=int, default=500)
    args = parser.parse_args()
    result = capture_cpp(args.source.read_text(encoding="utf-8"),
                         args.stdin_file.read_text(encoding="utf-8") if args.stdin_file else "", args.timeout, args.max_events)
    args.output.write_text(json.dumps(result, indent=2, ensure_ascii=True, allow_nan=False), encoding="utf-8")
    print(f"{result['status']}: {len(result['events'])} events -> {args.output}")
    for d in result.get("diagnostics", []):
        print(f"  [{d['severity']}] {d['source']}" + (f" line {d['line']}" if d.get("line") else "") + f": {d['message']}")
    return 0 if result["status"] == "ok" else 1


if __name__ == "__main__":
    raise SystemExit(main())
