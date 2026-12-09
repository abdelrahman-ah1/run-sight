// The structure view: which pointers make a tree, and what the drawing says. Pure rules, no browser.
import { describe, expect, it } from 'vitest';
import { buildStructureScene, structRows, SV, treeSpec } from '../src/structureview';

const ref = (id: string) => ({ kind: 'ref', id });
const num = (v: number) => ({ kind: 'scalar', type: 'int', value: v });
const nil = { kind: 'scalar', type: 'NoneType', value: null };
const ev = (heap: Record<string, any>, locals: Record<string, any> = {}) => ({
  step: 0, event: 'line' as const, line: 1, frames: [{ depth: 0, function: '<module>', line: 1, locals }], heap, stdout: '', stderr: '', truncated: [],
});

// A treap node: two pointer fields (left, right) and data fields beside them.
const tn = (val: number, left: string | null, right: string | null, prio = val * 7) =>
  ({ type: 'TreapNode', fields: { val: num(val), prio: num(prio), sz: num(1), left: left ? ref(left) : nil, right: right ? ref(right) : nil } });

describe('what counts as a structure', () => {
  it('draws a two-child tree as a tree, rooted at the node a variable names', () => {
    const heap = { o1: tn(2, 'o2', 'o3'), o2: tn(1, null, null), o3: tn(3, null, null) };
    const spec = treeSpec(ev(heap, { root: ref('o1') }))!;
    expect(spec.type).toBe('TreapNode');
    expect(spec.ids).toHaveLength(3);
    expect(spec.roots).toEqual(['o1']);
    expect(spec.kids.get('o1')).toEqual(['o2', 'o3']);          // field order: left before right
    expect(spec.ptrFields).toEqual(['left', 'right']);
  });

  it('does not draw a chain: one same-type pointer is a list, not a branch', () => {
    const listNode = (next: string | null) => ({ type: 'Node', fields: { val: num(1), next: next ? ref(next) : nil } });
    const heap = { o1: listNode('o2'), o2: listNode('o3'), o3: listNode(null) };
    expect(treeSpec(ev(heap, { head: ref('o1') }))).toBeNull();
  });

  it('does not draw a shared child or a cycle as a tree', () => {
    const shared = { o1: tn(2, 'o2', 'o3'), o2: tn(1, null, null), o3: tn(3, 'o2', null) };   // o2 has two parents
    expect(treeSpec(ev(shared, { root: ref('o1') }))).toBeNull();
    const cyclic = { o1: tn(2, 'o2', null), o2: tn(1, null, 'o1') };
    expect(treeSpec(ev(cyclic, { root: ref('o1') }))).toBeNull();
  });

  it('starts from the top of the structure when the variable names a node inside it', () => {
    // A function working on a subtree holds `node`, not the root: the tree still starts at the root.
    const heap = { o1: tn(2, 'o2', 'o3'), o2: tn(1, null, null), o3: tn(3, null, null) };
    const spec = treeSpec(ev(heap, { node: ref('o2') }))!;
    expect(spec.roots).toEqual(['o1']);
    expect(spec.ids).toHaveLength(3);
  });

  it('leaves a structure with no variable pointing at it to the memory view', () => {
    const heap = { o1: tn(2, 'o2', 'o3'), o2: tn(1, null, null), o3: tn(3, null, null) };
    expect(treeSpec(ev(heap, { other: num(1) }))).toBeNull();
  });
});

describe('what the drawing says', () => {
  it('shows the data fields on the node and leaves the pointer fields to the edges', () => {
    const rows = structRows(tn(2, 'o2', null) as any, ['left', 'right']);
    expect(rows.map((r) => r.label)).toEqual(['val', 'prio', 'sz']);
  });

  it('puts the root on top, children below, and draws one plain edge per child', () => {
    const heap = { o1: tn(2, 'o2', 'o3'), o2: tn(1, null, null), o3: tn(3, null, null) };
    const s = buildStructureScene(ev(heap, { root: ref('o1') }))!;
    const [root, left, right] = ['o1', 'o2', 'o3'].map((id) => s.boxes[id]);
    expect(root.y).toBeLessThan(left.y);
    expect(left.y).toBe(right.y);
    expect(left.x).toBeLessThan(root.x);
    expect(right.x).toBeGreaterThan(root.x);
    expect(s.links).toHaveLength(2);
    expect(s.links.every((l) => l.plain && !!l.d)).toBe(true);      // a line, not an arrowhead: the tree says the direction
    expect(s.cards).toEqual(expect.arrayContaining(['o1', 'o2', 'o3']));
    expect(s.lanes).toHaveLength(0);
  });

  it('keeps the objects that are not part of the structure off the canvas and says so', () => {
    const heap = { o1: tn(2, 'o2', 'o3'), o2: tn(1, null, null), o3: tn(3, null, null), o4: { type: 'list', length: 2, items: [num(1), num(2)] } };
    const s = buildStructureScene(ev(heap, { root: ref('o1') }))!;
    expect(s.boxes.o4).toBeUndefined();
    expect(s.undrawn).toEqual([{ id: 'o4', type: 'list' }]);
  });

  it('cuts a tree that is deeper than a screen and a half, and says how much is below', () => {
    // A left spine with a leaf on every level, so the type really branches; deeper than the cut.
    const heap: Record<string, any> = {};
    const depth = SV.maxRows + 2;
    for (let i = 0; i < depth; i++) heap[`o${i + 1}`] = tn(i, i + 1 < depth ? `o${i + 2}` : null, `leaf${i}` );
    for (let i = 0; i < depth; i++) heap[`leaf${i}`] = tn(100 + i, null, null);
    const s = buildStructureScene(ev(heap, { root: ref('o1') }))!;
    expect(s.cards).not.toContain(`o${depth}`);                                  // the deepest node is below the cut
    expect(s.boxes[`o${SV.maxRows + 1}`]).toBeUndefined();                       // and so is everything at that depth
    const last = s.boxes[`o${SV.maxRows}`];                                      // the deepest drawn node says what it hides
    expect((last.rows ?? []).some((r) => /below/.test(r.note ?? ''))).toBe(true);
    expect(Object.keys(s.boxes)).toHaveLength(s.cards.length);
  });
});
