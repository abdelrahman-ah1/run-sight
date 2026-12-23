// The structure view: draw what the pointers make, instead of one lane per captured object.
//
// Pure: no React, no DOM. One snapshot in, one Scene out (the same shape the memory view draws), or null when the
// pointers do not make a structure, in which case the canvas keeps the memory view it draws today.
//
// The pointer shape decides. Names are a secondary signal, used only where the shape leaves the question open, and every
// call records which signal decided it, so a wrong shape can be traced to a name instead of guessed at:
//   * two or more live pointer fields that reach this same type, forming a tree -> the shape decides.
//   * one live field, with a second declared pointer slot that is always null -> the names decide, because the shape
//     cannot tell a spine from a chain: left/right/child says a tree with one child, next/prev says a chain.
//   * a cycle that only exists because of a back pointer (parent, prev) -> the name says it points back, the field is
//     dropped, and the rest goes through the same tree test. A type with only back pointers live (a search parent chain)
//     is not a structure; a lone chain link (prev) is still a chain.
//   * a name that contradicts the shape (next and prev both live, a shared child under left/right) -> no structure, the
//     memory view stays. Names never decide alone and never override a shape that already answers the question.
// Nothing here reads or changes trace snapshots.
import type { HeapNode, TraceEvent, Value } from './types';
import { BACK_POINTERS, CARD } from './structures';
import type { Box, CardRow, Link, Scene } from './structures';

// One slot is one card plus the gap to the next; one row is the tallest card plus the gap under it.
// The cut is where a tree stops fitting on one screen and a half at 100% (about 8 rows of 150 units), not at the panel's
// own height: a five-node treap must never be cut, and the canvas scrolls for the rest.
export const SV = { slot: CARD.w + 40, rowGap: 56, pad: 28, maxRows: 8, minMembers: 3 };

// The identifier names, used only as evidence when the shape is ambiguous. Nothing here is required to be a name: code
// with meaningless field names still gets its tree, as long as the pointer shape says so.
export const NAMES = {
  tree: ['left', 'right', 'l', 'r', 'child', 'children', 'kid', 'kids'],
  chain: ['next', 'prev', 'succ', 'pred', 'link', 'tail', 'first'],
  back: [...BACK_POINTERS],
};
export const isTreeType = (t: string) => /tree|node|leaf/i.test(t) && !/list|chain|queue|stack/i.test(t);
export const isChainType = (t: string) => /list|chain|queue|stack/i.test(t);

// How one type's shape was decided, so a wrong call names the signal that made it.
export interface Decision { type: string; shape: 'tree' | 'chain' | 'none'; by: string; signals: string[] }

const isRec = (n: HeapNode) => !!n.fields && !n.opaque && !n.freed && !n.items && !n.entries;
const refId = (v: Value | undefined) => (v && v.kind === 'ref' ? v.id : null);
const isNull = (v: Value | undefined) => !!v && v.kind === 'scalar' && v.value === null;
// A field that holds a pointer now, or a null that could hold one later. Data fields (ints, strings) never qualify.
const pointerFields = (n: HeapNode) => Object.entries(n.fields ?? {}).filter(([, v]) => v.kind === 'ref' || isNull(v)).map(([k]) => k);
const round = (n: number) => Math.round(n * 10) / 10;

export interface StructureTree {
  type: string;
  ids: string[];                    // members, in the order the walk reached them
  roots: string[];                  // members no other member points at
  kids: Map<string, string[]>;      // child ids in field order (left before right)
  parentOf: Map<string, string>;
  fieldOf: Map<string, string>;     // the field on the parent that names this child
  ptrFields: string[];              // the type's pointer field names, in field order
  decision: Decision;
}

// Heap ids a variable in any frame points at: a structure has to be reachable from the program, not only from other objects.
export function namedRefs(event: TraceEvent): Set<string> {
  const out = new Set<string>();
  for (const f of event.frames) for (const v of Object.values(f.locals)) { const id = refId(v); if (id) out.add(id); }
  return out;
}

