# Milestone 4: run your own code (M2 replay, M3 structures and M3.5 export included)

A React + TypeScript interface for the existing `codeviz.trace/1.0` recordings. Replay reads saved state and never runs Python. From M4 it can also ask a local backend to record a program you paste. Opening saved recordings and exported sessions still needs no backend.

## Visualization features (after M6)

These sit on top of M4 below; the trace format is unchanged and everything is read from the saved snapshots.

- **Just ran / runs next.** The source shows ▶ on the line about to run and a faint → on the line that just ran (`Source.tsx`).
- **What this step did.** A plain-words list of the changes between the previous and the current snapshot (`changes.ts`, `WhatChanged.tsx`).
- **Frames column with arrows.** The call stack is drawn inside the structure diagram: one box per frame, current frame at the bottom, variables as rows, references as arrows to the objects (`Frames.tsx`). Each arrow runs in its own lane above the target's name tag. The **Variables** button hides the column.
- **Index markers.** Integer variables used to index an array in the source are drawn under the cell they point at; a value equal to the length is drawn "past the end" (`indexmarks.ts`).
- **Fading ghosts** for objects that dropped out at this step, and **crossed-out old values** for variables and cells that just changed (one step only).
- **Hover linking** between variable rows, objects and source lines (`Structures.tsx`).
- **Step over / back over / step out** next to Next and Previous (`stepping.ts`), and **timeline marks** for calls, returns and exceptions under the slider (`timelinemarks.ts`).
- **Simple view** (top-right button) hides IDs, frame line numbers and side notes, and names objects by their variables in "What this step did". The Keyboard shortcuts button stays visible in it. The choice is stored in the browser.
- **Call tree tab.** Every call as a box with its arguments and result (`calltree.ts`, `CallTree.tsx`). Laid out once for the whole run, so boxes never move; while stepping, calls not made yet are hidden (or faint with **Whole run**), the stack is highlighted, and a call made again with the same arguments is dashed. Clicking a call jumps to its step. It opens by itself for a recording where a function calls itself, unless there are Findings.
- **Cost tab and source counts.** Counted from the recording (`cost.ts`, `Cost.tsx`): lines run, calls per function with how many had different arguments, the deepest recursion, lines run inside each function, the lines that ran most, and a note when calls repeat work already done (worded as conditional: saving them is only valid if the function has no side effects). **Counts** in the Source panel shows how many times each line ran before this step, with a heat bar scaled to the busiest line of the run. A recording that stopped early says its counts cover only the recorded part.
- **Growth estimate** (bottom of the Cost tab, `growth.ts`, `Growth.tsx`). **Scope** picks what the size applies to: *Entire main* reruns the whole program with each size on stdin, which is the default when `readsInput` finds that the source reads its input; *A number in the code* replaces one literal instead. `findSizeLiterals` lists the whole numbers in the source (not in strings or comments), most likely input size first (an argument of a top-level call, such as the 5 in `fib(5)`). **Measure growth** reruns the program through `POST /api/count` with that number replaced by 1, 2, 3, 4, 6, 8 ..., stopping at the first failure, a run over 2.5 s, 24 sizes or 30 s. `fitGrowth` fits every main class to the larger two-thirds of the sizes, constant, log n, √n, n, n log n, n², n³, an exponential with a measured base and n! (fitted in logarithms, since n! passes a double at n = 171), judging them in logarithms; the table under the chart lists each class with the count it predicts at the largest size and how far off that is; it reports a near tie as such, flags sizes that span less than three doublings, and when no curve is within about 15% gives the measured exponent instead.
- **Predict tab.** Off by default. When started, each step asks one question about the next snapshot; answering shows right or wrong, then **Show the step** moves on (`predict.ts`, `Predict.tsx`). The score lasts for the whole recording, also while the details panel is hidden, and resets when another recording loads. Nothing is stored or sent.
- **Details tabs.** Heap, Call stack, Call tree, Watch, Cost, Predict, Ask and Findings. **Ask** answers plain-language questions about the current step from the saved trace alone, with proof steps you can jump to. Picking a tab only selects it; **Hide details** folds the panel away so the diagram gets the room. Reached with Tab, the tabs move with the arrow keys, Home and End.
- **Keyboard shortcuts.** → / ← step, Shift + → / ← step over / back over, Shift + ↑ step out, Home / End, Space play/pause, **?** shows the list (`shortcuts.ts`). Keys are ignored while typing and on the slider. The diagram and the source scroll with the arrow keys when reached with Tab; after a click on them the keys keep stepping.
- **ⓘ notes** (`Info.tsx`) hold the longer explanations; click to open, Escape or a click elsewhere closes. Near the right edge of a phone they open leftwards so they stay on screen.
- **Brand.** The header heads with the RunSight lockup, and the tab icon and the browser's own bar follow the theme the page is showing, including a pick the system does not share (`brand.ts`). The artwork is SVG in `public/brand/`, one file per theme, so the JavaScript carries none of it; an exported session inlines those files, since it may load nothing.
- **Look ("Graphite").** Colour only ever means something: amber (`--signal`) is what runs next and what a step changed (the current line, Next, the timeline position), blue (`--accent`) is a reference (arrows, pointer tags, links) and keyboard focus, rose is a breakpoint or a problem. All colours are tokens at the top of `style.css`, set once for dark and once for light. Fonts are bundled, not fetched: Inter for the interface, Space Grotesk for headings, JetBrains Mono for code and values (`@fontsource-variable/*`). An exported session uses system fonts, since it may load nothing.
- **Wide screens (1600px and up).** The replay uses three columns, source | diagram | details, so Watch, the call stack and the other tabs sit beside the diagram at full height, and the step controls form one bar along the bottom (still first in keyboard order). With details hidden, the tab strip drops under the diagram and the diagram widens. Below 1600px the compact layout applies: controls on top, details under the diagram.
- **Grids** (`matrixSpec` in `structures.ts`). An array of rows of plain values, every row the same width, is drawn as one grid; its rows leave the diagram and stay in the Heap panel. Strict rules, plain view on any doubt: a shared row (a variable `row = grid[1]`, the same row twice), ragged rows, a reference in a cell, a row cut off by the recording limits, or more than 30 × 30 cells. An array that is a grid anywhere in the recording is a grid from its first row (`matrixOf`), so a grid built row by row does not switch views. Changes, old values and access marks are read from each row: `[1][2]` for a cell, `row 1` for a whole row.
- **Findings** are cards: kind and source, the message, the lines the finding names quoted from the program (made, freed, used after free), and **Go to the step on line N** when the recording has a step there.
- **Write code** puts the settings, input and Run in a column beside the editor on screens 1100px and wider; the line **Start at line** names is flagged ⚑ in the editor's margin.
- **Example cards** sit above the editor on the first screen, each with a small drawing of its idea (`ExampleArt.tsx`). They open a recording instantly, no backend needed, and put its code in the editor. The example menu does the same. Code you typed is never replaced: a note offers to copy the recording's program into the editor instead.

