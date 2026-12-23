// Pure structure analysis for Milestone 3. No React and no DOM here, so every rule can be unit tested.
//
// The job: read one trace snapshot and decide (a) which heap objects are linked-list nodes or
// arrays, (b) which "lane" (row) each structure sits in, and (c) where every box goes.
// Trace snapshots are never changed. Layout lives only in the Scene objects built here.
import type { AccessMark, AccessMode, HeapNode, Trace, TraceEvent, Value } from './types';
import { layeredLayout, stabilize } from './graphlayout';

export const GEOM = { nodeW: 124, nodeH: 56, gap: 52, cell: 46, pad: 28, tagH: 34, belowH: 56 };
export const LANE_H = GEOM.tagH + GEOM.nodeH + GEOM.belowH;
const POCKET = 15; // distance from a node's right edge to the centre of its link dot

// circle: an adjacency-graph vertex, drawn as a circle labelled by index; stack/queue: cell strip drawn as a vertical stack / marked queue
export interface Box {
  id: string; kind: 'node' | 'array' | 'card'; x: number; y: number; w: number; h: number; lane: number;
  mainH?: number; rec?: boolean; vertex?: boolean; circle?: boolean; stack?: boolean; queue?: boolean;
  matrix?: { rows: string[]; cols: number }   // a 2D array drawn as one grid: the row arrays' ids, top to bottom, and the width
  rows?: CardRow[];                 // a card's rows, when a view decides them itself (the structure view shows the key and what this line touched)
  head?: string;                    // what leads the card (a structure node leads with its type; the id becomes the corner label)
  corner?: string;                  // a small label in the card's top-right corner
}
// An arrow from one box (and, for arrays, one cell) to another drawn box.
export interface Link { from: string; cell?: number; to: string; port?: { x: number; y: number };
  at?: { x: number; y: number };   // the arrow ends here (target box coordinates): the top of one cell, for a pointer into an array
  row?: number;                    // into this row of a grid: a variable that names one row of a matrix the grid still draws
  // M6 graph edges: a finished path (in the source box's coordinates), whether the line has a head at both ends
  // (the two vertices point at each other), and a multiplicity label when the same edge is stored more than once.
  d?: string; both?: boolean; label?: string; mid?: { x: number; y: number };
  plain?: boolean;   // a structure edge: no arrowhead, the shape already says which way it runs
  live?: boolean }   // this step read or wrote the field this edge comes from
// General object card: every captured object that is not a list node or array is drawn as a card of rows.
export const CARD = { w: 138, head: 25, row: 16, pad: 5, gap: 16 };
export interface CardRow { label: string; value: Value | null; note?: string }
export function cardRows(n: HeapNode): CardRow[] {
  const rows: CardRow[] = [];
  for (const [k, v] of Object.entries(n.fields ?? {})) rows.push({ label: k, value: v });
  // A set's elements have no positions: no [i] labels (Python sets arrive sorted when that is safe, std::set in key order).
  const unordered = SET_TYPES.includes(n.type);
  (n.items ?? []).forEach((v, i) => rows.push({ label: unordered ? '' : `[${i}]`, value: v }));
  for (const [k, v] of n.entries ?? []) rows.push({ label: fmt(k, 10), value: v });
  const om = arrayOmitted(n); if (om > 0) rows.push({ label: '…', value: null, note: `${om} more not captured` });
  if (n.opaque) rows.push({ label: '', value: null, note: n.type.endsWith('(buffer released)') ? 'buffer released' : 'contents not captured' });
  if (!rows.length) rows.push({ label: '', value: null, note: 'empty' });
  return rows;
}
export const cardHeight = (n: HeapNode) => CARD.head + cardRows(n).length * CARD.row + CARD.pad;

// Compartment records (list nodes and plain objects): data in the main box, every pointer field in its own compartment.
// The first pointer sits in a compartment on the right (the chain link for lists), each further pointer in a strip underneath.
export const REC = { mainW: 84, ptrW: 40, strip: 22, minMainH: 56, line: 13 };
export const isPointer = (v: Value) => v.kind === 'ref' || (v.kind === 'scalar' && v.value === null && (/\*$/.test(v.type) || v.type === 'NoneType'));
export interface RecSplit { main: [string, Value] | null; rest: [string, Value][]; moreData: number; side: [string, Value] | null; under: [string, Value][] }
const MAIN_NAMES = ['value', 'val', 'data', 'key'];
export function splitFields(node: HeapNode, chainField?: string): RecSplit {
  const all = Object.entries(node.fields ?? {});
  const ptrs = all.filter(([, v]) => isPointer(v)), data = all.filter(([, v]) => !isPointer(v));
  const sideAt = Math.max(0, ptrs.findIndex(([k]) => k === chainField));
  const side = ptrs.length ? ptrs[sideAt] : null, under = ptrs.filter((_, i) => i !== sideAt);
  const mi = Math.max(0, data.findIndex(([k, v]) => MAIN_NAMES.includes(k) && v.kind === 'scalar'));
  const main = data[mi] ?? null, restAll = data.filter((_, i) => i !== mi);
  return { main, rest: restAll.slice(0, 3), moreData: restAll.length - Math.min(3, restAll.length), side, under };
}
export interface RecGeom { w: number; h: number; mainH: number; split: RecSplit }
export function recGeom(node: HeapNode, chainField?: string): RecGeom {
  const sp = splitFields(node, chainField), lines = sp.rest.length + (sp.moreData > 0 ? 1 : 0);
  const mainH = Math.max(REC.minMainH, 30 + lines * REC.line);
  return { w: REC.mainW + (sp.side ? REC.ptrW : 0), h: mainH + sp.under.length * REC.strip, mainH, split: sp };
}
// Where the arrow for one pointer field leaves the record (box-local coordinates).
export function recPort(g: RecGeom, key: string): { x: number; y: number } | null {
  if (g.split.side?.[0] === key) return { x: g.w - REC.ptrW / 2, y: g.mainH / 2 + 4 };
  const i = g.split.under.findIndex(([k]) => k === key);
  return i < 0 ? null : { x: g.w - 14, y: g.mainH + i * REC.strip + REC.strip / 2 };
}
export const isRecord = (n: HeapNode) => !!n.fields && !n.opaque && !n.freed && !n.items && !n.entries;
export const portY = (row: number) => CARD.head + row * CARD.row + CARD.row / 2;
export interface SceneLane {
  lane: number; row: number; kind: 'list' | 'array'; ids: string[]; type: string;
  // list only: how the last node ends. 'null' = link is None; 'cycle' = points back into this chain;
  // 'join' = points into another chain; 'none' = no link field value we can draw.
  end?: 'null' | 'cycle' | 'join' | 'none'; endTo?: string;
}
// Every variable whose value is a plain scalar is drawn as its own box, in a band at the top of the drawing, with an
// arrow from its name in the frame row. Two integers are two boxes side by side; a list or an object stays one box, and
// the arrow from the variable points at that object instead of at a value box. Sizes are fixed so the band does not
// jump about: the box is one size, and the row above it leaves room for the variable arrows.
export const VALUE = { w: 92, h: 46, gap: 14, cols: 6, top: 40, rowGap: 26, bottom: 10 };
export type ScalarValue = Extract<Value, { kind: 'scalar' }>;
export const VALUE_ROW_H = VALUE.h + VALUE.rowGap;
export interface ValueBox { key: string; frame: number; name: string; value: ScalarValue; x: number; y: number; w: number; h: number }
// A frame row and its value box share this key: the arrow and the hover link find the box from the row.
export const valueKey = (frame: number, name: string) => `${frame}:${name}`;
// Which variables get a box: plain values only. A pointer already has its object's box to point at, a function or a
// class is not a value the program can compute with, and the returned value is not a variable of the frame.
export const hasValueBox = (v: Value): v is ScalarValue => v.kind === 'scalar';
export function valueBoxes(event: TraceEvent): ValueBox[] {
  const out: ValueBox[] = [];
  event.frames.forEach((f, frame) => {
    for (const [name, value] of Object.entries(f.locals)) {
      if (!hasValueBox(value)) continue;
      const i = out.length, col = i % VALUE.cols, row = Math.floor(i / VALUE.cols);
      out.push({ key: valueKey(frame, name), frame, name, value, w: VALUE.w, h: VALUE.h,
        x: GEOM.pad + col * (VALUE.w + VALUE.gap), y: VALUE.top + row * VALUE_ROW_H });
    }
  });
  return out;
}
// Height the value band takes above everything else, so the heap rows start below it. The number of rows comes from the
// whole trace, not from this step: a variable appearing must not push every object on the canvas down one row.
export const valueBandH = (rows: number) => (rows ? VALUE.top + rows * VALUE_ROW_H - VALUE.rowGap + VALUE.bottom : 0);
// The most rows any step of this trace needs.
export function valueRowsOf(trace: Trace): number {
  let rows = 0;
  for (const e of trace.events) {
    let n = 0;
    for (const f of e.frames) for (const v of Object.values(f.locals)) if (hasValueBox(v)) n++;
    rows = Math.max(rows, Math.ceil(n / VALUE.cols));
  }
  return rows;
}
export interface Scene {
  lanes: SceneLane[]; boxes: Record<string, Box>; links: Link[];
  tags: Record<string, string[]>;   // heap id -> variable names pointing at it
  values: ValueBox[];               // one box per variable holding a plain value (see VALUE)
  nulls: string[];                  // variables currently null
  graph?: GraphSpec;
  adjGroups?: AdjGroup[];           // adjacency-list graphs drawn as circles (vertices are synthetic ids, not heap objects)
  ambiguous?: AmbiguousSpec[];      // structures the reader may draw either as a grid or as a graph (see ambiguousSpec)
  cards: string[];                  // ids drawn as general object cards
  undrawn: { id: string; type: string }[]; // heap objects this view does not draw (see the Heap panel)
  width: number; height: number;
  decision?: string;                // the structure view: which signal decided this step's shape (shape, name:field:left, ...)
}

export const ARRAY_TYPES = ['list', 'tuple', 'array', 'std::vector', 'std::array', 'std::bitset', 'deque', 'std::queue', 'std::stack', 'std::priority_queue']; // M5 adds the two C++ kinds; M6 adds the queue/stack families
// Queue and stack are decided by exact type name only (rule A: the tracer named it, believe the name). Anything else with
// items keeps the plain strip; std::priority_queue has items in heap order, so it stays a plain strip on purpose.
export const QUEUE_TYPES = ['deque', 'std::queue'];
export const SET_TYPES = ['set', 'frozenset', 'std::set', 'std::multiset', 'std::unordered_set', 'std::unordered_multiset'];
export const STACK_TYPES = ['std::stack'];
const isArray = (n: HeapNode) => !!n.items && ARRAY_TYPES.includes(n.type);
const sameTypeRef = (heap: Record<string, HeapNode>, from: HeapNode, v: Value | undefined): string | null =>
  v && v.kind === 'ref' && heap[v.id]?.fields && heap[v.id].type === from.type ? v.id : null;

// Which field links nodes of each object type? "next" wins by name. Otherwise a type with exactly one
// same-type reference field is a list. Two or more such fields (left/right) looks like a tree: not drawn in M3.
export function linkFieldsByType(heap: Record<string, HeapNode>): Map<string, string> {
  const named = new Set<string>(), counts = new Map<string, Map<string, number>>();
  for (const n of Object.values(heap)) {
    if (!n.fields) continue;
    if (Object.hasOwn(n.fields, 'next')) named.add(n.type);
    for (const [k, v] of Object.entries(n.fields)) {
      if (sameTypeRef(heap, n, v) === null) continue;
      const m = counts.get(n.type) ?? new Map<string, number>(); m.set(k, (m.get(k) ?? 0) + 1); counts.set(n.type, m);
    }
  }
  const out = new Map<string, string>();
  for (const t of named) out.set(t, 'next');
  for (const [t, m] of counts) if (!out.has(t) && m.size === 1) out.set(t, [...m.keys()][0]);
  return out;
}

export interface LayoutState { laneOf: Map<string, number>; headOf: Map<number, string>; rank: Map<string, number>;
  tx: Map<string, number>; gx: Map<string, number>; tOrigin?: number; gOrigin?: number; gaOrigin?: number;
  // M6: tx and gx remember tree and graph x positions (slot units) by object id.
  // graphTypes: types that are neighbour-list graph vertices at some point in this trace (type -> list fields), so they
  // are drawn as vertices from the first event.
  graphTypes?: Map<string, string[]>;
  adjOf?: Map<string, 0 | 1>;          // array ids that are adjacency lists at some point in this trace, with their index base, so they are drawn as graphs from the first event
  matOf?: Set<string>;                 // array ids that are matrices at some point in this trace, so a grid built row by row is a grid from its first row
  graphAs?: ReadonlySet<string>;       // ambiguous ids the reader chose to draw as a graph; every other one keeps the grid
  valueRows?: number }                 // rows of value boxes the tallest step of this trace needs, so the band never changes height
export const newLayoutState = (): LayoutState => ({ laneOf: new Map(), headOf: new Map(), rank: new Map(), tx: new Map(), gx: new Map() });
export const cloneLayoutState = (st: LayoutState): LayoutState => ({
  laneOf: new Map(st.laneOf), headOf: new Map(st.headOf), rank: new Map(st.rank), tx: new Map(st.tx), gx: new Map(st.gx),
  tOrigin: st.tOrigin, gOrigin: st.gOrigin, gaOrigin: st.gaOrigin, graphTypes: st.graphTypes, adjOf: st.adjOf, matOf: st.matOf, graphAs: st.graphAs, valueRows: st.valueRows
});

interface Structure { kind: 'list' | 'array'; ids: string[]; type: string; end?: SceneLane['end']; endTo?: string }

export const arrayOmitted = (n: HeapNode) => {
  // Items for arrays and lists, entries for maps (a C++ std::map carries a length too: its entries all count as shown).
  const shown = n.items?.length ?? n.entries?.length ?? 0;
  return Math.max(0, (n.length ?? shown) - shown, n.truncated && (n.length ?? 0) <= shown ? 1 : 0);
};


// ---- Adjacency-list graphs (index-based, or keyed by labels) -----------------------------------------------------------
// An array whose items are all arrays of ints, every int a valid index into the outer array, is a graph: circles labelled
// by index, arrows from the inner lists. A dict keyed by labels whose values are lists of (label, weight) pairs is the same
// graph with its vertex names kept (see stringKeyedAdj): circles labelled A, B, C. The outer array and its inner lists leave the diagram (they stay in the Heap panel).
// Strict rules, plain list view on ANY doubt: a uniform numeric rectangle is a matrix, not a graph; a row shared with another
// variable or cut off by the recording limits disqualifies the whole candidate. 1-based only when 0 appears nowhere and the
// largest value equals n exactly. Caps keep huge graphs in the list view. No tracer or trace-format change: list[list[int]]
// and vector<vector<int>> already record as arrays of arrays.
const INT_TYPE = /^(int|unsigned|unsigned int|long|long long|unsigned long|unsigned long long|short|unsigned short|size_t|u?int(8|16|32|64)(_t)?)$/;
export const isIntScalar = (v: Value) => v.kind === 'scalar' && typeof v.value === 'number' && Number.isInteger(v.value) && INT_TYPE.test(v.type);
// A string scalar: Python's str, or any captured scalar whose value is a string. A dict keyed by labels ("A", "B", ...) names
// its own vertices, so the labels ride through to the circles instead of an index.
export const isStrScalar = (v: Value) => v.kind === 'scalar' && typeof v.value === 'string';
// A finite number scalar: edge weights may be ints or floats. Indices still use isIntScalar (bool is not a number).
interface NumericScalar { kind: 'scalar'; type: string; value: number; truncated?: boolean }
export const isNumScalar = (v: Value | undefined): v is NumericScalar =>
  !!v && v.kind === 'scalar' && typeof v.value === 'number' && Number.isFinite(v.value);
export const ADJ_LIMITS = { vertices: 60, edges: 300 };
// A neighbour row can be an array/tuple, a set, or a dict (dict-of-dicts: neighbour -> weight).
const isSetNode = (n: HeapNode | undefined): boolean => !!n && !!n.items && SET_TYPES.includes(n.type) && !n.opaque && !n.freed;
const isMapNode = (n: HeapNode | undefined): boolean => !!n && !!n.entries && !n.items && !n.fields && !n.opaque && !n.freed;
const isRowContainer = (n: HeapNode | undefined): boolean => !!n && (isArray(n) || isSetNode(n) || isMapNode(n));
// Plain scalar rows of equal width 2+ are a matrix, not an adjacency list. Structured rows (pairs, records) do not count:
// every vertex having two edges must stay a graph.
const uniformScalarRectangle = (rows: HeapNode[], test: (v: Value) => boolean): boolean => {
  if (rows.length < 2 || !rows.every((a) => isArray(a) && a.items && a.items.every(test))) return false;
  const len = rows[0].items!.length;
  return len > 1 && rows.every((a) => a.items!.length === len);
};

const EDGE_TARGET_KEYS = ['target', 'to', 'dest', 'destination', 'dst', 'neighbor', 'neighbour', 'node', 'end'];
const EDGE_WEIGHT_KEYS = ['weight', 'w', 'cost', 'dist', 'distance', 'value'];
const lowerKey = (s: string) => s.toLowerCase();
interface EdgePair { to: Value; weight: Value | null }
interface ParsedAdjRow { to: (number | string)[]; weights?: number[]; weighted: boolean | null }

// Named fields of a record or dict, e.g. Edge(to='B', cost=4) or {'dest': 'B', 'w': 4}.
function namedFields(t: HeapNode): [string, Value][] | null {
  if (t.fields) return Object.entries(t.fields);
  if (t.entries) {
    if (!t.entries.every(([k]) => isStrScalar(k))) return null;
    return t.entries.map(([k, v]) => [(k as unknown as { value: string }).value, v]);
  }
  return null;
}
function fieldNamed(entries: [string, Value][], keys: string[], ok: (v: Value) => boolean = () => true): [string, Value] | undefined {
  for (const key of keys) {
    const hit = entries.find(([k, v]) => lowerKey(k) === key && ok(v));
    if (hit) return hit;
  }
  return undefined;
}
// References inside a row or edge list that nothing else names: pairs, edge records or edge dicts hidden with the graph.
function cellRefs(n: HeapNode | undefined, refs: Map<string, number>): string[] {
  if (!n) return [];
  const out: string[] = [], add = (v: Value) => { if (v.kind === 'ref' && refs.get(v.id) === 1) out.push(v.id); };
  (n.items ?? []).forEach(add);
  (n.entries ?? []).forEach(([k, v]) => { add(k); add(v); });
  return out;
}

