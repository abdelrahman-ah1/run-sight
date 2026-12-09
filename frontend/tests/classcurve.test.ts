import { describe, expect, it } from 'vitest';
import { classCurve, describeCurve, fitCurve, parseShape, recordingPoint } from '../src/classcurve';
import { fitGrowth } from '../src/growth';
import type { CurvePoint } from '../src/classcurve';
import type { Trace, TraceEvent } from '../src/types';

const at = (label: string, n: number) => Math.exp(parseShape(label)!.ln(n));

describe('the curve the measurement gives', () => {
  const sweep = (f: (n: number) => number) => [4, 6, 8, 10, 12, 16, 20, 24].map((n) => ({ n, work: f(n), from: 'sweep' as const }));
  it('is the fitted shape, drawn through the points and labelled as a fit', () => {
    const points = sweep((n) => n * n + 2 * n);
    const curve = fitCurve(fitGrowth(points).best, points)!;
    expect(curve.source).toBe('measured');
    expect(curve.shape.label).toBe('n² (quadratic)');
    expect(describeCurve(curve)).toContain('fitted to the counts measured one by one');
    expect(describeCurve(curve)).toContain('every point sits on it');
  });
  it('an exponential is drawn over the sizes that ran, and the note gives the miss in proportion', () => {
    const points = sweep((n) => 3 * 1.62 ** n);
    const curve = fitCurve(fitGrowth(points).best, points)!;
    expect(curve.shape.label).toMatch(/^exponential/);
    expect(curve.at(20)).toBeGreaterThan(curve.at(10));
    expect(describeCurve(curve)).toMatch(/every point sits on it|none of the points is more than \d+% off it/);
  });
  it('one size is not a curve', () => {
    expect(fitCurve(fitGrowth(sweep((n) => n)).best, sweep((n) => n).slice(0, 1))).toBeNull();
  });
});
const pts = (ns: number[], f: (n: number) => number, from: 'recording' | 'sweep' = 'sweep'): CurvePoint[] =>
  ns.map((n) => ({ n, work: f(n), from }));

describe('the class labels the analysis writes, as shapes', () => {
  it('reads the powers of n, including the ones no course lists', () => {
    expect(at('n', 8)).toBeCloseTo(8, 6);
    expect(at('n²', 8)).toBeCloseTo(64, 6);
    expect(at('n³', 8)).toBeCloseTo(512, 6);
    expect(at('√n', 16)).toBeCloseTo(4, 6);
    expect(at('n^4', 2)).toBeCloseTo(16, 6);
    expect(at('n^1.5', 4)).toBeCloseTo(8, 6);
    expect(at('n^(3/2)', 4)).toBeCloseTo(8, 6);
  });
  it('reads a factor of log n, alone or beside a power of n', () => {
    expect(at('log n', 8)).toBeCloseTo(3, 6);
    expect(at('log² n', 8)).toBeCloseTo(9, 6);
    expect(at('n log n', 8)).toBeCloseTo(24, 6);
    expect(at('n log² n', 8)).toBeCloseTo(72, 6);
  });
  it('reads the two shapes a double cannot hold, in logarithms', () => {
    expect(at('exponential', 10)).toBeCloseTo(1024, 3);
    expect(parseShape('exponential')!.label).toBe('2ⁿ');          // the code gives no base, so it is drawn as 2ⁿ
    expect(at('n!', 10)).toBeCloseTo(3628800, 0);
    expect(parseShape('n!')!.log).toBe(true);
    expect(parseShape('exponential')!.log).toBe(true);
    expect(parseShape('n²')!.log).toBe(false);
  });
  it('keeps a constant flat, and refuses a label it does not know', () => {
    expect(at('constant', 5)).toBe(at('constant', 500));
    expect(parseShape('quadratic')).toBeNull();
    expect(parseShape('')).toBeNull();
  });
});

