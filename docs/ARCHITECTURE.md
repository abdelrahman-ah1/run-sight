# Architecture

How Code Visualizer turns a program into something you can step through, and why it is built this way. For the
exact data contract read `TRACE_FORMAT.md`; for what C++ support covers, `CPP_LIMITS.md`. This document explains how
the parts fit and which decisions shaped them. File names are given so every claim can be checked in the code.

## 1. The idea in one picture

```mermaid
flowchart LR
    subgraph Browser
        E["Editor and examples<br/>RunPanel.tsx"] -->|"source, stdin"| P["/api/trace<br/>through the Vite proxy"]
        F["Saved .json or .json.gz<br/>or an exported .html"] --> R
        R["parseTrace.ts<br/>validate once"] --> PB["usePlayback.ts<br/>current step"]
        PB --> S["structures.ts + graphlayout.ts<br/>scene for this step"]
        S --> V["Replay.tsx and components<br/>source, diagram, panels"]
    end
    P --> B["backend/app.py<br/>FastAPI backend"]
    B -->|python| PY["trace_capture.py, worker.py<br/>sys.settrace"]
    B -->|cpp| CC["cpp_trace.py: g++, then gdb with cpp_gdb_worker.py<br/>plus a separate sanitizer run"]
    PY --> T[("trace JSON<br/>codeviz.trace/1.0")]
    CC --> T
    T -->|"one response"| R
```

**Trace once, replay locally.** The program runs exactly once, under a tracer that writes a snapshot of the whole
visible state before each line. The browser then reads those snapshots. Stepping forward, backward or jumping never
runs the program again and never contacts the backend.

Why: stepping back in a live debugger means re-running or reversing execution, which is slow and cannot undo files or
network calls. A recording makes backward steps as cheap as forward ones, makes every view of a step the same each time
(a class, a study or an exported file all see identical states), and keeps the expensive, unsafe part (running code) in
one place. The cost: a recording is bounded (events, objects, output, time), so long programs are captured in part,
and every limit that ends a run is reported (`limit_hit`) rather than hidden.

## 2. The contract between the halves: `codeviz.trace/1.0`

Both tracers write the same JSON shape and the viewer understands only that shape (`TRACE_FORMAT.md`). That one rule
keeps the system decoupled: the C++ tracer was added (M5) without changing how replay works, and either half can be
tested alone with saved files.

- **Events** are `call`, `line`, `return` and `exception`. A `line` event is taken **before** its line runs, like a
  debugger paused on that line; the effect of a line shows in the next event. Every interface feature is built on this
  timing (the ▶ / → markers, "What this step did", breakpoints, prediction).
- **Frames** hold locals; the **heap** holds objects by a run-local id (`o1`, `o2`...). A value is a scalar, a
  `ref` to a heap id, `opaque` (exists but is not shown) or `truncated` (a limit cut it). Two variables that refer to
  one object hold the same id, which is how aliasing and cycles survive into the diagram.
- **Statuses** (`ok`, `error`, `timeout`, `trace_limit`, `output_limit`, `unsupported`, `worker_error`) say how the
  run ended. A failed run is still a recording: the steps up to the failure replay normally.
- **Changes are additive.** Later milestones added optional fields (`accesses`, `diagnostics`, `limit_hit`,
  `orphan`, `unreached_heap`, C++ `storage`/`address`/`freed`). Old recordings still open; the version stays 1.0.

## 3. Recording Python: `trace_capture.py` and `worker.py`

`trace_capture.capture()` writes the request to a temporary folder and starts `worker.py` in a **fresh interpreter**
(`python -I`: no user site-packages, no `PYTHONPATH`), with that folder as working directory, a stripped environment,
its own process group, and Unix limits on memory (256 MiB), file size (16 MiB) and CPU time. It waits for the worker
with a wall-clock timeout, then kills the whole process group.

`worker.py` compiles the source under a synthetic file name and installs `sys.settrace`. Only frames of that file are
recorded, so library internals never appear. For each event the `Encoder` walks the frames and everything reachable
from their locals:

