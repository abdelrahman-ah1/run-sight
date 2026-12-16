// A uniform grid of 0s and 1s could honestly be a grid of numbers or the adjacency matrix of a graph. The panel offers
// the choice, per structure, and this is the 3-cycle: three vertices and three edges, and back to the grid exactly as
// it was. Nothing is recorded differently; the switch only changes how the same snapshot is drawn.
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';

async function record(page: Page, source: string) {
  await page.goto('/');
  await expect(page.getByTestId('backend-state')).toContainText('Backend online');
  await page.getByLabel('Python source code').fill(source);
  await page.getByRole('button', { name: 'Run and record' }).click();
  await expect(page.getByText(/Step 1 of \d+/)).toBeVisible({ timeout: 30000 });
}

// The adjacency matrix of 0 -> 1 -> 2 -> 0. No loop over the rows, so no variable aliases a row.
const CYCLE = 'grid = [[0, 1, 0], [0, 0, 1], [1, 0, 0]]\nprint(grid[0][1])\n';

test('the Matrix | Graph switch draws a 0/1 grid as its graph, and back to the grid', async ({ page }) => {
  await record(page, CYCLE);
  await page.getByRole('button', { name: 'Last', exact: true }).click();
  // Today's drawing: one grid of numbers, and no graph anywhere.
  await expect(page.locator('.vnode.matrix')).toHaveCount(1);
  await expect(page.locator('.vnode.vertex.adjv')).toHaveCount(0);
  // The switch is in the structure panel and starts on Matrix, so nothing changes for a reader who ignores it.
  const choices = page.locator('[data-testid^="ambiguous-"]');
  await expect(choices).toHaveCount(1);
  const matrixButton = page.locator('[data-testid^="draw-matrix-"]');
  const graphButton = page.locator('[data-testid^="draw-graph-"]');
  await expect(matrixButton).toHaveAttribute('aria-pressed', 'true');
  await expect(graphButton).toHaveAttribute('aria-pressed', 'false');

  // Graph: three vertices, and the three edges of the cycle.
  await graphButton.click();
  await expect(page.locator('.vnode.matrix')).toHaveCount(0);
  await expect(page.locator('.vnode.vertex.adjv')).toHaveCount(3);
  await expect(page.locator('[data-testid^="edge-"]')).toHaveCount(3);   // 0 -> 1, 1 -> 2, 2 -> 0
  await expect(graphButton).toHaveAttribute('aria-pressed', 'true');

  // Back to Matrix: the grid returns, unchanged.
  await matrixButton.click();
  await expect(page.locator('.vnode.matrix')).toHaveCount(1);
  await expect(page.locator('.vnode.vertex.adjv')).toHaveCount(0);
  await expect(matrixButton).toHaveAttribute('aria-pressed', 'true');
});
