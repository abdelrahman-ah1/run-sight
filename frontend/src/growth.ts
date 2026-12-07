// The growth estimate: run a program at several input sizes (POST /api/count), then name the curve that fits how its
// work grows. Pure functions only (finding the size in the source, the sizes to try, the fit); Growth.tsx runs them.
//
// Honest by construction: the result is an estimate from the sizes actually run, it says so, and when two curves fit
// almost equally well it says it cannot tell them apart. "Work" is lines run (or calls), not seconds, so it does not
// depend on how fast the machine is.

// ---------------------------------------------------------------- the input size in the source
export interface SizeLiteral {
  start: number; end: number;   // character offsets of the number in the source
  line: number;                 // 1-based
  value: number;
  context: string;              // the line, trimmed, for the menu
  score: number;                // higher = more likely to be the input size
}

// Whole-number literals outside strings and comments, most likely input size first: an argument of a call on a
// top-level line (Python: not indented; C++: inside main) such as the 8 in `answer = fib(8)`, then other call
// arguments and top-level assignments (`n = 20`), then the rest.
export function findSizeLiterals(source: string, language: 'python' | 'cpp'): SizeLiteral[] {
  const out: SizeLiteral[] = [];
  const mainAt = language === 'cpp' ? source.search(/\bint\s+main\s*\(/) : -1;
  let i = 0, line = 1;
  const isId = (c: string | undefined) => !!c && /[A-Za-z0-9_.]/.test(c);
  while (i < source.length) {
    const c = source[i], two = source.slice(i, i + 2), three = source.slice(i, i + 3);
    if (c === '\n') { line++; i++; continue; }
    if (language === 'python' && c === '#') { while (i < source.length && source[i] !== '\n') i++; continue; }
    if (language === 'cpp' && two === '//') { while (i < source.length && source[i] !== '\n') i++; continue; }
    if (language === 'cpp' && two === '/*') { const e = source.indexOf('*/', i + 2); const stop = e < 0 ? source.length : e + 2; line += (source.slice(i, stop).match(/\n/g) ?? []).length; i = stop; continue; }
    if (language === 'python' && (three === '"""' || three === "'''")) { const e = source.indexOf(three, i + 3); const stop = e < 0 ? source.length : e + 3; line += (source.slice(i, stop).match(/\n/g) ?? []).length; i = stop; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < source.length && source[j] !== c && source[j] !== '\n') j += source[j] === '\\' ? 2 : 1;
      i = j + 1; continue;
    }
    if (/[0-9]/.test(c) && !isId(source[i - 1])) {
      let j = i;
      while (j < source.length && /[0-9]/.test(source[j])) j++;
      if (!isId(source[j]) && !/[eExXbBoO]/.test(source[j] ?? '')) {
        const value = Number(source.slice(i, j));
        if (value >= 1 && value <= 1_000_000) {
          const lineStart = source.lastIndexOf('\n', i - 1) + 1, lineEnd = source.indexOf('\n', i), text = source.slice(lineStart, lineEnd < 0 ? undefined : lineEnd);
          const before = source.slice(lineStart, i).replace(/\s+$/, ''), prev = before.at(-1);
          const inCall = prev === '(' || prev === ',';
          const top = language === 'python' ? !/^\s/.test(text) : mainAt >= 0 && i > mainAt;
          const assigned = /^\s*(?:[A-Za-z_]\w*\s+)?[A-Za-z_]\w*\s*=\s*$/.test(before);
          out.push({ start: i, end: j, line, value, context: text.trim(), score: (inCall ? 2 : assigned ? 1.5 : 0) + (top ? 2 : 0) });
        }
      }
      i = j; continue;
    }
    i++;
  }
  return out.sort((a, b) => b.score - a.score || b.start - a.start);
}

export const withSize = (source: string, at: SizeLiteral, n: number) => source.slice(0, at.start) + String(n) + source.slice(at.end);

