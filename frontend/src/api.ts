// The server this page sends runs to: the backend on this computer (local mode), or a public server, where every run is
// sandboxed, each browser has its own limits, and runs may need an invisible Cloudflare Turnstile check first (backend
// /api/visitor). One place for that, shared by the run panel and the growth estimate.

export interface ShareInfo { enabled: boolean; days: number }
export interface ServerInfo { public: boolean; turnstile: string | null; visitor: boolean; paused: string[]; share: ShareInfo | null }

let info: ServerInfo | null = null;
let checking: Promise<void> | null = null;

/** Remember what /api/health said about the server. */
export function noteHealth(body: unknown): ServerInfo {
  const b = (body ?? {}) as { public?: unknown; visitor_check?: { turnstile?: unknown } | null; visitor?: unknown; paused?: unknown; share?: unknown };
  const share = b.share && typeof b.share === 'object' && !Array.isArray(b.share) ? b.share as { enabled?: unknown; days?: unknown } : null;
  info = {
    public: b.public === true,
    turnstile: typeof b.visitor_check?.turnstile === 'string' ? b.visitor_check.turnstile : null,
    visitor: b.visitor === true,
    paused: Array.isArray(b.paused) ? b.paused.filter((x): x is string => typeof x === 'string') : [],
    share: share && typeof share.enabled === 'boolean'
      ? { enabled: share.enabled, days: typeof share.days === 'number' && Number.isFinite(share.days) && share.days > 0 ? share.days : 30 }
      : null,
  };
  return info;
}

/** Is the page on a public server? Before the first answer (or with the server down), judged by the address. */
export function isHosted(): boolean {
  return info?.public ?? !['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
}

/** A run could not start because the browser check failed; the message says what to do. */
export class VisitorCheckError extends Error {}

/** The server's own explanation of a refused request ({"error": {"message"}}), or the status. */
export async function errorText(response: Response): Promise<string> {
  try {
    const message = (await response.clone().json())?.error?.message;
    if (typeof message === 'string' && message) return message;
  } catch { /* not our JSON error */ }
  return `The server answered ${response.status}.`;
}

interface Turnstile { render(el: HTMLElement, options: Record<string, unknown>): string; remove(id: string): void }
declare global { interface Window { turnstile?: Turnstile } }
const TURNSTILE_SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

function loadTurnstile(): Promise<Turnstile> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = TURNSTILE_SCRIPT;
    script.async = true;
    script.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new VisitorCheckError('The browser check did not start. Reload the page.')));
    script.onerror = () => { script.remove(); reject(new VisitorCheckError('The browser check could not load. Check your connection, then reload the page.')); };
    document.head.appendChild(script);
  });
}

// A token from Turnstile. It shows nothing unless it needs the person to click (appearance: interaction-only); then its
// box appears in the corner of the page.
async function turnstileToken(siteKey: string): Promise<string> {
  const turnstile = await loadTurnstile();
  let box = document.getElementById('visitor-check');
  if (!box) {
    box = document.createElement('div');
    box.id = 'visitor-check';
    box.className = 'visitor-check';
    document.body.appendChild(box);
  }
  const where = box;
  return new Promise((resolve, reject) => {
    let id = '';
    const done = () => setTimeout(() => { try { turnstile.remove(id); } catch { /* already gone */ } }, 0);
    const fail = (message: string) => () => { done(); reject(new VisitorCheckError(message)); };
    id = turnstile.render(where, {
      sitekey: siteKey, action: 'visitor', appearance: 'interaction-only',
      callback: (token: string) => { done(); resolve(token); },
      'error-callback': fail('The browser check failed. Reload the page to try again.'),
      'timeout-callback': fail('The browser check timed out. Reload the page to try again.'),
      'unsupported-callback': fail('This browser cannot run the check this site needs. Try an up-to-date browser.'),
    });
  });
}

/** Pass the visitor check when the server needs one and this browser has not passed it yet (or `again`). */
export function ensureVisitor(again = false): Promise<void> {
  if (!info?.turnstile || (info.visitor && !again)) return Promise.resolve();
  if (!checking) {
    const siteKey = info.turnstile;
    checking = (async () => {
      const token = await turnstileToken(siteKey);
      const response = await fetch('/api/visitor', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
      if (!response.ok) throw new VisitorCheckError(await errorText(response));
      if (info) info.visitor = true;
    })().finally(() => { checking = null; });
  }
  return checking;
}

/** Send a POST after the visitor check when needed, and once more if the server says this browser has not passed it
 *  (an expired cookie, a restarted server). `send` builds the request each time. */
async function withVisitor(send: () => Promise<Response>, signal?: AbortSignal): Promise<Response> {
  if (!info) {
    try {
      const health = await fetch('/api/health', { signal });
      if (health.ok) noteHealth(await health.json());
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') throw e;   // the caller reports anything else
    }
  }
  await ensureVisitor();
  let response = await send();
  if (response.status === 403 && info?.turnstile) {
    const code = await response.clone().json().then((j) => j?.error?.code, () => null);
    if (code === 'visitor_check') {
      info.visitor = false;
      await ensureVisitor(true);
      response = await send();
    }
  }
  return response;
}

/** POST a run (JSON) to the server. */
export function postRun(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  return withVisitor(() => fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, signal, body: JSON.stringify(body) }), signal);
}

/** POST a gzipped trace for a share link. The server checks the gzip and stores it for CODEVIZ_SHARE_DAYS.
 *  `extra` carries the one header the visitor-cap confirmation needs. */
export function postGzip(path: string, body: Blob, signal?: AbortSignal, extra?: Record<string, string>): Promise<Response> {
  return withVisitor(() => fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', ...(extra ?? {}) }, signal, body }), signal);
}
