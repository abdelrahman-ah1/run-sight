import { test, expect } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
// The whole diagram leaves the page: a PNG of the full picture and a vector PDF page sized to it, from the Save or share
// menu, both taken from the diagram's viewBox and not from the part scrolled into view.
const SHOTS = process.env.SHOTS_DIR || 'test-results/screens-export';
mkdirSync(SHOTS, { recursive: true });

const CHAIN = [
  'class Node:',
  '    def __init__(self, v):',
  '        self.v = v',
  '        self.next = None',
  '',
  'head = None',
  'for i in range(24):',
  '    n = Node(i)',
  '    n.next = head',
  '    head = n',
  'print(head.v)',
  '',
].join('\n');

function pngSize(path: string) {
  const bytes = readFileSync(path);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), bytes: bytes.length };
}

async function record(page: import('@playwright/test').Page, source: string) {
  const edit = page.getByRole('button', { name: 'Edit code' });
  if (await edit.isVisible().catch(() => false)) await edit.click();
  await page.getByLabel('Python source code').fill(source);
  await page.getByLabel('Event limit').selectOption('10000');
  await page.getByRole('button', { name: 'Run and record' }).click();
  await expect(page.locator('.run-status')).toContainText('Recorded run:', { timeout: 90000 });
}

test.beforeEach(async ({ context }) => {
  // The print window calls window.print(); headless Chromium has no dialog and a pending print job blocks page.pdf(),
  // so the call is recorded instead of started. Everything else in the window is the real document.
  await context.addInitScript(() => { window.print = () => { (window as unknown as { __printed?: boolean }).__printed = true; }; });
});

test('the whole diagram exports as a PNG bigger than the panel, and as one vector PDF page', async ({ page, browserName }) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/');
  await expect(page.getByTestId('backend-state')).toContainText('Backend online');
  await record(page, CHAIN);
  // A step inside the loop, where the chain is long: the last step of the program has nothing left to draw.
  await page.getByLabel('Step timeline').evaluate((el, val) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(el as HTMLInputElement, String(val));
    (el as HTMLInputElement).dispatchEvent(new Event('input', { bubbles: true }));
  }, 171);
  await expect(page.getByLabel('Step timeline')).toHaveAttribute('aria-valuetext', /Step 172 of/);
  const svg = page.getByTestId('structure-svg');
  await expect(svg).toBeVisible();
  await page.waitForTimeout(200);
  const diagram = await svg.evaluate((el) => {
    const box = (el as SVGSVGElement).viewBox.baseVal;
    return { width: box.width, height: box.height, onScreen: (el as SVGSVGElement).clientWidth };
  });
  const panel = await page.locator('.structure-scroll').boundingBox();
  // The diagram is wider than the panel, so a viewport screenshot would cut it: that is what this export is for.
  expect(diagram.width).toBeGreaterThan((panel?.width ?? 0) + 100);

  await page.getByTestId('export-menu').click();
  const [png] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Diagram as PNG' }).click()]);
  const pngPath = `${SHOTS}/${png.suggestedFilename()}`;
  await png.saveAs(pngPath);
  const size = pngSize(pngPath);
  // The whole diagram, at least at 1x, with its shape kept.
  expect(size.width).toBeGreaterThanOrEqual(Math.round(diagram.width));
  expect(size.width / size.height).toBeCloseTo(diagram.width / diagram.height, 1);
  await expect(page.getByTestId('export-notice')).toContainText('the whole diagram');

  await page.getByTestId('export-menu').click();
  const [popup] = await Promise.all([page.waitForEvent('popup'), page.getByRole('button', { name: 'Diagram as PDF' }).click()]);
  await popup.waitForLoadState('load');
  // The window the reader gets, printing the whole diagram on one page sized to it. The app prints a moment after the
  // window's load (it waits for the layout to settle), so the flag is polled until the print call has happened rather
  // than read once right after load: that read raced the app and lost on CI.
  await expect.poll(() => popup.evaluate(() => (window as unknown as { __printed?: boolean }).__printed), { timeout: 15000 }).toBe(true);
  const pageSize = await popup.evaluate(() => getComputedStyle(document.body).getPropertyValue('--none') === '' ? document.querySelector('svg')?.getBoundingClientRect().width : 0);
  expect(pageSize).toBeGreaterThan(500);
  // Playwright's page.pdf only exists in headless chromium, so the PDF path cannot be exercised in firefox or webkit.
  if (browserName === 'chromium') {
    await popup.pdf({ path: `${SHOTS}/diagram.pdf`, preferCSSPageSize: true, printBackground: true });
    const pdfBytes = readFileSync(`${SHOTS}/diagram.pdf`);
    expect(pdfBytes.length).toBeGreaterThan(5000);
    expect(pdfBytes.subarray(0, 5).toString()).toBe('%PDF-');
    // One page, and the page carries the diagram rather than an empty sheet.
    expect((pdfBytes.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length).toBe(1);
  }
});

async function seek(page: import('@playwright/test').Page, val: string) {
  await page.getByLabel('Step timeline').evaluate((el, v) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(el as HTMLInputElement, String(v));
    (el as HTMLInputElement).dispatchEvent(new Event('input', { bubbles: true }));
  }, val);
  await page.waitForTimeout(200);
}

test('the picture carries the theme it was drawn in', async ({ page }) => {
  test.setTimeout(90000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/');
  await expect(page.getByTestId('backend-state')).toContainText('Backend online');
  await record(page, CHAIN);
  await seek(page, '171');
  await expect(page.getByTestId('structure-svg')).toBeVisible();
  const main = page.locator('main');
  const wasDark = (await main.getAttribute('data-theme')) === 'dark';
  // One export in the theme the app starts in, then the same diagram in the other theme.
  await page.getByTestId('export-menu').click();
  const [before] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Diagram as PNG' }).click()]);
  await before.saveAs(`${SHOTS}/theme-before.png`);
  await page.getByRole('button', { name: wasDark ? 'Light mode' : 'Dark mode' }).click();
  await page.waitForTimeout(200);
  await expect(main).toHaveAttribute('data-theme', wasDark ? 'light' : 'dark');
  await page.getByTestId('export-menu').click();
  const [after] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Diagram as PNG' }).click()]);
  await after.saveAs(`${SHOTS}/light.png`);
  const a = pngSize(`${SHOTS}/theme-before.png`), b = pngSize(`${SHOTS}/light.png`);
  // Same drawing both times, so the size is the same and only the ink changes.
  expect(b.width).toBeGreaterThan(1000);
  expect(b.width).toBe(a.width);
  expect(b.height).toBe(a.height);
  expect(readFileSync(`${SHOTS}/light.png`).equals(readFileSync(`${SHOTS}/theme-before.png`))).toBe(false);
});

test('with no diagram in the page the export says so instead of writing an empty picture', async ({ page }) => {
  test.setTimeout(90000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/');
  await expect(page.getByTestId('backend-state')).toContainText('Backend online');
  await record(page, CHAIN);
  // The guard behind the button: a recorded run always draws a frame, so the only way to reach the missing-diagram
  // branch is a page whose diagram is not there. It must say so rather than hand back a blank picture.
  await page.evaluate(() => document.querySelector('[data-testid="structure-svg"]')?.remove());
  await page.getByTestId('export-menu').click();
  await page.getByRole('button', { name: 'Diagram as PNG' }).click();
  await expect(page.getByTestId('export-notice')).toContainText('no diagram at this step');
});
