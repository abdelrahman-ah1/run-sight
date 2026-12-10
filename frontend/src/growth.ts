// The growth estimate: run a program at several input sizes (POST /api/count), then name the curve that fits how its
// work grows. Pure functions only (finding the size in the source, the sizes to try, the fit); Growth.tsx runs them.
//
// Honest by construction: the result is an estimate from the sizes actually run, it says so, and when two curves fit
// almost equally well it says it cannot tell them apart. "Work" is lines run (or calls), not seconds, so it does not
// depend on how fast the machine is.

// ---------------------------------------------------------------- the input size in the source
export interface LoopSpan {
  from: number; to: number;     // 1-based: the loop's head line through the last line of its body
  nested: boolean;              // the loop sits inside another loop, so the work grows with the product
}
export interface SizeLiteral {
  start: number; end: number;   // character offsets of the number in the source
  line: number;                 // 1-based
  value: number;
  context: string;              // the line, trimmed, for the menu
  loop?: LoopSpan;              // set when the number is a loop bound: the lines the loop runs over
  score: number;                // higher = more likely to be the input size
}
// A list or array literal of whole numbers (`[5, 2, 9]`, `{3, 1, 2}`). Its length is the size of the data the program
// works on, so growing it measures the work when nothing in the code says n.
export interface CollectionLiteral {
  start: number; end: number;   // [start, end): the whole literal, brackets included
  line: number;
  length: number;
  order: 'up' | 'down' | 'mixed';   // how its numbers run, so the grown list keeps the shape the program expects
  context: string;
  score: number;
}
interface Scanned { literals: SizeLiteral[]; collections: CollectionLiteral[] }

// One pass over the source, skipping strings and comments: the whole numbers that could be the input size, and the
// literals of numbers. A number inside such a literal is a value, not a size, so it is never offered as one.
function scan(source: string, language: 'python' | 'cpp'): Scanned {
  const literals: SizeLiteral[] = [], collections: CollectionLiteral[] = [];
  const loops = loopSpans(source, language);
  const mainAt = language === 'cpp' ? source.search(/\bint\s+main\s*\(/) : -1;
  const stack: boolean[] = [];   // per open bracket: does it hold a literal of values?
  let i = 0, line = 1;
  const isId = (c: string | undefined) => !!c && /[A-Za-z0-9_.]/.test(c);
  const lineAt = (at: number) => { const s = source.lastIndexOf('\n', at - 1) + 1, e = source.indexOf('\n', at); return source.slice(s, e < 0 ? undefined : e); };
  const top = (at: number) => (language === 'python' ? !/^\s/.test(lineAt(at)) : mainAt >= 0 && at > mainAt);
  // `[` or `{` opens a literal of values, not an index (`a[i]`), a call (`f(`) or a block (`{`).
  const opensLiteral = (c: string, at: number) => {
    let j = at - 1;
    while (j >= 0 && /\s/.test(source[j])) j--;
    const p = source[j];
    return c === '[' ? !(isId(p) || p === ')' || p === ']' || p === '}') : p === '=' || p === ',' || p === '(' || p === '[' || p === '{';
  };
  const closesAt = (at: number) => {   // the index of the bracket that closes the one at `at`, or -1
    let depth = 0;
    for (let j = at; j < source.length; j++) {
      const ch = source[j];
      if (ch === '[' || ch === '{' || ch === '(') depth++;
      else if (ch === ']' || ch === '}' || ch === ')') { depth--; if (depth === 0) return j; }
    }
    return -1;
  };
  // The numbers of a literal that holds nothing but whole numbers, or null when it holds anything else.
  const numbers = (text: string) => {
    const parts = text.split(',').map((x) => x.trim()).filter((x) => x.length > 0);
    return parts.length > 0 && parts.every((x) => /^\d+$/.test(x)) ? parts.map(Number) : null;
  };
  const orderOf = (xs: number[]): CollectionLiteral['order'] =>
    (xs.every((x, k) => k === 0 || x >= xs[k - 1]) ? 'up' : xs.every((x, k) => k === 0 || x <= xs[k - 1]) ? 'down' : 'mixed');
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
    if (c === '[' || c === '{') {
      const isLiteral = opensLiteral(c, i), close = isLiteral ? closesAt(i) : -1;
      if (close > i) {
        const found = numbers(source.slice(i + 1, close));
        if (found && found.length >= 2) {
          collections.push({ start: i, end: close + 1, line, length: found.length, order: orderOf(found),
            context: lineAt(i).trim(), score: (top(i) ? 2 : 0) + (found.length >= 3 ? 0.5 : 0) });
          line += (source.slice(i, close).match(/\n/g) ?? []).length;   // its numbers are values, so skip them
          i = close + 1; continue;
        }
      }
      stack.push(isLiteral); i++; continue;
    }
    if (c === ']' || c === '}' || c === ')') { stack.pop(); i++; continue; }
    if (/[0-9]/.test(c) && !isId(source[i - 1])) {
      let j = i;
      while (j < source.length && /[0-9]/.test(source[j])) j++;
      if (!isId(source[j]) && !/[eExXbBoO]/.test(source[j] ?? '') && !stack.some(Boolean)) {
        const value = Number(source.slice(i, j));
        if (value >= 1 && value <= 1_000_000) {
          const before = source.slice(source.lastIndexOf('\n', i - 1) + 1, i).replace(/\s+$/, ''), prev = before.at(-1);
          const inCall = prev === '(' || prev === ',';
          const assigned = /^\s*(?:[A-Za-z_]\w*\s+)?[A-Za-z_]\w*\s*=\s*$/.test(before);
          literals.push({ start: i, end: j, line, value, context: lineAt(i).trim(), loop: loops.get(line),
            score: (inCall ? 2 : assigned ? 1.5 : 0) + (top(i) ? 2 : 0) });
        }
      }
      i = j; continue;
    }
    i++;
  }
  return { literals, collections };
}

