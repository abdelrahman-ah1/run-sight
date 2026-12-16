// Feature 5 (Phases 5.3 and 5.4): Create share link in the Save or share menu, the read-only /s/<id> viewer and the /embed/<id> page.
// The backend API is mocked in these browser tests; backend/tests/test_shares.py covers the real store and API.
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const EXAMPLE = readFileSync(new URL('../public/examples/05_alias.trace.json', import.meta.url), 'utf8');
const ID = 'AbC123_-AbC123_-AbC123';   // 22 URL-safe characters

async function mockHealth(page: Page, share: { enabled: boolean; days: number }) {
  await page.route('**/api/health', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ status: 'ok', public: false, paused: [], visitor_check: null, visitor: false,
      cpp: { available: true }, share }),
  }));
}
async function mockExamples(page: Page) {
  await page.route('**/api/examples', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"examples":[]}' }));
}

test('Save or share makes a share link from a gzip trace and shows the link, expiry, embed code and notice', async ({ page }) => {
  await mockHealth(page, { enabled: true, days: 30 });
  await mockExamples(page);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true,
      value: { writeText: async (text: string) => { (window as unknown as { copied: string }).copied = text; } } });
    // Playwright cannot read the body of a request whose body is a Blob in Chromium or WebKit (microsoft/playwright
    // #6479, #37144), so keep a copy of what the page sends here instead: the bytes are the same ones on the wire.
    const post = window.fetch;
    (window as unknown as { uploads: number[][] }).uploads = [];
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init && typeof init.body === 'object' && init.body instanceof Blob) {
        (window as unknown as { uploads: number[][] }).uploads.push(Array.from(new Uint8Array(await init.body.arrayBuffer())));
      }
      return post(input, init);
    };
  });
  let encoding = '';
  await page.route('**/api/shares', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    encoding = route.request().headers()['content-encoding'] ?? '';
    await route.fulfill({
      status: 201, contentType: 'application/json',
      body: JSON.stringify({ id: ID, url: `/s/${ID}`, embed_url: `/embed/${ID}`, expires_at: '2027-01-14T23:30:00Z' }),
    });
  });

  await page.goto('/');
  await page.getByLabel('Example trace').selectOption('05_alias');
  await expect(page.getByText(/Step 1 of \d+/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Save or share' }).click();
  await expect(page.getByRole('button', { name: 'Create share link' })).toBeVisible();
  await page.getByRole('button', { name: 'Create share link' }).click();

  await expect(page.getByTestId('share-result')).toBeVisible();
  await expect(page.getByTestId('share-link')).toHaveValue(`http://127.0.0.1:5173/s/${ID}`);
  await expect(page.getByTestId('share-expiry')).toContainText('2027-01-14 (UTC)');
  await expect(page.getByTestId('share-result')).toContainText('Anyone with the link can read it.');
  await expect(page.getByTestId('share-result')).toContainText('30 days');

  expect(encoding).toBe('gzip');
  const body = await page.evaluate(() => (window as unknown as { uploads: number[][] }).uploads[0] ?? null);
  expect(body).not.toBeNull();
  const sent = JSON.parse(gunzipSync(Buffer.from(body!)).toString('utf8'));
  expect(sent.schema_version).toBe('codeviz.trace/1.0');
  expect(sent.source).toContain('b = a');
  await expect(page.getByTestId('share-error')).toHaveCount(0);

  // Copy embed code: an iframe at a fixed height, plus a link to the full view.
  await expect(page.getByTestId('embed-code')).toHaveValue(new RegExp(`<iframe src="http://127.0.0.1:5173/embed/${ID}"`));
  await expect(page.getByTestId('embed-code')).toHaveValue(/height="640"/);
  await expect(page.getByTestId('embed-code')).toHaveValue(new RegExp(`href="http://127.0.0.1:5173/s/${ID}"`));
  await page.getByRole('button', { name: 'Copy embed code' }).click();
  await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();
  const copied = await page.evaluate(() => (window as unknown as { copied: string }).copied);
  expect(copied).toContain(`<iframe src="http://127.0.0.1:5173/embed/${ID}"`);
  expect(copied).toContain('height="640"');
  expect(copied).toContain(`<a href="http://127.0.0.1:5173/s/${ID}"`);
});

