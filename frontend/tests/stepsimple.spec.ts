import { test, expect } from '@playwright/test';
// Visualization plan D1 (step over / back over / step out) and D4 (simple view).
test.beforeEach(async ({ page }) => { await page.goto('/'); });
const frames = (page: import('@playwright/test').Page) => page.locator('.frame-box');
test('recursion: step over skips the whole call, step out returns to the caller', async ({ page }) => {
  await page.getByLabel('Example trace').selectOption('03_recursion');
  await page.getByLabel('Step timeline').fill('2');                     // module, line 6: answer = factorial(3)
  await page.getByRole('button', { name: 'Step over' }).click();
  await expect(frames(page)).toHaveCount(1);
  await expect(page.getByTestId('value-0:answer').locator('.value-text')).toHaveText('6');
  await page.getByRole('button', { name: 'Back over' }).click();
  await expect(page.locator('.code-line.active .line-number')).toHaveText('6');
  await page.getByLabel('Step timeline').fill('8');                     // inside factorial(2)
  await expect(frames(page)).toHaveCount(3);
  await page.getByRole('button', { name: 'Step out' }).click();
  await expect(frames(page)).toHaveCount(2);
});
test('simple view hides IDs and side notes, keeps the data, and is remembered', async ({ page }) => {
  await page.getByLabel('Example trace').selectOption('12_linked_list_insert');
  await page.getByRole('button', { name: 'Last', exact: true }).click();
  await expect(page.locator('.node-id').first()).toBeVisible();
  await page.getByTestId('toggle-simple').click();
  await expect(page.locator('.node-id').first()).toBeHidden();
  await expect(page.getByTestId('breakpoint-note')).toBeHidden();
  await expect(page.getByTestId('shortcuts-button')).toBeVisible();   // the note hides, the shortcuts button does not
  await page.getByTestId('shortcuts-button').click();
  await expect(page.getByTestId('shortcuts')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.node-main').first()).toBeVisible();
  await page.reload();
  // One label; the pressed state says whether it is on (a label that flipped to "Full detail" read as the current mode).
  await expect(page.getByTestId('toggle-simple')).toHaveText('Simple view');
  await expect(page.getByTestId('toggle-simple')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('toggle-simple').click();
  await expect(page.getByTestId('toggle-simple')).toHaveAttribute('aria-pressed', 'false');
});
test('simple view names objects by their variables in "What this step did"', async ({ page }) => {
  await page.getByLabel('Example trace').selectOption('05_alias');
  await page.getByLabel('Step timeline').fill('3');
  await expect(page.getByTestId('what-changed')).toContainText('b now refers to list o1');
  await page.getByTestId('toggle-simple').click();
  await expect(page.getByTestId('what-changed')).toContainText('b now refers to the same list as a');
  await expect(page.getByTestId('what-changed')).not.toContainText('o1');
  await page.getByTestId('toggle-simple').click();
  await expect(page.getByTestId('what-changed')).toContainText('b now refers to list o1');
});
