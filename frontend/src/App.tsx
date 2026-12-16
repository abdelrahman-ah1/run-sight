import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import type { Trace } from './types';
import { APP_VERSION_SHORT, TRACE_VERSION } from './version';
import { MAX_BYTES, parseTrace } from './parseTrace';
import { nullWordOf } from './replay';
import { RunPanel } from './components/RunPanel';
import type { Language, RunInfo } from './components/RunPanel';
import { SHARE_NOTICE, buildSessionHtml, readEmbeddedSession, sessionFileName } from './session';
import { encodeNodePool } from './nodepool';
import { GZIP_EXT, gunzipText, gzipSupported, gzipText, isGzip } from './gzip';
import { MAX_WATCHES, parseWatch } from './watch';
import { Info } from './components/Info';

// The public home page carries the footer line inside its server-rendered intro section (see HOME_INTRO in
// backend/app.py), so the app only draws its own footer where that section is absent: a saved session file, or a
// development page.
const HAS_INTRO = typeof document !== 'undefined' && !!document.getElementById('intro');
// The intro section carries the page's own <h1> on the public home page, so the app draws its heading as an <h2> there:
// two <h1>s leave a search engine guessing which one names the page.
const APP_HEADING: 'h1' | 'h2' = HAS_INTRO ? 'h2' : 'h1';
import { ExportMenu } from './components/ExportMenu';
import { exportDiagramPng, printDiagram } from './exportdiagram';
import { ExampleArt } from './components/ExampleArt';
import { CARDS, EXAMPLES } from './examples';
import { wantedExample } from './deeplink';
import { LOGO, applyThemeChrome } from './brand';
import { errorText, noteHealth, postGzip } from './api';
import { forgetDeleteToken, recallDeleteToken, rememberDeleteToken, shareAbsoluteUrl, shareDateText, shareEmbedSnippet,
  shareExpiryText, shareLinkNotice, sharePath } from './share';

// Set when this page is an exported session file: the trace is already inside the page.
const embedded = readEmbeddedSession(document);
// Set on /s/<id> and /embed/<id>: the trace is fetched from the server, read-only, with no editor or Save menu.
const SHARE_PATH = !embedded && typeof location !== 'undefined' ? sharePath(location.pathname) : null;
const SHARED_ID = SHARE_PATH?.id ?? null;
// /embed/<id>: a minimal page without the page header, notice or footer, made to sit in another site's iframe.
const EMBED = SHARE_PATH?.embed ?? false;

// The replay screen and everything it draws is most of the code, and the first screen needs none of it: it is a separate
// file, fetched once the first screen is up (or at once when a recording arrives first). Every path that shows a
// recording waits for it before showing, so the replay is on the page in the same render (the scroll below needs it).
// The exported session page is built as one file, with this inlined.
type ReplayModule = typeof import('./components/Replay');
let replayModule: ReplayModule | null = null, replayLoading: Promise<ReplayModule> | null = null;
function loadReplay(): Promise<ReplayModule> {
  replayLoading ??= import('./components/Replay').then((m) => (replayModule = m), (e: unknown) => { replayLoading = null; throw e; });
  return replayLoading;
}
const VIEWER_FAILED = 'Could not load the viewer. Check your connection and reload the page.';

// The editor draft survives a page refresh. It stays in this browser (localStorage), is never
// sent anywhere except to the backend when you press Run, and is not part of exports.
// Stands in for the recording text when it arrived pooled (the parsed trace is kept; plain 1.0 text is rebuilt on save).
const REBUILD_ON_SAVE = '\u0000pooled';
const DRAFT_KEY = 'codeviz.draft.v1';
// Visualization plan D4: "Simple view" hides object IDs and technical side notes for beginners. Remembered in this browser.
const DETAIL_KEY = 'codeviz.detail.v1';
const readSimple = () => { try { return localStorage.getItem(DETAIL_KEY) === 'simple'; } catch { return false; } };
// The theme follows the system setting until the reader picks one; the choice is then remembered in this browser.
const THEME_KEY = 'codeviz.theme.v1';
const systemDark = () => typeof matchMedia !== 'function' || !matchMedia('(prefers-color-scheme: light)').matches;
const storedTheme = (): boolean | null => { try { const t = localStorage.getItem(THEME_KEY); return t === 'dark' ? true : t === 'light' ? false : null; } catch { return null; } };
const STARTERS: Record<Language, string> = {
  python: 'a = [1]\nb = a\nb.append(2)\nprint(a)\n',
  cpp: '#include <iostream>\n\nint main() {\n    int* p = new int(5);\n    int* q = p;\n    *q = 7;\n    std::cout << *p << "\\n";\n    delete p;\n    return 0;\n}\n',
};
// `edited`: the reader changed the code since an example last filled the editor. Opening an example replaces the
// editor's code only when it is not edited, so the reader's own program is never lost.
interface Draft { source: string; stdin: string; language: Language; edited: boolean }
function readDraft(): Draft {
  try {
    const d = JSON.parse(localStorage.getItem(DRAFT_KEY) ?? 'null');
    if (d && typeof d.source === 'string' && typeof d.stdin === 'string') {
      const language: Language = d.language === 'cpp' ? 'cpp' : 'python';
      // Drafts saved before `edited` existed count as edited unless they are the starter program.
      return { source: d.source, stdin: d.stdin, language, edited: typeof d.edited === 'boolean' ? d.edited : d.source !== STARTERS[language] };
    }
  } catch { /* unreadable draft: start fresh */ }
  return { source: STARTERS.python, stdin: '', language: 'python', edited: false };
}

