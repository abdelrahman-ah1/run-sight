import { test, expect } from '@playwright/test';
// Visualization plan D3: predict the next step, see right or wrong, then reveal it.
test.beforeEach(async ({ page }) => { await page.goto('/'); });
test('scalars: predicting x, a right answer and a wrong one, with a running score', async ({ page }) => {
  await page.getByLabel('Example trace').selectOption('01_scalars');
  await page.getByRole('tab', { name: 'Predict' }).click();
  await expect(page.getByTestId('predict-question')).toHaveCount(0);           // off by default
  await page.getByTestId('predict-toggle').click();
  await page.getByLabel('Step timeline').fill('2');                         // x = 3 is about to run
  await expect(page.getByTestId('predict-question')).toHaveText('After line 2 runs, what will x be?');
  // The answers sit below the diagram, which has a height of its own, so at 720px tall the row can start off-screen. Bring
  // it in and let the layout settle before clicking: in CI the click waited on a button that was still moving.
  const answer = page.getByRole('group', { name: 'Answers' }).getByRole('button', { name: '3', exact: true });
  await answer.scrollIntoViewIfNeeded();
  await page.waitForTimeout(250);
  await answer.click({ timeout: 15000 });
  await expect(page.getByTestId('predict-result')).toContainText('Right!');
  await expect(page.getByTestId('predict-score')).toHaveText('Score: 1 of 1');
  await page.getByRole('button', { name: 'Show the step' }).click();
  await expect(page.getByTestId('value-0:x').locator('.value-text')).toHaveText('3');   // the old value 1 may show crossed out above it
  // The next step has its own question; any answer counts towards the score and shows a result.
  await page.getByRole('group', { name: 'Answers' }).getByRole('button').first().click();
  await expect(page.getByTestId('predict-result')).toBeVisible();
  await expect(page.getByTestId('predict-score')).toContainText('of 2');
  // Hiding the details panel and showing it again keeps predicting on, the score and the answer.
  const score = await page.getByTestId('predict-score').textContent();
  await page.getByRole('button', { name: 'Hide details' }).click();
  await expect(page.getByTestId('predict')).toHaveCount(0);
  await page.getByRole('button', { name: 'Show details' }).click();
  await expect(page.getByTestId('predict-score')).toHaveText(score!);
  await expect(page.getByTestId('predict-result')).toBeVisible();
  // Switching to another tab and back keeps it too.
  await page.getByRole('tab', { name: 'Heap' }).click();
  await page.getByRole('tab', { name: 'Predict' }).click();
  await expect(page.getByTestId('predict-score')).toHaveText(score!);
  // A new recording starts from zero, with predicting off again.
  await page.getByLabel('Example trace').selectOption('02_loop');
  await page.getByRole('tab', { name: 'Predict' }).click();
  await expect(page.getByTestId('predict-score')).toHaveCount(0);
  await page.getByTestId('predict-toggle').click();
  await expect(page.getByTestId('predict-score')).toHaveText('Score: 0 of 0');
});
