// The Cost tab (cost.ts): what this run cost, from this one recording. How many lines ran, how many calls, how deep
// the recursion went, per function, the hottest lines, and a note where calls repeated work already done.
// It describes this input only; how the work grows with the input needs several runs at different sizes.
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Trace } from '../types';
import type { CallTree } from '../calltree';
import { lineCounts, repeatNote, runCost } from '../cost';
import type { SweepReport } from '../growth';
import { Info } from './Info';
import { ComplexityPanel } from './ComplexityPanel';
import { Growth } from './Growth';

const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;
const fnName = (fn: string, top: boolean) => (top ? (fn === '<module>' ? 'program (top level)' : `${fn} (program)`) : fn);

export function Cost({ trace, tree, index, lines, onShowCounts, countsShown }: {
  trace: Trace; tree: CallTree; index: number; lines: string[]; onShowCounts: () => void; countsShown: boolean;
}) {
  const cost = useMemo(() => runCost(trace.events, tree), [trace, tree]);
  // The one measurement this tab makes (Growth below), in the form the class panel above reads: the counts at every size
  // that ran and every line's own counts, so the class of the program and of each line are measured rather than read off
  // the code. It lives here because the measurement sits below the panel and both need the same numbers.
  const [sweep, setSweep] = useState<SweepReport | null>(null);
  useEffect(() => { setSweep(null); }, [trace]);
  const onMeasured = useCallback((report: SweepReport | null) => setSweep(report), []);
  const soFar = useMemo(() => [...lineCounts(trace.events, index).values()].reduce((a, b) => a + b, 0), [trace, index]);
  const notes = cost.functions.map(repeatNote).filter((n): n is string => n !== null);
  return <section className="panel cost" aria-label="Cost of this run">
    <div className="cost-head">
      <h2>Cost of this run <Info label="About the cost">Counted from this recording: a line counts each time it starts running, and a call
        each time a function is entered. It describes this input only. How the work grows with bigger inputs needs several runs at
        different sizes.</Info></h2>
      <button type="button" aria-pressed={countsShown} data-testid="cost-show-counts" onClick={onShowCounts}>Counts in source</button>
    </div>
    <p className="cost-stats" data-testid="cost-stats">{plural(cost.lines, 'line')} ran · {plural(cost.calls, 'call')} · deepest nesting {cost.maxDepth}
      <span className="cost-sofar"> ({soFar.toLocaleString()} of them before this step)</span></p>
    {trace.start_line !== undefined && <p className="cost-warn" data-testid="cost-from-line">The recording starts at line {trace.start_line}, so these counts
      leave out everything that ran before it. Measure growth below runs the whole program.</p>}
    {!trace.complete && <p className="cost-warn" data-testid="cost-partial">The recording stopped early, so these counts cover only the part that was recorded.</p>}
    {notes.map((n) => <p className="cost-note" key={n} data-testid="cost-repeat">{n}</p>)}
    {cost.functions.length > 1 && <table className="cost-table" data-testid="cost-functions">
      <thead><tr><th scope="col">Function</th><th scope="col">Calls</th><th scope="col">Different arguments</th><th scope="col">Deepest recursion</th><th scope="col">Lines run</th></tr></thead>
      <tbody>{cost.functions.map((f) => <tr key={f.fn}><th scope="row">{fnName(f.fn, f.top)}</th><td>{f.top ? '' : f.calls}</td>
        <td>{f.top ? '' : f.distinct}</td><td>{f.top ? '' : f.maxDepth}</td><td>{f.lines}</td></tr>)}</tbody>
    </table>}
    {cost.hottest.length > 0 && <><h3>Lines that ran most</h3>
      <ol className="cost-hot" data-testid="cost-hottest">{cost.hottest.map((h) => <li key={h.line}>
        <span className="cost-hot-n">{h.count.toLocaleString()}×</span> <span className="cost-hot-line">line {h.line}</span>{' '}
        <code>{(lines[h.line - 1] ?? '').trim().slice(0, 60)}</code></li>)}</ol></>}
    <ComplexityPanel trace={trace} sweep={sweep}/>
    <Growth trace={trace} onMeasured={onMeasured}/>
  </section>;
}
