// "How the work grows": run the recorded program again at several input sizes through the backend's counting
// mode (POST /api/count: no recording, just line runs and calls), then show the counts, a chart and the closest growth
// curve (growth.ts). The verdict is an estimate from the sizes actually run, and says so.
//
// Everything this run counts is handed to the rest of the Cost tab as one SweepReport: the counts at each size, and each
// line's own counts at each size, which is what lets the class panel above measure the class of the program and of every
// line instead of reading them off the code.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Trace } from '../types';
import { MAIN_CLASSES, SIZES, findSizeKnobs, fitGrowth, flatWork, knobLabel, modelLabel, modelName, span, withKnob } from '../growth';
import type { Fit, Metric, SweepReport } from '../growth';
import { errorText, isHosted, noteHealth, postRun, VisitorCheckError } from '../api';
import { Info } from './Info';

interface Run { n: number; status: string; lines: number | null; calls: number | null; ms: number; error?: string;
  perLine: Record<number, number> | null }
const MAX_RUNS = 24, SLOW_RUN_MS = 2500, BUDGET_MS = 30000;
// 1,000 · 10k · 2.5M · 1B: short labels, a decimal only when it says something (1M, not 1.0M).
const short = (x: number) => (Number.isInteger(x) || x >= 10 ? String(Math.round(x)) : x.toFixed(1));
const fmt = (v: number) => (v >= 1e12 ? v.toExponential(0).replace('e+', 'e') : v >= 1e9 ? `${short(v / 1e9)}B`
  : v >= 1e6 ? `${short(v / 1e6)}M` : v >= 1e4 ? `${Math.round(v / 1e3)}k` : v.toLocaleString());
// At most five labels on an axis: a log scale over a wide range has a tick per decade, and fifty of them printed on top
// of each other read as one grey block.
function thin(ticks: number[], most = 5): number[] {
  if (ticks.length <= most) return ticks;
  const step = Math.ceil(ticks.length / most);
  return ticks.filter((_, i) => i % step === 0 || i === ticks.length - 1);
}

