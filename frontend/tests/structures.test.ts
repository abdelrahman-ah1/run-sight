import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseTrace } from '../src/parseTrace';
import type { HeapNode, TraceEvent, Value } from '../src/types';
import { sceneCache, buildScenes, buildScene, newLayoutState, adjacencySpec, changedBetween, laneSummary, linkPath, GEOM, cardRows, matrixSpec, VALUE, VALUE_ROW_H, valueBandH, valueBoxes, valueRowsOf } from '../src/structures';
const load = (name: string) => parseTrace(readFileSync(new URL(`../public/examples/${name}.trace.json`, import.meta.url), 'utf8'));
const lanes = (name: string) => { const t = load(name), s = buildScenes(t); return t.events.map((e, i) => s[i].lanes.map((l) => laneSummary(l, e, s[i]))); };
const last = <T,>(a: T[]) => a[a.length - 1];

describe('linked lists', () => {
  it('builds 3 -> 2 -> 1 by pushing at the head, ending in None', () => {
    expect(last(last(lanes('11_linked_list_build')))).toMatch(/Node list o\d+: 1 \(head, cur\) → 2 → 3 → None|Node list o\d+: 1 \(head\) → 2 → 3 → None/);
  });
  it('shows an empty list as no structure, then a single node ending in None', () => {
    const t = load('13_empty_and_single'), s = buildScenes(t);
    const first = s[0];
    expect(first.lanes).toHaveLength(0);
    const end = last(lanes('13_empty_and_single'))[0];
    expect(end).toMatch(/^Node list o\d+: 5 \(head, other\) → None$/);
    expect(last(s).lanes).toHaveLength(1);
    expect(last(s).lanes[0].ids).toHaveLength(1);
  });
  it('lists variables that are None when nothing is drawn', () => {
    const t = load('13_empty_and_single'), s = buildScenes(t);
    const i = t.events.findIndex((e) => e.frames[0].locals.head?.kind === 'scalar');
    expect(s[i].nulls).toContain('head');
  });
  it('draws a self cycle as one node with a link back to itself', () => {
    const t = load('07_cycle'), s = last(buildScenes(t));
    expect(s.lanes).toHaveLength(1);
    expect(s.lanes[0].end).toBe('cycle');
    const link = s.links[0];
    expect(link.from).toBe(link.to);
    expect(linkPath(link, s.boxes)).toContain('C');
  });
  it('inserts in the middle: the new node appears between its neighbours and later nodes shift right', () => {
    const t = load('12_linked_list_insert'), s = buildScenes(t), sum = lanes('12_linked_list_insert');
    const k = sum.findIndex((l) => l.some((x) => /1.*→ 2.*→ 3.*→ 4/.test(x)));
    expect(k).toBeGreaterThan(0);
    const before = s[k - 1], after = s[k];
    const id4 = Object.keys(after.boxes).find((id) => t.events[k].heap[id].fields?.value && (t.events[k].heap[id].fields!.value as any).value === 4)!;
    if (before.boxes[id4]) expect(after.boxes[id4].x).toBeGreaterThan(before.boxes[id4].x);
    expect(after.boxes[id4].x).toBe(GEOM.pad + 3 * (GEOM.nodeW + GEOM.gap));
  });
  it('ends with the tail pointing back to the head (cycle)', () => {
    const t = load('12_linked_list_insert'), s = last(buildScenes(t));
    expect(s.lanes[0].end).toBe('cycle');
    expect(s.lanes[0].ids).toHaveLength(4);
  });
  it('keeps aliases: two variables tag the same node', () => {
    const t = load('15_alias_list_nodes'), s = last(buildScenes(t));
    const tagged = Object.values(s.tags).find((names) => names.includes('b'));
    expect(tagged).toBeDefined();
  });
  it('does not mutate trace snapshots', () => {
    const t = load('12_linked_list_insert'), before = JSON.stringify(t);
    buildScenes(t);
    expect(JSON.stringify(t)).toBe(before);
  });
});

