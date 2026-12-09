// Export the structures diagram as a picture.
//
// Two ways out, for two jobs. A PNG is a raster of the whole diagram at a chosen scale: one file that opens anywhere,
// good for a slide, a chat or a bug report, and the scale is picked so the file stays a sensible size. A PDF goes through
// the browser's own print engine on a page sized to the diagram, so it stays vector: no pixel limit, sharp at any zoom,
// and a small file for a diagram too big for any raster.
//
// Both export the whole diagram, never the part scrolled into view: the SVG's viewBox is the diagram's full size, so the
// picture is taken from the viewBox and not from the element's on-screen width and height.
const SVG_NS = 'http://www.w3.org/2000/svg';

// The raster budget. 40 million pixels is a 6325-pixel square: enough for a 2x picture of anything a screen shows, and
// far under the point where a browser canvas starts failing to allocate (Chrome refuses past roughly 268 million).
export const PNG_MAX_SIDE = 12000;
export const PNG_MAX_PIXELS = 40_000_000;
export const PNG_PREFERRED_SCALE = 2;
export const PNG_FLOOR_SCALE = 0.2;
// Chrome will not make a page side longer than 200 inches. Past that the PDF is scaled down to fit: it is vector, so
// scaling costs no sharpness, and the whole diagram still lands on one page.
export const PDF_PAGE_LIMIT_PT = 14400;

export interface PngPlan { scale: number; width: number; height: number; refuses: boolean }

// The scale a PNG is drawn at: 2x when the diagram is small enough, then as large as the side and area budgets allow.
// Below the floor the picture would be smaller than the diagram itself, which is not worth a file: it refuses instead,
// and the caller sends the reader to the PDF.
export function pngPlan(width: number, height: number): PngPlan {
  if (!(width > 0) || !(height > 0)) return { scale: 0, width: 0, height: 0, refuses: true };
  const fitSide = PNG_MAX_SIDE / Math.max(width, height), fitArea = Math.sqrt(PNG_MAX_PIXELS / (width * height));
  const wanted = Math.min(PNG_PREFERRED_SCALE, fitSide, fitArea);
  if (wanted < PNG_FLOOR_SCALE) return { scale: wanted, width: 0, height: 0, refuses: true };
  const scale = Math.max(PNG_FLOOR_SCALE, Math.floor(wanted * 20) / 20);   // steps of 5 percent, so the report reads cleanly
  return { scale, width: Math.round(width * scale), height: Math.round(height * scale), refuses: false };
}

export interface PagePlan { pageWidth: number; pageHeight: number; scale: number }

// The PDF page, in points (CSS pixels are 0.75 of a point). A diagram wider than the page limit is scaled to fit.
export function pdfPage(width: number, height: number): PagePlan {
  const w = Math.max(1, width) * 0.75, h = Math.max(1, height) * 0.75;
  const scale = Math.min(1, PDF_PAGE_LIMIT_PT / Math.max(w, h));
  return { pageWidth: Math.round(w * scale * 100) / 100, pageHeight: Math.round(h * scale * 100) / 100, scale };
}