## What is new in M4

- **Write code.** A new panel at the top has a code editor (plain textarea with line numbers, no editor library), an example menu (the fixtures, the M3 programs and four new ones), optional program input, an event limit (500, 1000, 2000), a time limit (2, 5, 10 seconds) and **Start at line** (empty: record from the beginning; a number: record only from the first time that line is about to run, sent as `start_line`; the viewer then says where the recording starts, the Cost tab says its counts leave out what ran before, and calls already running at the first step show as `fib(…)` in the call tree, since their arguments were not recorded). **Run and record** (or Ctrl+Enter) sends the code to the local backend and replays the result. The status chip shows "Backend online" or "Backend offline".
- **The backend** is a small FastAPI server in `backend/` (see `backend/README.md`). It runs the existing tracer once and returns the trace. It is for trusted programs on your own computer only.
- **Breakpoints.** Click a line number in the source panel (or focus it and press Enter). Play now stops just before that line runs. **◂ Breakpoint** and **Breakpoint ▸** (shown once a breakpoint stops somewhere) jump between stops. A breakpoint stops at every recorded `line` event on that line, which is a snapshot taken before the line executes. Lines that never ran in this recording are listed instead of silently ignored. Breakpoints stay when you re-run edited code and are cleared when you open a different recording.
- **Watch.** Type a variable or path such as `total`, `head.next.value` or `items[0]` and press Add watch. Each watch shows its value at the current step, says "Changed at this step" when it differs from the previous step, and has Previous change / Next change buttons. Nothing is evaluated: values are read from the saved snapshots, so a watch can never run code. Name lookup follows Python: the current function's variables first, then the module's.
- **Saved recordings still work** with the backend off, and exported session files still open offline. A session file now also has breakpoints and watch, but no editor and no Run.
- **Honest failures.** An uncaught exception, timeout, event limit and unsupported construct all come back as recordings with their real status. A busy backend (HTTP 429), a rejected request, a server error or a missing backend each show a clear message and never replace the recording on screen.
- **Performance** was measured, not assumed: see `docs/frontend/PERF_REPORT.md` (repository root). Stepping stays at one frame in Chrome for 1,806 and 10,000 events, long source files render only the lines that change, and the backend response is built about 12x faster than the framework default and compresses to about 2%.
- The trace format, the tracer and the M3.5 export are unchanged. Only one new development dependency group is needed, and only for Python (`backend/requirements.txt`).