// One edge cell: a 2-item array/pair, a two-field record, or a dict/record with common field names such as
// to/dest/target and weight/w/cost. Sets are unordered, so a two-item set is never read as (to, weight).
function edgePairOf(heap: TraceEvent['heap'], item: Value): EdgePair | null {
  if (item.kind !== 'ref') return null;
  const t = heap[item.id];
  if (!t || t.opaque || t.freed || arrayOmitted(t) > 0) return null;
  if (t.items) {
    if (SET_TYPES.includes(t.type) || t.items.length !== 2) return null;
    return { to: t.items[0], weight: t.items[1] };
  }
  const entries = namedFields(t);
  if (!entries || !entries.length || entries.length > 2) return null;
  const target = fieldNamed(entries, EDGE_TARGET_KEYS);
  if (target) {
    const rest = entries.filter(([k]) => k !== target[0]);
    if (!rest.length) return { to: target[1], weight: null };
    return isNumScalar(rest[0][1]) ? { to: target[1], weight: rest[0][1] } : null;
  }
  const f = t.fields;
  if (f) {
    const a = f['first'] ?? f['0'], b = f['second'] ?? f['1'];
    if (a && b) return { to: a, weight: b };
    // A two-field record with arbitrary names still reads positionally as (target, weight).
    if (entries.length === 2 && isNumScalar(entries[1][1])) return { to: entries[0][1], weight: entries[1][1] };
    if (entries.length === 1) return { to: entries[0][1], weight: null };
  }
  return null;
}

// Parse one neighbour row as int indexes or string labels. A row is plain scalars, edge pairs/records, a set of either,
// or a dict mapping neighbour -> weight. An empty row fits either weighted or plain graphs.
function parseAdjRow(heap: TraceEvent['heap'], a: HeapNode, kind: 'int' | 'str'): ParsedAdjRow | null {
  if (a.opaque || a.freed || arrayOmitted(a) > 0) return null;
  const val = (v: Value | undefined): number | string | null => {
    if (kind === 'int') return isIntScalar(v as Value) ? (v as unknown as { value: number }).value : null;
    return isStrScalar(v as Value) ? (v as unknown as { value: string }).value : null;
  };
  if (isMapNode(a)) {
    const entries = a.entries ?? [];
    if (!entries.length) return { to: [], weighted: null };
    const to: (number | string)[] = [], weights: number[] = [];
    for (const [k, v] of entries) {
      const t = val(k);
      if (t === null || !isNumScalar(v)) return null;
      to.push(t); weights.push(v.value);
    }
    return { to, weights, weighted: true };
  }
  if (!isArray(a) && !isSetNode(a)) return null;
  const items = a.items ?? [];
  if (!items.length) return { to: [], weighted: null };
  const pairTo: (number | string)[] = [], pairW: number[] = [];
  let pairOk = true, sawWeighted = false, sawUnweighted = false;
  for (const it of items) {
    const p = edgePairOf(heap, it);
    if (!p) { pairOk = false; break; }
    const t = val(p.to);
    if (t === null) { pairOk = false; break; }
    if (p.weight === null) sawUnweighted = true;
    else {
      if (!isNumScalar(p.weight)) { pairOk = false; break; }
      sawWeighted = true; pairW.push(p.weight.value);
    }
    pairTo.push(t);
  }
  if (pairOk && !(sawWeighted && sawUnweighted)) return sawWeighted ? { to: pairTo, weights: pairW, weighted: true } : { to: pairTo, weighted: false };
  if (items.every((v) => val(v) !== null)) return { to: items.map((v) => val(v)!), weighted: false };
  return null;
}
function rowsMode(rows: ParsedAdjRow[]): 'weighted' | 'plain' | 'mixed' {
  let weighted = false, plain = false;
  for (const r of rows) {
    if (r.weighted === true) weighted = true;
    else if (r.weighted === false) plain = true;
  }
  return weighted && plain ? 'mixed' : weighted ? 'weighted' : 'plain';
}
export interface AdjSpec { outer: string; base: 0 | 1; n: number; lists: string[]; rows: number[][]; weights?: number[][]; labels?: string[]; hidden?: string[] }   // rows: raw index values per vertex; weights: the edge weight where the row held (to, weight); labels: the vertex label per row when the keys name the vertices (string-keyed dict); hidden: edge-cell objects hidden with the graph
export interface AdjGroup { outer: string; label: string; vertices: string[]; base?: 0 | 1; labels?: string[] }   // label: variable names + recorded type, for the group caption

// A dict keyed by labels whose values are neighbour rows: {"A": [("B", 4), ("C", 2)], "B": [], ...}, or the same
// shape with sets {"A": {"B", "C"}} or dicts {"A": {"B": 4, "C": 2}} as rows. The keys name the vertices, so insertion
// order gives each one an index and the label rides through to its circle. Rows are referenced exactly once, cut-off rows
// are refused, scalar uniform rectangles are refused as matrices, and the caps apply. A label that is only a target gets
// a vertex with no outgoing row, in first-seen order.
function stringKeyedAdj(heap: TraceEvent['heap'], n: HeapNode, id: string, refs: Map<string, number>): AdjSpec | null {
  const labels = n.entries!.map(([k]) => (k as { value: string }).value);
  const index = new Map<string, number>();
  labels.forEach((l, i) => { if (!index.has(l)) index.set(l, i); });
  if (index.size !== labels.length) return null;                                    // the same label twice: no vertex set to read
  const lists: string[] = [];
  for (const [, v] of n.entries!) {
    if (v.kind !== 'ref' || v.id === id || (refs.get(v.id) ?? 0) !== 1) return null;
    const row = heap[v.id];
    if (!isRowContainer(row) || arrayOmitted(row) > 0) return null;
    lists.push(v.id);
  }
  if (new Set(lists).size !== lists.length) return null;                            // the same row twice: aliasing we will not hide
  const inners = lists.map((l) => heap[l]);
  const hidden = inners.flatMap((a) => cellRefs(a, refs));
  if (uniformScalarRectangle(inners, isStrScalar)) return null;                     // plain labels in a uniform rectangle: a table, not a graph
  const parsed = inners.map((a) => parseAdjRow(heap, a, 'str'));
  if (parsed.some((p) => p === null)) return null;                                  // rows of labels, pairs, records, sets, or dicts
  const rowsParsed = parsed as ParsedAdjRow[];
  const mode = rowsMode(rowsParsed);
  if (mode === 'mixed') return null;
  const to = rowsParsed.map((r) => r.to as string[]);
  const wts = mode === 'plain' ? undefined : rowsParsed.map((r) => r.weights ?? []);
  if (to.reduce((k, r) => k + r.length, 0) > ADJ_LIMITS.edges) return null;
  // A label that is only a target still names a vertex: it has no row of its own, so it is drawn with no outgoing edges.
  // The keys keep their insertion order; targets that are not keys follow in first-seen order.
  for (const r of to) for (const t of r) if (!index.has(t)) { index.set(t, labels.length); labels.push(t); }
  if (index.size > ADJ_LIMITS.vertices) return null;
  const rows: number[][] = to.map((r) => r.map((t) => index.get(t)!));
  const outLists = lists.slice();
  for (let i = lists.length; i < index.size; i++) { rows.push([]); outLists.push(`${id}#none${i}`); }
  if (new Set(outLists).size !== outLists.length) return null;
  const weights = wts ? [...wts, ...Array.from({ length: index.size - wts.length }, () => [] as number[])] : undefined;
  return { outer: id, base: 0, n: index.size, lists: outLists, rows, weights, labels, hidden };
}

// The names of the variables that point at a structure, without repeating one. A frame-qualified name (`dijkstra:graph`)
// is dropped when the plain name (`graph`) is in the list too: the prefix adds nothing, and the caption used to read
// "graph, dijkstra:graph (dict): graph, 6 vertices" with the name in it twice. First-seen order is kept.
export function adjNames(names: string[]): string[] {
  const out: string[] = [];
  for (const n of names) {
    const bare = n.slice(n.lastIndexOf(':') + 1);
    if (out.includes(n) || (bare !== n && names.includes(bare))) continue;
    out.push(n);
  }
  return out;
}

export function adjacencySpec(event: TraceEvent, known?: Map<string, 0 | 1>): AdjSpec[] {
  const heap = event.heap, out: AdjSpec[] = [];
  const refs = new Map<string, number>();
  const bump = (v: Value) => { if (v.kind === 'ref') refs.set(v.id, (refs.get(v.id) ?? 0) + 1); };
  for (const n of Object.values(heap)) { Object.values(n.fields ?? {}).forEach(bump); (n.items ?? []).forEach(bump); (n.entries ?? []).forEach(([k, v]) => { bump(k); bump(v); }); }
  for (const f of event.frames) for (const v of Object.values(f.locals)) bump(v);
  for (const id of Object.keys(heap)) {
    const n = heap[id];
    if (!isArray(n) || !n.items || arrayOmitted(n) > 0) continue;      // cut-off rows: cannot verify every row
    const cnt = n.items.length;
    if (cnt < 2 || cnt > ADJ_LIMITS.vertices) continue;
    if (!n.items.every((r) => r.kind === 'ref' && r.id !== id)) continue;
    const lists = n.items.map((r) => (r as { kind: 'ref'; id: string }).id);
    if (new Set(lists).size !== lists.length) continue;                // the same row twice: aliasing we will not hide
    if (lists.some((l) => (refs.get(l) ?? 0) !== 1)) continue;         // a row is shared: it stays visible, like M6
    const inners = lists.map((l) => heap[l]);
    const hidden = inners.flatMap((a) => cellRefs(a, refs));
    if (inners.some((a) => !a || !isRowContainer(a) || arrayOmitted(a) > 0)) continue;
    if (uniformScalarRectangle(inners, isIntScalar)) continue;        // uniform numeric rectangle 2+ wide: a matrix, not a graph
    const parsed = inners.map((a) => parseAdjRow(heap, a, 'int'));
    if (parsed.some((p) => p === null)) continue;
    const parsedRows = parsed as ParsedAdjRow[];
    const mode = rowsMode(parsedRows);
    if (mode === 'mixed') continue;
    const rows = parsedRows.map((r) => r.to as number[]);
    const wts = mode === 'plain' ? undefined : parsedRows.map((r) => r.weights ?? []);
    const vals = rows.flat(), edgeCount = vals.length;
    if (edgeCount > ADJ_LIMITS.edges) continue;
    const kb = known?.get(id);
    let base: 0 | 1;
    if (kb !== undefined) {                                            // known from the trace scan: valid unless the values no longer fit its base
      if (!vals.every((v) => (kb === 0 ? v >= 0 && v < cnt : v >= 1 && v <= cnt))) continue;
      base = kb;
    } else if (vals.length === 0) continue;                            // all rows empty and never seen as a graph: nothing to detect from
    else if (vals.every((v) => v >= 0 && v < cnt)) base = 0;
    else if (vals.every((v) => v >= 1 && v <= cnt) && Math.max(...vals) === cnt) base = 1;
    else continue;
    out.push({ outer: id, base, n: cnt, lists, rows, weights: wts, hidden });
  }
  // The same graph held as a mapping: a dict whose keys are the consecutive integers base..base+n-1 and whose values are
  // arrays of ints (Python {0: [1, 2], 1: [3], ...}). Recorded as entries, so no tracer change. The same strict rules as
  // the array form: every value array referenced exactly once, int cells only, no cut-off row, the uniform-rectangle
  // rejection, and the caps. Without this a BFS over a dict of lists drew no graph at all.
  for (const id of Object.keys(heap)) {
    const n = heap[id];
    if (!n.entries || n.entries.length < 2 || n.entries.length > ADJ_LIMITS.vertices) continue;
    // Keys that are labels name the vertices themselves, and the integer rules below are not what they need. A key set
    // that mixes ints and strings matches neither path and is refused, as it was before.
    if (n.entries.every(([k]) => isStrScalar(k))) { const s = stringKeyedAdj(heap, n, id, refs); if (s) out.push(s); continue; }
    const keys = n.entries.map(([k]) => (isIntScalar(k) ? (k as { value: number }).value : NaN));
    if (keys.some((k) => Number.isNaN(k))) continue;
    const sorted = [...keys].sort((a, b) => a - b);
    const base = sorted[0], cnt = sorted.length;
    if (sorted.some((k, i) => k !== base + i)) continue;                       // keys must be the consecutive vertex set
    const byKey = new Map<number, Value>();
    n.entries.forEach(([k, v], i) => byKey.set(keys[i], v));
    const lists: string[] = [];
    let bad = false;
    for (let i = 0; i < cnt && !bad; i++) {
      const v = byKey.get(base + i)!;
      if (v.kind !== 'ref' || v.id === id || (refs.get(v.id) ?? 0) !== 1) { bad = true; break; }
      lists.push(v.id);
    }
    if (bad || new Set(lists).size !== lists.length) continue;
    const inners = lists.map((l) => heap[l]);
    const hidden = inners.flatMap((a) => cellRefs(a, refs));
    if (inners.some((a) => !a || !isRowContainer(a) || arrayOmitted(a) > 0)) continue;
    if (uniformScalarRectangle(inners, isIntScalar)) continue;             // uniform numeric rectangle: a matrix, not a graph
    const parsed = inners.map((a) => parseAdjRow(heap, a, 'int'));
    if (parsed.some((p) => p === null)) continue;
    const parsedRows = parsed as ParsedAdjRow[];
    const mode = rowsMode(parsedRows);
    if (mode === 'mixed') continue;
    const rows = parsedRows.map((r) => r.to as number[]);
    const wtsDict = mode === 'plain' ? undefined : parsedRows.map((r) => r.weights ?? []);
    const vals = rows.flat(), edgeCount = vals.length;
    if (edgeCount > ADJ_LIMITS.edges) continue;
    if (!vals.every((v) => v >= base && v < base + cnt)) continue;
    out.push({ outer: id, base: base as 0 | 1, n: cnt, lists, rows, weights: wtsDict, hidden });
  }
  // The third shape an adjacency list takes: an array of chain heads (C++ `Edge* adj[n]` with `struct Edge { int to; Edge* next; }`).
  // Each array index is a vertex, each `to` along its chain is an out-edge. Without this the chains draw as linked boxes and the
  // graph never appears, which is the gap a BFS over an Edge list hit. Same strictness: every head and every chain node
  // referenced once (so nothing is hidden that something else still points at), int `to` values in range, and the caps.
  for (const id of Object.keys(heap)) {
    const arr = heap[id];
    if (!isArray(arr) || !arr.items || arrayOmitted(arr) > 0) continue;
    const cnt = arr.items.length;
    if (cnt < 2 || cnt > ADJ_LIMITS.vertices) continue;
    const heads = arr.items.map((x) => (x.kind === 'ref' ? x.id : null));
    const recs = heads.filter((h): h is string => !!h && !!heap[h] && isRecord(heap[h]!));
    if (recs.length < 2 || recs.length !== heads.filter(Boolean).length) continue;   // null slots are fine, non-record items are not
    const type = heap[recs[0]].type;
    if (!recs.every((r) => heap[r].type === type)) continue;
    const node = heap[recs[0]];
    const toField = Object.entries(node.fields ?? {}).find(([, v]) => isIntScalar(v))?.[0];
    const nextField = Object.entries(node.fields ?? {}).find(([k, v]) => v.kind === 'ref' || (v.kind === 'scalar' && v.value === null))?.[0];
    if (!toField || !nextField || nextField === toField) continue;
    if (!recs.every((r) => { const tv = heap[r].fields?.[toField]; return !!tv && isIntScalar(tv); })) continue;
    const rows: number[][] = [];
    let edges = 0, bad = false;
    for (const h of heads) {
      const vals: number[] = [];
      const seen = new Set<string>();
      let cur = h;
      while (cur && !bad) {
        if (seen.has(cur) || (refs.get(cur) ?? 0) !== 1) { bad = true; break; }   // a cycle or a shared chain: refuse
        seen.add(cur);
        const n2 = heap[cur];
        if (!n2 || n2.type !== type) { bad = true; break; }
        const tv = n2.fields![toField];
        if (!isIntScalar(tv)) { bad = true; break; }
        vals.push((tv as unknown as { value: number }).value);
        const nx = n2.fields![nextField];
        cur = nx && nx.kind === 'ref' ? nx.id : null;
        if (vals.length > ADJ_LIMITS.edges) { bad = true; break; }
      }
      edges += vals.length;
      if (bad || edges > ADJ_LIMITS.edges) { bad = true; break; }
      rows.push(vals);
    }
    if (bad) continue;
    const vals = rows.flat();
    let base: 0 | 1 | undefined;
    if (vals.every((v) => v >= 0 && v < cnt)) base = 0;
    else if (vals.every((v) => v >= 1 && v <= cnt) && Math.max(...vals) === cnt) base = 1;
    if (base === undefined) continue;
    out.push({ outer: id, base, n: cnt, lists: heads.map((h) => h ?? `${id}#none`), rows });
  }
  // An edge list with no adjacency structure at all: [(0, 1), (0, 2), ...] or weighted [(4, 0, 1), ...] as Kruskal writes
  // it, and the same shapes with label strings [('A', 'B', 4), ...] (or a set of such tuples). Read directly as an
  // undirected graph: each tuple is an edge, and the vertex set is the indexes or labels it mentions. Strict, so a list
  // of points or coordinates is not mistaken for a graph: every item must be the same 2- or 3-value shape, indexes fill
  // 0..n-1 with no gaps (or 1..n), there must be at least two edges, and at least n-1 of them.
  for (const id of Object.keys(heap)) {
    const arr = heap[id];
    if (!(isArray(arr) || isSetNode(arr)) || !arr.items || arrayOmitted(arr) > 0) continue;
    if (arr.items.length < 2 || arr.items.length > ADJ_LIMITS.edges) continue;
    const shapes: number[] = [], rowsVals: Value[][] = [];
    let ok = true;
    for (const it of arr.items) {
      if (it.kind !== 'ref') { ok = false; break; }
      const t = heap[it.id];
      const items = t?.items;
      if (!t || !items || (items.length !== 2 && items.length !== 3)) { ok = false; break; }
      // A tuple or pair, never a row of an array: a matrix is a grid of rows, not a list of edges, and reading its rows as
      // (w, u, v) triples would draw a graph where the reader asked for a grid.
      if (!['tuple', 'pair', 'std::pair', 'std::tuple'].includes(t.type) && !t.fields) { ok = false; break; }
      if (items.length === 2) {
        if (!(items.every(isIntScalar) || items.every(isStrScalar))) { ok = false; break; }
      } else {
        const nums = items.every(isNumScalar) && items.filter(isIntScalar).length >= 2;
        const labels = items.filter(isStrScalar).length === 2 && items.filter(isNumScalar).length === 1 && items.every((v) => isStrScalar(v) || isNumScalar(v));
        if (!nums && !labels) { ok = false; break; }
      }
      shapes.push(items.length);
      rowsVals.push(items);
    }
    if (!ok || new Set(shapes).size !== 1) continue;
    const hidden = cellRefs(arr, refs);
    const pairRows = shapes[0] === 2;
    const indexReadable = rowsVals.every((v) => pairRows ? v.every(isIntScalar)
      : (isNumScalar(v[0]) && isIntScalar(v[1]) && isIntScalar(v[2])) || (isIntScalar(v[0]) && isIntScalar(v[1]) && isNumScalar(v[2])));
    const labelReadable = rowsVals.every((v) => pairRows ? v.every(isStrScalar)
      : v.filter(isStrScalar).length === 2 && v.filter(isNumScalar).length === 1 && v.every((x) => isStrScalar(x) || isNumScalar(x)));
    if (!indexReadable && !labelReadable) continue;
    if (indexReadable) {
      // A 3-int row is (weight, u, v) as Kruskal writes it, or (u, v, weight) as a program that keeps the weight last
      // writes it, and the recording does not say which. Both readings are tried and the one whose two index columns fill
      // 0..n-1 with no gap wins. When both fit, or neither does, the list is refused rather than guessed at.
      const readings: { edges: [number, number][]; weights?: number[] }[] = [];
      const nv = (v: Value) => (v as unknown as { value: number }).value;
      if (pairRows) readings.push({ edges: rowsVals.map((v) => [nv(v[0]), nv(v[1])]) });
      else {
        if (rowsVals.every((v) => isNumScalar(v[0]) && isIntScalar(v[1]) && isIntScalar(v[2])))
          readings.push({ edges: rowsVals.map((v) => [nv(v[1]), nv(v[2])]), weights: rowsVals.map((v) => nv(v[0])) });      // (weight, u, v)
        if (rowsVals.every((v) => isIntScalar(v[0]) && isIntScalar(v[1]) && isNumScalar(v[2])))
          readings.push({ edges: rowsVals.map((v) => [nv(v[0]), nv(v[1])]), weights: rowsVals.map((v) => nv(v[2])) });      // (u, v, weight)
      }
      type Fit = { edges: [number, number][]; weights?: number[]; lo: number; cnt: number };
      const fits = readings.map((r): Fit | null => {
        const idx = r.edges.flat(), lo = Math.min(...idx), hi = Math.max(...idx), cnt = hi - lo + 1;
        const good = (lo === 0 || lo === 1)                                     // indexes start at 0 or 1, nothing else
          && cnt >= 2 && cnt <= ADJ_LIMITS.vertices
          && new Set(idx).size === cnt                                          // a gap means it is not a vertex set
          && r.edges.length >= cnt - 1;                                         // fewer edges than a spanning tree: not a graph
        return good ? { edges: r.edges, weights: r.weights, lo, cnt } : null;
      }).filter((r): r is Fit => r !== null);
      if (!fits.length) continue;
      // Both readings can fit: Kruskal's [(1, 0, 1), (2, 0, 2), ...] reads as a 4-vertex graph with weights first and as a
      // 5-vertex graph with weights last, and a (u, v, w) list whose weights are 1..4 does the same in reverse. The weight
      // column is what inflates the vertex count in the wrong reading, so the reading that needs fewer vertices wins; when
      // the counts are equal the data really does not say, and the list is refused rather than guessed at.
      const fewest = Math.min(...fits.map((f) => f.cnt));
      const best = fits.filter((f) => f.cnt === fewest);
      if (best.length !== 1) continue;
      const chosen = best[0];
      const rows: number[][] = Array.from({ length: chosen.cnt }, () => []);
      const ws: number[][] = Array.from({ length: chosen.cnt }, () => []);
      // A self-loop (an edge from a vertex to itself, or a Kruskal row that reads as one) is dropped, not fatal: refusing
      // the whole list drew nothing at all for a program that is otherwise a graph.
      const addEdge = (u: number, v: number, w?: number) => {
        const a = u - chosen.lo, b = v - chosen.lo;
        if (a === b) return true;
        if (a < 0 || b < 0 || a >= chosen.cnt || b >= chosen.cnt) return false;
        rows[a].push(b); rows[b].push(a);                                      // undirected: both directions, drawn with heads at both ends
        if (w !== undefined) { ws[a].push(w); ws[b].push(w); }
        return true;
      };
      let bad = false;
      for (let i = 0; i < chosen.edges.length && !bad; i++) {
        const [u, v] = chosen.edges[i];
        if (!addEdge(u, v, chosen.weights ? chosen.weights[i] : undefined)) bad = true;
      }
      if (bad) continue;
      if (rows.flat().length > ADJ_LIMITS.edges * 2) continue;
      out.push({ outer: id, base: chosen.lo as 0 | 1, n: chosen.cnt, lists: Array.from({ length: chosen.cnt }, (_, i) => `${id}#edge${i}`), rows, weights: chosen.weights ? ws : undefined, hidden });
      continue;
    }
    // Label strings name the vertices in first-seen order; 3-tuples carry the weight in whichever position is numeric.
    const sv = (v: Value) => (v as unknown as { value: string }).value;
    const nv = (v: Value) => (v as unknown as { value: number }).value;
    const edges: [string, string][] = [], ws: number[] = [];
    for (const v of rowsVals) {
      if (pairRows) edges.push([sv(v[0]), sv(v[1])]);
      else {
        const wi = v.findIndex(isNumScalar), ends = v.filter((_, i) => i !== wi);
        edges.push([sv(ends[0]), sv(ends[1])]); ws.push(nv(v[wi]));
      }
    }
    const labels: string[] = [], index = new Map<string, number>();
    for (const [u, v] of edges) for (const s of [u, v]) if (!index.has(s)) { index.set(s, labels.length); labels.push(s); }
    if (labels.length < 2 || labels.length > ADJ_LIMITS.vertices || edges.length < labels.length - 1) continue;
    const rows: number[][] = Array.from({ length: labels.length }, () => []);
    const weights: number[][] | undefined = pairRows ? undefined : Array.from({ length: labels.length }, () => []);
    edges.forEach(([u, v], i) => {
      const a = index.get(u)!, b = index.get(v)!;
      if (a === b) return;                                                     // self-loop: dropped, like the index form
      rows[a].push(b); rows[b].push(a);
      if (weights) { weights[a].push(ws[i]); weights[b].push(ws[i]); }
    });
    if (rows.flat().length > ADJ_LIMITS.edges * 2) continue;
    out.push({ outer: id, base: 0, n: labels.length, lists: Array.from({ length: labels.length }, (_, i) => `${id}#edge${i}`), rows, weights, labels, hidden });
  }
  return out;
}

