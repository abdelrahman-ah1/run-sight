# Technical evaluation

What this checks: whether recordings are **correct** (they show what the program really did), whether they are the
**same everywhere** (C++ compilers differ), what happens at every **limit**, and what recording and replaying
**cost** as programs grow. It does not measure learning: no study with learners was run.

Every number here comes from a run, not an estimate. Sections 1 to 4 are printed by `python3.12 evaluate.py
--all-programs` (repository root); section 5 by `node perf/measure.mjs` (in `frontend/`, against a production build).
"How to rerun" at the end gives the exact steps.

## Summary

| Question | Result |
|---|---|
| Do Python recordings match states worked out by hand? | Yes: all 11 baseline programs and all 29 tracer tests pass |
| Do C++ recordings have the same steps with every compiler? | All 10 bundled examples: identical with g++ 11, 12, 13 and 14. Test programs: 36 of 36 with g++ 11, 13 and 14; one known g++ 12 difference; one program close to the one-step time budget (section 2) |
| Does every limit end in a usable recording that says which limit? | Yes, for all 6 Python and 5 C++ limits tried; the steps before the limit are kept |
| What does recording cost? | Python: about 20 ms to start plus 15 to 100 µs per step, rising with the size of the visible heap. C++: about 0.15 s to compile and start, plus about 0.5 ms per step |
| Is replay fast enough? | Yes on a normal CPU: every step, jump and seek finished at the measuring method's floor (33 ms) for recordings up to 10,000 steps and 3.9 MB. On a CPU slowed 6 times, the heaviest real recording steps in 74 ms (median) and 149 ms (95th percentile) |

## Environment

- Linux 6.18 (x86-64), 4 CPUs, Python 3.12.3, Node 22.23.5; bubblewrap 0.9.0, sandbox on (sections 1 to 4 rerun on
  Dec 3, 2026, after the speed work in `docs/LAUNCH_PLAN.md` Phase 1).
- g++ 13.3.0 (default) and 11.5.0, 12.4.0, 14.2.0; gdb 15.1 (Ubuntu 24.04 packages).
- Chromium from Playwright 1.65.1, headless, 1280 × 900 window.

One machine only. Times will differ elsewhere; the shape of the results (what grows with what) should not.

## 1. Python: recorded states against hand-written expectations

The expected values in `fixtures/*.expected.json` were worked out by hand from each program
(`docs/HAND_CHECKS.md`), never copied from tracer output, so they are an independent check.

| Program | What is checked (besides the run status) | Result |
|---|---|---|
| 01_scalars | values just before a given line runs; final values | pass |
| 02_loop | a variable's value each time a line runs; final values | pass |
| 03_recursion | recursion: arguments of every call, return values, deepest stack | pass |
| 04_list_mutation | values just before a given line runs; final values | pass |
| 05_alias | two names keep sharing one object through a mutation; final values | pass |
| 06_shallow_copy | a copy is a different object; a shallow copy shares its inner list | pass |
| 07_cycle | an object that refers to itself | pass |
| 08_stdout_input | printed output, with given input | pass |
| 09_exception | the exception, its line and the state when it was raised | pass |
| 10_timeout | a run stopped by the time limit keeps the steps before | pass |
| 16_access_marks | final values | pass |

All Python tracer tests (`test_trace.py`, including edge cases and access marks): 29 of 29 pass.

## 2. C++: the same steps whichever g++ compiles the program

Hand-worked step sequences (`backend/tests/test_cpp_steps.py`), checked against every compiler:
`return n * fact(n - 1);` shows the caller finishing its line after each return, and library calls such as `fopen` do
not repeat a line. Both pass.

| Compiler | Version | Bundled examples with the recorded steps | Test programs with the same steps as the default compiler |
|---|---|---|---|
| g++ (default) | 13.3.0 | 10 of 10 | 36 of 36 |
| g++-11 | 11.5.0 | 10 of 10 | 36 of 36 |
| g++-12 | 12.4.0 | 10 of 10 | 35 of 36 (differs: hash_chain) |
| g++-13 | 13.3.0 | 10 of 10 | 36 of 36 |
| g++-14 | 14.2.0 | 10 of 10 | 36 of 36 |

The two differences, explained:

- **`hash_chain.cpp` with g++ 12** is a real compiler difference: g++ 12 marks part of
  `t->buckets[i] = new Entry{k, v, t->buckets[i]};` as the function's closing line, and the recording shows a return
  and a call that did not happen. It is documented in `CPP_LIMITS.md` and is not new. g++ 12 is not the default
  compiler of any Ubuntu LTS release.
