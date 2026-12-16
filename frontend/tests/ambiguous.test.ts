// A uniform rectangle of int cells that also fits one index base is both a grid and a graph, and the recording says
// nothing about which one the program meant. These tests pin the detection of exactly those shapes, the default
// drawing (the grid, unchanged), and both drawings of the same input.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseTrace } from '../src/parseTrace';
import { adjacencySpec, ambiguousSpec, buildScene, graphReadingOf, matrixSpec, newLayoutState } from '../src/structures';
import type { Trace, TraceEvent, Value } from '../src/types';

const load = (n: string): Trace => parseTrace(readFileSync(new URL(`./fixtures/m6/${n}.m6.json`, import.meta.url), 'utf8'));

const scalar = (value: number) => ({ kind: 'scalar' as const, type: 'int', value });
const listOf = (items: Value[], type = 'list') => ({ type, items, length: items.length });
// One event holding `g = [[...], [...]]`: the outer list is `g`, each row is its own node, and a local `g` points at it.
const rectEvent = (grid: number[][], opts: { type?: string; shareRow?: number; cutRow?: number } = {}): TraceEvent => {
  const heap: TraceEvent['heap'] = {};
  const rowIds = grid.map((row, i) => {
    const id = `r${i}`;
    const node = listOf(row.map(scalar), opts.type ?? 'list');
    if (opts.cutRow === i) { node.items = node.items.slice(0, 1); node.length = row.length; (node as { truncated?: boolean }).truncated = true; }
    heap[id] = node;
    return id;
  });
  if (opts.shareRow !== undefined) rowIds[1] = rowIds[opts.shareRow];
  heap['g'] = listOf(rowIds.map((id) => ({ kind: 'ref' as const, id })), opts.type ?? 'list');
  return { step: 0, event: 'line', line: 1, frames: [{ depth: 0, function: '<module>', line: 1, locals: { g: { kind: 'ref', id: 'g' } } }],
    heap, stdout: '', stderr: '', truncated: [] };
};
const graphScene = (event: TraceEvent, asGraph: boolean) => {
  const state = newLayoutState();
  state.graphAs = asGraph ? new Set(['g']) : undefined;
  return buildScene(event, state);
};
const vertexEdges = (scene: ReturnType<typeof buildScene>, outer = 'g') => {
  const v = new RegExp(`^${outer}#`);
  return scene.links.filter((l) => v.test(l.from) && v.test(l.to));
};

describe('a grid that could also be a graph', () => {
  it('a 3 by 3 grid of 0s and 1s is ambiguous, and its graph reading is the adjacency matrix', () => {
    const e = rectEvent([[0, 1, 0], [0, 0, 1], [1, 0, 0]]);
    const amb = ambiguousSpec(e);
    expect(amb).toHaveLength(1);
    expect(amb[0]).toMatchObject({ outer: 'g', n: 3, cols: 3, base: 0, reading: 'matrix' });
    expect(graphReadingOf(amb[0]).rows).toEqual([[1], [2], [0]]);
  });

  it('is a grid by default, exactly as before: one matrix box, no graph group', () => {
    const e = rectEvent([[0, 1, 0], [0, 0, 1], [1, 0, 0]]);
    expect(adjacencySpec(e)).toHaveLength(0);            // the uniform-rectangle rule still refuses it
    expect(matrixSpec(e)).toHaveLength(1);
    const scene = graphScene(e, false);
    expect(scene.boxes['g']?.matrix).toMatchObject({ cols: 3 });
    expect(scene.adjGroups).toHaveLength(0);
  });

  it('drawn as a graph, the same input gives three vertices and the three edges of the cycle', () => {
    const e = rectEvent([[0, 1, 0], [0, 0, 1], [1, 0, 0]]);
    const scene = graphScene(e, true);
    expect(scene.boxes['g']).toBeUndefined();            // no grid box once it is a graph
    expect(['g#0', 'g#1', 'g#2'].every((id) => !!scene.boxes[id])).toBe(true);
    expect(vertexEdges(scene).map((l) => `${l.from}->${l.to}`).sort()).toEqual(['g#0->g#1', 'g#1->g#2', 'g#2->g#0']);
    expect(scene.adjGroups?.[0]?.vertices).toEqual(['g#0', 'g#1', 'g#2']);
  });

  it('a rectangle that names no vertex is a grid and gets no switch', () => {
    const e = rectEvent([[5, 6], [7, 8]]);
    expect(ambiguousSpec(e)).toHaveLength(0);
    expect(matrixSpec(e)).toHaveLength(1);
  });

  it('a shared row keeps the plain view, so it is never ambiguous', () => {
    const e = rectEvent([[0, 1], [1, 0]], { shareRow: 0 });
    expect(ambiguousSpec(e)).toHaveLength(0);
  });

  it('a row the recording cut off is never ambiguous', () => {
    const e = rectEvent([[0, 1], [1, 0]], { cutRow: 1 });
    expect(ambiguousSpec(e)).toHaveLength(0);
  });

  it('a uniform rectangle that is not square or not 0/1 is read as neighbour lists', () => {
    const e = rectEvent([[1, 2], [0, 2], [0, 1]]);
    const amb = ambiguousSpec(e);
    expect(amb).toHaveLength(1);
    expect(amb[0]).toMatchObject({ n: 3, cols: 2, reading: 'list' });
    expect(graphReadingOf(amb[0]).rows).toEqual([[1, 2], [0, 2], [0, 1]]);
    const scene = graphScene(e, true);
    // A complete graph on three vertices: each pair is one drawn link carrying both directions, so three links.
    const links = vertexEdges(scene);
    expect(links).toHaveLength(3);
    expect(links.every((l) => l.both === true)).toBe(true);
  });
});

describe('the single column case, both ways', () => {
  it('an n by 1 column of indexes is a graph today, with no switch in sight', () => {
    const e = rectEvent([[0], [1], [2]]);
    expect(ambiguousSpec(e)).toHaveLength(0);            // one index per row is a graph, not a rectangle
    expect(adjacencySpec(e)).toHaveLength(1);
    expect(matrixSpec(e, new Set(['g', 'r0', 'r1', 'r2']))).toHaveLength(0);
    const scene = graphScene(e, false);
    expect(scene.adjGroups).toHaveLength(1);
  });

  it('an n by 1 column whose values name no vertex is a grid, with no switch either', () => {
    const e = rectEvent([[5], [6], [7]]);
    expect(ambiguousSpec(e)).toHaveLength(0);
    expect(adjacencySpec(e)).toHaveLength(0);
    expect(matrixSpec(e)).toHaveLength(1);
    expect(graphScene(e, false).boxes['g']?.matrix).toMatchObject({ cols: 1 });
  });
});

describe('a real recording of a 0/1 grid', () => {
  it('matrix.py offers the switch while the grid stands alone, and stops offering it once a row is shared', () => {
    const t = load('matrix');
    const first = t.events.findIndex((e) => Object.values(e.heap).some((n) => (n.items?.length ?? 0) === 3
      && (n.items ?? []).every((x) => x.kind === 'ref')));
    expect(first).toBeGreaterThanOrEqual(0);
    const e0 = t.events[first];
    expect(ambiguousSpec(e0)).toHaveLength(1);     // [[0,1,0],[1,0,1],[0,1,0]]: a 3 by 3 grid of 0s and 1s
    expect(matrixSpec(e0)).toHaveLength(1);        // and today it is drawn as the grid, unchanged
    const last = t.events[t.events.length - 1];
    expect(ambiguousSpec(last)).toHaveLength(0);   // the loop's `row` holds a row: aliasing, so no grid and no switch
  });
});
