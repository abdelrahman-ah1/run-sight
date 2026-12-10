import { describe, expect, it } from 'vitest';
import { activeVertex, buildGraphScene, graphLayout, graphSource, settledAt, weightedAdjSpec } from '../src/graphview';
import type { HeapNode, TraceEvent, Value } from '../src/types';

// The graph his dijkstra program builds, as the recorder hands it over: adj is five rows of (to, weight) pairs, and dist
// and parent are int arrays beside it. Same six edges, same relaxation order.
const ref = (id: string): Value => ({ kind: 'ref', id });
const int = (value: number): Value => ({ kind: 'scalar', type: 'int', value });

function graphEvent(dist: number[], parent: number[], locals: Record<string, Value> = {}): TraceEvent {
  const edges = [[0, 1, 4], [0, 2, 1], [2, 1, 2], [1, 3, 1], [2, 3, 5], [3, 4, 3]];
  const rows: number[][] = [[], [], [], [], []];
  for (const [u, v, w] of edges) { rows[u].push(v, w); rows[v].push(u, w); }
  const heap: Record<string, HeapNode> = {};
  const rowIds = rows.map((_, i) => `r${i}`);
  rows.forEach((flat, i) => {
    const tuples: string[] = [];
    for (let k = 0; k < flat.length; k += 2) { const t = `t${i}_${k}`; heap[t] = { type: 'tuple', items: [int(flat[k]), int(flat[k + 1])] } as HeapNode; tuples.push(t); }
    heap[rowIds[i]] = { type: 'list', items: tuples.map(ref) } as HeapNode;
  });
  heap.adj = { type: 'list', items: rowIds.map(ref) } as HeapNode;
  heap.dist = { type: 'list', items: dist.map(int) } as HeapNode;
  heap.parent = { type: 'list', items: parent.map(int) } as HeapNode;
  return { event: 'line', line: 25, step: 0, frames: [{ function: 'dijkstra', depth: 1, line: 25, locals: { adj: ref('adj'), dist: ref('dist'), parent: ref('parent'), ...locals } }], heap } as unknown as TraceEvent;
}

describe('the weighted adjacency list', () => {
  const ev = graphEvent([0, 3, 1, 4, 7], [-1, 2, 0, 1, 3]);

  it('is found by its shape: rows of (to, weight) pairs whose first element is a vertex', () => {
    const spec = weightedAdjSpec(ev)!;
    expect(spec.n).toBe(5);
    expect(spec.rows).toEqual(['r0', 'r1', 'r2', 'r3', 'r4']);
    expect(spec.edges).toHaveLength(12);                       // six edges, stored both ways
    expect(spec.by).toBe('shape:weighted-adj+name:dist/parent');
  });

  it('takes dist and parent by name, and says so, because the shape cannot tell them apart', () => {
    const spec = weightedAdjSpec(ev)!;
    expect(spec.distId).toBe('dist');
    expect(spec.parentId).toBe('parent');
    expect(spec.by).toContain('name:dist/parent');
  });

  it('places vertices by distance from the source, index order inside a column', () => {
    const spec = weightedAdjSpec(ev)!;
    expect(graphSource(spec, ev)).toBe(0);
    const at = new Map(graphLayout(spec, 0).map((b) => [b.id, `${b.col}:${b.row}`]));
    expect(at.get('r0')).toBe('0:0');                          // source
    expect(at.get('r1')).toBe('1:0');                          // 0 -> 1
    expect(at.get('r2')).toBe('1:1');                          // 0 -> 2, after 1 because its index is higher
    expect(at.get('r3')).toBe('2:0');
    expect(at.get('r4')).toBe('3:0');
  });

  it('draws one line per pair with the weight at the midpoint', () => {
    const scene = buildGraphScene(ev)!;
    expect(Object.keys(scene.boxes)).toHaveLength(5);
    expect(scene.links).toHaveLength(6);
    expect(scene.links.map((l) => l.label).sort()).toEqual(['1', '1', '2', '3', '4', '5']);
    for (const l of scene.links) expect(l.mid).toBeDefined();
    expect(scene.decision).toBe('shape:weighted-adj+name:dist/parent');
  });

  it('shows dist and parent inside the vertex card, with the vertex number leading it', () => {
    const scene = buildGraphScene(ev)!;
    const v3 = scene.boxes.r3;
    expect(v3.head).toBe('v3');
    expect(v3.corner).toBe('r3');
    expect(v3.rows!.map((r) => r.label)).toEqual(['dist', 'parent']);
    expect((v3.rows![0].value as { value: number }).value).toBe(4);
    expect((v3.rows![1].value as { value: number }).value).toBe(1);
  });

  it('marks the settled vertices and the one this line is relaxing', () => {
    const scene = buildGraphScene(ev, { settled: new Set([0, 2]), active: 1 })!;
    expect(scene.boxes.r0.head).toBe('v0 ✓');
    expect(scene.boxes.r2.head).toBe('v2 ✓');
    expect(scene.boxes.r1.head).toBe('v1 •');
    expect(scene.boxes.r4.head).toBe('v4');
    expect(activeVertex(weightedAdjSpec(ev)!, graphEvent([0, 3, 1, 4, 7], [-1, 2, 0, 1, 3], { u: int(1), v: int(3) }))).toBe(1);
  });

  it('draws nothing when the rows are not pairs: a plain adjacency list stays with the memory view', () => {
    const plain = graphEvent([0, 3, 1, 4, 7], [-1, 2, 0, 1, 3]);
    plain.heap.r0 = { type: 'list', items: [int(1), int(2)] } as HeapNode;   // vertex numbers, not pairs
    expect(weightedAdjSpec(plain)).toBeNull();
    expect(buildGraphScene(plain)).toBeNull();
  });
});