- Each object gets a **stable id for the whole run**. Referenced objects are pinned so Python cannot reuse an id
  for a new object, which would make two objects look like one. This changes garbage collection, which is why the
  number of tracked objects is capped (300).
- Snapshots are bounded (32 frames, depth 16, 40 locals per frame, 40 items per container); cut parts carry an
  explicit `truncated` marker.
- Before running, the source's syntax tree is rewritten (`AccessTransform`) so that subscript and attribute reads
  and writes are logged. That is how the viewer can ring the exact cell a line read or wrote (`accesses`).
- Each event is written as one JSON line as soon as it is taken. A worker killed by the timeout still leaves a
  valid beginning of the run, and the launcher keeps the complete lines.
- For the backend, long runs can be written in a pooled form (each distinct object and frame list written once,
  events refer to them by position, `node-pool/2`), which the viewer expands.

Generators, generator expressions and `async` code are rejected by a syntax-tree check before running; the supported
subset is listed in `TRACE_FORMAT.md`.

## 4. Recording C++: `cpp_trace.py` and `cpp_gdb_worker.py`

1. **Scan** the source text for what cannot be followed (threads, child processes, sockets, inline assembly): the
   run ends as `unsupported` before compiling. This is a text heuristic, not a security filter.
2. **Compile** with `g++ -O0 -g -fno-inline -std=c++17` plus a small prelude that makes stdout unbuffered (so output
   appears at the line that printed it). Compiler errors become Findings with line numbers. The compiled program's
   own line table is read with `objdump` (section 4.1).
3. **Two runs in parallel.** gdb runs the program and `cpp_gdb_worker.py` (Python inside gdb) steps it line by line
   and writes snapshots. At the same time a second build with AddressSanitizer and UndefinedBehaviorSanitizer runs
   natively; its reports (use after free, leaks, overflows) become Findings. gdb shows *what* the program did; the
   sanitizers know *what went wrong*. The program therefore runs twice, which the interface says next to Run.
4. **Heap tracking.** Breakpoints on `operator new`/`delete` and on `malloc`/`calloc`/`free` (when the program's own
   code calls them) record every block's start, size and whether it was freed. That lets the worker draw a freed
   object as freed, read a pointer into an array as an array, and find live blocks nothing points to any more
   (`orphan`, drawn as unreferenced: a leak in progress).
5. **Watchdogs** in `cpp_trace.py`: a wall-clock timeout, an output-size limit, and a no-progress check that
   interrupts a program stuck on one line (`while (true) i++;`) so the stuck line can be reported.

### 4.1 Making C++ steps independent of the toolchain

gdb's `step` decides where a step ends from the compiler's line table as gdb reads it, and that differs between
versions. Two corrections keep the recorded steps the same with g++ 11 to 14 (checked by `test_cpp_steps.py` in CI):

- g++ 13 and later tag calls with a DWARF *discriminator*, and gdb then drops the line-table entry for the rest of the
  caller's line after a call returns. The tracer reads the real table with `objdump --dwarf=decodedline` and stops
  there with a one-off breakpoint on the return address (`ReturnStop`).
- When library code has debug information, gdb steps into it; the worker runs back out and does not record the line
  it returns to as a new step, except at a closing brace, where those stops show objects after their destructors ran.

Structs the C library keeps to itself (`_IO_FILE` behind `FILE*`, types defined only in its debug symbols) are drawn
as closed boxes, so a program looks the same whether or not those symbols are installed.

## 5. The backend: `backend/app.py`

A thin FastAPI app. It receives source code, runs the right tracer once, and returns the trace. It does no layout and
keeps no state between requests.

- **Local mode answers only this machine.** It is started on `127.0.0.1`; every request must be addressed to localhost, name an
  allowed page when it names one (the `Origin` header), and carry a per-session token. The token is random, written at startup to a file only
  your user can read, and added by the Vite proxy; a web page cannot read that file. This is defence against other
  web pages posting code to your computer, not a sandbox.