export function Growth({ trace, onMeasured }: { trace: Trace; onMeasured?: (report: SweepReport | null) => void }) {
  const language = /g\+\+|gcc|clang|c\+\+/i.test(trace.runtime.implementation) ? 'cpp' : 'python';
  // What the size is: the input the program reads, a number in its code (a loop bound, a recursion depth), or the length
  // of a list of numbers it works on. The first is the one "Measure growth" uses; the reader can pick another.
  const knobs = useMemo(() => findSizeKnobs(trace.source, language), [trace.source, language]);
  const [pick, setPick] = useState(0), [runs, setRuns] = useState<Run[]>([]), [running, setRunning] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [note, setNote] = useState(''), [metric, setMetric] = useState<Metric>('lines'), [logPick, setLogPick] = useState<boolean | null>(null);
  const [backend, setBackend] = useState<'checking' | 'online' | 'offline' | 'no-cpp'>('checking');
  const stopped = useRef(false), inFlight = useRef<AbortController | null>(null);
  useEffect(() => { setPick(0); setRuns([]); setNote(''); setLogPick(null); setShowAll(false); stopped.current = true; inFlight.current?.abort(); }, [trace]);
  useEffect(() => {
    let live = true;
    fetch('/api/health').then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((h) => { noteHealth(h); if (live) setBackend(language === 'cpp' && !h?.cpp?.available ? 'no-cpp' : 'online'); })
      .catch(() => { if (live) setBackend('offline'); });
    return () => { live = false; };
  }, [language]);

  async function measure() {
    const knob = knobs[pick];
    if (!knob) return;
    stopped.current = false; setRunning(true); setRuns([]); setNote('');
    const started = performance.now(), done: Run[] = [];
    try {
      for (const n of SIZES) {
        if (stopped.current) { setNote('Stopped.'); break; }
        if (done.length >= MAX_RUNS) { setNote(`Stopped after ${MAX_RUNS} sizes.`); break; }
        if (performance.now() - started > BUDGET_MS) { setNote('Stopped: the 30-second budget for one measurement is used up.'); break; }
        let res: Response;
        for (;;) {   // another run in progress (HTTP 429): wait a moment and try again, within the budget
          // Stop aborts this request too: the backend then ends the program at once (it watches for the browser leaving).
          inFlight.current = new AbortController();
          const run = withKnob(trace.source, knob, n);   // the size in the code, or handed in as the input it reads
          res = await postRun('/api/count', { source: run.source, language, timeout: 5, ...(run.stdin !== undefined ? { stdin: run.stdin } : {}) }, inFlight.current.signal);
          if (res.status !== 429 || stopped.current || performance.now() - started > BUDGET_MS) break;
          await new Promise((r) => setTimeout(r, 400));
        }
        if (!res.ok) { setNote(await errorText(res)); break; }
        const r = await res.json();
        // The counts of every line that ran at this size: what the class panel measures a single line's class from.
        const perLine = r.per_line && typeof r.per_line === 'object'
          ? Object.fromEntries(Object.entries(r.per_line as Record<string, unknown>).map(([k, v]) => [Number(k), Number(v)])) : null;
        const run: Run = { n, status: r.status, lines: r.lines, calls: r.calls, ms: r.ms ?? 0, error: r.error?.type, perLine };
        done.push(run); setRuns([...done]);
        if (r.status !== 'ok') {
          setNote(r.status === 'timeout' ? `Stopped: n = ${n} took longer than 5 seconds.`
            : r.status === 'limit' ? `Stopped: n = ${n} ran more than 20 million lines.`
            : `Stopped: the program did not finish normally at n = ${n} (${r.error?.type ?? r.status}).`);
          break;
        }
        if (run.ms > SLOW_RUN_MS) { setNote(`Stopped: n = ${n} took ${(run.ms / 1000).toFixed(1)} s, so bigger sizes would be slow.`); break; }
      }
    } catch (e) {
      setNote(e instanceof DOMException && e.name === 'AbortError' ? 'Stopped.' : e instanceof VisitorCheckError ? e.message
        : isHosted() ? 'The server could not be reached.' : 'The local backend could not be reached.');
    } finally { inFlight.current = null; setRunning(false); }
  }

  const ok = runs.filter((r) => r.status === 'ok' && r[metric] !== null);
  const growth = useMemo(() => (ok.length ? fitGrowth(ok.map((r) => ({ n: r.n, work: r[metric] as number }))) : null), [runs, metric]); // eslint-disable-line react-hooks/exhaustive-deps
  const work = ok.map((r) => ({ n: r.n, work: r[metric] as number }));
  // The work did not move with the size: the number being varied is not what this program grows with. Saying it here is
  // what stops a flat measurement from being read as the program's class.
  const flat = flatWork(work) && knobs.length > 1;
  // What the class panel above draws and measures: the counts at every size that ran, and each line's own counts.
  const report = useMemo<SweepReport | null>(() => {
    const good = runs.filter((r) => r.status === 'ok' && r.lines !== null);
    if (!good.length || !knobs[pick]) return null;
    const perLine = new Map<number, { n: number; work: number }[]>();
    for (const r of good) {
      for (const [line, count] of Object.entries(r.perLine ?? {})) {
        const list = perLine.get(Number(line)) ?? [];
        list.push({ n: r.n, work: Number(count) });
        perLine.set(Number(line), list);
      }
    }
    return {
      knob: knobLabel(knobs[pick]),
      points: good.map((r) => ({ n: r.n, work: r.lines as number })),
      perLine: [...perLine].map(([line, points]) => ({ line, points })),
    };
  }, [runs, pick, knobs]);
  const reported = useRef('');
  useEffect(() => {
    if (!onMeasured) return;
    const key = JSON.stringify(report);
    if (key === reported.current) return;
    reported.current = key;
    onMeasured(report);
  }, [report, onMeasured]);
  const word = metric === 'lines' ? 'lines run' : 'calls';
  // A log scale by default once the counts span more than a hundredfold: then an exponential is a straight line and
  // the small sizes stay visible. The reader can switch it either way.
  const values = ok.map((r) => r[metric] as number).filter((v) => v > 0);
  const log = logPick ?? (values.length > 1 && Math.max(...values) / Math.max(1, Math.min(...values)) > 100);
  // The menu names how likely each candidate is, and keeps the numbers that are only part of an expression (an index,
  // a modulo, a bound in a condition) behind a toggle: they are sizes only in the sense that they are numbers.
  const ranked = knobs.map((k, i) => ({ k, i }));
  const likely = ranked.filter(({ k }) => k.kind !== 'literal' || k.at.score >= 2);
  const shown = showAll || !likely.length ? ranked.slice(0, 12) : likely.slice(0, 6);
  if (!shown.some((s) => s.i === pick)) shown.push(ranked[pick]);
  const rest = knobs.length - shown.length;

  return <div className="growth" data-testid="growth">
    <h3>How the work grows <Info label="About the growth estimate">Measures the program at growing input sizes, taking the size from the
      program itself: the input it reads when it reads one, otherwise a number in its code (a loop bound, a recursion depth, a call argument),
      otherwise the length of a list of numbers it works on, replaced by 1, 2, 3, 4, 6, 8 and so on. It counts
      the lines run and the calls at each size without recording steps (much faster, and not limited to
      2,000 steps). It stops at the first failure, at a run longer than 2.5 s, after 24 sizes or 30 s. Every main class is
      tried, constant, log n, √n, n, n log n, n², n³, exponential and n!, and the one that fits the larger sizes best is an
      estimate from the sizes run, not a proof.</Info></h3>
    {backend === 'offline' ? <p className="growth-msg" data-testid="growth-offline">Needs the local backend: start it and open this recording from the app.</p>
      : backend === 'no-cpp' ? <p className="growth-msg" data-testid="growth-nocpp">Counting C++ needs g++ and gcov on the backend's PATH (gcov comes with g++).</p>
      : <>
        {knobs.length > 0 && <div className="growth-knobs">
          <p className="growth-knobs-head"><span id="growth-knob-title">Input size</span>
            <span>{knobs.length === 1 ? 'the one size this program gives away' : `${knobs.length} sizes this program gives away`}</span></p>
          <div className={`growth-knob-list${showAll ? ' expanded' : ''}`} role="radiogroup" aria-labelledby="growth-knob-title">
            {shown.map(({ k, i }) => <label key={`${k.kind}-${i}`} className={`growth-knob${i === pick ? ' picked' : ''}`} title={k.label}>
              <input type="radio" name="growth-knob" value={i} checked={i === pick} disabled={running}
                onChange={() => { setPick(i); setRuns([]); setNote(''); }} />
              <span className="knob-what">
                <span className="knob-kind">{k.kind === 'stdin' ? 'the input it reads' : k.kind === 'collection' ? `a list of ${k.at.length} numbers` : k.at.score >= 4 ? 'a number in the code' : 'another number in the code'}</span>
                <code className="knob-code">{k.kind === 'stdin' ? 'stdin' : k.at.context}</code>
              </span>
              <span className="knob-line">{k.kind === 'stdin' ? '' : k.kind === 'literal' ? span(k.at) : `line ${k.at.line}`}</span>
            </label>)}
          </div>
          {(showAll || rest > 0) && <button type="button" className="growth-knobs-more" data-testid="growth-knobs-more" onClick={() => setShowAll(!showAll)}>
            {showAll ? 'Show fewer' : `Show ${rest} more, less likely`}</button>}
          {knobs.length > 1 && <p className="growth-knobs-hint">The first is used unless you pick another.</p>}
        </div>}
        <div className="growth-controls">
          {running ? <button type="button" onClick={() => { stopped.current = true; inFlight.current?.abort(); }}>Stop</button>
            : <>
              <button type="button" className="primary" data-testid="growth-run" disabled={backend !== 'online' || !knobs.length} onClick={() => void measure()}>Measure growth</button>
              {backend === 'online' && !knobs.length &&
                <span className="growth-blocked" data-testid="growth-blocked">Nothing to vary: this program reads no input and has no size in its code</span>}
            </>}
          {ok.length > 0 && <div className="growth-metric" role="group" aria-label="Measure">
            {(['lines', 'calls'] as const).map((m) => <button type="button" key={m} aria-pressed={metric === m} onClick={() => setMetric(m)}>{m === 'lines' ? 'Lines run' : 'Calls'}</button>)}</div>}
          {ok.length >= 2 && <button type="button" aria-pressed={log} data-testid="growth-log" onClick={() => setLogPick(!log)}>Log scale</button>}
        </div>
        {!knobs.length && <p className="growth-msg" data-testid="growth-nosize">Nothing in this program says how big the input is: it reads no input,
          has no whole number in its code and no list of numbers to grow. Read the size from input, write it as a number (<code>fib(20)</code>),
          or put the data in a list literal (<code>data = [3, 1, 2]</code>).</p>}
        <p className="growth-warn">Runs this program again at each size, up to {MAX_RUNS} times{language === 'cpp' ? ', each compiled and run natively' : ''}. Use it only on programs that are safe to rerun.</p>
        {running && <p className="growth-msg" role="status" data-testid="growth-progress">Running… {runs.length} size{runs.length === 1 ? '' : 's'} so far{runs.length ? `, last n = ${runs[runs.length - 1].n}` : ''}.</p>}
        {note && <p className="growth-msg" data-testid="growth-note">{note}</p>}
        {flat && <p className="growth-msg" data-testid="growth-flat">The count did not change with the size: {knobs[pick] && knobLabel(knobs[pick])} is not
          what this program grows with. Pick another size above and measure again.</p>}
        {growth && !running && <Verdict growth={growth} word={word} sizes={ok.map((r) => r.n)}/>}
        {growth && ok.length >= 2 && <Chart points={work} fit={growth.enough && !growth.poor ? growth.best : null} word={word} log={log}/>}
        {growth && growth.enough && <Classes growth={growth} sizes={ok.map((r) => r.n)} word={word}/>}
        {runs.length > 0 && <div className="growth-table-wrap"><table className="cost-table" data-testid="growth-table">
          <thead><tr><th scope="col">n</th><th scope="col">Lines run</th><th scope="col">Calls</th><th scope="col">Time</th><th scope="col">Result</th></tr></thead>
          <tbody>{runs.map((r) => <tr key={r.n}><th scope="row">{r.n}</th><td>{r.lines === null ? '' : r.lines.toLocaleString()}</td>
            <td>{r.calls === null ? '' : r.calls.toLocaleString()}</td><td>{Math.round(r.ms)} ms</td><td>{r.status === 'ok' ? 'ok' : r.error ?? r.status}</td></tr>)}</tbody>
        </table></div>}
      </>}
  </div>;
}

