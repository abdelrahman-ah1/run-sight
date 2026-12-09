import { test, expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';
// UI step 5: a value that just changed shows its old value crossed out, for that one step only.
test.beforeEach(async ({ page }) => { await page.goto('/'); });
test('a reassigned variable shows the old value crossed out, then only the new one', async ({ page }) => {
  await page.getByLabel('Example trace').selectOption('01_scalars');
  await page.getByLabel('Step timeline').fill('3');                     // x: 1 -> 3 just happened
  const x = page.getByTestId('value-0:x');                              // the variable's own box, not its row
  await expect(x.getByTestId('old-value-0:x')).toHaveText('1');
  await expect(x.locator('.value-text')).toHaveText('3');
  expect(await x.getByTestId('old-value-0:x').evaluate((e) => getComputedStyle(e).textDecorationLine)).toBe('line-through');
  await page.getByLabel('Step timeline').fill('4');
  await expect(x.getByTestId('old-value-0:x')).toHaveCount(0);
  await expect(x.locator('.value-text')).toHaveText('3');
});
test('a bubble-sort swap shows both old cell values crossed out', async ({ page }) => {
  await page.locator('input[type=file]').setInputFiles(fileURLToPath(new URL('./fixtures/bubble_sort.c1.json', import.meta.url)));
  await page.getByLabel('Step timeline').fill('7');
  const olds = page.locator('[data-testid^="old-cell-"]');
  await expect(olds).toHaveCount(2);
  await expect(olds).toHaveText(['5', '2']);
  await page.getByLabel('Step timeline').fill('8');
  await expect(olds).toHaveCount(0);
});
