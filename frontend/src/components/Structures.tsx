import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { TraceEvent } from '../types';
import { CARD, GEOM, REC, arrayOmitted, cardRows, portY, cellCentre, accessTargets, accessClause, changedBetween, fmt, laneSummary,
  linkFieldsByType, linkPath, recGeom, graphSpec, vertexCutOff, vertexDisplay, vertexEdges } from '../structures';
import type { Link, Scene } from '../structures';
import type { Value } from '../types';
import { Icon, ICONS } from './Controls';
import { FRAMES_W, FramesColumn, HEAP_TOP, layoutFrames } from './Frames';
import { indexMarks } from '../indexmarks';
import { buildStructureScene, structureDecision } from '../structureview';
import { buildGraphScene } from '../graphview';
import { namesFor } from '../changes';
import type { IndexMark } from '../indexmarks';
import type { usePlayback } from '../usePlayback';

// Draws one Scene. Layout comes from structures.ts. This file only turns boxes and arrows into SVG.
// Each box sits in its own <g> whose CSS transform is animated, so a box slides when its position changes.
// Arrows are drawn inside their source's <g>, so they travel with it.
const TAG_MAX = 16;
function Tag({ names }: { names: string[] }) {
  const full = names.join(', '), text = full.length > TAG_MAX ? `${full.slice(0, TAG_MAX - 1)}…` : full, w = text.length * 6.6 + 16;
  return <g className="tag" transform={`translate(0 ${-GEOM.tagH + 4})`}><title>{`Variables pointing here: ${full}`}</title>
    <rect width={w} height="20" rx="10"/><text x={w / 2} y="14" textAnchor="middle">{text}</text><path d="M10 20 l4 5 l4 -5z"/></g>;
}

const clipText = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
const MARK_W = (t: string) => t.length * 6.6 + 6;   // the sq-mark font is 10px monospace: measure before placing
// How much of a value fits a card: the card's width minus its label column, in the 11 px mono the values are drawn in.
const valueChars = (w: number) => Math.max(6, Math.floor((w - 62) / 6.6));
function cardText(v: Value | null, nullWord: string, note?: string, max = 8) {
  if (!v) return note ?? '';
  if (v.kind === 'scalar' && v.value === null) return nullWord;
  return clipText(fmt(v, max, nullWord), max);
}


// One compartment record: data in the main box, the first pointer in a compartment on the right, further pointers in strips underneath.
function Pointer({ name, value, x, y, drawn, nullWord, strip }: { name: string; value: Value; x: number; y: number; drawn: boolean; nullWord: string; strip: boolean }) {
  const isNull = value.kind === 'scalar' && value.value === null, target = value.kind === 'ref' ? value.id : '';
  return <g className="ptr" data-testid={`ptr-${name}`}><title>{`${name}: ${isNull ? nullWord : target}`}</title>
    <text className="ptr-name" x={strip ? 8 : x} y={strip ? y + 3 : y - 14} textAnchor={strip ? 'start' : 'middle'}>{clipText(name, strip ? 14 : 7)}</text>
    {isNull ? <text className="node-null" x={strip ? x : x} y={y + 5} textAnchor="middle">∅</text>
      : drawn ? <circle className="node-dot" cx={x} cy={y} r="4"/> : <text className="node-null" x={x} y={y + 4} textAnchor="middle" data-testid="ptr-missing">?</text>}</g>;
}