function Verdict({ growth, word, sizes }: { growth: NonNullable<ReturnType<typeof fitGrowth>>; word: string; sizes: number[] }) {
  const span = `from ${sizes.length} sizes (n = ${Math.min(...sizes)} to ${Math.max(...sizes)})`;
  if (!growth.enough) return <p className="growth-verdict" data-testid="growth-verdict">Not enough sizes ran to estimate a curve (at least 4 are needed).</p>;
  const exp = growth.exponent !== undefined ? `about n^${growth.exponent.toFixed(2)}` : '';
  // A flat sweep fits constant, and constant is not a curve: "the lines run grow like constant" claims a growth the
  // measurement did not find, and the doubling sentence under it would report a ratio of x1.0. It reads as its own case.
  const steady = !growth.poor && growth.best.model === 'constant';
  return <div className="growth-verdict" data-testid="growth-verdict">
    <p className="growth-eyebrow">Estimate</p>
    {growth.poor
      ? <><p className="growth-model">No simple curve</p><p>Measured over the larger sizes, the {word} grow {exp}.</p></>
      : steady
        ? <><p className="growth-model">constant</p><p>The {word} do not grow with n: every size measured ran the same count.</p></>
        : <><p className="growth-model">{modelName(growth.best)}</p><p>The {word} grow like {modelName(growth.best)}{growth.close ? <> (or {modelName(growth.close)}: the sizes run cannot tell them apart)</> : null}.</p></>}
    <p className="growth-detail">
      {steady
        ? `A flat count is not a curve, so there is no ratio to quote: doubling n changed the ${word} by nothing. `
        : !growth.poor && growth.best.model === 'exponential'
        ? `Each +1 to n multiplies the ${word} by about ×${growth.best.base!.toFixed(2)}. `
        : !growth.poor && growth.best.model === 'n!'
          ? `Each +1 to n multiplies the ${word} by the new n: ×2 at n = 2, ×3 at n = 3, and so on. `
          : growth.doubling ? `Doubling n from ${growth.doubling.from} to ${growth.doubling.to} multiplied the ${word} by ×${growth.doubling.ratio.toFixed(1)}. ` : ''}
      Estimate {span}{growth.narrow ? '; the sizes are close together, so treat it as rough' : ''}.</p>
  </div>;
}

