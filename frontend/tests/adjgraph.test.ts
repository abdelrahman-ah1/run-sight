// Adjacency-list graphs: index-based detection, strict rejections, stable circle layout.
// Fixtures are real recordings of the programs in tests/programs/m6 (adjlist.py, adjlist.cpp, onebased.py, matrix.py).
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseTrace } from '../src/parseTrace';
import { adjNames, adjacencyOf, adjacencySpec, buildScene, buildScenes, newLayoutState, ADJ_LIMITS } from '../src/structures';
import type { Trace, TraceEvent } from '../src/types';

const load = (n: string): Trace => parseTrace(readFileSync(new URL(`./fixtures/m6/${n}.m6.json`, import.meta.url), 'utf8'));

// A minimal one-frame event with a hand-built heap, for the rejection corpus.
const scalar = (value: number | string | boolean | null, type?: string) => ({ kind: 'scalar' as const, type: type ?? (typeof value === 'number' ? 'int' : typeof value === 'boolean' ? 'bool' : 'str'), value });
const listOf = (items: ReturnType<typeof scalar>[], type = 'list') => ({ type, items, length: items.length });
const eventWith = (heap: TraceEvent['heap'], locals: Record<string, { kind: 'ref'; id: string }> = {}): TraceEvent =>
  ({ step: 0, event: 'line', line: 1, frames: [{ depth: 0, function: '<module>', line: 1, locals }], heap, stdout: '', stderr: '', truncated: [] });
// adj rows given as arrays of values; returns the event plus the outer id.
const adjEvent = (rows: (number | string | boolean)[][], opts: { type?: string; sharedRow?: number; truncatedRow?: number; uniform?: boolean } = {}) => {
  const heap: TraceEvent['heap'] = {};
  const lists = rows.map((r, i) => {
    const id = `r${i}`;
    const node = listOf(r.map((v) => scalar(v)) as ReturnType<typeof scalar>[], opts.type ?? 'list');
    if (opts.truncatedRow === i) { node.items = node.items.slice(0, 1); node.length = r.length; (node as { truncated?: boolean }).truncated = true; }
    heap[id] = node;
    return { kind: 'ref' as const, id };
  });
  heap['adj'] = { type: opts.type ?? 'list', items: lists, length: lists.length };
  const locals: Record<string, { kind: 'ref'; id: string }> = { adj: { kind: 'ref', id: 'adj' } };
  if (opts.sharedRow !== undefined) locals['alias'] = { kind: 'ref', id: `r${opts.sharedRow}` };
  return eventWith(heap, locals);
};

describe('adjacency detection from real recordings', () => {
  it('detects the Python BFS adjacency list as a 0-based graph and hides only its arrays', () => {
    const t = load('adjlist'), e = t.events[t.events.length - 1], specs = adjacencySpec(e, adjacencyOf(t));
    expect(specs).toHaveLength(1);
    const s = specs[0];
    expect(s.base).toBe(0);
    expect(s.n).toBe(5);
    expect(s.rows).toEqual([[1, 2], [3], [3, 4], [4], []]);
    const scene = buildScene(e, newLayoutState());
    for (const id of [s.outer, ...s.lists]) expect(scene.boxes[id], `${id} must not be drawn`).toBeUndefined();
    for (let i = 0; i < 5; i++) expect(scene.boxes[`${s.outer}#${i}`]?.circle).toBe(true);
    expect(scene.adjGroups).toHaveLength(1);
    expect(scene.adjGroups![0].label).toContain('adj');
    const edges = scene.links.filter((l) => l.from.startsWith(`${s.outer}#`) && l.to.startsWith(`${s.outer}#`));
    expect(edges).toHaveLength(6);   // 0->1, 0->2, 1->3, 2->3, 2->4, 3->4; no mutual pairs
    expect(scene.links.some((l) => l.from === s.outer || l.to === s.outer)).toBe(false);
  });
  it('detects the C++ vector<vector<int>> adjacency list the same way', () => {
    const t = load('adjcpp'), known = adjacencyOf(t);
    expect([...known.values()]).toContain(0);
    const e = t.events[60];
    const specs = adjacencySpec(e, known);
    expect(specs).toHaveLength(1);
    expect(specs[0].rows).toEqual([[1, 2], [3], [3, 4], [4], []]);
    const scene = buildScene(e, newLayoutState());
    for (let i = 0; i < 5; i++) expect(scene.boxes[`${specs[0].outer}#${i}`]?.circle).toBe(true);
  });
  it('builds every scene of the C++ recording without throwing, including after the buffer is released', () => {
    const scenes = buildScenes(load('adjcpp'));
    expect(scenes.length).toBeGreaterThan(100);
    const last = scenes[scenes.length - 1];
    expect(last.adjGroups ?? []).toHaveLength(0);   // buffer released: plain view, no crash, no half graph
  });
  it('detects 1-based indexing only when 0 appears nowhere and max equals n', () => {
    const t = load('onebased'), e = t.events[t.events.length - 1], specs = adjacencySpec(e, adjacencyOf(t));
    expect(specs).toHaveLength(1);
    expect(specs[0].base).toBe(1);
    const scene = buildScene(e, newLayoutState());
    for (const label of ['1', '2', '3']) expect(scene.boxes[`${specs[0].outer}#${label}`]?.circle).toBe(true);
    expect(scene.boxes[`${specs[0].outer}#0`]).toBeUndefined();
  });
});