// Array ids that are adjacency lists in at least one event of the trace, with their base. Scanned once per trace (like
// graphTypesOf), so an adjacency list is drawn as a graph from the first event, while its rows are still empty.
export function adjacencyOf(trace: Trace): Map<string, 0 | 1> {
  const out = new Map<string, 0 | 1>();
  for (const e of trace.events) for (const s of adjacencySpec(e, out)) if (!out.has(s.outer)) out.set(s.outer, s.base);
  return out;
}

// ---- Matrices (2D arrays) ------------------------------------------------------------------------------------------
// An array whose items are all rows of plain values, every row the same width, is a matrix: drawn as one grid, rows top to
// bottom, with row and column indexes. list[list[int]], vector<vector<char>>, int[3][3] and std::array of arrays all record
// as arrays of arrays, so no tracer change. The row arrays leave the diagram (they stay in the Heap panel). Strict rules,
// plain list view on ANY doubt, like adjacency lists: a row that something else also points at (a variable `row = grid[1]`,
// or the same row twice) keeps the plain view, so aliasing is never hidden; so does a row the recording cut off, a cell that
// holds a reference, rows of different widths, and anything over the caps. An adjacency list is checked first.
export const MATRIX_LIMITS = { rows: 30, cols: 30 };
export interface MatrixSpec { outer: string; rows: string[]; cols: number; alias: { id: string; row: number }[] }   // alias: rows a variable also names, kept visible beside the grid
export function matrixSpec(event: TraceEvent, skip: ReadonlySet<string> = new Set(), known?: ReadonlySet<string>): MatrixSpec[] {
  const heap = event.heap, out: MatrixSpec[] = [], refs = new Map<string, number>(), varRefs = new Map<string, number>();
  const bump = (m: Map<string, number>, v: Value) => { if (v.kind === 'ref') m.set(v.id, (m.get(v.id) ?? 0) + 1); };
  for (const n of Object.values(heap)) { Object.values(n.fields ?? {}).forEach((v) => bump(refs, v)); (n.items ?? []).forEach((v) => bump(refs, v)); (n.entries ?? []).forEach(([k, v]) => { bump(refs, k); bump(refs, v); }); }
  for (const f of event.frames) for (const v of Object.values(f.locals)) bump(varRefs, v);
  const plainArray = (n: HeapNode | undefined): n is HeapNode => !!n && isArray(n) && !STACK_TYPES.includes(n.type) && !QUEUE_TYPES.includes(n.type) && arrayOmitted(n) === 0;
  for (const id of Object.keys(heap)) {
    const n = heap[id];
    if (skip.has(id) || !plainArray(n)) continue;
    const items = n.items!;
    // Two rows make a matrix; one is enough for an array that is a matrix later in the recording (built row by row).
    if (items.length < (known?.has(id) ? 1 : 2) || items.length > MATRIX_LIMITS.rows) continue;
    if (!items.every((r) => r.kind === 'ref' && r.id !== id)) continue;
    const rows = items.map((r) => (r as { kind: 'ref'; id: string }).id);
    if (new Set(rows).size !== rows.length || rows.some((r) => (refs.get(r) ?? 0) !== 1)) continue;   // the same row twice, or another object holds a row: no grid
    const inner = rows.map((r) => heap[r]);
    if (!inner.every(plainArray) || !inner.every((a) => a.items!.every((v) => v.kind === 'scalar'))) continue;
    const cols = inner[0].items!.length;
    if (cols < 1 || cols > MATRIX_LIMITS.cols || inner.some((a) => a.items!.length !== cols)) continue;
    // A row that something else also points at (a variable `row = grid[1]`, or another array holding it) is not a reason
    // to lose the grid: the grid is drawn, and that row keeps its own box with an arrow into its row, so the second name
    // stays visible instead of being hidden behind the grid.
    const alias = rows.map((r, i) => ({ id: r, row: i })).filter((a) => (varRefs.get(a.id) ?? 0) > 0);
    if (alias.length && (rows.length < 2 || cols < 2)) continue;        // one row of equal buckets is a table, not a grid
    out.push({ outer: id, rows, cols, alias });
  }
  return out;
}

// Array ids that are matrices in at least one event of the trace. Scanned once per trace, like adjacencyOf.
export function matrixOf(trace: Trace): Set<string> {
  const out = new Set<string>();
  for (const e of trace.events) for (const m of matrixSpec(e)) out.add(m.outer);
  return out;
}

// ---- Structures that could honestly be either a grid or a graph -----------------------------------------------------
// A uniform rectangle of int cells whose values all fit one index base is both a 2D array and an adjacency list:
// matrixSpec draws it as a grid, and adjacencySpec turns it away at its uniform-rectangle rule, so the grid wins by
// default. Those shapes, and only those, get the Matrix | Graph switch. The recording says nothing about intent, so
// the reader decides; nothing here changes the trace format or the recorder.
export interface AmbiguousSpec {
  outer: string; n: number; cols: number; rows: string[]; grid: number[][]; base: 0 | 1;
  reading: 'matrix' | 'list';   // what the graph reading means for this shape (see graphReadingOf)
}
export function ambiguousSpec(event: TraceEvent): AmbiguousSpec[] {
  const heap = event.heap, out: AmbiguousSpec[] = [], refs = new Map<string, number>();
  const bump = (v: Value) => { if (v.kind === 'ref') refs.set(v.id, (refs.get(v.id) ?? 0) + 1); };
  for (const n of Object.values(heap)) { Object.values(n.fields ?? {}).forEach(bump); (n.items ?? []).forEach(bump); (n.entries ?? []).forEach(([k, v]) => { bump(k); bump(v); }); }
  for (const f of event.frames) for (const v of Object.values(f.locals)) bump(v);
  for (const id of Object.keys(heap)) {
    const n = heap[id];
    if (!isArray(n) || !n.items || arrayOmitted(n) > 0) continue;
    if (STACK_TYPES.includes(n.type) || QUEUE_TYPES.includes(n.type)) continue;   // matrixSpec's plainArray: a queue or a stack is never a grid
    const cnt = n.items.length;
    if (cnt < 2 || cnt > ADJ_LIMITS.vertices || cnt > MATRIX_LIMITS.rows) continue;
    if (!n.items.every((r) => r.kind === 'ref' && r.id !== id)) continue;
    const rows = n.items.map((r) => (r as { kind: 'ref'; id: string }).id);
    if (new Set(rows).size !== rows.length || rows.some((r) => (refs.get(r) ?? 0) !== 1)) continue;
    const inner = rows.map((r) => heap[r]);
    if (inner.some((a) => !a || !isArray(a) || !a.items || arrayOmitted(a) > 0)) continue;
    const lens = inner.map((a) => a.items!.length);
    // Uniform and 2 or more wide: exactly the shapes adjacencySpec refuses at line 216 of the old rule.
    if (lens[0] < 2 || lens[0] > MATRIX_LIMITS.cols || lens.some((l) => l !== lens[0])) continue;
    if (inner.some((a) => !a.items!.every(isIntScalar))) continue;
    const grid = inner.map((a) => a.items!.map((v) => (v as { value: number }).value));
    const vals = grid.flat();
    if (vals.length > ADJ_LIMITS.edges) continue;
    let base: 0 | 1;
    if (vals.every((v) => v >= 0 && v < cnt)) base = 0;
    else if (vals.every((v) => v >= 1 && v <= cnt) && Math.max(...vals) === cnt) base = 1;
    else continue;   // the values name no vertex: a grid, and only a grid
    const square = lens[0] === cnt, binary = vals.every((v) => v === 0 || v === 1);
    out.push({ outer: id, n: cnt, cols: lens[0], rows, grid, base, reading: square && binary ? 'matrix' : 'list' });
  }
  return out;
}
// The graph reading of an ambiguous structure, shaped as the adjacency drawing already knows how to draw it. A square
// 0/1 grid is read as an adjacency matrix (cell [i][j] = 1 is the edge i -> j); anything else as a list of neighbours.
export function graphReadingOf(a: AmbiguousSpec): AdjSpec {
  const rows = a.reading === 'matrix'
    ? a.grid.map((row) => row.map((v, j) => (v === 1 ? j : -1)).filter((j) => j >= 0))
    : a.grid;
  return { outer: a.outer, base: a.base, n: a.n, lists: a.rows, rows };
}

