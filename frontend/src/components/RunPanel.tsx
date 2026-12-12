import { useCallback, useEffect, useRef, useState } from 'react';
import { isHosted, noteHealth, postRun, VisitorCheckError } from '../api';
import { CodeEditor } from './CodeEditor';
import { Info } from './Info';

// M4: paste code, run it through the backend, get a trace back. Locally the backend is http://127.0.0.1:8000, reached
// through the dev server's /api proxy (see vite.config.ts); on a public server it serves this page itself. Either way
// the browser only ever talks to its own origin (src/api.ts).
export const MAX_SOURCE_BYTES = 65536;
export type Language = 'python' | 'cpp';
export const LANGUAGE_NAMES: Record<Language, string> = { python: 'Python', cpp: 'C++' };
export interface ExampleProgram { id: string; title: string; source: string; stdin: string; language?: Language }
export interface RunInfo { bytes: number; serverMs: number | null; roundTripMs: number }
type Cpp = { available: boolean; gpp: boolean; gdb: boolean; unsupported_platform?: boolean } | null;
type Backend = { state: 'checking' } | { state: 'online'; python: string; cpp: Cpp; paused: string[] } | { state: 'offline' };
// Python records about 10,000 steps in 0.3 to 2.5 s and sends them compact; C++ steps under gdb cost about 1 ms each, so 2,000 is its most.
const EVENT_CHOICES = { python: [500, 1000, 2000, 5000, 10000], cpp: [500, 1000, 2000] }, TIMEOUT_CHOICES = [2, 5, 10];
// What a run uses until the reader picks an Event limit. Python records about 0.04 to 0.5 ms a step, so 2,000 steps cost
// 0.1 to 0.4 s of recording and 0.6 to 2.6 MB, and they cover the linked-list benchmark (1,509 steps) and every bundled
// example; 500 stopped most real programs. C++ keeps 500: a step costs about 1 ms under gdb, so 2,000 would add about
// 2 s of recording and a 10 s time limit to every C++ run (docs/EVALUATION.md, "Choosing the Event limit default").
const DEFAULT_EVENTS: Record<Language, number> = { python: 2000, cpp: 500 }; // C++ needs about 0.5 s of compile and start-up time on top of the program itself

// "capture;dur=267.9, encode;dur=54.8" -> 267.9 + 54.8
function serverTime(header: string | null): number | null {
  if (!header) return null;
  const parts = [...header.matchAll(/dur=([\d.]+)/g)].map((m) => Number(m[1]));
  return parts.length ? parts.reduce((a, b) => a + b, 0) : null;
}
const bytesOf = (s: string) => new TextEncoder().encode(s).length;