describe('strict rejections: anything ambiguous stays in the plain view', () => {
  it('a uniform numeric rectangle is a matrix, not a graph', () => {
    const t = load('matrix');
    for (const e of t.events) expect(adjacencySpec(e, adjacencyOf(t))).toHaveLength(0);
    const scene = buildScene(t.events[t.events.length - 1], newLayoutState());
    expect(Object.values(scene.boxes).some((b) => b.kind === 'array')).toBe(true);   // still a cell strip
    expect(scene.adjGroups ?? []).toHaveLength(0);
  });
  it('rejects out-of-range values, both directions', () => {
    expect(adjacencySpec(adjEvent([[1], [4]]))).toHaveLength(0);      // 4 > n-1 and != n... n=2: out of range
    expect(adjacencySpec(adjEvent([[0], [-1]]))).toHaveLength(0);     // negative
  });
  it('rejects a row shared with another variable (no silent aliasing loss)', () => {
    const e = adjEvent([[1], [0]], { sharedRow: 0 });
    expect(adjacencySpec(e)).toHaveLength(0);
    const scene = buildScene(e, newLayoutState());
    expect(scene.boxes['r0'], 'shared row stays visible').toBeDefined();
    expect(scene.boxes['adj'], 'outer stays visible').toBeDefined();
  });
  it('rejects mixed or non-int rows: strings, floats, bools, nested refs', () => {
    expect(adjacencySpec(adjEvent([['x'], [0]]))).toHaveLength(0);
    expect(adjacencySpec(adjEvent([[true], [0]]))).toHaveLength(0);   // Python bool IS an int instance; the recorded type saves us
    const floats = adjEvent([[1], [0]]);
    (floats.heap['r0'].items![0] as { type: string }).type = 'float';
    expect(adjacencySpec(floats)).toHaveLength(0);
    const nested = eventWith({
      adj: { type: 'list', items: [{ kind: 'ref', id: 'r0' }, { kind: 'ref', id: 'r1' }], length: 2 },
      r0: { type: 'list', items: [{ kind: 'ref', id: 'r1' }], length: 1 },
      r1: { type: 'list', items: [], length: 0 },
    });
    expect(adjacencySpec(nested)).toHaveLength(0);                    // list of lists of lists: not an adjacency list
  });
  it('rejects a cut-off row (recording limits) rather than guessing', () => {
    expect(adjacencySpec(adjEvent([[1, 0], [0]], { truncatedRow: 0 }))).toHaveLength(0);
  });
  it('rejects fewer than 2 rows and more than the vertex cap', () => {
    expect(adjacencySpec(adjEvent([[0]]))).toHaveLength(0);
    expect(adjacencySpec(adjEvent(Array.from({ length: ADJ_LIMITS.vertices + 1 }, (_, i) => [(i + 1) % (ADJ_LIMITS.vertices + 1)])))).toHaveLength(0);
  });
  it('rejects the same row object twice', () => {
    const e = eventWith({
      adj: { type: 'list', items: [{ kind: 'ref', id: 'r0' }, { kind: 'ref', id: 'r0' }], length: 2 },
      r0: { type: 'list', items: [scalar(0)], length: 1 },
    });
    expect(adjacencySpec(e)).toHaveLength(0);
  });
  it('C++ int-family type names count as indices; bool does not', () => {
    const e = adjEvent([[1], [0]], { type: 'std::vector' });
    expect(adjacencySpec(e)).toHaveLength(1);
    (e.heap['r0'].items![0] as { type: string }).type = 'bool';
    expect(adjacencySpec(e)).toHaveLength(0);
  });
});