describe('arrays', () => {
  it('renders list items in order and grows on append, insert', () => {
    const sums = lanes('14_array_mutation');
    const text = sums.flat().join('\n');
    expect(text).toContain('[4, 1, 3]');
    expect(text).toContain('[4, 1, 3, 9]');
    expect(text).toContain('[7, 1, 3, 9]');
    expect(text).toContain('[7, 2, 1, 3, 9]');
  });
  it('draws a list of equal rows as one grid; its rows leave the diagram', () => {
    const t = load('14_array_mutation'), e = t.events.at(-1)!, s = last(buildScenes(t));
    const grid = Object.values(s.boxes).find((b) => b.matrix)!;
    expect(grid.matrix!.cols).toBe(2);
    expect(grid.matrix!.rows.map((r) => e.heap[r].items!.map((v) => (v as { value: number }).value))).toEqual([[1, 2], [3, 4]]);
    expect(grid.matrix!.rows.some((r) => s.boxes[r])).toBe(false);          // no separate row boxes...
    expect(s.links.filter((l) => l.from === grid.id)).toEqual([]);            // ...and no arrows to them
    expect([grid.w, grid.h]).toEqual([2 * GEOM.cell, 2 * GEOM.cell]);
  });
  it('marks omitted elements instead of hiding them', () => {
    const t = load('14_array_mutation');
    const e = JSON.parse(JSON.stringify(t.events[t.events.length - 1]));
    const id = Object.keys(e.heap).find((k) => e.heap[k].type === 'list')!;
    e.heap[id].length = 100; e.heap[id].truncated = true;
    const t2 = { ...t, events: [e] };
    const s = buildScenes(t2)[0];
    expect(laneSummary(s.lanes.find((l) => l.ids[0] === id)!, e, s)).toContain('more omitted');
    expect(s.boxes[id].w).toBe(((e.heap[id].items?.length ?? 0) + 1) * GEOM.cell);
  });
});

describe('stability', () => {
  for (const name of ['11_linked_list_build', '12_linked_list_insert', '13_empty_and_single', '14_array_mutation', '15_alias_list_nodes']) {
    it(`${name}: structures keep their rows while the structure count is unchanged`, () => {
      const t = load(name), s = buildScenes(t);
      for (let i = 1; i < s.length; i++) {
        // A row may close up when a structure disappears, and a list that splits in two gives one half a new row.
        if (s[i].lanes.length !== s[i - 1].lanes.length) continue;
        for (const id of Object.keys(s[i].boxes)) {
          const was = s[i - 1].boxes[id];
          if (was && was.kind !== 'card' && s[i].boxes[id].kind !== 'card') expect({ name, step: i, id, y: s[i].boxes[id].y }).toEqual({ name, step: i, id, y: was.y });
        }
      }
    });
  }
  it('nodes that are not touched do not move when a node is added after them', () => {
    const t = load('12_linked_list_insert'), s = buildScenes(t), sum = lanes('12_linked_list_insert');
    const k = sum.findIndex((l) => l.some((x) => /1.*→ 2.*→ 3.*→ 4/.test(x)));
    const head = s[k].lanes[0].ids[0];
    expect(s[k].boxes[head].x).toBe(s[k - 1].boxes[head].x);
  });
  it('builds scenes quickly for a large trace', () => {
    const base = load('11_linked_list_build'), ev = base.events[base.events.length - 1];
    const events = Array.from({ length: 10000 }, (_, i) => ({ ...ev, step: i }));
    const start = performance.now(); const s = buildScenes({ ...base, events }); const ms = performance.now() - start;
    console.log(`structures perf: ${events.length} snapshots in ${ms.toFixed(0)} ms`);
    expect(s).toHaveLength(10000); expect(ms).toBeLessThan(5000);
  });
});

