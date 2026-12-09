import { describe, expect, it } from 'vitest';
import { PNG_MAX_PIXELS, PNG_MAX_SIDE, PDF_PAGE_LIMIT_PT, absoluteUrls, fileBase, pdfPage, pngPlan } from '../src/exportdiagram';

describe('the PNG scale', () => {
  it('draws a diagram that fits at twice its size', () => {
    expect(pngPlan(800, 400)).toEqual({ scale: 2, width: 1600, height: 800, refuses: false });
  });

  it('comes down from 2x to stay inside the side and the pixel budget', () => {
    const plan = pngPlan(6000, 2000);
    expect(plan.refuses).toBe(false);
    expect(plan.scale).toBeLessThan(2);
    expect(plan.width).toBeLessThanOrEqual(PNG_MAX_SIDE);
    expect(plan.width * plan.height).toBeLessThanOrEqual(PNG_MAX_PIXELS);
  });

  it('keeps the whole diagram in the picture, never a crop', () => {
    const plan = pngPlan(9000, 3000);
    expect(plan.width / plan.height).toBeCloseTo(3, 2);
  });

  it('refuses a diagram too big to be worth a raster and sends the reader to the PDF', () => {
    const plan = pngPlan(120000, 40000);
    expect(plan.refuses).toBe(true);
    expect(plan.width).toBe(0);
  });

  it('refuses a diagram with no size rather than making an empty file', () => {
    expect(pngPlan(0, 0).refuses).toBe(true);
    expect(pngPlan(0, 500).refuses).toBe(true);
  });
});

describe('the PDF page', () => {
  it('is the diagram size in points, one page, nothing cropped', () => {
    const page = pdfPage(1200, 800);
    expect(page).toEqual({ pageWidth: 900, pageHeight: 600, scale: 1 });
  });

  it('scales a diagram past the page limit down to it, keeping the shape', () => {
    const page = pdfPage(40000, 10000);
    expect(page.scale).toBeLessThan(1);
    expect(Math.max(page.pageWidth, page.pageHeight)).toBeCloseTo(PDF_PAGE_LIMIT_PT, 1);
    expect(page.pageWidth / page.pageHeight).toBeCloseTo(4, 2);
  });

  it('never asks for a page of zero', () => {
    expect(pdfPage(0, 0).pageWidth).toBeGreaterThan(0);
  });
});

describe('the stylesheet a picture carries', () => {
  it('makes a relative font URL absolute against the sheet it came from', () => {
    expect(absoluteUrls('@font-face{src:url(./inter.woff2)}', 'https://x.test/assets/app.css')).toBe('@font-face{src:url("https://x.test/assets/inter.woff2")}');
  });

  it('leaves data, absolute and root-relative URLs alone', () => {
    const css = 'a{background:url(data:image/png;base64,AA)}b{background:url(https://y.test/a.png)}c{background:url(/assets/c.png)}';
    expect(absoluteUrls(css, 'https://x.test/')).toBe(css);
  });
});

describe('the file name', () => {
  it('drops the session extension and keeps the recording name', () => {
    expect(fileBase('01_scalars.trace.json')).toBe('01_scalars');
    expect(fileBase('quicksort.json.gz')).toBe('quicksort');
  });

  it('never produces an empty or path-like name', () => {
    expect(fileBase('///')).toBe('diagram');
    expect(fileBase('../../etc/passwd')).toBe('etc-passwd');
  });
});