// Every main class the estimate tries, in the order a course lists them, each with the count it predicts at the largest
// size run and how far that count is from the measured one. The closest is the verdict above; the rest is what it was
// judged against, so a reader can see what was ruled out and by how much.
const MAX_SHOWN = 1e12;   // a predicted count past a trillion says nothing a reader can use
function Classes({ growth, sizes, word }: { growth: NonNullable<ReturnType<typeof fitGrowth>>; sizes: number[]; word: string }) {
  const maxN = Math.max(...sizes), by = new Map([...growth.ranking, ...growth.weak].map((f) => [f.model, f]));
  const weak = new Set(growth.weak.map((f) => f.model));
  const off = (e: number) => { const p = (Math.exp(Math.min(e, 7)) - 1) * 100; return p >= 1000 ? 'over 1,000%' : p >= 10 ? `${Math.round(p)}%` : `${p.toFixed(1)}%`; };
  const at = (f: Fit) => { const v = Math.round(f.predict(maxN)); return Number.isFinite(v) && v <= MAX_SHOWN ? fmt(v) : '—'; };
  return <table className="cost-table growth-classes" data-testid="growth-classes">
    <caption>Every main class tried, against the {word} measured at n = {maxN}. Off by is the average miss in proportion;
      a dash is a count past a thousand billion. A class whose own term never carries most of the work at these sizes is
      marked, not named.</caption>
    <thead><tr><th scope="col">Class</th><th scope="col">Predicts at n = {maxN}</th><th scope="col">Off by</th><th scope="col"><span className="sr-only">Closest</span></th></tr></thead>
    <tbody>{MAIN_CLASSES.map((m) => {
      const f = by.get(m);
      if (!f) return <tr key={m}><th scope="row">{modelLabel(m)}</th><td>—</td><td>—</td><td>does not fit</td></tr>;
      if (weak.has(m)) return <tr key={m}><th scope="row">{modelLabel(m)}</th><td>—</td><td>—</td><td>too little of the work</td></tr>;
      return <tr key={m}><th scope="row">{modelName(f)}</th><td>{at(f)}</td><td>{off(f.error)}</td><td>{f === growth.best ? 'closest' : ''}</td></tr>;
    })}</tbody>
  </table>;
}