describe('splits', () => {
  it('a list that splits in two keeps the half that still starts at the old head in the old row', () => {
    const t = load('15_alias_list_nodes'), s = buildScenes(t), a = last(s), b = s[s.length - 2];
    expect(b.lanes).toHaveLength(1);
    expect(a.lanes).toHaveLength(2);
    expect(a.lanes.some((l) => l.end === 'join')).toBe(true);
    const head = b.lanes[0].ids[0];
    expect(a.boxes[head].y).toBe(b.boxes[head].y);
    expect(a.lanes.find((l) => l.ids[0] === head)!.row).toBe(0);
  });
});

describe('change detection', () => {
  it('flags new and changed objects only', () => {
    const t = load('12_linked_list_insert');
    let sawAdded = false, sawChanged = false;
    for (let i = 1; i < t.events.length; i++) { const d = changedBetween(t.events[i - 1], t.events[i]); sawAdded ||= d.added.size > 0; sawChanged ||= d.changed.size > 0; }
    expect(sawAdded && sawChanged).toBe(true);
    expect(changedBetween(undefined, t.events[0]).changed.size).toBe(0);
    expect(changedBetween(t.events[3], t.events[3])).toEqual({ changed: new Set(), added: new Set() });
  });
});

describe('sceneCache', () => {
  it('gives exactly the scenes buildScenes gives, whatever order they are asked for (far seek first, then back, then the slices)', () => {
    for (const name of ['12_linked_list_insert', '07_cycle', '13_empty_and_single']) {
      const t = load(name), all = buildScenes(t), c = sceneCache(t), n = t.events.length;
      expect(JSON.stringify(c.get(n - 1))).toBe(JSON.stringify(all[n - 1]));      // a far seek builds everything before it, in order
      expect(c.built()).toBe(n);
      for (let i = n - 1; i >= 0; i--) expect(JSON.stringify(c.get(i))).toBe(JSON.stringify(all[i]));
      const d = sceneCache(t); let done = false; while (!done) done = d.step(2);
      expect(d.built()).toBe(n);
      for (let i = 0; i < n; i++) expect(JSON.stringify(d.get(i))).toBe(JSON.stringify(all[i]));
    }
  });
});

describe('sets', () => {
  const scalar = (value: number) => ({ kind: 'scalar' as const, type: 'int', value });
  it('a set card lists its elements without positions; a list card keeps them', () => {
    const set = { type: 'set', items: [scalar(1), scalar(3)], length: 2 };
    expect(cardRows(set).map((r) => r.label)).toEqual(['', '']);
    expect(cardRows({ type: 'std::set', items: [scalar(5)], length: 1 }).map((r) => r.label)).toEqual(['']);
    expect(cardRows({ type: 'Bag', items: [scalar(1), scalar(2)], length: 2 }).map((r) => r.label)).toEqual(['[0]', '[1]']);
  });
});

describe('maps', () => {
  it('a C++ map with all its entries shown claims none are missing', () => {
    const s = (v: string | number) => ({ kind: 'scalar' as const, type: typeof v === 'string' ? 'std::string' : 'int', value: v });
    const map = { type: 'dict', entries: [[s('ada'), s(36)], [s('bob'), s(25)]] as [ReturnType<typeof s>, ReturnType<typeof s>][], length: 2 };
    expect(cardRows(map).map((r) => r.note ?? '')).toEqual(['', '']);
    expect(cardRows({ ...map, length: 5, truncated: true }).at(-1)!.note).toBe('3 more not captured');
  });
});

