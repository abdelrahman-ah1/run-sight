# Share links and embeds: Phase 5 plan

Dec 15, 2026, with a review pass on Dec 16. Phase 5.1 recorded the evidence and proposed the decisions below. **The "approved" marks in the table are this document's own record, written by the tool that built the feature, not the owner's words.** D5 (any site may frame the embed) and D6 (storage limits) are still open with him; the code follows D6 as revised in 5.6. Phases 5.2 (the share store and API), 5.3 (Create share link and the `/s/<id>` viewer), 5.4 (the `/embed/<id>` page and embed snippet), 5.5 (policy pages, READMEs and deploy checks) and 5.6 (the review fixes below) are built and tested.

## Decisions (approved Dec 15, 2026)

| # | Decision | Proposed choice | Status |
| --- | --- | --- | --- |
| D1 | Where share links are stored | A Docker volume on the current server, shared by the blue and green copies (`/var/lib/codeviz/shares`). No new service or account. Move to object storage only if traffic or servers grow. | **approved** |
| D2 | How long a share link lasts | 30 days from creation. No renewal. The server deletes expired files when read and in a periodic sweep. Setting: `CODEVIZ_SHARE_DAYS` (default 30). The maker can remove a link early with the delete token returned once at creation (added in 5.6). | **approved** |
| D3 | Who can open a share link | Anyone who has the link. The id is random (128 bits), so links cannot be guessed or listed. No account, password or sign-in. Pages and trace answers carry `noindex`; the trace fetch uses `Cache-Control: private, no-store`. | **approved** |
| D4 | Link and embed addresses | `https://runsight.tech/s/<id>` for the full replay and `https://runsight.tech/embed/<id>` for the embed. The backend serves the app for both paths. The main app build moves from relative `./` assets to root `/` assets; the offline export template keeps its own relative build. | **approved** |
| D5 | How embeds work | `/embed/<id>` is a small replay page: step controls, source, diagram and details tabs. No editor, loader, Save/Export menu, analytics, Clarity or GTM. Any site may frame this page in an `<iframe>`; other pages keep `frame-ancestors 'none'`. The embed page omits `X-Frame-Options` and has a link to the full view. | **approved** |
| D6 | Size and abuse limits | Browser gzips the trace before upload. Largest upload: 5 MiB compressed and 20 MiB unpacked (the replay limit). Total share storage: 512 MiB. Creation: 20 per visitor per hour, 200 per address per hour. **Revised in 5.6:** one visitor may keep 20 MiB of links. Past that the share is refused with `429 visitor_full`, and the refusal carries that visitor's earliest link (its id and creation date); the page shows it as a warning with the date and two buttons, and only the explicit yes deletes exactly that link and stores the new share in the same request. A cancel, a retry or a wrong id deletes nothing. When the whole pool is full, new links get `507 shares_full` and nothing is removed. | **open: the owner has not confirmed either version** |
| D7 | Local mode | Sharing is off unless `CODEVIZ_SHARE_DIR` is set. The public deploy sets it on the shared volume. Local runs keep the offline export and hide the share action unless the setting is present. | **approved** |
| D8 | Privacy and terms | Update `/privacy` and `/terms`: a share link stores the program source, captured values and output on the server for up to 30 days; anyone with the link can read it; links are not indexed; no new cookie is set. Tell people not to share secrets. | **approved** |

Open optional choice, not in the first build: a one-time delete token returned when the link is made, so the maker can remove a link early (D2a). Recommended to add in Phase 5.2 only if the owner wants early deletion without accounts.

## What exists today (evidence)