## Run the whole thing (M4)

Terminal 1, from the repository root (details in `backend/README.md`):

```sh
python3.12 -m venv .venv && source .venv/bin/activate     # Windows: .venv\Scripts\activate
pip install -r backend/requirements.txt
python -m uvicorn backend.app:app --host 127.0.0.1 --port 8000
```

Terminal 2:

```sh
cd frontend
npm ci
npm run dev
```

Open http://127.0.0.1:5173 (or http://localhost:5173), pick **Example program, 17 reverse linked list**, press **Run and record**, click the line number `10`, press **Breakpoint ▸** twice, and add the watches `cur.value` and `prev`.

To run all tests: `npm test` (unit), and `npm run test:ui` (Chrome; it starts both servers itself, using `CODEVIZ_PYTHON` to pick the Python that has the backend installed, for example `CODEVIZ_PYTHON=../.venv/bin/python npm run test:ui`).

## What was new in M3.5

- **Save or share → Export session (.html)**, next to the recording name once a trace is loaded (the menu also saves the recording as .json.gz). It downloads one file, for example `12_linked_list_insert.session.html`.
- Double-click that file (or drag it into any modern browser). It replays the recording with no server, no internet and no install. It opens in a "Shared session" view: no example menu, no file picker, no export button. Everything else (stepping, structures, dark mode) works as before.
- The file contains the replay app itself plus the recording: the program source, every captured value and the program output. It contains nothing else, no file paths, no credentials. **Whoever receives the file can read all of it**, so share it only when you are happy to share the code and its output. The app says this next to the button and inside the shared view.
- The file blocks all network access by itself (a Content-Security-Policy with `default-src 'none'`), and the source and output are inserted as text, never as markup.
- `sample-sessions/12_linked_list_insert.session.html` is a ready-made example. Double-click it to see what a recipient sees.
- Share links and embeds came with feature 5; see below.

## What was new in M3

- A **Structures** panel draws linked lists and arrays as boxes and arrows. Tags above a box are the variables that point at it, so aliases are visible (`head, other`).
- Boxes slide when they move, new boxes pop in, and a box that changed since the previous snapshot flashes. Turn on reduced motion in your OS and all of this switches off.
- Each structure keeps its own row, so a list does not jump around while you step. Inserting in the middle slides the later nodes right.
- Empty and single-node lists, cycles (a curved arrow back), two lists that share a tail, nested lists and cut-off arrays (a dashed `...` cell) are all handled.
- Dark and light mode, desktop and phone layout. On a narrow screen the diagram scrolls sideways inside its own panel.
- Five new bundled examples (11 to 15) with their Python in `frontend/programs/`. They are recorded by the repo's own `trace_capture.py` (see `make_examples.py`).
- The trace format and the M1 files are untouched.

## Share links and embeds (feature 5)

- **Create share link.** When `/api/health` reports `share.enabled` (the public deploy; locally only when `CODEVIZ_SHARE_DIR` is set), **Save or share** has **Create share link**. It gzips the same validated trace text that Export session embeds, posts it to `POST /api/shares`, and shows the link at `/s/<id>` with a **Copy link** button, the expiry date (UTC) and the share notice: the server keeps the source, captured values and output for 30 days, and anyone with the link can read it. It also shows the embed code for `/embed/<id>` (an iframe at a fixed height plus a link to the full view) with a **Copy embed code** button.
- **Full share view.** `/s/<id>` fetches `GET /api/shares/<id>` once, checks the trace with `parseTrace` and opens the normal replay read-only. The editor, loader, Save/Export menu and editor-change notes are hidden; the header says "Shared recording" and shows the share notice. Missing, expired and unreachable links show a clear message. Loading a share link is a GET only and never retries an upload.
- **Embed page.** `/embed/<id>` serves the small shell `embed.html` (a second Vite page, same app entry). It hides the header extras, share notice, footer and Save/Export menu, and shows a bar with **Open full view** to `/s/<id>`. It loads no GTM or Clarity scripts and sets no visitor cookie. The server page routes and framing rules are in `backend/README.md`; only `/embed/` may be framed.
- **Build.** Main app assets load from root `/`, so nested paths work. The offline export template keeps its relative build and still works offline. Share and embed pages are `noindex`.
- **Tests:** `tests/share.test.ts` and `tests/sharelink.test.ts` cover the helpers; `tests/share.spec.ts` covers creating a link, the `/s/<id>` view with its errors, the embed code and the `/embed/<id>` page (no analytics requests, no visitor cookie, phone width, themes, stepping).

