import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import type { Trace } from '../types';
import { answerQuestion, nameQuestions } from '../ask';

// Ask the recording: answers come from the saved trace alone, with no network and no model.
// The answer follows the current step, and every proof line can jump to its step.
export function Ask({ trace, index, onSeek }: { trace: Trace; index: number; onSeek: (i: number) => void }) {
  const [text, setText] = useState(''), [asked, setAsked] = useState('');
  useEffect(() => { setText(''); setAsked(''); }, [trace]);
  const chips = useMemo(() => nameQuestions(trace, index), [trace, index]);
  const result = useMemo(() => (asked ? answerQuestion(trace, index, asked) : null), [trace, index, asked]);

  function submit(e: FormEvent) {
    e.preventDefault();
    if (text.trim()) setAsked(text.trim());
  }
  const ask = (question: string) => { setText(question); setAsked(question); };

  return <section className="panel ask-panel" aria-label="Ask the recording" data-testid="ask-panel">
    <h2>Ask <small>answers from this recording only</small></h2>
    <form className="ask-form" onSubmit={submit}>
      <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Why does y hold 12?"
        aria-label="Question about this step" spellCheck={false} autoComplete="off" maxLength={300}/>
      <button type="submit" className="primary" disabled={!text.trim()}>Ask</button>
    </form>
    {chips.length > 0 && <div className="ask-chips"><span className="hint">Visible names:</span>
      {chips.map((c) => <button type="button" key={c.name} className="ask-chip" onClick={() => ask(c.question)}>{c.name}</button>)}
    </div>}
    {result ? <div className="ask-answer" role="status" data-testid="ask-answer" data-kind={result.kind}>
      <p className={`ask-text ${result.supported ? '' : 'muted'}`} data-testid="ask-text">{result.text}</p>
      {result.proof.length > 0 && <ul className="ask-proof">{result.proof.map((p, i) => <li key={i} data-testid="ask-proof">
        <span>{p.text}</span>
        <span className="ask-proof-meta">
          <small>From {p.fields}{p.line !== undefined ? ` · line ${p.line}` : ''}</small>
          {p.step !== undefined && <button type="button" className="ask-step" onClick={() => onSeek(p.step!)}>Go to step {p.step}</button>}
        </span>
      </li>)}</ul>}
    </div> : <p className="hint">Ask about a value, a shared object, an error, a return value, or a freed node.
      For example: <span className="mono">Why does y hold 12?</span> Answers use only the saved recording.</p>}
  </section>;
}
