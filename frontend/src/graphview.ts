// The structure view for a weighted graph: a dijkstra run over an adjacency list of (to, weight) pairs.
//
// The memory view already draws an adjacency list of plain ints as circles. A weighted list is a different shape: each row
// holds pairs, not vertex numbers, so the detector here looks for rows of 2-tuples of ints (or of records with two int
// fields) whose first element indexes the outer array. Nothing is name-based in the detection; names are used only to say
// which of the int arrays beside the list is `dist` and which is `parent`, and that choice is recorded in the decision.
//
// Placement: vertices in columns by BFS distance from the source, ordered by index inside a column, so the same graph always
// draws the same way. One line per unordered pair, weight at the midpoint. dist and parent live inside the vertex card.
import type { HeapNode, TraceEvent, Value } from './types';
import { CARD } from './structures';
import type { Box, Link, Scene } from './structures';

export const GV = { colGap: 66, rowGap: 26, pad: 30, minVertices: 2, maxVertices: 40 };

export interface WeightedEdge { u: number; v: number; w: number }
export interface WeightedAdj {
  outer: string;                  // the adjacency list object
  rows: string[];                 // the per-vertex row objects, in vertex order
  n: number;
  edges: WeightedEdge[];          // one per directed entry, as recorded
  distId: string | null;          // the array read as dist
  parentId: string | null;        // the array read as parent
  by: string;                     // which signal found dist and parent
}

const isArr = (n: HeapNode | undefined): n is HeapNode => !!n && !!n.items && !n.opaque && !n.freed;
const refId = (v: Value | undefined) => (v && v.kind === 'ref' ? v.id : null);
const intOf = (v: Value | undefined): number | null => (v && v.kind === 'scalar' && typeof v.value === 'number' && Number.isInteger(v.value) ? v.value : null);

// A row entry is one edge: a 2-tuple of ints, or a record with exactly two int fields (a C++ struct Edge { to, weight }).
function pairOf(heap: Record<string, HeapNode>, v: Value): [number, number] | null {
  const id = refId(v);
  if (!id) return null;
  const n = heap[id];
  if (!n) return null;
  if (n.items && n.items.length === 2) { const a = intOf(n.items[0]), b = intOf(n.items[1]); return a === null || b === null ? null : [a, b]; }
  const ints = Object.values(n.fields ?? {}).map(intOf).filter((x): x is number => x !== null);
  const total = Object.keys(n.fields ?? {}).length;
  if (total === 2 && ints.length === 2) return [ints[0], ints[1]];
  return null;
}

// The weighted adjacency list this snapshot holds, or null. Shape first: rows of pairs whose first element is a vertex.
export function weightedAdjSpec(event: TraceEvent): WeightedAdj | null {
  const heap = event.heap, byName = new Map<string, string>();
  for (const f of event.frames) for (const [k, v] of Object.entries(f.locals)) { const id = refId(v); if (id && !byName.has(k)) byName.set(k, id); }
  for (const [id, n] of Object.entries(heap)) {
    if (!isArr(n)) continue;
    const items = n.items!;
    const count = items.length;
    if (count < GV.minVertices || count > GV.maxVertices) continue;
    const rows = items.map(refId);
    if (rows.some((r) => r === null || !isArr(heap[r!]))) continue;
    const edges: WeightedEdge[] = [];
    let ok = true;
    rows.forEach((r, u) => {
      for (const item of heap[r!].items ?? []) {
        const pair = pairOf(heap, item);
        if (!pair) { ok = false; return; }
        const [to, w] = pair;
        if (to < 0 || to >= count) { ok = false; return; }
        edges.push({ u, v: to, w });
      }
    });
    if (!ok) continue;
    // dist and parent: int arrays of the same length, named by the program. Shape cannot tell them apart, so the name
    // decides and the decision says so.
    const intArrays = (k: string[]) => k.map((name) => byName.get(name)).filter((x): x is string => !!x && isArr(heap[x]) && (heap[x].items ?? []).length === count);
    const distId = intArrays(['dist', 'distance', 'd']).find((x) => (heap[x].items ?? []).every((v) => intOf(v) !== null)) ?? null;
    const parentId = intArrays(['parent', 'par', 'prev', 'pred']).find((x) => x !== distId && (heap[x].items ?? []).every((v) => intOf(v) !== null)) ?? null;
    return { outer: id, rows: rows as string[], n: count, edges, distId, parentId,
      by: distId || parentId ? 'shape:weighted-adj+name:dist/parent' : 'shape:weighted-adj' };
  }
  return null;
}