// ---- M6 graph mode -------------------------------------------------------------------------------------------------
// A type is drawn as graph vertices when one of its fields holds a neighbour container: an array/list, a set, or a dict.
// The container must be referenced only by that one field, and its items/keys must point at objects of the same type
// (or null), or be labels that name one. Node.neighbors, Node.adj, a set of Node refs and a dict {neighbor: weight} all
// count. An edge list whose items are edge records (Edge(target, weight), or common names such as to/cost, dest/w) is
// the same graph; the target may be a vertex pointer or a label scalar. Containers and edge records become weighted
// edges and are not drawn as boxes. They stay in the Heap panel, the vertex's tooltip names the list, and a variable
// that points at the list gets its name pill on the owning vertex. A container that two objects share is never hidden
// (the type then keeps the plain view). Items the recording cut off are counted on the vertex, never dropped silently.
export interface EdgeRecordShape { targetField: string; weightField: string | null }
export interface EdgeRecordList extends EdgeRecordShape { field: string }
export interface GraphSpec {
  vertices: string[];
  collapsed: Map<string, { owner: string; field: string }>;
  edgeFields: Map<string, string[]>;
  edgeLists: Map<string, EdgeRecordList[]>;   // per vertex type: which list fields hold edge records, and how to read one
  hidden: ReadonlySet<string>;                // edge records drawn as edges, not as cards
  labelTargets: Map<string, Map<string, string>>; // per vertex type: scalar label/key -> vertex id (for Edge(to='B') shapes)
}
// Back pointers hold search state, not graph links: Dijkstra's parent, a chain's prev.
export const BACK_POINTERS = new Set(['parent', 'prev', 'up', 'father', 'back', 'owner', 'pred']);
const sameShape = (a: EdgeRecordShape, b: EdgeRecordShape) => a.targetField === b.targetField && a.weightField === b.weightField;
const GRAPH_LABEL_FIELDS = ['name', 'label', 'id', 'key', 'index', 'value', 'val', 'data'];
const GRAPH_NEIGHBOR_FIELD = /^(neighbors?|neighbours?|adj|adjacency|edges?|friends?|connections?|links?|children|kids|out)(_?(set|list|map|dict))?$/i;
// Scalar label of a vertex field (a name, an id, an index). Bool and null are never labels.
const scalarLabel = (v: Value): string | null => {
  if (v.kind !== 'scalar') return null;
  if (typeof v.value === 'string') return `s:${v.value}`;
  if (typeof v.value === 'number' && Number.isFinite(v.value)) return `n:${v.value}`;
  return null;
};
// Per type, map each scalar identity field to its record. Duplicate labels are dropped (ambiguous), never guessed.
function labelTargetsOf(heap: Record<string, HeapNode>): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const [id, n] of Object.entries(heap)) {
    if (!isRecord(n)) continue;
    for (const f of GRAPH_LABEL_FIELDS) {
      const v = n.fields?.[f], key = v ? scalarLabel(v) : null;
      if (!key) continue;
      const m = out.get(n.type) ?? out.set(n.type, new Map()).get(n.type)!;
      const prev = m.get(key);
      if (prev === undefined) m.set(key, id);
      else if (prev !== id) m.set(key, '');
    }
  }
  for (const m of out.values()) for (const [k, v] of m) if (!v) m.delete(k);
  return out;
}
// An edge record holds one pointer or label to a vertex and an optional numeric weight: Edge(target, weight),
// Edge(to, cost), Edge(dest, w), namedtuple('Edge', 'to cost'), ...
function edgeRecordShape(e: HeapNode, heap: Record<string, HeapNode>, vertexType: string, labels?: Map<string, string>): EdgeRecordShape | null {
  if (!e || e.opaque || e.freed || arrayOmitted(e) > 0) return null;
  const fields = namedFields(e);
  if (!fields || fields.length < 1 || fields.length > 2) return null;
  const isVertexRef = (v: Value) => v.kind === 'ref' && !!heap[v.id] && isRecord(heap[v.id]) && heap[v.id].type === vertexType;
  const labelId = (v: Value) => { const k = scalarLabel(v); return k && labels ? labels.get(k) ?? null : null; };
  const refTargets = fields.filter(([, v]) => isVertexRef(v));
  if (refTargets.length > 1) return null;
  if (refTargets.length === 1) {
    const targetK = refTargets[0][0], rest = fields.filter(([k]) => k !== targetK);
    if (!rest.length) return { targetField: targetK, weightField: null };
    if (rest.length !== 1 || !isNumScalar(rest[0][1])) return null;
    return { targetField: targetK, weightField: rest[0][0] };
  }
  // No pointer target: a scalar label or index that names another vertex, e.g. Edge(to='B', cost=4).
  let target = fieldNamed(fields, EDGE_TARGET_KEYS, (v) => !!labelId(v));
  if (!target) {
    const candidates = fields.filter(([k, v]) => !EDGE_WEIGHT_KEYS.includes(lowerKey(k)) && labelId(v));
    if (candidates.length === 1) target = candidates[0];
  }
  if (!target) return null;
  const rest = fields.filter(([k]) => k !== target[0]);
  if (!rest.length) return { targetField: target[0], weightField: null };
  const [wk, wv] = rest[0];
  return isNumScalar(wv) ? { targetField: target[0], weightField: wk } : null;
}
export function graphSpec(event: TraceEvent, known?: Map<string, string[]>): GraphSpec {
  const heap = event.heap, refs = new Map<string, number>(), bump = (v: Value) => { if (v.kind === 'ref') refs.set(v.id, (refs.get(v.id) ?? 0) + 1); };
  for (const n of Object.values(heap)) { Object.values(n.fields ?? {}).forEach(bump); (n.items ?? []).forEach(bump); (n.entries ?? []).forEach(([k, v]) => { bump(k); bump(v); }); }
  const labelTargets = labelTargetsOf(heap);
  const cand = new Map<string, { ok: boolean; any: boolean; arrs: [string, string][]; type: string; field: string;
    mode?: 'neighbor' | 'edges'; shape?: EdgeRecordShape; edgeIds: string[] }>();
  for (const nid of Object.keys(heap)) {
    const n = heap[nid];
    if (!isRecord(n)) continue;
    const labels = labelTargets.get(n.type);
    const labelId = (v: Value) => { const k = scalarLabel(v); return k && labels ? labels.get(k) ?? null : null; };
    for (const [k, v] of Object.entries(n.fields!)) {
      if (v.kind !== 'ref' || !heap[v.id] || !isRowContainer(heap[v.id])) continue;
      const container = heap[v.id], key = `${n.type}\u0000${k}`;
      const c = cand.get(key) ?? cand.set(key, { ok: true, any: false, arrs: [], type: n.type, field: k, edgeIds: [] }).get(key)!;
      let mode: 'neighbor' | 'edges' | undefined, shape: EdgeRecordShape | undefined, ok = refs.get(v.id) === 1;
      const edgeIds: string[] = [];
      const graphField = GRAPH_NEIGHBOR_FIELD.test(k);
      if (isMapNode(container)) {
        const entries = container.entries ?? [];
        for (const [ek, ev] of entries) {
          if (ek.kind === 'truncated' || ev.kind === 'truncated') { ok = false; break; }
          const targetOk = (ek.kind === 'ref' && !!heap[ek.id] && isRecord(heap[ek.id]) && heap[ek.id].type === n.type)
            || (graphField && !!labelId(ek));
          if (!targetOk || !(isNumScalar(ev) || (ev.kind === 'scalar' && ev.value === null))) { ok = false; break; }
        }
        if (ok && entries.length) mode = 'neighbor';                        // {neighbor: weight}; a dict field has no edge records
      } else {
        for (const x of container.items ?? []) {
          if ((x.kind === 'scalar' && x.value === null) || x.kind === 'truncated') continue;
          if (x.kind === 'scalar') {                                       // a set/list of labels on a graph-like field
            if (!graphField || !labelId(x) || mode === 'edges') { ok = false; break; }
            mode = 'neighbor';
            continue;
          }
          if (x.kind !== 'ref') { ok = false; break; }
          const xn = heap[x.id];
          if (!xn || (!isRecord(xn) && !isMapNode(xn))) { ok = false; break; }
          if (xn.type === n.type) {
            if (mode === 'edges') { ok = false; break; }
            mode = 'neighbor';
          } else {
            const s = edgeRecordShape(xn, heap, n.type, labels);
            if (!s || mode === 'neighbor' || (shape && !sameShape(shape, s))) { ok = false; break; }
            mode = 'edges'; shape = s; edgeIds.push(x.id);
          }
        }
      }
      if (ok) {
        if (mode && c.mode && c.mode !== mode) c.ok = false;
        if (mode) c.mode = mode;
        if (mode === 'edges' && shape) {
          if (c.shape && !sameShape(c.shape, shape)) c.ok = false;
          else c.shape = shape;
          c.edgeIds.push(...edgeIds);
        }
        c.any = c.any || mode !== undefined;
      } else c.ok = false;
      c.arrs.push([v.id, nid]);
    }
  }
  const edgeFields = new Map<string, string[]>(), edgeLists = new Map<string, EdgeRecordList[]>();
  const collapsed = new Map<string, { owner: string; field: string }>(), hidden = new Set<string>();
  for (const c of cand.values()) if (c.ok && (c.any || known?.get(c.type)?.includes(c.field))) {
    (edgeFields.get(c.type) ?? edgeFields.set(c.type, []).get(c.type)!).push(c.field);
    for (const [a, o] of c.arrs) collapsed.set(a, { owner: o, field: c.field });
    if (c.mode === 'edges' && c.shape) {
      (edgeLists.get(c.type) ?? edgeLists.set(c.type, []).get(c.type)!).push({ field: c.field, ...c.shape });
      for (const id of c.edgeIds) hidden.add(id);
    }
  }
  // A type that is a graph later in the trace is a vertex from the start (its lists are still empty, or not assigned yet), unless one of its lists is shared or mixed now.
  if (known) for (const [type, fields] of known) if (!edgeFields.has(type) && ![...cand.values()].some((c) => c.type === type && !c.ok)) edgeFields.set(type, fields);
  const vertices = Object.keys(heap).filter((id) => isRecord(heap[id]) && edgeFields.has(heap[id].type));
  return { vertices, collapsed, edgeFields, edgeLists, hidden, labelTargets };
}
const VERTEX = { w: 116, minH: 56, gapX: 44, gapY: 64 };
const VERTEX_MAIN = ['value', 'val', 'data', 'key', 'name', 'label', 'id'];
const VERTEX_SEARCH = ['dist', 'distance', 'd', 'g', 'h', 'f', 'cost', 'total'];
// What a vertex card shows: one main value, up to three other plain values. Search values (dist, g, h, f) come first,
// then the other plain values. Pointer fields become the arrows.
export function vertexDisplay(node: HeapNode) {
  const data = Object.entries(node.fields ?? {}).filter(([, v]) => !isPointer(v));
  const mi = Math.max(0, data.findIndex(([k, v]) => VERTEX_MAIN.includes(k) && v.kind === 'scalar'));
  const main = data[mi] ?? null, restAll = data.filter((_, i) => i !== mi);
  const rest = [...restAll.filter(([k]) => VERTEX_SEARCH.includes(k)), ...restAll.filter(([k]) => !VERTEX_SEARCH.includes(k))].slice(0, 3);
  return { main, rest, more: restAll.length - rest.length };
}
// Neighbour-list items the recording did not capture (cut off by the tracer's depth or length limits), summed over a vertex's lists.
export function vertexCutOff(heap: Record<string, HeapNode>, id: string, spec: GraphSpec): number {
  let n = 0;
  for (const f of spec.edgeFields.get(heap[id].type) ?? []) {
    const v = heap[id].fields?.[f]; const arr = v?.kind === 'ref' ? heap[v.id] : undefined;
    if (arr) n += (arr.items ?? []).filter((x) => x.kind === 'truncated').length + arrayOmitted(arr);
  }
  return n;
}
export const vertexHeight = (node: HeapNode, cut = 0) => { const d = vertexDisplay(node); return Math.max(VERTEX.minH, 30 + (d.rest.length + (d.more > 0 ? 1 : 0) + (cut > 0 ? 1 : 0)) * 13); };
export interface VertexEdge { to: string; weight?: string }
// Edges of one vertex, in field order: neighbour-container entries first-to-last, then direct pointer fields to other
// vertices. Lists, sets and dicts are read; edge records use their target/weight fields; a back pointer (parent, prev)
// is state, not an edge. Scalar targets (labels or indexes) resolve through spec.labelTargets.
export function vertexEdgeEntries(heap: Record<string, HeapNode>, id: string, spec: GraphSpec): VertexEdge[] {
  const n = heap[id], out: VertexEdge[] = [], listFields = new Set(spec.edgeFields.get(n.type) ?? []), vs = new Set(spec.vertices);
  const rules = new Map((spec.edgeLists.get(n.type) ?? []).map((r) => [r.field, r]));
  const labels = spec.labelTargets.get(n.type);
  const byLabel = (v: Value) => { const k = scalarLabel(v), t = k ? labels?.get(k) : undefined; return t && vs.has(t) ? t : null; };
  const weightOf = (v: Value | undefined) => isNumScalar(v) ? String(v.value) : undefined;
  const fieldValue = (en: HeapNode, name: string): Value | undefined => {
    if (en.fields && Object.hasOwn(en.fields, name)) return en.fields[name];
    if (en.entries) for (const [ek, ev] of en.entries) if (isStrScalar(ek) && (ek as unknown as { value: string }).value === name) return ev;
    return undefined;
  };
  for (const [k, v] of Object.entries(n.fields ?? {})) {
    if (v.kind !== 'ref') continue;
    if (listFields.has(k)) {
      const arr = heap[v.id], rule = rules.get(k);
      if (!arr) continue;
      if (arr.entries) {                                               // a dict field: neighbour key -> weight (or null)
        for (const [ek, ev] of arr.entries) {
          const to = ek.kind === 'ref' && vs.has(ek.id) ? ek.id : byLabel(ek);
          if (to) out.push({ to, weight: weightOf(ev) });
        }
        continue;
      }
      for (const x of arr.items ?? []) {
        if (x.kind === 'ref') {
          if (!rule) { if (vs.has(x.id)) out.push({ to: x.id }); continue; }
          const en = heap[x.id];
          if (!en) continue;
          const tv = fieldValue(en, rule.targetField);
          const to = tv && tv.kind === 'ref' && vs.has(tv.id) ? tv.id : tv ? byLabel(tv) : null;
          if (!to) continue;
          out.push({ to, weight: weightOf(rule.weightField ? fieldValue(en, rule.weightField) : undefined) });
        } else if (x.kind === 'scalar') {
          const to = byLabel(x);
          if (to) out.push({ to });
        }
      }
    } else if (!BACK_POINTERS.has(k) && vs.has(v.id)) out.push({ to: v.id });
  }
  return out;
}
export function vertexEdges(heap: Record<string, HeapNode>, id: string, spec: GraphSpec): string[] {
  return vertexEdgeEntries(heap, id, spec).map((e) => e.to);
}
// A pointer from a list cell, an object row or a record field into a graph vertex: out of the source, then down into the top of the vertex.
// Returns null when that curve would cross another box, so the caller keeps the obstacle router's path for it instead.
export function pointerToVertex(link: Link, boxes: Record<string, Box>): string | null {
  const a = boxes[link.from], b = boxes[link.to]; if (!a || !b) return null;
  const s: Pt = link.port ? { x: a.x + link.port.x, y: a.y + link.port.y }
    : a.kind === 'array' ? { x: a.x + cellAnchor(a, link.cell ?? 0).x, y: a.y + cellAnchor(a, link.cell ?? 0).y }
    : { x: a.x + a.w - POCKET, y: a.y + a.h };
  const e: Pt = { x: b.x + b.w / 2 + 16, y: b.y - 3 }, side = !!link.port && s.x >= a.x + a.w - 14 ? 40 : 0;
  const c1 = { x: s.x + side, y: s.y + (side ? 0 : 40) }, c2 = { x: e.x, y: e.y - 45 };
  const pts = [...Array(33)].map((_, i) => {
    const t = i / 32, u = 1 - t;
    return { x: u * u * u * s.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * e.x,
             y: u * u * u * s.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * e.y };
  });
  if (Object.values(boxes).some((o) => o.id !== a.id && o.id !== b.id && pts.some((p) => inside(p, o, -3)))) return null;
  if (e.y < s.y + 12) return null;   // the vertex is not below the source: leave it to the router
  const L = (p: Pt) => `${Math.round((p.x - a.x) * 10) / 10} ${Math.round((p.y - a.y) * 10) / 10}`;
  return `M ${L(s)} C ${L(c1)}, ${L(c2)}, ${L(e)}`;
}
const clipToBox = (b: Box, tx: number, ty: number, margin: number, shiftX = 0): Pt => {   // point on b's border towards (tx, ty), pushed out by margin
  // The line is aimed from a point shifted right of the centre (clear of the variable-name pill), but it must still
  // stop `margin` outside the box itself. Shifting the whole rectangle instead left the arrow end up to 19 px off the border.
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2, hw = b.w / 2 + margin, hh = b.h / 2 + margin;
  const ox = cx + Math.max(-hw + 4, Math.min(hw - 4, shiftX)), dx = tx - ox, dy = ty - cy;
  if (!dx && !dy) return { x: cx, y: b.y };
  const t = Math.min(dx > 0 ? (cx + hw - ox) / dx : dx < 0 ? (cx - hw - ox) / dx : Infinity, dy > 0 ? hh / dy : dy < 0 ? -hh / dy : Infinity);
  return { x: ox + dx * t, y: cy + dy * t };
};
// A vertex-to-vertex edge: a straight line from border to border; when it would cross another box it bends (a quadratic curve) the
// smallest amount that clears every box. If nothing clears, the straight line stays.
export function edgePath(a: Box, b: Box, boxes: Box[], both: boolean): { d: string; mid: Pt } {
  const ca = { x: a.x + a.w / 2, y: a.y + a.h / 2 }, cb = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  const local = (p: Pt) => `${Math.round((p.x - a.x) * 10) / 10} ${Math.round((p.y - a.y) * 10) / 10}`;
  const others = boxes.filter((o) => o.id !== a.id && o.id !== b.id);
  const clear = (pts: Pt[]) => !others.some((o) => pts.some((p) => inside(p, o, -3)));
  const s0 = clipToBox(a, cb.x, cb.y, both ? 3 : 1), e0 = clipToBox(b, ca.x, ca.y, 3, 16);   // arrows land a little right of centre, clear of the variable-name pill above a box's left side
  const straight = [...Array(25)].map((_, i) => ({ x: s0.x + (e0.x - s0.x) * i / 24, y: s0.y + (e0.y - s0.y) * i / 24 }));
  if (clear(straight)) return { d: `M ${local(s0)} L ${local(e0)}`, mid: { x: (s0.x + e0.x) / 2 - a.x, y: (s0.y + e0.y) / 2 - a.y } };
  const len = Math.hypot(cb.x - ca.x, cb.y - ca.y) || 1, nx = -(cb.y - ca.y) / len, ny = (cb.x - ca.x) / len, mx = (ca.x + cb.x) / 2, my = (ca.y + cb.y) / 2;
  for (const f of [0.18, -0.18, 0.3, -0.3, 0.45, -0.45, 0.65, -0.65]) {
    const c = { x: mx + nx * len * f * 2, y: my + ny * len * f * 2 };   // control point; the curve passes about half that far out
    const s = clipToBox(a, c.x, c.y, both ? 3 : 1), e = clipToBox(b, c.x, c.y, 3);
    const pts = [...Array(25)].map((_, i) => { const t = i / 24, u = 1 - t; return { x: u * u * s.x + 2 * u * t * c.x + t * t * e.x, y: u * u * s.y + 2 * u * t * c.y + t * t * e.y }; });
    if (clear(pts)) return { d: `M ${local(s)} Q ${local(c)} ${local(e)}`, mid: { x: pts[12].x - a.x, y: pts[12].y - a.y } };
  }
  return { d: `M ${local(s0)} L ${local(e0)}`, mid: { x: (s0.x + e0.x) / 2 - a.x, y: (s0.y + e0.y) / 2 - a.y } };
}

