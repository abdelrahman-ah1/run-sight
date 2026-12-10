// The dijkstra half: the same graph, drawn as a graph. The proof runs on the Python mirror of his C++ program, because
// the C++ recorder needs g++ and gdb and this machine has no gdb (see the fixture header).
import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
const SHOTS = process.env.SHOTS_DIR || 'test-results/screens';
mkdirSync(SHOTS, { recursive: true });
const CODE = readFileSync('tests/fixtures/programs/dijkstra_weights.py', 'utf8');

// Run the program once and report how many steps the recording has. Its length belongs to the machine that made it: a
// busy CI runner records a shorter run than a laptop, so the steps are picked from the recording itself below, and a
// fixed number would wait for a step the trace never reaches.
async function record(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expect(page.getByTestId('backend-state')).toContainText('Backend online');
  await page.getByLabel('Event limit').selectOption('2000');
  await page.getByLabel('Python source code').fill(CODE);
  await page.getByRole('button', { name: 'Run and record' }).click();
  await expect(page.getByText(/Step 1 of \d+/)).toBeVisible({ timeout: 90000 });
  await page.getByTestId('toggle-vars').click();
  const total = Number((await page.locator('#step').getAttribute('max')) ?? 0) + 1;
  // The recording's own status goes in the log, so a capture that stopped at a time or event limit reads as that and not
  // as a shorter program.
  const status = (await page.locator('.run-status').innerText()).replace(/\s+/g, ' ');
  console.log(`DIJ recording ${total} steps · ${status.slice(0, 220)}`);
  return total;
}

// A quarter in, past the middle, and the step before the run's last one, where every vertex is settled. The last step
// itself has no frame left to draw, so it is never one of them. DIJ_STEPS still points the test at exact steps by hand;
// steps the recording does not reach are dropped.
const pick = (total: number) => {
  const wanted = process.env.DIJ_STEPS ? process.env.DIJ_STEPS.split(',').map(Number)
    : [Math.round(total / 4), Math.round(total * 2 / 5), total - 1];
  return [...new Set(wanted.filter((s) => Number.isInteger(s) && s >= 1 && s <= total))];
};

test('the dijkstra run is drawn as a graph', async ({ page }) => {
  test.setTimeout(180000);
  const total = await record(page);
  for (const step of pick(total)) {
    await page.locator('#step').fill(String(step - 1));
    await expect(page.getByText(new RegExp(`Step ${step} of`))).toBeVisible({ timeout: 15000 });
    // A step that draws nothing fails here in seconds with the panel's own words, instead of hanging on a locator that
    // never resolves.
    await expect(page.getByTestId('structure-svg')).toBeVisible({ timeout: 10000 });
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