- **`leak_many.cpp`** is not a compiler difference. Its 400 allocations sit on one line, which takes most of the
  1.5 s budget for one step. Before the traced build was linked statically, the outcome varied between runs with the
  *same* compiler (once 3 steps and `ok`, twice 1 step and a timeout, with g++ 13). Now it ends `ok` with 3 steps in
  every run here (six runs with g++ 13 and 14, about 1.2 s of recording each), but a slower machine could still time
  out. The program exists to test that overflow; its test accepts both outcomes on purpose.

## 3. What each limit does to a run

Every limit ends the run with a status and a `limit_hit` that names the limit, and keeps the steps recorded before it,
so the run still replays (`TRACE_FORMAT.md` lists the kinds).

| Language | Limit reached | Status | limit_hit | Steps kept |
|---|---|---|---|---|
| Python | events | trace_limit | {"kind": "events", "limit": 10} | 10 |
| Python | one snapshot's heap (about 1,600 nodes at once) | ok | null | 6,572 |
| Python | stack depth | trace_limit | {"kind": "stack_depth", "limit": 32} | 65 |
| Python | output | output_limit | {"kind": "output_chars", "limit": 100} | 7 |
| Python | time | timeout | {"kind": "wall_time", "limit": 0.4} | 2 |
| Python | memory | error | {"kind": "memory", "limit": 268435456} | 4 |
| C++ | events | trace_limit | {"kind": "events", "limit": 10} | 10 |
| C++ | stack depth | trace_limit | {"kind": "stack_depth", "limit": 32} | 32 |
| C++ | output | output_limit | {"kind": "output_chars", "limit": 8192} | 490 |
| C++ | one line forever | timeout | {"kind": "step_time", "limit": 1.5} | 2 |
| C++ | time | timeout | {"kind": "wall_time", "limit": 1.0} | 1825 |

The snapshot-heap row replaced the old cumulative object cap: a snapshot draws at most 300 heap nodes and reports the
rest as `unreached_heap` (62 objects, 13,424 bytes, in this run) instead of ending the run, so a program with a large
visible state still records and still says what it left out. The programs are the ones in `evaluate.py` (the Python ones
are also in `backend/tests/test_limit_hit.py`). Memory is
reported as an error with the `memory` limit because the 256 MiB allowance is shared by the program and the recorder,
so the recording cannot say which of them needed it. The number of steps kept before a time limit depends on the
machine.

## 4. Recording cost as programs grow

| Program | Size n | Status | Events | Record ms | µs per event | JSON KiB | gzip KiB |
|---|---|---|---|---|---|---|---|
| Python loop | 50 | ok | 105 | 22 | 214 | 25 | 1.2 |
| Python loop | 250 | ok | 505 | 27 | 53 | 123 | 4.4 |
| Python loop | 500 | ok | 1005 | 32 | 32 | 246 | 8.5 |
| Python loop | 990 | ok | 1985 | 50 | 25 | 488 | 16.4 |
| Python linked list (heap grows) | 25 | ok | 159 | 35 | 219 | 251 | 7.3 |
| Python linked list (heap grows) | 100 | ok | 609 | 85 | 140 | 1294 | 32.8 |
| Python linked list (heap grows) | 250 | ok | 1509 | 175 | 116 | 3428 | 81.0 |
| C++ loop (compile, trace, memory check) | 20 | ok | 45 | 195 | 2389 | 13 | 0.9 |
| C++ loop (compile, trace, memory check) | 100 | ok | 205 | 231 | 809 | 56 | 2.2 |
| C++ loop (compile, trace, memory check) | 400 | ok | 805 | 588 | 644 | 222 | 7.1 |