function initial(): { trace: Trace | null; error: string } {
  if (!embedded) return { trace: null, error: '' };
  try { return { trace: parseTrace(embedded), error: '' }; }
  catch (e) { return { trace: null, error: e instanceof Error ? e.message : 'Could not read the embedded session' }; }
}

export function App() {
  const start = useRef(initial()).current;
  const [trace, setTrace] = useState<Trace | null>(start.trace), [name, setName] = useState(embedded ? 'Shared session' : '');
  const [error, setError] = useState(start.error), [notice, setNotice] = useState(''), [dark, setDark] = useState(() => storedTheme() ?? systemDark()), [simple, setSimple] = useState(readSimple), [busy, setBusy] = useState(false);
  const revision = useRef(0), rawText = useRef(''), [loaded, setLoaded] = useState(0);
  // M4 state that outlives one recording: the editor draft, breakpoints and watches.
  const [editorOpen, setEditorOpen] = useState(true), [draft, setDraft] = useState(readDraft), [ranSource, setRanSource] = useState<string | null>(null), [runStats, setRunStats] = useState('');
  const [breakpoints, setBreakpoints] = useState<ReadonlySet<number>>(new Set()), [watches, setWatches] = useState<string[]>([]);
  // A uniform grid that could honestly be drawn as a graph either way: the reader's choice, per structure, for this
  // recording only (structures.ts ambiguousSpec). Empty means every one of them keeps the grid.
  const [graphChoice, setGraphChoice] = useState<Record<string, 'graph'>>({});
  const [serverShare, setServerShare] = useState<{ enabled: boolean; days: number } | null>(null);
  const [shareBusy, setShareBusy] = useState(false), [linkedShare, setLinkedShare] = useState<{ id: string; url: string; embed_url: string; expires_at: string } | null>(null);
  // The delete token is only ever in the browser that made the link: kept for this page, and remembered for /s/<id>.
  const [deleteToken, setDeleteToken] = useState(() => (SHARED_ID ? recallDeleteToken(SHARED_ID) : ''));
  const [deletingShare, setDeletingShare] = useState(false), [shareDeleted, setShareDeleted] = useState(false), [deleteError, setDeleteError] = useState('');
  // A refused share that needs the visitor's yes before their earliest link goes: the trace stays here until they answer.
  const [pendingShare, setPendingShare] = useState<{ blob: Blob; earliestId: string; createdAt: string } | null>(null);
  const [shareError, setShareError] = useState(''), [copied, setCopied] = useState<'' | 'link' | 'embed'>('');
  const [shareLoad, setShareLoad] = useState<'loading' | 'ready' | 'error'>(SHARED_ID ? 'loading' : 'ready'), [shareLoadError, setShareLoadError] = useState('');
  const [, setReplayReady] = useState(replayModule !== null);

  // Fetch the replay screen's code in the background once the first screen is painted; an exported session needs it now.
  useEffect(() => {
    const get = () => void loadReplay().then(() => setReplayReady(true), () => { if (start.trace) setError(VIEWER_FAILED); });
    if (start.trace || typeof window.requestIdleCallback !== 'function') { const t = window.setTimeout(get, start.trace ? 0 : 300); return () => window.clearTimeout(t); }
    const handle = window.requestIdleCallback(get, { timeout: 2000 });
    return () => window.cancelIdleCallback(handle);
  }, [start.trace]);

  // Whether this server can make share links (off in local mode unless CODEVIZ_SHARE_DIR is set).
  useEffect(() => {
    if (embedded || EMBED) return;
    let cancelled = false;
    fetch('/api/health', { signal: AbortSignal.timeout(3000) })
      .then((r) => r.ok ? r.json() : null)
      .then((body) => { if (!cancelled && body) setServerShare(noteHealth(body).share); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // While the reader has not picked a theme, follow the system when it changes (for example at sunset). It is read
  // again once the listener is on, in case the system changed between the first render and this effect.
  useEffect(() => {
    if (storedTheme() !== null || typeof matchMedia !== 'function') return;
    const mq = matchMedia('(prefers-color-scheme: light)'), follow = () => { if (storedTheme() === null) setDark(!mq.matches); };
    mq.addEventListener('change', follow);
    follow();
    return () => mq.removeEventListener('change', follow);
  }, []);
  // The tab icon and the browser's own bar take the theme the page is showing, so they match it even when the reader
  // picked the other one from the system setting.
  useEffect(() => { applyThemeChrome(dark); }, [dark]);
  // A content page opens one recording directly: /?example=05_alias. Once, on the first screen; after that the
  // reader's own clicks decide what is open.
  useEffect(() => {
    if (embedded || SHARED_ID) return;
    const wanted = wantedExample(location.search);
    // Into the editor too: a reader who followed a link from a content page gets the program that made the recording,
    // ready to change and run, instead of a note saying the editor holds a different program.
    if (wanted) void example(wanted, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (embedded || SHARED_ID) return;
    const timer = window.setTimeout(() => { try { localStorage.setItem(DRAFT_KEY, JSON.stringify(draft)); } catch { /* storage full or blocked: draft just won't persist */ } }, 400);
    return () => window.clearTimeout(timer);
  }, [draft]);

  // /s/<id>: fetch the stored trace, validate it with parseTrace, and show it read-only. This is a GET only; loading a
  // shared link never uploads anything.
  useEffect(() => {
    if (!SHARED_ID) return;
    const id = begin();
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch(`/api/shares/${encodeURIComponent(SHARED_ID)}`);
        if (cancelled || id !== revision.current) return;
        if (!response.ok) {
          const message = response.status === 404 ? 'This share link does not exist or has expired.' : await errorText(response);
          if (!cancelled && id === revision.current) { setShareLoad('error'); setShareLoadError(message); setBusy(false); }
          return;
        }
        const text = await response.text();
        if (cancelled || id !== revision.current) return;
        let next: Trace;
        try { next = parseTrace(text); }
        catch (e) { setShareLoad('error'); setShareLoadError(e instanceof Error ? e.message : 'Could not read this recording.'); setBusy(false); return; }
        if (!(await viewerReady(id))) { if (!cancelled && id === revision.current) { setShareLoad('error'); setShareLoadError(VIEWER_FAILED); } return; }
        if (cancelled || id !== revision.current) return;
        rawText.current = text.includes('"encoding":"node-pool/') ? REBUILD_ON_SAVE : text;
        setTrace(next); setName('Shared recording'); setLoaded(id); setRanSource(null); setBreakpoints(new Set()); setRunStats(''); setShareLoad('ready'); setBusy(false);
      } catch {
        if (!cancelled && id === revision.current) { setShareLoad('error'); setShareLoadError('Could not load this share link. Check your connection and try again.'); setBusy(false); }
      }
    })();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Once, right after a new recording is on the page and before it is painted. Nothing above the replay changes height
  // after this render, so there is no need to scroll again later (two late timers used to move the page under the reader).
  useLayoutEffect(() => { if (loaded && !embedded && !SHARED_ID) document.querySelector('.replay-root')?.scrollIntoView({ block: 'start' }); }, [loaded]);
  function begin() { const id = ++revision.current; setBusy(true); setError(''); void loadReplay().catch(() => {}); return id; }
  // Waits for the replay screen's code (usually here long before). False, with the error shown, when it cannot load.
  async function viewerReady(id: number): Promise<boolean> {
    try { await loadReplay(); return true; }
    catch { if (id === revision.current) { setError(VIEWER_FAILED); setBusy(false); } return false; }
  }
  // Parses and validates (parseTrace) before anything is shown, then swaps the recording in. True when it was shown.
  function accept(raw: string, label: string, id: number, fromRun = false): boolean {
    if (id !== revision.current) return false;
    try {
      const t0 = performance.now(), next = parseTrace(raw), ms = performance.now() - t0;
      // A pooled recording is not kept as text (the parsed trace is enough): the plain 1.0 text is rebuilt when someone saves.
      rawText.current = raw.includes('"encoding":"node-pool/') ? REBUILD_ON_SAVE : raw;
      setLinkedShare(null); setShareError(''); setCopied('');
      setTrace(next); setName(label); setLoaded(id); setRanSource(fromRun ? next.source : null);
      // Whatever opened it (a run, an example, a file), the editor folds away and the page scrolls to the replay (the
      // layout effect below), so the replay gets the screen.
      if (!embedded) setEditorOpen(false);
      setRunStats(`${next.events.length.toLocaleString()} events validated in ${Math.max(1, Math.round(ms))} ms`);
      if (!fromRun) setBreakpoints(new Set()); // a different program: old line numbers mean nothing
      return true;
    }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not read trace'); return false; }
    finally { setBusy(false); }
  }
  async function upload(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]; e.target.value = '';
    if (!file) return;
    const id = begin();
    if (file.size > MAX_BYTES) { setError('File is larger than the 20 MiB replay limit.'); setBusy(false); return; }
    try {
      const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
      if (isGzip(head)) {
        let text: string;
        try { text = await gunzipText(new Uint8Array(await file.arrayBuffer()), MAX_BYTES); }
        catch (err) { if (id === revision.current) { setError(err instanceof Error ? err.message : 'Could not open this .gz file.'); setBusy(false); } return; }
        if (await viewerReady(id)) accept(text, file.name, id);
      } else { const text = await file.text(); if (await viewerReady(id)) accept(text, file.name, id); }
    }
    catch { if (id === revision.current) { setError('Could not read this file.'); setBusy(false); } }
  }
  // `intoEditor`: also put the example's program in the editor, so it can be changed and run again. Skipped while the
  // editor holds the reader's own edited code; the note above the replay then offers to copy the program over.
  async function example(file: string, intoEditor = false) {
    if (!file) return;
    const id = begin();
    try {
      const response = await fetch(`${import.meta.env.BASE_URL}examples/${file}.trace.json`);
      if (!response.ok) throw new Error('Missing example');
      const text = await response.text();
      if (!(await viewerReady(id))) return;
      const shown = accept(text, `${file}.trace.json`, id);
      if (shown && intoEditor && !draft.edited) {
        try {
          const source = String(JSON.parse(text).source ?? '');
          if (source) { setDraft((d) => ({ ...d, source, language: file.startsWith('cpp_') ? 'cpp' : 'python', edited: false })); setRanSource(source); }
        } catch { /* the recording still opened */ }
      }
    } catch { if (id === revision.current) { setError('Could not load example. Use npm run dev or import a local JSON file.'); setBusy(false); } }
  }
  // Result of a backend run: same validation path as a file, then scroll the replay into view.
  const runResult = async (raw: string, info: RunInfo) => {
    const id = begin();
    if (!(await viewerReady(id))) return;
    if (accept(raw, 'editor-run', id, true)) setRunStats((s) => `${s}. Backend round trip ${Math.round(info.roundTripMs)} ms`);
  };
  const toggleBreakpoint = useCallback((line: number) => setBreakpoints((current) => { const next = new Set(current); if (!next.delete(line)) next.add(line); return next; }), []);
  const toggleGraphChoice = useCallback((id: string) => setGraphChoice((c) => {
    const next = { ...c }; if (next[id] === 'graph') delete next[id]; else next[id] = 'graph'; return next;
  }), []);
  // Object ids are per run, so a choice made in one recording must not follow the reader into the next one.
  useEffect(() => { setGraphChoice({}); }, [trace]);
  const addWatch = useCallback((text: string): string | null => {
    const parsed = parseWatch(text);
    if (!parsed.ok) return parsed.error;
    if (watches.includes(parsed.path.text)) return `Already watching ${parsed.path.text}`;
    if (watches.length >= MAX_WATCHES) return `Limit of ${MAX_WATCHES} watches reached`;
    setWatches([...watches, parsed.path.text]);
    return null;
  }, [watches]);
  const removeWatch = useCallback((text: string) => setWatches((w) => w.filter((x) => x !== text)), []);

  // Export the diagram itself: a PNG of the whole picture, or a vector PDF page sized to it. Both take the diagram's
  // full size from its viewBox, so a scrolled or zoomed panel exports the whole diagram, not the part in view.
  async function saveDiagram(kind: 'png' | 'pdf') {
    setNotice('');
    if (kind === 'png') {
      const done = await exportDiagramPng(name);
      setNotice(done.ok
        ? `Exported ${done.name}: the whole diagram, ${done.width} by ${done.height} pixels (${done.scale}x), ${(done.bytes / 1048576).toFixed(2)} MiB.`
        : done.reason);
      return;
    }
    const opened = await printDiagram(name);
    setNotice(opened.ok
      ? `Opened a print window: the whole diagram on one page, ${Math.round(opened.page.pageWidth / 72 * 2.54)} by ${Math.round(opened.page.pageHeight / 72 * 2.54)} cm as vector. Choose "Save as PDF" there.`
      : opened.reason);
  }
  // Export: fetch the built viewer template, put the validated trace inside, download one .html file.
  async function exportSession() {
    if (!trace) return;
    setNotice('');
    try {
      const response = await fetch(`${import.meta.env.BASE_URL}session-template.html`);
      if (!response.ok) throw new Error('template');
      const packed = encodeNodePool(trace, JSON.stringify(trace));   // EXPERIMENT: the embedded copy is node-pooled when smaller and verified
      const html = buildSessionHtml(await response.text(), packed.text);
      const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
      const a = document.createElement('a'); a.href = url; a.download = sessionFileName(name); a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice(`Exported ${sessionFileName(name)}. ${SHARE_NOTICE}`);
    } catch { setError('Could not build the session file. Use npm run dev, or npm run build then npm run preview.'); }
  }
  // Saves the exact text that was validated and shown (no re-serialising), gzip-compressed.
  async function saveGz() {
    if (!trace || !rawText.current) return;
    setNotice('');
    try {
      // A recording that arrived pooled (node-pool/2 from Run) is saved as the plain 1.0 shape, so the saved file opens everywhere v1.0 does.
      const plain = rawText.current === REBUILD_ON_SAVE ? JSON.stringify(trace) : rawText.current;
      const blob = await gzipText(plain), fileName = sessionFileName(name).replace(/\.session\.html$/, GZIP_EXT);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = fileName; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice(`Saved ${fileName} (${(blob.size / 1048576).toFixed(2)} MiB, from ${(plain.length / 1048576).toFixed(2)} MiB). ${SHARE_NOTICE}`);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not compress this recording.'); }
  }
  // EXPERIMENT: same recording in node-pool/1 form (each distinct node once). Falls back to the ordinary text if the check fails or it is not smaller.
  async function saveCompact() {
    if (!trace || !rawText.current) return;
    setNotice('');
    try {
      const plainText = rawText.current === REBUILD_ON_SAVE ? JSON.stringify(trace) : rawText.current, plainSize = plainText.length;
      const packed = encodeNodePool(trace, plainText);
      const blob = await gzipText(packed.text), fileName = sessionFileName(name).replace(/\.session\.html$/, '.pooled' + GZIP_EXT);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = fileName; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setNotice(`Saved ${fileName} (${(blob.size / 1048576).toFixed(2)} MiB, from ${(plainSize / 1048576).toFixed(2)} MiB${packed.pooled ? ', node-pool format' : ': ' + packed.reason}). ${SHARE_NOTICE}`);
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not compress this recording.'); }
  }
  const shareNotice = shareLinkNotice(serverShare?.days ?? 30);
  const embedSnippet = linkedShare ? shareEmbedSnippet(shareAbsoluteUrl(linkedShare.embed_url), shareAbsoluteUrl(linkedShare.url)) : '';
  // Feature 5: POST the same node-pooled trace text that Export session embeds, gzip-compressed, then show the link.
  // `confirmId` is the earliest link the visitor agreed to lose; without it this is a plain attempt that deletes nothing.
  async function createShareLink(confirmId = '') {
    if (!trace || shareBusy) return;
    if (!confirmId) { setNotice(''); setLinkedShare(null); setShareError(''); setCopied(''); setPendingShare(null); }
    if (!gzipSupported()) { setShareError('This browser cannot compress the recording for a share link. Use Export session (.html) instead.'); return; }
    setShareBusy(true);
    try {
      const packed = encodeNodePool(trace, JSON.stringify(trace)).text;
      const blob = await gzipText(packed);
      const response = await postGzip('/api/shares', blob, undefined, confirmId ? { 'x-codeviz-confirm-delete': confirmId } : undefined);
      if (response.status === 429) {
        const refusal = await response.clone().json().catch(() => null);
        const earliest = refusal?.error?.earliest;
        if (refusal?.error?.code === 'visitor_full' && earliest && typeof earliest.id === 'string') {
          setPendingShare({ blob, earliestId: earliest.id, createdAt: typeof earliest.created_at === 'string' ? earliest.created_at : '' });
          setShareError('');
          return;
        }
      }
      setPendingShare(null);
      if (!response.ok) { setShareError(await errorText(response)); return; }
      const body = await response.json();
      if (!body || typeof body.id !== 'string' || typeof body.url !== 'string') { setShareError('The server sent an unexpected answer. Try again.'); return; }
      setLinkedShare({ id: body.id, url: body.url, embed_url: typeof body.embed_url === 'string' ? body.embed_url : `/embed/${body.id}`,
        expires_at: typeof body.expires_at === 'string' ? body.expires_at : '' });
      const token = typeof body.delete_token === 'string' ? body.delete_token : '';
      setDeleteToken(token);
      if (token) rememberDeleteToken(body.id, token);
    } catch { setShareError('Could not make a share link. Check your connection and try again.'); }
    finally { setShareBusy(false); }
  }
  // Remove a link this browser made. The token is the whole permission: without it the server answers the same 404
  // it gives a link that does not exist.
  const deletableId = SHARED_ID ?? linkedShare?.id ?? '';
  async function deleteShareLink() {
    if (!deletableId || !deleteToken || deletingShare) return;
    if (!window.confirm('Delete this link? Anyone who has it will stop seeing the recording. This cannot be undone.')) return;
    setDeletingShare(true); setDeleteError('');
    try {
      const response = await fetch(`/api/shares/${encodeURIComponent(deletableId)}/delete`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: deleteToken }) });
      if (!response.ok) {
        setDeleteError(response.status === 404
          ? 'This link is already gone, or this browser no longer holds its delete token.'
          : await errorText(response));
        return;
      }
      forgetDeleteToken(deletableId);
      setDeleteToken(''); setShareDeleted(true); setLinkedShare(null);
    } catch { setDeleteError('Could not delete the link. Check your connection and try again.'); }
    finally { setDeletingShare(false); }
  }
  const deleteControl = deleteToken && deletableId && !shareDeleted
    ? <button type="button" className="link-button" data-testid="share-delete" disabled={deletingShare}
        title="Removes the recording from the server for everyone who has the link"
        onClick={() => void deleteShareLink()}>{deletingShare ? 'Deleting...' : 'Delete this link'}</button>
    : null;
  async function copyShare(kind: 'link' | 'embed') {
    if (!linkedShare) return;
    const text = kind === 'link' ? shareAbsoluteUrl(linkedShare.url) : embedSnippet;
    try { await navigator.clipboard.writeText(text); setShareError(''); setCopied(kind); }
    catch { setCopied(''); setShareError(kind === 'link' ? 'Could not copy the link. Select the link and copy it.' : 'Could not copy the embed code. Select the code and copy it.'); }
  }
  const toggleTheme = () => { const next = !dark; setDark(next); try { localStorage.setItem(THEME_KEY, next ? 'dark' : 'light'); } catch { /* not remembered: fine */ } };
  const toggleSimple = () => { const next = !simple; setSimple(next); try { localStorage.setItem(DETAIL_KEY, next ? 'simple' : 'full'); } catch { /* not remembered: fine */ } };
  const Replay = replayModule?.Replay;
  const stale = !embedded && !SHARED_ID && trace && ranSource !== null && ranSource !== draft.source;
  // The recording did not come from the editor (a file, or an example opened while the editor held the reader's code).
  const differs = !embedded && !SHARED_ID && trace && ranSource === null && draft.source !== trace.source;
  const copyToEditor = () => {
    if (!trace) return;
    setDraft((d) => ({ ...d, source: trace.source, language: nullWordOf(trace) === 'null' ? 'cpp' : 'python', edited: false }));
    setRanSource(trace.source);
  };
  return <main data-theme={dark ? 'dark' : 'light'} data-detail={simple ? 'simple' : 'full'} data-loaded={trace ? '' : undefined}><div className="app-shell">
    {EMBED ? <div className="embed-bar" data-testid="embed-bar">
      <span className="embed-brand">
        <img className="embed-brand-logo" src={dark ? LOGO.dark : LOGO.light} alt="RunSight" width={320} height={80}
          data-testid="embed-brand-logo"/>
        <span className="brand-note">Shared recording</span>
      </span>
      <a href={`/s/${encodeURIComponent(SHARED_ID ?? '')}`} data-testid="full-view-link">Open full view</a>
    </div> : <header>
      <div>
        <p className="brand"><img className="brand-logo" src={dark ? LOGO.dark : LOGO.light} alt="RunSight" width={320} height={80} data-brand-variant={dark ? 'dark' : 'light'}/>
          {embedded ? <span className="brand-note">Shared session</span> : SHARED_ID ? <span className="brand-note">Shared recording</span> : null}</p>
        <APP_HEADING className={HAS_INTRO ? 'app-title' : undefined}>See what your code does to memory, one line at a time.</APP_HEADING>
        <p className="subtitle">{SHARED_ID
          ? 'A shared recording. It replays in your browser and never runs code.'
          : embedded
            ? 'An exported recording. It replays offline and never runs code.'
            : 'Run a Python or C++ program once, then step through it forwards and backwards, with every variable, object and pointer drawn where it lives. Replaying never runs your code again.'}</p>
      </div>
      <div className="header-buttons">
        <button onClick={toggleSimple} aria-pressed={simple} data-testid="toggle-simple" title="Simple view hides object IDs and technical notes">
          Simple view</button>
        <button onClick={toggleTheme}>{dark ? 'Light mode' : 'Dark mode'}</button>
      </div>
    </header>}
    {!trace && !SHARED_ID && <section className="welcome" aria-labelledby="welcome-title"><div className="welcome-head"><h2 id="welcome-title">Start from an example</h2>
      <p>Each one opens instantly, no backend needed, and puts its code in the editor so you can change it and run it again.</p></div>
      <div className="example-cards">{CARDS.map((c) => <button type="button" key={c.file} className="example-card" aria-label={c.label} onClick={() => void example(c.file, !embedded)}>
        <ExampleArt file={c.file}/><b>{c.title}</b><span className="card-what">{c.what}</span>
        <span className="card-lang">{c.file.startsWith('cpp_') ? 'C++' : 'Python'}</span></button>)}</div>
      {!embedded && <p className="hint">Or write your own program below and press Run and record.</p>}</section>}
    {!embedded && !SHARED_ID && <RunPanel collapsed={!!trace && !editorOpen} onToggleCollapsed={trace ? () => setEditorOpen((o) => !o) : undefined}
      source={draft.source} stdin={draft.stdin}
      onSource={(source) => setDraft((d) => ({ ...d, source, edited: true }))} onStdin={(stdin) => setDraft((d) => ({ ...d, stdin }))}
      language={draft.language}
      onLanguage={(language) => setDraft((d) => ({ ...d, language, source: d.source.trim() === '' || d.source === STARTERS[d.language] ? STARTERS[language] : d.source }))}
      onResult={runResult}/>}
    {!embedded && !SHARED_ID && <section className="loader" aria-label="Load recording">
      <label className="file-label">Open trace JSON<input type="file" accept=".json,.gz,application/json,application/gzip" onChange={upload}/></label>
      <label className="example-label">Or explore a fixture<select aria-label="Example trace" value="" onChange={(e) => void example(e.target.value, true)}>
        <option value="">Choose example...</option>
        {EXAMPLES.map((file) => <option key={file} value={file}>{file.replaceAll('_', ' ')}</option>)}
      </select></label>
      <Info label="About recordings">Saved recordings replay without the backend. Local files stay in this browser. Up to 20 MiB unpacked / 10,000 events; .json and .json.gz.</Info>
    </section>}
    {busy && !SHARED_ID && <p role="status">Reading trace...</p>}
    {SHARED_ID && shareLoad === 'loading' && <p role="status" data-testid="share-loading">Loading shared recording...</p>}
    {error && !SHARED_ID && <div className="error" role="alert"><b>Could not load trace</b><p>{error}</p>{trace && <small>The previous recording is still loaded.</small>}</div>}
    {SHARED_ID && shareLoad === 'error' && <div className="error" role="alert" data-testid="share-load-error"><b>Could not open this share link</b><p>{shareLoadError}</p><p><a href="/">Open the main page</a></p></div>}
    <div id="replay">{trace && !Replay && !error && <p role="status">Loading the viewer...</p>}{trace && Replay ? <>
      {embedded && <p className="hint" data-testid="share-notice">{SHARE_NOTICE}</p>}
      {SHARED_ID && !EMBED && <p className="hint" data-testid="share-notice">{shareNotice}</p>}
      {/* The recording's name and Save or share lead the replay's status bar; the notes about it follow, when there are any. */}
      <Replay trace={trace} key={loaded} simple={simple} breakpoints={breakpoints} onToggleBreakpoint={toggleBreakpoint}
        graphChoice={graphChoice} onGraphChoice={toggleGraphChoice}
        watches={watches} onAddWatch={addWatch} onRemoveWatch={removeWatch} stepLink={!!SHARED_ID && !EMBED} deepLink={!!SHARED_ID || !!embedded} title={
        <span className="recording-name"><span className="recording-file">{name}</span>{!embedded && !SHARED_ID && <ExportMenu note={SHARE_NOTICE} actions={[
          ...(serverShare?.enabled ? [{ label: 'Create share link', what: `Make a link to this recording. ${shareLinkNotice(serverShare.days)}`, run: () => void createShareLink() }] : []),
          { label: 'Diagram as PNG', what: 'The whole diagram at full size, as one picture to share.', run: () => void saveDiagram('png') },
          { label: 'Diagram as PDF', what: 'The whole diagram on one vector page, for printing or a slide.', run: () => void saveDiagram('pdf') },
          { label: 'Export session (.html)', what: 'One file that replays offline in any browser, nothing to install.', run: () => void exportSession() },
          ...(gzipSupported() ? [
            { label: 'Save recording (.json.gz)', what: 'The recording itself, compressed. Open it here again with Open trace JSON.', run: () => void saveGz() },
            { label: 'Save compact (.json.gz)', what: 'A smaller file in the experimental node-pool format.', run: () => void saveCompact() },
          ] : [])]}/>}
          {runStats && <span className="hint load-stats" data-testid="load-stats">{runStats}.</span>}</span>} notes={(stale || differs || notice || shareBusy || linkedShare || shareError || shareDeleted || deleteError || pendingShare) ? <>
        {stale && <p className="warning" data-testid="stale-note">The editor has changed since this recording. Press Run and record to update it.</p>}
        {differs && <p className="warning" data-testid="editor-differs">The editor holds a different program from this recording. <button type="button"
          className="link-button" title="Replaces the code in the editor" onClick={copyToEditor}>Put this program in the editor</button></p>}
        {notice && <p role="status" data-testid="export-notice">{notice}</p>}
        {shareBusy && <p role="status" data-testid="share-busy">Making share link...</p>}
        {shareError && <p className="warning" role="alert" data-testid="share-error">{shareError}</p>}
        {pendingShare && <div className="share-confirm" role="alert" data-testid="share-confirm"
          onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setPendingShare(null); } }}>
          <p className="warning">Sharing this will delete your earliest link, made on {shareDateText(pendingShare.createdAt)}.
            That link stops working for anyone who has it.</p>
          <div className="share-confirm-row">
            <button type="button" className="primary" data-testid="share-confirm-yes" disabled={shareBusy}
              onClick={() => void createShareLink(pendingShare.earliestId)}>{shareBusy ? 'Working...' : 'Delete that link and share'}</button>
            <button type="button" data-testid="share-confirm-no" autoFocus
              onClick={() => setPendingShare(null)}>Cancel</button>
          </div>
        </div>}
        {linkedShare && <div className="share-result" data-testid="share-result">
          <p><b>Share link ready.</b> {shareNotice}</p>
          <div className="share-link-row"><input readOnly aria-label="Share link" data-testid="share-link" value={shareAbsoluteUrl(linkedShare.url)}
            onFocus={(e) => e.currentTarget.select()}/><button type="button" onClick={() => void copyShare('link')}>{copied === 'link' ? 'Copied' : 'Copy link'}</button></div>
          <div className="share-link-row"><input readOnly aria-label="Embed code" data-testid="embed-code" value={embedSnippet}
            onFocus={(e) => e.currentTarget.select()}/><button type="button" onClick={() => void copyShare('embed')}>{copied === 'embed' ? 'Copied' : 'Copy embed code'}</button></div>
          <p className="hint" data-testid="share-expiry">{shareExpiryText(linkedShare.expires_at)}</p>
          {deleteControl && <p className="hint" data-testid="share-delete-now">{deleteControl} Keep the delete token in this
            browser if you may want to remove the link early; anyone with only the link cannot delete it.</p>}
        </div>}
        {SHARED_ID && !EMBED && (deleteControl || shareDeleted) && <p className="hint" data-testid="share-delete-row">
          {shareDeleted ? 'This link has been deleted. Anyone who opens it now is told it no longer exists.'
            : <>{deleteControl} You made this link in this browser, so you can remove it before its expiry.</>}</p>}
        {deleteError && <p className="warning" role="alert" data-testid="share-delete-error">{deleteError}</p>}
      </> : undefined}/>
    </> : null}</div>
    {!HAS_INTRO && !EMBED && <footer>
      <div className="rs-legal">
        <span className="rs-copyright">© 2026 <a href="https://www.linkedin.com/in/abdelrahman-a-azeez" target="_blank" rel="noopener noreferrer"><strong>Abdelrahman Ahmed Abdelazeez</strong></a>. All rights reserved.</span>
        <span className="rs-acceptance">By using RunSight you accept the <a href="/terms">terms of use</a>, the <a href="/privacy">privacy notice</a> and the <a href="/cookies">cookies page</a>.</span>
      </div>
      <p className="rs-build">RunSight v{APP_VERSION_SHORT} · Trace v{TRACE_VERSION} (Python and C++)</p>
    </footer>}</div></main>;
}