export interface GraphBox { id: string; col: number; row: number }

// Vertices in columns by BFS distance from the source; index order inside a column.
export function graphLayout(spec: WeightedAdj, source: number): GraphBox[] {
  const out = new Map<number, number[]>();
  for (const e of spec.edges) (out.get(e.u) ?? out.set(e.u, []).get(e.u)!).push(e.v);
  const depth = new Map<number, number>([[source, 0]]);
  const q = [source];
  while (q.length) { const u = q.shift()!; for (const v of out.get(u) ?? []) if (!depth.has(v)) { depth.set(v, depth.get(u)! + 1); q.push(v); } }
  const unreached = Math.max(0, ...depth.values()) + 1;              // vertices no path reaches: one column past the rest
  const cols = new Map<number, number[]>();
  for (let i = 0; i < spec.n; i++) { const c = depth.get(i) ?? unreached; (cols.get(c) ?? cols.set(c, []).get(c)!).push(i); }
  const boxes: GraphBox[] = [];
  for (const [col, vs] of [...cols.entries()].sort((a, b) => a[0] - b[0])) vs.sort((a, b) => a - b).forEach((v, row) => boxes.push({ id: spec.rows[v], col, row }));
  return boxes;
}

// The source is the vertex whose dist is 0 at this step, else vertex 0.
export function graphSource(spec: WeightedAdj, event: TraceEvent): number {
  const d = spec.distId ? event.heap[spec.distId] : null;
  const zero = (d?.items ?? []).findIndex((v) => intOf(v) === 0);
  return zero >= 0 ? zero : 0;
}

// Which vertex this line is relaxing, from the frame's own integers: the active vertex. Names are evidence here too.
export function activeVertex(spec: WeightedAdj, event: TraceEvent): number | null {
  for (const f of event.frames) {
    for (const name of ['u', 'v']) {
      const n = intOf(f.locals[name]);
      if (n !== null && n >= 0 && n < spec.n) return n;
    }
  }
  return null;
}

export interface GraphSceneInput { settled?: ReadonlySet<number>; active?: number | null }

