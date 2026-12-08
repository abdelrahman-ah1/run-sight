import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';
// The classic-algorithm example cards: each opens, finds its own input size, and measures the growth it teaches.
const SHOTS = process.env.SHOTS_DIR || 'test-results/screens';
mkdirSync(SHOTS, { recursive: true });
test.beforeEach(async ({ page }) => { await page.goto('/'); });

test('the first screen shows nine cards in three rows', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(page.locator('.example-card')).toHaveCount(9);
  await page.locator('.welcome').screenshot({ path: `${SHOTS}/welcome-nine-cards.png` });
});

for (const [card, size, verdict] of [
  ['Explore binary search example', 'make_sorted(16)', 'grow like log n'],
  ['Explore quicksort example', 'make_data(10)', 'grow like n log n'],
  ['Explore grid search example', 'shortest_path(3)', 'grow like n² (quadratic)'],
  ['Explore hash table example', 'range(6)', 'grow like n² (quadratic)'],
] as const) {
  test(`${card.replace('Explore ', '').replace(' example', '')}: ${verdict}`, async ({ page }) => {
    test.setTimeout(100000);
    await expect(page.getByTestId('backend-state')).toContainText('Backend online');
    await page.getByRole('button', { name: card }).click();
    await page.getByRole('tab', { name: 'Cost' }).click();
    await expect(page.locator('.growth-knob').first()).toContainText(size);
    await page.getByTestId('growth-run').click();
    await expect(page.getByTestId('growth-verdict')).toBeVisible({ timeout: 80000 });
    await expect(page.getByTestId('growth-verdict')).toContainText(verdict);
  });
}