## Changing the frontend

Work on a branch and open a pull request; CI (`.github/workflows/ci.yml`) runs the type check, the unit tests and the browser tests on every push. To run them yourself first, from this folder:

```sh
npx tsc --noEmit        # types
npx vitest run          # unit tests
npx playwright test     # browser tests in Chromium, Firefox and WebKit (starts the dev server and the backend; see "Checks" below)
```

`docs/frontend/WALKTHROUGH.md` (repository root) explains each file. The bundled recordings in `public/examples/` are written by `make_examples.py`, never by hand.

## Run on your laptop

Install the current Node.js LTS from https://nodejs.org/ if Node is missing. The frontend requires Node 22.12 or later (`engines` in `package.json`). First check:

```sh
node --version
npm --version
```

From the repository root, on Windows PowerShell, macOS or Linux:

```sh
cd frontend
npm ci
npm run dev
```

Open the local URL printed in the terminal, normally http://127.0.0.1:5173. Keep that terminal running. Ctrl+C stops it. Do not double-click `index.html` or anything in `dist/`: Vite must serve the app. Only exported `*.session.html` files are meant to be double-clicked. Installation needs internet once; playback uses local files and bundled assets only.

If scripts are blocked in Windows PowerShell, use `npm.cmd` in place of `npm`, or open Command Prompt. Do not change your machine's security settings just to run this project.

## Try M3.5 first

1. Run `npm run dev`, pick `12 linked list insert`, click **Save or share**, then **Export session (.html)**. Your browser saves the file.
2. Turn off Wi-Fi if you like, then open the saved file straight from your Downloads folder. Click Last: the list is spliced and the tail points back to the head.
3. Open `sample-sessions/12_linked_list_insert.session.html` the same way.
4. Production check: `npm run build` also writes `dist/session-template.html`, the file the export starts from.

## Try M3 first

1. Pick `12 linked list insert` from the example menu, then drag the slider. Watch `new` appear, then `prev.next = new` splice it in between 2 and 4, then the tail point back at the head.
2. Pick `15 alias list nodes` and step to the end. `b` tags one node while `a` tags another; the second row shows a list that joins the first.
3. Pick `14 array mutation`. The outer `grid` list has arrows to the two inner lists.
4. Toggle dark and light mode, and shrink the browser window to phone width.

## First five minutes (from M2)

1. Click **Explore alias example**. The first event is frame entry, not an executed assignment.
2. Click **Next** until the timeline says **Step 4 of 5** and the status line says `Line 3`. It says **Before this line executes**. Both `a` and `b` refer to `o1`, whose only item is `1`.
3. Click **Last**. The same object `o1` now contains `1` and `2`.
4. Click **Previous**. It goes back to the saved `[1]` state without running Python.
5. Pick `03 recursion` or `07 cycle` from the example menu. Reference links jump to a heap object, including self-cycles.
6. Try **Play**, **Pause**, speed changes and the step slider. **Replay** restarts at step 1 after reaching the end. All buttons work with Tab and Enter/Space; the focused slider uses arrow keys.
7. Switch between light and dark mode. The theme follows your system setting until you pick one; your choice is remembered in this browser.

The bundled examples in `public/examples/` are real recordings made by the repository's own tracers with `make_examples.py` (repository root), never hand-edited states. Their embedded runtime (Python, g++ and gdb versions) is displayed as recorded. The menu of examples lives in `src/examples.ts`; a unit test checks it names exactly the files in `public/examples/`.

## Open your own recording

You do not need to rerun Python to explore the built-in recordings. To open a recording of your own program without the backend, make it with the command-line tracer.

In a second terminal, from the repository root (outside `frontend`):

```sh
# macOS/Linux, CPython 3.12 installed:
python3.12 -m unittest -v
python3.12 trace_capture.py fixtures/05_alias.py -o my-alias.trace.json

# Windows, CPython 3.12 installed:
py -3.12 -m unittest -v
py -3.12 trace_capture.py fixtures/05_alias.py -o my-alias.trace.json
```