| Area | Current state | Effect on feature 5 |
| --- | --- | --- |
| Offline export | `frontend/src/session.ts` builds one self-contained HTML file from `session-template.html`. The app reads the trace from the page; no network. | Keep it. A share link is the online version of the same recording. No trace format change. |
| Server storage | Public mode serves the built page and has no share store. `deploy/compose.yaml` runs with a read-only root and mounts only a read-only control folder and the shared `builds` volume. `/privacy` says the server keeps no program or output beyond the cache, build cache and log. | A share store adds a new kind of stored user data; D1, D2 and D8 must be approved first. |
| Request size | `deploy/caddy/Caddyfile` caps every request body at 1 MB. `backend/app.py` caps JSON POST bodies at 300 kB. The largest bundled example is 899,790 bytes raw (15,175 bytes gzipped); all 31 bundled examples fit under 1 MB compressed. Replay files can be up to 20 MiB unpacked. | Share upload needs its own larger stream limit: 5 MiB compressed. Other API limits stay as they are. |
| Framing | Public mode sends `Content-Security-Policy: ... frame-ancestors 'none'` and `X-Frame-Options: DENY` on every answer (`backend/app.py`, `SECURITY_HEADERS`). Tests in `backend/tests/test_public.py` and `test_public_ops.py` check both. | Embedding needs an explicit exception for `/embed/` only. The existing tests for other pages must still pass. |
| URLs and build | `frontend/vite.config.ts` uses `base: './'`; the app opens examples from `/?example=...`. A nested path such as `/s/id` would request `./assets/...` under `/s/`, which breaks. | D4 changes the main build base to `/`; the offline template's nested build stays relative. |
| Page scripts | `frontend/index.html` loads GTM and Microsoft Clarity inline, and the CSP allows their hosts and script hashes. | Embed pages must not load them. Phase 5.4 will build a small embed entry or serve a stripped page with the embed CSP. |
| Export menu | `frontend/src/components/ExportMenu.tsx` lists PNG, PDF, offline HTML, compressed recording and compact recording. It is shown only for a local/run recording, not for an exported file. | "Create share link" fits in this menu. A shared online view also hides the menu. |

## Proposed phases

### Phase 5.1: evidence and decisions (this note)

- Record what the current app and server do (table above).
- Define the API, URL, storage, retention, size, framing and privacy rules.
- Stop here for approval of D1 to D8.
- Checks: none needed; this phase changes only this note.

### Phase 5.2: share store and API (done Dec 15, 2026)

- Added `backend/shares.py`: file store with atomic writes, id checks, gzip and unpacked size checks, expiry, quota and sweep.
- Added `POST /api/shares` and `GET /api/shares/<id>`. The trace is sent gzipped as the request body; the server checks the gzip, the 20 MiB unpacked limit and the basic trace shape (`schema_version` and `events`), then stores it. It does not run the program or expand a pooled recording.
- Creation uses the visitor check and the D6 limits. `/api/shares` has its own request-size path; run and count limits stay in place.
- Added the shared `shares` volume and `CODEVIZ_SHARE_DIR` in `deploy/compose.yaml`, the directory ownership in `Dockerfile`, and a 6 MB Caddy body cap for 5 MiB uploads.
- Updated `backend/README.md`, `deploy/app.env.example`, `/privacy` and `/terms` for share storage, retention and limits. `/api/health` reports `share: {enabled, days}`. Metrics and the run log count share creates/reads without the trace, id or visitor.
- Tests: `backend/tests/test_shares.py` (store rules, upload checks, API round-trip, errors, expiry, quota, hourly limits, logs/metrics, policy text; public cookie/Turnstile case). No UI yet; the existing offline export and run paths are unchanged.
- Final error code for a full store: `507 shares_full`. Extra header error: `415 bad_content_encoding`.

### Phase 5.3: full share link (done Dec 15, 2026)

- Added "Create share link" to Save or share when `/api/health` reports sharing enabled. It gzips the same validated trace text that Export session embeds, posts it to `POST /api/shares`, and shows the link with a Copy link button, the expiry date (UTC) and the share notice: the server keeps the source, captured values and output for 30 days, and anyone with the link can read it.
- Added `frontend/src/share.ts` helpers and the `/s/<id>` viewer in `App.tsx`: it fetches `GET /api/shares/<id>` once, validates with `parseTrace`, and opens the normal replay read-only. The editor, loader, Save/Export menu and editor-change notes are hidden; the header says "Shared recording" and shows the share notice.
- Missing, expired and unreachable links show a clear message. Loading a share link is a GET only and never retries an upload.
- Changed the main app build to root `/` assets (`vite.config.ts`, `brand.ts`, `index.html`, `session-template.ts`), so `/s/<id>` assets load correctly. The offline export template still embeds its brand images and works offline.
- Added the server page route `GET /s/{share_id}` in `backend/app.py`: it serves the app shell without the home intro, changes the title to "RunSight | Shared recording", sets the robots meta to `noindex`, and sends `X-Robots-Tag: noindex`.
- Tests: `frontend/tests/share.test.ts` covers the URL/expiry/notice helpers; `frontend/tests/share.spec.ts` covers creating a link (gzip body and trace), hiding the action when sharing is off, opening `/s/<id>` read-only, missing and expired link messages, and a failed creation that keeps the replay; `backend/tests/test_404_page.py` covers the noindex share shell. Existing session export and public browser tests still pass.