describe('trace-level consistency and stability', () => {
  it('draws the graph from the first event, while every row is still empty', () => {
    const trace = {
      limit_hit: undefined, schema_version: 'codeviz.trace/1.0', source: '', runtime: { implementation: 'cpython', version: '3' },
      limits: { wall_seconds: 1, events: 100, output_chars: 1000 }, status: 'ok', complete: true,
      events: [
        eventWith({ adj: { type: 'list', items: [{ kind: 'ref', id: 'r0' }, { kind: 'ref', id: 'r1' }], length: 2 }, r0: listOf([]), r1: listOf([]) }, { adj: { kind: 'ref', id: 'adj' } }),
        eventWith({ adj: { type: 'list', items: [{ kind: 'ref', id: 'r0' }, { kind: 'ref', id: 'r1' }], length: 2 }, r0: listOf([scalar(1)]), r1: listOf([scalar(0)]) }, { adj: { kind: 'ref', id: 'adj' } }),
      ],
    } as unknown as Trace;
    const scenes = buildScenes(trace);
    for (const s of scenes) { expect(s.boxes['adj#0']?.circle).toBe(true); expect(s.boxes['adj#1']?.circle).toBe(true); }
  });
  it('vertices keep their exact positions across steps where the graph does not change', () => {
    const scenes = buildScenes(load('adjlist'));
    const withGraph = scenes.map((s, i) => ({ s, i })).filter(({ s }) => (s.adjGroups ?? []).length > 0);
    expect(withGraph.length).toBeGreaterThan(10);
    // Positions must be identical between steps where the rest of the diagram is unchanged (new variables appearing
    // legitimately shift the whole graph block down; what must not move is a vertex relative to that block).
    for (let k = 1; k < withGraph.length; k++) {
      const a = withGraph[k - 1].s.boxes, b = withGraph[k].s.boxes;
      if (Object.keys(a).length !== Object.keys(b).length || !Object.keys(b).every((id) => a[id])) continue;
      for (const id of Object.keys(b)) {
        expect([b[id].x, b[id].y], `${id} moved between scenes ${withGraph[k - 1].i} and ${withGraph[k].i}`).toEqual([a[id].x, a[id].y]);
      }
    }
    const settled = withGraph.filter((_, k) => k > 0 && Object.keys(withGraph[k - 1].s.boxes).length === Object.keys(withGraph[k].s.boxes).length);
    expect(settled.length, 'the recording must have settled stretches to assert on').toBeGreaterThan(5);
  });
  it('detection and scene building stay fast on the largest recording', () => {
    const t = load('adjcpp'), known = adjacencyOf(t);
    const t0 = performance.now();
    for (const e of t.events) adjacencySpec(e, known);
    const detectMs = performance.now() - t0;
    const t1 = performance.now();
    buildScenes(t);
    const buildMs = performance.now() - t1;
    console.log(`adjacency perf: ${t.events.length} events, detection ${detectMs.toFixed(1)} ms total (${(detectMs / t.events.length).toFixed(3)} ms/event), scenes ${buildMs.toFixed(0)} ms`);
    expect(detectMs / t.events.length).toBeLessThan(1);   // budget: under 1 ms per event
    expect(buildMs).toBeLessThan(5000);
  });
});

// A dict of lists is the same graph as a list of lists, held as a mapping: Python {0: [1, 2], 1: [3]} records as entries.
const dictEvent = (rows: number[][], opts: { keys?: number[]; nonIntValue?: number } = {}) => {
  const heap: TraceEvent['heap'] = {};
  const keys = opts.keys ?? rows.map((_, i) => i);
  const entries: [ReturnType<typeof scalar>, { kind: 'ref'; id: string }][] = rows.map((r, i) => {
    const id = `d${i}`;
    heap[id] = listOf(r.map((v) => scalar(v)) as ReturnType<typeof scalar>[], 'list');
    return [scalar(keys[i]), { kind: 'ref' as const, id }];
  });
  if (opts.nonIntValue !== undefined) { heap['d0'] = listOf([scalar('x')] as ReturnType<typeof scalar>[], 'list'); }
  heap['graph'] = { type: 'dict', entries, length: entries.length };
  return eventWith(heap, { graph: { kind: 'ref', id: 'graph' } });
};

describe('a dict of lists is an adjacency list too', () => {
  it('draws a BFS over {0: [1, 2], 1: [3], 2: [3], 3: []} as a graph', () => {
    const e = dictEvent([[1, 2], [3], [3], []]);
    const specs = adjacencySpec(e);
    expect(specs).toHaveLength(1);
    const s = specs[0];
    expect(s.base).toBe(0);
    expect(s.n).toBe(4);
    expect(s.rows).toEqual([[1, 2], [3], [3], []]);
    const scene = buildScene(e, newLayoutState());
    for (let i = 0; i < 4; i++) expect(scene.boxes[`${s.outer}#${i}`]?.circle).toBe(true);
    const edges = scene.links.filter((l) => l.from.startsWith(`${s.outer}#`) && l.to.startsWith(`${s.outer}#`));
    expect(edges).toHaveLength(4);
  });
  it('takes the 1-based base from the keys when they start at 1', () => {
    const e = dictEvent([[2], [3], []], { keys: [1, 2, 3] });
    const s = adjacencySpec(e)[0];
    expect(s.base).toBe(1);
    expect(s.n).toBe(3);
    expect(s.rows).toEqual([[2], [3], []]);
  });
  it('rejects keys that are not the consecutive vertex set, and non-integer values', () => {
    expect(adjacencySpec(dictEvent([[1], [0]], { keys: [0, 2] }))).toHaveLength(0);
    expect(adjacencySpec(dictEvent([[1], [0]], { nonIntValue: 1 }))).toHaveLength(0);
  });
});

// The C++ shape: an array of chain heads, each chain a run of { to, next } records. `Edge* adj[4]` with `struct Edge { int to; Edge* next; }`.
const edgeChainEvent = (chains: (number[] | null)[]) => {
  const heap: TraceEvent['heap'] = {};
  const heads = chains.map((vals, i) => {
    if (!vals) return { kind: 'scalar' as const, type: 'Edge*', value: null };
    let next: { kind: 'ref'; id: string } | ReturnType<typeof scalar> = scalar(null, 'Edge*');
    for (let j = vals.length - 1; j >= 0; j--) {
      const id = `e${i}_${j}`;
      heap[id] = { type: 'Edge', fields: { to: scalar(vals[j]), next } };
      next = { kind: 'ref' as const, id };
    }
    return next as { kind: 'ref'; id: string };
  });
  heap['adj'] = { type: 'array', element_type: 'Edge *', items: heads as TraceEvent['heap'][string]['items'], length: heads.length };
  return eventWith(heap, { adj: { kind: 'ref', id: 'adj' } });
};