// Every url() in a stylesheet that is not already absolute, made absolute against the sheet it came from. A stylesheet
// copied out of the page and into a picture has to carry its font and image URLs with it.
export function absoluteUrls(css: string, base: string): string {
  return css.replace(/url\((\s*['"]?)([^'")]+)\1\s*\)/g, (all, quote: string, url: string) => {
    if (/^(data:|https?:|blob:|\/)/i.test(url)) return all;
    try { return `url("${new URL(url, base).href}")`; } catch { return all; }
  });
}

function diagram(): SVGSVGElement | null {
  return document.querySelector<SVGSVGElement>('[data-testid="structure-svg"]');
}

// The whole diagram, from the viewBox: the element's width and height are the zoomed, on-screen size.
export function diagramSize(svg: SVGSVGElement): { width: number; height: number } {
  const box = svg.viewBox.baseVal;
  const width = box && box.width ? box.width : svg.clientWidth, height = box && box.height ? box.height : svg.clientHeight;
  return { width: Math.ceil(width), height: Math.ceil(height) };
}

// The custom properties the drawing reads (--ink, --mono, --line ...) are declared on <main>, not on the SVG, so a copy
// of the SVG on its own loses every colour and every font: boxes came out black and labels fell back to a serif face.
// They are read as computed here and written on the copy's root, both as inline style and as a rule in its stylesheet.
function customProperties(): string {
  const host = document.querySelector('main') ?? document.documentElement;
  const computed = getComputedStyle(host), out: string[] = [];
  for (let i = 0; i < computed.length; i++) {
    const name = computed[i];
    if (name.startsWith('--')) out.push(`${name}:${computed.getPropertyValue(name)}`);
  }
  return out.join(';');
}

// The colour the diagram is drawn on: the first ancestor with a background of its own. A picture with a transparent
// background is unreadable as soon as it lands on a page of another colour, so it carries the theme it was drawn in.
export function diagramBackground(svg: Element): string {
  for (let el: Element | null = svg; el; el = el.parentElement) {
    const colour = getComputedStyle(el).backgroundColor;
    if (colour && colour !== 'transparent' && !/rgba\(0,\s*0,\s*0,\s*0\)/.test(colour)) return colour;
  }
  return '#ffffff';
}

// Every stylesheet the page can read, with its URLs made absolute. A cross-origin sheet throws on .cssText and is
// skipped: it could not style the diagram anyway.
function collectCss(): string {
  const parts: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    let text = '';
    try { text = Array.from(sheet.cssRules).map((r) => r.cssText).join('\n'); } catch { continue; }
    if (text) parts.push(absoluteUrls(text, sheet.href ?? document.baseURI));
  }
  return parts.join('\n');
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result)); r.onerror = () => reject(r.error); r.readAsDataURL(blob); });
}

