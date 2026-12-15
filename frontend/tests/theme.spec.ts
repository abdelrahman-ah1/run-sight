import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
// The theme follows the system until the reader picks one, the pick is remembered, and the whole page (scrollbars,
// native controls, overscroll) takes it, not only <main>.
const scheme = (page: Page) => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);

test('a dark system opens dark; a pick is remembered after reload', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('main')).toHaveAttribute('data-theme', 'dark');
  expect(await scheme(page)).toBe('dark');
  await page.getByRole('button', { name: 'Light mode', exact: true }).click();
  await expect(page.locator('main')).toHaveAttribute('data-theme', 'light');
  expect(await scheme(page)).toBe('light');
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor)).toBe('rgb(246, 247, 249)');
  await page.reload();
  await expect(page.locator('main')).toHaveAttribute('data-theme', 'light');
});

test.describe('light system', () => {
  test.use({ colorScheme: 'light' });
  test('opens light, and follows the system while nothing was picked', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('main')).toHaveAttribute('data-theme', 'light');
    await expect(page.getByRole('button', { name: 'Dark mode', exact: true })).toBeVisible();
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('main')).toHaveAttribute('data-theme', 'dark');
  });
});

// The header lockup and the tab icon take the theme the page is showing, including a pick the system does not share.
test('the header logo and the tab icon follow the theme', async ({ page }) => {
  await page.goto('/');
  const logo = page.locator('header img.brand-logo');
  await expect(logo).toHaveAttribute('data-brand-variant', 'dark');
  await expect(logo).toHaveAttribute('src', /\.\/brand\/runsight-logo-dark\.svg$/);
  const icon = () => page.evaluate(() => {
    const links = document.querySelectorAll<HTMLLinkElement>('link[rel="icon"]');
    return links.length === 1 ? links[0].getAttribute('href') : `links:${links.length}`;
  });
  await expect.poll(icon).toMatch(/\.\/brand\/runsight-icon-dark\.svg$/);   // one icon, and the theme effect owns it
  await page.getByRole('button', { name: 'Light mode', exact: true }).click();
  await expect(logo).toHaveAttribute('data-brand-variant', 'light');
  await expect(logo).toHaveAttribute('src', /\.\/brand\/runsight-logo\.svg$/);
  await expect.poll(icon).toMatch(/\.\/brand\/runsight-icon\.svg$/);
  await page.reload();                                            // the pick, and the icon with it, survive a reload
  await expect(logo).toHaveAttribute('data-brand-variant', 'light');
  await expect(logo).toHaveAttribute('src', /\.\/brand\/runsight-logo\.svg$/);
});
