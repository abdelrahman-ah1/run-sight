// The structures panel keeps a size of its own: the drawing has real height, nothing else on the page changes it, and
// fullscreen gives it the whole window with the source floating over it, where the reader left it.
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';

const SRC = 'grid = [[0, 1, 0], [0, 0, 1], [1, 0, 0]]\nprint(grid[0][1])\n';

async function record(page: Page, width = 1440, height = 900) {
  await page.setViewportSize({ width, height });
  await page.goto('/');
  await expect(page.getByTestId('backend-state')).toContainText('Backend online');
  await page.getByLabel('Python source code').fill(SRC);
  await page.getByRole('button', { name: 'Run and record' }).click();
  await expect(page.getByText(/Step 1 of \d+/)).toBeVisible({ timeout: 30000 });
  await page.getByRole('button', { name: 'Last', exact: true }).click();
  await expect(page.locator('.structure-scroll')).toBeVisible();
}

const boxOf = async (page: Page, sel: string) => (await page.locator(sel).first().boundingBox())!;

test('the diagram box keeps its height when the details panel is hidden and shown again', async ({ page }) => {
  await record(page);
  const before = await boxOf(page, '.structure-scroll');
  expect(before.height).toBeGreaterThan(400);          // real height, not a strip
  await page.getByTestId('details-toggle').click();    // Hide details: the tab strip below collapses
  await expect(page.getByTestId('details-toggle')).toHaveText('Show details');
  await page.waitForTimeout(250);
  const hidden = await boxOf(page, '.structure-scroll');
  expect(Math.abs(hidden.height - before.height)).toBeLessThanOrEqual(1);
  expect(Math.abs(hidden.width - before.width)).toBeLessThanOrEqual(1);
  await page.getByTestId('details-toggle').click();    // Show details: it grows back
  await expect(page.getByTestId('details-toggle')).toHaveText('Hide details');
  await page.waitForTimeout(250);
  const shown = await boxOf(page, '.structure-scroll');
  expect(Math.abs(shown.height - before.height)).toBeLessThanOrEqual(1);
});

test('fullscreen fills the window with the drawing and the source floats over it', async ({ page }) => {
  await record(page);
  const normal = await boxOf(page, '.structure-scroll');
  // The control is an icon, not a word: the accessible name says which way it will go, and it is the same size as
  // the zoom buttons beside it.
  const full = page.getByTestId('toggle-fullscreen');
  await expect(full).toHaveAccessibleName('Fullscreen');
  await expect(full).toHaveAttribute('title', /Fullscreen/);
  expect((await full.innerText()).trim()).toBe('');
  const zoomIn = await boxOf(page, '[aria-label="Zoom in"]');
  const iconButton = await boxOf(page, '[data-testid="toggle-fullscreen"]');
  expect(Math.round(iconButton.width)).toBe(Math.round(zoomIn.width));
  expect(Math.round(iconButton.height)).toBe(Math.round(zoomIn.height));
  const expandPath = await full.locator('path').getAttribute('d');
  await full.click();
  await expect(full).toHaveAccessibleName('Exit fullscreen');
  expect(await full.locator('path').getAttribute('d')).not.toBe(expandPath);   // the icon itself changes
  const panel = await boxOf(page, '.structures');
  const viewport = page.viewportSize()!;
  expect(Math.round(panel.width)).toBe(viewport.width);
  expect(Math.round(panel.height)).toBe(viewport.height);
  const drawing = await boxOf(page, '.structure-scroll');
  expect(drawing.height).toBeGreaterThan(normal.height);   // the drawing really fills the window
  const code = page.getByTestId('fs-code');
  await expect(code).toBeVisible();
  await expect(code).toContainText('Source');
  // Escape leaves fullscreen and the panel returns to the size it had on the page.
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('fs-code')).toHaveCount(0);
  const back = await boxOf(page, '.structure-scroll');
  expect(Math.abs(back.height - normal.height)).toBeLessThanOrEqual(1);
});

