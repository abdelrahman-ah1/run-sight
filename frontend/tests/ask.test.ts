import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseTrace } from '../src/parseTrace';
import { answerQuestion, nameQuestions } from '../src/ask';
import type { Trace } from '../src/types';

const load = (name: string) => parseTrace(readFileSync(new URL(`../public/examples/${name}.trace.json`, import.meta.url), 'utf8'));

// The checked examples from docs/ASK_RECORDING.md (Phase 4.1). Step numbers refer to these bundled recordings.
describe('answerQuestion: the eight checked examples', () => {
  it('1. why does y hold 12? (value changed, with the other value on the source line)', () => {
    const t = load('01_scalars');
    const a = answerQuestion(t, 4, 'Why does y hold 12?');
    expect(a.kind).toBe('value');
    expect(a.supported).toBe(true);
    expect(a.text).toContain('At step 4, y is 12');
    expect(a.text).toContain('Line 3 ran "y = x * 4"');
    expect(a.text).toContain('y was not set');
    expect(a.text).toContain('x was 3');
    expect(a.steps).toEqual([3, 4]);
    expect(a.proof.some((p) => p.fields.includes('frames[].locals'))).toBe(true);
  });

  it('2. why does b point to the same list as a? (direct alias, and the append shows through)', () => {
    const t = load('05_alias');
    const a = answerQuestion(t, 4, 'Why does b point to the same list as a?');
    expect(a.kind).toBe('shared');
    expect(a.supported).toBe(true);
    expect(a.text).toContain('b and a both point to list o1');
    expect(a.text).toContain('Line 2 ran "b = a"');
    expect(a.text).toContain('line 3 ran "b.append(2)"');
    expect(a.text).toContain('list o1 grew from 1 to 2 items');
    expect(a.steps).toContain(3);
    expect(a.steps).toContain(4);
    // The old recording has no access marks; the answer still proves sharing from the snapshots.
    expect(t.events[3].accesses).toBeUndefined();
  });

  it('3. why did b[0].append(2) also change a? (nested shared list through a shallow copy)', () => {
    const t = load('06_shallow_copy');
    const a = answerQuestion(t, 5, 'Why did b[0].append(2) also change a?');
    expect(a.kind).toBe('shared');
    expect(a.supported).toBe(true);
    expect(a.text).toContain('b[0] and a[0] refer to it');
    expect(a.text).toContain('Line 3 ran "b = a[:]"');
    expect(a.text).toContain('line 4 ran "b[0].append(2)"');
    expect(a.text).toContain('list o1 grew from 1 to 2 items');
    expect(a.steps).toContain(4);
    expect(a.steps).toContain(5);
  });

  it('5. why did line 3 fail? (locals before the line and the exception event)', () => {
    const t = load('09_exception');
    const a = answerQuestion(t, 3, 'Why did line 3 fail?');
    expect(a.kind).toBe('error');
    expect(a.supported).toBe(true);
    expect(a.text).toContain('Line 3 ran "answer = x / y"');
    expect(a.text).toContain('ZeroDivisionError');
    expect(a.text).toContain('y was 0');
    expect(a.text).toContain('x was 5');
    expect(a.steps).toEqual([3, 4]);
  });

  it('6. why did binary_search return -1? (return value and the line before the return)', () => {
    const t = load('18_binary_search');
    const a = answerQuestion(t, 32, 'Why did binary_search return -1?');
    expect(a.kind).toBe('return');
    expect(a.supported).toBe(true);
    expect(a.text).toContain('binary_search returned -1');
    expect(a.text).toContain('line 15');
    expect(a.text).toContain('line 7');
    expect(a.text).toContain('lo = 0');
    expect(a.text).toContain('hi = -1');
    expect(a.steps).toContain(32);
    expect(a.steps).toContain(30);
  });

  it('7. why did rows[0][0] = 9 not change total? (last change, and what the current line changed)', () => {
    const t = load('16_access_marks');
    const a = answerQuestion(t, 9, 'Why did rows[0][0] = 9 not change total?');
    expect(a.kind).toBe('value');
    expect(a.supported).toBe(true);
    expect(a.text).toContain('At step 9, total is 6');
    expect(a.text).toContain('Its last change was at line 4');
    expect(a.text).toContain('became 6 at step 7');
    expect(a.text).toContain('line 5 ran "rows[0][0] = 9"');
    expect(a.text).toContain('list o2 [0]: 1 → 9');
    expect(a.text).toContain('total stayed 6');
    expect(a.steps).toContain(7);
    expect(a.steps).toContain(9);
  });

  it('8. why is node o1 marked freed, and why is line 6 a use after free? (freed flag plus sanitizer)', () => {
    const t = load('cpp_06_use_after_free');
    const a = answerQuestion(t, 2, 'Why is node o1 marked freed, and why is line 6 a use after free?');
    expect(a.kind).toBe('freed');
    expect(a.supported).toBe(true);
    expect(a.text).toContain('Node o1 is marked freed');
    expect(a.text).toContain('Line 5 ran "delete n;"');
    expect(a.text).toContain('n still points to o1');
    expect(a.text).toContain('sanitizer diagnostic at line 6');
    expect(a.text).toContain('Memory used after it was freed');
    expect(a.steps).toContain(2);
  });
});

