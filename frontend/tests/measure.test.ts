// The measurement's decisions, with no browser and nothing drawn: which shape the counts are named, what the small sizes
// are left out for, when the section refuses to name a shape, and what it says when the code and the counts disagree.
//
// Every series here is counts a real program produces, rounded to whole lines: the point is that the naming follows the
// numbers, so a wrong class shows up as a failed expectation rather than as a curve nobody checks.
import { describe, expect, it } from 'vitest';
import { fitGrowth, fitLines, flatWork, lineClass, lineWhy } from '../src/growth';
import type { Growth, Point } from '../src/growth';
import { agreementText } from '../src/complexity';
import type { Complexity } from '../src/complexity';

// The sizes the sweep runs, in the same shape: 1, 2, 3, 4, 6, 8 ... 64.
const sizes = [1, 2, 3, 4, 6, 8, 10, 12, 16, 20, 24, 32, 40, 48, 64];
const at = (ns: number[], f: (n: number) => number): Point[] => ns.map((n) => ({ n, work: Math.round(f(n)) }));
const log2 = (n: number) => Math.log2(Math.max(1, n));
const fit = (f: (n: number) => number, ns = sizes) => fitGrowth(at(ns, f));
const factorial = (n: number) => { let f = 1; for (let k = 2; k <= n; k++) f *= k; return f; };

describe('naming the shape of the counts', () => {
  it('a count that never moves is constant', () => {
    const g = fit(() => 7);
    expect(g.best.model).toBe('constant');
    expect(g.poor).toBe(false);
  });

  it('a count that climbs one step per doubling of n is log n', () => {
    // `while n > 1: n //= 2` runs floor(log2 n) times.
    const g = fit((n) => 3 * Math.ceil(log2(n)) + 2);
    expect(g.best.model).toBe('log n');
    expect(g.poor).toBe(false);
  });

  it('a count in proportion to n is linear', () => {
    const g = fit((n) => 3 * n + 2);
    expect(g.best.model).toBe('n');
    expect(g.doubling!.ratio).toBeCloseTo(2, 0);      // 32 -> 64: 98 lines -> 194
  });

  it('a count of n log n is named n log n, not n and not n²', () => {
    const g = fit((n) => 2 * n * log2(n) + 3);
    expect(g.best.model).toBe('n log n');
    expect(g.poor).toBe(false);
  });

  it('a count in proportion to n² is quadratic', () => {
    const g = fit((n) => n * n + 2 * n);
    expect(g.best.model).toBe('n²');
    expect(g.doubling!.ratio).toBeCloseTo(4, 0);
  });

  it('a count in proportion to n³ is cubic', () => {
    const g = fit((n) => n ** 3 / 10 + 5);
    expect(g.best.model).toBe('n³');
    expect(g.poor).toBe(false);
  });

  it('a count that multiplies by the same factor at every step is exponential, and the fit reports the factor', () => {
    // fib: 15 lines at n = 5, and about 1.62 times that at n = 6.
    const g = fit((n) => 15 * 1.62 ** n, [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20]);
    expect(g.best.model).toBe('exponential');
    expect(g.best.base!).toBeCloseTo(1.62, 2);
    expect(g.poor).toBe(false);
  });

  it('a count that multiplies by the new n at every step is factorial, not exponential', () => {
    const g = fit((n) => factorial(n), [1, 2, 3, 4, 5, 6, 7, 8]);
    expect(g.best.model).toBe('n!');
    expect(g.ranking.find((f) => f.model === 'exponential')!.error).toBeGreaterThan(0.5);
  });
});

describe('the small sizes, and counts that are not a clean formula', () => {
  it('fixed start-up work in the small sizes does not hide the linear growth', () => {
    // 200 lines of setup, then 2 lines per unit: at n = 1 the setup is 99% of the work.
    const g = fit((n) => 200 + 2 * n);
    expect(g.best.model).toBe('n');
    expect(g.poor).toBe(false);
    // The smallest third is left out of the fit, so the slope is measured where the growth is: 0.19 would be the answer
    // if the setup were counted as growth.
    expect(g.exponent!).toBeLessThan(0.5);
  });

  it('a count that grows in steps, as a loop over a list of blocks does, is still linear', () => {
    // One pass over ceil(n / 4) blocks of four items: 4, 8, 8, 12, 12, 16 ... a staircase, not a straight line.
    const g = fit((n) => 4 * Math.ceil(n / 4) + 2);
    expect(g.best.model).toBe('n');
    expect(g.poor).toBe(false);            // the steps are noise around a line, not a different shape
    expect(g.best.error).toBeLessThan(0.1);
  });

  it('counts that do not change with the size are flat, which is what tells the reader the size is wrong', () => {
    // Growing the base case of fib (`if n < 2`) from 2 to 384 stops the recursion: 53 lines at n = 1, then 5 forever.
    const stopped = at(sizes, (n) => (n < 5 ? 53 - 10 * n : 5));
    expect(flatWork(stopped)).toBe(true);
    expect(fitGrowth(stopped).best.model).toBe('constant');
    // Work that really grows is not flat, and neither is a handful of sizes too few to tell.
    expect(flatWork(at(sizes, (n) => n * n))).toBe(false);
    expect(flatWork(at([1, 2, 3], () => 5))).toBe(false);
  });
});

