import { describe, expect, it } from 'vitest';
import { findCollectionLiterals, findSizeKnobs, findSizeLiterals, fitGrowth, fitLines, flatWork, knobLabel, lineClass, lineWhy, modelName, readsInput, span, withCollection, withKnob, withSize } from '../src/growth';

describe('finding the input size in the source', () => {
  it('Python: the argument of a top-level call comes first; strings and comments are skipped', () => {
    const src = "def fib(n):\n    if n < 2:  # 2 is the base case\n        return n\n    return fib(n - 1) + fib(n - 2)\n\nlabel = 'size 99'\nanswer = fib(8)\nprint(answer)\n";
    const found = findSizeLiterals(src, 'python');
    expect(found[0]).toMatchObject({ value: 8, line: 7, context: 'answer = fib(8)' });
    expect(found.map((f) => f.value)).not.toContain(99);           // inside a string
    expect(found.filter((f) => f.value === 2).every((f) => f.line !== 2 || f.start < src.indexOf('#'))).toBe(true);
    expect(withSize(src, found[0], 20)).toContain('answer = fib(20)');
  });
  it('Python: a top-level assignment beats a number inside a function', () => {
    const src = 'n = 50\ntotal = 0\nfor i in range(n):\n    total += i * 3\n';
    expect(findSizeLiterals(src, 'python')[0]).toMatchObject({ value: 50, line: 1 });
  });
  it('C++: an argument inside main comes first; floats, hex and comments are not sizes', () => {
    const src = '#include <cstdio>\n// try 1000\nint work(int n) { return n * 2; }\nint main() {\n    double x = 2.5; int h = 0x10;\n    printf("%d", work(40));\n    /* 77 */\n    return 0;\n}\n';
    const found = findSizeLiterals(src, 'cpp');
    expect(found[0]).toMatchObject({ value: 40, line: 6 });
    expect(found.map((f) => f.value)).not.toEqual(expect.arrayContaining([1000]));
    expect(found.map((f) => f.value)).not.toContain(77);
    expect(found.map((f) => f.value)).not.toContain(5);            // the 5 of 2.5
  });
});

