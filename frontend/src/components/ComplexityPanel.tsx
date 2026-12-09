// The Cost tab's answer about the whole program, measured. One measurement run (Growth.tsx) reruns the program at
// growing sizes and hands the counts here: the class of the whole program is the shape fitted to those counts, the
// dotted curve is that same fit drawn through the points, and every line gets its class from its own counts at each
// size. Nothing in this panel is read off the code to fill a gap the measurement could fill.
//
// The reader of the code (backend/complexity.py) is kept as the second opinion: it says what the source should cost, and
// the last line of the panel says whether the measurement agrees with it. Before anything is measured it is the only
// answer there is, and the panel says so.
import { useEffect, useMemo, useState } from 'react';
import type { Trace } from '../types';
import { lineCounts } from '../cost';
import { checkCounts, parseComplexity } from '../complexity';
import type { Complexity } from '../complexity';
import { classCurve, fitCurve, recordingPoint } from '../classcurve';
import type { CurvePoint } from '../classcurve';
import { fitGrowth, fitLines, lineClass, lineWhy, modelName } from '../growth';
import type { SweepReport } from '../growth';
import { ClassGraph } from './ClassGraph';
import { Info } from './Info';

const SHOWN = 8;

export function ComplexityPanel({ trace, sweep }: { trace: Trace; sweep: SweepReport | null }) {
  const language = /g\+\+|gcc|clang|c\+\+/i.test(trace.runtime.implementation) ? 'cpp' : 'python';
  const [state, setState] = useState<{ status: 'loading' | 'offline' | 'done'; value?: Complexity }>({ status: 'loading' });
  useEffect(() => {
    let live = true;
    setState({ status: 'loading' });
    fetch('/api/complexity', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: trace.source, language }),
    })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((body) => { if (live) setState({ status: 'done', value: parseComplexity(body) ?? undefined }); })
      .catch(() => { if (live) setState({ status: 'offline' }); });
    return () => { live = false; };
  }, [trace.source, language]);

  const value = state.value;
  const counts = useMemo(() => lineCounts(trace.events, trace.events.length), [trace]);
  const check = value?.known ? checkCounts(value, counts) : null;
  const shown = value ? value.lines.filter((l) => l.class !== 'constant').slice(0, SHOWN) : [];
  const what = value?.entry === 'main' ? 'main' : 'the whole program';

  // The measurement, when there is one: the fit over every size that ran, and the fit of each line's own counts.
  const measured = useMemo(() => (sweep && sweep.points.length >= 2 ? fitGrowth(sweep.points) : null), [sweep]);
  const lines = useMemo(() => (sweep && sweep.points.length >= 2 ? fitLines(sweep.perLine) : []), [sweep]);
  // The lines whose own counts grew with the size: the ones with a class, and a class that is not constant.
  const grown = useMemo(() => lines.filter((l) => { const c = lineClass(l); return c !== null && c !== 'constant'; }), [lines]);
  const sized = useMemo(() => (sweep ? sweep.points.map((p) => p.n) : []), [sweep]);

  // The sizes the graph is drawn against: this run, which knows its own input size, and every size the measurement ran.
  // A measurement at the same size as the recording says the same thing, so the recording's own point stands.
  const points = useMemo(() => {
    const own = recordingPoint(trace, value?.size ?? null);
    const others = (sweep?.points ?? []).map((p) => ({ ...p, from: 'sweep' as const })).filter((p) => !own || p.n !== own.n);
    return (own ? [own, ...others] : others).sort((a, b) => a.n - b.n);
  }, [trace, value, sweep]);
  // Measured: the curve is the fit to the counts. Unmeasured: the class the code reads, drawn and labelled as such.
  const curve = useMemo(() => {
    if (measured && !measured.poor) return fitCurve(measured.best, points);
    if (!measured && value?.known && value.class) return classCurve(value.class, points);
    return null;
  }, [measured, value, points]);
  const why = useMemo(() => {
    if (measured && measured.poor) {
      return `No single curve follows the counts: measured over ${sized.length} sizes (n = ${Math.min(...sized)} to ` +
        `${Math.max(...sized)}), the work grows about n^${(measured.exponent ?? 0).toFixed(2)}. The points are the ` +
        'measurement; there is no shape to draw through them.';
    }
    if (measured && !curve) return `One size measured (n = ${sized[0]}), so there is no curve to fit yet: measure more sizes.`;
    return null;
  }, [measured, curve, sized]);

  // What the code says, against what was measured. The code is the second opinion, never the answer.
  const second = useMemo(() => {
    if (!value || !measured) return null;
    const said = measured.poor ? null : measured.best.model;
    const where = value.refused?.line ? ` (line ${value.refused.line}: ${value.refused.reason})` : '';
    if (!value.known) return `The code gives no class for this program${where}: the measurement above is the evidence.`;
    if (!value.class) return null;
    if (said === value.class) return `The code reads ${value.class} too: the measurement agrees with it.`;
    return `The code reads ${value.class}, the measurement says ${said ?? 'no simple curve'}: over the sizes that ran, the counts are what the reader can rely on.`;
  }, [value, measured]);

  return <section className="complexity" data-testid="complexity">
    <h3>Time complexity of {what} <Info label="About the complexity">Measured, not assumed: the program is rerun at growing
      input sizes, the lines it runs at each size are counted, and every main class (constant, log n, √n, n, n log n, n²,
      n³, exponential, n!) is fitted to those counts. The closest one is the class below, the dotted curve is that same fit
      drawn through the points, and each line of the table gets its class from its own counts at each size. The reader of
      the code is kept as a second opinion, and the last line says whether it agrees. Until something is measured, the
      class shown is what the code reads, and it is labelled as that.</Info></h3>
    {state.status === 'loading' && !sweep && <p className="growth-msg" data-testid="complexity-loading">Reading the code…</p>}
    {state.status === 'offline' && !sweep && <p className="growth-msg" data-testid="complexity-offline">Needs the backend to read the code:
      start it and open this recording from the app.</p>}

    {measured && <>
      <p className="complexity-class" data-testid="complexity-class">{measured.poor ? 'no simple curve' : modelName(measured.best)}</p>
      <p className="growth-msg" data-testid="complexity-measured">measured at {sized.length} size{sized.length === 1 ? '' : 's'},
        n = {Math.min(...sized).toLocaleString()} to {Math.max(...sized).toLocaleString()}, varying {sweep!.knob}</p>
      {(curve || points.length > 1) && <ClassGraph curve={curve} points={points} sizeName={null} why={why}/>}
      {grown.length > 0 && <table className="complexity-table" data-testid="complexity-lines">
        <caption>Every line that grew, with the class its own counts give at each size.</caption>
        <thead><tr><th scope="col">Line</th><th scope="col">Class</th><th scope="col">What it ran</th></tr></thead>
        <tbody>{grown.slice(0, SHOWN).map((l) => <tr key={l.line}>
          <th scope="row">{l.line}</th><td>{lineClass(l)}</td><td>{lineWhy(l, 'lines')}</td></tr>)}</tbody>
      </table>}
      {grown.length === 0 && <p className="growth-msg" data-testid="complexity-lines-flat">No line grew with the size: at the larger
        sizes every line ran the same number of times, so the number being varied is not what this program grows with. Pick
        another size above and measure again.</p>}
      {second && <p className="growth-msg" data-testid="complexity-check">{second}</p>}
    </>}

    {!measured && value && !value.known && <>
      <p className="growth-msg" data-testid="complexity-refused">
        <b>No fixed class.</b> {value.refused?.line ? `Line ${value.refused.line}: ` : ''}{value.refused?.reason ?? 'The code could not be read.'}</p>
      {points.length > 1 && <ClassGraph curve={null} points={points} sizeName={value.size}
        why="No curve to draw: the code gives no class for this program, so these are the measured counts alone."/>}
    </>}
    {!measured && value?.known && <>
      <p className="complexity-class" data-testid="complexity-class">{value.class}</p>
      <p className="growth-msg" data-testid="complexity-from-code">{value.size ? `with ${value.size} as the input size` : 'nothing in this program grows with an input size'}
        {shown.length > 0 ? `, from ${shown.length} line${shown.length === 1 ? '' : 's'} of code` : ''}. This is what the code
        reads: measure growth below to measure it.</p>
      {(curve || points.length > 1) && <ClassGraph curve={curve} points={points} sizeName={value.size}/>}
      {shown.length > 0 && <table className="complexity-table" data-testid="complexity-lines">
        <thead><tr><th scope="col">Line</th><th scope="col">Class</th><th scope="col">Why</th></tr></thead>
        <tbody>{shown.map((l) => <tr key={l.line}><th scope="row">{l.line}</th><td>{l.class}</td><td>{l.why || 'top level'}</td></tr>)}</tbody>
      </table>}
      {check && <p className="growth-msg" data-testid="complexity-check">{check.text}</p>}
    </>}
  </section>;
}