// Every type's decision for one snapshot, and the tree it builds if any. The largest tree wins when a program has more
// than one; the decisions of the types that lost are kept so the log names a signal for each.
export function structureDecision(event: TraceEvent): { spec: StructureTree | null; decisions: Decision[] } {
  const heap = event.heap, named = namedRefs(event), byType = new Map<string, string[]>();
  for (const [id, n] of Object.entries(heap)) if (isRec(n)) (byType.get(n.type) ?? byType.set(n.type, []).get(n.type)!).push(id);
  const decisions: Decision[] = [];
  let best: StructureTree | null = null;
  for (const [type, ids] of byType) {
    const inType = new Set(ids), declared: string[] = [];
    for (const id of ids) for (const k of pointerFields(heap[id])) if (!declared.includes(k)) declared.push(k);
    const live = declared.filter((k) => ids.some((id) => { const t = refId(heap[id].fields?.[k]); return t !== null && inType.has(t); }));
    const dead = declared.filter((k) => !live.includes(k));
    if (!live.length) continue;                                       // nothing of its own type: not a structure
    const decide = (shape: Decision['shape'], by: string, signals: string[]) => { decisions.push({ type, shape, by, signals }); };
    // A back pointer makes a tree look cyclic. It is dropped only when another live field remains, and only because its
    // name says it points the other way: the shape alone cannot know which of two fields is the parent.
    const fwd = live.filter((k) => !NAMES.back.includes(k)), back = live.filter((k) => NAMES.back.includes(k));
    const edgeFields = fwd;
    const signals = [`type:${type}`, `fields:${edgeFields.join('+')}`, ...(back.length ? [`back:${back.join('+')}`] : []), ...(dead.length ? [`null:${dead.join('+')}`] : [])];
    // A shape that branches but is really a two-way chain: next and prev both live. Checked before a back pointer is
    // dropped, because prev is exactly the field that would be dropped.
    if (live.length >= 2 && live.every((k) => NAMES.chain.includes(k))) { decide('chain', 'name:chain-pair', signals); continue; }
    // Only back pointers are live. A lone chain link (prev) still draws a chain; a parent chain (Dijkstra) is not a tree:
    // those links describe how a search reached a node, not the structure's child edges.
    if (!edgeFields.length) {
      if (live.every((k) => NAMES.chain.includes(k))) decide('chain', `name:field:${live[0]}`, signals);
      else decide('none', `back:${back.join('+')}`, signals);
      continue;
    }
    let by = edgeFields.length >= 2 ? 'shape' : '';
    if (!by) {
      // One live field: the shape cannot tell a spine from a chain. Names may answer, and only when the type declares a
      // second pointer slot that could have held a child (otherwise a lone `left` is still a chain, not a tree).
      const k = edgeFields[0];
      const named = NAMES.tree.includes(k) ? `field:${k}` : isTreeType(type) ? `type:${type}` : '';
      if (named && declared.length >= 2 && !NAMES.chain.includes(k)) by = `name:${named}`;
      else if (NAMES.chain.includes(k) || isChainType(type)) { decide('chain', `name:${NAMES.chain.includes(k) ? `field:${k}` : `type:${type}`}`, signals); continue; }
      else { decide('none', 'shape:single-field', signals); continue; }
    }
    // parent of each object inside the type (first field wins, field order is the program's own order)
    const parent = new Map<string, string>();
    for (const id of ids) for (const k of edgeFields) { const t = refId(heap[id].fields?.[k]); if (t !== null && inType.has(t) && !parent.has(t)) parent.set(t, id); }
    // Roots are the topmost objects of the type: the ones a variable names and no object points at. A variable may name a
    // node deep inside the structure (a function working on a subtree), so a named node with a parent climbs to its top.
    const top = (id: string): string => { let cur = id, guard = 0; while (parent.has(cur) && guard++ < 64) cur = parent.get(cur)!; return cur; };
    const named_ = ids.filter((id) => named.has(id));
    if (!named_.length) { decide('none', 'shape:unnamed', signals); continue; }   // no variable reaches it: memory view
    const roots = [...new Set(named_.map(top))];
    const kids = new Map<string, string[]>(), parentOf = new Map<string, string>(), fieldOf = new Map<string, string>();
    const order: string[] = [], seen = new Set<string>(roots), q = [...roots];
    let shared = false;
    while (q.length) {
      const id = q.shift()!;
      order.push(id);
      const cs: string[] = [];
      for (const k of edgeFields) {
        const t = refId(heap[id].fields?.[k]);
        if (t === null || !inType.has(t)) continue;
        if (seen.has(t)) { shared = true; continue; }                  // reached twice: a shared child or a cycle
        seen.add(t); parentOf.set(t, id); fieldOf.set(t, k); cs.push(t); q.push(t);
      }
      kids.set(id, cs);
    }
    // A name never overrides the shape: a shared child under left/right is still not a tree.
    if (shared) { decide('none', by.startsWith('name') ? 'name-contradicted:shared' : 'shape:shared', signals); continue; }
    if (order.length < SV.minMembers) { decide('none', `${by}:too-small`, signals); continue; }
    const cand: StructureTree = { type, ids: order, roots: roots.filter((r) => !parentOf.has(r)), kids, parentOf, fieldOf, ptrFields: edgeFields,
      decision: { type, shape: 'tree', by, signals } };
    decisions.push(cand.decision);
    if (!best || cand.ids.length > best.ids.length) best = cand;
  }
  return { spec: best, decisions };
}

