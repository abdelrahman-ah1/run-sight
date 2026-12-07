import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
// The growth estimate end to end: real counting runs through the local backend at growing sizes, then the verdict.
const SHOTS = process.env.SHOTS_DIR || 'test-results/screens';
mkdirSync(SHOTS, { recursive: true });
test.beforeEach(async ({ page }) => { await page.goto('/'); await expect(page.getByTestId('backend-state')).toContainText('Backend online'); });

async function measure(page: Page) {
  await page.getByRole('tab', { name: 'Cost' }).click();
  await page.getByTestId('growth-run').click();
  await expect(page.getByTestId('growth-verdict')).toBeVisible({ timeout: 80000 });
}

test('naive fib: the number in fib(5) is the input size, and the work grows exponentially, about 1.62 per step', async ({ page }) => {
  test.setTimeout(100000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('button', { name: 'Explore recursion tree example' }).click();
  await page.getByRole('tab', { name: 'Cost' }).click();
  await expect(page.getByLabel('Input size')).toHaveValue('0');
  await expect(page.getByLabel('Input size').locator('option').first()).toHaveText('line 6: 5 in answer = fib(5)');
  await page.getByTestId('growth-run').click();
  await expect(page.getByTestId('growth-verdict')).toBeVisible({ timeout: 80000 });
  await expect(page.getByTestId('growth-verdict')).toContainText(/grow like exponential \(about 1\.6\dⁿ\)/);
  await expect(page.getByTestId('growth-verdict')).toContainText(/Each \+1 to n multiplies the lines run by about ×1\.6/);
  expect(await page.getByTestId('growth-table').locator('tbody tr').count()).toBeGreaterThanOrEqual(8);
  await expect(page.getByTestId('growth-chart')).toBeVisible();
  // fib's counts span far more than a hundredfold, so the chart opens on a log scale (an exponential is a straight
  // line there); the reader can switch it to linear and back.
  await expect(page.getByTestId('growth-chart')).toHaveAttribute('data-scale', 'log');
  await page.getByTestId('growth-log').click();
  await expect(page.getByTestId('growth-chart')).toHaveAttribute('data-scale', 'linear');
  await page.getByTestId('growth-log').click();
  await page.getByRole('button', { name: 'Calls', exact: true }).click();          // the same verdict counting calls
  await expect(page.getByTestId('growth-verdict')).toContainText('calls grow like exponential');
  await page.getByRole('button', { name: 'Lines run', exact: true }).click();
  await page.getByTestId('growth-chart').scrollIntoViewIfNeeded();
  await page.getByTestId('growth-chart').screenshot({ path: `${SHOTS}/growth-fib-chart.png` });
});

test('a single loop grows linearly', async ({ page }) => {
  test.setTimeout(100000);
  await page.getByLabel('Example trace').selectOption('02_loop');     // total = 0; for i in range(3): total += i
  await measure(page);
  await expect(page.getByTestId('growth-verdict')).toContainText('grow like n (linear)');
  await expect(page.getByTestId('growth-verdict')).toContainText(/Doubling n from \d+ to \d+ multiplied the lines run by ×2\.0/);
});

test('C++: recursive factorial grows linearly, counted with the compiler\'s own counters', async ({ page }) => {
  test.setTimeout(100000);
  await page.getByLabel('Example trace').selectOption('cpp_03_recursion');   // int r = fact(4);
  await page.getByRole('tab', { name: 'Cost' }).click();
  await expect(page.getByLabel('Input size').locator('option').first()).toContainText('4 in int r = fact(4);');
  await page.getByTestId('growth-run').click();
  await expect(page.getByTestId('growth-verdict')).toBeVisible({ timeout: 80000 });
  await expect(page.getByTestId('growth-verdict')).toContainText('grow like n (linear)');
});

test('a program that tries every permutation is named factorial, and every main class is listed', async ({ page }) => {
  test.setTimeout(150000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const edit = page.getByRole('button', { name: 'Edit code' });
  if (await edit.isVisible()) await edit.click();
  // n = 6 and then every permutation of 6 items: 15 lines at n = 1, 1,795,064 at n = 8, the shape of n!
  await page.getByLabel('Python source code').fill('n = 6\nused = [False] * n\n\ndef walk(depth):\n    if depth == n:\n        return 1\n    total = 0\n    for i in range(n):\n        if not used[i]:\n            used[i] = True\n            total += walk(depth + 1)\n            used[i] = False\n    return total\n\nprint(walk(0))\n');
  await page.getByLabel('Event limit').selectOption('10000');
  await page.getByRole('button', { name: 'Run and record' }).click();
  await expect(page.locator('.run-status')).toContainText('Recorded run:', { timeout: 60000 });
  await page.getByRole('tab', { name: 'Cost' }).click();
  await page.getByTestId('growth-run').click();
  await expect(page.getByTestId('growth-verdict')).toContainText('grow like n! (factorial)', { timeout: 120000 });
  const rows = page.getByTestId('growth-classes').locator('tbody tr');
  await expect(rows).toHaveCount(9);                                   // every main class, not just the ones that fit
  await expect(rows.first()).toContainText('constant');
  await expect(page.getByTestId('growth-classes')).toContainText('√n (square root)');
  await expect(rows.filter({ hasText: 'n! (factorial)' })).toContainText('closest');
});

test('the size can be applied to the entire main: the whole program is rerun with that size as its input', async ({ page }) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const edit = page.getByRole('button', { name: 'Edit code' });
  if (await edit.isVisible()) await edit.click();
  // No number in the code to point at: n comes from stdin, so only the whole program can be measured.
  await page.getByLabel('Python source code').fill('n = int(input())\ntotal = 0\nfor i in range(n):\n    total += i * i\nprint(total)\n');
  await page.locator('details.stdin summary').click();
  await page.getByLabel('Program input').fill('6');
  await page.getByRole('button', { name: 'Run and record' }).click();
  await expect(page.locator('.run-status')).toContainText('Recorded run:', { timeout: 60000 });
  await page.getByRole('tab', { name: 'Cost' }).click();
  await expect(page.getByLabel('Scope')).toHaveValue('main');          // the default when the program reads input
  await page.getByTestId('growth-run').click();
  await expect(page.getByTestId('growth-verdict')).toContainText('grow like n (linear)', { timeout: 90000 });
  await page.getByLabel('Scope').selectOption('literal');                // the other scope has nothing to vary here
  await expect(page.getByTestId('growth-nosize')).toBeVisible();
  await expect(page.getByTestId('growth-run')).toBeDisabled();
});
