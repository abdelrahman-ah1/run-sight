import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
// The time complexity of the whole program, read from the code (backend/complexity.py): the loops that nest, the
// recursion, and the honest refusal when a bound depends on the data.
const SHOTS = process.env.SHOTS_DIR || 'test-results/screens';
mkdirSync(SHOTS, { recursive: true });

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('backend-state')).toContainText('Backend online');
});

async function record(page: Page, source: string, stdin = '') {
  const edit = page.getByRole('button', { name: 'Edit code' });
  if (await edit.isVisible().catch(() => false)) await edit.click();
  await page.getByLabel('Python source code').fill(source);
  if (stdin) {
    await page.locator('details.stdin summary').click();
    await page.getByLabel('Program input').fill(stdin);
  }
  await page.getByRole('button', { name: 'Run and record' }).click();
  await expect(page.locator('.run-status')).toContainText('Recorded run:', { timeout: 60000 });
  await page.getByRole('tab', { name: 'Cost' }).click();
}

test('two nested loops: the class is read from the code as n², and the recording agrees', async ({ page }) => {
  test.setTimeout(90000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await record(page, 'n = int(input())\ntotal = 0\nfor i in range(n):\n    for j in range(n):\n        total += i * j\nprint(total)\n', '6');
  await expect(page.getByTestId('complexity-class')).toHaveText('n²');
  await expect(page.getByTestId('complexity-lines').locator('tbody tr').first()).toContainText('n');
  await expect(page.getByTestId('complexity-check')).toContainText('The recording agrees');
  await page.getByTestId('complexity').scrollIntoViewIfNeeded();
  await page.getByTestId('complexity').screenshot({ path: `${SHOTS}/complexity-nested.png` });
});

test('a recursion: factorial of the input, linear in the input', async ({ page }) => {
  test.setTimeout(90000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await record(page, 'def fact(k):\n    if k <= 1:\n        return 1\n    return k * fact(k - 1)\n\nn = int(input())\nprint(fact(n))\n', '6');
  await expect(page.getByTestId('complexity-class')).toHaveText('n');
  await expect(page.getByTestId('complexity-check')).toContainText('The recording agrees');
  await page.getByTestId('complexity').scrollIntoViewIfNeeded();
  await page.getByTestId('complexity').screenshot({ path: `${SHOTS}/complexity-recursion.png` });
});

test('a bound that depends on the data is refused with the line, not guessed', async ({ page }) => {
  test.setTimeout(90000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await record(page, 'n = int(input())\nstack = [n]\nwhile stack:\n    x = stack.pop()\nprint(x)\n', '5');
  const refused = page.getByTestId('complexity-refused');
  await expect(refused).toContainText('No fixed class.');
  await expect(refused).toContainText('Line 3');
  await expect(refused).toContainText('condition on the data');
  await expect(page.getByTestId('complexity-class')).toHaveCount(0);
  await page.getByTestId('complexity').scrollIntoViewIfNeeded();
  await page.getByTestId('complexity').screenshot({ path: `${SHOTS}/complexity-refused.png` });
});