export function buildGraphScene(event: TraceEvent, opts: GraphSceneInput = {}): Scene | null {
  const spec = weightedAdjSpec(event);
  if (!spec) return null;
  const active = opts.active !== undefined ? opts.active : activeVertex(spec, event);
  const heap = event.heap, source = graphSource(spec, event), placed = graphLayout(spec, source);
  const distItems = (spec.distId ? heap[spec.distId].items ?? [] : []).map(intOf);
  const parentItems = (spec.parentId ? heap[spec.parentId].items ?? [] : []).map(intOf);
  const colOf = new Map(placed.map((b) => [b.id, b]));
  const colH = CARD.head + 2 * CARD.row + CARD.pad;
  const boxes: Record<string, Box> = {}, cards: string[] = [], tags: Record<string, string[]> = {};
  for (let i = 0; i < spec.n; i++) {
    const id = spec.rows[i], at = colOf.get(id)!;
    const rows = [];
    if (spec.distId) rows.push({ label: 'dist', value: { kind: 'scalar' as const, type: 'int', value: distItems[i] ?? null } });
    if (spec.parentId) rows.push({ label: 'parent', value: { kind: 'scalar' as const, type: 'int', value: parentItems[i] ?? null } });
    const settled = opts.settled?.has(i) ?? false, here = active === i;
    boxes[id] = { id, kind: 'card', x: GV.pad + at.col * (CARD.w + GV.colGap), y: GV.pad + at.row * (colH + GV.rowGap),
      w: CARD.w, h: CARD.head + rows.length * CARD.row + CARD.pad, lane: -1, rows,
      head: `v${i}${settled ? ' ✓' : here ? ' •' : ''}`, corner: id };
    cards.push(id);
  }
  // One line per unordered pair. Both directions with the same weight is one line with a head at each end; different
  // weights are two lines, each with its own weight beside it.
  const links: Link[] = [], drawn = new Set<string>();
  for (const e of spec.edges) {
    const a = spec.rows[e.u], b = spec.rows[e.v], ab = boxes[a], bb = boxes[b];
    if (!ab || !bb) continue;
    const key = e.u < e.v ? `${e.u}-${e.v}` : `${e.v}-${e.u}`;
    if (drawn.has(key)) continue;
    drawn.add(key);
    const both = spec.edges.some((o) => o.u === e.v && o.v === e.u && o.w === e.w);
    const w = e.w;
    const ax = ab.x + ab.w / 2, ay = ab.y + ab.h / 2, bx = bb.x + bb.w / 2, by = bb.y + bb.h / 2;
    links.push({ from: a, to: b, plain: !both, both, label: String(w), mid: { x: round((ax + bx) / 2), y: round((ay + by) / 2) },
      d: `M ${round(ax - ab.x)} ${round(ay - ab.y)} L ${round(bx - ab.x)} ${round(by - ab.y)}` });
  }
  for (const f of event.frames) for (const [name, v] of Object.entries(f.locals)) { const id = refId(v); if (id && boxes[id]) (tags[id] ??= []).push(f.depth === 0 ? name : `${f.function}:${name}`); }
  const members = new Set([spec.outer, ...spec.rows, ...(spec.distId ? [spec.distId] : []), ...(spec.parentId ? [spec.parentId] : [])]);
  const undrawn = Object.entries(heap).filter(([id]) => !members.has(id)).map(([id, n]) => ({ id, type: n.type }));
  const maxX = Math.max(...Object.values(boxes).map((b) => b.x + b.w), 0) + GV.pad;
  const maxY = Math.max(...Object.values(boxes).map((b) => b.y + b.h), 0) + GV.pad;
  return { lanes: [], values: [], boxes, links, tags, nulls: [], cards, adjGroups: [], undrawn, decision: spec.by,
    width: Math.max(maxX, 360), height: Math.max(maxY, 240) };
}

const round = (n: number) => Math.round(n * 10) / 10;

// Which vertices the run has already expanded, as of one step. A vertex that was the active one on an earlier step has
// been popped and settled, so the set is built by walking the recording forward once and remembering the set at every
// step. Each step stores its own immutable set, so scrubbing backwards reads that step's set and never a later one.
const settledCache = new WeakMap<readonly TraceEvent[], Set<number>[]>();
export function settledAt(events: readonly TraceEvent[], index: number): ReadonlySet<number> {
  const empty: ReadonlySet<number> = new Set<number>();
  if (!events.length || index < 0) return empty;
  let sets = settledCache.get(events);
  if (!sets) { sets = []; settledCache.set(events, sets); }
  let cur = sets.length ? sets[sets.length - 1] : new Set<number>();
  for (let j = sets.length; j <= index && j < events.length; j++) {
    if (j > 0) {
      const before = events[j - 1], spec = weightedAdjSpec(before), was = spec ? activeVertex(spec, before) : null;
      if (was !== null && !cur.has(was)) { const next = new Set(cur); next.add(was); cur = next; }
    }
    sets[j] = cur;
  }
  return sets[Math.min(index, sets.length - 1)] ?? empty;
}
