// The class drawn against the sizes that were measured: input size across the bottom, lines run up the side, the class
// as a dotted curve and every measured size as a point of its own (classcurve.ts). When the curve comes from a fit to
// those counts it is the measurement drawn back; when it comes from the code it is the code's claim, and the note says
// which of the two the reader is looking at.
import type { ClassCurve, CurvePoint } from '../classcurve';
import { describeCurve } from '../classcurve';

const W = 460, H = 200, L = 58, R = 16, T = 20, B = 38;
// 1,000 · 10k · 2.5M · 1B: short labels, a decimal only when it says something (1M, not 1.0M). Past a billion the
// exponent is the only readable form, and it is written without the plus sign.
const short = (x: number) => (Number.isInteger(x) || x >= 10 ? String(Math.round(x)) : x.toFixed(1));
const fmt = (v: number) => (v >= 1e12 ? v.toExponential(0).replace('e+', 'e') : v >= 1e9 ? `${short(v / 1e9)}B`
  : v >= 1e6 ? `${short(v / 1e6)}M` : v >= 1e4 ? `${Math.round(v / 1e3)}k` : v.toLocaleString());

// At most five labels per axis. A logarithmic axis over a wide range has a tick per decade, and fifty of them printed on
// top of each other read as one grey block: every few decades says the same thing and stays readable.
function thin(ticks: number[], most = 5): number[] {
  if (ticks.length <= most) return ticks;
  const step = Math.ceil(ticks.length / most);
  return ticks.filter((_, i) => i % step === 0 || i === ticks.length - 1);
}

// Round numbers up to max, and the end of the axis: 0, 100, 200, 300, 400 rather than 0, 88, 176, 264, 352.
function axis(max: number, count = 4): { top: number; ticks: number[] } {
  if (!(max > 0)) return { top: 1, ticks: [0] };
  const raw = max / count, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((s) => s >= raw) ?? 10 * mag;
  const top = Math.ceil(max / step) * step, ticks: number[] = [];
  for (let k = 0; k * step <= top + 1e-9; k++) ticks.push(Math.round(k * step * 1e6) / 1e6);
  return { top, ticks };
}