### Phase 5.4: embed page and snippet (done Dec 15, 2026)

- Added `frontend/embed.html`, a minimal shell with no GTM, Clarity, canonical or structured data. It loads the same app entry; the build makes it a second Vite page (`embed.html` in `dist`), and the dev server answers `/embed/<id>` with it.
- `App.tsx` reads both `/s/<id>` and `/embed/<id>` through `sharePath`. In embed mode it hides the page header, Simple view and theme buttons, the share notice, the footer and the Save/Export menu; it shows a small bar with "Shared recording" and an "Open full view" link to `/s/<id>`. Step controls, source, diagram and the Heap, Call stack, Call tree, Cost, Watch, Predict, Ask and Findings tabs stay. The embed does not call `/api/health`.
- The server page route `GET /embed/{share_id}` serves `embed.html` with `X-Robots-Tag: noindex`. Public mode uses `EMBED_SECURITY_HEADERS` for `/embed/` paths only: no `X-Frame-Options` and `frame-ancestors *`, with a CSP that names no analytics host. Every other page and API answer keeps `X-Frame-Options: DENY` and `frame-ancestors 'none'`.
- The share result shows the embed code in a read-only field beside the share link and a "Copy embed code" button. The snippet has an iframe at a fixed height (640) and a link to the full view.
- Tests: `frontend/tests/sharelink.test.ts` covers `sharePath` and `shareEmbedSnippet`; `frontend/tests/share.spec.ts` covers the embed code field and copy, `/embed/<id>` with no analytics requests, no visitor cookie, no overflow at phone width, light/dark themes, stepping and the expired/missing message; `backend/tests/test_404_page.py` covers the embed shell and headers; `backend/tests/test_public_ops.py` checks the framing headers on `/embed/` and other paths (runs in CI with a working sandbox).


### Phase 5.6: fixes from the code review (Dec 16, 2026)

- **Storage failure is no longer fatal.** `ShareStore` is built after the logger, inside a `try/except OSError`: a missing, read-only or wrongly owned share folder now logs one warning and leaves sharing off (`/api/health` answers `share: {enabled: false}`), instead of raising at import and stopping the server.
- **Quota policy (D6, revised).** `backend/shares.py` takes `per_visitor_bytes` (new setting `CODEVIZ_SHARE_VISITOR_MB`, default 20). The server never deletes anything implicitly: past the visitor cap it refuses with `429 visitor_full` and carries that visitor's earliest link (`earliest: {id, created_at}`). The page turns that into a warning naming the date in the same format as the expiry line, with **Delete that link and share** and **Cancel**; only the yes repeats the upload with `X-Codeviz-Confirm-Delete: <id>`, and the server checks that id is still that visitor's earliest before deleting it and storing the new share in one action. A cancel, a retry after the delete, or another visitor's id deletes nothing. A full pool is refused with `507 shares_full`. Which visitor made which link is kept in memory only (it names a browser, and the privacy page says the server does not store that), so after a restart a visitor starts again with an empty cap while the pool check still holds.
- **Delete token.** Creation answers one extra field, `delete_token` (192 bits), and the server keeps only its SHA-256 in `<id>.delete` beside the share. `POST /api/shares/<id>/delete` with `{"token": "..."}` removes the link; a wrong, missing or another link's token answers the same `404 share_not_found` and changes nothing. The token never goes in a URL, so it cannot leak through history, a referrer or analytics; the browser keeps it in local storage and offers a "Delete this link" control on `/s/<id>` and under a freshly made link.
- **The id stays out of logs and error reports.** `backend/ops.py` gains `scrub_share_path` and `route_label`: the unexpected-error handler logs the route template, and `scrub_event` replaces any share id with `<id>` in the URL it reports to Sentry. The existing log test now covers the 500 path as well.
- **Two smaller corrections:** a cut-off gzip stream now answers `422 invalid_trace` instead of `413 too_large`, and the upload reader checks the store's configured limit rather than a module constant.
- Not changed: the embed page, its framing headers and its CSP (D5 is still open), and the trace format.
- Tests: the store rules cover the visitor cap with and without a confirmation, a confirmation naming another visitor's link, a stale confirmation, the full pool, the delete token (right, wrong, missing, another link's, no sidecar) and the cut-off stream; the API tests cover a refused full pool, the cap refusal and its confirmed retry, the oversized upload, and the delete route; the log test covers the 500 path.