// The tree this snapshot builds, or null.
export function treeSpec(event: TraceEvent): StructureTree | null {
  return structureDecision(event).spec;
}

// The decision that decided this snapshot's canvas: the tree's, or the first candidate's when nothing was drawn. This is
// what the panel shows beside the drawing, so a wrong shape can be traced to a signal instead of guessed at.
export function decisionOf(event: TraceEvent): Decision | null {
  const { spec, decisions } = structureDecision(event);
  return spec ? spec.decision : decisions[0] ?? null;
}

// What a structure node shows: the key, and only the fields this step's line read or wrote on that node.
// A live pointer is drawn as an edge, so it is not repeated as a row; a pointer slot the line touched that is empty right
// now does stay visible (left None), because that is what the line saw. Everything else is in the Heap panel.
export const MAIN_FIELDS = ['val', 'value', 'data', 'key', 'name', 'label'];
export function structRows(n: HeapNode, ptrFields: readonly string[], touched: ReadonlySet<string> = new Set()): CardRow[] {
  const all = Object.entries(n.fields ?? {});
  const data = all.filter(([k, v]) => !ptrFields.includes(k) && v.kind !== 'ref');
  const main = data.find(([k]) => MAIN_FIELDS.includes(k)) ?? data[0];
  const rows: CardRow[] = [];
  for (const [k, v] of all) {
    if (main && k === main[0]) { rows.push({ label: k, value: v }); continue; }   // the key is always on the card
    if (!touched.has(k)) continue;                                                // otherwise only what this line touched
    if (v.kind === 'ref') continue;                                               // a live pointer is an edge, not a row
    rows.push({ label: k, value: v });
  }
  return rows;
}

export interface TreeBox { id: string; x: number; y: number; w: number; h: number; depth: number }

// Tidy top-down layout: leaves take the next slot in order, a parent sits over the middle of its children, one row per
// depth. Depth is cut where the panel runs out; the caller marks the cut on the parent.
export function treeLayout(spec: StructureTree, heap: Record<string, HeapNode>, maxRows = 3): { boxes: TreeBox[]; hidden: number } {
  // Heights only need a lower bound here; buildStructureScene sets each card's real height from its rows.
  const rows = new Map(spec.ids.map((id) => [id, structRows(heap[id], spec.ptrFields)]));
  const depthOf = new Map<string, number>();
  const depth = (id: string): number => (spec.parentOf.has(id) ? 1 + depth(spec.parentOf.get(id)!) : 0);
  for (const id of spec.ids) depthOf.set(id, depth(id));
  const drawn = (id: string) => (spec.kids.get(id) ?? []).filter((c) => depthOf.get(c)! < maxRows);
  const cut = (id: string) => (spec.kids.get(id) ?? []).filter((c) => depthOf.get(c)! >= maxRows);
  const hOf = (id: string) => CARD.head + (rows.get(id)!.length + (cut(id).length ? 1 : 0)) * CARD.row + CARD.pad;
  const visible = spec.ids.filter((id) => depthOf.get(id)! < maxRows);
  const rowTall = Math.max(...visible.map(hOf)) + SV.rowGap;
  const placed = new Map<string, { x: number; d: number }>();
  let leaf = 0;
  const visit = (id: string): number => {
    const cs = drawn(id);
    const xs = cs.map((c) => visit(c));
    const x = xs.length ? (Math.min(...xs) + Math.max(...xs)) / 2 : leaf++;
    placed.set(id, { x, d: depthOf.get(id)! });
    return x;
  };
  spec.roots.forEach((r) => visit(r));
  for (const id of visible) if (!placed.has(id)) visit(id);          // a second tree, or a cycle the caller let through
  const lo = Math.min(...[...placed.values()].map((p) => p.x));
  const boxes: TreeBox[] = [...placed.entries()].map(([id, p]) => ({
    id, x: SV.pad + (p.x - lo) * SV.slot, y: SV.pad + p.d * rowTall, w: CARD.w, h: hOf(id), depth: p.d }));
  return { boxes, hidden: spec.ids.length - placed.size };
}

