import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useRef } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import type { Trace } from '../types';
import { usePlayback } from '../usePlayback';
import { useStepLink } from '../useStepLink';
import { eventMeaning, limitText, nullWordOf, outputAt, statusMeaning } from '../replay';
import { Controls } from './Controls';
import { Source } from './Source';
import { CallStack, Heap } from './Memory';
import { Structures } from './Structures';
import { sceneCache } from '../structures';
import { settledAt } from '../graphview';
import { ValueContext, ValueView } from './ValueView';
import { Watch } from './Watch';
import { Diagnostics } from './Diagnostics';
import { WhatChanged } from './WhatChanged';
import { Predict, initialPredict } from './Predict';
import { Ask } from './Ask';
import type { PredictState } from './Predict';
import { Info } from './Info';
import { CallTree } from './CallTree';
import { buildCallTree } from '../calltree';
import { Cost } from './Cost';
import { lineCounts } from '../cost';
import { describeStep } from '../changes';
import { SHORTCUTS, shortcutFor, trackFocusSource } from '../shortcuts';
import { stepBackOver, stepOut, stepOver } from '../stepping';
import { buildLineIndex, stopIndexes, unreachedLines } from '../breakpoints';
type TabId = 'heap' | 'stack' | 'calls' | 'cost' | 'watch' | 'predict' | 'ask' | 'findings';
const TABS: { id: TabId; label: string }[] = [
  { id: 'heap', label: 'Heap' }, { id: 'stack', label: 'Call stack' }, { id: 'calls', label: 'Call tree' }, { id: 'cost', label: 'Cost' },
  { id: 'watch', label: 'Watch' }, { id: 'predict', label: 'Predict' }, { id: 'ask', label: 'Ask' },
  { id: 'findings', label: 'Findings' }
];
// Where the reader left the floating code window in fullscreen. Session storage: it survives a reload in this tab and
// nothing about it is sent anywhere.
const CODE_POS_KEY = 'codeviz.fullscreen.code.v1';
// The default place is the bottom-left corner: the drawing fills from its top-left, so this covers the least of it, and
// the reader's own last position always wins over it.
function readCodePos(): { x: number; y: number } {
  try {
    const v = JSON.parse(sessionStorage.getItem(CODE_POS_KEY) ?? 'null');
    if (v && Number.isFinite(v.x) && Number.isFinite(v.y)) return { x: v.x, y: v.y };
  } catch { /* a blocked or unreadable store: the default place */ }
  return { x: 24, y: Math.max(64, (typeof window === 'undefined' ? 800 : window.innerHeight) - 280) };
}
function saveCodePos(p: { x: number; y: number }) { try { sessionStorage.setItem(CODE_POS_KEY, JSON.stringify(p)); } catch { /* nothing to remember */ } }