describe('answerQuestion: facts, limits, and honest refusals', () => {
  it('a new name bound by a line says it was not set before', () => {
    const t = load('05_alias');
    const a = answerQuestion(t, 3, 'Why does b hold o1?');
    expect(a.kind).toBe('value');
    expect(a.text).toContain('b is list o1');
    expect(a.text).toContain('Line 2 ran "b = a"');
    expect(a.text).toContain('b was not set');
    expect(a.text).toContain('a was list o1');
  });

  it('a wrong value in the question is corrected and the real value is still explained', () => {
    const t = load('01_scalars');
    const a = answerQuestion(t, 4, 'Why does y hold 99?');
    expect(a.kind).toBe('value');
    expect(a.supported).toBe(true);
    expect(a.text).toContain('y is 12, not 99');
    expect(a.text).toContain('Line 3 ran "y = x * 4"');
  });

  it('a function parameter is explained by the call that bound it', () => {
    const t = load('18_binary_search');
    const a = answerQuestion(t, 10, 'Why does target hold -1?');
    expect(a.kind).toBe('value');
    expect(a.supported).toBe(true);
    expect(a.text).toContain('target is -1');
    expect(a.text).toContain('Line 19 called binary_search');
    expect(a.text).toContain('target was bound to -1');
  });

  it('a list parameter is an object, not the number in the question', () => {
    const t = load('18_binary_search');
    const a = answerQuestion(t, 10, 'Why does items hold 16?');
    expect(a.kind).toBe('value');
    expect(a.supported).toBe(true);
    // items is the list o1, bound when binary_search was called on line 19.
    expect(a.text).toContain('items is list o1, not 16');
    expect(a.text).toContain('Line 19 called binary_search');
    expect(a.text).toContain('items was bound to list o1');
  });

  it('a line that did not fail is refused and the real error line is named', () => {
    const t = load('09_exception');
    const a = answerQuestion(t, 3, 'Why did line 1 fail?');
    expect(a.kind).toBe('unknown');
    expect(a.supported).toBe(false);
    expect(a.text).toContain('does not show line 1 failing');
    expect(a.text).toContain('line 3');
  });

  it('a run with no error is refused', () => {
    const t = load('01_scalars');
    const a = answerQuestion(t, 4, 'Why did line 2 fail?');
    expect(a.kind).toBe('unknown');
    expect(a.supported).toBe(false);
    expect(a.text).toContain('does not show line 2 failing');
  });

  it('this line means the current line, not any later error', () => {
    const t = load('09_exception');
    expect(answerQuestion(t, 3, 'Why did this line fail?').kind).toBe('error');
    const early = answerQuestion(t, 0, 'Why did this line fail?');
    expect(early.kind).toBe('unknown');
    expect(early.text).toContain('current line (line 1)');
  });

  it('a wrong claimed return value is corrected', () => {
    const t = load('18_binary_search');
    const a = answerQuestion(t, 32, 'Why did binary_search return 0?');
    expect(a.kind).toBe('return');
    expect(a.supported).toBe(true);
    expect(a.text).toContain('binary_search returned -1');
    expect(a.text).toContain('not 0');
    expect(a.text).toContain('line 15');
  });

  it('the return question also works for the current return step with "it"', () => {
    const t = load('18_binary_search');
    const a = answerQuestion(t, 32, 'Why did it return -1?');
    expect(a.kind).toBe('return');
    expect(a.supported).toBe(true);
    expect(a.text).toContain('binary_search returned -1');
  });

  it('a freed node can be named without an ID when only one node is freed', () => {
    const t = load('cpp_06_use_after_free');
    const a = answerQuestion(t, 2, 'Why is the node marked freed?');
    expect(a.kind).toBe('freed');
    expect(a.supported).toBe(true);
    expect(a.text).toContain('Node o1 is marked freed');
    expect(a.text).toContain('Line 5 ran "delete n;"');
  });

  it('a node that is not freed yet is refused at that step', () => {
    const t = load('cpp_06_use_after_free');
    const a = answerQuestion(t, 1, 'Why is node o1 marked freed?');
    expect(a.kind).toBe('unknown');
    expect(a.supported).toBe(false);
    expect(a.text).toContain('is not marked freed');
  });

  it('a freed question that names a node not in the recording is refused, not answered about another node', () => {
    const t = load('cpp_06_use_after_free');
    const a = answerQuestion(t, 2, 'Why is node o9 marked freed?');
    expect(a.kind).toBe('unknown');
    expect(a.supported).toBe(false);
    expect(a.text).toContain('does not show node o9');
  });

  it('shared-object questions with two names in either order', () => {
    const t = load('05_alias');
    const a = answerQuestion(t, 4, 'Why do a and b point to the same list?');
    expect(a.kind).toBe('shared');
    expect(a.supported).toBe(true);
    expect(a.text).toContain('a and b both point to list o1');
    expect(a.text).toContain('Line 2 ran "b = a"');
  });

  it('a value question on an unknown name is refused', () => {
    const t = load('01_scalars');
    const a = answerQuestion(t, 4, 'Why does z hold 5?');
    expect(a.kind).toBe('unknown');
    expect(a.supported).toBe(false);
    expect(a.text).toContain('does not show a variable named z');
  });

  it('an unknown question pattern is refused', () => {
    const t = load('01_scalars');
    const a = answerQuestion(t, 4, 'Which line is the best?');
    expect(a.kind).toBe('unknown');
    expect(a.supported).toBe(false);
    expect(a.proof).toEqual([]);
    expect(a.steps).toEqual([]);
    expect(a.text).toContain('does not show an answer');
  });

  it('an out-of-range step is refused', () => {
    const t = load('01_scalars');
    const a = answerQuestion(t, 99, 'Why does y hold 12?');
    expect(a.kind).toBe('unknown');
    expect(a.supported).toBe(false);
    expect(a.text).toContain('Step 99 is not in this recording');
  });

  it('one-click name chips ask a supported value question', () => {
    const t = load('01_scalars');
    const chips = nameQuestions(t, 4);
    const y = chips.find((c) => c.name === 'y');
    expect(y?.question).toBe('Why does y hold 12?');
    const a = answerQuestion(t, 4, y!.question);
    expect(a.kind).toBe('value');
    expect(a.supported).toBe(true);
    const alias = load('05_alias');
    const aliasChips = nameQuestions(alias, 4);
    expect(aliasChips.map((c) => c.name)).toEqual(['a', 'b']);
    for (const c of aliasChips) expect(answerQuestion(alias, 4, c.question).supported, c.question).toBe(true);
  });

  it('a recording with no steps reports a compile or parse error without crashing', () => {
    const make = (error: Trace['error'], status: Trace['status'] = 'error'): Trace => ({
      schema_version: 'codeviz.trace/1.0', source: 'x =', runtime: { implementation: 'cpython', version: '3.12' },
      limits: { wall_seconds: 5, events: 100, output_chars: 1000 }, events: [], status, complete: true, error,
    });
    const compile = answerQuestion(make({ type: 'CompileError', line: 3 }), 0, 'Why did it fail?');
    expect(compile.kind).toBe('error');
    expect(compile.supported).toBe(true);
    expect(compile.text).toContain('The program did not run at line 3: CompileError.');
    expect(compile.text).not.toContain('parsed');
    const parse = answerQuestion(make({ type: 'SyntaxError', line: 2, message: 'invalid syntax' }), 0, 'Why is there an error?');
    expect(parse.kind).toBe('error');
    expect(parse.text).toContain('line 2 could not be parsed: SyntaxError: invalid syntax');
    const timeout = answerQuestion(make(undefined, 'timeout'), 0, 'Why does y hold 1?');
    expect(timeout.kind).toBe('unknown');
    expect(timeout.text).toContain('no steps');
  });

  it('a C++ crash is explained from the exception event', () => {
    const t = load('cpp_05_crash_null_pointer');
    const a = answerQuestion(t, 3, 'Why did this line fail?');
    expect(a.kind).toBe('error');
    expect(a.supported).toBe(true);
    expect(a.text).toContain('SIGSEGV');
    expect(a.text).toContain('Line 5');
  });

  it('the answer text never exceeds the cited facts: every supported answer has proof with a field', () => {
    const cases: Array<[string, number, string]> = [
      ['01_scalars', 4, 'Why does y hold 12?'],
      ['05_alias', 4, 'Why does b point to the same list as a?'],
      ['06_shallow_copy', 5, 'Why did b[0].append(2) also change a?'],
      ['09_exception', 3, 'Why did line 3 fail?'],
      ['18_binary_search', 32, 'Why did binary_search return -1?'],
      ['16_access_marks', 9, 'Why did rows[0][0] = 9 not change total?'],
      ['cpp_06_use_after_free', 2, 'Why is node o1 marked freed?'],
    ];
    for (const [name, step, q] of cases) {
      const a = answerQuestion(load(name), step, q);
      expect(a.supported, `${name}: ${q}`).toBe(true);
      expect(a.proof.length, `${name}: ${q}`).toBeGreaterThan(0);
      expect(a.proof.every((p) => p.fields.length > 0 && p.text.length > 0), `${name}: ${q}`).toBe(true);
    }
  });
});