describe('fitting the growth curve (exact counts from known algorithms)', () => {
  const sizes = [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32, 40, 48, 64];
  const pts = (f: (n: number) => number, ns = sizes) => ns.map((n) => ({ n, work: f(n) }));
  it('a single loop is linear', () => {
    const g = fitGrowth(pts((n) => 2 * n + 3));
    expect(g.best.model).toBe('n');
    expect(g.doubling).toEqual({ from: 32, to: 64, ratio: 131 / 67 });
  });
  it('a nested loop is quadratic, and doubling n roughly quadruples the work', () => {
    const g = fitGrowth(pts((n) => n * n + 2 * n + 1));
    expect(g.best.model).toBe('n²');
    expect(g.doubling!.ratio).toBeCloseTo(4, 0);
  });
  it('real programs add smaller terms: a quadratic scan plus fixed work per step is still quadratic', () => {
    expect(fitGrowth(pts((n) => 5 * n + n * n / 8 + 20, [...sizes, 80, 96, 128, 160, 192, 256, 320, 384])).best.model).toBe('n²');
    expect(fitGrowth(pts((n) => 30 * n + n * n / 50, sizes)).best.model).toBe('n');    // the n² term never dominates here
  });
  it('three nested loops are cubic', () => { expect(fitGrowth(pts((n) => n * n * n + n)).best.model).toBe('n³'); });
  it('a loop that stops at the square root is √n, not linear', () => {
    const g = fitGrowth(pts((n) => 3 * Math.ceil(Math.sqrt(n)) + 6));
    expect(g.best.model).toBe('√n');
    expect(g.poor).toBe(false);
    expect(modelName(g.best)).toBe('√n (square root)');
  });
  it('a program that tries every permutation is factorial, not exponential', () => {
    const fact = (n: number) => { let f = 1; for (let k = 2; k <= n; k++) f *= k; return f; };
    const g = fitGrowth(pts((n) => fact(n) + 3 * n, [1, 2, 3, 4, 5, 6, 7, 8]));
    expect(g.best.model).toBe('n!');
    expect(g.poor).toBe(false);
    expect(modelName(g.best)).toBe('n! (factorial)');
    expect(g.ranking.find((f) => f.model === 'exponential')!.error).toBeGreaterThan(0.5);
    // Judged in logarithms: 400! is past the largest double, and the error is still a real number.
    expect(g.best.predict(400)).toBe(Infinity);
    expect(Number.isFinite(g.best.logPredict!(400))).toBe(true);
  });
  it('the factorial curve does not take exponential, cubic or n^2.5 work', () => {
    const calls = [1, 1]; for (let k = 2; k <= 24; k++) calls.push(calls[k - 1] + calls[k - 2] + 1);
    for (const f of [(n: number) => calls[n], (n: number) => n ** 3 + n, (n: number) => n ** 2.5]) {
      expect(fitGrowth(pts(f)).best.model).not.toBe('n!');
    }
  });
  it('n! is judged in logarithms: a size where it would overflow is scored, not skipped', () => {
    const g = fitGrowth(pts((n) => n * n, [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32, 40, 48, 64, 80, 96, 128, 160, 192, 256, 320, 384]));
    const fact = g.ranking.find((f) => f.model === 'n!')!;
    expect(Number.isFinite(fact.error)).toBe(true);
    expect(Number.isFinite(fact.logPredict!(384))).toBe(true);
    expect(g.best.model).toBe('n²');
  });
  it('naive Fibonacci is exponential with base about 1.62, not 2', () => {
    const calls = [1, 1]; for (let k = 2; k <= 24; k++) calls.push(calls[k - 1] + calls[k - 2] + 1);
    const g = fitGrowth(pts((n) => calls[n], [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24]));
    expect(g.best.model).toBe('exponential');
    expect(g.best.base!).toBeCloseTo(1.618, 2);
    expect(modelName(g.best)).toBe('exponential (about 1.62ⁿ)');
  });
  it('merge-sort-like work is n log n', () => {
    expect(fitGrowth(pts((n) => n * Math.log2(n) * 3 + n, [2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, 4096])).best.model).toBe('n log n');
  });
  it('binary-search-like work is log n', () => {
    expect(fitGrowth(pts((n) => 4 * Math.ceil(Math.log2(n + 1)) + 2, [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 4096, 16384, 65536])).best.model).toBe('log n');
  });
  it('the same work at every size is constant', () => { expect(fitGrowth(pts(() => 12)).best.model).toBe('constant'); });
  it('sizes too close together are flagged: sizes 1 to 4 cannot settle n log n against its neighbours', () => {
    expect(fitGrowth(pts((n) => n * Math.log2(n) + n, [1, 2, 3, 4])).narrow).toBe(true);
    expect(fitGrowth(pts((n) => n, [1, 2, 4, 8])).narrow).toBe(false);
  });
  it('growth between two named curves fits none of them: reported with the measured exponent instead', () => {
    const g = fitGrowth(pts((n) => n ** 1.5));
    expect(g.poor).toBe(true);
    expect(g.exponent!).toBeCloseTo(1.5, 1);
    const near = fitGrowth(pts((n) => n ** 1.75));                    // close to quadratic: n², or no named curve
    expect(near.poor || near.best.model === 'n²').toBe(true);
    expect(near.exponent!).toBeCloseTo(1.75, 1);
    for (const f of [(n: number) => 2 * n + 3, (n: number) => n * n + 1, (n: number) => n * Math.log2(n) + n]) expect(fitGrowth(pts(f)).poor).toBe(false);
  });
  it('fewer than four different sizes is not enough', () => {
    expect(fitGrowth(pts((n) => n, [1, 2, 3])).enough).toBe(false);
    expect(fitGrowth(pts((n) => n, [1, 2, 3, 4])).enough).toBe(true);
  });
});

