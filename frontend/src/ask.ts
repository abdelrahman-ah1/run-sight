// Ask the recording: answers questions from a saved trace alone. No server, no model, no network.
// Each answer cites the step, line and trace fields that prove it. When the trace lacks the facts,
// the engine says so instead of guessing. See docs/ASK_RECORDING.md for the checked evidence and gaps.

import { describeStep } from './changes';
import { nullWordOf } from './replay';
import type { Frame, HeapNode, Trace, TraceEvent, Value } from './types';

export type AskKind = 'value' | 'shared' | 'error' | 'return' | 'freed' | 'unknown';

export interface AskProof {
  step?: number;      // event index in trace.events; absent for a parse error before the run
  line?: number;      // 1-based source line
  fields: string;     // trace fields used for this fact
  text: string;       // what the proof shows
}

export interface AskAnswer {
  kind: AskKind;
  supported: boolean; // true only when the trace proves the answer
  text: string;       // plain words, short enough for the panel
  proof: AskProof[];  // each fact has a proof; empty for unknown
  steps: number[];    // useful jump targets, in ascending order
}

const NO_ANSWER = 'The recording does not show an answer to that question. Ask about a value, a shared object, an error, a return value, or a freed node.';

function proofSteps(proof: AskProof[]): number[] {
  const steps = proof.map((p) => p.step).filter((n): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0);
  return [...new Set(steps)].sort((a, b) => a - b);
}

function answer(kind: Exclude<AskKind, 'unknown'>, text: string, proof: AskProof[]): AskAnswer {
  return { kind, supported: true, text, proof, steps: proofSteps(proof) };
}

function unknown(text: string, proof: AskProof[] = []): AskAnswer {
  return { kind: 'unknown', supported: false, text, proof, steps: proofSteps(proof) };
}

// ---------- values and frames ----------

function isTruncatedValue(v: Value | undefined): boolean {
  return !!v && (v.kind === 'truncated' || (v.kind === 'scalar' && v.truncated === true));
}

function valueText(v: Value | undefined, heap: Record<string, HeapNode>, max = 60): string {
  if (!v) return 'not set';
  switch (v.kind) {
    case 'scalar': {
      if (v.value === null) return v.type === 'NoneType' ? 'None' : 'null';
      if (typeof v.value === 'boolean') return v.value ? 'True' : 'False';
      if (typeof v.value === 'string') {
        const text = JSON.stringify(v.value);
        return text.length > max ? `${text.slice(0, max - 1)}…"` : text;
      }
      return String(v.value);
    }
    case 'ref': {
      const type = heap[v.id]?.type ?? 'object';
      return v.cell !== undefined ? `element ${v.cell} of ${type} ${v.id}` : `${type} ${v.id}`;
    }
    case 'opaque': return v.type;
    case 'truncated': return `${v.type} (value omitted)`;
  }
}

function sameValue(a: Value | undefined, b: Value | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'scalar' && b.kind === 'scalar') {
    return a.type === b.type && a.value === b.value && !!a.truncated === !!b.truncated;
  }
  if (a.kind === 'ref' && b.kind === 'ref') return a.id === b.id && a.cell === b.cell;
  if (a.kind === 'opaque' && b.kind === 'opaque') return a.type === b.type;
  if (a.kind === 'truncated' && b.kind === 'truncated') return a.type === b.type;
  return false;
}