// An SVG loaded through an <img> may not fetch anything, fonts included, so a PNG would fall back to a system font and
// every centred label would shift. The faces are fetched here and carried inside the file as data URIs. If a face cannot
// be fetched the picture still exports, with the fallback font the CSS already names.
async function inlineFonts(css: string): Promise<string> {
  const urls = new Set<string>();
  for (const face of css.match(/@font-face\s*\{[^}]*\}/g) ?? []) {
    for (const m of face.matchAll(/url\((\s*['"]?)([^'")]+)\1\s*\)/g)) if (!m[2].startsWith('data:')) urls.add(m[2]);
  }
  const data = new Map<string, string>();
  await Promise.all(Array.from(urls).slice(0, 24).map(async (url) => {
    try { const r = await fetch(url); if (r.ok) data.set(url, await blobToDataUrl(await r.blob())); } catch { /* the fallback font covers it */ }
  }));
  return css.replace(/url\((\s*['"]?)([^'")]+)\1\s*\)/g, (all, _q: string, url: string) => (data.has(url) ? `url("${data.get(url)}")` : all));
}

// The SVG on its own: the whole diagram at its full size, the page's styling inside it, and no animation, so what comes
// out is the step as it is drawn and not a frame of a transition.
export async function standaloneSvg(opts: { embedFonts: boolean; pixelWidth?: number; pixelHeight?: number }): Promise<{ text: string; width: number; height: number } | null> {
  const svg = diagram();
  if (!svg) return null;
  const { width, height } = diagramSize(svg);
  const clone = svg.cloneNode(true) as SVGSVGElement;
  const vars = customProperties();
  clone.setAttribute('xmlns', SVG_NS);
  clone.setAttribute('width', String(opts.pixelWidth ?? width));
  clone.setAttribute('height', String(opts.pixelHeight ?? height));
  clone.removeAttribute('data-hl');
  clone.removeAttribute('style');
  if (vars) clone.style.cssText = vars;
  let css = `svg{${vars}}\n${collectCss()}\n*{animation:none!important;transition:none!important}`;
  if (opts.embedFonts) css = await inlineFonts(css);
  const style = document.createElementNS(SVG_NS, 'style');
  style.textContent = css;
  clone.insertBefore(style, clone.firstChild);
  return { text: new XMLSerializer().serializeToString(clone), width, height };
}

function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export type DiagramExport = { ok: true; name: string; width: number; height: number; scale: number; bytes: number } | { ok: false; reason: string };

// PNG: the whole diagram, rastered at the planned scale, with the fonts inside the file.
export async function exportDiagramPng(label: string): Promise<DiagramExport> {
  const svg = diagram();
  if (!svg) return { ok: false, reason: 'There is no diagram at this step to export.' };
  const { width, height } = diagramSize(svg);
  const plan = pngPlan(width, height);
  if (plan.refuses) {
    return { ok: false, reason: `This diagram is ${width} by ${height}, too large for a PNG that would still be readable. Use Diagram as PDF: it is vector, so it has no size limit.` };
  }
  try {
    await document.fonts.ready;
    const standalone = await standaloneSvg({ embedFonts: true, pixelWidth: plan.width, pixelHeight: plan.height });
    if (!standalone) return { ok: false, reason: 'There is no diagram at this step to export.' };
    const url = URL.createObjectURL(new Blob([standalone.text], { type: 'image/svg+xml' }));
    const img = new Image();
    img.decoding = 'sync';
    await new Promise<void>((resolve, reject) => { img.onload = () => resolve(); img.onerror = () => reject(new Error('the picture could not be drawn')); img.src = url; });
    const canvas = document.createElement('canvas');
    canvas.width = plan.width; canvas.height = plan.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) { URL.revokeObjectURL(url); return { ok: false, reason: 'This browser would not give a canvas to draw the picture on.' }; }
    ctx.fillStyle = diagramBackground(svg);
    ctx.fillRect(0, 0, plan.width, plan.height);
    ctx.drawImage(img, 0, 0, plan.width, plan.height);
    URL.revokeObjectURL(url);
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!png) return { ok: false, reason: 'The picture was drawn but the browser would not turn it into a PNG.' };
    const name = `${fileBase(label)}.png`;
    download(png, name);
    return { ok: true, name, width: plan.width, height: plan.height, scale: plan.scale, bytes: png.size };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? `The PNG could not be made (${e.message}).` : 'The PNG could not be made.' };
  }
}

export type DiagramPrint = { ok: true; page: PagePlan } | { ok: false; reason: string };

// PDF: the whole diagram on one page, sized to the diagram, printed by the browser. The print window is opened inside the
// click, before any awaiting, because a window opened after an await is blocked as a pop-up.
export async function printDiagram(label: string): Promise<DiagramPrint> {
  const svg = diagram();
  if (!svg) return { ok: false, reason: 'There is no diagram at this step to export.' };
  const { width, height } = diagramSize(svg);
  const page = pdfPage(width, height), background = diagramBackground(svg);
  const win = window.open('', '_blank');
  if (!win) return { ok: false, reason: 'The browser blocked the print window. Allow pop-ups for this page, then try again.' };
  const standalone = await standaloneSvg({ embedFonts: false, pixelWidth: page.pageWidth / 0.75, pixelHeight: page.pageHeight / 0.75 });
  if (!standalone) { win.close(); return { ok: false, reason: 'There is no diagram at this step to export.' }; }
  win.document.open();
  win.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(fileBase(label))} diagram</title>
<style>
  @page { size: ${page.pageWidth}pt ${page.pageHeight}pt; margin: 0 }
  html, body { margin: 0; padding: 0; background: ${background} }
  body { -webkit-print-color-adjust: exact; print-color-adjust: exact }
  svg { display: block; width: ${page.pageWidth}pt; height: ${page.pageHeight}pt }
  .print-hint { font: 13px system-ui, sans-serif; padding: 12px 16px; color: #333 }
  @media print { .print-hint { display: none } }
</style></head><body>${standalone.text}
<p class="print-hint">One page, ${Math.round(page.pageWidth / 72 * 2.54)} by ${Math.round(page.pageHeight / 72 * 2.54)} cm, the whole diagram as vector. In the print dialog choose "Save as PDF" as the destination.</p>
</body></html>`);
  win.document.close();
  const run = () => { try { win.focus(); win.print(); } catch { /* the reader can still print the window by hand */ } };
  if (win.document.readyState === 'complete') setTimeout(run, 60); else win.addEventListener('load', () => setTimeout(run, 60));
  return { ok: true, page };
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

// The recording's own name, without the extension the session exports carry.
export function fileBase(label: string): string {
  return label.replace(/\.trace\.json(\.gz)?$|\.json(\.gz)?$|\.session\.html$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 60) || 'diagram';
}

export function hasDiagram(): boolean {
  return diagram() !== null;
}
// Export the structures diagram as a picture.
//
// Two ways out, for two jobs. A PNG is a raster of the whole diagram at a chosen scale: one file that opens anywhere,
// good for a slide, a chat or a bug report, and the scale is picked so the file stays a sensible size. A PDF goes through
// the browser's own print engine on a page sized to the diagram, so it stays vector: no pixel limit, sharp at any zoom,
// and a small file for a diagram too big for any raster.
//
// Both export the whole diagram, never the part scrolled into view: the SVG's viewBox is the diagram's full size, so the
// picture is taken from the viewBox and not from the element's on-screen width and height.
const SVG_NS = 'http://www.w3.org/2000/svg';

// The raster budget. 40 million pixels is a 6325-pixel square: enough for a 2x picture of anything a screen shows, and
// far under the point where a browser canvas starts failing to allocate (Chrome refuses past roughly 268 million).
export const PNG_MAX_SIDE = 12000;
export const PNG_MAX_PIXELS = 40_000_000;
export const PNG_PREFERRED_SCALE = 2;
export const PNG_FLOOR_SCALE = 0.2;
// Chrome will not make a page side longer than 200 inches. Past that the PDF is scaled down to fit: it is vector, so
// scaling costs no sharpness, and the whole diagram still lands on one page.
export const PDF_PAGE_LIMIT_PT = 14400;

export interface PngPlan { scale: number; width: number; height: number; refuses: boolean }

// The scale a PNG is drawn at: 2x when the diagram is small enough, then as large as the side and area budgets allow.
// Below the floor the picture would be smaller than the diagram itself, which is not worth a file: it refuses instead,
// and the caller sends the reader to the PDF.
export function pngPlan(width: number, height: number): PngPlan {
  if (!(width > 0) || !(height > 0)) return { scale: 0, width: 0, height: 0, refuses: true };
  const fitSide = PNG_MAX_SIDE / Math.max(width, height), fitArea = Math.sqrt(PNG_MAX_PIXELS / (width * height));
  const wanted = Math.min(PNG_PREFERRED_SCALE, fitSide, fitArea);
  if (wanted < PNG_FLOOR_SCALE) return { scale: wanted, width: 0, height: 0, refuses: true };
  const scale = Math.max(PNG_FLOOR_SCALE, Math.floor(wanted * 20) / 20);   // steps of 5 percent, so the report reads cleanly
  return { scale, width: Math.round(width * scale), height: Math.round(height * scale), refuses: false };
}

export interface PagePlan { pageWidth: number; pageHeight: number; scale: number }

// The PDF page, in points (CSS pixels are 0.75 of a point). A diagram wider than the page limit is scaled to fit.
export function pdfPage(width: number, height: number): PagePlan {
  const w = Math.max(1, width) * 0.75, h = Math.max(1, height) * 0.75;
  const scale = Math.min(1, PDF_PAGE_LIMIT_PT / Math.max(w, h));
  return { pageWidth: Math.round(w * scale * 100) / 100, pageHeight: Math.round(h * scale * 100) / 100, scale };
}

// Every url() in a stylesheet that is not already absolute, made absolute against the sheet it came from. A stylesheet
// copied out of the page and into a picture has to carry its font and image URLs with it.
export function absoluteUrls(css: string, base: string): string {
  return css.replace(/url\((\s*['"]?)([^'")]+)\1\s*\)/g, (all, quote: string, url: string) => {
    if (/^(data:|https?:|blob:|\/)/i.test(url)) return all;
    try { return `url("${new URL(url, base).href}")`; } catch { return all; }
  });
}

function diagram(): SVGSVGElement | null {
  return document.querySelector<SVGSVGElement>('[data-testid="structure-svg"]');
}

// The whole diagram, from the viewBox: the element's width and height are the zoomed, on-screen size.
export function diagramSize(svg: SVGSVGElement): { width: number; height: number } {
  const box = svg.viewBox.baseVal;
  const width = box && box.width ? box.width : svg.clientWidth, height = box && box.height ? box.height : svg.clientHeight;
  return { width: Math.ceil(width), height: Math.ceil(height) };
}

// The custom properties the drawing reads (--ink, --mono, --line ...) are declared on <main>, not on the SVG, so a copy
// of the SVG on its own loses every colour and every font: boxes came out black and labels fell back to a serif face.
// They are read as computed here and written on the copy's root, both as inline style and as a rule in its stylesheet.
function customProperties(): string {
  const host = document.querySelector('main') ?? document.documentElement;
  const computed = getComputedStyle(host), out: string[] = [];
  for (let i = 0; i < computed.length; i++) {
    const name = computed[i];
    if (name.startsWith('--')) out.push(`${name}:${computed.getPropertyValue(name)}`);
  }
  return out.join(';');
}

// The colour the diagram is drawn on: the first ancestor with a background of its own. A picture with a transparent
// background is unreadable as soon as it lands on a page of another colour, so it carries the theme it was drawn in.
export function diagramBackground(svg: Element): string {
  for (let el: Element | null = svg; el; el = el.parentElement) {
    const colour = getComputedStyle(el).backgroundColor;
    if (colour && colour !== 'transparent' && !/rgba\(0,\s*0,\s*0,\s*0\)/.test(colour)) return colour;
  }
  return '#ffffff';
}

// Every stylesheet the page can read, with its URLs made absolute. A cross-origin sheet throws on .cssText and is
// skipped: it could not style the diagram anyway.
function collectCss(): string {
  const parts: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    let text = '';
    try { text = Array.from(sheet.cssRules).map((r) => r.cssText).join('\n'); } catch { continue; }
    if (text) parts.push(absoluteUrls(text, sheet.href ?? document.baseURI));
  }
  return parts.join('\n');
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result)); r.onerror = () => reject(r.error); r.readAsDataURL(blob); });
}

// An SVG loaded through an <img> may not fetch anything, fonts included, so a PNG would fall back to a system font and
// every centred label would shift. The faces are fetched here and carried inside the file as data URIs. If a face cannot
// be fetched the picture still exports, with the fallback font the CSS already names.
async function inlineFonts(css: string): Promise<string> {
  const urls = new Set<string>();
  for (const face of css.match(/@font-face\s*\{[^}]*\}/g) ?? []) {
    for (const m of face.matchAll(/url\((\s*['"]?)([^'")]+)\1\s*\)/g)) if (!m[2].startsWith('data:')) urls.add(m[2]);
  }
  const data = new Map<string, string>();
  await Promise.all(Array.from(urls).slice(0, 24).map(async (url) => {
    try { const r = await fetch(url); if (r.ok) data.set(url, await blobToDataUrl(await r.blob())); } catch { /* the fallback font covers it */ }
  }));
  return css.replace(/url\((\s*['"]?)([^'")]+)\1\s*\)/g, (all, _q: string, url: string) => (data.has(url) ? `url("${data.get(url)}")` : all));
}

// The SVG on its own: the whole diagram at its full size, the page's styling inside it, and no animation, so what comes
// out is the step as it is drawn and not a frame of a transition.
export async function standaloneSvg(opts: { embedFonts: boolean; pixelWidth?: number; pixelHeight?: number }): Promise<{ text: string; width: number; height: number } | null> {
  const svg = diagram();
  if (!svg) return null;
  const { width, height } = diagramSize(svg);
  const clone = svg.cloneNode(true) as SVGSVGElement;
  const vars = customProperties();
  clone.setAttribute('xmlns', SVG_NS);
  clone.setAttribute('width', String(opts.pixelWidth ?? width));
  clone.setAttribute('height', String(opts.pixelHeight ?? height));
  clone.removeAttribute('data-hl');
  clone.removeAttribute('style');
  if (vars) clone.style.cssText = vars;
  let css = `svg{${vars}}\n${collectCss()}\n*{animation:none!important;transition:none!important}`;
  if (opts.embedFonts) css = await inlineFonts(css);
  const style = document.createElementNS(SVG_NS, 'style');
  style.textContent = css;
  clone.insertBefore(style, clone.firstChild);
  return { text: new XMLSerializer().serializeToString(clone), width, height };
}

function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export type DiagramExport = { ok: true; name: string; width: number; height: number; scale: number; bytes: number } | { ok: false; reason: string };

// PNG: the whole diagram, rastered at the planned scale, with the fonts inside the file.
export async function exportDiagramPng(label: string): Promise<DiagramExport> {
  const svg = diagram();
  if (!svg) return { ok: false, reason: 'There is no diagram at this step to export.' };
  const { width, height } = diagramSize(svg);
  const plan = pngPlan(width, height);
  if (plan.refuses) {
    return { ok: false, reason: `This diagram is ${width} by ${height}, too large for a PNG that would still be readable. Use Diagram as PDF: it is vector, so it has no size limit.` };
  }
  try {
    await document.fonts.ready;
    const standalone = await standaloneSvg({ embedFonts: true, pixelWidth: plan.width, pixelHeight: plan.height });
    if (!standalone) return { ok: false, reason: 'There is no diagram at this step to export.' };
    const url = URL.createObjectURL(new Blob([standalone.text], { type: 'image/svg+xml' }));
    const img = new Image();
    img.decoding = 'sync';
    await new Promise<void>((resolve, reject) => { img.onload = () => resolve(); img.onerror = () => reject(new Error('the picture could not be drawn')); img.src = url; });
    const canvas = document.createElement('canvas');
    canvas.width = plan.width; canvas.height = plan.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) { URL.revokeObjectURL(url); return { ok: false, reason: 'This browser would not give a canvas to draw the picture on.' }; }
    ctx.fillStyle = diagramBackground(svg);
    ctx.fillRect(0, 0, plan.width, plan.height);
    ctx.drawImage(img, 0, 0, plan.width, plan.height);
    URL.revokeObjectURL(url);
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!png) return { ok: false, reason: 'The picture was drawn but the browser would not turn it into a PNG.' };
    const name = `${fileBase(label)}.png`;
    download(png, name);
    return { ok: true, name, width: plan.width, height: plan.height, scale: plan.scale, bytes: png.size };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? `The PNG could not be made (${e.message}).` : 'The PNG could not be made.' };
  }
}

export type DiagramPrint = { ok: true; page: PagePlan } | { ok: false; reason: string };

// PDF: the whole diagram on one page, sized to the diagram, printed by the browser. The print window is opened inside the
// click, before any awaiting, because a window opened after an await is blocked as a pop-up.
export async function printDiagram(label: string): Promise<DiagramPrint> {
  const svg = diagram();
  if (!svg) return { ok: false, reason: 'There is no diagram at this step to export.' };
  const { width, height } = diagramSize(svg);
  const page = pdfPage(width, height), background = diagramBackground(svg);
  const win = window.open('', '_blank');
  if (!win) return { ok: false, reason: 'The browser blocked the print window. Allow pop-ups for this page, then try again.' };
  const standalone = await standaloneSvg({ embedFonts: false, pixelWidth: page.pageWidth / 0.75, pixelHeight: page.pageHeight / 0.75 });
  if (!standalone) { win.close(); return { ok: false, reason: 'There is no diagram at this step to export.' }; }
  win.document.open();
  win.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(fileBase(label))} diagram</title>
<style>
  @page { size: ${page.pageWidth}pt ${page.pageHeight}pt; margin: 0 }
  html, body { margin: 0; padding: 0; background: ${background} }
  body { -webkit-print-color-adjust: exact; print-color-adjust: exact }
  svg { display: block; width: ${page.pageWidth}pt; height: ${page.pageHeight}pt }
  .print-hint { font: 13px system-ui, sans-serif; padding: 12px 16px; color: #333 }
  @media print { .print-hint { display: none } }
</style></head><body>${standalone.text}
<p class="print-hint">One page, ${Math.round(page.pageWidth / 72 * 2.54)} by ${Math.round(page.pageHeight / 72 * 2.54)} cm, the whole diagram as vector. In the print dialog choose "Save as PDF" as the destination.</p>
</body></html>`);
  win.document.close();
  const run = () => { try { win.focus(); win.print(); } catch { /* the reader can still print the window by hand */ } };
  if (win.document.readyState === 'complete') setTimeout(run, 60); else win.addEventListener('load', () => setTimeout(run, 60));
  return { ok: true, page };
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

// The recording's own name, without the extension the session exports carry.
export function fileBase(label: string): string {
  return label.replace(/\.trace\.json(\.gz)?$|\.json(\.gz)?$|\.session\.html$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 60) || 'diagram';
}

export function hasDiagram(): boolean {
  return diagram() !== null;
}
