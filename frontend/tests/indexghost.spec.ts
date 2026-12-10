import { test, expect } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
// Visualization plan C1 (index markers) and C2 (an object that drops out fades where it was).
test.beforeEach(async ({ page }) => { await page.goto('/'); });
test('bubble sort: the j marker sits under the cell being compared', async ({ page }) => {
  await page.locator('input[type=file]').setInputFiles(fileURLToPath(new URL('./fixtures/bubble_sort.c1.json', import.meta.url)));
  await page.getByLabel('Step timeline').fill('12');
  const mark = page.locator('[data-testid^="imark-"]');
  await expect(mark).toHaveCount(1);
  await expect(mark.locator('text')).toHaveText('j');
  const j = Number(await page.getByTestId('value-0:j').locator('.value-text').textContent());
  await expect(mark).toHaveAttribute('data-testid', new RegExp(`-${j}$`));
});
test('a node that drops out of the recording leaves a fading ghost for one step', async ({ page }) => {
  // The leak example with the Node removed from step 3 on (after `n = nullptr;`), as recordings made before leaked
  // blocks were tracked looked. Today's recording keeps it (next test), so the drop-out case is built here.
  const t = JSON.parse(readFileSync(new URL('../public/examples/cpp_07_memory_leak.trace.json', import.meta.url), 'utf8'));
  for (const e of t.events.slice(3)) e.heap = {};
  await page.locator('input[type=file]').setInputFiles({ name: 'dropped.trace.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(t)) });
  await expect(page.getByText(/Step 1 of \d+/)).toBeVisible();
  await page.getByLabel('Step timeline').fill('3');
  await expect(page.getByTestId('ghost-o1')).toHaveCount(1);
  await expect(page.getByTestId('box-o1')).toHaveCount(0);
  await page.getByLabel('Step timeline').fill('4');
  await expect(page.getByTestId('ghost-o1')).toHaveCount(0);
});
test('a leaked node stays drawn, marked unreferenced, instead of fading', async ({ page }) => {
  // After `n = nullptr;` nothing reaches the Node, but it was never freed: the recording keeps it as an orphan.
  await page.getByLabel('Example trace').selectOption('cpp_07_memory_leak');
  await page.getByLabel('Step timeline').fill('3');
  await expect(page.getByTestId('box-o1')).toHaveCount(1);
  await expect(page.getByTestId('box-o1').locator('.node-id')).toContainText('unreferenced');
  await expect(page.getByTestId('ghost-o1')).toHaveCount(0);
});
