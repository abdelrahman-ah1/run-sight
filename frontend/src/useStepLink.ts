// The one place the step and the address bar meet (see steplink.ts for the rules themselves). Replay calls this with
// the playback it already has, so the step still lives only in usePlayback.
import { useEffect, useLayoutEffect, useRef } from 'react';
import { stepIndexFromHash, stepUrl } from './steplink';

/** Writes one step into the address bar in place. Same-origin and same path, so no history entry is added and Back is
 *  left meaning what it meant before the reader stepped. */
function writeStep(step: number): void {
  if (typeof location === 'undefined' || typeof history === 'undefined') return;
  const path = `${location.pathname}${location.search}`;
  const url = stepUrl(path, step);
  if (url === `${path}${location.hash}`) return;
  try {
    history.replaceState(history.state, '', url);
  } catch {
    // A browser that refuses to rewrite this address (an exported session file opened from disk, for one) still
    // replays; only the address bar stops following.
  }
}

// The page load, not the recording, owns the incoming hash: the editor can show one recording after another in the same
// page, and the second one must start at its own first step rather than at the step the first one left in the bar.
let honouredThisPageLoad = false;

/**
 * Opens the recording at the step in the hash and keeps the hash on the step after that.
 * `index` is the current event index from usePlayback and `seek` is its own seek, so this adds no state of its own.
 * `enabled` is false on a page whose recording is not in its address (the editor): there the bar is left alone, because
 * that recording is the reader's own and a step link to it would mean nothing to anyone else.
 */
export function useStepLink(index: number, count: number, seek: (i: number) => void, enabled = true): void {
  const at = useRef(index);
  at.current = index;
  const seekNow = useRef(seek);
  seekNow.current = seek;
  // The hash is read once, when the recording arrives, and the address bar is put in its canonical form straight away:
  // a link to step 99 of a 30-step recording shows step 30 in the bar, not a number the page never used.
  const started = useRef(false);
  useLayoutEffect(() => {
    if (!enabled || started.current || count < 1) return;
    started.current = true;
    if (honouredThisPageLoad) {
      // A recording opened in a page that already had one: step 1, and the bar follows it.
      if (at.current !== 0) seekNow.current(0);
      writeStep(1);
      return;
    }
    honouredThisPageLoad = true;
    const wanted = stepIndexFromHash(location.hash, count);
    if (wanted !== at.current) seekNow.current(wanted);
    writeStep(wanted + 1);
  }, [count]);
  // Every move after that rewrites the hash in place.
  useEffect(() => {
    if (!enabled || !started.current) return;
    writeStep(index + 1);
  }, [enabled, index]);
  // Back, forward and a hand-edited hash land here.
  useEffect(() => {
    if (!enabled) return;
    const onHashChange = () => {
      const wanted = stepIndexFromHash(location.hash, count);
      if (wanted !== at.current) seekNow.current(wanted);
      // A hand-edited or out-of-range hash is rewritten to the step the page actually shows, so the bar never claims a
      // step the reader is not on.
      writeStep(wanted + 1);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [count, enabled]);
}