describe('matrices', () => {
  const int = (value: number) => ({ kind: 'scalar' as const, type: 'int', value });
  const ref = (id: string) => ({ kind: 'ref' as const, id });
  const list = (items: Value[]) => ({ type: 'list', items, length: items.length });
  const event = (heap: Record<string, HeapNode>, locals: Record<string, Value>): TraceEvent =>
    ({ step: 0, event: 'line', line: 1, frames: [{ depth: 0, function: '<module>', line: 1, locals }], heap, stdout: '', stderr: '', truncated: [] });
  const grid = { o1: list([ref('o2'), ref('o3')]), o2: list([int(1), int(2)]), o3: list([int(3), int(4)]) };
  it('equal rows of plain values: one grid', () => {
    expect(matrixSpec(event(grid, { g: ref('o1') }))).toEqual([{ outer: 'o1', rows: ['o2', 'o3'], cols: 2, alias: [] }]);
  });
  it('keeps the grid when a variable also names a row, and reports that row as an alias', () => {
    expect(matrixSpec(event(grid, { g: ref('o1'), row: ref('o3') })))
      .toEqual([{ outer: 'o1', rows: ['o2', 'o3'], cols: 2, alias: [{ id: 'o3', row: 1 }] }]);
  });
  it('draws the aliased row as its own box pointing into its row of the grid', () => {
    const e = event(grid, { g: ref('o1'), row: ref('o3') }), scene = buildScene(e, newLayoutState());
    expect(scene.boxes.o1.matrix).toEqual({ rows: ['o2', 'o3'], cols: 2 });
    expect(scene.boxes.o3).toBeDefined();                                       // the second name keeps its own box
    const link = scene.links.find((l) => l.from === 'o3' && l.to === 'o1');
    expect(link?.row).toBe(1);                                                  // into row 1 of the grid
    expect(linkPath(link!, scene.boxes)).toBeTruthy();                 // a routed arrow into the grid
  });
  it('keeps the plain view when the rows differ in width, a cell holds a reference, or the same row appears twice', () => {
    expect(matrixSpec(event({ ...grid, o3: list([int(3)]) }, { g: ref('o1') }))).toEqual([]);           // ragged
    expect(matrixSpec(event({ ...grid, o3: list([int(3), ref('o2')]) }, { g: ref('o1') }))).toEqual([]); // a reference in a cell
    expect(matrixSpec(event({ o1: list([ref('o2'), ref('o2')]), o2: list([int(1)]) }, { g: ref('o1') }))).toEqual([]);   // the same row twice
  });
});

describe('a box for every variable that holds a plain value', () => {
  const scalars = (e: TraceEvent) => e.frames.flatMap((f, fi) => Object.entries(f.locals)
    .filter(([, v]) => v.kind === 'scalar').map(([n]) => [fi, n] as const));
  it('draws one box per scalar variable, in frame and row order', () => {
    const t = load('18_binary_search'), s = buildScenes(t);
    t.events.forEach((e, i) => expect(s[i].values.map((v) => [v.frame, v.name])).toEqual(scalars(e).map(([f, n]) => [f, n])));
  });
  it('puts two integers side by side in one row', () => {
    const s = last(buildScenes(load('01_scalars')));
    expect(s.values.map((v) => [v.name, v.value.value])).toEqual([['x', 3], ['y', 12]]);
    const [a, b] = s.values;
    expect(a.y).toBe(b.y);
    expect(b.x - a.x).toBe(VALUE.w + VALUE.gap);
  });
  it('keeps a list as one box, with no box for the names that point at it', () => {
    const s = last(buildScenes(load('05_alias')));
    expect(s.values).toHaveLength(0);
    expect(s.lanes).toHaveLength(1);
    expect(s.boxes[s.lanes[0].ids[0]].kind).toBe('array');
  });
  it('does not draw a box for a function or a class: they are not values', () => {
    const s = last(buildScenes(load('18_binary_search')));
    expect(s.values.map((v) => v.name)).not.toContain('make_sorted');
  });
  it('starts every object below the value band, and the band keeps its height as variables come and go', () => {
    const t = load('18_binary_search'), s = buildScenes(t), band = valueBandH(valueRowsOf(t));
    expect(band).toBeGreaterThan(0);
    for (const sc of s) for (const b of Object.values(sc.boxes)) expect(b.y).toBeGreaterThanOrEqual(band);
    // A variable that survives into the next step keeps its box where it was: no reflow when another one appears.
    const at = (i: number) => new Map(s[i].values.map((v) => [v.key, v]));
    for (let i = 1; i < s.length; i++) for (const [k, v] of at(i)) {
      const was = at(i - 1).get(k);
      if (was) expect([v.x, v.y], `${k} moved between steps ${i - 1} and ${i}`).toEqual([was.x, was.y]);
    }
  });
  it('wraps a long list of variables into rows below the first', () => {
    const int = (value: number) => ({ kind: 'scalar' as const, type: 'int', value });
    const locals = Object.fromEntries(Array.from({ length: VALUE.cols + 2 }, (_, i) => [`v${i}`, int(i)]));
    const e: TraceEvent = { step: 0, event: 'line', line: 1, frames: [{ depth: 0, function: '<module>', line: 1, locals }], heap: {}, stdout: '', stderr: '', truncated: [] };
    const v = valueBoxes(e);
    expect(v).toHaveLength(VALUE.cols + 2);
    expect(v[0].y).toBe(VALUE.top);
    expect(v[VALUE.cols].y).toBe(VALUE.top + VALUE_ROW_H);
    expect(v[VALUE.cols].x).toBe(GEOM.pad);
    expect(valueBandH(valueRowsOf({ events: [e], schema_version: 'codeviz.trace/1.0', source: '', runtime: { implementation: 'cpython', version: '3.12' }, limits: { wall_seconds: 1, events: 1, output_chars: 1 }, status: 'ok', complete: true }))).toBeGreaterThan(valueBandH(1));
  });
});

