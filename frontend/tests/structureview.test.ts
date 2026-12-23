// The structure view: which pointers make a tree, and what the drawing says. Pure rules, no browser.
import { describe, expect, it } from 'vitest';
import { buildStructureScene, decisionOf, structRows, SV, treeSpec } from '../src/structureview';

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
  it('leads with the key and shows only the fields this step touched', () => {
    const node = tn(2, 'o2', null) as any;
    expect(structRows(node, ['left', 'right']).map((r) => r.label)).toEqual(['val']);          // nothing touched: the key alone
    expect(structRows(node, ['left', 'right'], new Set(['sz'])).map((r) => r.label)).toEqual(['val', 'sz']);
    // prio is a field the line can touch, so it appears only then, and in field order after the key.
    expect(structRows(node, ['left', 'right'], new Set(['prio', 'sz'])).map((r) => r.label)).toEqual(['val', 'prio', 'sz']);
  });

  it('shows a pointer slot the line touched only when it is empty, because a live one is already an edge', () => {
    const node = tn(2, 'o2', null) as any;
    // left points at o2 (an edge), right is None: touching left adds no row, touching right adds "right None".
    expect(structRows(node, ['left', 'right'], new Set(['left'])).map((r) => r.label)).toEqual(['val']);
    const rightRow = structRows(node, ['left', 'right'], new Set(['right']));
    expect(rightRow.map((r) => r.label)).toEqual(['val', 'right']);
    expect(rightRow[1].value).toEqual({ kind: 'scalar', type: 'NoneType', value: null });
  });

  it('puts the id in the corner and the type at the head of the card', () => {
    const heap = { o1: tn(2, 'o2', 'o3'), o2: tn(1, null, null), o3: tn(3, null, null) };
    const s = buildStructureScene(ev(heap, { root: ref('o1') }))!;
    expect(s.boxes.o1.head).toBe('TreapNode');
    expect(s.boxes.o1.corner).toBe('o1');
    expect((s.boxes.o1.rows ?? []).map((r) => r.label)).toEqual(['val']);   // no line touched anything in this synthetic step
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

// A record with the fields given, so a test can name them whatever it likes.
const rec = (type: string, fields: Record<string, any>) => ({ type, fields });

describe('names as a secondary signal', () => {
  it('decides by the shape alone when two pointer fields reach the same type, whatever the names are', () => {
    const heap = { o1: rec('Thing', { f1: ref('o2'), f2: ref('o3') }), o2: rec('Thing', { f1: nil, f2: nil }), o3: rec('Thing', { f1: nil, f2: nil }) };
    const spec = treeSpec(ev(heap, { root: ref('o1') }))!;
    expect(spec.decision.by).toBe('shape');                       // meaningless field names still get the tree
    expect(spec.kids.get('o1')).toEqual(['o2', 'o3']);
  });

  it('calls a single pointer field next a chain, not a tree', () => {
    const heap = { o1: rec('Node', { val: num(1), next: ref('o2') }), o2: rec('Node', { val: num(2), next: nil }) };
    const e = ev(heap, { head: ref('o1') });
    expect(treeSpec(e)).toBeNull();
    expect(decisionOf(e)!.by).toBe('name:field:next');
  });

  it('draws a spine as a tree when a second declared slot is always null and the field is a child slot', () => {
    // left is the only field ever used, right is declared but always None: the shape cannot tell a spine from a chain.
    const heap = { o1: rec('Node', { val: num(1), left: ref('o2'), right: nil }), o2: rec('Node', { val: num(2), left: ref('o3'), right: nil }),
      o3: rec('Node', { val: num(3), left: nil, right: nil }) };
    const spec = treeSpec(ev(heap, { root: ref('o1') }))!;
    expect(spec.decision.by).toBe('name:field:left');
    expect(spec.decision.signals).toContain('null:right');
    expect(spec.kids.get('o1')).toEqual(['o2']);
  });

  it('leaves the same spine on the memory view when nothing names it', () => {
    const heap = { o1: rec('Thing', { a: ref('o2'), b: nil }), o2: rec('Thing', { a: ref('o3'), b: nil }), o3: rec('Thing', { a: nil, b: nil }) };
    const e = ev(heap, { root: ref('o1') });
    expect(treeSpec(e)).toBeNull();
    expect(decisionOf(e)!.by).toBe('shape:single-field');
  });

  it('takes a type name as the signal when the fields say nothing', () => {
    const heap = { o1: rec('TreeNode', { a: ref('o2'), b: nil }), o2: rec('TreeNode', { a: ref('o3'), b: nil }), o3: rec('TreeNode', { a: nil, b: nil }) };
    const spec = treeSpec(ev(heap, { root: ref('o1') }))!;
    expect(spec.decision.by).toBe('name:type:TreeNode');
  });

  it('drops a back pointer by its name and draws the tree, keeping parent out of the edges', () => {
    const heap = { o1: rec('Node', { key: num(5), left: ref('o2'), right: ref('o4'), parent: nil }),
      o2: rec('Node', { key: num(3), left: ref('o3'), right: nil, parent: ref('o1') }),
      o3: rec('Node', { key: num(1), left: nil, right: nil, parent: ref('o2') }),
      o4: rec('Node', { key: num(8), left: nil, right: nil, parent: ref('o1') }) };
    const spec = treeSpec(ev(heap, { root: ref('o1') }))!;
    expect(spec.decision.by).toBe('shape');
    expect(spec.decision.signals).toContain('back:parent');
    expect(spec.kids.get('o1')).toEqual(['o2', 'o4']);             // children come from left and right, never from parent
    expect(spec.kids.get('o2')).toEqual(['o3']);
  });

  it('does not call a doubly linked list a tree, even though two pointer fields are live', () => {
    const heap = { o1: rec('Item', { v: num(1), next: ref('o2'), prev: nil }), o2: rec('Item', { v: num(2), next: nil, prev: ref('o1') }) };
    const e = ev(heap, { head: ref('o1') });
    expect(treeSpec(e)).toBeNull();
    expect(decisionOf(e)!.by).toBe('name:chain-pair');
  });

  it('does not call a parent chain a tree: parent is search state, not a child link (Dijkstra)', () => {
    const heap = { o1: rec('Node', { name: num(1), dist: num(0), parent: nil }),
      o2: rec('Node', { name: num(2), dist: num(2), parent: ref('o1') }),
      o3: rec('Node', { name: num(3), dist: num(5), parent: ref('o2') }) };
    const e = ev(heap, { a: ref('o1'), c: ref('o3') });
    expect(treeSpec(e)).toBeNull();
    expect(decisionOf(e)!.by).toBe('back:parent');
  });

  it('still calls a lone prev pointer a chain: only parent-style back pointers are rejected', () => {
    const heap = { o1: rec('Item', { v: num(2), prev: ref('o2') }), o2: rec('Item', { v: num(1), prev: nil }) };
    const e = ev(heap, { tail: ref('o1') });
    expect(treeSpec(e)).toBeNull();
    expect(decisionOf(e)!.by).toBe('name:field:prev');
  });

  it('does not let left and right rescue a shared child: a name never overrides the shape', () => {
    const heap = { o1: tn(2, 'o2', 'o3'), o2: tn(1, null, null), o3: tn(3, 'o2', null) };
    const e = ev(heap, { root: ref('o1') });
    expect(treeSpec(e)).toBeNull();
    expect(decisionOf(e)!.by).toBe('shape:shared');
  });

  it('records the signals behind the call so a wrong shape can be traced to a name', () => {
    const heap = { o1: rec('Node', { key: num(5), left: ref('o2'), right: nil, parent: nil }),
      o2: rec('Node', { key: num(3), left: ref('o3'), right: nil, parent: ref('o1') }), o3: rec('Node', { key: num(1), left: nil, right: nil, parent: ref('o2') }) };
    const d = decisionOf(ev(heap, { root: ref('o1') }))!;
    expect(d.signals).toEqual(['type:Node', 'fields:left', 'back:parent', 'null:right']);
  });
});