// One line per pair of vertices. Two vertices that point at each other share one line with a head at both ends; a line
// with one head is a one-way edge. A vertex that points at itself gets a small loop out of its right side. A weighted edge
// carries its weight at the midpoint; a repeated edge keeps its ×N count beside the weight.
function graphLinksFor(vids: string[], edges: Map<string, string[]>, count: Map<string, number>, rank: (id: string) => number, boxes: Record<string, Box>,
  weights: Map<string, string[]> = new Map()): Link[] {
  const links: Link[] = [], allBoxes = Object.values(boxes), done = new Set<string>();
  const labelOf = (ws: string[], n: number): string | undefined => {
    if (!ws.length) return n > 1 ? `×${n}` : undefined;
    const distinct = [...new Set(ws)], base = distinct.length === 1 ? distinct[0] : distinct.join('/');
    return n > 1 ? `${base} ×${n}` : base;
  };
  for (const a of vids) for (const t of edges.get(a)!) {
    const key = [a, t].sort().join('|'); if (done.has(key)) continue; done.add(key);
    const rev = edges.get(t)!.includes(a), ab = count.get(`${a}|${t}`) ?? 0, ba = count.get(`${t}|${a}`) ?? 0;
    const [from, to] = rank(a) <= rank(t) || !rev ? [a, t] : [t, a], both = rev;
    const { d, mid } = edgePath(boxes[from], boxes[to], allBoxes, both);
    const wAB = weights.get(`${a}|${t}`) ?? [], wBA = weights.get(`${t}|${a}`) ?? [];
    const wFrom = from === a ? wAB : wBA, wTo = from === a ? wBA : wAB;
    const nFrom = from === a ? ab : ba, nTo = from === a ? ba : ab;
    const lf = labelOf(wFrom, nFrom), lt = labelOf(wTo, nTo);
    const label = both ? (lf && lt ? (lf === lt ? lf : `${lf} ↔ ${lt}`) : lf ?? lt) : labelOf(wFrom, nFrom);
    links.push({ from, to, d, both, label, mid });
  }
  for (const v of vids) if (count.get(`${v}|${v}`)) {
    const b = boxes[v];
    links.push({ from: v, to: v, d: `M ${b.w + 1} ${b.h * 0.3} C ${b.w + 40} ${b.h * 0.3 - 14}, ${b.w + 40} ${b.h * 0.7 + 14}, ${b.w + 3} ${b.h * 0.7}`,
      label: labelOf(weights.get(`${v}|${v}`) ?? [], count.get(`${v}|${v}`)!), mid: { x: b.w + 26, y: b.h * 0.5 + 4 } });
  }
  return links;
}

export function buildScene(event: TraceEvent, state: LayoutState, extra?: Map<number, number>, route = true): Scene {
  const heap = event.heap, ids = Object.keys(heap);
  // The value band sits at the very top, so the heap rows (and the arrows between them) start below it.
  const values = valueBoxes(event), valuesH = valueBandH(state.valueRows ?? Math.ceil(values.length / VALUE.cols));
  // First-seen order keeps lane choice deterministic. IDs are encounter order, but we do not rely on that.
  for (const id of ids) if (!state.rank.has(id)) state.rank.set(id, state.rank.size);
  const rank = (id: string) => state.rank.get(id) ?? 0;
  const gs = graphSpec(event, state.graphTypes), vertexSet = new Set(gs.vertices);
  // A uniform rectangle that also fits one index base could honestly be drawn either way: the reader's choice
  // (state.graphAs) gives it the graph reading, and everything else is decided by the rules below, unchanged.
  const ambiguous = ambiguousSpec(event);
  const forced = ambiguous.filter((a) => state.graphAs?.has(a.outer)), forcedIds = new Set(forced.map((a) => a.outer));
  const adjSpecs = [...forced.map(graphReadingOf), ...adjacencySpec(event, state.adjOf).filter((s) => !forcedIds.has(s.outer))];
  const adjHidden = new Set(adjSpecs.flatMap((a) => [a.outer, ...a.lists, ...(a.hidden ?? [])]));
  const adjNameOf = new Map(adjSpecs.map((a) => [a.outer, [] as string[]]));
  const matSpecs = matrixSpec(event, adjHidden, state.matOf), matOf = new Map(matSpecs.map((m) => [m.outer, m]));
  // Rows a variable also names stay out of matHidden: they are drawn as their own box, with an arrow into their row.
  const matAlias = new Map<string, { outer: string; row: number }>();
  for (const m of matSpecs) for (const a of m.alias) if (!matAlias.has(a.id)) matAlias.set(a.id, { outer: m.outer, row: a.row });
  const matHidden = new Set(matSpecs.flatMap((m) => m.rows).filter((r) => !matAlias.has(r)));
  for (const f of event.frames) for (const [name, v] of Object.entries(f.locals))
    if (v.kind === 'ref' && adjNameOf.has(v.id)) adjNameOf.get(v.id)!.push(f.depth === 0 ? name : `${f.function}:${name}`);
  const linkField = linkFieldsByType(heap);
  const field = (id: string) => linkField.get(heap[id].type);
  const listNodes = ids.filter((id) => { const f = field(id); return !vertexSet.has(id) && !!f && !!heap[id].fields && Object.hasOwn(heap[id].fields!, f); });
  const succ = (id: string) => sameTypeRef(heap, heap[id], heap[id].fields?.[field(id)!]);
  const nullEnd = (id: string) => { const v = heap[id].fields?.[field(id)!]; return v?.kind === 'scalar' && v.value === null; };

  const indeg = new Map<string, number>(listNodes.map((id) => [id, 0]));
  for (const id of listNodes) { const s = succ(id); if (s !== null && indeg.has(s)) indeg.set(s, indeg.get(s)! + 1); }
  const seen = new Set<string>(), structures: Structure[] = [];
  const walk = (start: string) => {
    const chain: string[] = [], inChain = new Set<string>();
    let cur: string | null = start, end: Structure['end'] = 'none', endTo: string | undefined;
    while (cur !== null) {
      if (inChain.has(cur)) { end = 'cycle'; endTo = cur; break; }
      if (seen.has(cur)) { end = 'join'; endTo = cur; break; }
      inChain.add(cur); chain.push(cur);
      const next = succ(cur);
      if (next === null || !indeg.has(next)) { end = nullEnd(cur) ? 'null' : 'none'; break; }
      cur = next;
    }
    chain.forEach((c) => seen.add(c));
    structures.push({ kind: 'list', ids: chain, type: heap[start].type, end, endTo });
  };
  // Heads first (nothing points at them), then anything left over is a pure cycle.
  for (const id of listNodes.filter((n) => indeg.get(n) === 0).sort((a, b) => rank(a) - rank(b))) walk(id);
  for (const id of listNodes.slice().sort((a, b) => rank(a) - rank(b))) if (!seen.has(id)) walk(id);
  for (const id of ids) if (isArray(heap[id]) && !gs.collapsed.has(id) && !adjHidden.has(id) && !matHidden.has(id)) structures.push({ kind: 'array', ids: [id], type: heap[id].type });
  // Arrays that hold pointers sit lowest, next to the objects they point at, so their arrows do not run across other arrays.
  // (An array whose pointers all lead to other arrays stays above them, so those arrows run downward.)
  const ptrMemo = new Map<Structure, number>();
  const ptrArray = (st: Structure) => {
    let v = ptrMemo.get(st);
    if (v === undefined) {
      v = st.kind === 'array' && (heap[st.ids[0]].items ?? []).some((x) => x.kind === 'ref' && !(heap[x.id] && isArray(heap[x.id]))) ? 1 : 0;
      ptrMemo.set(st, v);
    }
    return v;
  };
  structures.sort((a, b) => ptrArray(a) - ptrArray(b) || Math.min(...a.ids.map(rank)) - Math.min(...b.ids.map(rank)));

  // Lane assignment: a structure keeps a lane one of its members already had, so rows do not shuffle.
  // When a list splits, the half that still starts at the lane's old head keeps the lane.
  const claimed = new Set<number>(), laneFor: number[] = new Array(structures.length);
  const claim = (i: number, lane: number) => { claimed.add(lane); laneFor[i] = lane; state.headOf.set(lane, structures[i].ids[0]); for (const id of structures[i].ids) state.laneOf.set(id, lane); };
  structures.forEach((st, i) => { const l = state.laneOf.get(st.ids[0]); if (l !== undefined && state.headOf.get(l) === st.ids[0] && !claimed.has(l)) claim(i, l); });
  structures.forEach((st, i) => {
    if (laneFor[i] !== undefined) return;
    const wanted = [...new Set(st.ids.map((id) => state.laneOf.get(id)).filter((l): l is number => l !== undefined))].sort((a, b) => a - b);
    let lane = wanted.find((l) => !claimed.has(l));
    if (lane === undefined) { lane = 0; while (claimed.has(lane)) lane++; }
    claim(i, lane);
  });
  // Rows are the occupied lanes in order. A row closes up only when its whole structure disappears.
  const lanePtr = new Map<number, number>(structures.map((st, i) => [laneFor[i], ptrArray(st)])),
    occupied = [...claimed].sort((a, b) => (lanePtr.get(a) ?? 0) - (lanePtr.get(b) ?? 0) || a - b),
    rowOf = new Map(occupied.map((l, i) => [l, i]));
  const boxes: Record<string, Box> = {}, lanes: SceneLane[] = [];
  let width = 320;
  // A row is as tall as its tallest record (pointer strips make a node taller), never shorter than the standard lane.
  const geomOf = new Map<string, RecGeom>();
  const rowH: number[] = occupied.map(() => LANE_H);
  structures.forEach((st, i) => {
    if (st.kind !== 'list') return;
    for (const id of st.ids) geomOf.set(id, recGeom(heap[id], field(id)));
    const r = rowOf.get(laneFor[i])!;
    rowH[r] = Math.max(rowH[r], GEOM.tagH + Math.max(...st.ids.map((id) => geomOf.get(id)!.h)) + GEOM.belowH);
  });
  // A stack is a vertical column of cells: its row must be tall enough for every cell plus the labels.
  structures.forEach((st, i) => {
    if (st.kind !== 'array' || !STACK_TYPES.includes(heap[st.ids[0]].type)) return;
    const node = heap[st.ids[0]], cells = Math.max(1, (node.items?.length ?? 0) + (arrayOmitted(node) > 0 ? 1 : 0));
    const r = rowOf.get(laneFor[i])!;
    rowH[r] = Math.max(rowH[r], GEOM.tagH + cells * GEOM.cell + GEOM.belowH);
  });
  // A matrix is as tall as its rows of cells (column indexes go under it, like an array's).
  structures.forEach((st, i) => {
    const mat = st.kind === 'array' ? matOf.get(st.ids[0]) : undefined;
    if (!mat) return;
    const r = rowOf.get(laneFor[i])!;
    rowH[r] = Math.max(rowH[r], GEOM.tagH + mat.rows.length * GEOM.cell + GEOM.belowH);
  });
  // Second pass only: rows whose re-routed arrows need a wider channel under them grow by that much.
  if (extra) for (const [lane, e] of extra) { const r = rowOf.get(lane); if (r !== undefined) rowH[r] += e; }
  const rowTop: number[] = []; rowH.reduce((acc, h, r) => { rowTop[r] = acc; return acc + h; }, valuesH);
  structures.forEach((s, i) => {
    const lane = laneFor[i], row = rowOf.get(lane)!, y = rowTop[row] + GEOM.tagH;
    lanes.push({ lane, row, kind: s.kind, ids: s.ids, type: s.type, end: s.end, endTo: s.endTo });
    if (s.kind === 'list') {
      let x = GEOM.pad;
      s.ids.forEach((id) => { const g = geomOf.get(id)!; boxes[id] = { id, kind: 'node', x, y, w: g.w, h: g.h, mainH: g.mainH, lane }; x += g.w + GEOM.gap; });
      width = Math.max(width, x - GEOM.gap + GEOM.pad + GEOM.gap);
    } else {
      const mat = matOf.get(s.ids[0]);
      if (mat) {
        boxes[s.ids[0]] = { id: s.ids[0], kind: 'array', x: GEOM.pad, y, w: mat.cols * GEOM.cell, h: mat.rows.length * GEOM.cell, lane,
          matrix: { rows: mat.rows, cols: mat.cols } };
        width = Math.max(width, GEOM.pad * 2 + mat.cols * GEOM.cell);
        return;
      }
      const node = heap[s.ids[0]], cells = Math.max(1, (node.items?.length ?? 0) + (arrayOmitted(node) > 0 ? 1 : 0));
      const stack = STACK_TYPES.includes(node.type), queue = QUEUE_TYPES.includes(node.type);
      boxes[s.ids[0]] = { id: s.ids[0], kind: 'array', x: GEOM.pad, y, w: stack ? GEOM.cell : cells * GEOM.cell,
        h: stack ? cells * GEOM.cell : GEOM.cell, lane, ...(stack ? { stack: true } : {}), ...(queue ? { queue: true } : {}) };
      width = Math.max(width, GEOM.pad * 2 + (stack ? GEOM.cell : cells * GEOM.cell));
    }
  });

  const lanesH = Math.max(LANE_H, rowH.reduce((a, b) => a + b, 0)) + 12 + valuesH;
  const cardIds = ids.filter((id) => !boxes[id] && !vertexSet.has(id) && !gs.collapsed.has(id) && !gs.hidden.has(id) && !adjHidden.has(id) && !matHidden.has(id)).sort((a, b) => rank(a) - rank(b));
  const wrapW = Math.max(width, 1000);
  // With a tree, plain object cards (like the table that owns the arrays) go in a band just above the arrays that hold pointers,
  // so their arrows drop onto the array without crossing the arrows that leave it. Arrays without pointers stay above the band.
  const firstPtrRow = occupied.findIndex((l) => lanePtr.get(l) === 1);
  const above = firstPtrRow >= 0 && Object.keys(heap).some((id) => isRecord(heap[id]) && !boxes[id]
    && Object.values(heap[id].fields ?? {}).some((v) => v.kind === 'ref' && heap[v.id] && isArray(heap[v.id]) && boxes[v.id]));
  const splitY = above ? rowTop[firstPtrRow] : 0;
  let cx = GEOM.pad, cy = (above ? splitY : occupied.length ? lanesH : valuesH) + GEOM.tagH, crow = 0, totalH = lanesH;
  // Record cards that point at records of their own type (tree nodes) are laid out as a tree: children
  // below parents, roots in the order the arrays point at them, so lines do not cross.
  const cardSet = new Set(cardIds), kidsOf = new Map<string, string[]>(), hasParent = new Set<string>();
  for (const id of cardIds) {
    if (!isRecord(heap[id])) continue;
    const kids = Object.values(heap[id].fields ?? {}).filter((v) => v.kind === 'ref' && cardSet.has(v.id) && v.id !== id && heap[v.id].type === heap[id].type).map((v) => (v as { id: string }).id);
    kidsOf.set(id, kids); kids.forEach((k) => hasParent.add(k));
  }
  const sameTypeKids = (id: string) => kidsOf.get(id) ?? [];
  const treeTypes = new Set(cardIds.filter((id) => sameTypeKids(id).length > 0 || hasParent.has(id)).map((id) => heap[id].type));
  const isTreeNode = (id: string) => isRecord(heap[id]) && !boxes[id] && treeTypes.has(heap[id].type);
  const treeIds = cardIds.filter(isTreeNode);
  const treeSet = new Set(treeIds);
  const flatIds = cardIds.filter((id) => !treeSet.has(id));
  const placeTree = (x0: number, y0: number) => {
    const has = new Set<string>(); treeIds.forEach((id) => sameTypeKids(id).forEach((k) => has.add(k)));
    const arrOrder = new Map<string, number>(); let ai = 0;
    for (const id of ids) if (isArray(heap[id])) for (const v of heap[id].items ?? []) if (v.kind === 'ref' && !arrOrder.has(v.id)) arrOrder.set(v.id, ai++);
    const roots = treeIds.filter((id) => !has.has(id)).sort((a, b) => (arrOrder.get(a) ?? 1e6) - (arrOrder.get(b) ?? 1e6) || rank(a) - rank(b));
    const placed = new Set<string>(), pos = new Map<string, { x: number; d: number }>(); let leaf = 0, maxD = 0;
    const slot = Math.max(...treeIds.map((id) => recGeom(heap[id]).w)) + 28;
    const visit = (id: string, d: number): number => {
      placed.add(id); maxD = Math.max(maxD, d);
      const kids = sameTypeKids(id).filter((k) => treeSet.has(k) && !placed.has(k));
      const xs = kids.map((k) => visit(k, d + 1));
      const x = xs.length ? (Math.min(...xs) + Math.max(...xs)) / 2 : leaf++;
      pos.set(id, { x, d }); return x;
    };
    for (const r of [...roots, ...treeIds]) if (!placed.has(r)) visit(r, 0);   // anything left (a cycle) starts its own tree
    const rowTall = Math.max(...treeIds.map((id) => recGeom(heap[id]).h)) + 82;
    // M6: positions are remembered by object id. A node keeps its place unless the fresh tidy layout wants it more than half a slot away
    // (or two nodes in a row would touch), so growing or rotating a tree moves as few nodes as it can while parents stay near their children.
    const sx = stabilize(pos, state.tx), lo = Math.min(...sx.values());
    let origin = state.tOrigin ?? lo; if (lo < origin || lo - origin > 2) origin = lo; state.tOrigin = origin;
    for (const id of treeIds) {
      const g = recGeom(heap[id]), q = { x: sx.get(id)! - origin, d: pos.get(id)!.d };
      boxes[id] = { id, kind: 'card', x: x0 + q.x * slot, y: y0 + q.d * rowTall, w: g.w, h: g.h, lane: -1, rec: true, mainH: g.mainH };
      geomOf.set(id, g);
    }
    width = Math.max(width, x0 + (Math.max(...sx.values()) - origin) * slot + slot + GEOM.pad);
    totalH = Math.max(totalH, y0 + (maxD + 1) * rowTall);
  };
  for (const id of flatIds) {
    const rec = isRecord(heap[id]) ? recGeom(heap[id]) : null, h = rec ? rec.h : cardHeight(heap[id]), cw = rec ? rec.w : CARD.w;
    if (cx > GEOM.pad && cx + cw > wrapW) { cx = GEOM.pad; cy += crow + CARD.gap + GEOM.tagH - 8; crow = 0; }
    boxes[id] = { id, kind: 'card', x: cx, y: cy, w: cw, h, lane: -1, ...(rec ? { rec: true, mainH: rec.mainH } : {}) };
    if (rec) geomOf.set(id, rec);
    cx += cw + CARD.gap; crow = Math.max(crow, h); width = Math.max(width, cx - CARD.gap + GEOM.pad); totalH = cy + crow + GEOM.belowH / 2;
  }
  if (above && (treeIds.length || flatIds.length)) {
    const bandH = cy + crow + GEOM.belowH / 2 - splitY;
    for (const b of Object.values(boxes)) if (b.kind !== 'card' && b.y >= splitY) b.y += bandH;
    totalH = bandH + lanesH;
    if (treeIds.length) placeTree(GEOM.pad, bandH + lanesH + GEOM.tagH);
  } else if (treeIds.length) placeTree(flatIds.length ? cx : GEOM.pad, (occupied.length ? lanesH : valuesH) + GEOM.tagH);
  if (!treeIds.length) { state.tx.clear(); state.tOrigin = undefined; }

  // M6 graph mode: vertices in layers (distance from a root), crossings reduced, positions remembered by id.
  const graphLinks: Link[] = [];
  if (gs.vertices.length) {
    const vids = gs.vertices.slice().sort((a, b) => rank(a) - rank(b)), vset = new Set(vids);
    const edges = new Map<string, string[]>(), count = new Map<string, number>(), weights = new Map<string, string[]>();
    for (const v of vids) {
      const entries = vertexEdgeEntries(heap, v, gs);
      for (const { to, weight } of entries) {
        count.set(`${v}|${to}`, (count.get(`${v}|${to}`) ?? 0) + 1);
        if (weight !== undefined) (weights.get(`${v}|${to}`) ?? weights.set(`${v}|${to}`, []).get(`${v}|${to}`)!).push(weight);
      }
      const targets = entries.map((e) => e.to);
      edges.set(v, [...new Set(targets)].filter((t) => t !== v && vset.has(t)));
    }
    const fresh = layeredLayout({ ids: vids, out: edges });
    const sx = stabilize(fresh, state.gx), lo = Math.min(...sx.values());
    let origin = state.gOrigin ?? lo; if (lo < origin || lo - origin > 2) origin = lo; state.gOrigin = origin;
    const hOf = new Map(vids.map((v) => [v, vertexHeight(heap[v], vertexCutOff(heap, v, gs))])), maxH = Math.max(...hOf.values());
    const slot = VERTEX.w + VERTEX.gapX, rowTall = maxH + VERTEX.gapY;
    const y0 = (occupied.length || flatIds.length || treeIds.length ? totalH + 10 : 0) + GEOM.tagH;
    let depth = 0;
    for (const v of vids) {
      const q = fresh.get(v)!; depth = Math.max(depth, q.d);
      boxes[v] = { id: v, kind: 'card', x: GEOM.pad + (sx.get(v)! - origin) * slot, y: y0 + q.d * rowTall, w: VERTEX.w, h: hOf.get(v)!, lane: -1, vertex: true };
    }
    width = Math.max(width, GEOM.pad + (Math.max(...sx.values()) - origin) * slot + VERTEX.w + GEOM.pad);
    totalH = Math.max(totalH, y0 + depth * rowTall + maxH + GEOM.belowH / 2);
    graphLinks.push(...graphLinksFor(vids, edges, count, rank, boxes, weights));
  }
  // Adjacency-list graphs: circles labelled by index, arrows from the inner lists. Same layout machinery as M6 graph mode,
  // positions remembered by synthetic vertex id (outer#label), so a vertex keeps its place across steps.
  const CIRCLE = 56;
  if (adjSpecs.length) {
    // The graph is drawn at the top: in Structure view it is the drawing the reader came for, and the memory view follows
    // under it. So the graph is laid out first, everything already placed (the value band, the lanes, the cards, the trees)
    // moves down by its height, and only then are the vertices given their places. The band shift is the same move the
    // card band above a pointer array already makes.
    const plans = adjSpecs.map((spec) => {
      const vids = spec.lists.map((_, i) => `${spec.outer}#${i + spec.base}`), vset = new Set(vids), ord = new Map(vids.map((v, i) => [v, i]));
      const edges = new Map<string, string[]>(), count = new Map<string, number>();
      spec.rows.forEach((cols, r) => {
        const a = vids[r], targets = cols.map((c) => `${spec.outer}#${c}`).filter((t) => vset.has(t));
        for (const t of targets) count.set(`${a}|${t}`, (count.get(`${a}|${t}`) ?? 0) + 1);
        edges.set(a, [...new Set(targets)].filter((t) => t !== a));
      });
      const fresh = layeredLayout({ ids: vids, out: edges });
      const sx = stabilize(fresh, state.gx), lo = Math.min(...sx.values());
      let origin = state.gaOrigin ?? lo; if (lo < origin || lo - origin > 2) origin = lo; state.gaOrigin = origin;
      // A graph with more layers than a screen height can hold is laid out left to right instead of top to bottom: the
      // layer becomes the column, and the cross position becomes a rank within its own layer. Kruskal's forest (8
      // vertices over 5 layers) went from 57% and 32px circles to full width at a readable size.
      const depth = Math.max(0, ...vids.map((v) => fresh.get(v)!.d));
      const flat = depth > 3;
      const rank = new Map<string, number>();
      if (flat) for (let d = 0; d <= depth; d++) vids.filter((v) => fresh.get(v)!.d === d).sort((a, b) => sx.get(a)! - sx.get(b)!).forEach((v, i) => rank.set(v, i));
      const pos = new Map(vids.map((v) => [v, { x: sx.get(v)!, d: fresh.get(v)!.d, r: rank.get(v) ?? 0 }]));
      return { spec, vids, ord, edges, count, pos, origin, depth, flat };
    });
    const slot = CIRCLE + VERTEX.gapX, rowTall = CIRCLE + VERTEX.gapY, colPitch = CIRCLE + 96;
    // A flat plan is as tall as its widest layer, not as deep as its longest path.
    const heights = plans.map((p) => (p.flat ? Math.max(1, ...[...p.pos.values()].map((q) => q.r)) * rowTall + CIRCLE : p.depth * rowTall + CIRCLE) + GEOM.belowH / 2);
    const widths = plans.map((p) => (p.flat ? p.depth * colPitch : (Math.max(...p.vids.map((v) => p.pos.get(v)!.x)) - p.origin) * slot) + CIRCLE);
    // A caption starts at the leftmost vertex and is often wider than the circles below it, so each side-by-side block
    // takes the wider of its graph and its caption. Without this the second caption started under the first.
    const blocks = widths.map((w, i) => {
      const p = plans[i];
      const capLabel = `${adjNames(adjNameOf.get(p.spec.outer) ?? []).join(', ') || p.spec.outer} (${heap[p.spec.outer].type})`;
      const capW = `${capLabel}: graph, ${p.vids.length} vertices`.length * 7.2 + 8;
      const left = p.flat ? 0 : Math.max(0, (Math.min(...p.vids.map((v) => p.pos.get(v)!.x)) - p.origin) * slot);
      return Math.max(w, left + capW);
    });
    // Two graphs side by side, not stacked: Kruskal draws the edge list and the forest it builds, and stacking them made
    // one tall narrow picture that had to shrink to 57%. Beside each other they keep their size. They only stack when
    // the row would be wider than the canvas has room for.
    const sideBySide = plans.length > 1 && blocks.reduce((a, b) => a + b, 0) + 24 * (plans.length - 1) <= 1000;
    const graphH = sideBySide ? Math.max(...heights) : heights.reduce((a, b) => a + b, 0) + 10 * Math.max(0, plans.length - 1);
    for (const b of Object.values(boxes)) b.y += graphH + 10;
    for (const v of values) v.y += graphH + 10;
    totalH += graphH + 10;
    let gy = GEOM.tagH, gx = GEOM.pad;
    plans.forEach((p, i) => {
      for (const v of p.vids) {
        const q = p.pos.get(v)!;
        boxes[v] = p.flat
          ? { id: v, kind: 'card', x: gx + q.d * colPitch, y: gy + q.r * rowTall, w: CIRCLE, h: CIRCLE, lane: -1, vertex: true, circle: true }
          : { id: v, kind: 'card', x: gx + (q.x - p.origin) * slot, y: gy + q.d * rowTall, w: CIRCLE, h: CIRCLE, lane: -1, vertex: true, circle: true };
      }
      width = Math.max(width, gx + blocks[i] + GEOM.pad);
      const gl = graphLinksFor(p.vids, p.edges, p.count, (id) => p.ord.get(id) ?? 0, boxes);
      if (p.spec.weights) {                                  // (to, weight) rows: the weight rides on the arrow
        const wm = new Map<string, number>();
        p.spec.weights.forEach((ws, r) => ws.forEach((w, k) => { const t = `${p.spec.outer}#${p.spec.rows[r][k]}`; wm.set([`${p.spec.outer}#${r + p.spec.base}`, t].sort().join('|'), w); }));
        for (const l of gl) { const w = wm.get([l.from, l.to].sort().join('|')); if (w !== undefined && !l.label) l.label = String(w); }
      }
      graphLinks.push(...gl);
      if (sideBySide) gx += blocks[i] + 24; else gy += heights[i] + 10;   // a second adjacency list draws beside the first, or below it
    });
  } else state.gaOrigin = undefined;
  const links: Link[] = [];
  const atOf = (v: Value) => (v.kind === 'ref' && v.cell !== undefined && boxes[v.id]?.kind === 'array' && !boxes[v.id].matrix ? { at: cellTop(boxes[v.id], v.cell) } : {});
  // Pointer fields on list nodes other than the chain link (prev, parent, owner ...).
  for (const id of listNodes) {
    const f = field(id), g = geomOf.get(id)!;
    Object.entries(heap[id].fields ?? {}).forEach(([k, v]) => { const port = recPort(g, k); if (k !== f && v.kind === 'ref' && boxes[v.id] && port) links.push({ from: id, to: v.id, port, ...atOf(v) }); });
  }
  cardIds.forEach((id) => { const g = geomOf.get(id); if (!g) return;
    Object.entries(heap[id].fields ?? {}).forEach(([k, v]) => { const port = recPort(g, k); if (v.kind === 'ref' && boxes[v.id] && port) links.push({ from: id, to: v.id, port, ...atOf(v) }); }); });
  cardIds.forEach((id) => geomOf.has(id) ? null : cardRows(heap[id]).forEach((r, i) => {
    if (r.value?.kind === 'ref' && boxes[r.value.id]) links.push({ from: id, cell: i, to: r.value.id, port: { x: CARD.w - 10, y: portY(i) }, ...atOf(r.value) });
  }));
  for (const id of listNodes) { const s = succ(id); if (s !== null && boxes[id] && boxes[s]) links.push({ from: id, to: s }); }
  for (const id of ids) {
    const n = heap[id];
    if (!isArray(n) || !boxes[id]) continue;
    n.items!.forEach((v, cell) => { if (v.kind === 'ref' && boxes[v.id]) links.push({ from: id, cell, to: v.id, ...atOf(v) }); });
  }

  // A row a variable also names: its own box points into its row of the grid, so the grid stays a grid and the second
  // name is still on screen.
  for (const [rowId, a] of matAlias) if (boxes[rowId] && boxes[a.outer]) links.push({ from: rowId, to: a.outer, row: a.row });

  // The value band is as wide as the boxes it holds at this step (never wider than the heap content).
  if (values.length) width = Math.max(width, GEOM.pad * 2 + Math.min(values.length, VALUE.cols) * (VALUE.w + VALUE.gap) - VALUE.gap);
  const tags: Record<string, string[]> = {}, nulls: string[] = [];
  for (const f of event.frames) for (const [name, v] of Object.entries(f.locals)) {
    const label = f.depth === 0 ? name : `${f.function}:${name}`;
    const col = v.kind === 'ref' ? gs.collapsed.get(v.id) : undefined;
    if (col && boxes[col.owner]) (tags[col.owner] ??= []).push(`${label} (${col.field} list)`);
    else if (v.kind === 'ref' && boxes[v.id] && v.cell === undefined) (tags[v.id] ??= []).push(label);   // a pointer into one cell draws its arrow to that cell instead
    else if (v.kind === 'scalar' && v.value === null && !nulls.includes(label)) nulls.push(label);
  }
  for (const l of links) if (vertexSet.has(l.to) && !vertexSet.has(l.from)) { const d = pointerToVertex(l, boxes); if (d) l.d = d; }   // M6: clean curves into vertices
  // route=false: layout state only, arrows get routed when the scene is shown
  const routed = route ? routeLinks(links.filter((l) => !l.d && !l.at), boxes, width, tags) : { maxX: 0, maxY: 0, needs: new Map<number, number>() };
  if (!extra && routed.needs.size) return buildScene(event, state, routed.needs);   // lay out again with room for the channels
  width = Math.max(width, routed.maxX);
  const undrawn: { id: string; type: string }[] = []; // every captured object now has a box
  const adjGroups: AdjGroup[] = adjSpecs.map((a) => ({ outer: a.outer, label: `${adjNames(adjNameOf.get(a.outer) ?? []).join(', ') || a.outer} (${heap[a.outer].type})`,
    vertices: a.lists.map((_, i) => `${a.outer}#${i + a.base}`), base: a.base, labels: a.labels }));
  // Tall enough for the arrows as well as the boxes: a curve that runs under a row used to be drawn outside the SVG and clipped.
  return { lanes, boxes, links: graphLinks.length ? [...links, ...graphLinks] : links, tags, values, nulls, cards: [...cardIds, ...gs.vertices], graph: gs,
    adjGroups, ambiguous, undrawn, width, height: Math.max(totalH + 40, routed.maxY + 24) };   // room for same-row arrows that drop under the row
}