function Chart({ points, fit, word, log }: { points: { n: number; work: number }[]; fit: Fit | null; word: string; log: boolean }) {
  const W = 420, H = 200, L = 52, R = 14, T = 12, B = 28;
  const maxN = Math.max(...points.map((p) => p.n)), minN = Math.min(...points.map((p) => p.n)), maxY = Math.max(1, ...points.map((p) => p.work));
  const decades = Math.max(1, Math.ceil(Math.log10(maxY)));
  const sx = (n: number) => L + (n / maxN) * (W - L - R);
  const sy = log ? (y: number) => H - B - (Math.log10(Math.max(1, Math.min(y, 10 ** decades))) / decades) * (H - B - T)
    : (y: number) => H - B - (Math.min(y, maxY * 1.15) / maxY) * (H - B - T);
  // The dotted curve is the fitted shape drawn through the sizes that ran, never past them.
  const curve = fit ? Array.from({ length: 81 }, (_, k) => minN + ((maxN - minN) * k) / 80)
    .map((n, k) => `${k ? 'L' : 'M'} ${sx(n).toFixed(1)} ${sy(Math.max(log ? 1 : 0, fit.predict(n))).toFixed(1)}`).join(' ') : '';
  const grid = thin(log ? Array.from({ length: decades + 1 }, (_, k) => 10 ** k) : [0, maxY]);
  return <svg className="growth-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${word} against n for ${points.length} sizes${log ? ', log scale' : ''}`} data-testid="growth-chart" data-scale={log ? 'log' : 'linear'}>
    {grid.map((g) => <g key={g}><line className="grid" x1={L} y1={sy(g)} x2={W - R} y2={sy(g)}/>
      <text className="tick" x={L - 8} y={sy(g) + 4} textAnchor="end">{fmt(g)}</text></g>)}
    <text className="tick" x={W - R} y={H - 8} textAnchor="end">n = {maxN}</text>
    <text className="tick" x={L} y={H - 8}>{word}{log ? ', log scale' : ''}</text>
    {fit && <path className="fit" d={curve}/>}
    <polyline className="series" points={points.map((p) => `${sx(p.n).toFixed(1)},${sy(p.work).toFixed(1)}`).join(' ')}/>
    {points.map((p) => <circle key={p.n} cx={sx(p.n)} cy={sy(p.work)} r={4}><title>{`n = ${p.n}: ${p.work.toLocaleString()} ${word}`}</title></circle>)}
  </svg>;
}
