import { test, expect } from '@playwright/test';
// UI step 1: keyboard shortcuts drive the replay, but never while typing or using the slider.
test.beforeEach(async ({ page }) => { await page.goto('/'); });
const step = (page: import('@playwright/test').Page) => page.getByLabel('Step timeline');
test('arrows, Shift+arrows, Home/End and the help list', async ({ page }) => {
  await page.getByLabel('Example trace').selectOption('03_recursion');
  await expect(step(page)).toHaveValue('0');                          // the recording is on screen before any key
  await page.locator('h1').click();                                   // focus on the page, not a control
  await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight');
  await expect(step(page)).toHaveValue('2');
  await page.keyboard.press('ArrowLeft');
  await expect(step(page)).toHaveValue('1');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Shift+ArrowRight');                       // step over factorial(3)
  await expect(page.locator('.frame-box')).toHaveCount(1);
  await expect(page.getByTestId('value-0:answer').locator('.value-text')).toHaveText('6');
  await page.keyboard.press('Home');
  await expect(step(page)).toHaveValue('0');
  await page.keyboard.press('End');
  await expect(page.getByRole('button', { name: 'Next', exact: true })).toBeDisabled();
  await page.keyboard.press('?');
  await expect(page.getByTestId('shortcuts')).toContainText('Step over');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('shortcuts')).toHaveCount(0);
});
test('Shift+Up steps out; Space plays and pauses', async ({ page }) => {
  await page.getByLabel('Example trace').selectOption('03_recursion');
  await step(page).fill('8');
  await page.locator('h1').click();
  await expect(page.locator('.frame-box')).toHaveCount(3);
  await page.keyboard.press('Shift+ArrowUp');
  await expect(page.locator('.frame-box')).toHaveCount(2);
  await page.keyboard.press(' ');
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  await page.keyboard.press(' ');
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
});
test('typing in the watch box does not move the replay', async ({ page }) => {
  await page.getByLabel('Example trace').selectOption('03_recursion');
  await page.getByRole('tab', { name: 'Watch' }).click();
  const box = page.locator('.tabs-panel input').first();
  await box.click();
  await page.keyboard.type('n');
  await page.keyboard.press('ArrowLeft'); await page.keyboard.press('End');
  await expect(step(page)).toHaveValue('0');
});
