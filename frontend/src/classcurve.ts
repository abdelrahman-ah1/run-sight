// The class the code promises, drawn. growth.ts measures: it fits every shape to the counts of runs at growing sizes
// and names the closest. complexity.ts reads the shape out of the code instead. This puts the second on the axes of
// the first: the shape comes from the code, the single constant it needs comes from the measurements, and the note
// says how far the points sit from the curve rather than claiming the class is right. Pure functions, no React and no
// DOM, and nothing here runs a program.
import type { Trace } from './types';
import { POOR_FIT, lnFactorial, modelName } from './growth';
import type { Fit } from './growth';

// One size measured, and the lines that ran at it. `from` says where the count came from: the recording on screen, or
// the growth measurement that reran the program at growing sizes.
export interface CurvePoint { n: number; work: number; from: 'recording' | 'sweep' }

// A shape is held in logarithms: n! and 2ⁿ pass what a double holds long before the sizes a program can be run at, and
// the curve is drawn from ln(work) either way. `log` marks the shapes that need a logarithmic axis to be drawn at all.
export interface Shape { ln: (n: number) => number; label: string; log: boolean }

const log2 = (n: number) => Math.log2(Math.max(1, n));
const SUP: Record<string, number> = { '²': 2, '³': 3, '⁴': 4 };

// "n", "n²", "n³", "√n", "n^4", "n^1.5", "n^(3/2)": the factor of n a class carries.
function parsePower(head: string): number | null {
  if (head === '√n') return 0.5;
  if (head === 'n') return 1;
  const sup = /^n([²³⁴])$/.exec(head);
  if (sup) return SUP[sup[1]];
  const plain = /^n\^(-?\d+(?:\.\d+)?)$/.exec(head);
  if (plain) return Number(plain[1]);
  const fraction = /^n\^\(?(-?\d+)\/(\d+)\)?$/.exec(head);
  if (fraction) return Number(fraction[1]) / Number(fraction[2]);
  return null;
}

/** The shape a class label from the analysis stands for (backend/complexity.py writes those labels), or null for a
 * label this page does not know. "exponential" carries no base in the code, so it is drawn as 2ⁿ and labelled so. */
export function parseShape(label: string): Shape | null {
  const text = label.trim();
  if (!text) return null;
  if (text === 'constant') return { ln: () => 0, label: 'constant', log: false };
  if (text === 'n!') return { ln: lnFactorial, label: 'n!', log: true };
  if (text === 'exponential') return { ln: (n) => Math.max(0, n) * Math.LN2, label: '2ⁿ', log: true };
  // "n log n" and "log² n" are a factor of n times a power of log n; either factor can be missing.
  const at = text.indexOf('log');
  const head = (at < 0 ? text : text.slice(0, at)).trim(), tail = at < 0 ? '' : text.slice(at).trim();
  let power = 0, logs = 0;
  if (head) { const p = parsePower(head); if (p === null) return null; power = p; }
  if (tail) {
    const m = /^log\s*([²³⁴]|\^\d+)?\s*n$/.exec(tail);
    if (!m) return null;
    logs = !m[1] ? 1 : m[1][0] === '^' ? Number(m[1].slice(1)) : SUP[m[1]];
  }
  if (!head && !tail) return null;
  // log n is 0 at n = 1, and ln(0) would put the whole curve at -Infinity: the floor keeps it at the origin instead.
  const ln = (n: number) => power * Math.log(Math.max(1, n)) + (logs ? logs * Math.log(Math.max(1e-3, log2(n))) : 0);
  return { ln, label: text, log: false };
}

export interface ClassCurve {
  shape: Shape;
  source: 'code' | 'measured';      // the code's reading, or a fit to the counts the runs produced
  points: CurvePoint[];                  // every size measured, smallest first
  fitted: CurvePoint[];                  // the sizes the scale and the verdict use (the largest ones)
  lnScale: number;                       // ln of the constant the shape is multiplied by
  lnAt: (n: number) => number;           // ln of the operations the curve predicts at n
  at: (n: number) => number;             // the same, in operations
  drift: { n: number; off: number }[];   // per fitted point: measured / predicted - 1
  worst: number;                         // the largest miss in proportion, over the fitted points
  log: boolean;                          // the y axis has to be logarithmic to hold this curve
}