function cleanValueText(raw: string): string {
  return raw.trim().replace(/^(?:the\s+value|value|equal\s+to|set\s+to)\s+/i, '').replace(/^["']|["']$/g, '').trim();
}

function claimedMatches(claimed: string, v: Value, heap: Record<string, HeapNode>): boolean {
  const c = cleanValueText(claimed).toLowerCase();
  if (!c) return true;
  if (v.kind === 'scalar') {
    if (v.value === null) return c === 'none' || c === 'null';
    if (typeof v.value === 'boolean') return c === (v.value ? 'true' : 'false');
    return c === String(v.value).toLowerCase();
  }
  if (v.kind === 'ref') {
    const type = (heap[v.id]?.type ?? 'object').toLowerCase();
    if (v.cell !== undefined) return c === `element ${v.cell} of ${type} ${v.id}`.toLowerCase() || c === `${type}${v.id}`.toLowerCase();
    return c === v.id.toLowerCase() || c === `${type} ${v.id}`.toLowerCase() || c === `${type}${v.id}`.toLowerCase();
  }
  return c === v.type.toLowerCase();
}

function sourceAt(trace: Trace, line: number): string {
  return (trace.source.split(/\r?\n/)[line - 1] ?? '').trim();
}

function lineText(trace: Trace, line: number | undefined): string {
  if (line === undefined) return '';
  const src = sourceAt(trace, line);
  return src ? ` "${src}"` : '';
}

function frameFor(ev: TraceEvent, depth: number, fn: string): Frame | undefined {
  const f = ev.frames[depth];
  return f && f.function === fn ? f : undefined;
}

interface NamedFrame { depth: number; fn: string; frame: Frame }

// The deepest visible frame that holds `name` at this step. A name in the current function wins over a caller.
function findNamedFrame(ev: TraceEvent, name: string): NamedFrame | undefined {
  for (let depth = ev.frames.length - 1; depth >= 0; depth--) {
    const frame = ev.frames[depth];
    if (Object.hasOwn(frame.locals, name)) return { depth, fn: frame.function, frame };
  }
  return undefined;
}

// First event of this call: walk back while the same frame (same function at the same depth) exists.
// A call event with only this frame present is its entry. This keeps two calls to f apart.
function invocationStart(events: TraceEvent[], at: number, depth: number, fn: string): number {
  let j = at;
  while (j > 0) {
    const cur = events[j], prev = events[j - 1];
    if (cur.event === 'call' && cur.frames.length === depth + 1 && frameFor(cur, depth, fn)) break;
    if (!frameFor(prev, depth, fn)) break;
    j--;
  }
  return j;
}

interface LocalChange { at: number; start: number; before?: Value; after: Value }

function lastLocalChange(trace: Trace, step: number, depth: number, fn: string, name: string): LocalChange | null {
  const events = trace.events;
  const start = invocationStart(events, step, depth, fn);
  const cur = frameFor(events[step], depth, fn)?.locals[name];
  if (!cur) return null;
  for (let e = step; e > start; e--) {
    const after = frameFor(events[e], depth, fn)?.locals[name];
    const before = frameFor(events[e - 1], depth, fn)?.locals[name];
    if (after && !sameValue(before, after)) return { at: e, start, before, after };
  }
  // No change since this call or the start of the recording: the value was bound with the frame.
  const first = frameFor(events[start], depth, fn)?.locals[name];
  return first ? { at: start, start, before: undefined, after: first } : null;
}

// Other locals named on the source line, with the values they held before the line ran.
function sourceInputs(trace: Trace, line: number, frame: Frame | undefined, exclude: string, heap: Record<string, HeapNode>): string[] {
  if (!frame) return [];
  const out: string[] = [];
  const seen = new Set<string>([exclude]);
  for (const word of sourceAt(trace, line).match(/[A-Za-z_]\w*/g) ?? []) {
    if (seen.has(word) || !Object.hasOwn(frame.locals, word)) continue;
    seen.add(word);
    const v = frame.locals[word];
    out.push(isTruncatedValue(v) ? `${word} was omitted` : `${word} was ${valueText(v, heap)}`);
    if (out.length >= 4) break;
  }
  return out;
}

function summarizeLocals(locals: Record<string, Value>, heap: Record<string, HeapNode>, max = 6): string {
  return Object.entries(locals)
    .filter(([, v]) => v.kind !== 'opaque' && !isTruncatedValue(v))
    .slice(0, max)
    .map(([name, v]) => `${name} = ${valueText(v, heap)}`)
    .join(', ');
}

// ---------- shared references ----------

interface PathInfo { id: string; pathA: string; pathB: string; direct: boolean }

function keyPath(key: Value): string {
  if (key.kind === 'scalar') {
    if (typeof key.value === 'string') return JSON.stringify(key.value);
    if (key.value === null) return 'None';
    return String(key.value);
  }
  return key.kind === 'ref' ? key.id : '?';
}

// Shortest paths from one object to the objects its cells, fields and entries refer to. Bounded in depth and count.
function reachablePaths(ev: TraceEvent, rootId: string, maxDepth = 4): Map<string, string> {
  const out = new Map<string, string>();
  if (!ev.heap[rootId]) return out;
  out.set(rootId, '');
  const queue: Array<{ id: string; path: string; depth: number }> = [{ id: rootId, path: '', depth: 0 }];
  let seen = 0;
  while (queue.length && seen < 500) {
    const cur = queue.shift()!;
    seen++;
    const node = ev.heap[cur.id];
    if (!node || cur.depth >= maxDepth) continue;
    const add = (v: Value, path: string) => {
      if (v.kind !== 'ref' || out.has(v.id) || !ev.heap[v.id]) return;
      out.set(v.id, path);
      queue.push({ id: v.id, path, depth: cur.depth + 1 });
    };
    (node.items ?? []).forEach((v, i) => add(v, `${cur.path}[${i}]`));
    for (const [field, v] of Object.entries(node.fields ?? {})) add(v, `${cur.path}.${field}`);
    for (const [key, v] of node.entries ?? []) add(v, `${cur.path}[${keyPath(key)}]`);
  }
  return out;
}

function sharedBetween(ev: TraceEvent, a: Value, b: Value): PathInfo | null {
  if (a.kind !== 'ref' || b.kind !== 'ref') return null;
  if (a.id === b.id && a.cell === b.cell) return { id: a.id, pathA: '', pathB: '', direct: true };
  const fromA = reachablePaths(ev, a.id), fromB = reachablePaths(ev, b.id);
  let best: PathInfo | null = null, bestScore = Infinity;
  for (const [id, pathA] of fromA) {
    const pathB = fromB.get(id);
    if (pathB === undefined) continue;
    const score = pathA.length + pathB.length;
    if (score < bestScore || (score === bestScore && best !== null && id < best.id)) {
      best = { id, pathA, pathB, direct: false };
      bestScore = score;
    }
  }
  return best;
}

function reaches(ev: TraceEvent, depth: number, fn: string, name: string, id: string): boolean {
  const v = frameFor(ev, depth, fn)?.locals[name];
  if (!v || v.kind !== 'ref') return false;
  return v.id === id || reachablePaths(ev, v.id).has(id);
}

// A claim that two things do not share needs a complete heap view: no truncation and no omitted nodes.
function hasMissingHeap(ev: TraceEvent): boolean {
  return ev.truncated.length > 0 || ev.unreached_heap !== undefined;
}

function sharedLabel(root: string, other: string, info: PathInfo, type: string): string {
  return info.direct
    ? `${root} and ${other} both point to ${type} ${info.id}`
    : `${root} and ${other} share ${type} ${info.id}: ${root}${info.pathA} and ${other}${info.pathB} refer to it`;
}

function sharedAnswer(trace: Trace, step: number, root: string, other: string): AskAnswer {
  if (root === other) return unknown('Ask about two different names.');
  const events = trace.events, ev = events[step];
  const fa = findNamedFrame(ev, root), fb = findNamedFrame(ev, other);
  if (!fa || !fb) {
    const missing = !fa ? root : other;
    return unknown(`The recording does not show a variable named ${missing} at step ${step}.`);
  }
  const va = fa.frame.locals[root], vb = fb.frame.locals[other];
  if (va.kind !== 'ref' || vb.kind !== 'ref') {
    return unknown(`The recording does not show ${root} and ${other} both pointing to objects at step ${step}.`);
  }
  const share = sharedBetween(ev, va, vb);
  if (!share) {
    if (hasMissingHeap(ev)) return unknown(`The recording omits some objects at step ${step}, so it cannot show whether ${root} and ${other} share an object.`);
    return unknown(`The recording shows that ${root} and ${other} do not share an object at step ${step}.`);
  }
  const type = ev.heap[share.id]?.type ?? 'object';

  // Find when this sharing began. Walk back only through the current calls of both frames.
  const minStep = Math.max(invocationStart(events, step, fa.depth, fa.fn), invocationStart(events, step, fb.depth, fb.fn));
  let e = step;
  for (let j = step; j >= minStep; j--) {
    const ej = events[j];
    const aJ = frameFor(ej, fa.depth, fa.fn)?.locals[root];
    const bJ = frameFor(ej, fb.depth, fb.fn)?.locals[other];
    if (!aJ || !bJ) break;
    const sj = sharedBetween(ej, aJ, bJ);
    if (!sj || sj.id !== share.id) break;
    e = j;
  }
  const evE = events[e];
  const aE = frameFor(evE, fa.depth, fa.fn)?.locals[root];
  const bE = frameFor(evE, fb.depth, fb.fn)?.locals[other];
  const shareE = aE && bE ? sharedBetween(evE, aE, bE) : null;
  const infoE = shareE ?? share;

  let causeLine: number | undefined;
  let causeText = '';
  if (e > 0) {
    const prev = events[e - 1];
    const people = [{ name: root, ...fa }, { name: other, ...fb }];
    const gained = people.find((p) => reaches(evE, p.depth, p.fn, p.name, share.id) && !reaches(prev, p.depth, p.fn, p.name, share.id));
    if (gained) {
      const prevFrame = frameFor(prev, gained.depth, gained.fn);
      const peer = gained.name === root ? other : root;
      if (prevFrame) {
        causeLine = prevFrame.line;
        const src = sourceAt(trace, causeLine);
        const after = infoE.direct
          ? `${gained.name} was set to the same ${type} ${infoE.id} as ${peer}`
          : `${root}${infoE.pathA} and ${other}${infoE.pathB} both refer to ${type} ${infoE.id}`;
        causeText = ` Line ${causeLine} ran${src ? ` "${src}"` : ''}; after it, ${after}.`;
      } else {
        const callerLine = events[e].frames[gained.depth - 1]?.line;
        causeLine = callerLine ?? events[e].line;
        causeText = ` Line ${causeLine} called ${gained.fn}${lineText(trace, causeLine)}; ${gained.name} was bound to the same ${type} ${infoE.id} as ${peer}.`;
      }
    }
  }

  let mutation: { step: number; line: number; text: string } | null = null;
  if (step > 0) {
    const prev = events[step - 1];
    const summary = describeStep(prev, ev, nullWordOf(trace), trace.source.split(/\r?\n/), false);
    const related = summary.changes.filter((c) => (c.kind === 'mutate' || c.kind === 'freed') && c.ids?.includes(share.id));
    if (related.length) {
      const line = prev.line;
      const src = sourceAt(trace, line);
      const text = `Between step ${step - 1} and step ${step}, line ${line} ran${src ? ` "${src}"` : ''} and changed ${type} ${share.id}: ${related.map((c) => c.text).join('; ')}.`;
      mutation = { step, line, text };
    }
  }

  let text = `At step ${step}, ${sharedLabel(root, other, share, type)}.${causeText}`;
  if (mutation) text += ` ${mutation.text}`;

  const proof: AskProof[] = [{
    step: e,
    line: causeLine ?? events[e].line,
    fields: `frames[].locals, heap[].items/fields/entries${causeLine !== undefined ? ', trace.source' : ''}`,
    text: `At step ${e}, ${root} is ${valueText(aE, evE.heap)} and ${other} is ${valueText(bE, evE.heap)}. ${sharedLabel(root, other, infoE, type)}.`,
  }];
  if (mutation) {
    proof.push({
      step: mutation.step,
      line: mutation.line,
      fields: `heap[]${ev.accesses?.length ? ', accesses[]' : ''}, trace.source`,
      text: mutation.text,
    });
  }
  return answer('shared', text, proof);
}

// ---------- value changed ----------

function valueAnswer(trace: Trace, step: number, name: string, claimed?: string): AskAnswer {
  const events = trace.events, ev = events[step];
  const nf = findNamedFrame(ev, name);
  if (!nf) return unknown(`The recording does not show a variable named ${name} at step ${step}.`);
  const cur = nf.frame.locals[name];
  if (isTruncatedValue(cur)) return unknown(`The recording does not show the full value of ${name} at step ${step}.`);
  const change = lastLocalChange(trace, step, nf.depth, nf.fn, name);
  if (!change) return unknown(`The recording does not show how ${name} got its value at step ${step}.`);

  const curText = valueText(cur, ev.heap);
  let lead = `At step ${step}, ${name} is ${curText}.`;
  if (claimed && !claimedMatches(claimed, cur, ev.heap)) lead = `At step ${step}, ${name} is ${curText}, not ${cleanValueText(claimed)}.`;

  const start = change.start;
  if (change.at === start) {
    const callerLine = nf.depth > 0 ? events[start].frames[nf.depth - 1]?.line : undefined;
    if (callerLine !== undefined) {
      const text = `${lead} Line ${callerLine} called ${nf.fn}${lineText(trace, callerLine)}, and ${name} was bound to ${curText}.`;
      return answer('value', text, [{
        step: start,
        line: callerLine,
        fields: 'frames[].locals, trace.source',
        text: `At step ${start}, the call to ${nf.fn} bound ${name} to ${curText}. The caller was at line ${callerLine}.`,
      }]);
    }
    return answer('value', `${lead} The recording starts with ${name} set to ${curText}.`, [{
      step: start,
      line: events[start].line,
      fields: 'frames[].locals',
      text: `At step ${start}: ${name} is ${curText}.`,
    }]);
  }

  const line = events[change.at - 1].frames[nf.depth]?.line ?? events[change.at - 1].line;
  const src = sourceAt(trace, line);
  const beforeEv = events[change.at - 1];
  const before = change.before;
  const oldPart = before === undefined
    ? `${name} was not set`
    : isTruncatedValue(before) ? `the earlier value of ${name} is omitted` : `${name} was ${valueText(before, beforeEv.heap)}`;
  const inputs = sourceInputs(trace, line, frameFor(beforeEv, nf.depth, nf.fn), name, beforeEv.heap);
  const facts = [oldPart, ...inputs].join('; ');
  const text = `${lead} Line ${line} ran${src ? ` "${src}"` : ''}; before that: ${facts}.`;

  const proof: AskProof[] = [{
    step: change.at - 1,
    line,
    fields: 'frames[].locals, line',
    text: `At step ${change.at - 1}, before line ${line} ran: ${facts}.`,
  }, {
    step: change.at,
    line,
    fields: 'frames[].locals, trace.source',
    text: `At step ${change.at}, ${name} is ${valueText(change.after, events[change.at].heap)}. Line ${line} is${src ? ` "${src}"` : ' the highlighted line'}.`,
  }];
  return answer('value', text, proof);
}

// ---------- value stayed the same ----------

function unchangedAnswer(trace: Trace, step: number, target: string): AskAnswer {
  const events = trace.events, ev = events[step];
  const nf = findNamedFrame(ev, target);
  if (!nf) return unknown(`The recording does not show a variable named ${target} at step ${step}.`);
  const cur = nf.frame.locals[target];
  if (isTruncatedValue(cur)) return unknown(`The recording does not show the full value of ${target} at step ${step}.`);

  if (step > 0) {
    const prevVal = frameFor(events[step - 1], nf.depth, nf.fn)?.locals[target];
    if (prevVal !== undefined && !sameValue(prevVal, cur)) {
      const changed = valueAnswer(trace, step, target);
      if (changed.supported) {
        return { ...changed, text: `Between step ${step - 1} and step ${step}, ${target} did change. ${changed.text}` };
      }
    }
  }

  const change = lastLocalChange(trace, step, nf.depth, nf.fn, target);
  if (!change) return unknown(`The recording does not show the value of ${target} at step ${step}.`);
  const proof: AskProof[] = [];
  let lastSentence: string;

  if (change.at > change.start) {
    const line = events[change.at - 1].frames[nf.depth]?.line ?? events[change.at - 1].line;
    const src = sourceAt(trace, line);
    const oldText = change.before === undefined
      ? 'was not set'
      : isTruncatedValue(change.before) ? 'had an omitted value' : `was ${valueText(change.before, events[change.at - 1].heap)}`;
    lastSentence = `Its last change was at line ${line}${src ? ` ("${src}")` : ''}: it ${oldText} at step ${change.at - 1} and became ${valueText(change.after, events[change.at].heap)} at step ${change.at}.`;
    proof.push({
      step: change.at,
      line,
      fields: 'frames[].locals, trace.source',
      text: `Between step ${change.at - 1} and step ${change.at}, line ${line} ran${src ? ` "${src}"` : ''} and set ${target} to ${valueText(change.after, events[change.at].heap)}.`,
    });
  } else {
    lastSentence = `It has had this value since its call or the start of the recording, at step ${change.at}.`;
    proof.push({ step: change.at, line: events[change.at].line, fields: 'frames[].locals', text: lastSentence });
  }

  let nowSentence = '';
  if (step > 0) {
    const prev = events[step - 1];
    const summary = describeStep(prev, ev, nullWordOf(trace), trace.source.split(/\r?\n/), false);
    const others = summary.changes.filter((c) => c.kind === 'mutate' || c.kind === 'freed' || c.kind === 'new-obj' || c.kind === 'new-var' || c.kind === 'set-var');
    const line = prev.line;
    const src = sourceAt(trace, line);
    if (others.length) {
      nowSentence = `Between step ${step - 1} and step ${step}, line ${line} ran${src ? ` "${src}"` : ''} and changed other things: ${others.map((c) => c.text).join('; ')}. ${target} stayed ${valueText(cur, ev.heap)}.`;
      proof.push({
        step,
        line,
        fields: `heap[], frames[].locals, trace.source${ev.accesses?.length ? ', accesses[]' : ''}`,
        text: nowSentence,
      });
    } else {
      nowSentence = `Between step ${step - 1} and step ${step}, no visible value changed; ${target} stayed ${valueText(cur, ev.heap)}.`;
      proof.push({
        step,
        line: ev.line,
        fields: 'frames[].locals',
        text: `At step ${step}, ${target} is ${valueText(cur, ev.heap)}.`,
      });
    }
  } else {
    proof.push({ step, line: ev.line, fields: 'frames[].locals', text: `At step ${step}, ${target} is ${valueText(cur, ev.heap)}.` });
  }

  const text = `At step ${step}, ${target} is ${valueText(cur, ev.heap)}. ${lastSentence}${nowSentence ? ` ${nowSentence}` : ''}`;
  return answer('value', text, proof);
}

// ---------- error ----------

interface ErrorQuestion { line?: number; thisLine?: boolean }

function nearestByStep<T extends { i: number }>(items: T[], step: number): T {
  return items.reduce((best, x) => {
    const d = Math.abs(x.i - step) * 2 + (x.i < step ? 1 : 0);
    const bd = Math.abs(best.i - step) * 2 + (best.i < step ? 1 : 0);
    return d < bd || (d === bd && x.i < best.i) ? x : best;
  });
}

function parseFailure(trace: Trace): AskAnswer {
  const err = trace.error!;
  const line = err.line, src = line !== undefined ? sourceAt(trace, line) : '';
  const detail = `${err.type}${err.message ? `: ${err.message}` : ''}`;
  const where = line !== undefined ? ` at line ${line}` : '';
  const text = /syntax|indent|parse/i.test(err.type)
    ? `The program did not run because ${line !== undefined ? `line ${line}` : 'the source'} could not be parsed: ${detail}.${src ? ` Line ${line} is "${src}".` : ''}`
    : `The program did not run${where}: ${detail}.${src ? ` Line ${line} is "${src}".` : ''}`;
  return answer('error', text, [{
    line,
    fields: 'error.type, error.line, error.message, diagnostics',
    text: `Top-level error: ${detail}${where}.`,
  }]);
}

function describeException(trace: Trace, pick: { e: TraceEvent; i: number }): AskAnswer {
  const { e, i } = pick;
  const events = trace.events, line = e.line, src = sourceAt(trace, line);
  const type = e.exception_type ?? trace.error?.type ?? 'an error';
  const top = trace.error && (trace.error.line === line || trace.error.type === type) ? trace.error : undefined;
  const message = top?.message;
  let text = `Line ${line} ran${src ? ` "${src}"` : ''} and raised ${type}${message ? `: ${message}` : ''}.`;

  const depth = e.frames.length - 1, fn = e.frames[depth].function;
  const beforeEv = i > 0 ? events[i - 1] : undefined;
  const sameLineBefore = beforeEv?.line === line;
  const valuesEv = sameLineBefore && beforeEv ? beforeEv : e;
  const valuesFrame = frameFor(valuesEv, depth, fn) ?? valuesEv.frames[valuesEv.frames.length - 1];
  const locals = valuesFrame.locals;
  const zeroNames = Object.entries(locals).filter(([, v]) => v.kind === 'scalar' && typeof v.value === 'number' && v.value === 0).map(([n]) => n);
  const atStep = sameLineBefore ? i - 1 : i;

  if (type === 'ZeroDivisionError' && zeroNames.length) {
    const rest = Object.entries(locals)
      .filter(([n, v]) => !zeroNames.includes(n) && v.kind !== 'opaque' && !isTruncatedValue(v))
      .slice(0, 3)
      .map(([n, v]) => `${n} was ${valueText(v, valuesEv.heap)}`);
    text += ` At step ${atStep}, before the line ran, ${zeroNames.map((n) => `${n} was 0`).join(' and ')}${rest.length ? ` (${rest.join(', ')})` : ''}.`;
  } else {
    const summary = summarizeLocals(locals, valuesEv.heap, 5);
    if (summary) text += ` At step ${atStep}, the local values were ${summary}.`;
  }

  const proof: AskProof[] = [];
  if (sameLineBefore && beforeEv) {
    const pDepth = beforeEv.frames.length - 1, pFn = beforeEv.frames[pDepth].function;
    const pFrame = frameFor(beforeEv, pDepth, pFn) ?? beforeEv.frames[pDepth];
    const summary = summarizeLocals(pFrame.locals, beforeEv.heap, 5);
    proof.push({
      step: i - 1,
      line,
      fields: 'frames[].locals, line',
      text: `At step ${i - 1}, before line ${line} ran${summary ? `: ${summary}` : ''}.`,
    });
  }
  proof.push({
    step: i,
    line,
    fields: 'event, exception_type, frames[].locals',
    text: `At step ${i}: exception ${type} at line ${line}.`,
  });
  if (top) {
    proof.push({
      step: i,
      line,
      fields: 'error.type, error.line, error.message, diagnostics',
      text: `The run status is ${trace.status}; the error is ${top.type}${top.message ? `: ${top.message}` : ''} at line ${top.line ?? 'unknown'}.`,
    });
  }
  return answer('error', text, proof);
}

function errorAnswer(trace: Trace, step: number, asked: ErrorQuestion): AskAnswer {
  const events = trace.events;
  const exceptions = events.map((e, i) => ({ e, i })).filter((x) => x.e.event === 'exception');

  if (asked.thisLine) {
    const line = events[step].line;
    const matches = exceptions.filter((x) => x.e.line === line && (x.i === step || x.i === step + 1));
    if (matches.length) return describeException(trace, matches[0]);
    return unknown(`The recording does not show the current line (line ${line}) failing at step ${step}.`);
  }
  if (asked.line !== undefined) {
    const matches = exceptions.filter((x) => x.e.line === asked.line);
    if (matches.length) return describeException(trace, nearestByStep(matches, step));
    if (trace.error?.line === asked.line) return parseFailure(trace);
    if (trace.error?.line !== undefined) return unknown(`The recording does not show line ${asked.line} failing. The error is at line ${trace.error.line}.`);
    if (trace.status !== 'ok' && trace.status !== 'error') return unknown(`The recording does not show line ${asked.line} failing. The run ended with status ${trace.status}.`);
    return unknown(`The recording does not show line ${asked.line} failing.`);
  }
  if (exceptions.length) return describeException(trace, nearestByStep(exceptions, step));
  if (trace.error) return parseFailure(trace);
  if (trace.status !== 'ok') return unknown(`The recording does not show a raised exception. The run ended with status ${trace.status}.`);
  return unknown(`The recording does not show an error at step ${step}.`);
}

// ---------- return value ----------

function returnAnswer(trace: Trace, step: number, fn: string | undefined, claimed?: string): AskAnswer {
  const events = trace.events;
  let cands = events.map((e, i) => ({ e, i })).filter((x) => {
    if (x.e.event !== 'return') return false;
    const name = x.e.frames[x.e.frames.length - 1]?.function ?? '';
    if (fn) return name === fn;
    return name !== '<module>' && name !== '<globals>';
  });
  if (!cands.length) return unknown(fn ? `The recording does not show ${fn} returning.` : `The recording does not show a function return at step ${step}.`);

  let mismatch = false;
  if (claimed) {
    const matching = cands.filter((x) => {
      const rv = x.e.return_value;
      return !!rv && !isTruncatedValue(rv) && claimedMatches(claimed, rv, x.e.heap);
    });
    if (matching.length) cands = matching;
    else mismatch = true;
  }

  const { e, i: r } = nearestByStep(cands, step);
  const depth = e.frames.length - 1;
  const name = e.frames[depth].function;
  const rv = e.return_value;
  if (!rv) return unknown(`The recording shows ${name} returned at step ${r} but has no return value.`);
  if (isTruncatedValue(rv)) return unknown(`The recording shows ${name} returned at step ${r}, but the returned value is omitted.`);
  const line = e.line, src = sourceAt(trace, line);
  const rvText = valueText(rv, e.heap);
  const shown = `returned ${rvText} at line ${line}${src ? ` ("${src}")` : ''}`;
  let text = `At step ${r}, ${name} ${shown}.`;
  if (mismatch && claimed) text = `At step ${r}, ${name} ${shown}, not ${cleanValueText(claimed)}.`;

  const proof: AskProof[] = [{
    step: r,
    line,
    fields: 'event, return_value, frames[].locals, trace.source',
    text: `At step ${r}: ${name} returned ${rvText}. Line ${line} is${src ? ` "${src}"` : ' not available'}.`,
  }];

  const start = invocationStart(events, r, depth, name);
  let cause: TraceEvent | undefined, causeAt = -1;
  for (let j = r - 1; j >= start; j--) {
    const ej = events[j];
    if (ej.event === 'line' && ej.line !== line && frameFor(ej, depth, name)) { cause = ej; causeAt = j; break; }
  }
  if (cause) {
    const causeFrame = frameFor(cause, depth, name)!;
    const localsText = summarizeLocals(causeFrame.locals, cause.heap, 6);
    const causeSrc = sourceAt(trace, cause.line);
    const nextLine = events[causeAt + 1]?.line ?? line;
    const sentence = `The last different line before the return was line ${cause.line}${causeSrc ? ` ("${causeSrc}")` : ''} at step ${causeAt}${localsText ? `, with ${localsText}` : ''}. The next step was line ${nextLine}.`;
    text += ` ${sentence}`;
    proof.push({
      step: causeAt,
      line: cause.line,
      fields: 'line, frames[].locals, trace.source',
      text: sentence,
    });
  }
  return answer('return', text, proof);
}

// ---------- freed node ----------

function freedAnswer(trace: Trace, step: number, question: string): AskAnswer {
  const events = trace.events, ev = events[step];
  let id: string | undefined;
  const named = (question.match(/[A-Za-z_]\w*/g) ?? []).find((w) => Object.hasOwn(ev.heap, w) || /^o\d+$/.test(w));
  if (named) {
    const node = ev.heap[named];
    if (!node) return unknown(`The recording does not show node ${named} at step ${step}.`);
    if (!node.freed) return unknown(`At step ${step}, ${node.type} ${named} is not marked freed.`);
    id = named;
  } else {
    const freed = Object.keys(ev.heap).filter((k) => ev.heap[k].freed);
    if (!freed.length) return unknown(`The recording does not show a freed node at step ${step}.`);
    if (freed.length > 1) return unknown(`More than one node is marked freed at step ${step}: ${freed.join(', ')}. Name the node in the question.`);
    id = freed[0];
  }
  const node = ev.heap[id];
  const type = node.type;

  // Earliest event in this freed period: where freed became true.
  let e = step, transition = false;
  for (let j = step; j > 0; j--) {
    const cur = events[j], prev = events[j - 1];
    if (cur.heap[id]?.freed === true && prev.heap[id]?.freed !== true) { e = j; transition = true; break; }
    if (cur.heap[id]?.freed !== true) break;
    e = j;
  }

  const proof: AskProof[] = [];
  let text = `At step ${step}, ${type} ${id} is marked freed.`;
  if (transition) {
    const line = events[e - 1].line;
    const src = sourceAt(trace, line);
    text = `At step ${step}, ${type} ${id} is marked freed. Line ${line} ran${src ? ` "${src}"` : ''} and freed ${type} ${id}.`;
    proof.push({
      step: e,
      line,
      fields: `heap[${id}].freed, trace.source`,
      text: `At step ${e - 1}, ${type} ${id} was not marked freed; at step ${e}, it is marked freed. Line ${line} ran${src ? ` "${src}"` : ''}.`,
    });
  } else {
    text += ' The recording does not show the line that freed it.';
    proof.push({
      step: e,
      line: events[e].line,
      fields: `heap[${id}].freed`,
      text: `At step ${e}, heap[${id}].freed is true.`,
    });
  }

  const pointers: string[] = [];
  for (let d = ev.frames.length - 1; d >= 0; d--) {
    for (const [name, v] of Object.entries(ev.frames[d].locals)) {
      if (v.kind === 'ref' && v.id === id && !pointers.includes(name)) pointers.push(name);
    }
  }
  if (pointers.length) {
    const names = pointers.join(' and ');
    text += ` ${names} still ${pointers.length === 1 ? 'points' : 'point'} to ${id} at step ${step}.`;
    proof.push({
      step,
      line: ev.line,
      fields: 'frames[].locals',
      text: `At step ${step}, ${pointers.map((n) => `${n} = ${type} ${id}`).join(', ')}.`,
    });
  } else {
    text += ` No captured variable points to ${id} at step ${step}.`;
  }

  const diags = (trace.diagnostics ?? []).filter((d) => {
    if (transition && d.freed_line === events[e - 1].line) return true;
    return /free/i.test(d.kind) && d.source === 'sanitizer' && d.line === ev.line;
  });
  for (const d of diags) {
    text += ` A sanitizer diagnostic at line ${d.line ?? 'unknown'} reports: ${d.message}`;
    proof.push({
      step,
      line: d.line,
      fields: 'diagnostics[].source, kind, message, line, freed_line, allocated_line',
      text: d.message,
    });
  }
  if (/use[- ]after[- ]free/i.test(question) && !diags.length) {
    text += ' The recording has no sanitizer diagnostic for a use after free.';
  }
  return answer('freed', text, proof);
}

// ---------- question parsing ----------

function normalizeQuestion(raw: string): string {
  return raw
    .replace(/[`"'\u2018\u2019\u201c\u201d]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[?!.\s]+$/, '');
}

function parseErrorQuestion(q: string): ErrorQuestion | null {
  let m = q.match(/^why\s+did\s+line\s+(\d+)\s+(?:fail|raise|error|crash)\b/i);
  if (m) return { line: Number(m[1]) };
  if (/^why\s+did\s+(?:this|the\s+current)\s+line\s+(?:fail|raise|error|crash)\b/i.test(q)) return { thisLine: true };
  if (/^why\s+(?:is|was)\s+there\s+an?\s+(?:error|exception)\b/i.test(q)) return {};
  if (/^why\s+did\s+(?:it|this|the\s+program|the\s+run)\s+(?:fail|crash|raise\s+an?\s+(?:error|exception)|stop)\b/i.test(q)) return {};
  return null;
}

function parseReturnQuestion(q: string): { fn?: string; claimed?: string } | null {
  let m = q.match(/^why\s+(?:did|does|do)\s+(?:it|this|that|the\s+function|the\s+call|the\s+program)\s+return(?:\s+(.+))?$/i);
  if (m) return { claimed: m[1]?.trim() || undefined };
  m = q.match(/^why\s+(?:did|does|do)\s+([A-Za-z_]\w*)\s+return(?:\s+(.+))?$/i);
  if (m) {
    const fn = m[1], claimed = m[2]?.trim() || undefined;
    if (/^(?:it|this|that|function|call|program)$/i.test(fn)) return { claimed };
    return { fn, claimed };
  }
  return null;
}

function parseMutationQuestion(q: string): { root: string; target: string } | null {
  const m = q.match(/^why\s+(?:did|does|do)\s+(?:changing\s+)?(.+?)\s+(?:also\s+)?change\s+([A-Za-z_]\w*)$/i);
  if (!m) return null;
  const root = m[1].trim().match(/^([A-Za-z_]\w*)/)?.[1];
  return root ? { root, target: m[2] } : null;
}

function parseSameQuestion(q: string): { a: string; b: string } | null {
  let m = q.match(/^why\s+(?:does|do|did)\s+([A-Za-z_]\w*)\s+(?:and\s+([A-Za-z_]\w*)\s+)?(?:both\s+)?(?:point|refer|lead)\s+(?:to\s+)?the\s+same(?:\s+(?!as\b)[A-Za-z_]\w*)?(?:\s+as\s+([A-Za-z_]\w*))?$/i);
  if (m) {
    const b = m[2] ?? m[3];
    if (b) return { a: m[1], b };
  }
  m = q.match(/^why\s+(?:are|is)\s+([A-Za-z_]\w*)\s+and\s+([A-Za-z_]\w*)\s+the\s+same(?:\s+[A-Za-z_]\w*)?$/i);
  if (m) return { a: m[1], b: m[2] };
  return null;
}

function parseValueQuestion(q: string): { name: string; claimed?: string } | null {
  let m = q.match(/^why\s+(?:does|do|did)\s+([A-Za-z_]\w*)\s+(?:hold|have|store|equal|=)\s+(.+)$/i);
  if (m) return { name: m[1], claimed: m[2].trim() };
  m = q.match(/^why\s+is\s+([A-Za-z_]\w*)\s+(?:set\s+to\s+|equal\s+to\s+)?(.+)$/i);
  if (m) return { name: m[1], claimed: m[2].trim() };
  return null;
}

/**
 * Answer one question about the recorded step.
 * Supported: value changed or stayed the same, shared object, line error, return value, freed node.
 * The answer is always in plain words. A claim without proof returns kind 'unknown' and supported false.
 */
export function answerQuestion(trace: Trace, step: number, question: string): AskAnswer {
  if (!trace.events.length) {
    if (trace.error) return parseFailure(trace);
    return unknown(trace.status === 'ok' ? 'The recording has no steps.' : `The recording has no steps. The run ended with status ${trace.status}.`);
  }
  if (!Number.isInteger(step) || step < 0 || step >= trace.events.length) return unknown(`Step ${step} is not in this recording.`);
  const q = normalizeQuestion(question);
  if (!q) return unknown('Ask a question about the recording.');

  if (/\bfreed\b/i.test(q) || /\buse[- ]after[- ]free\b/i.test(q)) return freedAnswer(trace, step, q);

  const err = parseErrorQuestion(q);
  if (err) return errorAnswer(trace, step, err);

  const ret = parseReturnQuestion(q);
  if (ret) return returnAnswer(trace, step, ret.fn, ret.claimed);

  const unchanged = q.match(/^why\s+(?:did|does|do)\s+(.+?)\s+not\s+change\s+([A-Za-z_]\w*)$/i);
  if (unchanged) return unchangedAnswer(trace, step, unchanged[2]);

  const mutation = parseMutationQuestion(q);
  if (mutation) return sharedAnswer(trace, step, mutation.root, mutation.target);

  const same = parseSameQuestion(q);
  if (same) return sharedAnswer(trace, step, same.a, same.b);

  const value = parseValueQuestion(q);
  if (value) return valueAnswer(trace, step, value.name, value.claimed);

  return unknown(NO_ANSWER);
}

/** One-click questions for the visible names at a step, each asking why the name holds its current value. */
export function nameQuestions(trace: Trace, step: number): { name: string; question: string }[] {
  if (!Number.isInteger(step) || step < 0 || step >= trace.events.length) return [];
  const ev = trace.events[step], seen = new Set<string>();
  const out: { name: string; question: string }[] = [];
  for (let depth = ev.frames.length - 1; depth >= 0 && out.length < 12; depth--) {
    for (const [name, v] of Object.entries(ev.frames[depth].locals)) {
      if (seen.has(name) || !/^[A-Za-z_]\w*$/.test(name) || v.kind === 'opaque' || isTruncatedValue(v)) continue;
      seen.add(name);
      const claim = v.kind === 'scalar'
        ? v.value === null ? (v.type === 'NoneType' ? 'None' : 'null') : typeof v.value === 'boolean' ? (v.value ? 'True' : 'False') : String(v.value)
        : valueText(v, ev.heap);
      out.push({ name, question: `Why does ${name} hold ${claim}?` });
      if (out.length >= 12) break;
    }
  }
  return out;
}