describe('an array of Edge chains is an adjacency list too', () => {
  it('draws Edge* adj[] with to/next chains as vertices and edges', () => {
    const e = edgeChainEvent([[1, 2], [3], [3], null]);
    const specs = adjacencySpec(e);
    expect(specs).toHaveLength(1);
    const s = specs[0];
    expect(s.base).toBe(0);
    expect(s.n).toBe(4);
    expect(s.rows).toEqual([[1, 2], [3], [3], []]);
    const scene = buildScene(e, newLayoutState());
    for (let i = 0; i < 4; i++) expect(scene.boxes[`${s.outer}#${i}`]?.circle).toBe(true);
    const edges = scene.links.filter((l) => l.from.startsWith(`${s.outer}#`) && l.to.startsWith(`${s.outer}#`));
    expect(edges).toHaveLength(4);
  });
  it('refuses a chain that loops or is shared', () => {
    const e = edgeChainEvent([[1], [0]]);
    // make the second chain point back at the first head: a cycle, which must fall back to the boxes
    (e.heap['e1_0'].fields as Record<string, unknown>)['next'] = { kind: 'ref', id: 'e0_0' };
    expect(adjacencySpec(e)).toHaveLength(0);
  });
});

describe('weighted adjacency: (to, weight) rows', () => {
  it('detects a dict of (to, weight) tuples and puts the weight on the arrow', () => {
    const heap: TraceEvent['heap'] = {};
    // graph = {0: [(1, 4), (2, 1)], 1: [(3, 1)], 2: [(3, 5)], 3: []}
    const pairs = (i: number, vals: [number, number][]) => {
      const id = `l${i}`;
      heap[id] = { type: 'list', items: vals.map(([t, w], j) => { const pid = `p${i}_${j}`; heap[pid] = { type: 'tuple', items: [scalar(t), scalar(w)] as TraceEvent['heap'][string]['items'], length: 2 }; return { kind: 'ref' as const, id: pid }; }), length: vals.length };
      return id;
    };
    const entries = [[[1, 4], [2, 1]], [[3, 1]], [[3, 5]], []].map((v, i) => [scalar(i), { kind: 'ref' as const, id: pairs(i, v as [number, number][]) }]);
    heap['graph'] = { type: 'dict', entries: entries as TraceEvent['heap'][string]['entries'], length: entries.length };
    const e = eventWith(heap, { graph: { kind: 'ref', id: 'graph' } });
    const specs = adjacencySpec(e);
    expect(specs).toHaveLength(1);
    const s = specs[0];
    expect(s.rows).toEqual([[1, 2], [3], [3], []]);
    expect(s.weights).toEqual([[4, 1], [1], [5], []]);
    const scene = buildScene(e, newLayoutState());
    const labels = scene.links.filter((l) => l.label).map((l) => l.label).sort();
    expect(labels).toEqual(['1', '1', '4', '5']);
  });
  it('still refuses a row that mixes plain ints with pairs', () => {
    const heap: TraceEvent['heap'] = {};
    heap['a0'] = { type: 'list', items: [scalar(1)] as TraceEvent['heap'][string]['items'], length: 1 };
    heap['p'] = { type: 'tuple', items: [scalar(2), scalar(9)] as TraceEvent['heap'][string]['items'], length: 2 };
    heap['a1'] = { type: 'list', items: [{ kind: 'ref', id: 'p' }] as TraceEvent['heap'][string]['items'], length: 1 };
    heap['adj'] = { type: 'list', items: [{ kind: 'ref', id: 'a0' }, { kind: 'ref', id: 'a1' }] as TraceEvent['heap'][string]['items'], length: 2 };
    const e = eventWith(heap, { adj: { kind: 'ref', id: 'adj' } });
    expect(adjacencySpec(e)).toHaveLength(0);
  });
});

describe('a plain edge list is a graph too', () => {
  const edgeList = (rows: number[][]) => {
    const heap: TraceEvent['heap'] = {};
    const items = rows.map((v, i) => { const id = `t${i}`; heap[id] = { type: 'tuple', items: v.map((x) => scalar(x)) as TraceEvent['heap'][string]['items'], length: v.length }; return { kind: 'ref' as const, id }; });
    heap['edges'] = { type: 'list', items: items as TraceEvent['heap'][string]['items'], length: items.length };
    return eventWith(heap, { edges: { kind: 'ref', id: 'edges' } });
  };
  it('draws Kruskal\'s [(1, 0, 1), (2, 0, 2), (3, 1, 3), (4, 2, 3)] as a weighted graph', () => {
    const e = edgeList([[1, 0, 1], [2, 0, 2], [3, 1, 3], [4, 2, 3]]);
    const specs = adjacencySpec(e);
    expect(specs).toHaveLength(1);
    const s = specs[0];
    expect(s.n).toBe(4);
    expect(s.base).toBe(0);
    expect(s.rows[0].sort()).toEqual([1, 2]);
    expect(s.weights?.[0].sort()).toEqual([1, 2]);
    const scene = buildScene(e, newLayoutState());
    for (let i = 0; i < 4; i++) expect(scene.boxes[`${s.outer}#${i}`]?.circle).toBe(true);
    const labels = scene.links.filter((l) => l.label).map((l) => Number(l.label)).sort();
    expect(labels).toEqual([1, 2, 3, 4]);
  });
  it('draws an unweighted [(0, 1), (1, 2), (0, 2)] as a triangle', () => {
    const s = adjacencySpec(edgeList([[0, 1], [1, 2], [0, 2]]))[0];
    expect(s.n).toBe(3);
    expect(s.rows.map((r) => r.length)).toEqual([2, 2, 2]);
  });
  it('refuses a list of points whose indexes leave a gap', () => {
    expect(adjacencySpec(edgeList([[1, 2], [3, 4]]))).toHaveLength(0);
  });
});

