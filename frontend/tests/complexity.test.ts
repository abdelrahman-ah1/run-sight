import { describe, expect, it } from 'vitest';
import { checkCounts, classRank, parseComplexity } from '../src/complexity';
import type { Complexity } from '../src/complexity';

const nested = (): Complexity => ({
  known: true, class: 'n²', size: 'n', entry: 'program',
  lines: [{ line: 3, class: 'n', why: 'inside a loop that runs n times' },
    { line: 5, class: 'n²', why: 'inside a loop that runs n times, inside a loop that runs n times' }],
  refused: null,
});

describe('classRank', () => {
  it('orders the ladder from constant to n!', () => {
    const ladder = ['constant', 'log n', '√n', 'n', 'n log n', 'n²', 'n³', 'exponential', 'n!'];
    const ranks = ladder.map(classRank);
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    expect(new Set(ranks).size).toBe(ranks.length);
  });

  it('ranks a class outside the ladder by its power of n, and an unknown label as constant', () => {
    expect(classRank('n^4')).toBeGreaterThan(classRank('n³'));
    expect(classRank('n^4')).toBeLessThan(classRank('exponential'));
    expect(classRank('something else')).toBe(0);
  });
});

describe('parseComplexity', () => {
  it('keeps a well-formed answer', () => {
    expect(parseComplexity(nested())).toEqual(nested());
  });

  it('refuses anything that is not an answer', () => {
    expect(parseComplexity(null)).toBeNull();
    expect(parseComplexity({ class: 'n' })).toBeNull();
    expect(parseComplexity('n²')).toBeNull();
  });

  it('drops lines without a number and a class', () => {
    const body = { ...nested(), lines: [{ line: 3, class: 'n', why: '' }, { class: 'n' }, { line: 9 }] };
    expect(parseComplexity(body)?.lines).toHaveLength(1);
  });
});

describe('checkCounts', () => {
  it('agrees when the heaviest line also ran the most', () => {
    const check = checkCounts(nested(), new Map([[3, 6], [5, 36]]));
    expect(check?.agrees).toBe(true);
    expect(check?.text).toContain('The recording agrees');
    expect(check?.text).toContain('line 5');
  });

  it('says so when the counts contradict the class', () => {
    const check = checkCounts(nested(), new Map([[3, 36], [5, 6]]));
    expect(check?.agrees).toBe(false);
    expect(check?.text).toContain('The counts do not match the code');
    expect(check?.text).toContain('line 5 is n² and line 3 is n');
  });

  it('has nothing to check with one measured line', () => {
    expect(checkCounts(nested(), new Map([[5, 36]]))).toBeNull();
  });

  it('ignores lines the recording never reached', () => {
    expect(checkCounts(nested(), new Map([[5, 36], [3, 0]]))?.agrees).toBe(true);
  });
});