// All scenes for a trace, built once in order so lane choices carry forward. Stepping backward just indexes this array.
// Types that are graph vertices in at least one event of the trace. Scanned once per trace, so the drawing of a type never flips because its lists are empty at the start.
export function graphTypesOf(trace: Trace): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const e of trace.events) {
    const gs = graphSpec(e);
    for (const [t, f] of gs.edgeFields) { const cur = out.get(t) ?? []; for (const x of f) if (!cur.includes(x)) cur.push(x); out.set(t, cur); }
  }
  return out;
}
export function buildScenes(trace: Trace, graphAs?: ReadonlySet<string>): Scene[] {
  const state = newLayoutState(); state.graphTypes = graphTypesOf(trace); state.adjOf = adjacencyOf(trace); state.matOf = matrixOf(trace);
  state.graphAs = graphAs; state.valueRows = valueRowsOf(trace);
  return trace.events.map((e) => buildScene(e, state));
}

// Same scenes as buildScenes, built on demand. Lane state is sequential, so get(i) builds any scenes
// before i that are missing, in order, with the same function: the result is identical to buildScenes.
// Layout only: it never reads or changes validated trace data.
export interface SceneCache { get(i: number): Scene; step(max: number, ms?: number): boolean; built(): number }
export function sceneCache(trace: Trace, graphAs?: ReadonlySet<string>): SceneCache {
  const state = newLayoutState(), scenes: Scene[] = [], snaps: LayoutState[] = [], shown = new Map<number, Scene>();
  state.graphAs = graphAs;   // fixed for the life of the cache: a change makes a new cache (see Replay)
  const clone = cloneLayoutState;
  // Scenes are laid out in order so lane choices carry forward, but arrow routing (the costly part) is done only for a scene that is asked for, from the lane state just before it.
  const upTo = (i: number) => {
    while (scenes.length <= i && scenes.length < trace.events.length) {
      state.graphTypes ??= graphTypesOf(trace); state.adjOf ??= adjacencyOf(trace); state.matOf ??= matrixOf(trace); state.valueRows ??= valueRowsOf(trace);
      snaps.push(clone(state)); scenes.push(buildScene(trace.events[scenes.length], state, undefined, false));
    }
  };
  return {
    get(i) {
      upTo(i);
      if (!snaps[i]) return scenes[i];   // out of range: same as before
      let s = shown.get(i);
      if (!s) { s = buildScene(trace.events[i], clone(snaps[i])); if (shown.size >= 64) shown.delete(shown.keys().next().value!); shown.set(i, s); }
      return s;
    },
    // One slice: at most `max` scenes and at most ~`ms` milliseconds, so big scenes never hold the page for long. True when everything is built.
    step(max, ms = 8) {
      const t0 = performance.now();
      for (let k = 0; k < max && scenes.length < trace.events.length && (k === 0 || performance.now() - t0 < ms); k++) upTo(scenes.length);
      return scenes.length >= trace.events.length;
    },
    built: () => scenes.length,
  };
}

// Short text for a value inside a box.
// `nullWord` is the language's word for null ('None' or 'null'); it also picks True/False or true/false.
export function fmt(v: Value, max = 9, nullWord = 'None'): string {
  const clip = (s: string) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
  switch (v.kind) {
    case 'scalar': return v.value === null ? nullWord : typeof v.value === 'boolean' ? (nullWord === 'None' ? (v.value ? 'True' : 'False') : String(v.value))
      : typeof v.value === 'string' ? clip(JSON.stringify(v.value)) : clip(String(v.value));
    case 'ref': return `→ ${v.id}`;
    case 'opaque': return v.type.startsWith('uninitialised ') ? 'uninit' : clip(v.type);
    case 'truncated': return '…';
  }
}