describe('exponential fits at any measured size', () => {
  // Exact counts for naive fib: each call runs two lines, the program three more (2·calls + 3, calls = 2·F(n+1) − 1).
  // A fast machine (or C++, at native speed) measures far larger sizes; the verdict must not change with them.
  const F = (n: number) => { let a = 0, b = 1; for (let i = 0; i < n; i++) [a, b] = [b, a + b]; return a; };
  const fib = (top: number) => [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32, 40].filter((n) => n <= top).map((n) => ({ n, work: 2 * (2 * F(n + 1) - 1) + 3 }));
  it.each([20, 24, 32, 40])('fib measured up to n = %i is exponential, base 1.62', (top) => {
    const g = fitGrowth(fib(top));
    expect(g.poor).toBe(false);
    expect(g.best.model).toBe('exponential');
    expect(g.best.base).toBeCloseTo(1.618, 2);
  });
});

describe('the scope the size is applied to', () => {
  it('a program that reads its input can be measured whole', () => {
    expect(readsInput('n = int(input())\nprint(n)\n', 'python')).toBe(true);
    expect(readsInput('import sys\nn = int(sys.stdin.readline())\n', 'python')).toBe(true);
    expect(readsInput('#include <cstdio>\nint main() { int n; scanf("%d", &n); return n; }\n', 'cpp')).toBe(true);
    expect(readsInput('#include <iostream>\nint main() { int n; std::cin >> n; }\n', 'cpp')).toBe(true);
  });
  it('a program with its size written in has no input to give', () => {
    expect(readsInput('n = 6\nfor i in range(n):\n    print(i)\n', 'python')).toBe(false);
    expect(readsInput('int main() { int n = 40; return n; }', 'cpp')).toBe(false);
  });
});

