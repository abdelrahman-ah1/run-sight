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
  // One row per size the program gives away, the first one picked, the code it sits on and its line beside it.
  await expect(page.getByRole('radiogroup', { name: 'Input size' }).getByRole('radio').first()).toBeChecked();
  await expect(page.locator('.growth-knob').first()).toContainText('a number in the code');
  await expect(page.locator('.growth-knob').first()).toContainText('answer = fib(5)');
  await expect(page.locator('.growth-knob').first()).toContainText('line 6');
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
  await expect(page.locator('.growth-knob').first()).toContainText('int r = fact(4);');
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
  // The input it reads is the first size offered, because that is how the program is meant to be run.
  await expect(page.locator('.growth-knob').first()).toContainText('the input it reads');
  await page.getByTestId('growth-run').click();
  await expect(page.getByTestId('growth-verdict')).toContainText('grow like n (linear)', { timeout: 90000 });
});

test('a program that reads no input is measured by the list of numbers it works on', async ({ page }) => {
  test.setTimeout(100000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const edit = page.getByRole('button', { name: 'Edit code' });
  if (await edit.isVisible()) await edit.click();
  // Nothing reads input and no number says how big the data is: the list itself is the size.
  await page.getByLabel('Python source code').fill('def total(items):\n    s = 0\n    for v in items:\n        s += v\n    return s\n\ndata = [5, 2, 9, 1, 7, 3]\nprint(total(data))\n');
  await page.getByRole('button', { name: 'Run and record' }).click();
  await expect(page.locator('.run-status')).toContainText('Recorded run:', { timeout: 60000 });
  await page.getByRole('tab', { name: 'Cost' }).click();
  await expect(page.locator('.growth-knob').first()).toContainText('a list of 6 numbers');
  await expect(page.locator('.growth-knob').first()).toContainText('data = [5, 2, 9, 1, 7, 3]');
  await page.getByTestId('growth-run').click();
  await expect(page.getByTestId('growth-verdict')).toBeVisible({ timeout: 90000 });
  await expect(page.getByTestId('growth-verdict')).toContainText('grow like n (linear)');
  expect(await page.getByTestId('growth-table').locator('tbody tr').count()).toBeGreaterThanOrEqual(4);
});

test('the numbers the analysis is unsure about stay behind a toggle', async ({ page }) => {
  test.setTimeout(90000);
  await page.setViewportSize({ width: 1440, height: 1400 });   // the toggle sits below the fold of a short window
  const edit = page.getByRole('button', { name: 'Edit code' });
  if (await edit.isVisible()) await edit.click();
  // The 10 sets the work (an assignment on a top-level line); the 7 is only part of an expression, so it waits behind the toggle.
  await page.getByLabel('Python source code').fill('total = 0\nn = 10\nfor i in range(n):\n    total += i % 7\nprint(total)\n');
  await page.getByRole('button', { name: 'Run and record' }).click();
  await expect(page.locator('.run-status')).toContainText('Recorded run:', { timeout: 60000 });
  await page.getByRole('tab', { name: 'Cost' }).click();
  await expect(page.locator('.growth-knob')).toHaveCount(1);
  await expect(page.locator('.growth-knob').first()).toContainText('n = 10');
  await expect(page.getByTestId('growth-knobs-more')).toHaveText('Show 1 more, less likely');
  await page.getByTestId('growth-knobs-more').click();
  await expect(page.locator('.growth-knob')).toHaveCount(2);
  await expect(page.locator('.growth-knob').nth(1)).toContainText('total += i % 7');
  await page.getByTestId('growth-knobs-more').click();
  await expect(page.locator('.growth-knob')).toHaveCount(1);
});

test('a loop bound names the lines the loop runs over, and says when the loop is nested', async ({ page }) => {
  test.setTimeout(90000);
  await page.setViewportSize({ width: 1440, height: 1400 });
  const edit = page.getByRole('button', { name: 'Edit code' });
  if (await edit.isVisible()) await edit.click();
  await page.getByLabel('Python source code').fill('total = 0\nfor i in range(4):\n    for j in range(6):\n        total += i * j\nprint(total)\n');
  await page.getByRole('button', { name: 'Run and record' }).click();
  await expect(page.locator('.run-status')).toContainText('Recorded run:', { timeout: 60000 });
  await page.getByRole('tab', { name: 'Cost' }).click();
  // The bound of the outer loop covers lines 2 to 4; the inner one covers 3 to 4 and sits inside another loop.
  await expect(page.locator('.growth-knob').first()).toContainText('for i in range(4):');
  await expect(page.locator('.growth-knob').first()).toContainText('lines 2-4');
  await expect(page.locator('.growth-knob').nth(1)).toContainText('lines 3-4 (nested)');
});

test('a program with nothing to vary says what it would need', async ({ page }) => {
  test.setTimeout(90000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  const edit = page.getByRole('button', { name: 'Edit code' });
  if (await edit.isVisible()) await edit.click();
  await page.getByLabel('Python source code').fill('def greet(name):\n    return "hi " + name\n\nprint(greet("sara"))\n');
  await page.getByRole('button', { name: 'Run and record' }).click();
  await expect(page.locator('.run-status')).toContainText('Recorded run:', { timeout: 60000 });
  await page.getByRole('tab', { name: 'Cost' }).click();
  await expect(page.getByTestId('growth-nosize')).toBeVisible();
  await expect(page.getByTestId('growth-run')).toBeDisabled();
});

// The case that started this refactor: the base case's 2 in `if n < 2` is a number in the code, so it is offered as a
// size, but the work does not grow with it. The section must say that, instead of drawing a 2ⁿ curve from the code and
// reporting the measured points as an astronomical multiple off it.
test('a size that is not what the program grows with measures flat, and the section says so', async ({ page }) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width: 1440, height: 1200 });
  await page.getByRole('button', { name: 'Explore recursion tree example' }).click();
  await page.getByRole('tab', { name: 'Cost' }).click();
  await page.getByTestId('growth-knobs-more').click();
  await page.locator('.growth-knob').filter({ hasText: 'if n < 2' }).first().click();
  await page.getByTestId('growth-run').click();
  await expect(page.getByTestId('growth-verdict')).toBeVisible({ timeout: 90000 });
  await expect(page.getByTestId('growth-flat')).toContainText('is not what this program grows with');
  await expect(page.getByTestId('complexity-class')).toHaveText('constant');
  await expect(page.getByTestId('complexity-measured')).toContainText('varying the number on line 2');
  await expect(page.getByTestId('complexity-lines-flat')).toContainText('No line grew with the size');
  await expect(page.getByTestId('complexity-check')).toContainText('the measurement says constant');
  await expect(page.getByTestId('class-graph-svg')).toHaveAttribute('data-curve', 'measured');
  // However many decades the counts span, the axis keeps at most five labels a side, so they never overlap.
  expect(await page.getByTestId('class-graph-svg').locator('text.tick').count()).toBeLessThanOrEqual(12);
  await page.getByTestId('complexity').screenshot({ path: `${SHOTS}/growth-flat-non-size.png` }).catch(() => {});
});