describe('C++ scalars: one box per variable, updated in place', () => {
  const int = (value: number) => ({ kind: 'scalar' as const, type: 'int', value });
  const at = (step: number, locals: Record<string, Value>): TraceEvent =>
    ({ step, event: 'line', line: 2, frames: [{ depth: 0, function: 'main', line: 2, locals }], heap: {}, stdout: '', stderr: '', truncated: [] });
  const trace = (events: TraceEvent[]) => ({ events, schema_version: 'codeviz.trace/1.0' as const, source: '', runtime: { implementation: 'g++', version: '13' },
    limits: { wall_seconds: 1, events: 10, output_chars: 100 }, status: 'ok' as const, complete: true });
  it('int a = 1; a = 5; is one box that changes value, not a second box', () => {
    const s = buildScenes(trace([at(0, { a: int(1) }), at(1, { a: int(5) })]));
    expect(s[0].values.map((v) => [v.key, v.value.value])).toEqual([['0:a', 1]]);
    expect(s[1].values.map((v) => [v.key, v.value.value])).toEqual([['0:a', 5]]);
    expect([s[1].values[0].x, s[1].values[0].y], 'the box stays where it was').toEqual([s[0].values[0].x, s[0].values[0].y]);
  });
  it('two C++ integers are two boxes, in declaration order', () => {
    const s = last(buildScenes(trace([at(0, { a: int(1), b: int(2) })])));
    expect(s.values.map((v) => v.name)).toEqual(['a', 'b']);
    expect(s.values[1].x).toBeGreaterThan(s.values[0].x);
  });
});