// What a list node shows: one main value and up to a few smaller "name: value" lines. The link field is the arrow.
export function nodeDisplay(node: HeapNode, linkField: string | undefined, nullWord = 'None') {
  const entries = Object.entries(node.fields ?? {}).filter(([k]) => k !== linkField);
  const mainIndex = Math.max(0, entries.findIndex(([k, v]) => ['value', 'val', 'data', 'key'].includes(k) && v.kind === 'scalar'));
  const main = entries[mainIndex], rest = entries.filter((_, i) => i !== mainIndex);
  return { main: main ? fmt(main[1], 9, nullWord) : '', rest: rest.slice(0, 2).map(([k, v]) => `${k}: ${fmt(v, 7, nullWord)}`) };
}

// Cell index in an array box to the x centre of that cell.
export const cellCentre = (cell: number) => cell * GEOM.cell + GEOM.cell / 2;
// Where an arrow leaves a cell strip for one cell, in box coordinates. A stack is a vertical column
// (cell 0 at the bottom), so its arrows leave from the right edge at that cell's height.
// The top centre of one cell (the side of a stack's cell), where a pointer into the array lands.
export const cellTop = (b: { w: number; h: number; stack?: boolean }, cell: number): { x: number; y: number } =>
  b.stack ? { x: b.w, y: b.h - cell * GEOM.cell - GEOM.cell / 2 } : { x: cellCentre(cell), y: 0 };
const cellAnchor = (b: { w: number; h: number; stack?: boolean }, cell: number, below = 0): { x: number; y: number } =>
  b.stack ? { x: b.w, y: b.h - cell * GEOM.cell - GEOM.cell / 2 } : { x: cellCentre(cell), y: b.h + below };

// SVG path for one arrow, in the coordinate space of its source box (so the arrow travels with its source).
export function linkPath(link: Link, boxes: Record<string, Box>): string | null {
  if (link.d) return link.d;
  const routed = routeOf.get(link);
  if (routed) return routed;
  return basePath(link, boxes);
}
function basePath(link: Link, boxes: Record<string, Box>): string | null {
  const a = boxes[link.from], b = boxes[link.to];
  if (!a || !b) return null;
  if (link.at) {                                   // into one cell: out of the source, down onto the top of that cell
    const dx = b.x - a.x, dy = b.y - a.y;
    const sx = link.port ? link.port.x : a.kind === 'array' ? cellAnchor(a, link.cell ?? 0).x : a.w - POCKET, sy = link.port ? link.port.y : cellAnchor(a, link.cell ?? 0).y;
    const tx = dx + link.at.x;
    if (!b.stack && dy + b.h < sy) {                 // the array is above the source: come up into the cell's bottom edge
      const ty = dy + b.h + 2;
      return `M ${sx} ${sy} C ${sx + 40} ${sy}, ${tx} ${ty + 50}, ${tx} ${ty}`;
    }
    const ty = dy + link.at.y - 2;
    return `M ${sx} ${sy} C ${sx + 40} ${sy}, ${tx} ${ty - 50}, ${tx} ${ty}`;
  }
  if (a.kind === 'card' || b.kind === 'card' || link.port) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const sx = link.port ? link.port.x : a.kind === 'array' ? cellAnchor(a, link.cell ?? 0).x + (a.stack ? 0 : 14) : a.w - POCKET, sy = link.port ? link.port.y : cellAnchor(a, link.cell ?? 0).y;
    if (link.from === link.to) return `M ${sx} ${sy} C ${sx + 40} ${sy - 10}, ${sx + 40} ${sy + 20}, ${sx + 2} ${sy + 4}`;
    const tx = a.kind === 'card' && a.rec && b.rec && dy > a.h ? dx + b.w - 16 : dx + b.w / 2, ty = dy - 3;
    const right = (a.kind === 'card' || a.kind === 'node') && link.port && dx > a.w; // target is clear of the card on the right: go side to side
    const skipsOver = right && dy === 0 && dx > a.w + GEOM.gap + 1;    // same row, other nodes sit between: a straight arrow would pass behind them
    if (skipsOver) {                                                   // go under the row and come up into the target's bottom edge
      const bottom = dy + b.h - 2, low = Math.max(a.h, b.h) + 30, ex = dx + b.w - 12;   // runs below the ID labels, rises into the target's bottom edge at its right end (clear of the label)
      return `M ${sx} ${sy} C ${sx} ${sy + low}, ${ex} ${dy + low}, ${ex} ${bottom}`;
    }
    // pointer to an array above: come in from its right end, not through its cells
    if (link.port && b.kind === 'array' && dy < 0) return `M ${sx} ${sy} C ${a.w + 40} ${sy}, ${dx + b.w + 50} ${dy + b.h / 2}, ${dx + b.w + 1} ${dy + b.h / 2}`;
    // Tree edge: out of the pointer compartment, down into the child's top edge. The curve leans towards the child
    // instead of always bowing right, so a node's left and right edges no longer cross each other.
    if (a.kind === 'card' && a.rec && b.rec && dy > a.h) return `M ${sx} ${sy} C ${sx + (tx - sx) * 0.3} ${sy + (ty - sy) * 0.4}, ${tx} ${ty - 40}, ${tx} ${dy - 1}`;
    if (right) return `M ${sx} ${sy} C ${sx + 40} ${sy}, ${dx - 40} ${dy + b.h / 2}, ${dx - 3} ${dy + b.h / 2}`;
    return `M ${sx} ${sy} C ${sx + 50} ${sy + 20}, ${tx} ${ty - 60}, ${tx} ${ty}`;
  }
  const dx = b.x - a.x, dy = b.y - a.y;
  const start = a.kind === 'node' ? { x: a.w - POCKET, y: (a.mainH ?? a.h) / 2 + 4 } : cellAnchor(a, link.cell ?? 0, 20);
  // Straight arrow: next node sits directly to the right in the same row.
  if (a.kind === 'node' && b.kind === 'node' && dy === 0 && dx === a.w + GEOM.gap) return `M ${start.x} ${start.y} L ${dx - 2} ${start.y}`;
  const below = a.kind === 'node' ? { x: a.w - POCKET, y: a.h } : start;
  const tx = b.kind === 'node' ? dx + b.w / 2 : dx + GEOM.cell / 2;
  if (dy > 0) {
    // Target row is lower: enter from the top. If rows sit in between, bow out to the right of them so the arrow does not cross them.
    const between = Object.values(boxes).filter((o) => o.y > a.y && o.y < b.y);
    const reach = Math.max(0, ...between.map((o) => o.x + o.w - a.x)), out = reach > 0 ? Math.max(below.x, tx, (reach + 24 - 0.25 * below.x) / 0.75) : 0;
    if (out > 0) return `M ${below.x} ${below.y} C ${out} ${below.y + 30}, ${out} ${dy - 34}, ${tx} ${dy - 3}`;
    return `M ${below.x} ${below.y} C ${below.x} ${below.y + 30}, ${tx} ${dy - 34}, ${tx} ${dy - 3}`;
  }
  const ty = dy + b.h + 3, bend = 40; // same row or higher: loop under and come up into the target's bottom edge
  return `M ${below.x} ${below.y} C ${below.x} ${below.y + bend}, ${tx} ${ty + bend}, ${tx} ${ty}`;
}

// Heap ids whose own data differs from the previous snapshot, plus ids that are new. Used for highlighting only.
export function changedBetween(prev: TraceEvent | undefined, cur: TraceEvent): { changed: Set<string>; added: Set<string> } {
  const changed = new Set<string>(), added = new Set<string>();
  if (!prev) return { changed, added };
  for (const [id, node] of Object.entries(cur.heap)) {
    const before = prev.heap[id];
    if (!before) added.add(id);
    else if (JSON.stringify(before) !== JSON.stringify(node)) changed.add(id);
  }
  return { changed, added };
}

// ---- Access marks -------------------------------------------------------------------------------------------------
// A step can say which element its line touched: `accesses` on the event, written by the tracer as {id, mode, cell|key}.
// Only a cell of a drawn array family is ringed here; a dict key, an object field or a graph vertex is kept for the
// text summary and drawn in a later slice.
export const ACCESS_RINGS = 2;   // more than two rings in one step reads as noise, not as information
// One ring: an array `cell`, a card `row` (a dict entry, or a field of an object drawn as a card), or a record (a list node
// or plain object drawn as a node): the whole node is ringed, `field` names the field touched last, for the words.
export interface AccessTarget { id: string; mode: AccessMode; exact: boolean; cell?: number; row?: number; field?: string }
const sameKey = (v: Value, key: AccessMark['key']) => v.kind === 'scalar' && v.value === key;   // strict: 1, '1' and true are three keys
export function accessTargets(scene: Scene, event: TraceEvent): AccessTarget[] {
  const marks = event.accesses ?? [];
  if (!marks.length) return [];
  const out: AccessTarget[] = [], mode = (m: AccessMark) => ({ mode: m.mode, exact: m.exact !== false });
  for (const m of marks) {
    const box = scene.boxes[m.id], node = event.heap[m.id];
    // A row of a matrix has no box of its own: its cell is a cell of the grid (Structures.tsx reads the ring by row id).
    if (!box && node && m.cell !== undefined && Object.values(scene.boxes).some((b) => b.matrix?.rows.includes(m.id))) {
      if (m.cell >= 0 && m.cell < (node.items?.length ?? 0)) out.push({ id: m.id, cell: m.cell, ...mode(m) });
      continue;
    }
    if (!box || !node) continue;                                          // not drawn this step: nothing to point at
    if (box.kind === 'array') {
      if (m.cell === undefined) continue;
      const cells = Math.max(1, node.items?.length ?? 0);
      if (m.cell < 0 || m.cell >= cells) continue;                        // the recording cut that cell off
      out.push({ id: m.id, cell: m.cell, ...mode(m) });
    } else if (box.kind === 'node' || (box.kind === 'card' && box.rec)) {   // a list node or a plain object drawn as a record
      if (m.field !== undefined && node.fields && m.field in node.fields) out.push({ id: m.id, field: m.field, ...mode(m) });
    } else if (box.kind === 'card' && !box.vertex) {
      const rows = cardRows(node);
      let row = -1;
      if (m.field !== undefined) row = Object.keys(node.fields ?? {}).indexOf(m.field);
      else if (m.key !== undefined) {
        const at = (node.entries ?? []).findIndex(([k]) => sameKey(k, m.key));
        row = at < 0 ? -1 : Object.keys(node.fields ?? {}).length + (node.items?.length ?? 0) + at;
      }
      if (row >= 0 && row < rows.length) out.push({ id: m.id, row, ...mode(m) });
    }
  }
  // A node is one ring however many of its fields the line touched: its modes merge (a read and a write is a read-write,
  // so the thick ring and the arrow-in stay honest). Cells and rows are separate places: the last touch of one wins it.
  const mergeMode = (a: AccessMode, b: AccessMode): AccessMode => (a === b ? a : 'readwrite');
  const seen = new Map<string, AccessTarget>(), order: string[] = [];
  for (const t of out) {
    const key = t.field !== undefined ? `${t.id}:node` : `${t.id}:${t.cell ?? ''}:${t.row ?? ''}`, before = seen.get(key);
    if (before) order.splice(order.indexOf(key), 1);
    seen.set(key, before && t.field !== undefined ? { ...t, mode: mergeMode(before.mode, t.mode), exact: before.exact && t.exact } : t);
    order.push(key);
  }
  return order.map((k) => seen.get(k)!).slice(-ACCESS_RINGS);                             // the most recent rings survive the cap
}

// The step's accesses in words, for the lane summary and the tooltips: "(reading cell 2)", "(writing key 'a')",
// "(reading field next)". Every mark is listed, drawn or not: the ring cap and a not-yet-existing key never hide one.
const keyWord = (k: AccessMark['key']) => (typeof k === 'string' ? `'${k}'` : k === null ? 'None' : k === true ? 'True' : k === false ? 'False' : String(k));
export function accessClause(lane: { ids: string[] }, event: TraceEvent): string {
  const marks = (event.accesses ?? []).filter((m) => lane.ids.includes(m.id) && (m.cell !== undefined || m.key !== undefined || m.field !== undefined));
  if (!marks.length) return '';
  const word = (m: AccessMark) => (m.mode === 'read' ? 'reading' : m.mode === 'write' ? 'writing' : 'reading and writing');
  const noun = (m: AccessMark) => (m.cell !== undefined ? 'cell' : m.field !== undefined ? 'field' : 'key');
  const what = (m: AccessMark) => (m.cell !== undefined ? String(m.cell) : m.field !== undefined ? m.field : keyWord(m.key));
  const groups = new Map<string, string[]>();
  for (const m of marks) { const g = `${word(m)} ${noun(m)}`; groups.set(g, [...(groups.get(g) ?? []), what(m)]); }
  return ` (${[...groups].map(([g, things]) => {
    const [w, n] = [g.slice(0, g.lastIndexOf(' ')), g.slice(g.lastIndexOf(' ') + 1)];
    return `${w} ${things.length > 1 ? `${n}s` : n} ${things.join(', ')}`;
  }).join('; ')})`;
}

// What the step touched in a grid, in grid terms: a row of the outer array is "row 1", a cell of a row "[1][2]".
export function matrixAccessClause(outer: string, rows: readonly string[], event: TraceEvent): string {
  const word = (m: AccessMark) => (m.mode === 'read' ? 'reading' : m.mode === 'write' ? 'writing' : 'reading and writing');
  const groups = new Map<string, string[]>();
  for (const m of event.accesses ?? []) {
    if (m.cell === undefined) continue;
    const r = rows.indexOf(m.id), what = m.id === outer ? `row ${m.cell}` : r >= 0 ? `[${r}][${m.cell}]` : null;
    if (what) groups.set(word(m), [...(groups.get(word(m)) ?? []), what]);
  }
  return groups.size ? ` (${[...groups].map(([w, things]) => `${w} ${things.join(', ')}`).join('; ')})` : '';
}

// Plain-text version of each lane, for screen readers and for tests: "3 → 2 → 1 → None".
export function laneSummary(lane: SceneLane, event: TraceEvent, scene: Scene, nullWord = 'None'): string {
  const heap = event.heap, tag = (id: string) => (scene.tags[id]?.length ? ` (${scene.tags[id].join(', ')})` : '');
  const mat = lane.kind === 'array' ? scene.boxes[lane.ids[0]]?.matrix : undefined;
  if (mat) {
    const n = heap[lane.ids[0]], rows = mat.rows.map((r) => `[${(heap[r].items ?? []).map((v) => fmt(v, 12, nullWord)).join(', ')}]`);
    return `${n.type} ${lane.ids[0]}${tag(lane.ids[0])}: ${mat.rows.length} × ${mat.cols} grid, rows ${rows.join(' ')}${matrixAccessClause(lane.ids[0], mat.rows, event)}`;
  }
  if (lane.kind === 'array') {
    const n = heap[lane.ids[0]], om = arrayOmitted(n);
    const body = `[${(n.items ?? []).map((v) => fmt(v, 12, nullWord)).join(', ')}${om ? `, … ${om} more omitted` : ''}]`;
    // Variables that point at one cell of this array (C++ int* p = &a[3]): "p at cell 3".
    const into = event.frames.flatMap((f) => Object.entries(f.locals).filter(([, v]) => v.kind === 'ref' && v.id === lane.ids[0] && v.cell !== undefined)
      .map(([k, v]) => `${f.depth === 0 ? k : `${f.function}:${k}`} at cell ${(v as { cell: number }).cell}`));
    const clause = (into.length ? ` (${into.join(', ')})` : '') + accessClause(lane, event);
    if (STACK_TYPES.includes(n.type)) return `${n.type} ${lane.ids[0]}${tag(lane.ids[0])}: ${body} (bottom to top)${clause}`;
    if (QUEUE_TYPES.includes(n.type)) return `${n.type} ${lane.ids[0]}${tag(lane.ids[0])}: ${body} (front to back)${clause}`;
    return `${n.type} ${lane.ids[0]}${tag(lane.ids[0])}: ${body}${clause}`;
  }
  const linkField = linkFieldsByType(heap).get(lane.type);
  const parts = lane.ids.map((id) => `${nodeDisplay(heap[id], linkField, nullWord).main}${tag(id)}`);
  const end = lane.end === 'null' ? nullWord : lane.end === 'cycle' ? `back to ${nodeDisplay(heap[lane.endTo!], linkField, nullWord).main}` : lane.end === 'join' ? `joins ${lane.endTo}` : 'end';
  return `${lane.type} list ${lane.ids[0]}: ${[...parts, end].join(' → ')}${accessClause(lane, event)}`;
}