// Does the program read its input? Then the growth estimate can run the entire main at each size and hand it that size on
// stdin, instead of replacing a number in the code. A comment or a string that mentions input() counts too: this only
// picks the default scope, and the reader can switch it.
export function readsInput(source: string, language: 'python' | 'cpp'): boolean {
  return language === 'cpp'
    ? /\bcin\b|\bscanf\s*\(|\bgetline\s*\(|\bfgets\s*\(|\bgetchar\s*\(/.test(source)
    : /\binput\s*\(|\bsys\.stdin\b/.test(source);
}

// Sizes to try, smallest first. The runner stops early (a failure, a slow run, the time budget), so the list is long.
export const SIZES = [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32, 40, 48, 64, 80, 96, 128, 160, 192, 256, 320, 384, 512,
  640, 768, 1024, 1280, 1536, 2048, 2560, 3072, 4096, 5120, 6144, 8192, 10240, 12288, 16384, 24576, 32768, 49152, 65536];

// ---------------------------------------------------------------- the fit
export interface Point { n: number; work: number }
export type ModelId = 'constant' | 'log n' | '√n' | 'n' | 'n log n' | 'n²' | 'n³' | 'exponential' | 'n!';
export interface Fit {
  model: ModelId; a: number; b: number; base?: number; error: number; predict: (n: number) => number;
  logPredict?: (n: number) => number;   // ln of the predicted work, for a curve that outgrows a double (n!)
}
export interface Growth {
  ranking: Fit[];               // best first
  best: Fit;
  weak: Fit[];                  // curves whose own term never carries most of the work at these sizes: tried, not named
  close?: Fit;                  // a second curve that fits almost as well: the sizes run cannot tell them apart
  doubling?: { from: number; to: number; ratio: number };   // the largest n -> 2n pair that was run
  exponent?: number;            // measured slope of log(work) against log(n) over the sizes judged: "about n^1.5"
  enough: boolean;              // at least 4 different sizes
  narrow: boolean;              // the sizes span less than three doublings (largest < 8 x smallest): any verdict is shaky
  poor: boolean;                // even the best curve is off by more than about 15%: no named curve fits, use the exponent
}
// A named curve that really is the shape fits counts from a real program to within a few percent; beyond this
// distance (in logarithms, about 15%) none of them is the shape and the measured exponent is the honest answer.
export const POOR_FIT = 0.15;

const log2 = (n: number) => Math.log2(Math.max(1, n));
const SHAPES: Record<Exclude<ModelId, 'exponential' | 'n!'>, (n: number) => number> = {
  constant: () => 1, 'log n': log2, '√n': Math.sqrt, n: (n) => n, 'n log n': (n) => n * log2(n), 'n²': (n) => n * n, 'n³': (n) => n * n * n,
};
// ln(n!): summed exactly for small n, then Stirling's series. n! passes what a double can hold at n = 171, so the
// factorial curve is fitted and judged in logarithms from end to end.
function lnFactorial(n: number): number {
  if (n <= 1) return 0;
  if (n < 16) { let s = 0; for (let k = 2; k <= n; k++) s += Math.log(k); return s; }
  return n * Math.log(n) - n + 0.5 * Math.log(2 * Math.PI * n) + 1 / (12 * n) - 1 / (360 * n ** 3);
}

// Least squares for work = a + b * x (b must be positive: the work grows with this shape).
function line(xs: number[], ys: number[]): { a: number; b: number } | null {
  const m = xs.length, mx = xs.reduce((s, x) => s + x, 0) / m, my = ys.reduce((s, y) => s + y, 0) / m;
  const sxx = xs.reduce((s, x) => s + (x - mx) ** 2, 0), sxy = xs.reduce((s, x, k) => s + (x - mx) * (ys[k] - my), 0);
  if (sxx === 0) return null;
  const b = sxy / sxx;
  return b > 0 ? { a: my - b * mx, b } : null;
}
// Least squares with three terms (rows of [1, n, shape(n)]), by the normal equations; null when they are singular.
function solve3(rows: number[][], ys: number[]): number[] | null {
  const m = [0, 1, 2].map((i) => [0, 1, 2].map((j) => rows.reduce((s, r) => s + r[i] * r[j], 0)).concat(rows.reduce((s, r, k) => s + r[i] * ys[k], 0)));
  for (let col = 0; col < 3; col++) {
    const piv = [col, col + 1, col + 2].filter((r) => r < 3).reduce((x, y) => (Math.abs(m[y][col]) > Math.abs(m[x][col]) ? y : x));
    if (Math.abs(m[piv][col]) < 1e-12) return null;
    [m[col], m[piv]] = [m[piv], m[col]];
    for (let r = 0; r < 3; r++) if (r !== col) { const f = m[r][col] / m[col][col]; for (let k = col; k < 4; k++) m[r][k] -= f * m[col][k]; }
  }
  return [0, 1, 2].map((i) => m[i][3] / m[i][i]);
}

// Root-mean-square distance in logarithms: a curve is judged by how far off it is in proportion, so a miss of 10% counts
// the same at every size, and a curve that predicts no work or less (possible with the offset a) is ruled out. A curve
// fitted in logarithms (n!) hands in its own ln(work), which is also the only way to score one that overflows.
const logError = (pts: Point[], f: (n: number) => number, logF?: (n: number) => number) =>
  Math.sqrt(pts.reduce((s, p) => {
    const q = logF ? logF(p.n) : f(p.n) > 0 ? Math.log(f(p.n)) : NaN;
    return s + (Number.isFinite(q) ? (q - Math.log(Math.max(1, p.work))) ** 2 : 100);
  }, 0) / pts.length);

export function fitGrowth(points: readonly Point[]): Growth {
  const all = points.filter((p) => p.n >= 1 && p.work >= 0).sort((x, y) => x.n - y.n);
  // Growth is about large inputs: with six sizes or more, the smallest third (where fixed start-up work dominates) is
  // left out of the fit and the scoring.
  const pts = all.length >= 6 ? all.slice(Math.floor(all.length / 3)) : all;
  const fits: Fit[] = [], weak: Fit[] = [];
  const ys = pts.map((p) => p.work);
  const mean = ys.reduce((s, y) => s + y, 0) / Math.max(1, ys.length);
  fits.push({ model: 'constant', a: mean, b: 0, error: logError(pts, () => mean), predict: () => mean });
  for (const model of ['log n', '√n', 'n'] as const) {
    const shape = SHAPES[model], ab = line(pts.map((p) => shape(p.n)), ys);
    if (!ab) continue;
    const predict = (n: number) => ab.a + ab.b * shape(n);
    fits.push({ model, ...ab, error: logError(pts, predict), predict });
  }
  // Faster-growing curves also carry a linear term, as real programs do (a quadratic chain scan plus a fixed amount of
  // work per insert is c·n² + b·n): work = a + b·n + c·shape(n). The curve only counts when its own term is at least
  // three quarters of the predicted work at the largest size run; otherwise the measurements do not show that growth
  // (n^1.5 imitated by a + b·n + c·n² leaves c·n² only about half of the work).
  const nMax = Math.max(...pts.map((p) => p.n));
  for (const model of ['n log n', 'n²', 'n³'] as const) {
    const shape = SHAPES[model];
    let a: number, b: number, c: number;
    const three = solve3(pts.map((p) => [1, p.n, shape(p.n)]), ys);
    if (three && three[1] >= 0 && three[2] > 0) [a, b, c] = three;
    else { const ab = line(pts.map((p) => shape(p.n)), ys); if (!ab) continue; [a, b, c] = [ab.a, 0, ab.b]; }
    const predict = (n: number) => a + b * n + c * shape(n);
    const fit: Fit = { model, a, b: c, error: logError(pts, predict), predict };
    if (c * shape(nMax) < 0.75 * predict(nMax)) { weak.push(fit); continue; }
    fits.push(fit);
  }
  // Exponential: base and scale both from the straight line ln(work) = ln(scale) + n·ln(base) over the larger half of
  // the sizes. Fitting the scale on raw values instead let the largest size outweigh all others (fib at n = 32 is ~14
  // million lines), and the tiny rounding in the base turned into an offset far off at the small sizes: exact fib counts
  // then scored as "no simple curve" once a fast machine reached n = 32.
  const upper = pts.filter((p) => p.work > 0).slice(Math.floor(pts.length / 2));
  if (upper.length >= 2) {
    const slope = line(upper.map((p) => p.n), upper.map((p) => Math.log(p.work)));
    const base = slope ? Math.exp(slope.b) : 0;
    if (slope && base > 1.05 && Math.max(...pts.map((p) => p.n)) * Math.log(base) < 700) {
      const scale = Math.exp(slope.a);
      const predict = (n: number) => scale * base ** n;
      fits.push({ model: 'exponential', a: 0, b: scale, base, error: logError(pts, predict), predict });
    }
  }
  // Factorial: work = scale · n^m · n!, fitted in logarithms because n! passes what a double holds at n = 171. The
  // power of n is there because a program that tries every permutation does a few steps per permutation, so its work is
  // n·n! rather than n!; any fixed power of n leaves the class factorial, and without that term real permutation counts
  // were off by 17% and no named curve fitted them.
  const pos = pts.filter((p) => p.work > 0);
  if (pos.length >= 3) {
    const xs = pos.map((p) => Math.log(p.n)), ys2 = pos.map((p) => Math.log(p.work) - lnFactorial(p.n));
    const mx = xs.reduce((s, x) => s + x, 0) / xs.length, my = ys2.reduce((s, y) => s + y, 0) / ys2.length;
    const sxx = xs.reduce((s, x) => s + (x - mx) ** 2, 0), sxy = xs.reduce((s, x, k) => s + (x - mx) * (ys2[k] - my), 0);
    const m = sxx > 0 ? sxy / sxx : 0, c = my - m * mx;
    const logPredict = (n: number) => c + lnFactorial(n) + m * Math.log(Math.max(1, n));
    const predict = (n: number) => Math.exp(logPredict(n));
    fits.push({ model: 'n!', a: c, b: m, error: logError(pts, predict, logPredict), predict, logPredict });
  }
  fits.sort((x, y) => x.error - y.error);
  // Flat work is constant whatever a curve with a tiny slope claims.
  if (ys.length && Math.max(...ys) <= Math.min(...ys) * 1.1) fits.sort((x, y) => Number(y.model === 'constant') - Number(x.model === 'constant'));
  const [best, second] = fits;
  const close = second && second.error <= Math.max(best.error * 1.5, best.error + 0.05) ? second : undefined;
  let doubling: Growth['doubling'];
  const byN = new Map(all.map((p) => [p.n, p.work]));
  for (const p of all) { const w = byN.get(p.n * 2); if (w !== undefined && p.work > 0 && (!doubling || p.n > doubling.from)) doubling = { from: p.n, to: p.n * 2, ratio: w / p.work }; }
  const positive = pts.filter((p) => p.work > 0 && p.n > 1);
  const slope = positive.length >= 2 ? line(positive.map((p) => Math.log(p.n)), positive.map((p) => Math.log(p.work))) : null;
  const ns = all.map((p) => p.n);
  return { ranking: fits, best, weak, close, doubling, exponent: slope?.b, enough: new Set(ns).size >= 4,
    narrow: ns.length > 0 && Math.max(...ns) < 8 * Math.min(...ns), poor: best.error > POOR_FIT };
}

// The main classes, in the order a course lists them: what the estimate tries, and the ladder the Cost tab shows.
export const MAIN_CLASSES: ModelId[] = ['constant', 'log n', '√n', 'n', 'n log n', 'n²', 'n³', 'exponential', 'n!'];

const NAMES: Record<ModelId, string> = {
  constant: 'constant', 'log n': 'log n', '√n': '√n (square root)', n: 'n (linear)', 'n log n': 'n log n',
  'n²': 'n² (quadratic)', 'n³': 'n³ (cubic)', exponential: 'exponential', 'n!': 'n! (factorial)',
};

export const modelLabel = (m: ModelId) => NAMES[m];
export function modelName(f: Fit): string {
  return f.model === 'exponential' ? `exponential (about ${f.base!.toFixed(2)}ⁿ)` : NAMES[f.model];
}
