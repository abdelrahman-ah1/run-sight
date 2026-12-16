import type { usePlayback } from '../usePlayback';
import { nextStop, prevStop } from '../breakpoints';
import { stepBackOver, stepOut, stepOver } from '../stepping';
import type { TraceEvent } from '../types';
import { useEffect, useMemo, useState } from 'react';
import { stepLinkUrl } from '../steplink';
import { timelineMarks } from '../timelinemarks';
// Small inline icons (Unicode media symbols render as colour emoji on some systems). Decorative: each button keeps its
// text or aria-label, so its accessible name is unchanged.
export const ICONS = { first: 'M3 3h2v10H3zM13 3v10L6 8z', last: 'M11 3h2v10h-2zM3 3v10l7-5z', prev: 'M11 3v10L4 8z', next: 'M5 3v10l7-5z',
  play: 'M5 3v10l8-5z', pause: 'M4 3h3v10H4zM9 3h3v10H9z',
  // Fullscreen: arrows out of the corners; exit: arrows back into them.
  expand: 'M2 6V2h4M2 2l4.5 4.5M14 10v4h-4M14 14l-4.5-4.5',
  compress: 'M6 2v4H2M6 6L1.5 1.5M10 14v-4h4M10 10l4.5 4.5' };
export const Icon = ({ d }: { d: string }) => <svg className="icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"><path d={d}/></svg>;

export function Controls({ playback: p, count, stops = [], events = [], stepLink = false }: { playback: ReturnType<typeof usePlayback>; count: number; stops?: readonly number[]; events?: readonly TraceEvent[]; stepLink?: boolean }) {
  // Visualization plan D1: step over a call, back over one, or out of the current function, as in a debugger.
  const over = stepOver(events, p.index), back = stepBackOver(events, p.index), out = stepOut(events, p.index);
  const go = (i: number | undefined) => { if (i !== undefined) p.seek(i); };
  const marks = useMemo(() => timelineMarks(events), [events]);
  // Feature B: the address bar already holds this step (useStepLink writes it there), so copying is one line here.
  const [copied, setCopied] = useState<'' | 'done' | 'failed'>('');
  useEffect(() => { if (!copied) return; const t = window.setTimeout(() => setCopied(''), 3000); return () => window.clearTimeout(t); }, [copied]);
  const copyStep = async () => {
    try { await navigator.clipboard.writeText(stepLinkUrl(location.href, p.index + 1)); setCopied('done'); }
    catch { setCopied('failed'); }
  };
  // Previous and Next are the main actions, so they are the largest and Next carries the accent. First and Last are
  // compact; the debugger steps are quieter; the breakpoint jumps appear only when a breakpoint stops somewhere.
  const atStart = !count || p.index === 0, atEnd = !count || p.index === count - 1;
  return <section className="controls" aria-label="Playback controls"><div className="control-buttons">
    <span className="step-main">
      <button className="icon-button" onClick={() => p.seek(0)} disabled={atStart} aria-label="First" title="First step"><Icon d={ICONS.first}/></button>
      <button className="step-big" onClick={() => p.seek(p.index - 1)} disabled={atStart}><Icon d={ICONS.prev}/> Previous</button>
      {/* Only in the phone's bottom bar, where the timeline label is scrolled away. The slider already announces it. */}
      <span className="step-count" aria-hidden="true">{count ? `${p.index + 1}/${count}` : ''}</span>
      <button className="step-big primary" onClick={() => p.seek(p.index + 1)} disabled={atEnd}>Next <Icon d={ICONS.next}/></button>
      <button className="icon-button" onClick={() => p.seek(count - 1)} disabled={atEnd} aria-label="Last" title="Last step"><Icon d={ICONS.last}/></button>
      <button className="play-button" onClick={p.toggle} disabled={count < 2}><Icon d={p.playing ? ICONS.pause : ICONS.play}/> <span className="btn-label">{p.playing ? 'Pause'
        : p.index === count - 1 && count > 1 ? 'Replay' : 'Play'}</span></button>
    </span>
    {events.length > 0 && <span className="step-group" role="group" aria-label="Debugger stepping">
      <button onClick={() => go(back)} disabled={back === undefined} title="Go back to the previous step in this function, skipping the insides of calls">Back over</button>
      <button onClick={() => go(over)} disabled={over === undefined} title="Run to the next step in this function: a call on this line is skipped as a whole">Step over</button>
      <button onClick={() => go(out)} disabled={out === undefined} title="Run until this function has returned to its caller">Step out</button>
    </span>}
    {stops.length > 0 && <span className="step-group" role="group" aria-label="Breakpoints">
      <button onClick={p.prevBreak} disabled={prevStop(stops, p.index) === undefined} aria-label="Previous breakpoint"
        title="Jump to the previous recorded stop on a breakpoint line"><span aria-hidden="true">◂</span> Breakpoint</button>
      <button onClick={p.nextBreak} disabled={nextStop(stops, p.index) === undefined} aria-label="Next breakpoint"
        title="Jump to the next recorded stop on a breakpoint line">Breakpoint <span aria-hidden="true">▸</span></button>
    </span>}
  </div><div className="timeline">
    {/* Speed sits on the label row: as its own item it wrapped onto a second line below about 1100px. */}
    <div className="timeline-head"><span className="timeline-step"><label htmlFor="step">{count ? `Step ${p.index + 1} of ${count}` : 'No steps'}</label>
      {stepLink && count > 0 && <button type="button" className="link-button step-link" data-testid="copy-step-link"
        title={copied === 'failed' ? 'This browser would not copy. Copy the address from the address bar instead.'
          : `Copies a link that opens this recording at step ${p.index + 1}`}
        onClick={() => void copyStep()}>{copied === 'done' ? 'Copied' : copied === 'failed' ? 'Copy failed' : 'Copy link to this step'}</button>}</span>
      <label className="speed">Speed<select aria-label="Playback speed" value={p.speed} onChange={(e) => p.setSpeed(Number(e.target.value))}>
        {[0.5, 1, 2, 4, 8].map((speed) => <option value={speed} key={speed}>{speed} steps/s</option>)}</select></label></div>
    <input id="step" aria-label="Step timeline" aria-valuetext={count ? `Step ${p.index + 1} of ${count}` : undefined} type="range" min="0" max={Math.max(0, count - 1)} value={p.index} disabled={count < 2} onChange={(e) => p.seek(Number(e.target.value))}/>
    {marks.length > 0 && count > 1 && <div className="timeline-marks" data-testid="timeline-marks">{marks.map((m) => <button type="button" key={m.index}
      className={`tl-mark ${m.kind}`} tabIndex={-1} data-kind={m.kind} style={{ left: `${(m.index / (count - 1)) * 100}%` }} title={`Step ${m.index + 1}: ${m.label}`}
      aria-label={`Jump to step ${m.index + 1}: ${m.label}`} onClick={() => p.seek(m.index)}/>)}</div>}</div>
  </section>;
}