describe('the size a program gives away about itself', () => {
  const knobs = (src: string, language: 'python' | 'cpp' = 'python') => findSizeKnobs(src, language);

  it('a program that reads no input takes its size from a number in its code', () => {
    const src = 'def make_data(n):\n    return list(range(n))\n\ndata = make_data(10)\nprint(len(data))\n';
    const found = knobs(src);
    expect(found[0]).toMatchObject({ kind: 'literal', label: 'line 4: 10 in data = make_data(10)' });
  });

  it('the length of a list of numbers is a size too, and its numbers are values, not sizes', () => {
    const src = 'data = [5, 2, 9, 1]\ntotal = 0\nfor v in data:\n    total += v\nprint(total)\n';
    expect(findSizeLiterals(src, 'python')).toHaveLength(0);            // nothing in the list is offered as a size
    const found = knobs(src);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ kind: 'collection', at: { line: 1, length: 4, order: 'mixed' } });
    expect(found[0].label).toBe('line 1: the 4 items in data = [5, 2, 9, 1]');
  });

  it('an index is not a list literal: the number in it is still a size', () => {
    const src = 'def middle(items):\n    return items[len(items) // 2]\n\nprint(middle([4, 8]))\n';
    expect(findCollectionLiterals(src, 'python').map((c) => c.length)).toEqual([2]);   // the argument, not the index
    expect(findSizeLiterals(src, 'python').map((l) => l.value)).toContain(2);
  });

  it('the input it reads comes first, then a number in the code, then a list', () => {
    const src = 'n = int(input())\ndata = [1, 2, 3]\ntotal = 0\nfor i in range(4):\n    total += data[i % len(data)] + n\nprint(total)\n';
    const kinds = knobs(src).map((k) => k.kind);
    expect(kinds[0]).toBe('stdin');
    expect(kinds[1]).toBe('literal');
    expect(kinds).toContain('collection');
  });

  it('a program with nothing to vary says so by offering no size at all', () => {
    expect(knobs('print("hello")\n')).toHaveLength(0);
    expect(knobs('name = "sara"\nprint(name)\n')).toHaveLength(0);
  });

  it('C++: an array initialiser is a list, and its numbers are not sizes', () => {
    const src = '#include <cstdio>\nint main() {\n  int a[] = {5, 3, 8, 1};\n  int s = 0;\n  for (int i = 0; i < 4; i++) s += a[i];\n  printf("%d", s);\n}\n';
    expect(findCollectionLiterals(src, 'cpp')[0]).toMatchObject({ length: 4, line: 3 });
    expect(findSizeLiterals(src, 'cpp').map((l) => l.value)).not.toEqual(expect.arrayContaining([5, 3, 8, 1]));
  });

  it('a grown list keeps the order it had: sorted stays sorted, descending stays descending', () => {
    const up = findCollectionLiterals('data = [1, 2, 3, 4]\nprint(data)\n', 'python')[0];
    expect(withCollection('data = [1, 2, 3, 4]\nprint(data)\n', up, 6)).toBe('data = [1, 2, 3, 4, 5, 6]\nprint(data)\n');
    const down = findCollectionLiterals('data = [9, 5, 2]\nprint(data)\n', 'python')[0];
    expect(withCollection('data = [9, 5, 2]\nprint(data)\n', down, 4)).toBe('data = [4, 3, 2, 1]\nprint(data)\n');
  });

  it('a mixed list is grown into the same shuffled run every time, holding each number once', () => {
    const src = 'data = [5, 2, 9, 1]\nprint(data)\n';
    const at = findCollectionLiterals(src, 'python')[0];
    const once = withCollection(src, at, 7), twice = withCollection(src, at, 7);
    expect(once).toBe(twice);
    const nums = once.slice(once.indexOf('[') + 1, once.indexOf(']')).split(',').map(Number).sort((a, b) => a - b);
    expect(nums).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('the input it reads is handed in as stdin, and the source is left alone', () => {
    const src = 'n = int(input())\nprint(n)\n';
    const stdin = knobs(src)[0];
    expect(withKnob(src, stdin, 6)).toEqual({ source: src, stdin: '6\n' });
    const literal = { kind: 'literal' as const, label: 'x', at: findSizeLiterals('print(fib(5))\n', 'python')[0] };
    expect(withKnob('print(fib(5))\n', literal, 12)).toEqual({ source: 'print(fib(12))\n' });
  });
});

describe('the lines a loop runs over', () => {
  const lit = (src: string, value: number, language: 'python' | 'cpp' = 'python') =>
    findSizeLiterals(src, language).find((l) => l.value === value)!;

  it('a loop bound carries the span of the loop body, head line through its last line', () => {
    const src = 'total = 0\nfor i in range(10):\n    total += i\n    total *= 2\nprint(total)\n';
    expect(lit(src, 10).loop).toEqual({ from: 2, to: 4, nested: false });
    expect(span(lit(src, 10))).toBe('lines 2-4');
  });

  it('a loop whose body is on the head line covers that one line', () => {
    const src = 'total = 0\nfor i in range(10): total += i\nprint(total)\n';
    expect(lit(src, 10).loop).toEqual({ from: 2, to: 2, nested: false });
    expect(span(lit(src, 10))).toBe('line 2');
  });

  it('the inner loop of a nested pair says so, and the outer one does not', () => {
    const src = 'for i in range(4):\n    for j in range(6):\n        print(i, j)\n';
    expect(lit(src, 4).loop).toEqual({ from: 1, to: 3, nested: false });
    expect(lit(src, 6).loop).toEqual({ from: 2, to: 3, nested: true });
    expect(span(lit(src, 6))).toBe('lines 2-3 (nested)');
  });

  it('two loops one after the other are not nested', () => {
    const src = 'for i in range(4):\n    print(i)\nfor j in range(6):\n    print(j)\n';
    expect(lit(src, 4).loop).toEqual({ from: 1, to: 2, nested: false });
    expect(lit(src, 6).loop).toEqual({ from: 3, to: 4, nested: false });
  });

  it('C++ finds the loop body by its braces', () => {
    const src = '#include <cstdio>\nint main() {\n  int s = 0;\n  for (int i = 0; i < 10; i++) {\n    s += i;\n    s *= 2;\n  }\n  printf("%d", s);\n}\n';
    expect(lit(src, 10, 'cpp').loop).toEqual({ from: 4, to: 7, nested: false });
    expect(span(lit(src, 10, 'cpp'))).toBe('lines 4-7');
  });

  it('a number that is not a loop bound has no span', () => {
    const src = 'answer = fib(5)\nprint(answer)\n';
    expect(lit(src, 5).loop).toBeUndefined();
    expect(span(lit(src, 5))).toBe('line 1');
  });

  it('a blank line or a comment inside the body does not end the loop', () => {
    const src = 'for i in range(3):\n    print(i)\n\n    # a note\n    print(i * 2)\nprint("done")\n';
    expect(lit(src, 3).loop).toEqual({ from: 1, to: 5, nested: false });
  });

  it('the menu label names the span, not just the head line', () => {
    const found = findSizeKnobs('for i in range(10):\n    print(i)\nprint("x")\n', 'python');
    expect(found[0].label).toBe('lines 1-2: 10 in for i in range(10):');
  });
});

