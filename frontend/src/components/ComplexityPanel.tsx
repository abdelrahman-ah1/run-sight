// What the work of the whole program should cost, read from the code: the loops that nest, the recursion and how far it
// walks. The backend does the reading (backend/complexity.py, POST /api/complexity); this shows the answer, draws the
// class as a curve with the measured sizes on it, the lines it came from, and holds it against the counts of the
// recording it sits above. The measured growth estimate below stays the evidence when the code alone cannot decide.
import { useEffect, useMemo, useState } from 'react';
import type { Trace } from '../types';
import { lineCounts } from '../cost';
import { checkCounts, parseComplexity } from '../complexity';
import type { Complexity } from '../complexity';
import { classCurve, recordingPoint } from '../classcurve';
import type { CurvePoint } from '../classcurve';
import { ClassGraph } from './ClassGraph';
import { Info } from './Info';

const SHOWN = 8;

export function ComplexityPanel({ trace, measured = [] }: { trace: Trace; measured?: CurvePoint[] }) {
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

  const counts = useMemo(() => lineCounts(trace.events, trace.events.length), [trace]);
  const value = state.value;
  const check = value?.known ? checkCounts(value, counts) : null;
  const shown = value ? value.lines.filter((l) => l.class !== 'constant').slice(0, SHOWN) : [];
  const what = value?.entry === 'main' ? 'main' : 'the whole program';

  // The sizes the curve is drawn against: this run, which knows its own input size, and any growth measurement made in
  // this tab. A measurement at the same size as the recording says the same thing, so the recording's own point stands.
  const points = useMemo(() => {
    const own = recordingPoint(trace, value?.size ?? null);
    const others = measured.filter((p) => !own || p.n !== own.n);
    return (own ? [own, ...others] : others).sort((a, b) => a.n - b.n);
  }, [trace, value, measured]);
  const curve = useMemo(() => (value?.known && value.class ? classCurve(value.class, points) : null), [value, points]);

  return <section className="complexity" data-testid="complexity">
    <h3>Time complexity of {what} <Info label="About the complexity">Read from the code, not from the run: the loops that nest,
      each one's bound in terms of the input size, the recursion and how fast its argument shrinks. Where a bound depends on the
      data (a loop that runs until a stack is empty), it says so instead of guessing. The class is drawn below as a curve with the
      sizes measured so far on it, the counts of this recording are shown against it, and the measured growth estimate below is the
      evidence when the code alone cannot decide.</Info></h3>
    {state.status === 'loading' && <p className="growth-msg" data-testid="complexity-loading">Reading the code…</p>}
    {state.status === 'offline' && <p className="growth-msg" data-testid="complexity-offline">Needs the backend to read the code:
      start it and open this recording from the app.</p>}
    {value && !value.known && <>
      <p className="growth-msg" data-testid="complexity-refused">
        <b>No fixed class.</b> {value.refused?.line ? `Line ${value.refused.line}: ` : ''}{value.refused?.reason ?? 'The code could not be read.'}</p>
      {points.length > 1 && <ClassGraph curve={null} points={points} sizeName={value.size}
        why="No curve to draw: the code gives no class for this program, so these are the measured counts alone."/>}
    </>}
    {value?.known && <>
      <p className="complexity-class" data-testid="complexity-class">{value.class}</p>
      <p className="growth-msg">{value.size ? `with ${value.size} as the input size` : 'nothing in this program grows with an input size'}
        {shown.length > 0 ? `, from ${shown.length} line${shown.length === 1 ? '' : 's'} of code` : ''}</p>
      {(curve || points.length > 1) && <ClassGraph curve={curve} points={points} sizeName={value.size}/>}
      {shown.length > 0 && <table className="complexity-table" data-testid="complexity-lines">
        <thead><tr><th scope="col">Line</th><th scope="col">Class</th><th scope="col">Why</th></tr></thead>
        <tbody>{shown.map((l) => <tr key={l.line}><th scope="row">{l.line}</th><td>{l.class}</td><td>{l.why || 'top level'}</td></tr>)}</tbody>
      </table>}
      {check && <p className="growth-msg" data-testid="complexity-check">{check.text}</p>}
    </>}
  </section>;
}