// A dict keyed by labels: {"A": [("B", 4), ("C", 2)], "B": [], ...}. The keys name the vertices, so the circles read A, B,
// C instead of an index, and a target that is not a key has no row to read its edges from.
type Cell = string | [string, number];
const strDictEvent = (rows: Record<string, Cell[]>, opts: { mixedKey?: boolean; duplicateKey?: boolean } = {}) => {
  const heap: TraceEvent['heap'] = {};
  const entries = Object.entries(rows).map(([k, r], i) => {
    const id = `s${i}`;
    const items = r.map((cell, j) => {
      if (typeof cell === 'string') return scalar(cell);
      const pid = `q${i}_${j}`;
      heap[pid] = { type: 'tuple', items: [scalar(cell[0]), scalar(cell[1])] as TraceEvent['heap'][string]['items'], length: 2 };
      return { kind: 'ref' as const, id: pid };
    });
    heap[id] = { type: 'list', items: items as TraceEvent['heap'][string]['items'], length: items.length };
    return [scalar(k), { kind: 'ref' as const, id }] as [ReturnType<typeof scalar>, { kind: 'ref'; id: string }];
  });
  if (opts.mixedKey) entries[1][0] = scalar(1);                       // one int key among the labels
  if (opts.duplicateKey) entries[1][0] = scalar(Object.keys(rows)[0]);
  heap['graph'] = { type: 'dict', entries: entries as TraceEvent['heap'][string]['entries'], length: entries.length };
  return eventWith(heap, { graph: { kind: 'ref', id: 'graph' } });
};

describe('a dict keyed by labels names its own vertices', () => {
  it('draws his Dijkstra graph as six circles labelled A to F with the weights on the arrows', () => {
    const e = strDictEvent({
      A: [['B', 4], ['C', 2]], B: [['C', 5], ['D', 10]], C: [['E', 3]], D: [['F', 11]], E: [['D', 4]], F: [],
    });
    const specs = adjacencySpec(e);
    expect(specs).toHaveLength(1);
    const s = specs[0];
    expect(s.base).toBe(0);
    expect(s.n).toBe(6);
    expect(s.labels).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    expect(s.rows).toEqual([[1, 2], [2, 3], [4], [5], [3], []]);
    expect(s.weights).toEqual([[4, 2], [5, 10], [3], [11], [4], []]);
    const scene = buildScene(e, newLayoutState());
    for (const id of [s.outer, ...s.lists]) expect(scene.boxes[id], `${id} must not be drawn`).toBeUndefined();
    for (let i = 0; i < 6; i++) expect(scene.boxes[`${s.outer}#${i}`]?.circle).toBe(true);
    const g = scene.adjGroups![0];
    expect(g.labels).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    const edges = scene.links.filter((l) => l.from.startsWith(`${s.outer}#`) && l.to.startsWith(`${s.outer}#`));
    expect(edges).toHaveLength(7);                                     // 4+2+5+10+3+11+4: every pair once, nothing invented
    expect(edges.map((l) => Number(l.label)).sort((a, b) => a - b)).toEqual([2, 3, 4, 4, 5, 10, 11]);
  });
  it('draws a row of plain labels, and an empty row adds no edge', () => {
    const s = adjacencySpec(strDictEvent({ A: ['B', 'C'], B: ['C'], C: [] }))[0];
    expect(s.labels).toEqual(['A', 'B', 'C']);
    expect(s.rows).toEqual([[1, 2], [2], []]);
    expect(s.weights).toBeUndefined();
    const e = strDictEvent({ A: [['B', 1]], B: [] });
    const one = adjacencySpec(e)[0];
    expect(one.rows).toEqual([[1], []]);
    const scene = buildScene(e, newLayoutState());
    expect(scene.links.filter((l) => l.from.startsWith(`${one.outer}#`) && l.to.startsWith(`${one.outer}#`))).toHaveLength(1);
  });
  it('draws a target that is not a key as a vertex with no outgoing edges', () => {
    const [spec] = adjacencySpec(strDictEvent({ A: [['B', 1]], B: [['Z', 2]] }));
    expect(spec.n).toBe(3);
    expect(spec.labels).toEqual(['A', 'B', 'Z']);
    expect(spec.rows).toEqual([[1], [2], []]);                      // Z has no row of its own
    expect(adjacencySpec(strDictEvent({ A: ['B'], B: [] }))).toHaveLength(1);
  });
  it('refuses a mixed int and string key set, a repeated label, and a uniform rectangle', () => {
    expect(adjacencySpec(strDictEvent({ A: [['B', 1]], B: [] }, { mixedKey: true }))).toHaveLength(0);
    expect(adjacencySpec(strDictEvent({ A: [['B', 1]], B: [] }, { duplicateKey: true }))).toHaveLength(0);
    // every row two wide: a table of pairs, not a graph
    expect(adjacencySpec(strDictEvent({ A: ['B', 'C'], B: ['C', 'A'], C: ['A', 'B'] }))).toHaveLength(0);
  });
  it('prints the variable name once, not once per frame that holds it', () => {
    expect(adjNames(['graph', 'dijkstra:graph'])).toEqual(['graph']);
    expect(adjNames(['dijkstra:graph'])).toEqual(['dijkstra:graph']);           // only the qualified name: keep it
    expect(adjNames(['adj', 'bfs:adj', 'solve:adj'])).toEqual(['adj']);
    expect(adjNames(['a', 'b'])).toEqual(['a', 'b']);
    const e = strDictEvent({ A: [['B', 1]], B: [] });
    e.frames = [
      { depth: 0, function: '<module>', line: 34, locals: { graph: { kind: 'ref', id: 'graph' } } },
      { depth: 1, function: 'dijkstra', line: 5, locals: { graph: { kind: 'ref', id: 'graph' }, dist: { kind: 'scalar', type: 'int', value: 0 } } },
    ] as TraceEvent['frames'];
    const g = buildScene(e, newLayoutState()).adjGroups![0];
    expect(g.label).toBe('graph (dict)');                              // was "graph, dijkstra:graph (dict)"
    expect(g.label.match(/graph/g)).toHaveLength(1);
  });
  it('draws his exact recording: the shared run at runsight.tech/s/XNXJKYK9T1wAuBeA0Yoexg', () => {
    const t = parseTrace(readFileSync(new URL('./fixtures/m6/strkeys.json', import.meta.url), 'utf8'));
    const scenes = buildScenes(t);
    expect(t.events).toHaveLength(102);
    const drawn = scenes.map((s, i) => ({ s, i })).filter(({ s }) => (s.adjGroups ?? []).length > 0);
    expect(drawn.length, 'the graph must be drawn at the steps where the dict exists').toBeGreaterThan(80);
    const g = drawn[0].s.adjGroups![0];
    expect(g.labels).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    const last = drawn[drawn.length - 1].s;
    const edges = last.links.filter((l) => l.from.includes('#') && l.to.includes('#'));
    expect(edges).toHaveLength(7);
    expect(edges.map((l) => Number(l.label)).sort((a, b) => a - b)).toEqual([2, 3, 4, 4, 5, 10, 11]);
  });
});