### Phase 5.5: policy, deploy checks and handoff (done Dec 15, 2026)

- Updated `/privacy` and `/terms` for share storage, expiry, embed addresses, `noindex`, no new cookie and the warning not to share secrets. `/cookies` stays accurate: `codeviz_visitor` is also given on the first share link, and share/embed pages set no cookie; embed pages load no analytics. The Clarity and Tag Manager sections say that embed pages load neither.
- Updated the READMEs (`README.md`, `backend/README.md`, `frontend/README.md`, `deploy/README.md`) for the `/s/<id>` and `/embed/<id>` routes, headers, shared `shares` volume, expiry sweep and smoke checks.
- Added share and embed checks to `deploy/smoke.py`: the share API answer for an unknown id, the `/s/<id>` and `/embed/<id>` pages with their framing, noindex and no-analytics rules, and (when Turnstile is off) a gzip share creation and read-back. With `--container`, the script also checks that the share folder is writable, that an expired share is removed on read and that the sweep removes expired files. `deploy/README.md` says how the shared volume survives a switch and restart and how to check a real link across them. `backend/tests/test_deploy.py` checks the shared volume in `compose.yaml`.
- Rollout stays behind approval: code and tests only unless the owner asks to commit, push or deploy.

## API contract (proposed for Phase 5.2)

| Request | Answer |
| --- | --- |
| `POST /api/shares` with body = gzip-compressed trace JSON (`Content-Encoding: gzip`, `Content-Type: application/json`) | `201 {"id": "<22 url-safe chars>", "url": "/s/<id>", "embed_url": "/embed/<id>", "expires_at": "<UTC ISO time>", "delete_token": "<43 url-safe chars>"}`. The delete token is shown once, here, and the server keeps only its hash. Errors use the existing `{"error": {"code", "message"}}` shape: `too_large` (413), `invalid_trace` (422), `rate_limited` (429), `visitor_full` (429), `shares_full` (507), `visitor_check` (403 when Turnstile is on). |
| `POST /api/shares/<id>/delete` with JSON `{"token": "<delete token>"}` | `200 {"deleted": true}` and the link is gone. A wrong, missing or another link's token answers `404 {"error": {"code": "share_not_found"}}` and changes nothing, the same answer a link that does not exist gives. |
| `GET /api/shares/<id>` | The stored gzip blob (`Content-Type: application/json`, `Content-Encoding: gzip`, `Cache-Control: private, no-store`, `X-Robots-Tag: noindex`). `404 {"error": {"code": "share_not_found", "message": "This share link does not exist or has expired."}}` for a bad, missing or expired id. No id listing. |

The id uses only URL-safe characters and is checked before any file path is built. Files are written as `shares/<id>.json.gz` under the configured folder. A read checks expiry from the file's timestamp. The sweep deletes files older than the limit and runs at startup and on a timer.

## What this means for the browser

- **Quote the notice before upload.** A share link keeps a copy on the server. The existing offline notice says "Anyone who gets the file can read all of it"; the share notice will say the server keeps it for 30 days and anyone with the link can read it.
- **No new tracking.** Creating a link uses the visitor cookie only for limits. The embed page loads no analytics scripts. Share pages and API answers are `noindex`.
- **No code execution.** The server only checks and stores the JSON text. The browser still parses it with `parseTrace` and renders source and output as text.
- **No trace format change.** Old and new recordings share the same replay path. The existing 20 MiB replay limit and all run limits stay.

## Out of scope for feature 5

- Accounts, editing a shared recording, comments and password-protected links.
- Live updates or live class mode (feature 8 later).
- Comparing two recordings (feature 7 later).
- Object storage, CDN caching of traces, and multiple servers.
- Changes to the Python/C++ recorder or to `codeviz.trace/1.0`.
