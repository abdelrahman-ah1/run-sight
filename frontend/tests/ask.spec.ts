import { test, expect } from '@playwright/test';
// Feature 4: Ask the recording answers from the saved trace, with proof that can jump to its step.
test.beforeEach(async ({ page }) => { await page.goto('/'); });

test('Ask tab answers with a visible name chip and jumps to a proof step', async ({ page }) => {
  await page.getByLabel('Example trace').selectOption('01_scalars');
  await expect(page.getByText(/Step 1 of \d+/).first()).toBeVisible();
  await page.getByRole('button', { name: 'Last', exact: true }).click();
  await expect(page.getByText('Step 5 of 5', { exact: true }).first()).toBeVisible();

  await page.getByRole('tab', { name: 'Ask' }).click();
  const panel = page.getByTestId('ask-panel');
  await panel.getByRole('button', { name: 'y', exact: true }).click();
  await expect(panel.getByLabel('Question about this step')).toHaveValue('Why does y hold 12?');

  await expect(page.getByTestId('ask-answer')).toHaveAttribute('data-kind', 'value');
  await expect(page.getByTestId('ask-text')).toContainText('At step 4, y is 12.');
  await expect(page.getByTestId('ask-text')).toContainText('Line 3 ran "y = x * 4"');

  const proof = page.getByTestId('ask-proof');
  await expect(proof).toHaveCount(2);
  await expect(proof.first()).toContainText('At step 3, before line 3 ran: y was not set; x was 3.');
  await expect(proof.first()).toContainText('From frames[].locals, line · line 3');
  await proof.getByRole('button', { name: 'Go to step 3' }).click();
  await expect(page.getByText('Step 4 of 5', { exact: true }).first()).toBeVisible();
});
