# Backend (Milestone 4)

A small FastAPI server that runs the existing tracer once and returns the trace JSON. It does no layout and keeps no state. The browser replays the result.

**Two modes.** *Local* (the default) is for one person on their own computer: the server binds to `127.0.0.1`, refuses any request whose Host or Origin is not local, and needs this session's token. *Public* (`CODEVIZ_PUBLIC=1`, see [Deploying](#deploying)) is a server for anyone: every run is sandboxed, visitors are limited, and the server will not start without a working sandbox. Runs are sandboxed in local mode too whenever bubblewrap is installed ([Sandbox](#sandbox)); without it, local runs can read your files and use the network, so run only trusted programs.

## Run it

From the repository root (Python 3.10 or newer; the project baseline is 3.12):

```sh
python3.12 -m venv .venv
source .venv/bin/activate            # Windows: .venv\Scripts\activate
pip install -r backend/requirements.txt
python -m uvicorn backend.app:app --host 127.0.0.1 --port 8000
```

In a second terminal: `cd frontend`, `npm ci`, `npm run dev`, and open http://127.0.0.1:5173. The page shows "Backend online" when it can reach the server. The Vite dev server forwards `/api` to port 8000. To use another port, start Vite with `CODEVIZ_BACKEND_PORT=9000 npm run dev`.

## API