/** The class as a curve, scaled by the one constant the measurements can supply. Without points the curve keeps the
 * class's own count (n² at n = 8 is 64), which still draws the shape. */
export function classCurve(label: string, measured: readonly CurvePoint[]): ClassCurve | null {
  const shape = parseShape(label);
  if (!shape) return null;
  const points = measured.filter((p) => Number.isFinite(p.n) && p.n >= 1 && Number.isFinite(p.work))
    .map((p) => ({ ...p, work: Math.max(0, p.work) })).sort((a, b) => a.n - b.n);
  // Growth is about large inputs: with six sizes or more the smallest third is left out of the scale and the verdict,
  // where the program's fixed start-up work (a few lines before the loop) outweighs the class. The growth estimate
  // below leaves out the same third, for the same reason.
  const fitted = points.length >= 6 ? points.slice(Math.floor(points.length / 3)) : points;
  // Fitted in logarithms: one size far larger than the rest cannot drag the curve, and the fit is a proportion, which
  // is how a growth curve is read.
  const lnScale = fitted.length
    ? fitted.reduce((s, p) => s + Math.log(Math.max(1, p.work)) - shape.ln(p.n), 0) / fitted.length
    : 0;
  const lnAt = (n: number) => shape.ln(Math.max(1, n)) + lnScale;
  const drift = fitted.map((p) => ({ n: p.n, off: Math.exp(Math.log(Math.max(1, p.work)) - lnAt(p.n)) - 1 }));
  const worst = drift.reduce((w, d) => Math.max(w, Math.abs(d.off)), 0);
  const works = points.map((p) => p.work).filter((w) => w > 0);
  const span = works.length > 1 ? Math.max(...works) / Math.min(...works) : 1;
  return {
    shape, source: 'code', points, fitted, lnScale, lnAt, drift, worst, log: shape.log || span > 100,
    at: (n: number) => Math.exp(Math.min(700, lnAt(n))),
  };
}

/** The curve the measurement itself gives: the shape fitted to the counts, drawn over the sizes that were run, so the
 * dotted line through the points is calculated from them and not from the code. Null when there are fewer than two
 * sizes, since a line through one point says nothing. */
export function fitCurve(fit: Fit, measured: readonly CurvePoint[]): ClassCurve | null {
  const points = measured.filter((p) => Number.isFinite(p.n) && p.n >= 1 && Number.isFinite(p.work))
    .map((p) => ({ ...p, work: Math.max(0, p.work) })).sort((a, b) => a.n - b.n);
  if (points.length < 2) return null;
  const fitted = points.length >= 6 ? points.slice(Math.floor(points.length / 3)) : points;
  const ln = (n: number) => (fit.logPredict ? fit.logPredict(n) : fit.predict(n) > 0 ? Math.log(fit.predict(n)) : NaN);
  const shape: Shape = { ln, label: modelName(fit), log: fit.model === 'exponential' || fit.model === 'n!' };
  const drift = fitted.map((p) => ({ n: p.n, off: Math.exp(Math.log(Math.max(1, p.work)) - ln(p.n)) - 1 }));
  const worst = drift.reduce((w, d) => Math.max(w, Math.abs(d.off)), 0);
  const works = points.map((p) => p.work).filter((w) => w > 0);
  const span = works.length > 1 ? Math.max(...works) / Math.min(...works) : 1;
  return {
    shape, source: 'measured', points, fitted, lnScale: 0, lnAt: ln, drift, worst, log: shape.log || span > 100,
    at: (n: number) => { const v = ln(Math.max(1, n)); return Number.isFinite(v) ? Math.exp(Math.min(700, v)) : 0; },
  };
}

