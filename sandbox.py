"""Sandbox for every program a run starts: the user's program and the tools that read it (the compiler, gdb, objdump,
gcov, the Python worker). Built on bubblewrap (bwrap), a small setuid-free tool that uses Linux namespaces:

- no network (a fresh, empty network namespace)
- its own process tree (pid namespace) and no way back to the server's session (new session)
- a read-only view of the system folders the tools need (/usr, the Python install), and nothing else of the disk: no home
  folders, no repository, no token file, no /etc beyond the few files the dynamic linker and compilers read
- write access only to the folders of this one run (passed by the caller), plus an empty private /tmp capped at
  SANDBOX_TMP_BYTES (128 MB; without the cap it is half the machine's RAM, which two runs writing hard can fill)
- no new namespaces of its own (bwrap 0.8 or later): without this a program could make a user namespace, and with it
  a network namespace it administers, which opens kernel code (netfilter and more) that has had exploitable bugs

CODEVIZ_SANDBOX picks the mode:
  auto (default)  use bwrap when it is installed and works here, else run unsandboxed (local use)
  on              always sandbox; when bwrap does not work, runs are refused (required for a public server)
  off             never sandbox

Limits on CPU time, memory and file size still come from rlimits (cpp_trace.limiter, the workers); the number of
processes and total memory of the whole server are best capped by the container (see backend/README.md, Deploying)."""
import functools
import os
from pathlib import Path
import shutil
import subprocess
import sys

# System folders mounted read-only. Merged-/usr systems have /bin, /lib... as symlinks into /usr: those are recreated as
# symlinks, real folders are mounted.
SYSTEM_DIRS = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/opt"]
# The only files from /etc: the dynamic linker's cache and config, the compiler alternatives (g++ -> g++-13), the time zone.
ETC_FILES = ["/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d", "/etc/alternatives", "/etc/localtime"]

# The private /tmp inside a run. Without a size it is tmpfs's default, half of physical RAM, and two runs writing hard can
# fill that between them: the pages are shmem, charged to this container and unreclaimable except by swap. A run needs far
# less (a single file is already capped at 32 MB by RLIMIT_FSIZE, and the C++ build cache is its own volume).
SANDBOX_TMP_BYTES = 128 * 1024 * 1024


def mode():
    value = os.environ.get("CODEVIZ_SANDBOX", "auto").strip().lower()
    return value if value in ("auto", "on", "off") else "auto"


def bwrap_path():
    return os.environ.get("CODEVIZ_BWRAP") or shutil.which("bwrap")


def _python_dirs():
    """The Python install the workers run on: the venv, its base install and the real executable's folder."""
    found = {sys.prefix, sys.base_prefix, sys.exec_prefix, sys.base_exec_prefix,
             str(Path(os.path.realpath(sys.executable)).parent.parent)}
    return sorted(d for d in found if d and not any(d == s or d.startswith(s + "/") for s in ("/usr",)))


def _system_args():
    args = []
    for d in SYSTEM_DIRS:
        if os.path.islink(d):
            args += ["--symlink", os.readlink(d), d]
        elif os.path.isdir(d):
            args += ["--ro-bind", d, d]
    for f in ETC_FILES:
        args += ["--ro-bind-try", f, f]
    for d in _python_dirs():
        args += ["--ro-bind-try", d, d]
    extra = os.environ.get("CODEVIZ_GDB_DATA")
    if extra:
        args += ["--ro-bind-try", extra, extra]
    return args


@functools.lru_cache(maxsize=4)
def blocks_namespaces(bwrap):
    """Can this bwrap stop the sandboxed program from making user namespaces of its own (--disable-userns, bwrap 0.8,
    2023)? Older versions still sandbox every run, without this one guard."""
    try:
        out = subprocess.run([bwrap, "--help"], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return False
    return "--disable-userns" in out.stdout + out.stderr


@functools.lru_cache(maxsize=2)
def sizes_tmpfs(bwrap):
    """Can this bwrap cap the size of a tmpfs (--size, bubblewrap 0.7 and later)? Older versions refuse the whole run
    with the option, so it is only passed when the help text lists it."""
    try:
        out = subprocess.run([bwrap, "--help"], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return False
    return "--size" in out.stdout + out.stderr


def command(cmd, writable=(), readable=(), cwd=None):
    """`cmd` wrapped in bwrap. writable: folders this run may change (mounted at the same path, so paths in files and
    environment variables stay valid). readable: extra files or folders it may only read (the worker scripts)."""
    bwrap = bwrap_path()
    args = [bwrap, "--die-with-parent", "--new-session", "--unshare-all", "--cap-drop", "ALL",
            "--hostname", "codeviz", "--proc", "/proc", "--dev", "/dev"]
    if sizes_tmpfs(bwrap):
        args += ["--size", str(SANDBOX_TMP_BYTES)]          # must come right before the --tmpfs it sizes
    args += ["--tmpfs", "/tmp", *_system_args()]
    if blocks_namespaces(bwrap):
        args[2:2] = ["--unshare-user", "--disable-userns"]      # the second needs the first, even with --unshare-all
    tool = os.path.realpath(str(cmd[0])) if os.path.isabs(str(cmd[0])) else None
    if tool and not any(tool.startswith(d + "/") for d in SYSTEM_DIRS):
        args += ["--ro-bind", tool, tool]          # a tool installed elsewhere (CODEVIZ_GDB, CODEVIZ_GPP...)
    for path in readable:
        args += ["--ro-bind", str(path), str(path)]
    for path in writable:
        args += ["--bind", str(path), str(path)]
    if cwd is not None:
        args += ["--chdir", str(cwd)]
    return args + ["--", *map(str, cmd)]


@functools.lru_cache(maxsize=1)
def works():
    """Does bwrap start a sandbox on this machine? (It needs unprivileged user namespaces, or root; containers often
    block them by default.) Checked once, with the same options a run uses."""
    if os.name != "posix" or not bwrap_path():
        return False
    try:
        probe = subprocess.run(command([sys.executable, "-I", "-c", "pass"]), stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return False
    return probe.returncode == 0


def active():
    """Are runs sandboxed right now?"""
    return mode() != "off" and works()


def refused():
    """True when the mode requires a sandbox that cannot run here: runs must not start."""
    return mode() == "on" and not works()


def status():
    bwrap = bwrap_path()
    return {"mode": mode(), "active": active(), "tool": "bubblewrap" if bwrap else None,
            "nested_namespaces": "blocked" if active() and blocks_namespaces(bwrap) else "allowed"}


def wrap(cmd, writable=(), readable=(), cwd=None):
    """`cmd` unchanged when runs are not sandboxed, else wrapped. Raises SandboxUnavailable when the sandbox is required
    but does not work, so nothing ever runs unsandboxed by mistake."""
    if refused():
        raise SandboxUnavailable()
    if not active():
        return list(cmd)
    return command(cmd, writable, readable, cwd)


class SandboxUnavailable(RuntimeError):
    def __init__(self):
        super().__init__("CODEVIZ_SANDBOX=on, but bubblewrap cannot start a sandbox on this machine.")
