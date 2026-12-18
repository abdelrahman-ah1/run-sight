// 2D arrays drawn as one grid: a written cell shows its old value crossed out and the access mark, in the right row and
// column; a row that a variable also holds keeps the plain view (rows with arrows), so the aliasing stays visible.
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';

async function record(page: Page, source: string, language: 'python' | 'cpp' = 'python') {
  await page.goto('/');
  await expect(page.getByTestId('backend-state')).toContainText('Backend online');
  if (language === 'cpp') await page.getByLabel('Language').selectOption('cpp');
  await page.getByLabel(language === 'cpp' ? 'C++ source code' : 'Python source code').fill(source);
  await page.getByRole('button', { name: 'Run and record' }).click();
  await expect(page.getByText(/Step 1 of \d+/)).toBeVisible({ timeout: 30000 });
}

test('Python: writing grid[1][0] marks that cell and crosses out its old value', async ({ page }) => {
  await record(page, 'grid = [[0, 0, 0], [0, 0, 0]]\ngrid[1][0] = 5\ntotal = grid[1][0] + grid[0][2]\n');
  const grid = page.locator('.vnode.matrix');
  // The access mark belongs to the step whose line does the write: line 2, about to run.
  await page.getByRole('button', { name: 'Breakpoint on line 2' }).click();
  await page.getByLabel('Next breakpoint').click();
  await expect(grid).toHaveCount(1);
  await expect(grid.getByTestId(/^access-ring-o\d+-1-0$/)).toHaveCount(1);
  await expect(page.getByTestId('lane-summaries')).toContainText('(reading row 1; writing [1][0])');
  // One step later the write has happened: the cell holds 5, with 0 crossed out above it.
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByTestId('lane-summaries')).toContainText('2 × 3 grid, rows [0, 0, 0] [5, 0, 0]');
  await expect(grid.getByTestId(/^cell-o\d+-1-0$/).locator('.cell-value')).toHaveText('5');
  await expect(grid.getByTestId(/^old-cell-o\d+-1-0$/)).toHaveText('0');
});

test('C++: a 2D array is a grid with its char rows', async ({ page }) => {
  await record(page, "int main() {\n    char board[2][2] = {{'x', 'o'}, {'o', 'x'}};\n    board[0][1] = 'x';\n    return 0;\n}\n", 'cpp');
  await page.getByRole('button', { name: 'Last', exact: true }).click();
  await expect(page.locator('.vnode.matrix')).toHaveCount(1);
  await expect(page.getByTestId('lane-summaries')).toContainText('2 × 2 grid');
});

test('a row that a variable also holds keeps the grid, and the row keeps its own box', async ({ page }) => {
  await record(page, 'grid = [[1, 2], [3, 4]]\nrow = grid[1]\nrow[0] = 9\n');
  await page.getByRole('button', { name: 'Last', exact: true }).click();
  await expect(page.locator('.vnode.matrix')).toHaveCount(1);            // the grid is drawn
  await expect(page.getByTestId('lane-summaries')).toContainText('(row): [9, 4]');   // and the second name is still on screen
});

test('reading a whole row rings that row of the grid', async ({ page }) => {
  await record(page, 'grid = [[1, 2], [3, 4]]\ntotal = sum(grid[1])\nprint(total)\n');
  await page.getByRole('button', { name: 'Breakpoint on line 2' }).click();
  await page.getByLabel('Next breakpoint').click();                 // the step whose line reads grid[1]
  await expect(page.locator('.vnode.matrix').getByTestId(/^access-ring-row-o\d+-1$/)).toHaveCount(1);
});

test('a grid built row by row is a grid from its first row', async ({ page }) => {
  await record(page, 'grid = []\nfor r in range(3):\n    grid.append([r] * 2)\nprint(grid)\n');
  const n = Number((await page.getByText(/Step 1 of (\d+)/).textContent())!.match(/of (\d+)/)![1]);
  let seenOneRow = false;
  for (let i = 0; i < n; i++) {
    const summary = await page.getByTestId('lane-summaries').textContent();
    if (summary?.includes('1 × 2 grid')) seenOneRow = true;
    expect(summary ?? '').not.toMatch(/\[→ o\d+\]/);                // never the plain view with an arrow to the row
    if (i < n - 1) await page.getByRole('button', { name: 'Next', exact: true }).click();
  }
  expect(seenOneRow).toBe(true);
});