// The lines each loop covers, by the line its head is on: the head through the last line of its body. Python by
// indentation, C++ by the braces after the head. A one-line loop (`for i in range(10): total += i`) covers that one
// line, so its span is a single line and reads as "line 10".
function loopSpans(source: string, language: 'python' | 'cpp'): Map<number, LoopSpan> {
  const lines = source.split('\n');
  const heads = language === 'python' ? /^(for|while)\b/ : /\b(for|while)\s*\(/;
  const spans: { head: number; to: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!heads.test(lines[i].trimStart())) continue;
    let to = i;
    if (language === 'python') {
      const indent = lines[i].length - lines[i].trimStart().length;
      for (let j = i + 1; j < lines.length; j++) {
        const text = lines[j].trimStart();
        if (!text || text.startsWith('#')) continue;           // a blank line or a comment does not end the body
        if (lines[j].length - text.length <= indent) break;
        to = j;
      }
    } else {
      const open = lines[i].indexOf('{', lines[i].indexOf('('));
      if (open < 0) {                                          // no braces: the body is the next line
        for (let j = i + 1; j < lines.length; j++) if (lines[j].trim()) { to = j; break; }
      } else {
        let depth = 0;
        outer: for (let j = i; j < lines.length; j++) {
          for (let k = j === i ? open : 0; k < lines[j].length; k++) {
            if (lines[j][k] === '{') depth++;
            else if (lines[j][k] === '}' && --depth === 0) { to = j; break outer; }
          }
        }
      }
    }
    spans.push({ head: i + 1, to: to + 1 });
  }
  const byHead = new Map<number, LoopSpan>();
  for (const s of spans) byHead.set(s.head, { from: s.head, to: s.to, nested: spans.some((o) => o.head < s.head && o.to >= s.head) });
  return byHead;
}

