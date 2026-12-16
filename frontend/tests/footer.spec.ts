// The footer's shape: one legal row (the copyright, then the acceptance sentence with its three links at the far end)
// over a quieter line of build facts, and the version numbers read from the files that own them rather than typed here.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
// The app version has one home and the footer must agree with it: package.json, read here the same way the build reads it.
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
const APP_VERSION_SHORT = pkg.version.split('.').slice(0, 2).join('.');

const footerOf = (page: import('@playwright/test').Page) => page.locator('footer').first();

test('the footer is one legal row over a quieter line of build facts', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expect(footerOf(page)).toBeVisible();
  // One measurement of the whole footer, in page coordinates, so nothing moves under the numbers.
  const look = await page.evaluate(() => {
    const f = document.querySelector('footer')!;
    const box = (sel: string) => { const r = f.querySelector(sel)!.getBoundingClientRect(); return { x: r.x, y: r.y + window.scrollY, right: r.right, bottom: r.bottom + window.scrollY, w: r.width }; };
    const legal = f.querySelector('.rs-legal') as HTMLElement, build = f.querySelector('.rs-build') as HTMLElement, copy = f.querySelector('.rs-copyright') as HTMLElement;
    return { legal: box('.rs-legal'), copy: box('.rs-copyright'), accept: box('.rs-acceptance'), build: box('.rs-build'),
      sizes: { build: parseFloat(getComputedStyle(build).fontSize), legal: parseFloat(getComputedStyle(copy).fontSize), opacity: Number(getComputedStyle(build).opacity) },
      legalDisplay: getComputedStyle(legal).display };
  });
  // One row: the copyright and the acceptance sentence share a line, the sentence ending at the row's far edge.
  expect(look.legalDisplay).toBe('flex');
  expect(Math.abs(look.accept.y - look.copy.y)).toBeLessThanOrEqual(2);
  expect(look.legal.right - look.accept.right).toBeLessThanOrEqual(2);
  expect(look.copy.x - look.legal.x).toBeLessThanOrEqual(2);
  // The build facts are the second line, and quieter than the legal row.
  expect(look.build.y).toBeGreaterThan(look.copy.y + 4);
  expect(look.sizes.build).toBeLessThan(look.sizes.legal);
  expect(look.sizes.opacity).toBeLessThan(1);
  // The three links are there, point where they say, and take focus in order.
  const links = page.locator('footer .rs-acceptance a');
  await expect(links).toHaveCount(3);
  expect(await links.evaluateAll((els) => els.map((e) => e.getAttribute('href')))).toEqual(['/terms', '/privacy', '/cookies']);
  for (const link of await links.all()) { await link.focus(); await expect(link).toBeFocused(); }
  // The wording still carries the acceptance, not a bare list of links.
  await expect(page.locator('footer .rs-acceptance')).toContainText('By using RunSight you accept the');
  // The numbers are read, not typed: the app version matches package.json, and the trace line names a version.
  await expect(page.locator('footer .rs-build')).toContainText(`RunSight v${APP_VERSION_SHORT}`);
  await expect(page.locator('footer .rs-build')).toContainText(/Trace v\d+\.\d+ \(Python and C\+\+\)/);
});

test('at phone width the legal row stacks and the page keeps its width', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto('/');
  await expect(footerOf(page)).toBeVisible();
  const stacked = await page.evaluate(() => {
    const f = document.querySelector('footer')!;
    const b = (sel: string) => { const r = f.querySelector(sel)!.getBoundingClientRect(); return { y: r.y + window.scrollY, right: r.right }; };
    return { copy: b('.rs-copyright'), accept: b('.rs-acceptance') };
  });
  expect(stacked.accept.y).toBeGreaterThan(stacked.copy.y + 4);            // a clean second line, not squeezed beside the copyright
  const widths = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
  expect(widths.scroll).toBeLessThanOrEqual(widths.client + 1);
  const links = page.locator('footer .rs-acceptance a');
  await expect(links).toHaveCount(3);
  for (const link of await links.all()) { await link.focus(); await expect(link).toBeFocused(); }
});