// ---- Arrow routing -------------------------------------------------------------------------------------------------
// The default curve for a link is cheap but knows nothing about other boxes. After layout, any arrow whose curve would run
// through a box that is neither its source nor its target is re-routed through a free channel: out of the source into the
// gap under its row, along the gap to a vertical gutter right of every box, up or down the gutter, then into the target.
// Each re-routed arrow gets its own gutter column and gap height, ordered so they do not cross each other where avoidable.
const routeOf = new WeakMap<Link, string>();
type Pt = { x: number; y: number };
function sampleBase(d: string, a: Box): Pt[] {   // points of a single-cubic or line path, in absolute scene coordinates
  const n = (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number), pts: Pt[] = [];
  if (d.includes('C') && n.length >= 8) {
    const [x0, y0, x1, y1, x2, y2, x3, y3] = n;
    for (let i = 0; i <= 40; i++) {
      const t = i / 40, u = 1 - t;
      pts.push({ x: a.x + u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
                 y: a.y + u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3 });
    }
  } else if (n.length >= 4) { pts.push({ x: a.x + n[0], y: a.y + n[1] }, { x: a.x + n[2], y: a.y + n[3] }); }
  return pts;
}
const inside = (p: Pt, o: Box, m = 2) => p.x > o.x + m && p.x < o.x + o.w - m && p.y > o.y + m && p.y < o.y + o.h - m;
function polyHits(pts: Pt[], boxes: Box[], skip: Set<string>): number {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const p of pts) { if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y; }
  let hits = 0;
  for (const o of boxes) {
    if (o.x > x1 || o.x + o.w < x0 || o.y > y1 || o.y + o.h < y0 || skip.has(o.id)) continue;   // box outside the curve's bounding box
    if (pts.some((p) => inside(p, o))) hits++;
  }
  return hits;
}
function rounded(pts: Pt[], a: Box, r = 7): string {   // polyline with rounded corners, in the source box's coordinates
  const P = pts.map((p) => ({ x: p.x - a.x, y: p.y - a.y }));
  let d = `M ${P[0].x} ${P[0].y}`;
  for (let i = 1; i < P.length - 1; i++) {
    const p0 = P[i - 1], p1 = P[i], p2 = P[i + 1];
    const l1 = Math.hypot(p1.x - p0.x, p1.y - p0.y), l2 = Math.hypot(p2.x - p1.x, p2.y - p1.y), rr = Math.min(r, l1 / 2, l2 / 2);
    if (rr < 0.5) { d += ` L ${p1.x} ${p1.y}`; continue; }
    d += ` L ${p1.x + (p0.x - p1.x) / l1 * rr} ${p1.y + (p0.y - p1.y) / l1 * rr} Q ${p1.x} ${p1.y} ${p1.x + (p2.x - p1.x) / l2 * rr} ${p1.y + (p2.y - p1.y) / l2 * rr}`;
  }
  const e = P[P.length - 1]; return d + ` L ${e.x} ${e.y}`;
}
// Returns the right-most x the routed arrows need, so the caller can widen the scene.
// Text that sits outside a box: the variable-name pill above it and the id caption / cell numbers under it.
export type Label = Box & { owner: string };
export function labelRects(boxes: Record<string, Box>, tags: Record<string, string[]>): Label[] {
  const out: Label[] = [];
  for (const b of Object.values(boxes)) {
    out.push({ ...b, owner: b.id, id: `${b.id}:id`, kind: 'card', y: b.y + b.h, h: 20, w: b.kind === 'array' ? b.w : b.rec ? 150 : 44, rec: undefined, mainH: undefined });
    const t = tags[b.id];
    if (t?.length) out.push({ ...b, owner: b.id, id: `${b.id}:tag`, kind: 'card', y: b.y - 30, h: 26, w: Math.min(t.join(', ').length, 16) * 6.6 + 16, rec: undefined, mainH: undefined });
  }
  return out;
}
const segHits = (pts: Pt[], rects: Label[], skip: (r: Label) => boolean): boolean => {   // axis-aligned or diagonal segments against caption rectangles
  for (let i = 1; i < pts.length; i++) {
    const x0 = Math.min(pts[i].x, pts[i - 1].x), x1 = Math.max(pts[i].x, pts[i - 1].x), y0 = Math.min(pts[i].y, pts[i - 1].y), y1 = Math.max(pts[i].y, pts[i - 1].y);
    for (const r of rects) {
      if (r.x > x1 || r.x + r.w < x0 || r.y > y1 || r.y + r.h < y0 || skip(r)) continue;
      const n = Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 3);
      for (let k = 0; k <= n; k++) {
        const q = { x: pts[i - 1].x + (pts[i].x - pts[i - 1].x) * k / Math.max(1, n), y: pts[i - 1].y + (pts[i].y - pts[i - 1].y) * k / Math.max(1, n) };
        if (inside(q, r, 0)) return true;
      }
    }
  }
  return false;
};
// Routing depends only on box geometry, the link list and the name pills, and most steps change none of them, so the last results are kept.
const routeCache = new Map<string, { paths: (string | undefined)[]; maxX: number; maxY: number; needs: Map<number, number> }>();
export function routeLinks(links: Link[], boxes: Record<string, Box>, sceneW: number, tags: Record<string, string[]> = {}): { maxX: number; maxY: number; needs: Map<number, number> } {
  let sig = `${Math.round(sceneW)}|`;
  for (const b of Object.values(boxes)) sig += `${b.id},${b.kind[0]},${Math.round(b.x)},${Math.round(b.y)},${b.w},${b.h},${b.lane}${b.rec ? 'r' : ''};`;
  for (const l of links) sig += `${l.from}.${l.cell ?? ''}.${l.to}.${l.port ? `${l.port.x},${l.port.y}` : ''};`;
  for (const k of Object.keys(tags)) sig += `${k}=${tags[k].join(',').length}|`;
  const hit = routeCache.get(sig);
  if (hit) { links.forEach((l, i) => { const d = hit.paths[i]; if (d) routeOf.set(l, d); }); return { maxX: hit.maxX, maxY: hit.maxY, needs: hit.needs }; }
  const out = routeLinksCompute(links, boxes, sceneW, tags);
  if (routeCache.size >= 24) routeCache.delete(routeCache.keys().next().value!);
  routeCache.set(sig, { paths: links.map((l) => routeOf.get(l)), maxX: out.maxX, maxY: out.maxY, needs: out.needs });
  return out;
}
// Three or more arrows leaving one card or node for different targets: one spine out of the source, then each branch
// runs down the spine to the free gap just above its target's row, across that gap, and into the target's top edge.
// Branches to one row share that gap line, so a fan reads as one trunk with short branches instead of crossing curves.
function trunkPaths(fan: { link: Link; a: Box; b: Box; port: Pt }[], boxes: Record<string, Box>, labels: Label[]): Map<Link, string> | null {
  const a = fan[0].a, all = Object.values(boxes), items = fan.slice().sort((p, q) => p.b.y - q.b.y || p.b.x - q.b.x), out = new Map<Link, string>();
  const exitX = a.x + a.w + 8;
  for (const { link, b, port } of items) {
    if (b.y < a.y + a.h + 10) return null;     // a target beside or above the source keeps its ordinary curve
    const start = { x: a.x + port.x, y: a.y + port.y }, gy = b.y - 12, tx = b.x + b.w - 10;
    const pts: Pt[] = [start, { x: exitX, y: start.y }, { x: exitX, y: gy }, { x: tx, y: gy }, { x: tx, y: b.y - 3 }];
    if (polyHits(densify(pts), all, new Set([a.id, b.id])) || segHits(pts, labels, (l) => l.owner === a.id || l.owner === b.id)) return null;
    out.set(link, rounded(pts, a));
  }
  return out.size === items.length ? out : null;
}
function routeLinksCompute(links: Link[], boxes: Record<string, Box>, sceneW: number, tags: Record<string, string[]>): { maxX: number; maxY: number; needs: Map<number, number> } {
  const all = Object.values(boxes), needs = new Map<number, number>();
  if (!all.length) return { maxX: 0, maxY: 0, needs };
  const maxRight = Math.max(sceneW - 28, ...all.map((o) => o.x + o.w));
  type R = { link: Link; a: Box; b: Box; start: Pt; base: string };
  const labels = labelRects(boxes, tags);
  const srcCount = new Map<string, number>(); for (const l of links) srcCount.set(l.from, (srcCount.get(l.from) ?? 0) + 1);
  // The scene must be tall enough for every path drawn here, not only for its boxes.
  let maxY = 0;
  const note = (pts: Pt[]) => { for (const p of pts) if (p.y > maxY) maxY = p.y; };
  // A fan of three or more arrows out of one card or node becomes one trunk with short branches: the branch spine runs
  // down the free gap right of the source, and each branch turns off at the gap above its target's row.
  const fanBy = new Map<string, { link: Link; a: Box; b: Box; port: Pt }[]>();
  for (const link of links) {
    const a = boxes[link.from], b = boxes[link.to]; if (!a || !b || a === b || !link.port) continue;
    (fanBy.get(a.id) ?? fanBy.set(a.id, []).get(a.id)!).push({ link, a, b, port: link.port });
  }
  const trunked = new Set<Link>();
  for (const fan of fanBy.values()) {
    if (fan.length < 3 || new Set(fan.map((x) => x.b.id)).size < 3) continue;
    const paths = trunkPaths(fan, boxes, labels);
    if (!paths) continue;
    for (const [l, d] of paths) {
      routeOf.set(l, d); trunked.add(l); const p = fan.find((x) => x.link === l)!;
      note([{ x: p.a.x + p.port.x, y: p.a.y + p.port.y }, { x: p.b.x + p.b.w - 10, y: p.b.y - 3 }]);
    }
  }
  const bad: R[] = [], good: { link: Link; a: Box; pts: Pt[] }[] = [];
  for (const link of links) {
    const a = boxes[link.from], b = boxes[link.to];
    if (!a || !b || a === b) continue;
    if (trunked.has(link)) continue;
    const base = basePath(link, boxes);
    if (!base) continue;
    const pts = sampleBase(base, a);
    const fromArrayCell = a.kind === 'array' && !link.port;   // these leave the bottom edge, so a path that re-enters its own source is a fault too
    const m = base.match(/^M\s+(-?[\d.]+)\s+(-?[\d.]+)/)!;
    const r: R = { link, a, b, start: fromArrayCell
      ? { x: a.x + cellAnchor(a, link.cell ?? 0).x, y: a.y + cellAnchor(a, link.cell ?? 0, 20).y }
      : { x: a.x + Number(m[1]), y: a.y + Number(m[2]) }, base };
    let overCaption = false;
    if (pts.length) {
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const p of pts) { if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y; }
      for (const o of labels) {
        if (o.owner === a.id || o.owner === b.id || o.x > x1 || o.x + o.w < x0 || o.y > y1 || o.y + o.h < y0) continue;
        if (pts.some((p) => inside(p, o, 0))) { overCaption = true; break; }
      }
    }
    if (pts.length) note(pts);
    if (pts.length && (polyHits(pts, all, new Set(fromArrayCell ? [b.id] : [a.id, b.id])) > 0 || overCaption)) bad.push(r);
    else good.push({ link, a, pts: (srcCount.get(link.from) ?? 0) <= 8 ? densify(pts) : [] });
    (r as R & { pts?: Pt[] }).pts = pts;
  }
  // Two arrows that run side by side for a long way are as unreadable as one through a box: send the later one through its own channel.
  // Only small fans are checked (a 40-way fan from one array is spread by design and cannot all move into channels).
  const perSource = new Map<string, number>(); for (const g of good) perSource.set(g.a.id, (perSource.get(g.a.id) ?? 0) + 1);
  const small = (i: number) => (perSource.get(good[i].a.id) ?? 0) <= 8;
  const grid = new Map<string, { i: number; x: number; y: number }[]>(), CELL = 6;
  good.forEach((g, i) => {
    if (!small(i)) return;
    g.pts.forEach((p, k) => {
      if (k < 7 || k > g.pts.length - 8) return;
      const key = `${Math.floor(p.x / CELL)},${Math.floor(p.y / CELL)}`; (grid.get(key) ?? grid.set(key, []).get(key)!).push({ i, x: p.x, y: p.y });
    });
  });
  const moved = new Set<number>();
  good.forEach((g, i) => {
    if (moved.has(i) || !small(i)) return;
    const near = new Map<number, number>();
    g.pts.forEach((p, k) => { if (k < 7 || k > g.pts.length - 8) return; const cx = Math.floor(p.x / CELL), cy = Math.floor(p.y / CELL), seen = new Set<number>();
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (const q of grid.get(`${cx + dx},${cy + dy}`) ?? [])
        if (q.i > i && !moved.has(q.i) && !seen.has(q.i) && good[q.i].link.to !== g.link.to && Math.hypot(q.x - p.x, q.y - p.y) < 6) {
          seen.add(q.i); near.set(q.i, (near.get(q.i) ?? 0) + 1);
        } });
    for (const [j, c] of near) if (c >= 14) moved.add(j);   // 14 samples x 6px is about 80px side by side, closer than 6px
  });
  // One source with a side-by-side pair sends all its arrows through channels, so they stay in one consistent family.
  const movedSrc = new Set([...moved].map((j) => good[j].a.id));
  good.forEach((g, j) => { if (movedSrc.has(g.a.id)) moved.add(j); });
  for (const j of moved) {
    const g = good[j], a = g.a, link = g.link, b = boxes[link.to], fromArrayCell = a.kind === 'array' && !link.port,
      m = basePath(link, boxes)!.match(/^M\s+(-?[\d.]+)\s+(-?[\d.]+)/)!;
    bad.push({ link, a, b, start: fromArrayCell ? { x: a.x + cellCentre(link.cell ?? 0), y: a.y + a.h + 20 } : { x: a.x + Number(m[1]), y: a.y + Number(m[2]) }, base: '' }); }
  if (!bad.length) return { maxX: 0, maxY, needs };
  // Gutter columns: arrows going up are ordered so the one reaching highest sits outermost; arrows going down so the lowest does.
  const ty = (r: { b: Box }) => r.b.y + r.b.h / 2, up = (r: { a: Box; b: Box }) => r.b.y + r.b.h / 2 < r.a.y + r.a.h / 2;
  const ordered = [...bad.filter(up).sort((p, q) => ty(q) - ty(p) || p.start.x - q.start.x), ...bad.filter((r) => !up(r)).sort((p, q) => ty(p) - ty(q) || q.start.x - p.start.x)];
  const colStep = ordered.length > 60 ? 4 : ordered.length > 24 ? 6 : 8;
  const perRow = new Map<number, number>(), seenRow = new Map<number, number>(), laneOfRow = new Map<number, number>();
  // The channel runs under the whole row (the tallest box in it), not just under the source.
  const rowBottom = (a: Box) => Math.max(a.y + a.h, ...all.filter((o) => Math.abs(o.y - a.y) < 1).map((o) => o.y + o.h));
  for (const r of ordered) { const key = Math.round(rowBottom(r.a)); perRow.set(key, (perRow.get(key) ?? 0) + 1); laneOfRow.set(key, r.a.lane); }
  // Channels need 6px each so neighbouring runs stay distinct lines. The free band under a row is 18px; a row with more arrows than that is made taller on the second layout pass.
  for (const [key, n] of perRow) { const lane = laneOfRow.get(key)!, e = Math.max(0, n * 6 + 4 - 18); if (lane >= 0 && e > 0) needs.set(lane, Math.max(needs.get(lane) ?? 0, e)); }
  // Arrows leaving one node each get their own column in the gap beside it (lower ports closest), so the first vertical runs do not coincide.
  const stubIdx = new Map<Link, number>(), bySrc = new Map<string, R[]>();
  for (const r of ordered) if (r.link.port || r.a.kind !== 'array') (bySrc.get(r.a.id) ?? bySrc.set(r.a.id, []).get(r.a.id)!).push(r);
  for (const list of bySrc.values()) list.sort((p, q) => q.start.y - p.start.y).forEach((r, i) => stubIdx.set(r.link, Math.min(i, 6)));
  // Top-edge entries into one row: the target furthest left runs highest, so the others drop under its run without crossing it.
  const rowRightOf = (r: R) => all.some((o) => o.id !== r.b.id && o.id !== r.a.id && o.x >= r.b.x + r.b.w && o.y < r.b.y + r.b.h && o.y + o.h > r.b.y);
  const topRank = new Map<Link, number>(), topRows = new Map<number, R[]>();
  for (const r of ordered) if (rowRightOf(r)) (topRows.get(Math.round(r.b.y)) ?? topRows.set(Math.round(r.b.y), []).get(Math.round(r.b.y))!).push(r);
  for (const list of topRows.values()) list.sort((p, q) => q.b.x - p.b.x || p.start.x - q.start.x).forEach((r, i) => topRank.set(r.link, i));
  let maxX = maxRight;
  ordered.forEach((r, k) => {
    const gx = maxRight + 22 + k * colStep, key = Math.round(rowBottom(r.a)), n = perRow.get(key)!, j = seenRow.get(key) ?? 0; seenRow.set(key, j + 1);
    const band = 18 + (r.a.lane >= 0 ? Math.max(0, n * 6 + 4 - 18) : 0), step = Math.min(6, band / Math.max(1, n)), gy = rowBottom(r.a) + 26 + (up(r) ? n - 1 - j : j) * step;
    const pts: Pt[] = [r.start];
    const leavesSide = r.link.port || r.a.kind !== 'array';
    if (leavesSide) { const sx = r.a.x + r.a.w + 6 + (stubIdx.get(r.link) ?? 0) * 7; pts.push({ x: sx, y: r.start.y }, { x: sx, y: gy }); }
    else pts.push({ x: r.start.x, y: gy });
    pts.push({ x: gx, y: gy });
    const yMid = r.b.y + r.b.h / 2, rowRight = rowRightOf(r);
    if (!rowRight) pts.push({ x: gx, y: yMid }, { x: r.b.x + r.b.w + 2, y: yMid });   // free to the right of the target: enter its right edge
    else {   // boxes sit to its right: come down onto its top edge, along whichever height clears the name pills
      const ex = r.b.x + r.b.w - 10;
      let best: Pt[] | null = null;
      const rk = topRank.get(r.link) ?? 0;
      for (const off of [8 + rk * 7, 4 + rk * 7, 12 + rk * 7]) {
        const t = [...pts, { x: gx, y: r.b.y - off }, { x: ex, y: r.b.y - off }, { x: ex, y: r.b.y - 3 }];
        if (!segHits(t.slice(pts.length - 1), labels, (l) => l.id === `${r.b.id}:id` || l.id === `${r.a.id}:id`)) { best = t; break; }
      }
      pts.splice(0, pts.length, ...(best ?? [...pts, { x: gx, y: r.b.y - 8 - rk * 7 }, { x: ex, y: r.b.y - 8 - rk * 7 }, { x: ex, y: r.b.y - 3 }]));
    }
    routeOf.set(r.link, rounded(pts, r.a));
    note(pts);
    maxX = Math.max(maxX, gx);
  });
  return { maxX: maxX + 28, maxY, needs };
}
// Resample a polyline to roughly 6px steps.
function densify(pts: Pt[]): Pt[] {
  const out: Pt[] = [];
  for (let i = 1; i < pts.length; i++) {
    const n = Math.max(1, Math.ceil(Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y) / 6));
    for (let k = 0; k < n; k++) out.push({ x: pts[i - 1].x + (pts[i].x - pts[i - 1].x) * k / n, y: pts[i - 1].y + (pts[i].y - pts[i - 1].y) * k / n });
  }
  if (pts.length) out.push(pts[pts.length - 1]);
  return out;
                                              }
