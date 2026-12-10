import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
// Every variable that holds a plain value is drawn as its own box on the canvas, with an arrow from its name in the
// frame row, the same way a list pointer runs from a name to the list it refers to. A list stays one box with its cells.
const load = (page: Page, name: string) => page.getByLabel('Example trace').selectOption(name);
const seek = (page: Page, i: number) => page.getByLabel('Step timeline').fill(String(i));
// Where an arrow ends, in screen pixels.
const arrowEnd = (page: Page, to: string) => page.locator(`path.var-arrow[data-to="${to}"]`).first()
  .evaluate((p: SVGPathElement) => { const q = p.getPointAtLength(p.getTotalLength()), m = p.getScreenCTM()!; const r = new DOMPoint(q.x, q.y).matrixTransform(m); return { x: r.x, y: r.y }; });
test.beforeEach(async ({ page }) => { await page.goto('/'); });

test('two integers are two boxes side by side, each with an arrow from its name', async ({ page }) => {
  await load(page, '02_loop');
  await seek(page, 8);
  await expect(page.locator('[data-testid^="value-"]')).toHaveCount(2);
  const a = (await page.getByTestId('value-0:total').boundingBox())!, b = (await page.getByTestId('value-0:i').boundingBox())!;
  expect(Math.abs(a.y - b.y)).toBeLessThan(1);        // one row
  expect(b.x).toBeGreaterThan(a.x + a.width);         // side by side
  await expect(page.getByTestId('value-0:total')).toContainText('3');
  await expect(page.getByTestId('value-0:i')).toContainText('2');
  // The row keeps the name and points at the box; the value itself is in the box, not in the row.
  const row = page.getByTestId('var-0-total');
  await expect(row).toHaveAttribute('data-target', '0:total');
  await expect(row.locator('.frame-dot')).toHaveCount(1);
  await expect(row.locator('.frame-val')).toHaveCount(0);
  // The arrow ends on the box's top edge, in the middle, not on a name tag.
  const end = await arrowEnd(page, '0:total');
  expect(Math.abs(end.y - a.y)).toBeLessThan(5);
  expect(end.x).toBeGreaterThan(a.x + a.width * 0.3); expect(end.x).toBeLessThan(a.x + a.width * 0.7);
});

test('a program that only uses integers no longer shows an empty canvas', async ({ page }) => {
  await load(page, '02_loop');
  await seek(page, 2);                                  // total = 0, nothing on the heap yet
  await expect(page.getByTestId('frames')).toBeVisible();
  await expect(page.getByTestId('structures-empty')).toHaveCount(0);
  await expect(page.getByTestId('value-0:total')).toContainText('0');
  // Hiding the frames hides the boxes with their names: a box with nothing pointing at it says nothing.
  await page.getByTestId('toggle-vars').click();
  await expect(page.locator('[data-testid^="value-"]')).toHaveCount(0);
  await page.getByTestId('toggle-vars').click();
  await expect(page.locator('[data-testid^="value-"]')).toHaveCount(1);
});

test('a list stays one box, and the names that point at it get arrows instead of boxes', async ({ page }) => {
  await load(page, '05_alias');
  await page.getByRole('button', { name: 'Last', exact: true }).click();
  await expect(page.locator('[data-testid^="value-"]')).toHaveCount(0);
  await expect(page.getByTestId('box-o1').locator('.cell-box')).toHaveCount(2);
  await expect(page.locator('path.var-arrow[data-to="o1"]')).toHaveCount(2);
});

test('a changed value shows the old one crossed out in its box, then the new one alone', async ({ page }) => {
  await load(page, '02_loop');
  await seek(page, 8);          // total goes 1 -> 3 on this step
  await expect(page.getByTestId('old-value-0:total')).toHaveText('1');
  await seek(page, 9);
  await expect(page.getByTestId('value-0:total')).toContainText('3');
});

test('each frame gets its own box for the same name', async ({ page }) => {
  await load(page, '03_recursion');
  await seek(page, 11);
  await expect(page.locator('[data-testid^="value-"]')).toHaveCount(3);
  await expect(page.getByTestId('value-3:n')).toContainText('1');
  await expect(page.getByTestId('value-2:n')).toContainText('2');
});