// Whole-number literals outside strings, comments and literals of values, most likely input size first: an argument of
// a call on a top-level line (Python: not indented; C++: inside main) such as the 8 in `answer = fib(8)`, then other
// call arguments and top-level assignments (`n = 20`), then the rest.
const byScore = (a: { score: number; start: number }, b: { score: number; start: number }) => b.score - a.score || b.start - a.start;
export function findSizeLiterals(source: string, language: 'python' | 'cpp'): SizeLiteral[] {
  return scan(source, language).literals.sort(byScore);
}
// The literals of numbers the program works on, the longest first: the data a program that reads no input is given.
export function findCollectionLiterals(source: string, language: 'python' | 'cpp'): CollectionLiteral[] {
  return scan(source, language).collections.sort((a, b) => b.score - a.score || b.length - a.length || b.start - a.start);
}

export const withSize = (source: string, at: SizeLiteral, n: number) => source.slice(0, at.start) + String(n) + source.slice(at.end);

// 1..n shuffled the same way every time, so the same size always measures the same program.
function shuffled(n: number): number[] {
  const out = Array.from({ length: n }, (_, k) => k + 1);
  let x = 12345;
  for (let k = n - 1; k > 0; k--) {
    x = (x * 1103515245 + 12345) % 2147483648;
    const j = x % (k + 1);
    [out[k], out[j]] = [out[j], out[k]];
  }
  return out;
}
// The same literal holding n numbers, keeping the order its numbers were in: a sorted list stays sorted (a binary
// search keeps working), a descending one stays descending, and anything else becomes the same shuffled run each time.
export function withCollection(source: string, at: CollectionLiteral, n: number): string {
  const items = at.order === 'up' ? Array.from({ length: n }, (_, k) => k + 1)
    : at.order === 'down' ? Array.from({ length: n }, (_, k) => n - k) : shuffled(n);
  return source.slice(0, at.start) + source[at.start] + items.join(', ') + source[at.end - 1] + source.slice(at.end);
}

// What the measurement varies, the most likely size first: the input the program reads (only when it reads one), then
// a number in its code (a loop bound, a recursion depth, a call argument), then the length of a list of numbers it
// works on. The reader can pick another; the first is what "Measure growth" uses without a choice.
export type SizeKnob =
  | { kind: 'stdin'; label: string }
  | { kind: 'literal'; label: string; at: SizeLiteral }
  | { kind: 'collection'; label: string; at: CollectionLiteral };

// "line 12", or the lines the loop runs over when the number is its bound.
export const span = (at: SizeLiteral) => (at.loop ? (at.loop.from === at.loop.to ? `line ${at.loop.from}` : `lines ${at.loop.from}-${at.loop.to}`) + (at.loop.nested ? ' (nested)' : '') : `line ${at.line}`);
export function findSizeKnobs(source: string, language: 'python' | 'cpp'): SizeKnob[] {
  const knobs: SizeKnob[] = [];
  if (readsInput(source, language)) knobs.push({ kind: 'stdin', label: 'the input it reads (stdin)' });
  for (const at of findSizeLiterals(source, language)) knobs.push({ kind: 'literal', at, label: `${span(at)}: ${at.value} in ${at.context.slice(0, 40)}` });
  for (const at of findCollectionLiterals(source, language)) knobs.push({ kind: 'collection', at, label: `line ${at.line}: the ${at.length} items in ${at.context.slice(0, 40)}` });
  return knobs;
}