- **Public mode** (`https://runsight.tech`) runs the same app in Docker behind Caddy and a Cloudflare Tunnel (`deploy/`). Requests pass a Turnstile visitor check, runs go through the sandbox, and per-visitor limits and a repeat-run cache bound the load; `deploy/README.md` and `docs/LAUNCH_PLAN.md` describe the setup.
- **Bounded work.** Source is capped at 64 KiB and stdin at 8 KiB; time and event limits are validated; at most two
  runs happen at once and a third gets HTTP 429 immediately instead of queueing.
- **Failures are recordings.** Tracer statuses come back as HTTP 200 with the status inside the trace. HTTP errors are
  kept for requests that never reached a tracer, and internal errors never send a traceback to the client.
- **Cheap responses.** The trace is encoded once with `json.dumps` (FastAPI's default response path was measured at
  about 12 times slower on a 1,806-event trace) and gzip-compressed (about 2% of its size).
- **Recording from a line** (`start_line` on `POST /api/trace`). Python skips trace events, taking no snapshots, until
  that line's first `line` event; C++ puts a gdb breakpoint on the line and `continue`s to it (the allocation breakpoints
  stay on, so blocks made earlier are known), then steps as usual. Frames already running are set up as if they had
  been recorded, so the recording equals the end of a full one from that step on, except that its first step is a
  `line` step (`backend/tests/test_start_line.py` checks exactly this). One limit: a C++ block that was already lost
  before the line was never seen through a typed pointer, so it is drawn as bytes.
- **Counting runs** (`POST /api/count`, for the growth estimate). The program runs once without recording: Python
  under a small counter (`count_worker.py`, same isolation as the recorder, about 3 million line runs a second), C++
  as a `--coverage` build run natively and read with the matching `gcov`. Only totals per line and per function come
  back. This is the one feature that runs a program many times on purpose, once per input size, which the interface
  says next to the button.
- **Reading the complexity from the code** (`POST /api/complexity`, `backend/complexity.py` and `backend/cpp_complexity.py`). The other half of the
  growth estimate, and the only part that runs nothing: the syntax tree gives each loop's bound in terms of the input
  size, nesting multiplies, a recursive call contributes the depth its argument walks (`n-1` linear, `n/2` log, two
  calls exponential, a call inside a loop over the size factorial), and every statement gets the class of the lines it
  is made of. A bound it cannot express in terms of the size (a loop that runs until a stack is empty, recursion that
  does not move towards its base case) refuses the whole answer with the line, because a wrong class teaches the wrong
  thing. Python is read by `backend/complexity.py`. C++ is read by `backend/cpp_complexity.py`: loops, nesting, input
  size from `cin`, `scanf` or `argv`, and typed STL calls charged from `backend/costs.py`. C++ recursion and calls to
  functions of the program itself are refused with the line.

## 6. The viewer: `frontend/src`

React 19 and TypeScript, built with Vite. There is no state library and no layout library: the data is one immutable
recording plus a step index, and the layout rules are specific enough to this project to be written and tested
directly.

### 6.1 Loading: `parseTrace.ts`

Every recording, from the backend, a file or an exported page, goes through one reader. It accepts only the
documented version, checks every field and reference, and gives a field-specific error for a malformed file while
keeping the previous recording on screen. It enforces the viewer's limits (20 MiB of JSON, 10,000 events), expands
pooled recordings with a bound on the expanded size (a small file cannot unpack into gigabytes), and reads `.json.gz`
with the browser's own decompression, also bounded (`gzip.ts`). After parsing, `shareUnchanged.ts` makes equal parts of
neighbouring events the same object in memory: a 1,806-event recording then takes about 45% of the memory it took
before.

### 6.2 Playback: `usePlayback.ts`, `stepping.ts`, `breakpoints.ts`

Playback is a step index and at most one timer. Every way of moving (Next, the slider, keyboard shortcuts, Step over /
Step out, breakpoints, the timeline marks) only chooses an index. Step over and Step out compare stack depths of saved
snapshots; a breakpoint on line N stops at every recorded `line` event on N, which by the timing rule is just before
that line runs.

### 6.3 From a snapshot to a picture: `structures.ts`, `graphlayout.ts`

`structures.ts` reads one snapshot and builds a **scene**: which objects are linked-list nodes, arrays, trees, graphs
or general objects, which row each structure occupies, where every box goes, and the path of every arrow. It never
changes the recording.