describe('a line measured on its own', () => {
  const line = (f: (n: number) => number, ns = sizes) => fitLines([{ line: 2, points: at(ns, f) }])[0];

  it('the class comes from that line\'s counts, and the ratio says what it grew by', () => {
    const l = line((n) => 15 * 1.62 ** n, [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20]);
    expect(lineClass(l)).toBe('exponential');
    expect(lineWhy(l, 'lines')).toMatch(/×1\.6\d for each \+1 to n/);
    expect(lineWhy(l, 'lines')).toContain('at n = 1');
  });

  it('a quadratic line grows four times when n doubles', () => {
    const l = line((n) => n * n);
    expect(lineClass(l)).toBe('n²');
    expect(lineWhy(l, 'lines')).toContain('×4.0 from n = 32 to 64');
  });

  it('a line that ran at fewer than four sizes keeps its counts and gets no class', () => {
    const l = line((n) => n, [1, 2, 3]);
    expect(lineClass(l)).toBeNull();
    expect(lineWhy(l, 'lines')).toContain('too few to name a class');
  });
});

describe('when the code and the counts disagree', () => {
  const code = (cls: string | null, extra: Partial<Complexity> = {}): Complexity =>
    ({ known: true, class: cls, size: 'n', entry: 'program', lines: [], refused: null, ...extra });
  const quadratic = fit((n) => n * n + 2 * n);
  const linear = fit((n) => 3 * n + 2);

  it('agreement is said plainly', () => {
    expect(agreementText(code('n²'), quadratic)).toBe('The code reads n² too: the measurement agrees with it.');
  });

  it('a disagreement names both answers, and the counts are the evidence', () => {
    expect(agreementText(code('n²'), linear))
      .toBe('The code reads n², the measurement says n: over the sizes that ran, the counts are what the reader can rely on.');
    expect(agreementText(code('n'), quadratic))
      .toContain('The code reads n, the measurement says n²');
  });

  it('a measurement with no simple curve is named as that, not as a class', () => {
    const between = fit((n) => Math.round(n ** 1.5));
    expect(between.poor).toBe(true);
    expect(agreementText(code('n²'), between)).toContain('the measurement says no simple curve');
  });

  it('a program the code cannot read is not a disagreement: it says the measurement is the evidence', () => {
    const refused = code(null, { known: false, refused: { line: 3, reason: 'a loop that runs until a condition on the data holds' } });
    expect(agreementText(refused, linear))
      .toBe('The code gives no class for this program (line 3: a loop that runs until a condition on the data holds): '
        + 'the measurement above is the evidence.');
  });
});

describe('the boundary where two classes are nearly indistinguishable', () => {
  // log n and √n differ by one step at the sizes a program can be run at: log2(64) is 6, √64 is 8. Counts that follow
  // log n therefore fit √n almost as well, and the fit says so rather than pretending to be sure.
  it('log n wins on log counts, and √n is named as the curve the sizes cannot rule out', () => {
    const g = fit((n) => 3 * Math.ceil(log2(n)) + 2);
    expect(g.best.model).toBe('log n');
    expect(g.close?.model).toBe('√n');
    expect(g.close!.error).toBeGreaterThan(g.best.error);
    expect(g.close!.error - g.best.error).toBeLessThan(0.02);   // 5.6% against 7.0%: three doublings cannot separate them
  });

  // Work that sits between two named classes (n^1.5 here) fits none of them: n log n is 27% off, n² and n³ are marked
  // as carrying too little of the work, and the honest answer is the measured exponent.
  it('work between two named classes is reported as no simple curve, with the measured exponent', () => {
    const g = fit((n) => Math.round(n ** 1.5));
    expect(g.poor).toBe(true);
    expect(g.exponent!).toBeCloseTo(1.5, 1);
    expect(g.weak.map((f) => f.model)).toContain('n²');
    expect(g.best.model).not.toBe('n²');
  });

  // Over a narrow range the two curves are within a few percent of each other, and the estimate says it is rough.
  it('a narrow range of sizes cannot separate n log n from n, and says the estimate is rough', () => {
    const g = fit((n) => n * log2(n), [4, 6, 8, 12, 16]);
    expect(g.best.model).toBe('n log n');
    expect(g.narrow).toBe(true);
    // Over the same counts run wide (8 to 1024) the answer is the same and no longer rough: the range, not the fit, was
    // the problem.
    const wide = fit((n) => n * log2(n), [8, 16, 32, 64, 128, 256, 512, 1024]);
    expect(wide.best.model).toBe('n log n');
    expect(wide.narrow).toBe(false);
    expect(wide.best.error).toBeLessThan(g.best.error);
  });

  // A quadratic term that is only a third of the work at the largest size is real but not yet visible: the fit names the
  // smaller class and marks n² as "too little of the work" instead of calling the program quadratic on a guess.
  it('a term that is too little of the work is marked, not named', () => {
    const g: Growth = fit((n) => 5 * n + 0.05 * n * n);
    expect(g.weak.map((f) => f.model)).toContain('n²');
    expect(g.best.model).not.toBe('n²');
    // And the exponent says where the truth is heading: between n and n², not at either.
    expect(g.exponent!).toBeGreaterThan(1);
    expect(g.exponent!).toBeLessThan(2);
  });
});
