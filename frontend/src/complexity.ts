// The other half of the growth estimate. growth.ts measures: it reruns the program at growing sizes and fits a curve to
// the counts. This reads the answer out of the code instead: the backend walks the Python syntax tree, multiplies the
// loops that nest, follows the recursion, and says what each line should cost (backend/complexity.py). The job here is to
// rank those classes, and to hold the answer against the counts of the recording it is shown beside, so the section says
// "the counts agree" or "they do not" instead of asserting a class on its own.
import type { Growth } from './growth';

export interface LineClass { line: number; class: string; why: string }
export interface Complexity {
  known: boolean;
  class: string | null;
  size: string | null;            // the name the input size arrives in ("n"), when the program reads one
  entry: string;                  // "main" or "program" (no main function)
  lines: LineClass[];
  refused: { line: number; reason: string } | null;
}

// The class ladder, smallest to largest. A class outside it (n^4, log^2 n) ranks by its nearest power of n.
const RANK: Record<string, number> = {
  constant: 0, 'log n': 1, '√n': 1.5, n: 2, 'n log n': 2.5, 'n²': 3, 'n³': 4, exponential: 6, 'n!': 7,
};

export function classRank(label: string): number {
  if (label in RANK) return RANK[label];
  const power = /^n\^(\d+)$/.exec(label);
  if (power) return 2 + Number(power[1]) - 1;
  return 0;
}

/** What the backend sent, or null when it is not an answer this page knows. */
export function parseComplexity(body: unknown): Complexity | null {
  const b = body as Partial<Complexity> | null;
  if (!b || typeof b !== 'object' || typeof b.known !== 'boolean') return null;
  const lines = Array.isArray(b.lines)
    ? b.lines.filter((l): l is LineClass => !!l && typeof l.line === 'number' && typeof l.class === 'string')
    : [];
  const refused = b.refused && typeof b.refused.reason === 'string' ? b.refused : null;
  return {
    known: b.known, class: typeof b.class === 'string' ? b.class : null,
    size: typeof b.size === 'string' ? b.size : null, entry: typeof b.entry === 'string' ? b.entry : 'program',
    lines, refused,
  };
}

export interface CountCheck { agrees: boolean; text: string }

/** Do the counts of the recording look like the shape the code promises? The classes are compared as an order: a line the
 * code says runs n² times must not have run less than a line it says runs n times. Scale-free, so the constant factors of
 * real code do not matter; a branching `if` can only make a line run fewer times than its class, never more, so the check
 * errs on the side of agreeing. */
export function checkCounts(complexity: Complexity, counts: Map<number, number>): CountCheck | null {
  const measured = complexity.lines.filter((l) => counts.has(l.line));
  if (measured.length < 2) return null;
  for (const high of measured) {
    for (const low of measured) {
      if (classRank(high.class) <= classRank(low.class)) continue;
      const highCount = counts.get(high.line) as number, lowCount = counts.get(low.line) as number;
      if (highCount < lowCount) {
        return {
          agrees: false,
          text: `The counts do not match the code: line ${high.line} is ${high.class} and line ${low.line} is ${low.class}, ` +
            `but the recording ran line ${high.line} ${highCount.toLocaleString()} times and line ${low.line} ${lowCount.toLocaleString()} times.`,
        };
      }
    }
  }
  const heaviest = measured.reduce((a, b) => (classRank(b.class) > classRank(a.class) ? b : a));
  const count = (l: LineClass) => {
    const n = counts.get(l.line) as number;
    return `${n.toLocaleString()} time${n === 1 ? '' : 's'}`;
  };
  // The clearest witness is the heaviest line against the busiest line the code says is cheaper.
  const cheaper = measured.filter((l) => classRank(l.class) < classRank(heaviest.class))
    .reduce<LineClass | null>((best, l) => (!best || (counts.get(l.line) as number) > (counts.get(best.line) as number) ? l : best), null);
  return {
    agrees: true,
    text: `The recording agrees: line ${heaviest.line} is ${heaviest.class} and ran ${count(heaviest)}` +
      (cheaper ? `, line ${cheaper.line} is ${cheaper.class} and ran ${count(cheaper)}.` : '.'),
  };
}

/** What the two answers say about each other, in one line: the class the code reads, against the class the counts
 * measured. The measurement is the evidence, because it is the only one of the two that watched the program run; the
 * reader of the code is kept as the second opinion. Null when the code gives no class and the measurement is the only
 * answer there is (the refusal itself is shown by the section), or when there is no measurement yet. */
export function agreementText(value: Complexity, measured: Growth): string | null {
  const said = measured.poor ? null : measured.best.model;
  if (!value.known) {
    const where = value.refused?.line ? ` (line ${value.refused.line}: ${value.refused.reason})` : '';
    return `The code gives no class for this program${where}: the measurement above is the evidence.`;
  }
  if (!value.class) return null;
  if (said === value.class) return `The code reads ${value.class} too: the measurement agrees with it.`;
  return `The code reads ${value.class}, the measurement says ${said ?? 'no simple curve'}: over the sizes that ran, ` +
    'the counts are what the reader can rely on.';
}