test('Create share link is hidden when the server has sharing off', async ({ page }) => {
  await mockHealth(page, { enabled: false, days: 30 });
  await mockExamples(page);
  await page.goto('/');
  await page.getByLabel('Example trace').selectOption('05_alias');
  await expect(page.getByText(/Step 1 of \d+/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Save or share' }).click();
  await expect(page.getByRole('button', { name: 'Export session (.html)' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create share link' })).toHaveCount(0);
});

test('/s/<id> loads the stored recording read-only, with no editor, loader or Save menu', async ({ page }) => {
  await mockHealth(page, { enabled: true, days: 30 });
  await page.route(`**/api/shares/${ID}`, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: EXAMPLE }));
  await page.goto(`/s/${ID}`);
  await expect(page.getByText(/Step 1 of \d+/).first()).toBeVisible();
  await expect(page.locator('.recording-name')).toContainText('Shared recording');
  // Using the site means accepting its three documents, said once in the footer with a link to each.
  const acceptance = page.locator('.rs-acceptance');
  await expect(acceptance).toContainText('By using RunSight you accept the');
  await expect(acceptance.getByRole('link', { name: 'terms of use' })).toHaveAttribute('href', '/terms');
  await expect(acceptance.getByRole('link', { name: 'privacy notice' })).toHaveAttribute('href', '/privacy');
  await expect(acceptance.getByRole('link', { name: 'cookies page' })).toHaveAttribute('href', '/cookies');
  await expect(page.getByTestId('share-notice')).toContainText('A share link keeps a copy');
  await expect(page.getByTestId('share-notice')).toContainText('Anyone with the link can read it.');
  await expect(page.getByLabel('Python source code')).toHaveCount(0);
  await expect(page.getByLabel('Example trace')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save or share' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Last', exact: true }).click();
  await expect(page.getByText(/Step \d+ of \d+/).first()).toBeVisible();
});

test('missing and expired share links show a clear message and no replay controls', async ({ page }) => {
  await mockHealth(page, { enabled: true, days: 30 });
  await page.route('**/api/shares/**', (route) => route.fulfill({
    status: 404, contentType: 'application/json',
    body: JSON.stringify({ error: { code: 'share_not_found', message: 'This share link does not exist or has expired.' } }),
  }));
  for (const path of [`/s/${'A'.repeat(22)}`, `/s/${'B'.repeat(22)}`, `/embed/${'C'.repeat(22)}`]) {
    await page.goto(path);
    const alert = page.getByTestId('share-load-error');
    await expect(alert).toBeVisible();
    await expect(alert).toContainText('This share link does not exist or has expired.');
    await expect(alert.getByRole('link', { name: 'Open the main page' })).toHaveAttribute('href', '/');
    await expect(page.locator('.replay-root')).toHaveCount(0);
    await expect(page.getByLabel('Example trace')).toHaveCount(0);
  }
});

test('/embed/<id> is a minimal replay with no analytics or visitor cookie, a full-view link, and no overflow on a phone', async ({ page, context }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.route(`**/api/shares/${ID}`, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: EXAMPLE }));
  const requests: string[] = [], errors: string[] = [], responses: { url: string; status: number }[] = [];
  page.on('request', (r) => requests.push(r.url()));
  page.on('response', (r) => responses.push({ url: r.url(), status: r.status() }));
  page.on('pageerror', (e) => errors.push(String(e)));

  await page.goto(`/embed/${ID}`);
  await expect(page.getByText(/Step 1 of \d+/).first()).toBeVisible();
  await expect(page.getByTestId('embed-bar')).toContainText('Shared recording');
  // The brand mark is the embed's only image: the file arrived (200, not a blocked or missing request) and the browser
  // decoded it, which an empty or refused answer cannot do.
  const mark = page.getByTestId('embed-brand-logo');
  await expect(mark).toBeVisible();
  await expect(mark).toHaveAttribute('alt', 'RunSight');
  await expect(mark).toHaveAttribute('src', /^\/brand\/runsight-logo(-dark)?\.svg$/);
  expect(await mark.evaluate((img: HTMLImageElement) => img.complete)).toBe(true);
  expect(await mark.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  expect(await mark.evaluate((img: HTMLImageElement) => img.naturalHeight)).toBeGreaterThan(0);
  expect(await mark.evaluate((img: HTMLImageElement) => Math.round(img.getBoundingClientRect().height))).toBe(24);
  expect(responses.filter((r) => /\/brand\/runsight-logo(-dark)?\.svg$/.test(r.url)).map((r) => r.status)).toEqual([200]);
  await expect(page.getByTestId('full-view-link')).toHaveAttribute('href', `/s/${ID}`);
  await expect(page.getByTestId('full-view-link')).toHaveText('Open full view');
  await expect(page.locator('header')).toHaveCount(0);
  await expect(page.locator('footer')).toHaveCount(0);
  await expect(page.getByTestId('share-notice')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save or share' })).toHaveCount(0);
  await expect(page.getByLabel('Python source code')).toHaveCount(0);
  await expect(page.getByLabel('Example trace')).toHaveCount(0);
  await expect(page.locator('.recording-name')).toContainText('Shared recording');
  await expect(page.locator('main')).toHaveAttribute('data-theme', 'light');
  await expect(page.locator('.source-panel')).toBeVisible();
  await expect(page.getByTestId('structure-svg')).toBeVisible();
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByText(/Step 2 of \d+/).first()).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Heap' })).toBeVisible();

  expect(requests.filter((u) => /googletagmanager|clarity\.ms|google-analytics|doubleclick|bing\.com/.test(u))).toEqual([]);
  expect(requests.filter((u) => !u.startsWith('http://127.0.0.1:5173/'))).toEqual([]);
  expect((await context.cookies()).filter((c) => c.name === 'codeviz_visitor')).toEqual([]);

  // Phone width inside a narrow iframe: nothing scrolls sideways.
  await page.setViewportSize({ width: 360, height: 640 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // Dark theme follows the system in the embed too.
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.reload();
  await expect(page.locator('main')).toHaveAttribute('data-theme', 'dark');
  // A reload keeps the step the reader was on: the address bar carries it (feature B, steplink.spec.ts).
  await expect(page.getByText(/Step 2 of \d+/).first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('a share creation failure is shown and does not replace the replay', async ({ page }) => {
  await mockHealth(page, { enabled: true, days: 30 });
  await mockExamples(page);
  await page.route('**/api/shares', (route) => route.fulfill({
    status: 507, contentType: 'application/json',
    body: JSON.stringify({ error: { code: 'shares_full', message: 'Share storage is full right now. Try again later.' } }),
  }));
  await page.goto('/');
  await page.getByLabel('Example trace').selectOption('05_alias');
  await expect(page.getByText(/Step 1 of \d+/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Save or share' }).click();
  await page.getByRole('button', { name: 'Create share link' }).click();
  await expect(page.getByTestId('share-error')).toContainText('Share storage is full right now');
  await expect(page.getByTestId('share-result')).toHaveCount(0);
  await expect(page.getByText(/Step 1 of \d+/).first()).toBeVisible();
});
