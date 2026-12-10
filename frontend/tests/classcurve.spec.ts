import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
// The class the code gives, drawn in the Cost tab: the curve of the class with the sizes measured so far on it
// (classcurve.ts, ClassGraph.tsx), end to end through the local backend.
const SHOTS = process.env.SHOTS_DIR || 'test-results/screens';
mkdirSync(SHOTS, { recursive: true });

const NESTED = 'n = int(input())\ntotal = 0\nfor i in range(n):\n    for j in range(n):\n        total += i * j\nprint(total)\n';
const STACK = 'n = int(input())\nstack = [n]\nwhile stack:\n    x = stack.pop()\nprint(x)\n';

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('backend-state')).toContainText('Backend online');
});

// The Cost tab lives in a fixed-height scroll box (about 290 px), shorter than the class, its graph and its table, so a
// screenshot of the section would cut it in half. For the screenshot only the box is made tall: the drawing itself is
// untouched, the reader's own box just scrolls.
async function show(page: Page, testid: string) {
  await page.addStyleTag({ content: '.col-right .tabs-panel { height: 960px !important; }' });
  await page.evaluate((id) => document.querySelector(`[data-testid="${id}"]`)?.scrollIntoView({ block: 'center' }), testid);
  await page.waitForTimeout(250);
}

async function shot(page: Page, testid: string, name: string) {
  await page.waitForTimeout(120);
  const box = await page.getByTestId(testid).boundingBox();
  if (!box) throw new Error(`nothing on screen for ${testid}`);
  await page.screenshot({ path: `${SHOTS}/${name}.png`,
    clip: { x: Math.max(0, box.x - 4), y: Math.max(0, box.y - 4), width: box.width + 8, height: box.height + 8 } });
}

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

test('the class is drawn, with this run on it, and the measurement lands on it', async ({ page }) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width: 1440, height: 1250 });
  await record(page, NESTED, '6');
  await expect(page.getByTestId('complexity-class')).toHaveText('n²');
  const graph = page.getByTestId('class-graph');
  await expect(graph).toBeVisible();
  await expect(page.getByTestId('class-graph-key')).toContainText('n² from the code');
  await expect(page.getByTestId('class-graph-key')).toContainText('this recording (n = 6)');
  await expect(page.getByTestId('class-graph-svg')).toHaveAttribute('data-scale', 'linear');
  await expect(graph.locator('path.curve')).toHaveCount(1);
  await expect(graph.locator('circle.own')).toHaveCount(1);
  // One size is scaled to, so the curve passes through it by construction and the note says the class is not checked yet.
  await expect(page.getByTestId('class-graph-note')).toContainText('One size measured');
  await expect(page.getByTestId('class-graph-note')).toContainText('n = 6: 88 lines run');
  await show(page, 'class-graph');
  await shot(page, 'class-graph', 'class-graph-n2');
  await shot(page, 'complexity', 'class-graph-n2-section');

  // The measurement reruns the program at growing sizes: the curve is now the one fitted to those counts, drawn
  // through the points one by one, and the code's reading of the same program is checked against it.
  await page.getByTestId('growth-run').click();
  await expect(page.getByTestId('growth-verdict')).toBeVisible({ timeout: 90000 });
  await expect(page.getByTestId('class-graph-key')).toContainText(/measured at \d+ sizes/);
  await expect(page.getByTestId('class-graph-key')).toContainText('fitted to the points');
  await expect(page.getByTestId('class-graph-svg')).toHaveAttribute('data-curve', 'measured');
  await expect(page.getByTestId('class-graph-note')).toContainText('fitted to the counts measured one by one');
  await expect(page.getByTestId('complexity-check')).toContainText('the measurement agrees with it');
  await expect(page.getByTestId('class-graph-svg')).toHaveAttribute('data-size-axis', 'log');
  expect(await graph.locator('circle').count()).toBeGreaterThanOrEqual(4);
  await show(page, 'class-graph');
  await shot(page, 'class-graph', 'class-graph-n2-measured');
});

test('a class with no input size is still drawn, and says no size is measured yet', async ({ page }) => {
  test.setTimeout(90000);
  await page.setViewportSize({ width: 1440, height: 1250 });
  await page.getByRole('button', { name: 'Explore binary search example' }).click();
  await page.getByRole('tab', { name: 'Cost' }).click();
  await expect(page.getByTestId('complexity-class')).toHaveText('log n');
  await expect(page.getByTestId('class-graph-key')).toContainText('log n from the code');
  await expect(page.getByTestId('class-graph-note')).toContainText('No size has been measured yet');
  await expect(page.getByTestId('class-graph').locator('path.curve')).toHaveCount(1);
  await expect(page.getByTestId('class-graph').locator('circle')).toHaveCount(0);
  await show(page, 'class-graph');
  await shot(page, 'class-graph', 'class-graph-logn');
});

test('when the code gives no class, the graph draws the measurements alone and says why there is no curve', async ({ page }) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width: 1440, height: 1250 });
  await record(page, STACK, '5');
  await expect(page.getByTestId('complexity-refused')).toContainText('No fixed class.');
  // One size on its own is not a graph: the refused section keeps its sentence until a measurement adds sizes.
  await expect(page.getByTestId('class-graph')).toHaveCount(0);
  await page.getByTestId('growth-run').click();
  await expect(page.getByTestId('growth-verdict')).toBeVisible({ timeout: 90000 });
  // The code refuses this program, so there is no class of its own to draw: the curve is the one fitted to the counts.
  await expect(page.getByTestId('class-graph-note')).toContainText('fitted to the counts measured one by one');
  await expect(page.getByTestId('class-graph').locator('path.curve')).toHaveCount(1);
  await expect(page.getByTestId('complexity-check')).toContainText('The code gives no class for this program');
  expect(await page.getByTestId('class-graph').locator('circle').count()).toBeGreaterThanOrEqual(4);
  await show(page, 'class-graph');
  await shot(page, 'class-graph', 'class-graph-refused');
});