describe('measuring one line at a time, and a size that is not the input', () => {
  const sizes = [4, 5, 6, 8, 10, 12, 16];
  it('a line whose count multiplies by the same factor at every step is measured exponential', () => {
    const points = sizes.map((n) => ({ n, work: Math.round(15 * 1.618 ** (n - 5)) }));
    const [line] = fitLines([{ line: 2, points }]);
    expect(lineClass(line)).toBe('exponential');
    expect(lineWhy(line, 'lines')).toContain('for each +1 to n');
    expect(lineWhy(line, 'lines')).toContain('at n = 4');
  });
  it('a line whose count never moves is constant, whatever the loop around it does', () => {
    const [line] = fitLines([{ line: 7, points: sizes.map((n) => ({ n, work: 1 })) }]);
    expect(lineClass(line)).toBe('constant');
  });
  it('a line that ran at fewer than four sizes gets no class, and says why', () => {
    const [line] = fitLines([{ line: 4, points: [{ n: 1, work: 3 }, { n: 2, work: 4 }, { n: 3, work: 5 }] }]);
    expect(lineClass(line)).toBeNull();
    expect(lineWhy(line, 'lines')).toContain('too few to name a class');
  });
  it('the heaviest line comes first', () => {
    const lines = fitLines([
      { line: 3, points: sizes.map((n) => ({ n, work: 2 * n })) },
      { line: 5, points: sizes.map((n) => ({ n, work: n * n })) },
    ]);
    expect(lines.map((l) => l.line)).toEqual([5, 3]);
  });
  it('work that does not move over the larger sizes is flat; work that grows is not', () => {
    // Growing the base case of fib from `if n < 2` to `if n < 384` stops the recursion: 53 lines at n = 1, then 5 for
    // every size after it, which is exactly the case that used to be drawn against a 2^n curve from the code.
    const flat = [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24].map((n) => ({ n, work: n < 5 ? 53 - 10 * n : 5 }));
    expect(flatWork(flat)).toBe(true);
    expect(flatWork(sizes.map((n) => ({ n, work: n * n })))).toBe(false);
    expect(flatWork(sizes.slice(0, 3).map((n) => ({ n, work: 5 })))).toBe(false);   // too few sizes to tell
  });
  it('a knob is named the way the panel says it', () => {
    const knobs = findSizeKnobs('def fib(n):\n    if n < 2:\n        return n\n\nanswer = fib(5)\n', 'python');
    expect(knobLabel(knobs[0])).toBe('the number on line 5: answer = fib(5)');
  });
});