export function RunPanel({ source, stdin, language, onSource, onStdin, onLanguage, onResult, collapsed = false, onToggleCollapsed }: {
  collapsed?: boolean; onToggleCollapsed?: () => void; source: string; stdin: string; language: Language;
  onSource: (s: string) => void; onStdin: (s: string) => void; onLanguage: (l: Language) => void; onResult: (raw: string, info: RunInfo) => void
}) {
  const [backend, setBackend] = useState<Backend>({ state: 'checking' });
  const [examples, setExamples] = useState<ExampleProgram[]>([]);
  // A limit picked for one language stays with it: switching to C++ must not carry a Python choice, or the reverse.
  const [events, setEvents] = useState<Record<Language, number | null>>({ python: null, cpp: null }), [timeoutChoice, setTimeoutSeconds] = useState<number | null>(null);
  // Unless the reader picks a limit: Python 2 s; C++ is slower to record (about 2-3 ms a step under gdb), so 5 s for 500
  // steps and 10 s for more, so a long run stops at its step limit rather than its time limit (backend cpp_default_timeout).
  const eventChoices = EVENT_CHOICES[language], limit = Math.min(events[language] ?? DEFAULT_EVENTS[language], eventChoices[eventChoices.length - 1]);   // C++ caps a Python-only choice
  const timeout = timeoutChoice ?? (language === 'cpp' ? (limit <= 500 ? 5 : 10) : (limit <= 2000 ? 2 : 5));
  const [running, setRunning] = useState(false), [message, setMessage] = useState(''), [info, setInfo] = useState<RunInfo | null>(null);
  const [startLine, setStartLine] = useState('');   // empty: record from the beginning
  const controller = useRef<AbortController | null>(null), runId = useRef(0);

  const check = useCallback(async () => {
    setBackend({ state: 'checking' });
    try {
      const health = await fetch('/api/health', { signal: AbortSignal.timeout(3000) });
      if (!health.ok) throw new Error('health');
      const body = await health.json(), python = String(body.python ?? ''), cpp: Cpp = body.cpp && typeof body.cpp === 'object' ? body.cpp : null;
      const server = noteHealth(body);
      const list = await fetch('/api/examples', { signal: AbortSignal.timeout(3000) });
      if (list.ok) setExamples((await list.json()).examples as ExampleProgram[]);
      setBackend({ state: 'online', python, cpp, paused: server.paused });
    } catch { setBackend({ state: 'offline' }); }
  }, []);
  useEffect(() => { void check(); return () => controller.current?.abort(); }, [check]);

  const shown = examples.filter((x) => (x.language ?? 'python') === language);
  const cppMissing = language === 'cpp' && backend.state === 'online' && backend.cpp !== null && !backend.cpp.available;
  const size = bytesOf(source), tooBig = size > MAX_SOURCE_BYTES;
  async function run() {
    if (running || tooBig || !source.trim()) return;
    const from = startLine.trim() ? Number(startLine) : null, lineCount = source.split('\n').length;
    if (from !== null && !(Number.isInteger(from) && from >= 1 && from <= lineCount)) {
      setMessage(`Start at line must be a line number from 1 to ${lineCount}, or empty to record from the beginning.`);
      return;
    }
    const id = ++runId.current, abort = new AbortController();
    controller.current = abort; setRunning(true); setMessage(''); setInfo(null);
    const started = performance.now();
    try {
      const response = await postRun('/api/trace', { source, stdin, language, timeout, max_events: limit, pooled: true,
        ...(from !== null ? { start_line: from } : {}) }, abort.signal);
      const text = await response.text();
      if (id !== runId.current) return;
      if (!response.ok) {
        let why = `The backend answered ${response.status}.`;
        try { why = JSON.parse(text).error.message; } catch { /* not our JSON error: keep the generic text */ }
        setMessage(why);
        return;
      }
      const next = { bytes: text.length, serverMs: serverTime(response.headers.get('server-timing')), roundTripMs: performance.now() - started };
      setInfo(next); setBackend((b) => (b.state === 'online' ? b : { state: 'online', python: '', cpp: null, paused: [] }));
      onResult(text, next);
    } catch (e) {
      if (id !== runId.current || (e instanceof DOMException && e.name === 'AbortError')) return;
      if (e instanceof VisitorCheckError) { setMessage(e.message); return; }
      setBackend({ state: 'offline' });
      setMessage(isHosted() ? 'Could not reach the server. Check your connection, then press Run again.'
        : 'Could not reach the local backend. Start it (see the box below), then press Run again.');
    } finally { if (id === runId.current) setRunning(false); }
  }
  function cancel() {
    runId.current++; controller.current?.abort(); setRunning(false);
    setMessage(`Cancelled. The run on ${isHosted() ? 'the server' : 'this computer'} was stopped too.`);
  }
  const hosted = isHosted(), paused = backend.state === 'online' && backend.paused.includes(language);

  return <section className={`panel run-panel${collapsed ? ' collapsed' : ''}`} aria-label="Run your code" data-clarity-mask="true">
    <div className="run-head"><h2>Write code <small>{LANGUAGE_NAMES[language]} Â· {hosted ? 'runs on the server, in a sandbox' : 'runs on this computer'}</small></h2>
    <span className={`backend-badge ${backend.state}`} role="status" data-testid="backend-state">{backend.state === 'online'
      ? `${hosted ? 'Server' : 'Backend'} online${backend.python ? ` Â· Python ${backend.python}` : ''}`
      : backend.state === 'checking' ? `Checking ${hosted ? 'server' : 'backend'}...` : `${hosted ? 'Server' : 'Backend'} offline`}</span></div>
    <div className="run-bar">
      <label className="example-label">Language<select aria-label="Language" value={language} onChange={(e) => { onLanguage(e.target.value as Language); setMessage(''); }}>
        <option value="python">Python</option><option value="cpp">C++</option></select></label>
      <label className="example-label">Example program<select aria-label="Example program" value="" disabled={!shown.length}
        onChange={(e) => { const x = shown.find((p) => p.id === e.target.value); if (x) { onSource(x.source); onStdin(x.stdin); setMessage(''); } }}>
        <option value="">{shown.length ? 'Choose example...' : 'Needs backend'}</option>{shown.map((x) => <option key={x.id} value={x.id}>{x.title}</option>)}</select></label>
      <label className="example-label">Event limit<select aria-label="Event limit" value={limit} onChange={(e) => setEvents({ ...events, [language]: Number(e.target.value) })}>
        {eventChoices.map((n) => <option key={n} value={n}>{n}</option>)}</select></label>
      <label className="example-label">Time limit<select aria-label="Time limit" value={timeout} onChange={(e) => setTimeoutSeconds(Number(e.target.value))}>
        {TIMEOUT_CHOICES.map((n) => <option key={n} value={n}>{n} s</option>)}</select></label>
      <label className="example-label start-line">Start at line<input aria-label="Start at line" data-testid="start-line" type="number" min={1}
        inputMode="numeric" placeholder="1" value={startLine} onChange={(e) => setStartLine(e.target.value)}/>
        <Info label="About Start at line">Records only from the first time this line is about to run. Everything before it runs at full speed
          without being recorded and uses none of the event limit; the first step shows the state at that point. Leave it empty to record
          from the beginning.</Info></label>
    </div>
    {!collapsed && <CodeEditor value={source} onChange={onSource} onRun={() => void run()} label={`${LANGUAGE_NAMES[language]} source code`}
      markLine={/^\d+$/.test(startLine.trim()) ? Number(startLine) : null}/>}
    {!collapsed && <details className="stdin"><summary>Program input (stdin){stdin ? ' Â· set' : ''}</summary>
      <textarea aria-label="Program input" value={stdin} maxLength={8192} rows={2} onChange={(e) => onStdin(e.target.value)} spellCheck={false}/></details>}
    <div className="run-actions">{running ? <button type="button" onClick={cancel}>Cancel</button>
      : <button type="button" className="primary" onClick={() => void run()} disabled={tooBig || !source.trim() || cppMissing}>Run and record</button>}
      {onToggleCollapsed && <button type="button" className="edit-toggle" aria-expanded={!collapsed} onClick={onToggleCollapsed}>{collapsed ? 'Edit code' : 'Hide editor'}</button>}
      <span className="hint">{running ? 'Tracing...' : <>Ctrl+Enter runs. <Info label="About the editor">In the editor, Tab indents; press Esc then Tab to leave it.</Info></>}</span>
      <span className={`hint ${tooBig ? 'warning' : ''}`}>{size.toLocaleString()} / {MAX_SOURCE_BYTES.toLocaleString()} bytes</span></div>
    {!collapsed && language === 'cpp' && <p className="run-twice warning" data-testid="run-twice-warning"><b>C++ runs your program twice:</b> once for the
      step-by-step recording and once for the memory check. Each run gets its own empty working folder, so relative file names do not collide. Files
      written with absolute paths, and network calls, can still happen twice.</p>}
    {cppMissing && backend.state === 'online' && backend.cpp?.unsupported_platform && <div className="offline-help" data-testid="cpp-unsupported">
      <b>C++ mode is not available on native Windows.</b> It needs gdb under Linux. Use WSL2 (see WSL_SETUP.md) to record C++. Python mode works here.</div>}
    {cppMissing && backend.state === 'online' && !backend.cpp?.unsupported_platform && <div className="offline-help" data-testid="cpp-missing">
      <b>C++ tools not found.</b> This backend needs {[!backend.cpp?.gpp && 'g++', !backend.cpp?.gdb && 'gdb'].filter(Boolean).join(' and ')} on its PATH.
      On Ubuntu or WSL: <code>sudo apt install g++ gdb</code>, then press Check again.<br/><button type="button" onClick={() => void check()}>Check again</button></div>}
    {paused && !message && <div className="offline-help" data-testid="language-paused"><b>{LANGUAGE_NAMES[language]} runs are paused for a while.</b> The
      server is busy; saved recordings and the examples still open. Try again later.</div>}
    {message && <div className="error" role="alert" data-testid="run-error"><b>Run failed</b><p>{message}</p></div>}
    {info && !message && <p className="hint" data-testid="run-info">Recorded {(info.bytes / 1e6).toFixed(2)} MB in {Math.round(info.roundTripMs)} ms{info.serverMs !== null
      ? `, of which ${Math.round(info.serverMs)} ms on the backend` : ''}.</p>}
    {backend.state === 'offline' && (hosted
      ? <div className="offline-help" data-testid="offline-help"><b>The server cannot be reached right now.</b> Opening saved recordings below still works.
        <br/><button type="button" onClick={() => void check()}>Check again</button></div>
      : <div className="offline-help" data-testid="offline-help"><b>Backend not running.</b> Opening saved recordings below still works.
        To run code, open a second terminal in the repository folder:<pre>{`pip install -r backend/requirements.txt\npython -m uvicorn backend.app:app --host 127.0.0.1 --port 8000`}</pre>
        <button type="button" onClick={() => void check()}>Check again</button></div>)}
    {hosted
      ? <p className="hint" data-testid="hosted-note">Your program runs on this site's server, in a sandbox with no network; keep secrets out of it.
        {' '}<a href="/terms">Terms</a> Â· <a href="/privacy">Privacy</a></p>
      : <p className="hint">Run only programs you trust. <Info label="Why only trusted programs">They run as you, can read your files and use the network, and the backend
        is not a sandbox. Nothing is sent anywhere except to the backend on this computer.</Info></p>}
  </section>;
}