Re-measured on the live-heap branch, like for like: origin/main and the branch, same machine (Python 3.10), same
harness, median of 5 runs each. Every byte figure is identical: N-Queens 8,279,171 bytes in 6,569 steps, linked list
892,342 bytes in 1,509 steps, loop 504,446 bytes in 1,985 steps. Recording time moved from 1,082 to 1,089 ms for
N-Queens (0.6%) and from 149 to 155 ms for the linked list (4%), so the encoder costs a few percent of recording time
on the smaller shape and nothing in bytes. These figures are not comparable with the rows above, which come from another
machine; the C++ rows were not re-measured here because this machine has no gdb.
Python times are the median of 3 runs and include starting the worker process. C++ times are one run of the whole
pipeline; its µs per event divides the gdb part alone (which includes starting gdb) by the events. With the build
cache off, so that every run compiles, the median of 5 C++ runs was 168, 236 and 520 ms for n = 20, 100 and 400 (the
paper's Table IV).

What the table shows:

- **Python** has a fixed cost of about 20 ms (a fresh, sandboxed interpreter for every run; a public server starts
  workers ahead of time, so a visitor does not wait for it). Beyond it, a step costs about 15 µs when the visible state
  is a few numbers (the loop) and about 100 µs when it holds a growing linked list of up to 250 objects: each step
  re-encodes everything visible, so the visible heap, not the number of steps, sets the cost.
- **Size** follows the same rule: the linked list's 1,509 steps take 3.4 MB, because every step stores the whole list.
  Recordings compress very well (to 2 to 4%), and the backend sends them gzip-compressed.
- **C++** pays about 0.15 s before the first step (two compilations in parallel, the traced build and the memory-check
  build, then starting gdb), then about 0.5 ms per step: gdb stops the program at every line, which is far slower than
  Python's in-process tracing. The traced build is linked statically, so gdb has no shared libraries to load.

## 5. Replay in the browser

Production build, `node perf/measure.mjs`, Chromium. "Step" is the time from pressing Next until two animation frames
later (the new snapshot committed and painted), so 33.3 ms is the floor of the method at 60 Hz. Jumps alternate Last
and First, so they include the largest snapshot of the run; seeks set the slider to 40 spread-out positions. The 6×
row slows the page's CPU six times (Chrome's throttling) to imitate a weak laptop.

| Recording | Steps | CPU | Load ms | Step median / 95th / max ms | Jump median ms | Seek median / 95th ms | Long tasks | JS heap MB |
|---|---|---|---|---|---|---|---|---|
| Python loop (section 4, n = 990) | 1,985 | normal | 147 | 33.3 / 33.5 / 34.0 | 33.3 | 33.3 / 33.7 | 0 | 10 |
| Python linked list (n = 250), 3.9 MB | 1,509 | normal | 242 | 33.3 / 34.0 / 34.7 | 33.5 | 33.3 / 33.9 | 0 | 32 |
| C++ loop (n = 400) | 805 | normal | 130 | 33.3 / 33.6 / 35.9 | 33.4 | 33.3 / 33.5 | 0 | 8 |
| Synthetic: 10,000 steps (the replay limit) | 10,000 | normal | 237 | 33.3 / 33.7 / 34.1 | 33.4 | 33.3 / 33.9 | 0 | 34 |
| Synthetic: a 2,500-line source file | 10 | normal | 266 | 33.3 / 33.6 / 37.8 | 33.3 | 33.3 / 33.6 | 0 | 27 |
| Python linked list (n = 250), 3.9 MB | 1,509 | 6× slower | 1,597 | 73.6 / 148.6 / 235.8 | 156.1 | 120.2 / 193.3 | 93 (8.7 s in all) | 33 |

What it shows: at normal speed, the length of a recording does not slow stepping. 10,000 steps behave like 1,000,
because a step reads one snapshot and lays out one scene. On a much slower CPU the heap-heavy recording stays usable
but is visibly slower, and the page has long tasks (93, totalling 8.7 s over the whole measurement). The biggest
snapshot (250 boxes in one list) is where it costs most.

## 6. What this evaluation does not cover

- **Learning.** Whether the tool helps people understand programs was not measured; that needs a study with learners.
- **Other machines.** One Linux machine. Windows (through WSL for C++), macOS and other browsers were not measured.
- **gdb 12** (Ubuntu 22.04). The C++ results above use gdb 15.1. The examples first recorded with gdb 12.1 and g++ 11.4
  have exactly today's steps for 8 of the 10; the other two (`04_binary_tree_insert`, `09_string_and_vector`) differ
  only where the step corrections changed them on purpose. The corrected tracer itself has not been run with gdb 12.
- **Large programs in general.** The cost tables use small programs chosen to grow along one dimension (steps, or heap
  size). Real programs that hit several limits at once were not measured.

## How to rerun

```sh
# Sections 1 to 4, from the repository root (C++ parts need g++ and gdb; extra g++-N versions are used if installed)
python3.12 evaluate.py --all-programs

# Section 5: build, serve the production build, then measure (from frontend/)
npm run build
npx vite preview --host 127.0.0.1 --port 4173 &
node perf/measure.mjs http://127.0.0.1:4173 <recording.json> ...   # no recordings: the two synthetic scenarios
CPU_THROTTLE=6 node perf/measure.mjs http://127.0.0.1:4173 <recording.json>
```

The section 5 recordings are the section 4 programs at the sizes shown, saved with `trace_capture.capture()` and
`cpp_trace.capture_cpp()`.
