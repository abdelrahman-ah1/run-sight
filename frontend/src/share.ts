// Feature 5 (share links): small pure helpers for the /s/<id> viewer, the /embed/<id> embed and the "Create share link" menu action.

export interface SharePath { id: string; embed: boolean }

/** The share id and kind in a path like /s/<id> or /embed/<id>, or null on every other page. Any id text is accepted
 *  here; the server returns the same clear 404 for a malformed, missing or expired link. */
export function sharePath(pathname: string): SharePath | null {
  const match = /^\/(s|embed)\/([^/]+)\/?$/.exec(pathname);
  if (!match) return null;
  let id = match[2];
  try { id = decodeURIComponent(id); } catch { /* keep the raw text; the server answers 404 */ }
  return { id, embed: match[1] === 'embed' };
}

/** What a share link contains and who can read it. `days` is the server's retention setting when known. */
export function shareLinkNotice(days?: number | null): string {
  const kept = typeof days === 'number' && Number.isFinite(days) && days > 0
    ? ` for ${days} ${days === 1 ? 'day' : 'days'}` : '';
  return `A share link keeps a copy of the program source, every captured value and the output on the server${kept}. Anyone with the link can read it.`;
}

/** A full URL for the link input. `origin` is passed in tests; the page uses its own origin. */
export function shareAbsoluteUrl(url: string, origin = typeof location === 'undefined' ? '' : location.origin): string {
  if (/^https?:\/\//i.test(url)) return url;
  return `${origin}${url.startsWith('/') ? '' : '/'}${url}`;
}

/** A date in the one form the share page prints, in UTC so it does not depend on the reader's clock or locale. */
export function shareDateText(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return 'an earlier date';
  return `${new Date(ms).toISOString().slice(0, 10)} (UTC)`;
}

/** The clear line under a new share link. */
export function shareExpiryText(iso: string): string {
  if (!iso) return 'This link expires after 30 days.';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return 'This link expires after 30 days.';
  return `This link works until ${shareDateText(iso)}.`;
}

// The delete token for a link this browser made. It is the only permission the server accepts for an early delete, so
// it stays in this browser: never in the URL (a link is shared, its token is not), never sent anywhere but the delete call.
function deleteKey(id: string): string {
  return `codeviz.share.delete.${id}`;
}

export function rememberDeleteToken(id: string, token: string): void {
  try { localStorage.setItem(deleteKey(id), token); } catch { /* storage blocked: the button stays on the page that made the link */ }
}

export function recallDeleteToken(id: string): string {
  try { return localStorage.getItem(deleteKey(id)) ?? ''; } catch { return ''; }
}

export function forgetDeleteToken(id: string): void {
  try { localStorage.removeItem(deleteKey(id)); } catch { /* nothing to remove */ }
}

function attr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** The iframe snippet for a shared recording: a fixed height, and a link to the full view for readers who want more. */
export function shareEmbedSnippet(embedUrl: string, fullUrl: string): string {
  return `<iframe src="${attr(embedUrl)}" title="RunSight shared recording" width="100%" height="640"`
    + ` style="border:1px solid #d0d5dd;border-radius:12px" loading="lazy"></iframe>\n`
    + `<p><a href="${attr(fullUrl)}" target="_blank" rel="noopener">Open this recording in RunSight</a></p>`;
}