Use one platform's commands, not both. Choose an unused output filename. The tests should say `OK`; they do not rewrite any committed file. To re-record the bundled examples instead, run `python3.12 make_examples.py` and review the diff before committing. In the browser, **Open trace JSON** and select the resulting JSON. The file stays in the browser; nothing uploads it.

## Checks

From `frontend`:

```sh
npm test
npm run build
npx playwright install chromium firefox webkit
npm run test:ui
```

The last two commands are optional for normal use, required for browser tests. The browser downloads need internet and extra disk space (on Linux, `npx playwright install --with-deps ...` also installs the system libraries Firefox and WebKit need). To test in one browser, add `-- --project=chromium` (or `firefox`, `webkit`). A Linux developer with Chrome installed can run the Chromium project with `CHROME_BIN=/usr/bin/google-chrome npm run test:ui -- --project=chromium`. The normal browser test command starts and stops its own development server.

`npm run build` type-checks and creates `dist/`. To inspect that production build, run `npm run preview`. `node_modules`, `dist`, `test-results` and `playwright-report` are generated, and `.gitignore` keeps them out of commits.

**Speed budget.** After `npm run build`, `node perf/budget.mjs` checks the built page against the limits in `perf/budget.json`: the gzipped JavaScript and CSS the first screen loads, all JavaScript, and, in real Chromium against `vite preview` (`perf/measure.mjs`), the time to open a 10,000-step recording and the 95th-percentile time of a Next click and a slider seek. CI runs it on every push and fails when anything is over, so speed cannot quietly get worse; raise a limit only on purpose, in the change that needs it.

**Code split.** The replay screen (`components/Replay.tsx` and everything it draws) is a separate file: the first screen (examples, editor, run panel) does not need it. `App.tsx` fetches it once the first screen is idle, or at once when a recording arrives first, and every path that shows a recording waits for it, so the replay appears in the same render as before. This took the first screen from 397 KB of JavaScript (126 KB gzipped) to 270 KB (85 KB). The exported session page is still one file: its build inlines the split.

**Click Run to first picture.** `node perf/first-picture.mjs http://127.0.0.1:8000` times, in real Chromium against a public-mode server that serves the built page, how long a new visitor waits from pressing **Run and record** until the first step is painted. `python -m backend.targets_bench` (repository root) starts such a server and runs it along with the other launch targets.

**On a public server.** `src/api.ts` is the one place runs are sent from. It reads `/api/health` (public mode, the Turnstile site key, paused languages), passes Cloudflare's invisible Turnstile check before the first run when the server asks for one (`POST /api/visitor`), and resends a run once when the server says the browser's check has expired. On a public server the run panel says "Server online", says that programs run on the server in a sandbox, links the terms and privacy pages, and shows the server's message for a paused language. `tests/public.spec.ts` checks all of this against a real public backend serving the built page, with Cloudflare faked on both sides, and that the Content-Security-Policy blocks nothing the page needs during a Python run, a C++ run and a growth estimate. It needs `dist/` and a working sandbox, so it runs in CI's Chromium job and is skipped elsewhere.

## What M2 does and does not do

- Shows source, the current event, all captured frames/locals, a text heap inspector and captured stdout/stderr.
- References point to one object ID, so aliases and cycles are preserved. This is not the M3 linked-list/array diagram or animation work.
- A `line` event is before execution. Parent frames show suspended call sites. Exception events may later be caught; returns can be exception unwinding.
- The end uses top-level final output when present, otherwise the last checkpoint, with a warning. Backwards restores checkpoints rather than appending output.
- All seven run statuses, snapshot omissions, opaque values and truncated values remain visible. `complete` does not mean every value was captured.
- Empty recordings, one-event recordings and partial captures are supported. Broken/missing fields or references get a field-specific error; the previous valid recording is kept.
- Reader limits: 20 MiB and 10,000 events. The exact documented schema 1.0 is supported. Future minor versions require a compatibility review rather than silently guessing.
- No editor, tracing API, backend, breakpoints, watch expressions or hosted runner. Those are later milestones. Export exists as of M3.5; share links and embeds as feature 5.

The M1 runner is only for trusted local programs, not a sandbox. Replay cannot undo side effects from the original run. Do not run strangers' source or expose the runner on the internet.

See `docs/frontend/WALKTHROUGH.md` (repository root) for each file, `docs/frontend/TEST_REPORT.md` for actual checks and limitations, and `DEPENDENCIES.md` (this folder) for dependency licenses.