// The whole structure scene for one step, or null when this step's pointers do not make a tree.
export function buildStructureScene(event: TraceEvent): Scene | null {
  const spec = treeSpec(event);
  if (!spec) return null;
  const heap = event.heap;
  const { boxes: tb } = treeLayout(spec, heap, SV.maxRows);
  const boxes: Record<string, Box> = {}, cards: string[] = [], links: Link[] = [], tags: Record<string, string[]> = {};
  const drawnIds = new Set(tb.map((b) => b.id));
  // The fields this step's line read or wrote, per object: the same access marks the "what this step did" panel uses.
  const touchedOf = new Map<string, Set<string>>();
  for (const m of event.accesses ?? []) if (m.field) (touchedOf.get(m.id) ?? touchedOf.set(m.id, new Set()).get(m.id)!).add(m.field);
  for (const b of tb) {
    const rows = structRows(heap[b.id], spec.ptrFields, touchedOf.get(b.id) ?? new Set());
    const cutKids = (spec.kids.get(b.id) ?? []).filter((c) => !drawnIds.has(c));
    if (cutKids.length) {
      const below = cutKids.reduce((s, c) => s + 1 + (spec.kids.get(c)?.length ?? 0), 0);
      rows.push({ label: '', value: null, note: `+${below} below (Heap panel)` });
    }
    // The id moves to a small corner label so the card leads with the type, and the Heap panel can still be matched to it.
    boxes[b.id] = { id: b.id, kind: 'card', x: b.x, y: b.y, w: b.w, h: CARD.head + rows.length * CARD.row + CARD.pad, lane: -1, rows,
      head: heap[b.id].type, corner: b.id };
    cards.push(b.id);
  }
  // Variable names that point at a node, so the root says what it is.
  for (const f of event.frames) for (const [name, v] of Object.entries(f.locals)) {
    const id = refId(v);
    if (id && boxes[id]) (tags[id] ??= []).push(f.depth === 0 ? name : `${f.function}:${name}`);
  }
  // Edges: a straight line from the parent's bottom to the child's top, no arrowhead (a tree edge has one direction).
  for (const b of tb) {
    const a = boxes[b.id];
    for (const c of spec.kids.get(b.id) ?? []) {
      const cb = boxes[c];
      if (!cb) continue;
      const k = spec.fieldOf.get(c) ?? '';
      const sx = a.x + (k === 'right' ? a.w * 0.66 : k === 'left' ? a.w * 0.34 : a.w / 2);
      const live = (event.accesses ?? []).some((m) => m.id === b.id && m.field === k);
      links.push({ from: b.id, to: c, plain: true, live, d: `M ${round(sx - a.x)} ${round(a.h)} L ${round(cb.x + cb.w / 2 - a.x)} ${round(cb.y - 2 - a.y)}` });
    }
  }
  const members = new Set(spec.ids);
  const undrawn = Object.entries(heap).filter(([id]) => !members.has(id)).map(([id, n]) => ({ id, type: n.type }));
  const maxX = Math.max(...tb.map((b) => b.x + b.w), 0) + SV.pad, maxY = Math.max(...tb.map((b) => b.y + b.h), 0) + SV.pad;
  return { lanes: [], values: [], boxes, links, tags, nulls: [], cards, adjGroups: [], undrawn, decision: spec.decision.by,
    width: Math.max(maxX, 360), height: Math.max(maxY, 240) };
}
