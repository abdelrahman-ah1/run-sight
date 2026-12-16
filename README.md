# Code Visualizer

An interactive web app that records the execution of unmodified **Python** or **C++** source and replays it step by step: stack frames, variables, heap objects, references, and data structures (linked lists, arrays, trees, graphs).

Status: Milestones 1 to 7 are done: the tracers and replay interface for Python and C++, design documentation, reproducible demos and a technical evaluation (`docs/EVALUATION.md`). See `plan.md` for the roadmap.

> **Sandbox.** With [bubblewrap](https://github.com/containers/bubblewrap) installed, every run is sandboxed: no network, no files outside the run, its own processes only. Without it (local mode), traced code runs as your OS user and can read files and use the network, so run only trusted programs. To host the app for others, use public mode and the Dockerfile: see [backend/README.md, Deploying](backend/README.md#deploying).

## How it works

```text
React + TypeScript UI  ->  FastAPI backend (127.0.0.1)  ->  Python tracer (sys.settrace)
                                                         ->  C++ tracer (g++ -g, then gdb)
                              |
                    versioned trace JSON (codeviz.trace/1.0)
                              |
                  browser replay engine and visualization
```

Replay happens entirely in the browser from saved snapshots. Stepping back never re-runs your program and cannot undo file or network effects.

The design in four points (the full version, with the reasons and the alternatives considered, is `docs/ARCHITECTURE.md`):

- **Record once, replay anywhere.** The program runs once under a tracer that saves the visible state before every line. Backward steps cost the same as forward ones, and a class, a study or an exported file all see identical steps.
- **One contract for two languages.** The Python tracer (`sys.settrace`) and the C++ tracer (gdb stepping, plus a separate AddressSanitizer run for memory errors) write the same versioned JSON. The viewer understands only that format, so C++ was added without changing replay.
- **Pictures that hold still.** Each object keeps its place between steps (remembered by identity, with hysteresis), so a learner can follow a node while a list is spliced or a tree rebalances.
- **Local and bounded.** The backend listens on 127.0.0.1 only and checks host, origin and a per-session token; every run has time, event, object and output limits, and a run that hits one is still a replayable recording that says which limit ended it.

## What you see while stepping

- **Source** with two markers: ▶ on the line that runs next (a `line` step is recorded *before* its line runs) and a faint → on the line that just ran.
- **What this step did**: a short plain-words list of what changed since the previous step (a variable set, an object created, a field or cell changed, output printed).
- **Structure diagram** with a **frames column** on the left: one box per call, each variable a row. Plain values are written in the row; a reference is a dot with an arrow to the object, so two names sharing one object show two arrows into one box. Hide it with the **Variables** button.
- **Grids**: a 2D array whose rows are all the same width (`list[list[int]]`, `vector<vector<char>>`, `int[3][3]`) is drawn as one grid with row and column numbers; a written cell shows its old value crossed out, and the step's reads and writes are marked on the cell or row. A row that something else also holds keeps the plain view, so the sharing stays visible.
- **Index markers** under array cells for integer variables used as indexes (`i`, `lo`, `hi` ...), including "past the end".
- **Fading ghosts**: an object that dropped out at this step fades out where it was instead of vanishing.
- **Crossed-out old values**: a variable or cell whose value just changed shows its previous value crossed out, for that step only.
- **Hover linking**: pointing at a variable row or an object highlights the object, the rows that refer to it, and the matching source lines.
- **Stepping**: next/previous, **Step over** / **Back over** a call, **Step out** of the current function, breakpoints (click a line number), play with a speed choice, and a timeline with marks for calls, returns and exceptions.
- **Keyboard shortcuts**: arrows to step, Shift + arrows to step over/out, Home/End, Space to play; press **?** for the list.
- **Simple view** hides run-local IDs and side notes and names objects by their variables ("head.next" rather than "o3"). Press it again for full detail; the choice is remembered.
- **Call tree**: every function call as a box with its arguments and result, growing as you step; the calls on the stack are highlighted and a call repeated with the same arguments is dashed, so the wasted work in naive recursion stands out. Click a call to jump to it. It opens first for a function that calls itself.
- **Cost**: what the run cost, counted from the recording: lines run, calls per function, the deepest recursion, the lines that ran most, and a plain-words note when calls repeat work already done. **Counts** in the source shows beside each line how many times it ran before this step, with a heat bar. 
- **Time complexity of main** (in the Cost tab): read from the code, not from a run: the loops that nest, each one's bound in terms of the input size, and the recursion with how fast its argument shrinks, line by line, with the class being the largest. The counts of this recording are shown against it, and a bound that depends on the data is refused with the line instead of guessed. Python and C++. The C++ reader covers loops, nesting, input size and typed STL calls; it refuses recursion and calls to the program's own functions with the line.
- **How the work grows** (in the Cost tab): choose the **scope** (the **entire main**, rerun at each size with that size given to it as input, or a **number in the code**, replaced at each size) and press **Measure growth**. The program runs again at sizes 1, 2, 3, 4, 6, 8 ... in a fast counting mode that records nothing, and the result is a chart, a table and the closest curve (constant, log n, √n, n, n log n, n², n³, exponential with its measured base, or n!). It says when it cannot tell two curves apart or when none fits, and lists every class it tried with how far off each one is. Python and C++ (counted with gcov). It reruns your program, so use it only on programs that are safe to rerun.
- **Start at line** (beside the limits, before you record): record only from the first time a chosen line is about to run. Everything before it runs at full speed, unrecorded, so a long set-up loop no longer uses up the event limit, and the first step shows the state it left. Python and C++.
- **Details tabs**: Heap, Call stack, Call tree, Cost, Watch, **Predict** (guess the next step before you see it, with a running score kept for the whole recording), **Ask** (ask why a value, shared object, error, return or freed node looks this way, with the trace steps that prove it) and Findings (crashes, sanitizer reports, limits).
- **ⓘ notes** keep longer explanations out of the way until asked for; on the first screen, **example cards** (each with a small drawing of its idea) open a recording instantly without the backend.
- **Growth on a log scale**: once the counts span more than a hundredfold the growth chart switches to a log scale, where an exponential is a straight line; **Log scale** switches it back.

## Quick start

Requirements: Python 3.12, Node 22.12 or newer. For C++ also `g++` and `gdb` (Linux verified; on Windows use WSL, see `WSL_SETUP.md`).

```sh
# Backend, from the repository root
python3.12 -m venv .venv
source .venv/bin/activate
pip install -r backend/requirements.txt
python -m uvicorn backend.app:app --host 127.0.0.1 --port 8000
```

```sh
# Frontend, in a second terminal
cd frontend
npm ci
npm run dev        # open http://127.0.0.1:5173
```

Then follow `docs/DEMO.md`: four short demos (aliasing, a linked list with a breakpoint, your own program with a watch, a C++ memory bug), each with what you should see.

## Share links and embeds

On the public site, **Save or share → Create share link** stores a compressed copy of the recording on the server for
30 days by default and gives a full view at `/s/<id>` and an embed address at `/embed/<id>` that any site may frame.
Share and embed pages are not indexed by search engines; the embed page loads no analytics scripts and sets no visitor
cookie. Local runs keep the offline export and hide the action unless `CODEVIZ_SHARE_DIR` is set. The decisions,
limits and API are in `docs/SHARE_LINKS.md` and `backend/README.md`; deploy checks are in `deploy/README.md`.

You can also trace a Python file from the command line without any server:

```sh
python3.12 trace_capture.py fixtures/05_alias.py -o alias.trace.json
```

## Tests

```sh
pip install pytest
python -m pytest -q test_trace.py backend/tests     # tracers, API, C++ (needs g++ and gdb)
cd frontend && npx tsc --noEmit && npx vitest run   # types and unit tests
cd frontend && npx playwright test                  # browser tests in Chromium, Firefox and WebKit (--project=chromium for one)
```

CI (`.github/workflows/ci.yml`) runs all of these on every push and pull request.

## Repository map

| Path | Contents |
|---|---|
| `trace_capture.py`, `worker.py` | Python tracer: launcher/CLI and the `sys.settrace` worker |
| `cpp_trace.py`, `cpp_gdb_worker.py` | C++ tracer: compile, sanitizer run, and gdb stepping worker |
| `backend/` | FastAPI app, example programs, backend tests and C++ test programs |
| `frontend/` | Vite + React 19 + TypeScript replay UI, with unit and browser tests |
| `fixtures/` | Baseline Python programs with hand-written expected results (the tests' oracle, independent of any recording) |
| `evaluate.py` | Reruns the technical evaluation in `docs/EVALUATION.md` and prints its tables |
| `make_examples.py` | Records the viewer's bundled examples into `frontend/public/examples/` (`python3.12 make_examples.py`, add `--cpp` for C++); review the diff before committing |
| `test_trace.py` | Tests for the baseline fixtures and edge scenarios |

## Documentation

- `docs/ARCHITECTURE.md`: how the parts fit, the safety model, measured performance and the design decisions
- `docs/DEMO.md`: four ten-minute demos from a clean checkout, each checked in CI
- `docs/EVALUATION.md`: technical evaluation: correctness, the same C++ steps across compilers, limits, recording and replay cost (rerun with `evaluate.py`)
- `TRACE_FORMAT.md`: trace event semantics and schema rules (the contract between tracer and UI)
- `CPP_LIMITS.md`: what C++ support covers and what it does not
- `backend/README.md`: API, limits and error codes
- `frontend/README.md`: frontend setup and design
- `docs/HAND_CHECKS.md`: the baseline programs and the states to predict by hand
- `WSL_SETUP.md`: running C++ on Windows
- `docs/`: per-milestone test reports and file-by-file walkthroughs (`docs/frontend/` for the M2 to M4 interface, including `PERF_REPORT.md`)
- `plan.md`: roadmap. `agent.md`: guide for coding agents.
- `docs/LAUNCH_PLAN.md`: plan for a public launch: speed targets, hosting at low or no cost, safety, unique features and the four phases