describe('a graph label that is only a target', () => {
  const str = (value: string) => ({ kind: 'scalar' as const, type: 'str', value });
  const ref = (id: string) => ({ kind: 'ref' as const, id });
  const list = (items: Value[]) => ({ type: 'list', items, length: items.length });
  const dict = (entries: [Value, Value][]) => ({ type: 'dict', entries, length: entries.length });
  const event = (heap: Record<string, HeapNode>, locals: Record<string, Value>): TraceEvent =>
    ({ step: 0, event: 'line', line: 1, frames: [{ depth: 0, function: '<module>', line: 1, locals }], heap, stdout: '', stderr: '', truncated: [] });
  const graph = { o1: dict([[str('A'), ref('o2')], [str('B'), ref('o3')]]), o2: list([str('B')]), o3: list([str('C')]) };

  it('becomes a vertex with no outgoing edges instead of refusing the whole graph', () => {
    const [spec] = adjacencySpec(event(graph, { g: ref('o1') }));
    expect(spec.n).toBe(3);
    expect(spec.labels).toEqual(['A', 'B', 'C']);
    expect(spec.rows).toEqual([[1], [2], []]);                 // C has no row of its own
    expect(spec.lists).toHaveLength(3);
  });
  it('still refuses a dict whose rows are a uniform rectangle, or whose keys repeat', () => {
    const rect = { o1: dict([[str('A'), ref('o2')], [str('B'), ref('o3')]]), o2: list([str('B'), str('C')]), o3: list([str('A'), str('C')]) };
    expect(adjacencySpec(event(rect, { g: ref('o1') }))).toEqual([]);
    const twice = { o1: dict([[str('A'), ref('o2')], [str('A'), ref('o3')]]), o2: list([str('B')]), o3: list([]) };
    expect(adjacencySpec(event(twice, { g: ref('o1') }))).toEqual([]);
  });
});

describe('an edge list with the weight first or last', () => {
  const int = (value: number) => ({ kind: 'scalar' as const, type: 'int', value });
  const ref = (id: string) => ({ kind: 'ref' as const, id });
  const tuple = (items: Value[]) => ({ type: 'tuple', items, length: items.length });
  const list = (items: Value[]) => ({ type: 'list', items, length: items.length });
  const event = (heap: Record<string, HeapNode>, locals: Record<string, Value>): TraceEvent =>
    ({ step: 0, event: 'line', line: 1, frames: [{ depth: 0, function: '<module>', line: 1, locals }], heap, stdout: '', stderr: '', truncated: [] });
  const edges = (rows: number[][]) => {
    const heap: Record<string, HeapNode> = {};
    const ids = rows.map((r, i) => { heap[`t${i}`] = tuple(r.map(int)); return `t${i}`; });
    heap.o1 = list(ids.map(ref));
    return heap;
  };

  it('reads (weight, u, v) as Kruskal writes it', () => {
    const [s] = adjacencySpec(event(edges([[4, 0, 1], [1, 0, 2], [2, 2, 1], [1, 1, 3], [5, 2, 3]]), { e: ref('o1') }));
    expect(s.n).toBe(4);
    expect(s.rows[0]).toEqual([1, 2]);
  });
  it('reads (u, v, weight) when only that reading fits', () => {
    const [s] = adjacencySpec(event(edges([[0, 1, 10], [0, 2, 20], [2, 1, 5], [1, 3, 7]]), { e: ref('o1') }));
    expect(s.n).toBe(4);
    expect(s.rows[0]).toEqual([1, 2]);                        // 0 -> 1 and 0 -> 2, weights 10 and 20
    expect(s.weights?.[0]).toEqual([10, 20]);
  });
  it('picks the reading that needs fewer vertices when both fit, and refuses when the counts tie', () => {
    // (u, v, w) with weights 4, 1, 2, 1, 5: read as (w, u, v) it needs 5 vertices, read as (u, v, w) it needs 4, and the
    // weights are what inflates the wrong reading, so the 4-vertex reading wins.
    const [s] = adjacencySpec(event(edges([[0, 1, 4], [0, 2, 1], [2, 1, 2], [1, 3, 1], [2, 3, 5]]), { e: ref('o1') }));
    expect(s.n).toBe(4);
    expect(s.rows[0]).toEqual([1, 2]);
    // Both readings need three vertices: the data does not say which column is the weight, so nothing is drawn.
    expect(adjacencySpec(event(edges([[1, 0, 2], [2, 1, 0]]), { e: ref('o1') }))).toEqual([]);
  });
});