describe('settledAt', () => {
  // A two-vertex weighted list, so the detector sees a graph, plus the `u` local the active vertex comes from.
  const graph = {
    A: { kind: 'list', items: [{ kind: 'ref', id: 'r0' }, { kind: 'ref', id: 'r1' }] },
    r0: { kind: 'list', items: [{ kind: 'ref', id: 'p0' }] },
    r1: { kind: 'list', items: [{ kind: 'ref', id: 'p1' }] },
    p0: { kind: 'list', items: [{ kind: 'scalar', value: 1 }, { kind: 'scalar', value: 1 }] },
    p1: { kind: 'list', items: [{ kind: 'scalar', value: 0 }, { kind: 'scalar', value: 1 }] },
  } as any;
  const ev = (u: number | null) => ({ line: 1, globals: {}, heap: graph, frames: [{ id: 'v0', locals: u === null ? {} : { u: { kind: 'scalar', value: u } } }] }) as any;
  // Vertex 0 is active at steps 1 and 2, vertex 1 from step 3 on, so each is settled on the step after it was active.
  const events = [ev(null), ev(0), ev(0), ev(1), ev(1)];

  it('grows one vertex per popped step and keeps each step its own set', () => {
    expect([...settledAt(events, 0)]).toEqual([]);
    expect([...settledAt(events, 1)]).toEqual([]);
    expect([...settledAt(events, 2)]).toEqual([0]);
    expect([...settledAt(events, 3)]).toEqual([0]);
    expect([...settledAt(events, 4)]).toEqual([0, 1]);
  });

  it('scrubbing backwards does not reuse the later set', () => {
    settledAt(events, 4);
    expect([...settledAt(events, 2)]).toEqual([0]);
    expect([...settledAt(events, 1)]).toEqual([]);
    expect([...settledAt(events, 4)]).toEqual([0, 1]);
  });

  it('is stable across repeated reads and saturates past the end', () => {
    const a = settledAt(events, 4);
    expect(settledAt(events, 4)).toBe(a);
    expect([...settledAt(events, 99)]).toEqual([0, 1]);
    expect([...settledAt([], 0)]).toEqual([]);
  });
});
