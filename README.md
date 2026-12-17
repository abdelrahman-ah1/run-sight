# RunSight

RunSight records a Python or C++ program while it runs and replays that recording in the browser, drawing the state as
memory: frames, variables, heap objects, pointers, and the lists, trees and graphs those pointers make.

Live: **https://runsight.tech**

## What it does

- **Records once, replays anywhere.** A run produces one JSON trace (`codeviz.trace/1.0`): the source, the runtime, the
  limits in force, and a snapshot per step. The browser replays that file. Stepping back never re-runs the program, so it
  cannot undo a file or network effect, and a recording can be reopened, shared or embedded without a server.
- **Draws the state, not only the line.** Stack frames, variables, heap objects and references, plus the structures the
  pointers make: linked lists, arrays, matrices, trees and graphs. When a structure cannot be read from the recording
  with confidence, the panel says so and shows the objects instead of guessing.
- **Share links and embeds.** On the public site a recording can be published as a link (`/s/<id>`) or framed as an
  embed (`/embed/<id>`), with its source and output.
- **Bounded on purpose.** 10,000 events and 20 MiB per trace (2,000 events for C++), and the app says when it stopped at
  a limit rather than presenting a truncated recording as a complete one.

## Stack

React 19 and TypeScript on Vite in the browser; FastAPI behind it. Python is traced with `sys.settrace`; C++ is compiled
with `g++ -g` and traced under `gdb`. The trace format is versioned and written down in `TRACE_FORMAT.md`, and the replay
engine is a pure function of the trace it is given.

## Run it locally

Requirements: Python 3.12, Node 22.12 or newer. For C++ also `g++` and `gdb` (Linux; on Windows use WSL, see
`WSL_SETUP.md`).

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
npm run dev        # http://127.0.0.1:5173
```

You can also trace a Python file from the command line, with no server:

```sh
python3.12 trace_capture.py fixtures/05_alias.py -o alias.trace.json
```

With `bubblewrap` installed every run is sandboxed: no network, no files outside the run, its own processes. Without it
the traced program runs as your own user and can read files and use the network, so record only code you trust.

## Tests

```sh
python -m pytest -q test_trace.py backend/tests     # tracers, API, C++ (needs g++ and gdb)
cd frontend && npx tsc --noEmit && npx vitest run   # types and unit tests
cd frontend && npx playwright test                  # browser tests (Chromium, Firefox, WebKit)
```

`.github/workflows/ci.yml` runs all of that on every push and pull request, plus the C++ step test under two g++ versions
and the JavaScript size and speed budget.

## Documentation

- `docs/ARCHITECTURE.md`: how the parts fit, the safety model, measured performance and the design decisions
- `TRACE_FORMAT.md`: the trace contract between the tracer and the UI
- `CPP_LIMITS.md`: what C++ support covers, and what it does not
- `backend/README.md`: API, limits, error codes, and deploying
- `docs/DEMO.md`: four short demos from a clean checkout
- `docs/EVALUATION.md`: correctness, cross-compiler step agreement, limits, recording and replay cost
- `docs/`: per-milestone reports and walkthroughs; `plan.md`: roadmap; `deploy/`: running it on a server