export function ClassGraph({ curve, points, sizeName, why }: {
  curve: ClassCurve | null; points: CurvePoint[]; sizeName: string | null; why?: string | null;
}) {
  const sorted = [...points].sort((a, b) => a.n - b.n);
  const swept = sorted.filter((p) => p.from === 'sweep'), own = sorted.find((p) => p.from === 'recording');
  const sizes = sorted.map((p) => p.n);
  // The window: the sizes measured, or where this run sits and a little beyond it, or a default look at the shape.
  const to = Math.max(2, sizes.length === 0 ? 32 : sizes.length === 1 ? Math.max(8, sizes[0] * 2) : Math.max(...sizes));
  // A measurement runs sizes 1, 2, 3 ... 384: on a linear axis those crowd into the first centimetre. Past twentyfold
  // the size axis is logarithmic, where a class is a straight line of its own slope, and the axis says so.
  const logX = sizes.length > 1 && to / Math.max(1, Math.min(...sizes)) > 20;
  const from = logX ? Math.max(1, Math.min(...sizes)) : 0;
  const x = axis(to, 4);
  const xTop = logX ? to : x.top;
  // A fitted curve is drawn only across the sizes it was fitted to, never past them: outside that range it would be a
  // prediction with nothing behind it, and an exponential one would stretch the axis until the measured points were a
  // flat line at the bottom. The code's curve has no such range, so it runs to the end of the axis.
  const curveTo = logX || curve?.source === 'measured' ? to : xTop;
  const curveAt = (k: number) => (logX ? from * (curveTo / from) ** (k / 80) : from + ((curveTo - from) * k) / 80);
  const predicted = curve ? Array.from({ length: 81 }, (_, k) => curve.at(curveAt(k))) : [];
  const values = [...sorted.map((p) => p.work), ...predicted].filter((v) => v > 0);
  const y = axis(Math.max(1, ...values), 4);
  const log = curve ? curve.log : values.length > 1 && Math.max(...values) / Math.min(...values) > 100;
  const decades = Math.max(1, Math.ceil(Math.log10(y.top)));
  const sx = (n: number) => (logX
    ? L + ((Math.log(Math.max(from, n)) - Math.log(from)) / Math.max(1e-9, Math.log(xTop) - Math.log(from))) * (W - L - R)
    : L + (Math.max(0, n) / xTop) * (W - L - R));
  const sy = (v: number) => (log
    ? H - B - (Math.log10(Math.max(1, Math.min(v, 10 ** decades))) / decades) * (H - B - T)
    : H - B - (Math.max(0, Math.min(v, y.top)) / y.top) * (H - B - T));
  const path = curve ? Array.from({ length: 81 }, (_, k) => curveAt(k))
    .map((n, k) => `${k ? 'L' : 'M'} ${sx(n).toFixed(1)} ${sy(curve.at(n)).toFixed(1)}`).join(' ') : '';
  const xTicks = thin(logX
    ? [...Array.from({ length: 12 }, (_, k) => 10 ** k).filter((v) => v >= from && v <= to), ...(Number.isInteger(Math.log10(to)) ? [] : [to])]
    : x.ticks.filter((v) => v >= Math.max(1, from)));
  const yTicks = thin(log ? Array.from({ length: decades + 1 }, (_, k) => 10 ** k) : y.ticks);
  const classWord = curve ? curve.shape.label : 'the class';
  const curveKey = curve ? (curve.source === 'measured' ? `${classWord}, fitted to the points` : `${classWord} from the code`) : '';

  return <figure className="class-graph" data-testid="class-graph">
    <p className="class-key" data-testid="class-graph-key">
      {swept.length > 0 && <span className="class-key-item"><span className="class-key-dot"/>{`measured at ${swept.length} size${swept.length === 1 ? '' : 's'}`}</span>}
      {own && <span className="class-key-item"><span className="class-key-ring"/>{`this recording (n = ${own.n.toLocaleString()})`}</span>}
      {curve && <span className="class-key-item"><span className="class-key-curve"/>{curveKey}</span>}
    </p>
    <svg viewBox={`0 0 ${W} ${H}`} role="img" data-testid="class-graph-svg" data-scale={log ? 'log' : 'linear'}
      data-size-axis={logX ? 'log' : 'linear'} data-curve={curve ? curve.source : 'none'}
      aria-label={curve
        ? `${classWord} drawn against ${sorted.length} measured size${sorted.length === 1 ? '' : 's'}`
        : `${sorted.length} measured sizes, with no curve: the code gives no class`}>
      {yTicks.map((g) => <g key={g}><line className="grid" x1={L} y1={sy(g)} x2={W - R} y2={sy(g)}/>
        <text className="tick" x={L - 8} y={sy(g) + 4} textAnchor="end">{fmt(g)}</text></g>)}
      {xTicks.map((n) => <text key={n} className="tick" x={sx(n)} y={H - B + 15}
        textAnchor={n === xTop ? 'end' : n === from && logX ? 'start' : 'middle'}>{fmt(n)}</text>)}
      <text className="tick" x={L} y={H - 6}>{sorted.length ? 'lines run' : 'operations'}{log ? ', log scale' : ''}</text>
      <text className="tick" x={W - R} y={H - 6} textAnchor="end">{sizeName ? `input size (${sizeName})` : 'input size'}{logX ? ', log scale' : ''}</text>
      {curve && <path className="curve" d={path}/>}
      {sorted.length > 1 && <polyline className="series" points={sorted.map((p) => `${sx(p.n).toFixed(1)},${sy(p.work).toFixed(1)}`).join(' ')}/>}
      {sorted.map((p) => <circle key={`${p.from}-${p.n}`} className={p.from === 'recording' ? 'own' : undefined}
        cx={sx(p.n).toFixed(1)} cy={sy(p.work).toFixed(1)} r={p.from === 'recording' ? 5 : 4}>
        <title>{`${p.from === 'recording' ? 'this recording' : 'measured'}: n = ${p.n.toLocaleString()}, ${p.work.toLocaleString()} lines run`}</title></circle>)}
    </svg>
    <figcaption className="growth-msg" data-testid="class-graph-note">{why || (curve ? describeCurve(curve) : '')}</figcaption>
  </figure>;
}