const pct = (x: number) => (Math.abs(x) >= 1 ? `${Math.round(Math.abs(x) * 100).toLocaleString()}%` : `${Math.round(Math.abs(x) * 100)}%`);

/** What the graph shows, in words: how the curve was scaled, and whether the points land on it. */
export function describeCurve(curve: ClassCurve): string {
  const pts = curve.points, fitted = curve.fitted;
  if (!pts.length) {
    return `The curve is ${curve.shape.label}, the class the code gives. No size has been measured yet, so it is drawn at the ` +
      'class\'s own count: read the shape, not the numbers, or measure growth to put real counts on it.';
  }
  if (pts.length === 1) {
    const p = pts[0];
    return `One size measured (${p.from === 'recording' ? 'this recording' : 'the measurement'}, n = ${p.n.toLocaleString()}: ` +
      `${p.work.toLocaleString()} lines run). The curve is scaled to it, so it passes through that point by construction: ` +
      'measure growth to see whether bigger sizes follow it.';
  }
  const first = fitted[0], last = fitted[fitted.length - 1];
  const span = `${fitted.length === pts.length ? `${pts.length} sizes` : `the ${fitted.length} larger sizes`}, ` +
    `n = ${first.n.toLocaleString()} to ${last.n.toLocaleString()}`;
  const left = fitted.length < pts.length
    ? ` The ${pts.length - fitted.length} smallest ${pts.length - fitted.length === 1 ? 'size is' : 'sizes are'} left out: ` +
      'they carry the program\'s fixed start-up work.'
    : '';
  if (curve.source === 'measured') {
    if (curve.worst <= POOR_FIT) {
      return `The dotted curve is ${curve.shape.label}, fitted to the counts measured one by one: over ${span}, ` +
        (curve.worst < 0.005 ? 'every point sits on it.' : `none of the points is more than ${pct(curve.worst)} off it.`) + left;
    }
    const off = curve.drift.reduce((a, b) => (Math.abs(b.off) > Math.abs(a.off) ? b : a));
    return `No single curve follows the counts: the closest is ${curve.shape.label}, and over ${span} the point at ` +
      `n = ${off.n.toLocaleString()} is ${pct(off.off)} ${off.off > 0 ? 'above' : 'below'} it. The points are the measurement; ` +
      `the curve is only the nearest shape.${left}`;
  }
  if (curve.worst <= POOR_FIT) {
    return `The points land on ${curve.shape.label}: scaled to ${span}, none of them more than ${pct(curve.worst)} off the curve.${left}`;
  }
  const off = curve.drift.reduce((a, b) => (Math.abs(b.off) > Math.abs(a.off) ? b : a));
  return `The points do not land on ${curve.shape.label}: over ${span}, the count measured at n = ${off.n.toLocaleString()} ` +
    `is ${pct(off.off)} ${off.off > 0 ? 'above' : 'below'} the curve.${left}`;
}

/** The size this recording ran at: the value the analysis named as the input size, read from the last snapshot, with
 * the lines the recording ran. Null when the recording cannot say: no size name, a run that stopped early or started
 * part way in, or a variable that is not a whole number at the end. */
export function recordingPoint(trace: Trace, size: string | null): CurvePoint | null {
  if (!size || !trace.complete || trace.status !== 'ok' || trace.start_line !== undefined || !trace.events.length) return null;
  const last = trace.events[trace.events.length - 1];
  const frame = last.frames.find((f) => f.depth === 0) ?? last.frames[0];
  const value = frame?.locals?.[size];
  if (!value || value.kind !== 'scalar' || typeof value.value !== 'number') return null;
  const n = value.value;
  if (!Number.isInteger(n) || n < 1) return null;
  const work = trace.events.reduce((s, e) => s + (e.event === 'line' ? 1 : 0), 0);
  return work > 0 ? { n, work, from: 'recording' } : null;
}