| Request | Answer |
|---|---|
| `GET /api/health` | `{status, public, paused, cpp: {available, unsupported_platform?}, visitor_check, visitor}`: what the page and an uptime check need, and nothing about the machine |
| `GET /api/health/detail` | the full body: `{python, max_concurrent_runs, cpp: {available, gpp, gdb, gcov}, sandbox: {mode, active, tool, nested_namespaces}, cache: {on, entries, bytes, max_bytes, max_hours, hits, misses, waits}, warm_workers}`. Like `/api/metrics`: 404 unless `CODEVIZ_METRICS_TOKEN` is set, then `Authorization: Bearer <token>` |
| `GET /api/examples` | `{examples: [{id, title, source, stdin}]}`, from `fixtures/`, `frontend/programs/`, `backend/examples/` |
| `POST /api/trace` with JSON `{source, stdin?, language?, timeout?, max_events?, start_line?}` | the trace, exactly as `trace_capture.capture()` returns it (`codeviz.trace/1.0`) |
| `POST /api/count` with JSON `{source, stdin?, language?, timeout?, max_lines?}` | one counting run, no recording: `{status, lines, calls, per_line, functions, ms}` (`trace_capture.count()` for Python, `cpp_trace.count_cpp()` for C++ with gcov). Used by the growth estimate, once per input size |
| `POST /api/visitor` with JSON `{token}` | public mode with Turnstile: checks the browser's Turnstile token with Cloudflare and answers `{ok: true}` with the visitor cookie ([Deploying](#deploying)) |
| `POST /api/shares` with a gzip-compressed trace body (`Content-Encoding: gzip`, `Content-Type: application/json`) | feature 5: checks the gzip, unpacked size (20 MiB), basic `codeviz.trace/1.0` shape and quota, stores the trace and answers `201 {id, url, embed_url, expires_at, delete_token}`. Off with 503 `share_disabled` unless `CODEVIZ_SHARE_DIR` is set ([Share links](#share-links)) |
| `POST /api/shares/<id>/delete` with JSON `{token}` | feature 5: removes one share link when `token` is its delete token (`200 {deleted: true}`); a wrong, missing or another link's token answers `404 share_not_found` and changes nothing |
| `GET /api/shares/<id>` | the stored gzip trace (`Content-Encoding: gzip`, `Cache-Control: private, no-store`, `X-Robots-Tag: noindex`); bad, missing and expired ids answer `404 share_not_found` |
| `GET /s/<id>` | public mode: the app shell for a shared recording, titled "Shared recording" and marked `noindex` |
| `GET /embed/<id>` | public mode: the minimal replay shell (`frontend/embed.html`), no analytics scripts, marked `noindex`; only this path may be framed |
| `GET /api/metrics` | with `Authorization: Bearer <CODEVIZ_METRICS_TOKEN>`: counts for monitoring, in Prometheus' text format; 404 when no token is set |
| `GET /terms`, `GET /privacy` | public mode: the terms of use and the privacy page (`backend/pages/`), with the server's real limits and contact address |

Limits: source up to 64 KiB, stdin up to 8 KiB, `timeout` 0.05 to 10 seconds (default for Python 2 up to 2,000 steps and 5 above; for C++ 5 up to 500 steps and 10 above, so a long run stops at its step limit, not its time limit), `max_events` 1 to 10,000 for Python and 1 to 2,000 for C++ (default 500; C++ steps cost about 1 ms each under gdb), `pooled` (answer in the compact form when it is smaller, see [Speed and cancelling](#speed-and-cancelling)), `start_line` 1 to 100000 (default: record from the beginning; with it, recording starts the first time that line is about to run, see `TRACE_FORMAT.md`). A run that fails inside the tracer (`error`, `timeout`, `trace_limit`, `output_limit`, `unsupported`, `worker_error`) still returns HTTP 200: the status is inside the trace and the UI replays whatever was recorded. HTTP errors mean the request never reached the tracer:

| Status | `error.code` | When |
|---|---|---|
| 401 | `bad_token` | Missing or wrong session token (see below) |
| 403 | `bad_host`, `bad_origin`, `visitor_check` | Host is not localhost / 127.0.0.1 / ::1, or the Origin is not an allowed page; in public mode with Turnstile, a browser that has not passed the check (the page passes it and sends the run again) |
| 404 | `share_not_found` | a share link id that is malformed, missing or expired (GET `/api/shares/<id>`) |
| 413 | `too_large` | body over 300 kB (other POSTs) or 5 MiB compressed (share uploads), unpacked share over 20 MiB, or source/stdin over their byte limits |
| 415 | `bad_content_type`, `bad_content_encoding` | POST that is not `application/json`, or a share upload without `Content-Encoding: gzip` |
| 422 | `invalid_request`, `invalid_trace` | missing or out-of-range field; share upload that is not a valid gzip `codeviz.trace/1.0` trace with at most 10,000 events |
| 429 | `busy`, `rate_limited`, `visitor_full` | more than `CODEVIZ_MAX_RUNS` (default 2) runs at once; in public mode also a visitor's or a network address's limits; share creation over its hourly limit, or past a visitor's own storage cap (that answer also carries `earliest: {id, created_at}`, and repeating the upload with `X-Codeviz-Confirm-Delete: <id>` deletes exactly that link and stores the new share) |
| 503 | `language_off`, `sandbox_unavailable`, `share_disabled` | the overload switch pauses this language (`CODEVIZ_PAUSE_FILE`); the sandbox stopped working; sharing is not configured |
| 507 | `shares_full` | the share folder is at its quota, or one upload is larger than the whole quota; stored links stay until they expire |

Allowed Origins are the Vite dev and preview servers on `127.0.0.1` and `localhost` (ports 5173, 4173). Add more with `CODEVIZ_ORIGINS=http://127.0.0.1:3000,...`.

**Session token.** At startup the server makes a random token and writes it to `.codeviz-token` in the repository root (readable only by your user; `CODEVIZ_TOKEN_FILE` changes the path). The backend holds an exclusive lock on that file while it runs (the system releases it if the backend crashes), so only one backend can use a token file: a second one stops at startup with a message telling you to give it its own `CODEVIZ_TOKEN_FILE` (and to start its Vite server with the same variable). The file stays after exit and the next backend replaces its token. A request without the token gets 401, so a web page that reaches port 8000 directly, or another local app on an allowed port, cannot run code. It does not stop programs already running as your user, which can read the file.

**Counting runs** (`/api/count`) use the same checks and the same limit on runs at once. Status is `ok`, `error` (the program raised, crashed or did not compile), `limit` (more than `max_lines` line runs; Python, default 20 million, at most 50 million), `timeout`, `unsupported` or `worker_error`, again in an HTTP 200. A Python line counts each time it starts; a C++ line count is how often its code ran, from the compiler's own counters (a `--coverage` build run natively, read by the gcov matching the g++). A C++ program's own exit code is reported as `exit_code` and does not make the run fail. Output is discarded.

Every trace response carries `Server-Timing: capture;dur=..., encode;dur=...` (`cache;desc=hit` for an answer from the repeat-run cache), and is gzip-compressed when the browser accepts it. With the cache on, answers also carry `X-Codeviz-Cache: hit` or `miss`.

## Share links

Feature 5 stores share links on disk when `CODEVIZ_SHARE_DIR` names a folder (off by default, so local runs keep only the offline export). `deploy/compose.yaml` sets it to the shared `shares` Docker volume. Each share is one gzip trace file named by a random 22-character id (128 bits); the file's timestamp is its creation time.

- **Limits:** the upload is gzip-compressed, at most 5 MiB compressed and 20 MiB unpacked, with the basic `codeviz.trace/1.0` shape (`schema_version` and an `events` list, at most 10,000 events). The browser still validates the whole trace with `parseTrace` before replay.
- **Retention:** `CODEVIZ_SHARE_DAYS` (default 30). Expired files are deleted when read and by a sweep at startup and once an hour. `CODEVIZ_SHARE_QUOTA_MB` (default 512) bounds the folder; when it is full, new links get 507 `shares_full` and the stored links stay. `CODEVIZ_SHARE_VISITOR_MB` (default 20) bounds one visitor's own links; past it, a new link gets 429 `visitor_full` carrying that visitor's earliest link, and the upload only succeeds if it repeats with `X-Codeviz-Confirm-Delete` naming that same id, which deletes exactly it and stores the new share in one action. A cancel, a retry or a wrong id deletes nothing. Nothing is ever deleted implicitly. Which visitor made which link is kept in memory only, so a restart starts every visitor's cap empty while the pool check still holds.
- **Creation limits:** `CODEVIZ_SHARES_PER_VISITOR_HOUR` (default 20) and `CODEVIZ_SHARES_PER_ADDRESS_HOUR` (default 200). In public mode with Turnstile on, the browser must have passed the visitor check; a share creation gets the visitor cookie when Turnstile is off. Reading a share link sets no cookie.
- **Delete token:** creation answers a `delete_token` once, and the server keeps only its SHA-256 in `<id>.delete` beside the share. `POST /api/shares/<id>/delete` with that token removes the link; any other token answers the same 404 as a link that does not exist. The token never goes in a URL.
- **Headers and logs:** the stored trace is sent with `Cache-Control: private, no-store` and `X-Robots-Tag: noindex`. `GET /api/health` reports only `share: {enabled, days}`. Metrics include `codeviz_shares_total{action,outcome}` (create, read, delete), and the run log has one line per create/read/delete without the trace, the id or the visitor. An unhandled error logs the route template and `scrub_event` replaces the id with `<id>` in the URL it reports, so a share id never reaches the log or Sentry.
- **Pages and embeds:** `/s/<id>` serves the app shell, marked `noindex`, with the normal headers: `X-Frame-Options: DENY` and `frame-ancestors 'none'`. `/embed/<id>` serves `frontend/embed.html`, a minimal replay page with no GTM, Clarity or other analytics and no visitor cookie. Public mode uses `EMBED_SECURITY_HEADERS` for `/embed/` paths only: no `X-Frame-Options`, `frame-ancestors *`, and a CSP that names no analytics host. Every other page and API answer keeps `X-Frame-Options: DENY` and `frame-ancestors 'none'`.
- **Deploy:** the container image makes `/var/lib/codeviz/shares` owned by the app user; Docker fills a new `shares` volume from that folder. Both copies mount the same volume, so links survive a blue/green switch, rollback and restart. The sweep runs at startup and once an hour, so a restart removes expired files. Caddy allows bodies up to 6 MB, enough for a 5 MiB gzip share. `deploy/smoke.py` checks the share pages and headers, the API round trip when Turnstile is off, and (with `--container`) the share folder, expiry on read and the sweep.

## Speed and cancelling

- **Repeat-run cache** (`backend/run_cache.py`). The same program with the same input and limits gives the same
  recording, so a repeat of a `/api/trace` or `/api/count` request is answered from memory: a class example opened by
  100 students costs one run. Identical requests that arrive while the first is still running wait for it instead of
  starting their own. Only finished answers are kept (`ok`, `error`, `trace_limit`, `output_limit`, `unsupported`, and
  `/api/count`'s `limit`), never a `timeout` or `worker_error`. Programs that read the clock or random numbers are
  always run: in Python an import of `random`, `time`, `datetime`, `secrets`, `uuid` or `os`, a dynamic import, `exec`
  or `eval`; in C++ a call such as `rand(` or `time(`, or `<random>`, `<chrono>` or `<ctime>`. Answers are kept
  gzip-compressed and sent as they are to browsers (all accept gzip), least recently used dropped first, within
  `CODEVIZ_CACHE_MB` (default 64 in public mode, 0 = off in local mode, where a program may read your own files). The
  cache is in the server's memory, so a restart empties it. A cached answer still counts against a visitor's limits,
  but needs no run slot. Measured on a public server: a 35-step Python run 59 ms the first time, 1.0 ms after; a
  1,806-step run 204 ms, then 1.0 ms; a C++ linked list 431 ms, then 1.3 ms.
- **Warm workers** (`trace_capture.WarmPool`). A Python run used to start a new interpreter in a new sandbox and load
  the worker's imports, about 30 ms of a 46 ms small run. Now `CODEVIZ_WARM_WORKERS` workers (default 2 in public
  mode, 0 locally) for recording and as many for counting are started ahead of time, exactly as a run would start them:
  the same sandbox, their own new temporary folder and session. Each loads its imports and waits on a pipe; a run
  writes its request into that worker's folder and sends "go", then the worker applies its limits and runs as before,
  with `/dev/null` put in place of the pipe so the program reads only the request's input. Every worker serves one run
  and ends, so runs share nothing, and a replacement starts in the background. A worker started under other settings
  (sandbox mode, environment) is thrown away instead of used. Measured on a public server with the cache off: a 35-step
  run went from 48 ms to 14 ms, a 1,806-step run from 202 ms to 164 ms, and a counting run from 33 ms to 8 ms. One
  long-lived thread per pool starts the workers: bwrap's `--die-with-parent` ends a worker when the *thread* that
  started it ends, so workers started from short-lived threads were killed, some in the middle of a run.
- **Lean worker start.** A warm worker saves waiting, not processor time: every run still starts an interpreter, so
  what that costs bounds how many runs a server can take. Two costs are gone. The workers ran as scripts, so Python
  compiled `worker.py` (700 lines) on every run, about 12 ms; the launcher now compiles each worker once per server
  process and a two-line stub runs that compiled form (`trace_capture._compiled`), with the script's own name in
  tracebacks and `sys.argv`. And the workers imported `json`, `ast`, `pathlib` and `collections`, which load `re`,
  `enum`, `functools` and more, about 10 ms; they now use only modules built into the interpreter (`_json`, `_ast`,
  `_collections`, `marshal`) and read their request as `request.marshal`. A program that imports one of those
  modules still can, and pays for it itself. A small run fell from about 56 ms to about 25 ms of processor time, and
  4 cores went from 77 to 140 small runs a second through the server.
- **C++ build cache.** A C++ run compiles the program twice (the traced build and the memory-check build), and the growth
  estimate compiles once per input size. Identical builds are reused: the same source, compiler and flags give the same
  folder (a hash) under the system temporary folder, or `CODEVIZ_BUILD_CACHE`; `CODEVIZ_BUILD_CACHE=off` compiles every
  time. The 64 most recently used builds are kept. Measured: a 5-step program went from 750 ms to about 340 ms on its
  second run, and a growth count from 109 ms to 44 ms. Each run still has its own folder for input, output and the
  recording; a coverage build's counters go there too (`GCOV_PREFIX`), so runs of one build never share counters.
- **Precompiled `<bits/stdc++.h>`.** Contest-style programs include the whole standard library, which took about a
  second to compile for every new program. It is compiled once per compiler and kind of build (traced, memory check,
  counting) into the build cache folder (`pch-*`, about 110 MB each) and used only by programs that include it
  themselves, so what compiles does not change (a test checks the recording is identical). A new program with it went
  from about 2.7 s to about 1.0 s. Public mode makes them in the background at start (`CODEVIZ_WARM=1/0` overrides;
  about 10 s of one processor); otherwise the first program that needs one makes it.
- **Smaller costs per C++ run.** Tool versions are read once per tool instead of every run, the line table read with
  objdump is kept beside a cached build, and finished tools are noticed at once instead of on a 20 ms tick: a repeat run
  of a small program went from about 500 ms to about 375 ms.
- **Statically linked traced build.** gdb spent about 115 ms of every traced run loading and following the shared
  libraries while the program started (the dynamic loader, libc, libstdc++, libm). The traced build is now linked with
  `-static`, so there are none: a 4-step program went from 268 ms to 99 ms (120 ms through a sandboxed public
  server), and the linked-list example from 431 ms to 184 ms through that server. The program's own debug information
  is unchanged, and the libraries' code inside it has none, as before. gdb used to load
  libstdc++'s own printers (which draw strings, vectors, maps...) along with the shared libstdc++; the worker now
  registers them itself, from the folder libstdc++'s auto-load script names. The memory-check build stays dynamic (the
  sanitizers need it). A program that reads memory after freeing it, or an uninitialised array, may show different
  garbage than before: that value was never defined. What remains is mostly gdb itself (about 50 ms to start, the rest
  running the program step by step).
- **Memory check beside the traced build.** The memory-check build used to start only after the traced build had
  finished, so a new program waited for two compiles one after the other. It now starts at once, in parallel (both
  builds write the program's files into the shared build folder by replacing them whole, so neither compiler can read
  a half-written file; a program that does not compile stops the check). The traced build is linked with gold when it
  is installed (about 70 ms faster than the default linker). A new program with `<bits/stdc++.h>` went from about
  960 ms to about 560 ms.
- **The C++ recorder compiled once.** gdb compiled `cpp_gdb_worker.py` (1,700 lines) on every run, about 20 ms. It is
  now compiled once per recorder version and gdb, by gdb's own Python (which may not be the server's), and kept beside
  the builds (`gdb-worker-*.marshal`); gdb runs that, or reads the file as before if compiling failed. The recorder
  also keeps the program's output files open instead of opening them at every step.
- **Compact answers.** With `pooled: true` (the page always asks), a recording is sent in the compact form
  (`node-pool/2` or `/3`, `TRACE_FORMAT.md`) when that is smaller, for both languages; otherwise in the plain form. The
  Python recorder writes the compact form as it runs; a C++ recording is converted after the run (`trace_pool.py`). Over
  51 C++ test programs, 5.9 MB plain became 0.94 MB. A run whose visible state is a few numbers has nothing to share and
  is sent plain. Finding out means rebuilding the plain form (about 10 ms per MB of it), so for Python it is done only
  when the answer is in doubt: a compact text under 64 kB, or a run without heap objects. A larger run with heap objects
  shares them between steps and is sent compact (2 to 6 times smaller in every example); this took 35-50 ms off the
  1,806-step loop. With it, Python runs may record up to 10,000 steps: a 10,000-step run over a 250-node list is 7 MB
  compact (36 MB plain) and opens in the viewer in about 0.7 s.
- **C++ time limit.** Without a `timeout`, C++ gets 5 s up to 500 steps and 10 s above, so a long run stops at its step
  limit, not its time limit (2,000 steps take about 3.5 to 4.5 s under gdb).
- **Cancelling.** When the browser drops a `/api/trace` or `/api/count` request (Cancel, a closed tab, a reload), the
  server notices within about 0.2 s and kills the program's process group: the compiler, gdb, the memory-check run or the
  Python worker. The run slot is free at once instead of at the time limit. (The guard is a plain ASGI middleware for
  this: Starlette's `@app.middleware` wrapper hid the disconnect from the endpoint.)
- **Measuring.** `python -m backend.targets_bench` times each row of the launch plan's Targets table
  (`docs/LAUNCH_PLAN.md`) against a real public-mode server it starts (sandbox on, warm workers and cache as deployed,
  per-visitor limits raised for the bench), from the client side, with input no other run had so the repeat-run cache
  cannot answer. With the page built and Node installed it also times "click Run to first picture" in Chromium
  (`frontend/perf/first-picture.mjs`). `--quick` repeats less; `--json` prints one object.

## Sandbox

Every program a run starts goes through [bubblewrap](https://github.com/containers/bubblewrap) (`sandbox.py`): the
user's program, and the tools that read it (the compiler, gdb, objdump, gcov, the Python worker). Inside:

- **no network** (an empty network namespace)
- **no files but its own run**: read-only system folders (`/usr`, the Python install) and a few `/etc` files the linker
  and compiler read; no home folders, no repository, no token file. Only the run's own folders (and, for a compile, its
  build folder) are writable, plus an empty private `/tmp` capped at 128 MB (`--size`, bubblewrap 0.7 and later;
  without it tmpfs takes half of physical RAM, which two runs writing hard can fill between them and push into swap)
- **its own processes only** (pid namespace, new session, all capabilities dropped); everything dies with the run
- **no namespaces of its own**: with bubblewrap 0.8 or later, `--disable-userns` stops a program from making user
  namespaces, and so the network and mount namespaces that would open more of the kernel to it
- the existing limits stay: CPU time, memory and file size (rlimits), the time limit, and a kill of the whole run

`CODEVIZ_SANDBOX`: `auto` (default: sandbox when bubblewrap works here), `on` (always; runs are refused with
503 `sandbox_unavailable` if it stops working), `off`. `/api/health/detail` reports `sandbox: {mode, active, nested_namespaces}`
(`blocked` when runs cannot make namespaces). A run's environment is a short allowlist (`PATH`, `LANG` and the like), so
it never sees the server's keys. Install with
`sudo apt install bubblewrap`. On Ubuntu 24.04 and later, unprivileged user namespaces are restricted by AppArmor; allow
them with `sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0` (or run as root, as in a container).
`backend/tests/test_sandbox.py` checks that a Python and a C++ program cannot connect out, read a file outside the run,
write outside it, see other processes, make namespaces, fill its `/tmp` past the cap or read the server's secrets, and
that the compiler cannot `#include` a secret file. In the Docker image, the container's seccomp profile
(`deploy/seccomp.json`) is a second wall around the same runs.

## Deploying

For a whole server, follow [deploy/README.md](../deploy/README.md): one Ubuntu server behind Cloudflare, with deploys
that never drop a request, rollback, the overload switch and checks before every switch. It runs the `Dockerfile` at the
repository root, which builds the frontend and serves it from the backend (one address for the page and `/api`), with
g++, gdb and bubblewrap installed, as a non-root user, in public mode. To run the image by hand:

```sh
docker build -t code-visualizer .
docker run -p 8000:8000 --security-opt seccomp=deploy/seccomp.json --security-opt apparmor=unconfined \
           --security-opt systempaths=unconfined --security-opt no-new-privileges --cap-drop ALL \
           --memory 4g --pids-limit 512 --read-only --tmpfs /tmp:size=2g,exec code-visualizer
```

`deploy/seccomp.json` is Docker's default system call list plus the namespace and mount calls bubblewrap needs, and the
other `--security-opt` let it mount a fresh `/proc` for each run (Docker's default AppArmor profile and its masked
`/proc` paths block that). Each run is then in its own sandbox, and the server will not start if it is not.
`--memory` and `--pids-limit` cap the whole server (runs have their own limits, but many at once add up). The image
runs uvicorn under `tini`, which reaps the processes a stopped run leaves behind; without it, they filled the process
limit after about 500 stopped runs. One container serves a few runs at once per processor; for more traffic run more
containers.

**Behind a proxy.** Behind Cloudflare, set `CODEVIZ_CLIENT_IP_HEADER=CF-Connecting-IP` and list the proxy that talks to
the backend in `CODEVIZ_TRUSTED_PROXIES` (default `127.0.0.1,::1`): the visitor's address is read from that header
only on requests from those addresses, so nobody can choose their own address by sending it. Behind another load
balancer, start uvicorn with `--proxy-headers` and set `FORWARDED_ALLOW_IPS` to its address instead. IPv6 visitors are
limited per /64 network, the block one home or phone usually gets.

**Visitors on a shared address.** A whole campus, a lab or a mobile carrier's customers often reach the internet through
one address, so public mode does not treat an address as one person. Each browser gets an anonymous visitor cookie
(`codeviz_visitor`: a random id and its HMAC signature; `Path=/api`, `HttpOnly`, `SameSite=Lax`, and `Secure` over
HTTPS) on its first run (`POST /api/trace` or `/api/count`), not when the browser only reads a page or calls
`/api/health`. The small limits are per visitor;
the address has larger ones, so a class of 30 can press Run together while one address still cannot take the whole
server. A request without a valid cookie (a first visit, a forged one, a client that drops cookies) gets a new id each
time, so the address limits are what bound it. The cookie is signed with `CODEVIZ_SECRET`, random at each start unless
set; give every server behind one address the same value. A page on another site (`CODEVIZ_ORIGINS`) does not send
the cookie, so its visitors are limited by address only.

**The visitor check.** Without it, a script can drop its cookie and get fresh visitor limits on every request. With
`CODEVIZ_TURNSTILE_SITE_KEY` and `CODEVIZ_TURNSTILE_SECRET` set (a Cloudflare Turnstile widget; set both or neither), a
browser gets its cookie only after an invisible Turnstile check: the page asks for a token, `POST /api/visitor` checks it
with Cloudflare (`siteverify`, action `visitor`), and only then sets the cookie, now valid for `CODEVIZ_VISITOR_DAYS`
(7). A run without a valid cookie gets 403 `visitor_check`, and the page passes the check again and resends it once.
Each address may try `CODEVIZ_CHECKS_PER_ADDRESS_MINUTE` (120) checks a minute.

**Running it.** One log line per answer goes to standard error (`CODEVIZ_RUN_LOG`, on in public mode): endpoint,
language, status, cache result and timings, never code, input, output, addresses or cookies. Other settings for a
public server:

| Setting | What it does |
|---|---|
| `CODEVIZ_PAUSE_FILE` | the overload switch: a file whose first line names what is paused (`cpp`, `python` or `all`), with an optional message on the next lines; read again each second (`deploy/pause.sh` writes it) |
| `CODEVIZ_METRICS_TOKEN` | turns on `GET /api/metrics` for whoever sends it as a bearer token: runs by status and language, run time, queue wait, refusals by reason, cache hits, visitor checks |
| `CODEVIZ_SENTRY_DSN` | sends server errors to Sentry (needs `pip install -r backend/requirements-server.txt`, which the image has), scrubbed of request bodies, headers, cookies, addresses, local variables and exception messages; `CODEVIZ_ENVIRONMENT` names the server |
| `CODEVIZ_CONTACT` | the address on the terms and privacy pages (an email address becomes a link) |
| `CODEVIZ_HTTPS` | the site is served over HTTPS (behind Cloudflare, for example): cookies get `Secure` and pages send HSTS |
| `CODEVIZ_CACHE_HOURS` | how long the repeat-run cache keeps an answer (24), as the privacy page says |
| `CODEVIZ_BUILD_CACHE_HOURS` | how long an unused C++ build folder, which holds the program's source, stays (24) |
| `CODEVIZ_SHARE_DIR` | folder for share links; sharing is off when unset. `deploy/compose.yaml` sets `/var/lib/codeviz/shares` on the shared `shares` volume |
| `CODEVIZ_SHARE_DAYS` | how long a share link lasts (30), as the privacy page says |
| `CODEVIZ_SHARE_QUOTA_MB` | total size of stored share files; when it is full new links get 507 `shares_full` (512) |
| `CODEVIZ_SHARE_VISITOR_MB` | how much one visitor's own links may hold before a new link needs that visitor's confirmed earliest link deleted (20) |
| `CODEVIZ_SHARES_PER_VISITOR_HOUR` / `CODEVIZ_SHARES_PER_ADDRESS_HOUR` | share links a browser or a network address may create per hour (20 / 200) |

What public mode (`CODEVIZ_PUBLIC=1`) changes:

| | Local | Public |
|---|---|---|
| Who may call it | localhost pages with the session token | anyone; pages on other sites (another `Origin`) are refused, except those in `CODEVIZ_ORIGINS` |
| Sandbox | when available | required: the server does not start without it |
| Runs at once (`CODEVIZ_MAX_RUNS`) | 2 | the number of processors (at least 2) |
| When all are busy | 429 at once | waits up to `CODEVIZ_QUEUE_SECONDS` (20) for a slot, then 429 |
| Per visitor (one browser) | no limit | `CODEVIZ_RUNS_PER_CLIENT` (2) at once, `CODEVIZ_RUNS_PER_MINUTE` (60); then 429 `busy` / `rate_limited` |
| Per network address | no limit | `CODEVIZ_RUNS_PER_ADDRESS` (32) at once, `CODEVIZ_RUNS_PER_ADDRESS_MINUTE` (600); then 429 `busy` / `rate_limited` |
| Repeat-run cache (`CODEVIZ_CACHE_MB`) | off | 64 MB ([Speed and cancelling](#speed-and-cancelling)) |
| Warm Python workers (`CODEVIZ_WARM_WORKERS`) | 0 | 2 for recording, 2 for counting |
| Frontend | the Vite dev or preview server | `frontend/dist` (or `CODEVIZ_STATIC`) from the same address |
| Visitor check | none | Turnstile when its keys are set |
| Terms and privacy | none | `/terms` and `/privacy` |
| Share links | off unless `CODEVIZ_SHARE_DIR` is set | on when set, on the shared `shares` volume |
| Run log | off | one line per answer (and per share link) |
| Headers | | `nosniff`, `no-referrer`, no framing, `Cross-Origin-Opener-Policy`, a `Permissions-Policy` that turns off camera, microphone and the like, HSTS with `CODEVIZ_HTTPS`, and a Content-Security-Policy: scripts, styles, fonts and connections from the site itself only (plus Cloudflare's Turnstile script and frame when the check is on), no plugins, no `<base>`, no framing by other sites except `/embed/` paths, which allow framing and name no analytics host |

## Tests and measurements

```sh
python -m unittest                                    # all Python tests (M1 + backend)
python -m unittest discover -s backend/tests -t .     # backend only
python backend/bench.py                               # backend timings (see docs/frontend/PERF_REPORT.md)
python -m backend.targets_bench                       # the launch plan's speed targets ("Measuring" above)
python -m backend.load_test http://127.0.0.1:8080     # load test: 9 runs/s for a minute, half C++, then a verdict
```

The load test sends runs at random times at a steady average rate (3x the pilot's peak by default), from 40 visitors on
one address, with 30% repeating an earlier program. It passes when 99% come back ok and 95% take under 1 s (Python) and
3 s (C++). Point it at a server without the Turnstile keys. On Dec 3, 2026, in a 4-core container with the image
deployed as `deploy/` runs it: 552 runs, all ok, p95 0.35 s for Python and 1.30 s for C++. Limited to 2 cores, the
same test failed (21% refused as busy after 20 s in the queue), and 1.5x the peak passed (p95 0.28 s and 2.14 s).