// Python also writes a graph as a dict of dicts, a dict/list of sets, a flat list of labelled edge tuples, or rows whose
// edge records use common field names (to/dest/cost/w). None of these may fall back to plain object boxes.
describe('dict-of-dicts, sets of neighbours, flat label tuples and named edge fields', () => {
  const heapNode = (n: unknown) => n as TraceEvent['heap'][string];
  const ref = (id: string) => ({ kind: 'ref' as const, id });
  const mapNode = (entries: [ReturnType<typeof scalar>, ReturnType<typeof scalar>][], length = entries.length) =>
    heapNode({ type: 'dict', entries, length });
  const setNode = (items: ReturnType<typeof scalar>[]) => heapNode({ type: 'set', items });

  const dictOfDictsEvent = (outer: [string | number, [string | number, number][]][]) => {
    const heap: TraceEvent['heap'] = {};
    const entries = outer.map(([key, row], i) => {
      const rid = `row${i}`;
      heap[rid] = mapNode(row.map(([to, w]) => [scalar(to), scalar(w)]));
      return [scalar(key), ref(rid)] as [ReturnType<typeof scalar>, { kind: 'ref'; id: string }];
    });
    heap['graph'] = mapNode(entries as unknown as [ReturnType<typeof scalar>, ReturnType<typeof scalar>][]);
    return eventWith(heap, { graph: ref('graph') });
  };

  it('draws a dict of dicts as a weighted graph, keyed by labels or integer indexes', () => {
    const labelled = dictOfDictsEvent([
      ['A', [['B', 4], ['C', 2]]], ['B', [['D', 3]]], ['C', [['D', 1]]], ['D', []],
    ]);
    const s = adjacencySpec(labelled);
    expect(s).toHaveLength(1);
    expect(s[0].labels).toEqual(['A', 'B', 'C', 'D']);
    expect(s[0].rows).toEqual([[1, 2], [3], [3], []]);
    expect(s[0].weights).toEqual([[4, 2], [3], [1], []]);
    const scene = buildScene(labelled, newLayoutState());
    for (let i = 0; i < 4; i++) expect(scene.boxes[`graph#${i}`]?.circle).toBe(true);
    for (const id of ['graph', ...s[0].lists]) expect(scene.boxes[id], `${id} must not be drawn`).toBeUndefined();
    const links = scene.links.filter((l) => l.from.startsWith('graph#') && l.to.startsWith('graph#'));
    expect(links.map((l) => Number(l.label)).sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);

    const indexed = dictOfDictsEvent([[0, [[1, 4], [2, 2]]], [1, [[3, 3]]], [2, [[3, 1]]], [3, []]]);
    const i = adjacencySpec(indexed)[0];
    expect(i.labels).toBeUndefined();
    expect(i.base).toBe(0);
    expect(i.rows).toEqual([[1, 2], [3], [3], []]);
    expect(i.weights).toEqual([[4, 2], [3], [1], []]);
  });

  it('refuses a dict of dicts with a non-numeric weight or mixed key kinds', () => {
    const badWeight = dictOfDictsEvent([['A', [['B', 4]]], ['B', []]]);
    badWeight.heap.row0.entries![0][1] = { kind: 'scalar', type: 'str', value: 'heavy' };
    expect(adjacencySpec(badWeight)).toHaveLength(0);
    expect(adjacencySpec(dictOfDictsEvent([['A', [['B', 1]]], [1, []]]))).toHaveLength(0);
  });

  const dictOfSetsEvent = (outer: [string | number, (string | number)[]][]) => {
    const heap: TraceEvent['heap'] = {};
    const entries = outer.map(([key, row], i) => {
      const rid = `set${i}`;
      heap[rid] = setNode(row.map((x) => scalar(x)));
      return [scalar(key), ref(rid)] as [ReturnType<typeof scalar>, { kind: 'ref'; id: string }];
    });
    heap['graph'] = mapNode(entries as unknown as [ReturnType<typeof scalar>, ReturnType<typeof scalar>][]);
    return eventWith(heap, { graph: ref('graph') });
  };

  it('draws dict-of-sets and array-of-sets neighbours, keyed by labels or integer indexes', () => {
    const labelled = dictOfSetsEvent([['A', ['B', 'C']], ['B', ['D']], ['C', ['D']], ['D', []]]);
    const s = adjacencySpec(labelled);
    expect(s).toHaveLength(1);
    expect(s[0].labels).toEqual(['A', 'B', 'C', 'D']);
    expect(s[0].rows).toEqual([[1, 2], [3], [3], []]);
    expect(s[0].weights).toBeUndefined();
    expect(buildScene(labelled, newLayoutState()).boxes['graph#0']?.circle).toBe(true);

    const indexedSet = dictOfSetsEvent([[0, [1, 2]], [1, [3]], [2, [3]], [3, []]]);
    expect(adjacencySpec(indexedSet)[0].rows).toEqual([[1, 2], [3], [3], []]);
    expect(adjacencySpec(indexedSet)[0].weights).toBeUndefined();

    const heap: TraceEvent['heap'] = {};
    const rows = [[1, 2], [2], [1], []];
    rows.forEach((r, i) => { heap[`s${i}`] = setNode(r.map((x) => scalar(x))); });
    heap['adj'] = heapNode({ type: 'list', items: rows.map((_, i) => ref(`s${i}`)), length: rows.length });
    const arraySets = adjacencySpec(eventWith(heap, { adj: ref('adj') }))[0];
    expect(arraySets.n).toBe(4);
    expect(arraySets.base).toBe(0);
    expect(arraySets.rows).toEqual(rows);
    expect(arraySets.weights).toBeUndefined();
  });

  const flatTupleEvent = (rows: (string | number)[][], container: 'list' | 'set' = 'list') => {
    const heap: TraceEvent['heap'] = {};
    const items = rows.map((row, i) => {
      const tid = `t${i}`;
      heap[tid] = heapNode({ type: 'tuple', items: row.map((v) => scalar(v)), length: row.length });
      return ref(tid);
    });
    heap['edges'] = container === 'set' ? heapNode({ type: 'set', items }) : heapNode({ type: 'list', items, length: items.length });
    return eventWith(heap, { edges: ref('edges') });
  };

  it('draws flat label edge tuples, weighted and unweighted, in a list or a set', () => {
    const weighted = flatTupleEvent([['A', 'B', 4], ['A', 'C', 2], ['B', 'D', 3], ['C', 'D', 1]]);
    const s = adjacencySpec(weighted)[0];
    expect(s.labels).toEqual(['A', 'B', 'C', 'D']);
    expect(s.n).toBe(4);
    expect(s.base).toBe(0);
    expect(s.rows).toEqual([[1, 2], [0, 3], [0, 3], [1, 2]]);
    expect(s.weights).toEqual([[4, 2], [4, 3], [2, 1], [3, 1]]);
    const scene = buildScene(weighted, newLayoutState());
    expect(scene.boxes['edges#0']?.circle).toBe(true);
    for (let i = 0; i < 4; i++) expect(scene.boxes[`t${i}`], `t${i} is an edge, not a box`).toBeUndefined();
    const plain = adjacencySpec(flatTupleEvent([['A', 'B'], ['B', 'C'], ['C', 'A']]))[0];
    expect(plain.weights).toBeUndefined();
    expect(plain.rows).toEqual([[1, 2], [0, 2], [1, 0]]);
    const setEdges = adjacencySpec(flatTupleEvent([['A', 'B', 4], ['B', 'C', 2], ['C', 'A', 3]], 'set'))[0];
    expect(setEdges.labels).toEqual(['A', 'B', 'C']);
    expect(setEdges.weights).toEqual([[4, 3], [4, 2], [2, 3]]);
    // Weight first, as Kruskal's tuples write it, is unambiguous once labels name the endpoints.
    const wFirst = adjacencySpec(flatTupleEvent([[4, 'A', 'B'], [2, 'A', 'C'], [3, 'B', 'D'], [1, 'C', 'D']]))[0];
    expect(wFirst.labels).toEqual(['A', 'B', 'C', 'D']);
    expect(wFirst.weights).toEqual([[4, 2], [4, 3], [2, 1], [3, 1]]);
    expect(adjacencySpec(flatTupleEvent([['A', 'B', 4], ['B', 'C']]))).toHaveLength(0);
  });

  it('keeps captions apart when two adjacency graphs draw side by side', () => {
    const heap: TraceEvent['heap'] = {};
    const add = (id: string) => {
      const rows: Record<string, string[]> = { A: ['B', 'C'], B: ['D'], C: ['D'], D: [] };
      const entries = Object.entries(rows).map(([key, ns], i) => {
        const rid = `${id}r${i}`;
        heap[rid] = setNode(ns.map((x) => scalar(x)));
        return [scalar(key), ref(rid)] as [ReturnType<typeof scalar>, { kind: 'ref'; id: string }];
      });
      heap[id] = mapNode(entries as unknown as [ReturnType<typeof scalar>, ReturnType<typeof scalar>][]);
    };
    add('g1'); add('g2');
    const e = eventWith(heap, { firstGraph: ref('g1'), secondGraph: ref('g2') });
    const scene = buildScene(e, newLayoutState());
    expect(scene.adjGroups).toHaveLength(2);
    const left = scene.adjGroups!.map((g) => Math.min(...g.vertices.map((id) => scene.boxes[id].x)));
    const firstCaption = `${scene.adjGroups![0].label}: graph, ${scene.adjGroups![0].vertices.length} vertices`;
    expect(left[1] - left[0]).toBeGreaterThan(firstCaption.length * 7.2 + 8);
  });

  it('reads edge rows named to/dest/cost/w, whether a class record or a dict', () => {
    const heap: TraceEvent['heap'] = {};
    const edgeRec = (id: string, fields: Record<string, ReturnType<typeof scalar>>) => heapNode({ type: 'Edge', fields });
    const row = (id: string, ids: string[]) => heapNode({ type: 'list', items: ids.map(ref), length: ids.length });
    heap['eAB'] = edgeRec('eAB', { to: scalar('B'), cost: scalar(4) });
    heap['eAC'] = edgeRec('eAC', { dest: scalar('C'), w: scalar(2) });
    heap['dBD'] = mapNode([[scalar('to'), scalar('D')], [scalar('cost'), scalar(3)]]);
    heap['eCD'] = edgeRec('eCD', { to: scalar('D'), w: scalar(1) });
    heap['rA'] = row('rA', ['eAB', 'eAC']);
    heap['rB'] = row('rB', ['dBD']);
    heap['rC'] = row('rC', ['eCD']);
    heap['rD'] = row('rD', []);
    const entries = [['A', 'rA'], ['B', 'rB'], ['C', 'rC'], ['D', 'rD']].map(([k, id]) => [scalar(k), ref(id)] as [ReturnType<typeof scalar>, { kind: 'ref'; id: string }]);
    heap['graph'] = mapNode(entries as unknown as [ReturnType<typeof scalar>, ReturnType<typeof scalar>][]);
    const e = eventWith(heap, { graph: ref('graph') });
    const s = adjacencySpec(e);
    expect(s).toHaveLength(1);
    expect(s[0].labels).toEqual(['A', 'B', 'C', 'D']);
    expect(s[0].rows).toEqual([[1, 2], [3], [3], []]);
    expect(s[0].weights).toEqual([[4, 2], [3], [1], []]);
    const scene = buildScene(e, newLayoutState());
    for (const id of ['eAB', 'eAC', 'dBD', 'eCD']) expect(scene.boxes[id], `${id} is an edge, not a box`).toBeUndefined();
    const labels = scene.links.filter((l) => l.from.startsWith('graph#') && l.to.startsWith('graph#')).map((l) => Number(l.label)).sort((a, b) => a - b);
    expect(labels).toEqual([1, 2, 3, 4]);

    const bad = flatTupleEvent([['A', 'B', 4], ['B', 'C', 2]]);
    (bad.heap.t0 as { items: ReturnType<typeof scalar>[] }).items = [scalar('A'), scalar('B'), scalar('4')];
    expect(adjacencySpec(bad)).toHaveLength(0);

    // A row of dict records with unrelated keys stays a plain list instead of becoming edges.
    const unrelated = eventWith({
      rA: heapNode({ type: 'list', items: [ref('meta')], length: 1 }),
      meta: mapNode([[scalar('name'), scalar('B')], [scalar('count'), scalar(1)]]),
      rB: heapNode({ type: 'list', items: [], length: 0 }),
      graph: mapNode([[scalar('A'), ref('rA')], [scalar('B'), ref('rB')]] as unknown as [ReturnType<typeof scalar>, ReturnType<typeof scalar>][]),
    }, { graph: ref('graph') });
    expect(adjacencySpec(unrelated)).toHaveLength(0);
  });
});