interface Props {
  simple?: boolean; trace: Trace; breakpoints: ReadonlySet<number>; onToggleBreakpoint: (line: number) => void; watches: string[];
  onAddWatch: (text: string) => string | null; onRemoveWatch: (text: string) => void; title?: ReactNode; notes?: ReactNode
  /** A shared recording: the reader can copy a link that opens it at the step they are on. */
  stepLink?: boolean
  /** The recording is in this page's address (a share link, an embed, an exported session), so #step= is honoured. */
  deepLink?: boolean
  /** Ambiguous structures the reader chose to draw as a graph; a change rebuilds the scenes with that choice. */
  graphChoice?: Readonly<Record<string, 'graph'>>; onGraphChoice?: (id: string) => void
}
export function Replay({ simple = false, trace, breakpoints, onToggleBreakpoint, watches, onAddWatch, onRemoveWatch, title, notes, stepLink = false, deepLink = false, graphChoice, onGraphChoice }: Props) {
  // Built once per trace; stops are recomputed only when the chosen lines change.
  const lineIndex = useMemo(() => buildLineIndex(trace.events), [trace]);
  const stops = useMemo(() => stopIndexes(lineIndex, breakpoints), [lineIndex, breakpoints]);
  const unreached = useMemo(() => unreachedLines(lineIndex, breakpoints), [lineIndex, breakpoints]);
  const p = usePlayback(trace.events.length, stops), event = trace.events[p.index];
  // Feature B: #step=12 in the address bar opens here at step 12, and stepping keeps the hash on the step.
  useStepLink(p.index, trace.events.length, p.seek, deepLink);
  // The choice is fixed per cache, so a different choice makes a different cache (scenes are still built lazily).
  const graphAs = useMemo(() => new Set(Object.keys(graphChoice ?? {})), [graphChoice]);
  const scenes = useMemo(() => sceneCache(trace, graphAs), [trace, graphAs]);
  const calls = useMemo(() => buildCallTree(trace.events), [trace]);
  // A function that calls itself: the call tree is the most telling panel, so it opens first (after Findings).
  const recursive = useMemo(() => calls.nodes.some((n) => n.parent !== null && calls.nodes[n.parent].fn === n.fn), [calls]);
  // Counts in the source: how many times each line ran before this step, the heat scaled to the whole run's busiest
  // line so colours do not shift while stepping. Computed only while the view is on.
  const [showCounts, setShowCounts] = useState(false);
  useEffect(() => setShowCounts(false), [trace]);
  const maxCount = useMemo(() => Math.max(0, ...lineCounts(trace.events, trace.events.length).values()), [trace]);
  const counts = useMemo(() => (showCounts ? lineCounts(trace.events, p.index) : null), [showCounts, trace, p.index]);
  // Build the rest in small slices while the user looks at the first steps, so a far seek stays cheap and the page never stalls.
  useEffect(() => {
    let t = 0;
    const tick = () => { try { if (!scenes.step(25)) t = window.setTimeout(tick, 0); } catch { /* the same error shows when that step is drawn */ } };
    t = window.setTimeout(tick, 50);
    return () => window.clearTimeout(t);
  }, [scenes]);
  const lines = useMemo(() => trace.source.split('\n'), [trace.source]);
  // The first recorded step on a line, for "Go to the step" in Findings (none when the recording never reached it).
  const stepAtLine = useCallback((line: number) => { const i = trace.events.findIndex((e) => e.line === line); return i < 0 ? undefined : i; }, [trace]);
  // The selected tab and whether the details panel is shown are separate: picking a tab only selects it, and the
  // Hide details button folds the panel away (clicking the open tab used to close it, which tabs never do).
  const [tab, setTab] = useState<TabId | null>(null), [detailsOpen, setDetailsOpen] = useState(true);
  // Fullscreen drawing: the panel fills the window and the source floats over it, where the reader left it.
  const [fullscreen, setFullscreen] = useState(false), [codePos, setCodePos] = useState(readCodePos);
  const codeDrag = useRef<{ dx: number; dy: number } | null>(null), codePosRef = useRef(codePos);
  useEffect(() => { if (!fullscreen) return; const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setFullscreen(false); };
    window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey); }, [fullscreen]);
  useEffect(() => { setTab(null); setDetailsOpen(true); }, [trace]);
  const pick = (id: TabId) => { setTab(id); setDetailsOpen(true); };
  // Predict's score and answer live here, not in Predict, so closing the details panel does not reset them.
  const [predict, setPredict] = useState<PredictState>(initialPredict);
  useEffect(() => setPredict(initialPredict), [trace]);
  useEffect(() => setPredict((s) => (s.picked && s.picked.step !== p.index ? { ...s, picked: null } : s)), [p.index]);
  const found = (trace.diagnostics ?? []).filter((d) => d.severity === 'error').length;
  // Findings opens by itself when the recording has problems; for a function that calls itself the Call tree opens;
  // otherwise Heap is open by default.
  const shown: TabId = tab ?? (trace.diagnostics?.length ? 'findings' : recursive ? 'calls' : 'heap');
  // Tabs reached with the keyboard move with the arrow keys, Home and End (the selected tab is the only one in the Tab
  // order). After a click on a tab the arrow keys keep stepping the replay, as after a click on the diagram.
  const tabKeys = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const el = e.target as HTMLElement, i = TABS.findIndex((t) => `tab-${t.id}` === el.id);
    if (i < 0 || el.hasAttribute('data-pointer-focus') || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
    const n = TABS.length, to = { ArrowRight: (i + 1) % n, ArrowLeft: (i + n - 1) % n, Home: 0, End: n - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    pick(TABS[to].id);
    document.getElementById(`tab-${TABS[to].id}`)?.focus();
  };
  const nullWord = nullWordOf(trace);
  // A reference link anywhere (Call stack, a return value, the Heap itself) opens the Heap tab and moves focus to the
  // object. Only one tab is mounted at a time, so a plain #heap-o3 link from another tab had nothing to go to.
  const [reveal, setReveal] = useState<string | null>(null);
  const revealHeap = useCallback((id: string) => { setTab('heap'); setDetailsOpen(true); setReveal(id); }, []);
  const values = useMemo(() => ({ nullWord, onRef: revealHeap }), [nullWord, revealHeap]);
  useEffect(() => {
    if (!reveal || shown !== 'heap' || !detailsOpen) return;
    const el = document.getElementById(`heap-${encodeURIComponent(reveal)}`);
    el?.focus({ preventScroll: true }); el?.scrollIntoView({ block: 'center' });
    setReveal(null);
  }, [reveal, shown, detailsOpen]);
  useEffect(() => trackFocusSource(window), []);
  const prevEvent = p.index > 0 ? trace.events[p.index - 1] : undefined;
  const summary = useMemo(() => (event ? describeStep(prevEvent, event, nullWord, lines, simple) : null), [prevEvent, event, nullWord, lines, simple]);
  // UI step 1: keyboard shortcuts. Re-bound on each render, so the handler always sees the current step; bound before
  // the browser paints (layout effect), so a key pressed as soon as a step is on screen is never missed.
  const [help, setHelp] = useState(false);
  const [hoverNames, setHoverNames] = useState<string[]>([]);
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const a = shortcutFor(e), n = trace.events.length, go = (i: number | undefined) => { if (i !== undefined) p.seek(i); };
      if (!a) return;
      if (a === 'help') setHelp((h) => !h);
      else if (a === 'closeHelp') { if (!help) return; setHelp(false); }
      else if (a === 'next') go(p.index + 1 < n ? p.index + 1 : undefined);
      else if (a === 'prev') go(p.index > 0 ? p.index - 1 : undefined);
      else if (a === 'over') go(stepOver(trace.events, p.index));
      else if (a === 'backOver') go(stepBackOver(trace.events, p.index));
      else if (a === 'out') go(stepOut(trace.events, p.index));
      else if (a === 'first') go(0);
      else if (a === 'last') go(n - 1);
      else if (a === 'play') p.toggle();
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  const atEnd = !trace.events.length || p.index === trace.events.length - 1;
  return <ValueContext.Provider value={values}><div className="replay-root">{notes && <div className="recording-bar">{notes}</div>}<div className={`run-status ${trace.status === 'ok' && !found ? '' : 'warning'}`}>
    {title}
    {found > 0 && <b className="overall" data-testid="overall">Problems found: {found} {found === 1 ? 'error' : 'errors'}. See Findings below.</b>}
    <b>Recorded run: {trace.status}</b>
    <span>{limitText(trace.limit_hit) ? `Capture ended early. ${limitText(trace.limit_hit)} ` : `${statusMeaning[trace.status]}. `}{trace.complete ? 'Final record captured.' : 'Incomplete capture.'}
      {found > 0 && trace.status === 'ok' ? ' This only says the recording finished. It does not mean the program is correct.' : ''}</span>
    {trace.start_line !== undefined && <span data-testid="start-note">{trace.events.length
      ? `Recording starts at line ${trace.start_line}: everything before it ran without being recorded, and the first step shows the state it left.`
      : `Line ${trace.start_line} never ran, so nothing was recorded.`}</span>}
    <Info label="About replay" testId="info-replay">Replay reads saved states only. It does not run code or undo the original program's side effects. A complete
      capture does not guarantee a complete heap.</Info>
    <small>{trace.runtime.implementation} {trace.runtime.version}{trace.error ? ` · ${trace.error.type}${trace.error.line ? ` on line ${trace.error.line}` : ''}` : ''}</small></div>
    <div className="sticky-bar">
      <Controls playback={p} count={trace.events.length} stops={stops} events={trace.events} stepLink={stepLink}/>
      {/* The shortcuts button sits beside the note, not in it: Simple view hides the note but keeps the button. */}
      <div className="note-row"><p className="hint breakpoint-note" data-testid="breakpoint-note">{breakpoints.size
        ? `Breakpoints: line ${[...breakpoints].sort((a, b) => a - b).join(', ')}. Play stops before each one runs.${unreached.length
          ? ` Never reached in this recording: ${unreached.join(', ')}.` : ''}`
        : <>Click a line number to set a breakpoint. <Info label="About breakpoints">Breakpoints stop at recorded steps. They do not re-run the program.</Info></>}</p> <button
        type="button" className="link-button" data-testid="shortcuts-button" aria-expanded={help} onClick={() => setHelp(!help)}>Keyboard shortcuts (?)</button></div>
      {help && <div className="shortcuts" role="dialog" aria-label="Keyboard shortcuts" data-testid="shortcuts">
        <dl>{SHORTCUTS.map((s) => <div key={s.keys}><dt><kbd>{s.keys}</kbd></dt><dd>{s.action}</dd></div>)}</dl>
        <button type="button" className="link-button" onClick={() => setHelp(false)}>Close (Esc)</button></div>}
      <div className="event-status" role="status">{event ? <><b>Line {event.line}{event.event !== 'line' ? ` · ${event.event}` : ''}</b><span>{eventMeaning(event)}</span>
        {p.atBreakpoint && <span className="bp-hit" data-testid="breakpoint-hit">Breakpoint · line {event.line}</span>}
        {event.exception_type && <span className="warning">{event.exception_type}</span>}
        {event.return_value && <span>Recorded return value: <ValueView value={event.return_value}/></span>}
        {event.truncated.length > 0 && <span className="warning">Snapshot omissions: {event.truncated.join(', ')}</span>}</>
        : <b>No snapshots captured. The run status and final output still apply.</b>}</div>
    </div>
    <div className="replay-grid" data-clarity-mask="true">
      <div className="col-left">
        {event && <Source lines={lines} line={event.line} ranLine={summary?.ranLine} highlightNames={hoverNames} kind={event.event} breakpoints={breakpoints}
          onToggleBreakpoint={onToggleBreakpoint} counts={counts} maxCount={maxCount} onToggleCounts={() => setShowCounts((v) => !v)}/>}
        {summary && <WhatChanged summary={summary}/>}
        <section className="panel output"><h2>Captured output <small>{atEnd ? 'final record, if available' : 'at this snapshot'}</small></h2>
        {(trace.stdout === undefined || trace.stderr === undefined) && <p className="warning">Final output is missing. At the end, the last checkpoint is shown and may lag.</p>}
        <div className="output-grid">{(['stdout', 'stderr'] as const).map((stream) => <div key={stream}><h3>{stream}</h3>
          <pre data-testid={stream}>{outputAt(trace, p.index, stream) || '(empty)'}</pre></div>)}</div>
        </section>
      </div>
      <div className={`col-right ${detailsOpen ? '' : 'closed'}`}>
        {event && <Structures nullWord={nullWord} source={trace.source} cpp={/g\+\+|gdb/.test(trace.runtime.implementation)} onHoverNames={setHoverNames} scene={scenes.get(p.index)} event={event}
          playback={p} count={trace.events.length}
          graphChoice={graphChoice} onGraphChoice={onGraphChoice} fullscreen={fullscreen} onToggleFullscreen={() => setFullscreen((f) => !f)}
          settled={settledAt(trace.events, p.index)}
          prev={trace.events[p.index - 1]} prevScene={scenes.get(p.index - 1)}/>}
        {/* Fullscreen only: the source in a floating window, dragged by its head, remembered for the session. */}
        {fullscreen && event && <div className="fs-code" data-testid="fs-code" style={{ left: codePos.x, top: codePos.y }}>
          <div className="fs-code-head" data-testid="fs-code-handle" title="Drag to move the source"
            onPointerDown={(e) => { if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
              // No capture when the press started on the Close button: capture retargets the following pointerup to this
              // head, so the click lands here instead of on the button and the window never closes.
              codeDrag.current = { dx: e.clientX - codePosRef.current.x, dy: e.clientY - codePosRef.current.y };
              (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); }}
            onPointerMove={(e) => { const d = codeDrag.current; if (!d) return;
              const next = { x: Math.max(0, Math.min(window.innerWidth - 140, Math.round(e.clientX - d.dx))), y: Math.max(0, Math.min(window.innerHeight - 60, Math.round(e.clientY - d.dy))) };
              codePosRef.current = next; setCodePos(next); }}
            onPointerUp={() => { if (!codeDrag.current) return; codeDrag.current = null; saveCodePos(codePosRef.current); }}>
            <span>Source · line {event.line}</span>
            <button type="button" className="link-button" onClick={() => setFullscreen(false)}>Close (Esc)</button>
          </div>
          <div className="fs-code-body"><Source lines={lines} line={event.line} ranLine={summary?.ranLine} highlightNames={hoverNames} kind={event.event}
            breakpoints={breakpoints} onToggleBreakpoint={onToggleBreakpoint}/></div>
        </div>}
        <section className="panel tabs-panel" aria-label="Details">
          <div className="tabs-row"><div className="tabs" role="tablist" aria-label="Details panels" onKeyDown={tabKeys}>
            {TABS.map((t) => <button type="button" role="tab" key={t.id} id={`tab-${t.id}`} aria-selected={shown === t.id}
              aria-controls={detailsOpen ? 'tabpanel' : undefined} tabIndex={shown === t.id ? 0 : -1}
              className={`tab ${shown === t.id ? 'on' : ''}`} onClick={() => pick(t.id)}>{t.label}
              {t.id === 'findings' && found > 0 && <span className="badge" aria-label={`${found} ${found === 1 ? 'error' : 'errors'}`}>{found}</span>}</button>)}
          </div>
          <button type="button" className="details-toggle" aria-expanded={detailsOpen} aria-controls="tabpanel" data-testid="details-toggle"
            onClick={() => setDetailsOpen((o) => !o)}>{detailsOpen ? 'Hide details' : 'Show details'}</button></div>
          {!detailsOpen ? <p className="hint">Details hidden. Pick a tab or press Show details.</p>
            : <div id="tabpanel" role="tabpanel" aria-labelledby={`tab-${shown}`}>
            {shown === 'heap' && event && <Heap event={event}/>}
            {shown === 'stack' && event && <CallStack event={event}/>}
            {shown === 'cost' && <Cost trace={trace} tree={calls} index={p.index} lines={lines} countsShown={showCounts}
              onShowCounts={() => setShowCounts((v) => !v)}/>}
            {shown === 'calls' && <CallTree tree={calls} events={trace.events} complete={trace.complete} index={p.index} simple={simple}
              nullWord={nullWord} onSeek={p.seek}/>}
            {shown === 'watch' && event && <Watch trace={trace} index={p.index} watches={watches} onAdd={onAddWatch} onRemove={onRemoveWatch} onSeek={p.seek}/>}
            {/* Kept mounted while another tab is open, so the score survives switching tabs. */}
            {event && <div hidden={shown !== 'predict'}><Predict events={trace.events} index={p.index} lines={lines} nullWord={nullWord}
              onReveal={() => p.seek(p.index + 1)} state={predict} setState={setPredict}/></div>}
            {shown === 'ask' && <Ask trace={trace} index={p.index} onSeek={p.seek}/>}
            {shown === 'findings' && (trace.diagnostics?.length ? <Diagnostics items={trace.diagnostics} lines={lines} stepAtLine={stepAtLine} onSeek={p.seek}/>
              : <p className="hint">No findings for this recording.</p>)}
          </div>}
        </section>
      </div>
    </div>
    </div>
    </ValueContext.Provider>;
}