The hard part is **stability**: a learner follows an object by where it is, so it must not jump between steps.

- Each structure keeps its row ("lane") across steps, so scenes are built in order and each carries layout state
  forward. `sceneCache` builds them on demand and in small slices in the background; the costly arrow routing runs
  only for the step actually shown.
- Trees get a tidy-tree layout and graphs a layered (Sugiyama-style) one. `graphlayout.stabilize` then keeps every
  object where it was unless its fresh position is more than half a slot away or it would overlap a neighbour. Position
  is remembered by object id, so identity, not list order, decides where a box goes. This is hysteresis, not a freeze:
  the layout still follows real changes.

### 6.4 Explaining a step

All of these are pure functions of the recording (and the source text), with unit tests:

- `changes.ts`: "What this step did", the difference between the previous and the current snapshot in plain words.
- `indexmarks.ts`: integer variables used to index an array, drawn under the cell they point at.
- `watch.ts`: watches such as `head.next.value` are paths walked through saved frames and heap. Nothing is evaluated.
- `calltree.ts`: the recursion tree. Calls are found from `call` events and stack depth (an activation also closes when
  the stack gets shallower, for C++ one-line functions and exceptions); the layout is computed once for the whole run, so
  a box never moves while stepping, and a call repeated with the same arguments is marked.
- `cost.ts`: what one run cost: how many times each line ran (a `line` event counts once its line has run, so the line
  about to run is not counted yet), and per function its calls, how many had different arguments, its deepest recursion
  and the lines run inside it. It describes one input, not growth.
- `complexity.ts`: what the backend read out of the code (`POST /api/complexity`), ranked on the same ladder as the
  fitted classes, and held against the counts of the recording: a line the code says runs n² times must not have run
  less than one it says runs n times, so the section can say "the recording agrees" instead of asserting a class alone.
- `growth.ts`: the growth estimate. It applies the size to the whole program (the size goes in on stdin) or to a number
  in the source, and fits the work measured at several sizes (counting runs, section 5) to every main class, constant,
  log n, √n, n, n log n, n², n³, a measured exponential and n!, judged on the larger sizes in logarithms; a near tie, a
  narrow range of sizes and a poor fit are each reported as such.
- `predict.ts`: "predict, then reveal" questions generated deterministically, so everyone sees the same question at the
  same step.

### 6.5 Components

`App.tsx` loads recordings and owns the editor draft, breakpoints and watches. `Replay.tsx` lays out one recording:
`Source.tsx`, `Controls.tsx`, `WhatChanged.tsx`, the diagram `Structures.tsx` (with the call stack drawn inside it by
`Frames.tsx`), and the tabs `Memory.tsx` (heap and call stack), `CallTree.tsx`, `Cost.tsx` (with `ComplexityPanel.tsx` and `Growth.tsx`), `Watch.tsx`,
`Predict.tsx` and `Diagnostics.tsx`.

### 6.6 Exporting a session: `session.ts`, `session-template.ts`

An export is one `.html` file: the built app inlined, plus the recording as a JSON data block. It opens offline. A
Content-Security-Policy of `default-src 'none'` blocks every network request, and source and output are inserted as
text, never as markup. Sharing a session shares its code, values and output; the interface says so.

## 7. The safety model

Traced code is untrusted input. Locally, programs are trusted and the backend binds to `127.0.0.1`, checks host, origin
and token, and uses a separate process, resource limits, temporary folder, process-group kill and the C++ scanner. The
public site at `https://runsight.tech` adds the deployment boundary: the app runs in a read-only container with a tight
seccomp profile, each run is wrapped by the sandbox (`backend/sandbox.py`, bubblewrap, no nested namespaces), and runs
need a Turnstile visitor check, per-visitor limits and the repeat-run cache. These contain honest mistakes (endless
loops, huge output, crashes, runaway memory) and raise the cost of abuse; they are not a proof against a hostile
program. `deploy/README.md` and `docs/LAUNCH_PLAN.md` describe the boundary.

## 8. Performance, as measured

