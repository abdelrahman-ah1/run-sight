// The dijkstra half: the same graph, drawn as a graph. The proof runs on the Python mirror of his C++ program, because
// the C++ recorder needs g++ and gdb and this machine has no gdb (see the fixture header).
import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
const SHOTS = process.env.SHOTS_DIR || 'test-results/screens';
mkdirSync(SHOTS, { recursive: true });
const CODE = readFileSync('tests/fixtures/programs/dijkstra_weights.py', 'utf8');
const STEPS = (process.env.DIJ_STEPS || '75,126,318').split(',').map(Number);

async function record(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expect(page.getByTestId('backend-state')).toContainText('Backend online');
  await page.getByLabel('Event limit').selectOption('2000');
  await page.getByLabel('Python source code').fill(CODE);
  await page.getByRole('button', { name: 'Run and record' }).click();
  await expect(page.getByText(/Step 1 of \d+/)).toBeVisible({ timeout: 90000 });
  await page.getByTestId('toggle-vars').click();
}

test('the dijkstra run is drawn as a graph', async ({ page }) => {
  test.setTimeout(180000);
  await record(page);
  for (const step of STEPS) {
    await page.locator('#step').fill(String(step - 1));
    await expect(page.getByText(new RegExp(`Step ${step} of`))).toBeVisible({ timeout: 15000 });
    await page.waitForTimeout(300);
    const mem = await page.getByTestId('structure-svg').evaluate((el) => ({ vb: el.getAttribute('viewBox'), zoom: el.getAttribute('data-zoom') }));
    await page.locator('.structures').screenshot({ path: `${SHOTS}/dij-${step}-memory.png` });
    await page.getByTestId('toggle-structure').click();
    await page.waitForTimeout(400);
    const svg = page.getByTestId('structure-svg');
    const str = await svg.evaluate((el) => ({ vb: el.getAttribute('viewBox'), zoom: el.getAttribute('data-zoom') }));
    const heads = await page.locator('svg[data-testid=structure-svg] text.card-head').allInnerTexts();
    const labels = await page.locator('svg[data-testid=structure-svg] text.edge-label').allInnerTexts();
    console.log(`DIJ ${step} memory ${JSON.stringify(mem)} structure ${JSON.stringify(str)} decision ${await page.locator('.structures').getAttribute('data-decision')}`);
    console.log(`DIJ ${step} vertices ${JSON.stringify(heads)} weights ${JSON.stringify(labels)}`);
    await page.locator('.structures').screenshot({ path: `${SHOTS}/dij-${step}-structure.png` });
    await page.getByTestId('toggle-structure').click();
  }
});
