import { test, expect } from '@playwright/test';
// UI step 3: one-click example cards on the first screen.
test.beforeEach(async ({ page }) => { await page.goto('/'); });
test('nine example cards; one click opens the recording and puts its code in the editor', async ({ page }) => {
  await expect(page.locator('.example-card')).toHaveCount(9);
  await page.locator('.welcome').screenshot({ path: `${process.env.SHOTS_DIR || 'test-results/screens'}/welcome-cards.png` });
  await page.getByRole('button', { name: 'Explore recursion tree example' }).click();
  await expect(page.locator('.recording-name')).toContainText('17_fibonacci_tree');
  await expect(page.locator('.frame-box')).toHaveCount(1);
  await expect(page.locator('.editor')).toHaveCount(0);                      // the editor folds away so the replay gets the screen
  await page.getByRole('button', { name: 'Edit code' }).click();
  await expect(page.getByLabel('Python source code')).toHaveValue(/def fib/);
  await expect(page.getByTestId('stale-note')).toHaveCount(0);            // the editor matches the recording
});
test('a C++ card switches the editor language to C++', async ({ page }) => {
  await page.getByRole('button', { name: 'Explore C++ tree example' }).click();
  await expect(page.locator('.recording-name')).toContainText('cpp_04_binary_tree_insert');
  await expect(page.getByLabel('Language')).toHaveValue('cpp');
  await page.getByRole('button', { name: 'Edit code' }).click();
  await expect(page.getByLabel('C++ source code')).toHaveValue(/struct|insert/);
});
test('the long hints under Run are behind ⓘ, and the header heads with the brand, not a milestone label', async ({ page }) => {
  await expect(page.getByText('press Esc then Tab to leave it')).toHaveCount(0);
  await page.getByRole('button', { name: 'About the editor' }).click();
  await expect(page.getByRole('note')).toContainText('press Esc then Tab');
  await expect(page.getByRole('img', { name: 'RunSight' })).toBeVisible();
});

test('a long unbroken word in the hero or a card never widens the page', async ({ page }) => {
  // Hardening, not a fix for a reported bug: no width I measured overflows with real text, but one token with no spaces
  // in it used to push the document wider than the window, which reads as a card cut off at the edge.
  for (const [w, h] of [[1440, 900], [390, 844]] as [number, number][]) {
    await page.setViewportSize({ width: w, height: h });
    await page.goto('/');
    await page.evaluate(() => {
      const token = 'supercalifragilisticexpialidocious'.repeat(6);
      const sub = document.querySelector('.subtitle'); if (sub) sub.textContent = token;
      const what = document.querySelector('.example-card .card-what'); if (what) what.textContent = token;
    });
    const m = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
    expect(m.scrollWidth).toBe(m.innerWidth);
  }
});