Numbers come from `docs/frontend/PERF_REPORT.md` (one CPU core, headless Chrome) and the browser tests; they are
measurements in one environment, not guarantees. `docs/EVALUATION.md` has newer measurements of recording and replay
cost as programs grow, rerun with `evaluate.py`.

| What | Result |
|---|---|
| Record a 1,806-event Python run (backend, tracer + encode) | about 0.4 s |
| Click Run to the first replay frame (same run) | about 1 s |
| Validate and parse that 4.1 MB recording in the page | 47 ms |
| Load and seek a 10,000-event, 4 MB recording (browser test) | under 1 s to load and draw |
| One step (Next to the new snapshot painted) | 33 ms median, the floor of the method (two frames at 60 Hz) |

The tracer is the dominant cost (about 150 microseconds per Python event, growing with the size of the visible heap).
Replay costs grow with the size of one snapshot, not with the length of the recording.

## 9. How it is tested

| Layer | Where | What it guards |
|---|---|---|
| Python tracer | `test_trace.py`, `fixtures/*.expected.json` | States worked out by hand (`docs/HAND_CHECKS.md`), never copied from tracer output |
| C++ tracer | `backend/tests/test_cpp.py`, `cpp_programs/` | Features, failure containment, findings, heap tracking |
| C++ steps | `backend/tests/test_cpp_steps.py` | The same steps with g++ 11, 13 and 14 (CI runs all three) |
| Backend | `backend/tests/test_api.py`, `test_token.py` | Request checks, limits, error codes, the token |
| Viewer logic | `frontend/tests/*.test.ts` (Vitest) | Parsing, layout rules, explanations, watch, prediction, export |
| Viewer in a browser | `frontend/tests/*.spec.ts` (Playwright) | Real rendering: desktop and phone, both themes, arrows landing on their boxes, keyboard use |
| Demos | `frontend/tests/demo.spec.ts`, `make_examples.py --check` | `docs/DEMO.md` step by step, and bundled recordings identical to what the tracer records today |

CI (`.github/workflows/ci.yml`) runs all of it on every push. The bundled example recordings are produced by
`make_examples.py` and checked against the example menu, so the first screen always shows today's tracer output.

## 10. Decisions and the alternatives considered

| Decision | Alternative | Why this one |
|---|---|---|
| Record once, replay in the browser | Drive a live debugger from the page | Backward steps for free, identical replays, code runs in one place; cost: bounded recordings |
| One versioned trace format for both languages | Language-specific viewers | One viewer, tracers testable alone, C++ added without touching replay |
| Python + FastAPI backend (`plan.md` section 5) | A C++ web server | The backend only starts processes and moves JSON; effort went into the C++ tracer instead |
| Line-level tracing | Expression-level tracing | Matches how learners read code and how debuggers step; one line can hold several statements |
| gdb for C++ | Instrumenting the compiler output | Works on unmodified programs with a standard toolchain; costs speed and toolchain-version care (section 4.1) |
| Sanitizer run beside gdb | Detecting memory errors inside gdb | The sanitizers are the reliable detector; gdb shows the steps |
| Own layout code (`structures.ts`, `graphlayout.ts`) | A graph-layout library | Stability by object id and the list/array/tree rules were the requirement, and `plan.md` asks for a measured choice before any heavy dependency; stability is measured as box moves per run (`docs/TEST_REPORT_M6.md`) |
| Plain `<textarea>` editor | CodeMirror or Monaco | Hundreds of kB less; programs are capped at 64 KiB anyway |

## 11. Where to start reading

1. `TRACE_FORMAT.md`, then one small recording such as `frontend/public/examples/05_alias.trace.json`.
2. `worker.py` (`Encoder.snapshot` and `run`) and `trace_capture.py` (`capture`).
3. `frontend/src/parseTrace.ts`, `usePlayback.ts`, then `components/Replay.tsx`.
4. `frontend/src/structures.ts` (`buildScene`, `sceneCache`) with `graphlayout.ts`.
5. `cpp_trace.py` (`capture_cpp`) and `cpp_gdb_worker.py` (`run`, the main stepping loop).
6. `backend/app.py`.

The milestone walkthroughs in `docs/` explain individual files in the order they were written.
