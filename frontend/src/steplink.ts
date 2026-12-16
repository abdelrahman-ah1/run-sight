// Feature B (deep links): a step in the address bar's hash. `#step=12` opens a recording at step 12, the number the
// step counter shows (the events themselves are 0-based; this module is the only place that converts).
//
// The hash never reaches the server: it is read once when the replay mounts, written back with history.replaceState as
// the reader steps (replaceState, not pushState, so Back returns to the page the reader came from instead of walking
// back through every step), and read again when the browser moves through history.
//
// A link that cannot be honoured still opens a real step: no hash, an empty or malformed one and a number below 1 open
// the first step, and a number past the end opens the last one. Nothing here touches the DOM, so the rules can be
// tested on their own; useStepLink holds the wiring.

import { clampStep } from './replay';

/** The step number in a hash like `#step=12`, or null when there is no hash, it names another anchor, or it is not a
 *  whole number. The step is 1-based, as the counter and the timeline label say. */
export function stepFromHash(hash: string): number | null {
  const match = /^#step=(\d+)$/.exec(hash);
  if (!match) return null;
  const step = Number(match[1]);
  return Number.isSafeInteger(step) ? step : null;
}

/** The event index a hash opens on, for a recording of `count` events. Junk, a missing hash and 0 open the first
 *  step; a number past the end opens the last one. */
export function stepIndexFromHash(hash: string, count: number): number {
  const step = stepFromHash(hash);
  return step === null ? 0 : clampStep(step - 1, count);
}

/** The hash for a 1-based step number, in the one form this page writes. */
export function stepHash(step: number): string {
  return `#step=${Math.max(1, Math.trunc(step))}`;
}

/** A page's path and query with one step as the hash: what replaceState writes, relative so it never leaves the origin. */
export function stepUrl(pathAndSearch: string, step: number): string {
  return `${pathAndSearch.split('#')[0]}${stepHash(step)}`;
}

/** The full address of one step, for the link a reader copies. `href` is the page's own address. */
export function stepLinkUrl(href: string, step: number): string {
  const url = new URL(href);
  url.hash = stepHash(step);
  return url.toString();
}