test('the floating source closes with its own Close button, not only with Escape', async ({ page }) => {
  await record(page);
  await page.getByTestId('toggle-fullscreen').click();
  const code = page.getByTestId('fs-code');
  await expect(code).toBeVisible();
  // Its own button, pressed on the head that drags the window: the head must not take the press, or the click lands on
  // the head and the window never closes.
  await code.getByRole('button', { name: 'Close (Esc)' }).click();
  await expect(page.getByTestId('fs-code')).toHaveCount(0);
  await expect(page.getByTestId('toggle-fullscreen')).toHaveAccessibleName('Fullscreen');
  await expect(page.locator('.structures')).not.toHaveClass(/is-fullscreen/);
});

test('fullscreen carries Previous, Next, Replay and the step counter, and the page bar is not shown twice', async ({ page }) => {
  await record(page);                                   // ends at the last step
  await page.getByTestId('toggle-fullscreen').click();
  const counter = page.getByTestId('fs-step-count');
  await expect(counter).toHaveText(/^Step \d+ of \d+$/);
  const last = (await counter.textContent())!;
  // The page's own step bar is hidden under fullscreen, so one set of controls is on screen.
  await expect(page.locator('.controls')).toBeHidden();
  // At the end the play button offers Replay, as the page bar does.
  await expect(page.getByTestId('fs-play')).toContainText('Replay');
  await page.getByRole('button', { name: 'Previous step' }).click();
  await expect(counter).not.toHaveText(last);
  await page.getByRole('button', { name: 'Next step' }).click();
  await expect(counter).toHaveText(last);
  // Same state as the page bar: stepping in fullscreen moves the page's own step too.
  await page.getByRole('button', { name: 'Previous step' }).click();
  const here = (await counter.textContent())!;
  await page.keyboard.press('Escape');
  await expect(page.getByText(here, { exact: true })).toBeVisible();
  await page.getByTestId('toggle-fullscreen').click();
  await page.getByTestId('fs-play').click();            // Replay from the end
  await expect(counter).not.toHaveText(last);
});

test('at phone width the zoom row stays on one line and the icon still fills the screen', async ({ page }) => {
  await record(page, 360, 780);
  const row = await boxOf(page, '.zoom-bar');
  const zoomIn = await boxOf(page, '[aria-label="Zoom in"]');
  const fs = await boxOf(page, '[data-testid="toggle-fullscreen"]');
  // Nothing wraps: the icon sits on the same line as the zoom buttons, inside the row's own height.
  expect(Math.abs(fs.y - zoomIn.y)).toBeLessThanOrEqual(1);
  expect(fs.y + fs.height).toBeLessThanOrEqual(row.y + row.height + 1);
  await page.getByTestId('toggle-fullscreen').click();
  await expect(page.getByTestId('toggle-fullscreen')).toHaveAccessibleName('Exit fullscreen');
  await expect(page.getByTestId('fs-code')).toBeVisible();
});

test('the floating source stays where it is dropped, and is remembered for the session', async ({ page }) => {
  await record(page);
  await page.getByTestId('toggle-fullscreen').click();
  const handle = page.getByTestId('fs-code-handle');
  await expect(handle).toBeVisible();
  const start = (await boxOf(page, '.fs-code'));
  const h = (await handle.boundingBox())!;
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down();
  await page.mouse.move(h.x + h.width / 2 + 220, h.y + h.height / 2 + 140, { steps: 8 });
  await page.mouse.up();
  const moved = await boxOf(page, '.fs-code');
  expect(Math.round(moved.x - start.x)).toBe(220);
  expect(Math.round(moved.y - start.y)).toBe(140);
  // Leaving fullscreen and coming back puts it where it was left, not at the default corner.
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('fs-code')).toHaveCount(0);
  await page.getByTestId('toggle-fullscreen').click();
  const again = await boxOf(page, '.fs-code');
  expect(Math.abs(again.x - moved.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(again.y - moved.y)).toBeLessThanOrEqual(1);
});
