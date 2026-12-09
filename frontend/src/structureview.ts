// The structure view: draw what the pointers make, instead of one lane per captured object.
//
// Pure: no React, no DOM. One snapshot in, one Scene out (the same shape the memory view draws), or null when the
// pointers do not make a structure, in which case the canvas keeps the memory view it draws today.
//
// The rule is the pointer shape, never a type name:
//   * a type whose objects hold two or more pointer fields (a pointer to an object of that type, or a null that could
//     hold one) can branch, so it is a candidate;
//   * the members are the objects of that type reachable from a variable through those fields;
//   * if every member has at most one parent inside that set and nothing is reached twice, it is a tree and gets a
//     tidy top-down layout. Anything else (a cycle, a shared child) is not drawn by this view yet and falls back.
// Nothing here reads or changes trace snapshots.
import type { HeapNode, TraceEvent, Value } from './types';
import { CARD } from './structures';
import type { Box, CardRow, Link, Scene } from './structures';

// One slot is one card plus the gap to the next; one row is the tallest card plus the gap under it.
// The cut is where a tree stops fitting on one screen and a half at 100% (about 8 rows of 150 units), not at the panel's
// own height: a five-node treap must never be cut, and the canvas scrolls for the rest.
export const SV = { slot: CARD.w + 40, rowGap: 56, pad: 28, maxRows: 8, minMembers: 3 };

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
}

// Heap ids a variable in any frame points at: a structure has to be reachable from the program, not only from other objects.
export function namedRefs(event: TraceEvent): Set<string> {
  const out = new Set<string>();
  for (const f of event.frames) for (const v of Object.values(f.locals)) { const id = refId(v); if (id) out.add(id); }
  return out;
}

// The tree this snapshot builds, or null. The largest candidate wins when a program has more than one.
export function treeSpec(event: TraceEvent): StructureTree | null {
  const heap = event.heap, named = namedRefs(event), byType = new Map<string, string[]>();
  for (const [id, n] of Object.entries(heap)) if (isRec(n)) (byType.get(n.type) ?? byType.set(n.type, []).get(n.type)!).push(id);
  let best: StructureTree | null = null;
  for (const [type, ids] of byType) {
    const inType = new Set(ids), ptrFields: string[] = [];
    for (const id of ids) for (const k of pointerFields(heap[id])) if (!ptrFields.includes(k)) ptrFields.push(k);
    // Keep only the fields that actually hold this same type somewhere: two unrelated pointer fields are not a tree.
    const edgeFields = ptrFields.filter((k) => ids.some((id) => { const t = refId(heap[id].fields?.[k]); return t !== null && inType.has(t); }));
    if (edgeFields.length < 2) continue;                              // one same-type pointer is a chain, not a branch
    // parent of each object inside the type (first field wins, field order is the program's own order)
    const parent = new Map<string, string>();
    for (const id of ids) for (const k of edgeFields) { const t = refId(heap[id].fields?.[k]); if (t !== null && inType.has(t) && !parent.has(t)) parent.set(t, id); }
    // Roots are the topmost objects of the type: the ones a variable names and no object points at. A variable may name a
    // node deep inside the structure (a function working on a subtree), so a named node with a parent climbs to its top.
    const top = (id: string): string => { let cur = id, guard = 0; while (parent.has(cur) && guard++ < 64) cur = parent.get(cur)!; return cur; };
    const named_ = ids.filter((id) => named.has(id));
    if (!named_.length) continue;                                     // no variable reaches it: leave it to the memory view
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
    if (shared || order.length < SV.minMembers) continue;             // not a tree: this view does not draw it yet
    const cand: StructureTree = { type, ids: order, roots: roots.filter((r) => !parentOf.has(r)), kids, parentOf, fieldOf, ptrFields: edgeFields };
    if (!best || cand.ids.length > best.ids.length) best = cand;
  }
  return best;
}

// What a structure node shows: its data fields. Pointer fields are drawn as the edges, not repeated as rows.
export function structRows(n: HeapNode, ptrFields: readonly string[]): CardRow[] {
  const rows: CardRow[] = [];
  for (const [k, v] of Object.entries(n.fields ?? {})) if (!ptrFields.includes(k)) rows.push({ label: k, value: v });
  return rows;
}

export interface TreeBox { id: string; x: number; y: number; w: number; h: number; depth: number }

// Tidy top-down layout: leaves take the next slot in order, a parent sits over the middle of its children, one row per
// depth. Depth is cut where the panel runs out; the caller marks the cut on the parent.
export function treeLayout(spec: StructureTree, heap: Record<string, HeapNode>, maxRows = 3): { boxes: TreeBox[]; hidden: number } {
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
  for (const b of tb) {
    const rows = structRows(heap[b.id], spec.ptrFields);
    const cutKids = (spec.kids.get(b.id) ?? []).filter((c) => !drawnIds.has(c));
    if (cutKids.length) {
      const below = cutKids.reduce((s, c) => s + 1 + (spec.kids.get(c)?.length ?? 0), 0);
      rows.push({ label: '', value: null, note: `+${below} below (Heap panel)` });
    }
    boxes[b.id] = { id: b.id, kind: 'card', x: b.x, y: b.y, w: b.w, h: CARD.head + rows.length * CARD.row + CARD.pad, lane: -1, rows };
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
  return { lanes: [], boxes, links, tags, nulls: [], cards, adjGroups: [], undrawn, width: Math.max(maxX, 360), height: Math.max(maxY, 240) };
}
