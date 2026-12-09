// The structure view: the same steps drawn as the structure the pointers make, next to the memory view the canvas has
// always drawn. Measured as well as photographed: canvas size, boxes, edges, and which signal decided the shape.
import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
const SHOTS = process.env.SHOTS_DIR || 'test-results/screens';
mkdirSync(SHOTS, { recursive: true });
const CODE = readFileSync('tests/fixtures/programs/treap_rollback_dsu.py', 'utf8');
// The steps the report names: inside split, after the merges, and the full scene at the end of the run.
const STEPS = (process.env.STRUCT_STEPS || '678,1544,1557').split(',').map(Number);

// Run the program once with a limit big enough for the steps above, and turn the variables column off so its height does
// not set the canvas height (before and after stay comparable).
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

async function jump(page: Page, step: number) {
  await page.locator('#step').fill(String(step - 1));
  await expect(page.getByText(new RegExp(`Step ${step} of`))).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(300);
}

test('the treap is drawn as a tree, and the memory view is still one click away', async ({ page }) => {
  test.setTimeout(180000);
  await record(page);
  for (const step of STEPS) {
    await jump(page, step);
    const panel = await page.evaluate(() => { const el = document.querySelector('.structure-scroll') as HTMLElement | null;
      return el ? { w: el.clientWidth, h: el.clientHeight } : null; });
    console.log(`STEP ${step} panel ${JSON.stringify(panel)}`);
    const mem = await measure(page);
    console.log(`STEP ${step} memory ${JSON.stringify(mem)}`);
    await page.locator('.structures').screenshot({ path: `${SHOTS}/step-${step}-memory.png` });

    await page.getByTestId('toggle-structure').click();
    await page.waitForTimeout(300);
    const str = await measure(page);
    console.log(`STEP ${step} structure ${JSON.stringify(str)} decision ${await page.locator('.structures').getAttribute('data-decision')}`);
    console.log(`STEP ${step} undrawn ${await page.locator('[data-testid=undrawn-summary]').innerText().catch(() => '')}`);
    await page.locator('.structures').screenshot({ path: `${SHOTS}/step-${step}-structure.png` });
    await page.getByTestId('toggle-structure').click();      // back to the memory view, so each step starts the same way
  }
});

// The pointer shape alone cannot tell a spine from a chain: on some steps the treap is a spine with one child slot in
// use, so the field name is what lets the canvas draw it as a tree. Without that signal those steps fall back to the
// memory view, which is what the first screenshot shows.
test('a field name decides the shape where the pointers alone cannot', async ({ page }) => {
  test.setTimeout(180000);
  await record(page);
  // Which steps are spines depends on the run's random seed, so look at a few and use the first one a name decides.
  const candidates = [114, 200, 320, 460, 600, 760, 900, 1040, 1180];
  let found: { step: number; decision: string } | null = null;
  for (const step of candidates) {
    await jump(page, step);
    await page.getByTestId('toggle-structure').click();
    await page.waitForTimeout(200);
    const decision = (await page.locator('.structures').getAttribute('data-decision')) ?? '';
    const header = await page.locator('.structures-head small').innerText();
    const drawn = /decided by/.test(header);                 // the structure view only says this when it drew something
    await page.getByTestId('toggle-structure').click();
    if (drawn && decision.startsWith('name:')) { found = { step, decision }; break; }
  }
  expect(found, 'no step in this run was decided by a name').not.toBeNull();
  const { step, decision } = found!;
  await jump(page, step);
  await page.locator('.structures').screenshot({ path: `${SHOTS}/names-step-${step}-memory.png` });
  await page.getByTestId('toggle-structure').click();
  await page.waitForTimeout(300);
  console.log(`NAMES step ${step} decision ${decision} header ${await page.locator('.structures-head small').innerText()}`);
  console.log(`NAMES step ${step} structure ${JSON.stringify(await measure(page))}`);
  await page.locator('.structures').screenshot({ path: `${SHOTS}/names-step-${step}-structure.png` });
});

async function measure(page: Page) {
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
