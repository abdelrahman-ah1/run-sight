// Feature B (deep links): #step=<n> opens a shared recording at that step, stepping keeps the hash on the step without
// adding history entries, a link that cannot be honoured still opens a real step, and a reader on a shared recording
// can copy a link to the step they are on.
// The backend API is mocked here, as in share.spec.ts: these are the page's own rules.
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { readFileSync } from 'node:fs';

const EXAMPLE = readFileSync(new URL('../public/examples/12_linked_list_insert.trace.json', import.meta.url), 'utf8');
const ID = 'AbC123_-AbC123_-AbC123';   // 22 URL-safe characters
const LAST = (JSON.parse(EXAMPLE) as { events: unknown[] }).events.length;

async function mockHealth(page: Page) {
  await page.route('**/api/health', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({ status: 'ok', public: false, paused: [], visitor_check: null, visitor: false,
      cpp: { available: true }, share: { enabled: true, days: 30 } }),
  }));
}
async function mockShare(page: Page) {
  await page.route(`**/api/shares/${ID}`, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: EXAMPLE }));
}
async function mockClipboard(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true,
      value: { writeText: async (text: string) => { (window as unknown as { copied: string }).copied = text; } } });
  });
}
/** The step the player is really on: the timeline slider's value is the event index the replay is showing. */
const shownStep = (page: Page) => page.getByLabel('Step timeline').inputValue();

test('a #step=12 link opens the shared recording at step 12', async ({ page }) => {
  await mockHealth(page);
  await mockShare(page);
  await page.goto(`/s/${ID}#step=12`);
  await expect(page.getByText(/Step 12 of \d+/).first()).toBeVisible();
  expect(await shownStep(page)).toBe('11');
  await expect(page.locator('.replay-root')).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/s/${ID}#step=12$`));
});

test('the embed page opens at the step in its hash too', async ({ page }) => {
  await mockHealth(page);
  await mockShare(page);
  await page.goto(`/embed/${ID}#step=12`);
  await expect(page.getByTestId('embed-bar')).toBeVisible();
  await expect(page.getByText(/Step 12 of \d+/).first()).toBeVisible();
  expect(await shownStep(page)).toBe('11');
});

test('stepping moves the hash in place: no new history entry, so Back is not flooded', async ({ page }) => {
  await mockHealth(page);
  await mockShare(page);
  await page.goto(`/s/${ID}#step=12`);
  await expect(page.getByText(/Step 12 of \d+/).first()).toBeVisible();
  const entries = await page.evaluate(() => history.length);
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByText(/Step 13 of \d+/).first()).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/s/${ID}#step=13$`));
  await page.getByRole('button', { name: 'Previous', exact: true }).click();
  await expect(page.getByText(/Step 12 of \d+/).first()).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/s/${ID}#step=12$`));
  expect(await page.evaluate(() => history.length)).toBe(entries);
});

test('a hash that cannot be honoured opens a real step: no hash, junk and a number past the end', async ({ page }) => {
  await mockHealth(page);
  await mockShare(page);

  // No hash: the first step, and the address bar is given the step it is showing.
  await page.goto(`/s/${ID}`);
  await expect(page.getByText(`Step 1 of ${LAST}`).first()).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/s/${ID}#step=1$`));

  // Junk: still the first step, not a blank player.
  await page.goto(`/s/${ID}#step=twelve`);
  await expect(page.getByText(`Step 1 of ${LAST}`).first()).toBeVisible();
  await expect(page.locator('.replay-root')).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/s/${ID}#step=1$`));

  // Past the end: the last step, which the bar then shows.
  await page.goto(`/s/${ID}#step=999`);
  await expect(page.getByText(`Step ${LAST} of ${LAST}`).first()).toBeVisible();
  expect(await shownStep(page)).toBe(String(LAST - 1));
  await expect(page).toHaveURL(new RegExp(`/s/${ID}#step=${LAST}$`));
  await expect(page.getByTestId('share-load-error')).toHaveCount(0);
});

test('a hash set later, as Back and Forward do, moves the replay', async ({ page }) => {
  await mockHealth(page);
  await mockShare(page);
  await page.goto(`/s/${ID}#step=12`);
  await expect(page.getByText(/Step 12 of \d+/).first()).toBeVisible();
  await page.evaluate(() => { location.hash = '#step=20'; });
  await expect(page.getByText(/Step 20 of \d+/).first()).toBeVisible();
  expect(await shownStep(page)).toBe('19');
});

test('a reader on a shared recording copies a link to the step they are on', async ({ page }) => {
  await mockHealth(page);
  await mockShare(page);
  await mockClipboard(page);
  await page.goto(`/s/${ID}#step=12`);
  await expect(page.getByText(/Step 12 of \d+/).first()).toBeVisible();
  const button = page.getByTestId('copy-step-link');
  await expect(button).toBeVisible();
  await expect(button).toHaveText('Copy link to this step');
  await button.click();
  await expect(button).toHaveText('Copied');
  expect(await page.evaluate(() => (window as unknown as { copied: string }).copied)).toBe(`http://127.0.0.1:5173/s/${ID}#step=12`);
});

test('the editor leaves the address bar alone: its recording is the reader\'s own, so a stale step never moves it', async ({ page }) => {
  await mockHealth(page);
  await page.route('**/api/examples', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"examples":[]}' }));
  // A hash left over from an earlier recording, as limits.spec.ts and a reader's reload both produce.
  await page.goto('/#step=5');
  await page.getByLabel('Example trace').selectOption('12_linked_list_insert');
  await expect(page.getByText(/Step 1 of \d+/).first()).toBeVisible();
  expect(await shownStep(page)).toBe('0');
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByText(/Step 2 of \d+/).first()).toBeVisible();
  // Stepping writes nothing here, and loading another recording still starts at its first step.
  await expect(page).toHaveURL(/#step=5$/);
  await page.getByLabel('Example trace').selectOption('05_alias');
  await expect(page.getByText(/Step 1 of \d+/).first()).toBeVisible();
  expect(await shownStep(page)).toBe('0');
});

test('the editor page has no step link to copy: its recording is not on a server', async ({ page }) => {
  await mockHealth(page);
  await page.route('**/api/examples', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"examples":[]}' }));
  await page.goto('/');
  await page.getByLabel('Example trace').selectOption('12_linked_list_insert');
  await expect(page.getByText(/Step 1 of \d+/).first()).toBeVisible();
  await expect(page.getByTestId('copy-step-link')).toHaveCount(0);
});