// Both recorders draw at most this many heap nodes in one snapshot (worker.py MAX_NODES_PER_SNAPSHOT, the C++ budget).
const MAX_DRAWN_NODES = 300;
const ORPHAN_HINT = 'Not reachable through the captured roots at this step: no captured local, global, file-level static or top-level function-static leads to this block, directly or through other blocks. It is still allocated, so this is not a leak report. Statics in nested blocks or lambdas, thread-locals, registers and unmanaged buffers are not captured.';
// One arrow per source point and target point: two fields of one object may point at the same array (its start and one
// of its cells), so the target alone does not tell arrows apart.
const linkKey = (l: Link) => `${l.cell ?? 'n'}>${l.to}${l.port ? `p${l.port.x},${l.port.y}` : ''}${l.at ? `@${l.at.x},${l.at.y}` : ''}`;
export const Structures = memo(function Structures({ scene: memoryScene, event, prev, prevScene: memoryPrevScene, settled, nullWord = 'None', source = '', cpp = false, onHoverNames, graphChoice, onGraphChoice, fullscreen = false, onToggleFullscreen, playback, count }: {
  scene: Scene; event: TraceEvent; prev?: TraceEvent; prevScene?: Scene; settled?: ReadonlySet<number>; nullWord?: string; source?: string; cpp?: boolean; onHoverNames?: (names: string[]) => void
  /** Structures the reader chose to draw as a graph instead of a grid, by array id (see ambiguousSpec in structures.ts). */
  graphChoice?: Readonly<Record<string, 'graph'>>; onGraphChoice?: (id: string) => void
  /** The drawing takes the whole window, with the code floating over it (Replay owns the state and the code window). */
  fullscreen?: boolean; onToggleFullscreen?: () => void
  /** The page's own step bar, for the fullscreen header: fullscreen covers it, so the same controls travel with it. */
  playback?: ReturnType<typeof usePlayback>; count?: number
}) {
  // Two drawings of one step: the structure the pointers make, and the memory view the canvas has always drawn. The
  // toggle switches between them. When the pointers make no structure the structure view steps aside, so the memory
  // view is what you see and nothing ever disappears from the canvas.
  const [structView, setStructView] = useState(false);
  const struct = useMemo(() => (structView ? structureDecision(event) : null), [structView, event]);
  // A pointer tree first; when the pointers make no tree but the step holds a weighted adjacency list (a dijkstra run),
  // the same view draws that graph instead of stepping aside.
  const structScene = useMemo(() => (struct ? buildStructureScene(event) ?? buildGraphScene(event, { settled }) : null), [struct, event, settled]);
  const scene = structScene ?? memoryScene;
  const prevScene = structView ? undefined : memoryPrevScene;
  // UI step 4: hover linking. Pointing at a variable row or at an object highlights the object, every variable row that
  // refers to it, and (through onHoverNames) the source lines that use those names. Delegated from the SVG, styled by
  // one generated rule, so the box renderers stay untouched.
  const [hl, setHl] = useState<{ id?: string; name?: string } | null>(null);
  const hoverAt = (t: EventTarget | null) => {
    const el = t instanceof Element ? t : null, row = el?.closest('.frame-row'), boxEl = el?.closest('[data-testid^="box-"], [data-testid^="value-"]');
    const boxId = boxEl ? boxEl.getAttribute('data-testid')!.replace(/^(box|value)-/, '') : undefined;
    const next = row ? { id: row.getAttribute('data-target') ?? undefined, name: row.getAttribute('data-name') ?? undefined }
      : boxId ? { id: boxId } : null;
    if (next?.id === hl?.id && next?.name === hl?.name) return;
    setHl(next);
    onHoverNames?.(!next ? [] : next.id ? [...new Set([...(next.name ? [next.name] : []), ...namesFor(event, next.id, undefined, true)])] : next.name ? [next.name] : []);
  };
  const esc = (v: string) => (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(v) : v.replace(/["\\]/g, ''));
  const hlRule = hl?.id ? `[data-testid="box-${esc(hl.id)}"] .node-box, [data-testid="value-${esc(hl.id)}"] .node-box, [data-testid="box-${esc(hl.id)}"] .cell-box, [data-testid="box-${esc(hl.id)}"] .card-box { stroke: var(--warn); stroke-width: 3px; }
    .frame-row[data-target="${esc(hl.id)}"] .frame-row-bg { fill: color-mix(in srgb, var(--warn) 22%, transparent); }
    .frame-row[data-target="${esc(hl.id)}"] .var-arrow { stroke: var(--warn); stroke-width: 3; opacity: 1; }`
    : hl?.name ? `.frame-row[data-name="${esc(hl.name)}"] .frame-row-bg { fill: color-mix(in srgb, var(--warn) 22%, transparent); }` : '';
  const [zoom, setZoom] = useState(1), box = useRef<HTMLDivElement>(null), drag = useRef<{ x: number; y: number; l: number; t: number } | null>(null);
  // Visualization plan A1: the frames column (variables with arrows into the diagram). On by default; the reader can hide it.
  const [showVars, setShowVars] = useState(true);
  const frameLayout = useMemo(() => layoutFrames(event), [event]);
  const withVars = showVars && event.frames.length > 0, offX = withVars ? FRAMES_W : 0, offY = withVars ? HEAP_TOP : 0;
  const totalW = scene.width + offX, totalH = Math.max(scene.height + offY, withVars ? frameLayout.height + 10 : 0);
  const userZoom = useRef(false);   // once the reader sets a zoom, the panel stops fitting scenes for them
  const applyZ = (z: number) => setZoom(Math.min(2.5, Math.max(0.2, Math.round(z * 100) / 100)));
  // With a graph on the canvas, a zoom change brings the graph back into view: at 100% the drawing grew to the left and
  // the frames column ended up over its first vertex, because the scroll was left where the smaller zoom had put it.
  const goToGraph = (z: number) => {
    const el = box.current; if (!el || !graphBox) return;
    requestAnimationFrame(() => requestAnimationFrame(() => el.scrollTo({ left: Math.max(0, (graphBox.x0 + offX - 8) * z - 8), top: Math.max(0, (graphBox.y0 + offY - 40) * z - 8) })));
  };
  const setZ = (z: number) => { userZoom.current = true; const q = Math.min(2.5, Math.max(0.2, Math.round(z * 100) / 100)); applyZ(q); goToGraph(q); };
  const pan = (dx: number, dy: number) => box.current?.scrollBy({ left: dx, top: dy, behavior: 'smooth' });
  // With a graph on the canvas the graph is what Fit all fits: fitting the whole scene to a tall memory view shrank the
  // graph to about 20% and made it unreadable, which defeats switching the structure view on in the first place.
  const graphBox = useMemo(() => {
    const groups = scene.adjGroups ?? [];
    if (!groups.length) return null;
    const pts = groups.flatMap((g) => g.vertices.map((v) => scene.boxes[v])).filter(Boolean) as { x: number; y: number; w: number; h: number }[];
    if (!pts.length) return null;
    const x0 = Math.min(...pts.map((b) => b.x)), y0 = Math.min(...pts.map((b) => b.y));
    return { x0, y0, w: Math.max(...pts.map((b) => b.x + b.w)) - x0, h: Math.max(...pts.map((b) => b.y + b.h)) - y0 };
  }, [scene]);
  const fit = () => {
    const el = box.current; if (!el) return;
    if (graphBox) {
      // 56, not 16: the group caption sits 40px above the top row, and without room for it the last row was cut off.
      const z = Math.min(1.5, (el.clientWidth - 16) / (graphBox.w + 16), (el.clientHeight - 56) / (graphBox.h + 16));
      applyZ(z);
      // Scroll after the zoom has been applied and laid out: scrolling in the same tick used the old scale and landed on
      // the memory view instead of the graph.
      const go = () => el.scrollTo({ left: Math.max(0, (graphBox.x0 + offX - 8) * z - 8), top: Math.max(0, (graphBox.y0 + offY - 40) * z - 8) });   // 40: room for the group caption above the vertices
      requestAnimationFrame(() => requestAnimationFrame(go));
      return;
    }
    setZ(Math.min(1.5, (el.clientWidth - 12) / totalW, (el.clientHeight - 12) / totalH)); el?.scrollTo({ left: 0, top: 0 });
  };
  // Coming into the structure view with a graph: fit to it straight away, so the first thing on screen is the graph.
  const fittedFor = useRef<string | null>(null);
  useEffect(() => {
    const key = graphBox ? (scene.adjGroups ?? []).map((g) => g.outer).join(',') : null;
    const el = box.current;
    // A graph can grow while the reader steps through a run (Kruskal's forest gains a tree, a matrix gains a row). If it
    // no longer fits the zoom it was fitted at, fit it again instead of cropping it. A zoom the reader chose is left alone.
    const overflow = !!graphBox && !!el && !userZoom.current
      && (graphBox.w * zoom > el.clientWidth - 16 || graphBox.h * zoom > el.clientHeight - 56);
    if (key && (key !== fittedFor.current || overflow)) { fittedFor.current = key; fit(); }
    if (!key) fittedFor.current = null;
  });
  // The panel changes height when the structure view opens and when the window resizes, and the first fit can land
  // before that size is settled. Re-fit whenever the box itself changes size, unless the reader set a zoom.
  useEffect(() => {
    const el = box.current; if (!el || !graphBox) return;
    let raf = 0;
    const ro = new ResizeObserver(() => { if (userZoom.current) return; cancelAnimationFrame(raf); raf = requestAnimationFrame(() => fit()); });
    ro.observe(el);
    return () => { ro.disconnect(); cancelAnimationFrame(raf); };
  }, [graphBox]);
  const { changed } = useMemo(() => changedBetween(prev, event), [prev, event]);
  const linkField = useMemo(() => linkFieldsByType(event.heap), [event]);
  const summaries = scene.lanes.map((lane) => laneSummary(lane, event, scene, nullWord));
  // One line per variable drawn as its own box, so the reading order of the panel matches the picture.
  const valueSummaries = scene.values.map((v) => `${v.frame ? event.frames[v.frame].function + ':' : ''}${v.name} = ${fmt(v.value, 40, nullWord)}`);
  // The elements this step's line touched, at most two of them: a thin ring for a read, a thick one with an arrow for a
  // write, dashed when the tracer only knew the line. The changed-object flash keeps the colour job; the ring is shape.
  const rings = useMemo(() => accessTargets(scene, event), [scene, event]);
  // Visualization plan C1: index variables (i, lo, hi ...) under the cells of the horizontal arrays they index.
  const marks = useMemo(() => {
    const arrays = new Map<string, number>();
    for (const lane of scene.lanes) if (lane.kind === 'array') for (const id of lane.ids) {
      const b = scene.boxes[id], n = event.heap[id];
      if (b && !b.stack && !b.queue && n?.items && !arrayOmitted(n)) arrays.set(id, n.items.length);
    }
    return arrays.size ? indexMarks(event, source, arrays) : new Map<string, IndexMark[]>();
  }, [scene, event, source]);
  const ringAt = (id: string, cell: number) => rings.find((r) => r.id === id && r.cell === cell);
  // A ring on a card row or a record line: the rectangle around it, thin for a read, thicker with an arrow-in for a write (on the left of a row, on top of a whole node).
  const ringBox = (r: { id: string; mode: string; exact: boolean }, at: { x: number; y: number; w: number; h: number }, name: string, top = false) => {
    const w = r.mode !== 'read' ? 3.8 : 2.2, pad = w / 2;
    return <g className="access" data-testid={`access-ring-${r.id}-${name}`} data-mode={r.mode} data-exact={r.exact ? 'yes' : 'no'}>
      <rect className={`access-ring${r.mode !== 'read' ? ' strong' : ''}${r.exact ? '' : ' guess'}`} x={at.x - pad} y={at.y - pad} width={at.w + w} height={at.h + w} rx={4} strokeWidth={w}/>
      {r.mode !== 'read' && <path className="access-in" d={top
        ? `M ${at.x + at.w / 2 - 5} ${at.y - 13} L ${at.x + at.w / 2 + 5} ${at.y - 13} L ${at.x + at.w / 2} ${at.y - 6} Z`
        : `M ${at.x - 14} ${at.y + at.h / 2 - 5} L ${at.x - 14} ${at.y + at.h / 2 + 5} L ${at.x - 7} ${at.y + at.h / 2} Z`}/>}
    </g>;
  };
  const ghosts = useMemo(() => (prev && prevScene && prev.step === event.step - 1
    ? Object.entries(prevScene.boxes).filter(([id, g]) => prev.heap[id] && !scene.boxes[id] && !event.heap[id]
      // A new box drawn on the same spot wins: a ghost under it would only blur both. "What this step did" still lists it.
      && !Object.values(scene.boxes).some((b) => b.x < g.x + g.w && g.x < b.x + b.w && b.y < g.y + g.h && g.y < b.y + b.h)).map(([id, b]) => [id, b, prev.heap[id].type] as const)
    : []), [prev, prevScene, scene, event]);
  const linksFrom = (id: string) => scene.links.filter((l) => l.from === id);
  const mark = (id: string) => (prevScene && !prevScene.boxes[id] ? 'enter' : changed.has(id) ? 'changed' : '');
  // The arrows that touch what this step changed stay in the accent colour; the rest go quiet, so one step reads as one path.
  const anyChange = changed.size > 0, live = (l: Link) => changed.has(l.from) || changed.has(l.to);
  const arrowCls = (l: Link) => (l.live ? 'arrow live' : !anyChange ? 'arrow' : live(l) ? 'arrow live' : 'arrow muted');
  // A structure edge is a line, not an arrow: the tree already says which way it runs.
  const arrowHead = (l: Link) => (l.plain ? undefined : !anyChange || live(l) ? 'url(#cv-arrowhead)' : 'url(#cv-arrowhead-muted)');
  // A scene taller than the panel opens fitted instead of at 100 percent; the reader's own zoom always wins.
  // Fitted no further than 45 percent: below that nothing is readable, so a phone pans rather than shrinks to a stamp.
  useEffect(() => {
    if (userZoom.current) return;
    const el = box.current; if (!el) return;
    // Fit to the boxes, not to the canvas: the canvas is a little taller when a step routes an arrow below the last
    // row, and letting that overhang zoom the whole picture out would shrink every node for one long arrow.
    const boxesBottom = Math.max(0, ...Object.values(scene.boxes).map((b) => b.y + b.h)) + 40;
    // Fitted to the structures only, as before the frames column existed: a call, a return or a growing list must not
    // rescale the whole picture under the reader. The column may then need a sideways pan; "Fit all" includes it.
    // The arrow-lane margin on top (HEAP_TOP) is left out for the same reason.
    const k = Math.min((el.clientWidth - 12) / scene.width, (el.clientHeight - 12) / Math.min(scene.height, boxesBottom), 1);
    setZoom(k < 0.95 ? Math.min(1, Math.max(0.45, Math.round(k * 100) / 100)) : 1);
  }, [scene.width, scene.height]);
  const renderRecord = (id: string, b: Scene['boxes'][string], node: TraceEvent['heap'][string], tag: string[] | undefined, m: string, chainField?: string) => {
    const g = recGeom(node, chainField), sp = g.split, mainW = REC.mainW, mid = mainW / 2;
    const fmtData = (v: Value) => (v.kind === 'scalar' && v.value === null ? nullWord : fmt(v, 8, nullWord));
    const mainText = sp.main ? fmt(sp.main[1], 8, nullWord) : '', mainY = sp.rest.length + (sp.moreData ? 1 : 0) === 0 ? g.mainH / 2 + 5 : 22;
    const drawn = (v: Value) => v.kind === 'ref' && !!scene.boxes[v.id];
    const arrows = linksFrom(id).map((l) => {
      const d = linkPath(l, scene.boxes);
      return d && <path key={linkKey(l)} className={arrowCls(l)} data-from={l.from} data-to={l.to} d={d} markerEnd={arrowHead(l)}/>;
    });
    return <g key={id} className="vnode" data-testid={`box-${id}`} data-x={b.x} data-y={b.y} style={{ transform: `translate(${b.x}px, ${b.y}px)` }}>
      <title>{`${node.type} ${id}${node.address ? ` at ${node.address}` : ''}${accessClause({ ids: [id] }, event)}: ${Object.entries(node.fields ?? {})
        .map(([k, v]) => `${k}=${v.kind === 'ref' ? v.id : fmt(v, 20, nullWord)}`).join(', ')}`}</title>
      {tag && <Tag names={tag}/>}
      <g key={m ? `${m}${event.step}` : 's'} className={m}>
        <rect className={`node-box${node.orphan ? ' orphan' : ''}`} width={b.w} height={g.mainH} rx="10"/>
        {sp.side && <line className="node-divider" x1={mainW} x2={mainW} y1="0" y2={g.mainH}/>}
        {sp.main && <text className="node-main" x={mid} y={mainY} textAnchor="middle">
          <title>{`${sp.main[0]}: ${String(sp.main[1].kind === 'scalar' ? sp.main[1].value : '')}`}</title>{mainText}</text>}
        {sp.rest.map(([k, v], i) => <text className="node-rest" key={k} x={mid} y={mainY + 15 + i * REC.line} textAnchor="middle" data-testid="data-line">
          <title>{`${k}: ${v.kind === 'scalar' ? String(v.value) : v.kind}`}</title>{`${k}: ${clipText(fmtData(v), 7)}`}</text>)}
        {sp.moreData > 0 && <text className="node-rest" x={mid} y={mainY + 15 + sp.rest.length * REC.line} textAnchor="middle">{`+${sp.moreData} more`}</text>}
        {rings.filter((r) => r.id === id && r.field !== undefined).map((r) => <g key="node">{ringBox(r, { x: 0, y: 0, w: b.w, h: b.h }, 'node', true)}</g>)}
        {sp.side && <Pointer name={sp.side[0]} value={sp.side[1]} x={mainW + REC.ptrW / 2} y={g.mainH / 2 + 4} drawn={drawn(sp.side[1])} nullWord={nullWord} strip={false}/>}
        {sp.under.map(([k, v], i) => <g key={k} transform={`translate(0 ${g.mainH + i * REC.strip})`}>
          <rect className="node-box ptr-strip" width={b.w} height={REC.strip} rx="6"/>
          <Pointer name={k} value={v} x={b.w - 14} y={REC.strip / 2} drawn={drawn(v)} nullWord={nullWord} strip/></g>)}
      </g>
      <text className="node-id" x="0" y={b.h + 14}>{node.orphan && !node.freed && <title>{ORPHAN_HINT}</title>}
        {node.freed ? `${id} (freed)` : node.orphan ? `${id} · unreferenced` : b.rec ? clipText(`${id} ${node.type}`, 20) : id}</text>
      {arrows}
    </g>;
  };
  const gs = useMemo(() => scene.graph ?? graphSpec(event), [event, scene]);
  // A graph vertex: a rounded card with its plain values. Its pointer fields and neighbour list are the arrows (one-way edges have one head,
  // two vertices that point at each other share a line with two heads). The title lists every edge and the list it came from.
  const renderVertex = (id: string, b: Scene['boxes'][string], node: TraceEvent['heap'][string], tag: string[] | undefined, m: string) => {
    const cut = vertexCutOff(event.heap, id, gs), d = vertexDisplay(node), listFields = gs.edgeFields.get(node.type) ?? [], out = vertexEdges(event.heap, id, gs);
    const via = listFields.map((f) => { const v = node.fields?.[f]; return v?.kind === 'ref' ? `${f} = ${v.id}` : ''; }).filter(Boolean).join(', ');
    const mainY = d.rest.length + (d.more > 0 ? 1 : 0) + (cut > 0 ? 1 : 0) === 0 ? b.h / 2 + 5 : 22;
    const fv = (v: Value) => (v.kind === 'scalar' && v.value === null ? nullWord : fmt(v, 8, nullWord));
    return <g key={id} className="vnode vertex" data-testid={`box-${id}`} data-x={b.x} data-y={b.y} style={{ transform: `translate(${b.x}px, ${b.y}px)` }}>
      <title>{`${node.type} ${id}${node.address ? ` at ${node.address}` : ''}: ${out.length ? `edges to ${out.join(', ')}` : 'no edges'}${via
        ? ` (neighbour list ${via})` : ''}${cut ? `; ${cut} neighbour-list items not captured` : ''}`}</title>
      {tag && <Tag names={tag}/>}
      <g key={m ? `${m}${event.step}` : 's'} className={m}>
        <rect className={`node-box vertex-box${node.orphan ? ' orphan' : ''}`} width={b.w} height={b.h} rx="16"/>
        {d.main && <text className="node-main" x={b.w / 2} y={mainY} textAnchor="middle">
          <title>{`${d.main[0]}: ${String(d.main[1].kind === 'scalar' ? d.main[1].value : '')}`}</title>{clipText(fmt(d.main[1], 8, nullWord), 8)}</text>}
        {d.rest.map(([k, v], i) => <text className="node-rest" key={k} x={b.w / 2} y={mainY + 15 + i * REC.line} textAnchor="middle"
          data-testid="data-line">{`${clipText(k, 7)}: ${clipText(fv(v), 7)}`}</text>)}
        {d.more > 0 && <text className="node-rest" x={b.w / 2} y={mainY + 15 + d.rest.length * REC.line} textAnchor="middle">{`+${d.more} more`}</text>}
        {cut > 0 && <text className="node-rest" x={b.w / 2} y={mainY + 15 + (d.rest.length + (d.more > 0 ? 1 : 0)) * REC.line} textAnchor="middle" data-testid="edges-cut">
          <title>{`${cut} neighbour-list item${cut === 1 ? '' : 's'} not captured by the recording`}</title>{`${cut} edge${cut === 1 ? '' : 's'} not captured`}</text>}
      </g>
      <text className="node-id" x="9" y="12">{id}</text>
      {linksFrom(id).map((l) => {
        const p = linkPath(l, scene.boxes);
        return p && <g key={`g>${l.to}`} data-testid={`edge-${l.from}-${l.to}`}>
          <path className={arrowCls(l)} data-from={l.from} data-to={l.to} d={p} markerEnd={arrowHead(l)} markerStart={l.both ? arrowHead(l) : undefined}/>
          {l.label && l.mid && <text className="edge-label" x={l.mid.x} y={l.mid.y - 4} textAnchor="middle">{l.label}</text>}</g>;
      })}
    </g>;
  };
  // An adjacency-list graph vertex: a circle labelled by its index, or by the dict key that named it. Its arrows come from
  // the inner lists (scene.links, paths already laid out). Not a heap object, so no id tag; the title keeps it inspectable.
  const vertexLabel = (id: string, g: NonNullable<Scene['adjGroups']>[number]) => {
    const n = Number(id.slice(id.indexOf('#') + 1));
    return g.labels ? (g.labels[n - (g.base ?? 0)] ?? String(n)) : id.slice(id.indexOf('#') + 1);
  };
  const renderAdjVertex = (id: string, g: NonNullable<Scene['adjGroups']>[number]) => {
    const b = scene.boxes[id]; if (!b) return null;
    const m = mark(id), label = vertexLabel(id, g);
    const out = linksFrom(id).filter((l) => l.to !== id).map((l) => vertexLabel(l.to, g)), self = linksFrom(id).some((l) => l.to === id);
    return <g key={id} className="vnode vertex adjv" data-testid={`box-${id}`} data-x={b.x} data-y={b.y} style={{ transform: `translate(${b.x}px, ${b.y}px)` }}>
      <title>{`vertex ${label} of ${g.label}: ${out.length ? `edges to ${out.join(', ')}` : 'no edges'}${self ? ' (and itself)' : ''}; adjacency list ${g.outer}`}</title>
      <g key={m ? `${m}${event.step}` : 's'} className={m}>
        <circle className="node-box vertex-circle" cx={b.w / 2} cy={b.h / 2} r={b.w / 2}/>
        <text className="node-main" x={b.w / 2} y={b.h / 2 + 5} textAnchor="middle">{label}</text>
      </g>
      {linksFrom(id).map((l) => {
        const pth = linkPath(l, scene.boxes);
        return pth && <g key={`g>${l.to}`} data-testid={`edge-${l.from}-${l.to}`}>
          <path className={arrowCls(l)} data-from={l.from} data-to={l.to} d={pth} markerEnd={arrowHead(l)} markerStart={l.both ? arrowHead(l) : undefined}/>
          {l.label && l.mid && <text className="edge-label" x={l.mid.x} y={l.mid.y - 4} textAnchor="middle">{l.label}</text>}</g>;
      })}
    </g>;
  };
  const adjGroups = scene.adjGroups ?? [], ambiguous = scene.ambiguous ?? [];
  // A grid is a structure too: the panel says so instead of falling through to "no structure at this step" while a
  // matrix is on screen. Rows a variable also names are counted, because the picture shows them.
  const matrices = Object.values(scene.boxes).filter((b) => b.matrix);
  const namedRows = scene.links.filter((l) => l.row !== undefined).length;
  return <section className={`panel structures${fullscreen ? ' is-fullscreen' : ''}`} aria-label="Structures" data-fullscreen={fullscreen ? 'yes' : 'no'}
    data-decision={structScene?.decision ?? (structView ? struct?.decisions[0]?.by ?? '' : '')}>
    <div className="structures-head"><h2>Structures <small>{adjGroups.length
      ? `the adjacency list drawn as a graph: ${adjGroups.reduce((n, g) => n + g.vertices.length, 0)} vertices, ${scene.links.filter((l) => l.from.includes('#') && l.to.includes('#')).length} edges`
      : structScene
      ? `the structure the pointers make: ${Object.keys(structScene.boxes).length} nodes, ${structScene.links.length} edges, decided by ${structScene.decision}`
      : matrices.length
      ? `the matrix the rows make: ${matrices.map((b) => `${b.matrix!.rows.length} rows, ${b.matrix!.cols} columns`).join('; ')}${namedRows ? `, with ${namedRows} row${namedRows === 1 ? '' : 's'} also named by a variable` : ''}`
      : struct && !struct.spec ? `no structure at this step (${struct.decisions[0]?.by ?? 'nothing to read'}): the memory view`
      : `every captured object, and each variable's plain value in its own box`}</small></h2>
        {fullscreen && playback && count !== undefined && <div className="fs-steps" role="group" aria-label="Playback controls">
          <button type="button" className="icon-button" aria-label="Previous step" title="Previous step"
            disabled={!count || playback.index === 0} onClick={() => playback.seek(playback.index - 1)}><Icon d={ICONS.prev}/></button>
          <output data-testid="fs-step-count">{count ? `Step ${playback.index + 1} of ${count}` : 'No steps'}</output>
          <button type="button" className="icon-button" aria-label="Next step" title="Next step"
            disabled={!count || playback.index === count - 1} onClick={() => playback.seek(playback.index + 1)}><Icon d={ICONS.next}/></button>
          <button type="button" className="play-button" data-testid="fs-play" disabled={count < 2} onClick={playback.toggle}
            title="Play the recording from here, or replay it from the first step once it is at the end"><Icon d={playback.playing ? ICONS.pause : ICONS.play}/>
            <span className="btn-label">{playback.playing ? 'Pause' : count > 1 && playback.index === count - 1 ? 'Replay' : 'Play'}</span></button>
        </div>}
        <div className="zoom-bar" role="group" aria-label="Zoom and pan the diagram">
        <button type="button" aria-label="Pan left" onClick={() => pan(-240, 0)}>←</button><button type="button" aria-label="Pan up" onClick={() => pan(0, -160)}>↑</button>
        <button type="button" aria-label="Pan down" onClick={() => pan(0, 160)}>↓</button><button type="button" aria-label="Pan right" onClick={() => pan(240, 0)}>→</button>
        <button type="button" aria-label="Zoom out" onClick={() => setZ(zoom / 1.25)}>−</button><output data-testid="zoom-level">{Math.round(zoom * 100)}%</output>
        <button type="button" aria-label="Zoom in" onClick={() => setZ(zoom * 1.25)}>+</button>
        {/* An icon, not a word: the same button expands and compresses, and its accessible name says which it will do.
            Escape is named in the tooltip and on the floating window's own Close button. */}
        {onToggleFullscreen && <button type="button" className="icon-button zoom-icon" aria-pressed={fullscreen} data-testid="toggle-fullscreen"
          aria-label={fullscreen ? 'Exit fullscreen' : 'Fullscreen'} title={fullscreen ? 'Exit fullscreen (Esc)' : 'Fullscreen: fill the window with the drawing, with the code over it (Esc leaves)'}
          onClick={onToggleFullscreen}><Icon d={fullscreen ? ICONS.compress : ICONS.expand}/></button>}
        <button type="button" aria-pressed={showVars} data-testid="toggle-vars" title="Show or hide the stack frames and their arrows"
          onClick={() => setShowVars(!showVars)}>Variables</button>
        <button type="button" aria-pressed={structView} data-testid="toggle-structure" title="Draw the structure the pointers make, or every object in memory"
          onClick={() => setStructView(!structView)}>Structure view</button>
        <button type="button" onClick={fit}>Fit all</button><button type="button" onClick={() => setZ(1)}>100%</button></div></div>
    {/* A uniform rectangle that could be a grid or a graph: the reader picks, per structure. Default is the grid. */}
    {!structScene && ambiguous.length > 0 && onGraphChoice && <div className="structure-choice" role="group" aria-label="How to draw this structure">
      {ambiguous.map((a) => {
        const graph = graphChoice?.[a.outer] === 'graph';
        return <span className="amb-switch" key={a.outer} data-testid={`ambiguous-${a.outer}`}>
          <span className="amb-what" title={`${a.n} rows of ${a.cols} integers`}>{a.outer} <small>{a.n} × {a.cols}</small></span>
          <button type="button" aria-pressed={!graph} data-testid={`draw-matrix-${a.outer}`}
            title="Draw this as a grid of numbers" onClick={() => graph && onGraphChoice(a.outer)}>Matrix</button>
          <button type="button" aria-pressed={graph} data-testid={`draw-graph-${a.outer}`}
            title={a.reading === 'matrix' ? 'Draw this as a graph, reading a 1 in cell i,j as the edge i to j' : 'Draw this as a graph, reading each row as neighbour indexes'}
            onClick={() => !graph && onGraphChoice(a.outer)}>Graph</button>
        </span>;
      })}
    </div>}
    <ul className="sr-only" data-testid="lane-summaries">{[...valueSummaries, ...summaries].map((s, i) => <li key={i}>{s}</li>)}</ul>
    {/* Only when the panel would otherwise be blank: with the frames column drawn, the frames already say what there is. */}
    {!scene.lanes.length && !scene.cards.length && !adjGroups.length && !withVars && <p className="empty" data-testid="structures-empty">No objects to draw at this step.
      {scene.nulls.length > 0 && ` ${nullWord}: ${scene.nulls.join(', ')}.`}</p>}
    {(scene.lanes.length > 0 || scene.cards.length > 0 || adjGroups.length > 0 || withVars) && <div className="structure-scroll" ref={box} tabIndex={0} role="group"
      aria-label="Structure diagram. Drag, use arrow keys or the pan buttons to move; zoom with the buttons"
      onPointerDown={(e) => { if (e.button === 0 && box.current) drag.current = { x: e.clientX, y: e.clientY, l: box.current.scrollLeft, t: box.current.scrollTop }; }}
      onPointerMove={(e) => { const d = drag.current; if (d && box.current && e.buttons === 1) box.current.scrollTo({ left: d.l - (e.clientX - d.x), top: d.t - (e.clientY - d.y) }); }}
      onPointerUp={() => { drag.current = null; }} onPointerLeave={() => { drag.current = null; }}>
      <svg onMouseOver={(e) => hoverAt(e.target)} onMouseLeave={() => hoverAt(null)} data-hl={hl?.id ?? hl?.name ?? undefined}
        width={Math.ceil(totalW * zoom)} height={Math.ceil(totalH * zoom)} viewBox={`0 0 ${totalW} ${totalH}`} role="img" aria-label={[...valueSummaries, ...summaries].join('. ')}
        data-testid="structure-svg" data-zoom={zoom}>
        <defs>
          <marker id="cv-arrowhead" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0 L10 5 L0 10z" className="arrowhead"/></marker>
          <marker id="cv-arrowhead-muted" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0 L10 5 L0 10z" className="arrowhead-muted"/></marker>
          <marker id="cv-var-head" viewBox="0 0 10 10" refX="9" refY="5" markerUnits="userSpaceOnUse" markerWidth="8" markerHeight="8" orient="auto">
            <path d="M0 0 L10 5 L0 10z" className="var-head"/></marker>
          <marker id="cv-var-head-quiet" viewBox="0 0 10 10" refX="9" refY="5" markerUnits="userSpaceOnUse" markerWidth="8" markerHeight="8" orient="auto">
            <path d="M0 0 L10 5 L0 10z" className="var-head quiet"/></marker>
        </defs>
        {hlRule && <style>{hlRule}</style>}
        <g className="heap-area" transform={offX ? `translate(${offX} ${offY})` : undefined}>
        {/* Visualization plan C2: objects that dropped out of this step fade out where they were, instead of vanishing. */}
        {ghosts.map(([id, b, type]) => <g key={`${id}@${event.step}`} className="ghost" data-testid={`ghost-${id}`} transform={`translate(${b.x} ${b.y})`}>
          <title>{`${type} ${id} is no longer reachable at this step`}</title>
          <rect className="ghost-box" width={b.w} height={Math.min(b.h, b.mainH ?? b.h)} rx="8"/>
          <text className="ghost-label" x={b.w / 2} y={Math.min(b.h, b.mainH ?? b.h) / 2 + 4} textAnchor="middle">{clipText(`${id} gone`, Math.max(4, Math.floor(b.w / 7)))}</text></g>)}
        {withVars && scene.values.map((vb) => {
          // The value each variable had at the step before, crossed out in its box for one step, as a changed cell does.
          const pf = prev?.frames[vb.frame], same = !!pf && pf.function === event.frames[vb.frame]?.function;
          const was = same ? pf!.locals[vb.name] : undefined;
          const old = was && was.kind === 'scalar' && vb.value.kind === 'scalar' && JSON.stringify(was) !== JSON.stringify(vb.value) ? was : undefined;
          const m = old ? 'changed' : prev && !was ? 'enter' : '';
          return <g key={vb.key} className="value-node" data-testid={`value-${vb.key}`} data-x={vb.x} data-y={vb.y} style={{ transform: `translate(${vb.x}px, ${vb.y}px)` }}>
            <title>{`${vb.name} = ${fmt(vb.value, 60, nullWord)} (${vb.value.type})`}</title>
            <g key={m ? `${m}${event.step}` : 's'} className={m}>
              <rect className="node-box value-box" width={vb.w} height={vb.h} rx="10"/>
              {old && <text className="value-old" data-testid={`old-value-${vb.key}`} x={vb.w / 2} y={vb.h / 2 - 4} textAnchor="middle">{clipText(fmt(old, 9, nullWord), 9)}</text>}
              <text className="value-text" x={vb.w / 2} y={old ? vb.h / 2 + 12 : vb.h / 2 + 5} textAnchor="middle">{clipText(fmt(vb.value, 11, nullWord), 11)}</text>
            </g>
          </g>;
        })}
        {scene.cards.map((id) => {
          const b = scene.boxes[id], node = event.heap[id], tag = scene.tags[id], m = mark(id);
          if (b.vertex) return renderVertex(id, b, node, tag, m);
          if (b.rec) return renderRecord(id, b, node, tag, m);
          const rows = b.rows ?? cardRows(node);
          return <g key={id} className="vnode" data-testid={`box-${id}`} data-x={b.x} data-y={b.y} style={{ transform: `translate(${b.x}px, ${b.y}px)` }}>
            <title>{`${node.type} ${id}${node.address ? ` at ${node.address}` : ''}${node.freed ? ' (freed)' : ''}${accessClause({ ids: [id] }, event)}`}</title>
            {tag && <Tag names={tag}/>}
            <g key={m ? `${m}${event.step}` : 's'} className={m}>
              <rect className={`node-box card-box${node.freed ? ' freed' : ''}`} width={b.w} height={b.h} rx="10"/>
              <text className="card-head" x="8" y="17">{clipText(b.head ?? `${id} ${node.type}`, 17)}{node.freed ? ' (freed)' : ''}</text>
              {b.corner && <text className="card-corner" data-testid={`corner-${id}`} x={b.w - 7} y="16" textAnchor="end">{b.corner}</text>}
              <line className="node-divider" x1="0" x2={b.w} y1={CARD.head - 4} y2={CARD.head - 4} />
              {rows.map((r, i) => { const isRef = r.value?.kind === 'ref', ok = isRef && !!scene.boxes[(r.value as { id: string }).id];
                return <g key={i} className="card-row">
                  <title>{`${r.label ? r.label + ": " : ""}${r.value ? (r.value.kind === "ref" ? `-> ${r.value.id}` : r.value.kind === "scalar"
                    ? (r.value.value === null ? nullWord : String(r.value.value)) : r.value.kind) : r.note ?? ""}`}</title>
                  <text className="card-label" x="8" y={portY(i) + 4}>{clipText(r.label, 7)}</text>
                  {/* A row with no label (a set's element) starts at the left, like a list read top to bottom. */}
                  <text className={`card-value${r.note ? ' note' : ''}`} x={!r.label && !r.note && !isRef ? 8 : b.w - (isRef ? 22 : 10)} y={portY(i) + 4}
                    textAnchor={!r.label && !r.note && !isRef ? 'start' : 'end'}>
                    {isRef && !ok ? `${(r.value as { id: string }).id} missing` : isRef ? (r.value as { id: string }).id : cardText(r.value, nullWord, r.note, valueChars(b.w))}</text>
                  {ok && <circle className="node-dot" cx={b.w - 10} cy={portY(i)} r="3.5"/>}</g>; })}
              {rings.filter((r) => r.id === id && r.row !== undefined).map((r) => <g key={r.row}>
                {ringBox(r, { x: 3, y: portY(r.row!) - CARD.row / 2 + 1, w: b.w - 6, h: CARD.row - 2 }, `row${r.row}`)}</g>)}
            </g>
            {linksFrom(id).map((l) => {
              const d = linkPath(l, scene.boxes);
              // A graph edge carries its weight at the midpoint (the dijkstra view); the path is in this card's own
              // coordinates, so the label is moved into them too.
              return d && <g key={linkKey(l)}>
                <path className={arrowCls(l)} data-from={l.from} data-to={l.to} d={d} markerEnd={arrowHead(l)} markerStart={l.both ? arrowHead(l) : undefined}/>
                {l.label && l.mid && <text className="edge-label" x={Math.round(l.mid.x - b.x)} y={Math.round(l.mid.y - 4 - b.y)} textAnchor="middle">{l.label}</text>}</g>;
            })}
          </g>;
        })}
        {scene.lanes.map((lane) => lane.ids.map((id) => {
          const box = scene.boxes[id], node = event.heap[id], tag = scene.tags[id], m = mark(id);
          const arrows = linksFrom(id).map((l) => {
            const d = linkPath(l, scene.boxes);
            return d && <path key={linkKey(l)} className={arrowCls(l)} data-from={l.from} data-to={l.to} d={d} markerEnd={arrowHead(l)}/>;
          });
          if (lane.kind === 'array' && box.matrix) {
            // A 2D array as one grid (structures.ts, matrixSpec): row r is the row array box.matrix.rows[r]. The rows have no
            // boxes of their own, so a cell's change, its crossed-out old value and its access mark are read from that row.
            const { rows, cols } = box.matrix, C = GEOM.cell;
            return <g key={id} className="vnode matrix" data-testid={`box-${id}`} data-x={box.x} data-y={box.y} style={{ transform: `translate(${box.x}px, ${box.y}px)` }}>
              <title>{`${node.type} ${id}: ${rows.length} × ${cols} grid`}</title>
              {tag && <Tag names={tag}/>}
              {rows.map((rid, r) => {
                const items = event.heap[rid]?.items ?? [], before = prev?.heap[rid]?.items;
                return <g key={rid} className="matrix-row" data-row={rid}>
                  {items.map((v, c) => {
                    const o = before?.[c], fresh = m === 'enter' || (!!prev && !before);
                    const cm = fresh ? 'enter' : o && JSON.stringify(o) !== JSON.stringify(v) ? 'changed' : '';
                    const old = cm === 'changed' && o!.kind === 'scalar' && v.kind === 'scalar' ? o : undefined;
                    const ring = ringAt(rid, c), ringW = ring && ring.mode !== 'read' ? 4.2 : 2.2, ringPad = 1 + ringW / 2;
                    return <g key={c} className="cell" data-testid={`cell-${id}-${r}-${c}`}><g key={cm ? `${cm}${event.step}` : 's'} className={cm}>
                      <rect className="cell-box" x={c * C} y={r * C} width={C} height={C}/>
                      <text className="cell-value" x={c * C + C / 2} y={r * C + C / 2 + (old ? 9 : 4)} textAnchor="middle">{fmt(v, 5, nullWord)}</text>
                      {old && <text className="cell-old" data-testid={`old-cell-${id}-${r}-${c}`} x={c * C + C / 2} y={r * C + 14} textAnchor="middle">{fmt(old, 5, nullWord)}</text>}</g>
                      {ring && <g className="access" data-testid={`access-ring-${id}-${r}-${c}`} data-mode={ring.mode} data-exact={ring.exact ? 'yes' : 'no'}>
                        <rect className={`access-ring${ring.mode !== 'read' ? ' strong' : ''}${ring.exact ? '' : ' guess'}`}
                          x={c * C - ringPad} y={r * C - ringPad} width={C + ringPad * 2} height={C + ringPad * 2} rx={4} strokeWidth={ringW}/>
                        {ring.mode !== 'read' && <path className="access-in"
                          d={`M ${c * C + C / 2 - 5} ${r * C - 13} L ${c * C + C / 2 + 5} ${r * C - 13} L ${c * C + C / 2} ${r * C - 6} Z`}/>}
                      </g>}
                    </g>;
                  })}
                  <text className="cell-index" x={-8} y={r * C + C / 2 + 4} textAnchor="end">{r}</text>
                  {/* The step read or wrote the whole row (row = grid[r], grid[r] = [...]): one ring around the row. */}
                  {(() => { const ring = ringAt(id, r), w = ring && ring.mode !== 'read' ? 4.2 : 2.2, pad = 1 + w / 2;
                    return ring && <rect className={`access-ring${ring.mode !== 'read' ? ' strong' : ''}${ring.exact ? '' : ' guess'}`} data-testid={`access-ring-row-${id}-${r}`}
                      data-mode={ring.mode} data-exact={ring.exact ? 'yes' : 'no'}
                      x={-pad} y={r * C - pad} width={cols * C + pad * 2} height={C + pad * 2} rx={4} strokeWidth={w}/>; })()}
                </g>;
              })}
              {Array.from({ length: cols }, (_, c) => <text key={`c${c}`} className="cell-index" x={c * C + C / 2} y={rows.length * C + 13} textAnchor="middle">{c}</text>)}
              {arrows}
            </g>;
          }
          if (lane.kind === 'array') {
            const items = node.items ?? [], omitted = arrayOmitted(node), cells = Math.max(1, items.length + (omitted > 0 ? 1 : 0));
            // A stack is a vertical column, cell 0 at the bottom, top marked; a queue is horizontal with front/back marks.
            // When the recording cut items off, the missing end is the one not marked: the true top/back was not captured.
            const cx = (i: number) => (box.stack ? 0 : i * GEOM.cell);
            // UI step 5: a cell whose plain value just changed shows the old value small and crossed out above the new one.
            const oldCell = (i: number, v: Value) => {
              const o = m === 'changed' ? prev?.heap[id]?.items?.[i] : undefined;
              return o && o.kind === 'scalar' && v.kind === 'scalar' && JSON.stringify(o) !== JSON.stringify(v) ? o : undefined;
            };
            const cy = (i: number) => (box.stack ? box.h - (i + 1) * GEOM.cell : 0);
            return <g key={id} className="vnode" data-testid={`box-${id}`} data-x={box.x} data-y={box.y} style={{ transform: `translate(${box.x}px, ${box.y}px)` }}>
              <title>{`${node.type} ${id}, length ${node.length ?? items.length}`}</title>
              {tag && <Tag names={tag}/>}
              {items.map((v, i) => {
                const arrowed = v.kind === 'ref' && scene.boxes[v.id];
                // Only the cells whose value differs get the flash, not the whole array.
                const cm = m === 'enter' ? 'enter' : m === 'changed' && JSON.stringify(prev?.heap[id]?.items?.[i]) !== JSON.stringify(v) ? 'changed' : '';
                const ring = ringAt(id, i), ringW = ring && ring.mode !== 'read' ? 4.2 : 2.2, ringPad = 1 + ringW / 2;
                return <g key={i} className="cell"><g key={cm ? `${cm}${event.step}` : 's'} className={cm}>
                  <rect className="cell-box" x={cx(i)} y={cy(i)} width={GEOM.cell} height={GEOM.cell}/>
                  <text className="cell-value" x={cx(i) + GEOM.cell / 2} y={cy(i) + GEOM.cell / 2 + (oldCell(i, v) ? 9 : 4)} textAnchor="middle">{arrowed ? '•' : fmt(v, 5, nullWord)}</text>
                  {oldCell(i, v) && <text className="cell-old" data-testid={`old-cell-${id}-${i}`} x={cx(i) + GEOM.cell / 2} y={cy(i) + 14} textAnchor="middle">{fmt(oldCell(i, v)!, 5, nullWord)}</text>}</g>
                  {ring && <g className="access" data-testid={`access-ring-${id}-${i}`} data-mode={ring.mode} data-exact={ring.exact ? 'yes' : 'no'}>
                    <rect className={`access-ring${ring.mode !== 'read' ? ' strong' : ''}${ring.exact ? '' : ' guess'}`} x={cx(i) - ringPad} y={cy(i) - ringPad}
                      width={GEOM.cell + ringPad * 2} height={GEOM.cell + ringPad * 2} rx={4} strokeWidth={ringW}/>
                    {ring.mode !== 'read' && <path className="access-in"
                      d={`M ${cx(i) + GEOM.cell / 2 - 5} ${cy(i) - 13} L ${cx(i) + GEOM.cell / 2 + 5} ${cy(i) - 13} L ${cx(i) + GEOM.cell / 2} ${cy(i) - 6} Z`}/>}
                  </g>}
                  {box.stack
                    ? <text className="cell-index" x={-8} y={cy(i) + GEOM.cell / 2 + 4} textAnchor="end">{i}</text>
                    : <text className="cell-index" x={cellCentre(i)} y={GEOM.cell + 13} textAnchor="middle">{i}</text>}</g>;
              })}
              {items.length === 0 && omitted === 0 && <g className="cell" data-testid="empty-array"><rect className="cell-box empty" width={GEOM.cell} height={GEOM.cell}/>
                <text className="cell-value" x={GEOM.cell / 2} y={GEOM.cell / 2 + 4} textAnchor="middle">[ ]</text><title>{`empty ${node.type}`}</title></g>}
              {omitted > 0 && <g className="cell">
                <rect className="cell-box omitted" x={box.stack ? 0 : items.length * GEOM.cell} y={box.stack ? 0 : 0} width={GEOM.cell} height={GEOM.cell}/>
                <text className="cell-value" x={(box.stack ? 0 : items.length * GEOM.cell) + GEOM.cell / 2} y={GEOM.cell / 2 + 4} textAnchor="middle">…</text>
                <title>{`${omitted} more not captured`}</title></g>}
              {(marks.get(id) ?? []).filter((mk) => items[mk.cell]?.kind !== 'ref').map((mk) => { const x = cellCentre(mk.cell), label = mk.names.join(', ');
                return <g key={`im${mk.cell}`} className={`index-mark${mk.pastEnd ? ' past-end' : ''}`} data-testid={`imark-${id}-${mk.cell}`}>
                  <title>{`${label} = ${mk.cell}${mk.pastEnd ? ', one past the last cell' : ''}`}</title>
                  {mk.pastEnd && <rect className="cell-box past-end" x={mk.cell * GEOM.cell} y={0} width={GEOM.cell} height={GEOM.cell}/>}
                  <path d={`M ${x} ${GEOM.cell + 18} l 5 7 l -10 0 z`}/><text x={x} y={GEOM.cell + 38} textAnchor="middle">{clipText(label, 9)}</text></g>; })}
              {box.stack && items.length > 0 && omitted === 0 && <text className="sq-mark" data-testid="stack-top" x={GEOM.cell + 8} y={cy(items.length - 1) + GEOM.cell / 2 + 4}>top</text>}
              {/* Front and back are marks under the first and last cell, but two marks that would touch are drawn as one caption
                  instead: a one-cell queue used to draw "front" and "back" on top of each other. */}
              {box.queue && items.length > 0 && (() => {
                const fx = cellCentre(0), bx = cellCentre(items.length - 1), gap = Math.abs(bx - fx), need = (MARK_W('front') + MARK_W('back')) / 2;
                const back = items.length > 1 && omitted === 0;
                return !back || gap < need
                  ? <text className="sq-mark" data-testid="queue-front" x={(fx + bx) / 2} y={GEOM.cell + 28} textAnchor="middle">{back ? 'front · back' : 'front'}</text>
                  : <g><text className="sq-mark" data-testid="queue-front" x={fx} y={GEOM.cell + 28} textAnchor="middle">front</text>
                    <text className="sq-mark" data-testid="queue-back" x={bx} y={GEOM.cell + 28} textAnchor="middle">back</text></g>;
              })()}
              {arrows}
            </g>;
          }
          return renderRecord(id, box, node, tag, m, linkField.get(node.type));
        }))}
              {adjGroups.map((g) => {
          const vs = g.vertices.map((id) => scene.boxes[id]).filter(Boolean);
          if (!vs.length) return null;
          const x0 = Math.min(...vs.map((b) => b.x)), y0 = Math.min(...vs.map((b) => b.y));
          return <g key={g.outer} data-testid={`adj-group-${g.outer}`}>
            <text className="adj-caption" data-testid={`adj-caption-${g.outer}`} x={x0} y={y0 - 12}>{`${g.label}: graph, ${g.vertices.length} vertices`}</text>
            {g.vertices.map((id) => renderAdjVertex(id, g))}
          </g>;
        })}
        </g>
        {withVars && <FramesColumn event={event} prev={prev} scene={scene} nullWord={nullWord}/>}
      </svg></div>}
    {(scene.lanes.length > 0 || scene.cards.length > 0) && scene.nulls.length > 0 && <p className="hint">{nullWord}: {scene.nulls.join(', ')}</p>}
    {Object.values(event.heap).some((n) => n.orphan && !n.freed) && <p className="hint" data-testid="orphan-legend">Dashed outline, "unreferenced": {ORPHAN_HINT}</p>}
    {event.unreached_heap && <p className="warning" data-testid="unreached-heap">{cpp
      ? <>{event.unreached_heap.count} live heap block{event.unreached_heap.count === 1 ? '' : 's'} ({event.unreached_heap.bytes.toLocaleString()} bytes) not shown:
        no captured variable or object points to {event.unreached_heap.count === 1 ? 'it' : 'them'} here. They can sit behind freed memory, belong to library
        objects such as strings, or be leaked. The diagram is not the whole heap.</>
      : <>{event.unreached_heap.count} more heap object{event.unreached_heap.count === 1 ? '' : 's'} ({event.unreached_heap.bytes.toLocaleString()} bytes) than
        this snapshot draws: one snapshot draws at most {MAX_DRAWN_NODES} objects, so the rest are left out here. The run continues, and the Heap panel
        lists everything that was drawn.</>}</p>}
    {scene.undrawn.length > 0 && (scene.undrawn.length > 6
      ? <p className="hint" data-testid="undrawn-summary" title={scene.undrawn.map((u) => `${u.id} ${u.type}`).join(', ')}>
        Not drawn on this canvas ({scene.undrawn.length}): {Object.entries(scene.undrawn.reduce<Record<string, number>>((acc, u) => ({ ...acc, [u.type]: (acc[u.type] ?? 0) + 1 }), {}))
          .map(([t, n]) => `${n} ${t}`).join(', ')}. The Heap panel has every object and every cell.</p>
      : <p className="hint">Not drawn here ({scene.undrawn.length}): {scene.undrawn.map((u) => `${u.id} ${u.type}`).join(', ')}. See the Heap panel.</p>)}
  </section>;
});
