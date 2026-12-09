// The structure view: the same steps drawn as the structure the pointers make, next to the memory view the canvas has
// always drawn. Measured as well as photographed: canvas size, boxes, edges, and how much fits the panel at 100%.
import { test, expect } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
const SHOTS = process.env.SHOTS_DIR || 'test-results/screens';
mkdirSync(SHOTS, { recursive: true });
const CODE = readFileSync('tests/fixtures/programs/treap_rollback_dsu.py', 'utf8');
// The steps the report names: inside split, after the merges, and the full scene at the end of the run.
const STEPS = (process.env.STRUCT_STEPS || '678,1544,1557').split(',').map(Number);

test('the treap is drawn as a tree, and the memory view is still one click away', async ({ page }) => {
  test.setTimeout(180000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expect(page.getByTestId('backend-state')).toContainText('Backend online');
  // The run is longer than the default 500 events: the steps this report names are at 678, 1544 and 1557.
  await page.getByLabel('Event limit').selectOption('2000');
  await page.getByLabel('Python source code').fill(CODE);
  await page.getByRole('button', { name: 'Run and record' }).click();
  await expect(page.getByText(/Step 1 of \d+/)).toBeVisible({ timeout: 90000 });

  // The variables column is its own panel and would set the canvas height: off, so before and after are comparable.
  await page.getByTestId('toggle-vars').click();

  for (const step of STEPS) {
    await page.locator('#step').fill(String(step - 1));
    await expect(page.getByText(new RegExp(`Step ${step} of`))).toBeVisible({ timeout: 15000 });
    await page.waitForTimeout(300);
    const panel = await page.evaluate(() => { const el = document.querySelector('.structure-scroll') as HTMLElement | null;
      return el ? { w: el.clientWidth, h: el.clientHeight } : null; });
    console.log(`STEP ${step} panel ${JSON.stringify(panel)}`);
    const mem = await measure(page);
    console.log(`STEP ${step} memory ${JSON.stringify(mem)}`);
    await page.locator('.structures').screenshot({ path: `${SHOTS}/step-${step}-memory.png` });

    await page.getByTestId('toggle-structure').click();
    await page.waitForTimeout(300);
    const str = await measure(page);
    console.log(`STEP ${step} structure ${JSON.stringify(str)}`);
    console.log(`STEP ${step} undrawn ${await page.locator('[data-testid=undrawn-summary]').innerText().catch(() => '')}`);
    await page.locator('.structures').screenshot({ path: `${SHOTS}/step-${step}-structure.png` });
    await page.getByTestId('toggle-structure').click();      // back to the memory view, so each step starts the same way
  }
});

async function measure(page: import('@playwright/test').Page) {
  const svg = page.getByTestId('structure-svg');
  const attrs = await svg.evaluate((el) => ({ w: el.getAttribute('width'), h: el.getAttribute('height'), vb: el.getAttribute('viewBox'), zoom: el.getAttribute('data-zoom') }));
  return {
    canvas: `${attrs.vb}`,
    zoom: await page.getByTestId('zoom-level').innerText(),
    boxes: await page.locator('[data-testid^="box-"]').count(),
    edges: await page.locator('svg[data-testid=structure-svg] path.arrow').count(),
    cells: await page.locator('svg[data-testid=structure-svg] .cell-box').count(),
  };
}