// The program as it has to be run to measure size n, and the input it gets: nothing to change for the input it reads.
export function withKnob(source: string, knob: SizeKnob, n: number): { source: string; stdin?: string } {
  if (knob.kind === 'literal') return { source: withSize(source, knob.at, n) };
  if (knob.kind === 'collection') return { source: withCollection(source, knob.at, n) };
  return { source, stdin: `${n}\n` };
}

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
export function lnFactorial(n: number): number {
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

// ---------------------------------------------------------------- what one measurement hands on
// Which measure is being counted: the lines that ran, or the calls made.
export type Metric = 'lines' | 'calls';
// One measurement run, in the form the rest of the tab uses it: the sizes it ran, the counts at each, and every line's
// own counts at each size. The last part is what lets the Cost tab measure the class of a single line instead of
// reading it off the code.
export interface LineSeries { line: number; points: Point[] }
export interface SweepReport {
  knob: string;                 // what was varied, in words: "the number on line 6: answer = fib(5)"
  points: Point[];              // lines run at every size that finished
  perLine: LineSeries[];
}
// What a size knob is, for a sentence: the input the program reads, the length of a list, or one number in the code.
export function knobLabel(k: SizeKnob): string {
  if (k.kind === 'stdin') return 'the input it reads';
  if (k.kind === 'collection') return `the length of the list on line ${k.at.line}`;
  return `the number on line ${k.at.line}: ${k.at.context.trim().replace(/:$/, '').slice(0, 40)}`;
}

// ---------------------------------------------------------------- one line's own growth
// The class of the whole program is measured from the counts at each size, so the class of a single line can be measured
// the same way, from that line's own counts. Nothing is read off the code, and a line whose count never moves is named
// constant instead of being given the class of the loop around it.
export interface LineGrowth { line: number; points: Point[]; growth: Growth | null }
// Four sizes are the least a curve can be fitted to and still be a measurement rather than a guess: a line that ran at
// fewer keeps its counts and gets no class.
export const LEAST_SIZES = 4;
export function fitLines(series: readonly LineSeries[]): LineGrowth[] {
  const out: LineGrowth[] = series.map((s) => {
    const points = s.points.filter((p) => p.n >= 1 && p.work >= 0).sort((a, b) => a.n - b.n);
    return { line: s.line, points, growth: points.length >= LEAST_SIZES ? fitGrowth(points) : null };
  });
  const rank = (g: LineGrowth) => (g.growth && g.growth.enough && !g.growth.poor ? MAIN_CLASSES.indexOf(g.growth.best.model) : -1);
  return out.sort((a, b) => rank(b) - rank(a) || a.line - b.line);
}
// The class a line's own counts support, or null when they support none (too few sizes, or no curve fits).
export const lineClass = (g: LineGrowth): ModelId | null =>
  (g.growth && g.growth.enough && !g.growth.poor ? g.growth.best.model : null);
// What the line did, in its own counts: the two ends, and how much the count grew between them.
export function lineWhy(g: LineGrowth, word: string): string {
  const pts = g.points;
  if (pts.length === 0) return `never ran`;
  const first = pts[0], last = pts[pts.length - 1];
  const ends = first === last ? `ran ${first.work.toLocaleString()} time${first.work === 1 ? '' : 's'} at n = ${first.n.toLocaleString()}`
    : `ran ${first.work.toLocaleString()} at n = ${first.n.toLocaleString()} and ${last.work.toLocaleString()} at n = ${last.n.toLocaleString()}`;
  const cls = lineClass(g);
  if (!cls) return `${ends} over ${pts.length} size${pts.length === 1 ? '' : 's'}: too few to name a class`;
  const fit = g.growth!.best;
  if (cls === 'exponential') return `${ends}: ×${fit.base!.toFixed(2)} for each +1 to n`;
  if (cls === 'n!') return `${ends}: ×n for each +1 to n`;
  const doubling = g.growth!.doubling;
  return doubling ? `${ends}: ×${doubling.ratio.toFixed(1)} from n = ${doubling.from.toLocaleString()} to ${doubling.to.toLocaleString()}` : ends;
}
// The work did not move at all across the larger sizes run, so the number being varied is not what the program grows
// with. Worth saying out loud: a flat measurement and a class read from the code then contradict each other for a reason
// the reader cannot see from the graph alone. Only the larger half counts: the smallest sizes carry a program's fixed
// start-up work, which moves for reasons that have nothing to do with the size.
export function flatWork(points: readonly Point[]): boolean {
  const sorted = points.filter((p) => p.work > 0).sort((a, b) => a.n - b.n);
  if (sorted.length < LEAST_SIZES) return false;
  const values = sorted.slice(Math.floor(sorted.length / 2)).map((p) => p.work);
  return values.length >= LEAST_SIZES && Math.max(...values) <= Math.min(...values) * 1.05;
}