describe('the curve the measurements are drawn against', () => {
  it('passes through points that follow the class, with no miss to report', () => {
    const curve = classCurve('n²', pts([2, 4, 8, 16], (n) => 3 * n * n))!;
    expect(curve.worst).toBeLessThan(1e-9);
    expect(curve.points).toHaveLength(4);
    expect(describeCurve(curve)).toContain('land on n²');
  });
  it('scales to the measurements: a run doing more work per step moves the curve, not its shape', () => {
    const once = classCurve('n²', pts([2, 4, 8], (n) => n * n))!;
    const twice = classCurve('n²', pts([2, 4, 8], (n) => 2 * n * n))!;
    expect(twice.at(8) / once.at(8)).toBeCloseTo(2, 6);
    expect(twice.worst).toBeCloseTo(once.worst, 9);
  });
  it('says so when the measurements grow faster than the class the code gave', () => {
    const curve = classCurve('n²', pts([2, 4, 8, 16, 32], (n) => n ** 3))!;
    expect(curve.worst).toBeGreaterThan(0.15);
    const note = describeCurve(curve);
    expect(note).toContain('do not land on n²');
    expect(note).toContain('above the curve');
  });
  it('with one size, passes through it by construction and says the class is not yet checked', () => {
    const curve = classCurve('n log n', pts([6], () => 88, 'recording'))!;
    expect(curve.at(6)).toBeCloseTo(88, 6);
    const note = describeCurve(curve);
    expect(note).toContain('One size measured');
    expect(note).toContain('this recording, n = 6: 88 lines run');
    expect(note).toContain('measure growth');
  });
  it('without any size, keeps the class\'s own count so the shape still draws', () => {
    const curve = classCurve('n²', [])!;
    expect(curve.at(8)).toBeCloseTo(64, 6);
    expect(describeCurve(curve)).toContain('No size has been measured yet');
  });
  it('asks for a log axis when the class or the counts outrun a linear one', () => {
    expect(classCurve('n!', pts([3, 6, 9], (n) => at('n!', n)))!.log).toBe(true);
    expect(classCurve('n', pts([2, 4, 8], (n) => n))!.log).toBe(false);
    expect(classCurve('n', pts([1, 4, 16, 64, 128], (n) => 3 * n))!.log).toBe(true);   // a hundredfold span of counts
  });
  it('with six sizes or more, the smallest third is left out: start-up work is not growth', () => {
    // A loop that costs 5 lines a step, after a few hundred lines of setting up: the small sizes are not the class.
    const curve = classCurve('n', pts([1, 2, 4, 8, 16, 32, 64, 128], (n) => (n < 4 ? 300 : 5 * n)))!;
    expect(curve.points).toHaveLength(8);
    expect(curve.fitted.map((p) => p.n)).toEqual([4, 8, 16, 32, 64, 128]);
    expect(curve.worst).toBeLessThan(1e-9);
    expect(describeCurve(curve)).toContain('scaled to the 6 larger sizes');
    expect(describeCurve(curve)).toContain('The 2 smallest sizes are left out');
  });
  it('with fewer than six sizes, every point counts', () => {
    const curve = classCurve('n', pts([1, 2, 4, 8, 16], (n) => 5 * n))!;
    expect(curve.fitted).toHaveLength(5);
    expect(describeCurve(curve)).toContain('scaled to 5 sizes');
    expect(describeCurve(curve)).not.toContain('left out');
  });
  it('a class it cannot read gives no curve at all, rather than a wrong one', () => {
    expect(classCurve('quadratic', pts([2, 4], (n) => n))).toBeNull();
  });
});

describe('the size this recording ran at', () => {
  const event = (line: number, locals: Record<string, unknown>): TraceEvent => ({
    step: line, event: 'line', line, frames: [{ depth: 0, function: '<module>', line, locals } as TraceEvent['frames'][0]],
    heap: {}, stdout: '', stderr: '', truncated: [],
  });
  const trace = (events: TraceEvent[], extra: Partial<Trace> = {}): Trace => ({
    schema_version: 'codeviz.trace/1.0', source: 'n = int(input())', runtime: { implementation: 'CPython', version: '3.12' },
    limits: { wall_seconds: 2, events: 500, output_chars: 8192 }, events, status: 'ok', complete: true, ...extra,
  });
  const scalar = (value: number) => ({ kind: 'scalar', type: 'int', value });

  it('reads the size variable from the last snapshot, with the lines the recording ran', () => {
    const t = trace([event(1, { n: scalar(6) }), event(2, { n: scalar(6) }), event(3, { n: scalar(6) })]);
    expect(recordingPoint(t, 'n')).toEqual({ n: 6, work: 3, from: 'recording' });
  });
  it('says nothing when the recording cannot say: no size name, a short run, a start line, or not a whole number', () => {
    const t = trace([event(1, { n: scalar(6) }), event(2, { n: scalar(6) })]);
    expect(recordingPoint(t, null)).toBeNull();
    expect(recordingPoint(t, 'size')).toBeNull();
    expect(recordingPoint(t, 'n')).not.toBeNull();
    expect(recordingPoint(trace([event(1, { n: scalar(6) })], { complete: false }), 'n')).toBeNull();
    expect(recordingPoint(trace([event(1, { n: scalar(6) })], { status: 'trace_limit' }), 'n')).toBeNull();
    expect(recordingPoint(trace([event(1, { n: scalar(6) })], { start_line: 3 }), 'n')).toBeNull();
    expect(recordingPoint(trace([event(1, { n: scalar(6.5) })]), 'n')).toBeNull();
    expect(recordingPoint(trace([event(1, { n: { kind: 'ref', id: 'o1' } })]), 'n')).toBeNull();
    expect(recordingPoint(trace([]), 'n')).toBeNull();
  });
});
