// Access marks in the browser: the step's line touched a cell, so the cell wears a ring. Screenshots go to SHOTS_DIR.
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { mkdirSync, readFileSync } from 'node:fs';
const SHOTS = process.env.SHOTS_DIR || 'test-results/screens';
mkdirSync(SHOTS, { recursive: true });

// The shape from the user's own screenshot: a list of rows, a loop that takes one row at a time, and a comparison on
// line 11 that fetches nothing (so line 11 must stay unmarked while line 9 carries the mark).
const BFS = `edges = [[1, 0, 1], [3, 0, 2], [2, 1, 2], [4, 2, 3]]
n = 5
visited = {0: True}
order = []
parent = {}
while len(visited) < 4:
    m = 9729
    best = None
    for w, u, v in edges:
        if (u in visited and v not in visited) or (v in visited and u not in visited):
            if w < m:
                m = w
                best = (u, v)
    if best is None:
        break
    visited[best[1] if best[1] not in visited else best[2]] = True
    order.append(best)
print(len(visited))
`;
const MARKS = `rows = [[1, 2], [3, 4]]
total = 0
for r in rows:
    total += r[1]
rows[0][0] = 9
print(total)
`;
const rings = (page: Page) => page.locator('[data-testid^="access-ring-"]');
const seek = async (page: Page, i: number) => { await page.getByLabel('Step timeline').fill(String(i)); await page.waitForTimeout(15); };
const total = async (page: Page) => Number((await page.getByText(/Step \d+ of (\d+)/).textContent())!.match(/of (\d+)/)![1]);
const settle = (page: Page) => page.waitForFunction(() => document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity && a.playState === 'running').length === 0, null, { timeout: 5000 }).then(() => page.waitForTimeout(150));

const lineOf = async (page: Page) => Number(((await page.locator('.event-status b').first().textContent()) ?? '').match(/[Ll]ine (\d+)/)?.[1]);
async function run(page: Page, code: string) {
  await page.goto('/');
  await expect(page.getByTestId('backend-state')).toContainText('Backend online');
  await page.getByLabel(/source code/).fill(code);
  await page.getByRole('button', { name: 'Run and record' }).click();
  await expect(page.getByText(/Step 1 of \d+/)).toBeVisible({ timeout: 30000 });
  await page.waitForTimeout(300);
}
// The first step whose source line is `line` and which carries an access mark.
async function seekToMarked(page: Page, line: number): Promise<number | null> {
  const n = await total(page);
  for (let i = 1; i <= n; i++) {
    await seek(page, i);
    if (await lineOf(page) === line && await rings(page).count()) { await settle(page); return i; }
  }
  return null;
}

test('the row the loop takes wears the ring, on the loop line only', async ({ page }) => {
  test.setTimeout(90000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await run(page, BFS);
  const step = await seekToMarked(page, 9);
  expect(step, 'a step on line 9 that reads a row').not.toBeNull();
  await expect(rings(page)).toHaveCount(1);
  await expect(rings(page).first()).toHaveAttribute('data-mode', 'read');
  // The mark belongs to the line that fetched, and the summary says so in words. `edges` (equal rows of ints) is drawn
  // as a grid, so the loop taking one of its rows reads "row N".
  await expect(page.getByTestId('lane-summaries')).toContainText(/reading row \d/);
  await page.locator('.structures').screenshot({ path: `${SHOTS}/access-bfs-loop-line.png` });
  // Line 11 is a comparison: it fetches nothing, so it must not wear a ring of its own.
  for (let i = step! + 1; i <= await total(page); i++) {
    await seek(page, i);
    if (await lineOf(page) === 11) { expect(await rings(page).count(), 'line 11 fetches nothing').toBe(0); break; }
  }
});

test('a write is a thicker ring with an arrow-in, and the read and the write of one line are both shown', async ({ page }) => {
  test.setTimeout(90000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await run(page, MARKS);
  const step = await seekToMarked(page, 5);
  expect(step, 'the step on the store line').not.toBeNull();
  await expect(rings(page)).toHaveCount(2);   // rows[0][0] = 9 reads rows[0] and writes a cell of the inner list
  await expect(page.locator('[data-mode="read"]')).toHaveCount(1);
  await expect(page.locator('[data-mode="write"]')).toHaveCount(1);
  await expect(page.locator('[data-mode="write"]')).toHaveAttribute('data-exact', 'yes');
  await expect(page.locator('.access-in')).toHaveCount(1);   // the arrow-in belongs to the write only
  // The write goes into a cell of the grid now that a named row no longer drops the grid: [0][0] names the row and the cell.
  await expect(page.getByTestId('lane-summaries')).toContainText(/writing (cell 0|\[0\]\[0\])/);
  await page.locator('.structures').screenshot({ path: `${SHOTS}/access-read-and-write.png` });
  // A phone keeps the ring legible: it is a shape on the cell, not a colour that a small screen washes out.
  await page.setViewportSize({ width: 390, height: 844 });
  await seek(page, step!);
  await settle(page);
  await page.locator('.structures').screenshot({ path: `${SHOTS}/access-phone.png` });
});

test('a recording made before access marking draws no rings', async ({ page }) => {
  test.setTimeout(90000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/');
  // The bundled example with its access marks removed: what a recording from an older tracer looks like.
  const old = JSON.parse(readFileSync(new URL('../public/examples/04_list_mutation.trace.json', import.meta.url), 'utf8'));
  for (const e of old.events) delete e.accesses;
  await page.locator('input[type=file]').setInputFiles({ name: 'old.trace.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(old)) });
  await expect(page.getByText(/Step 1 of \d+/)).toBeVisible({ timeout: 30000 });
  for (const i of [1, 2, 3, 4]) { await seek(page, i); expect(await rings(page).count()).toBe(0); }
});

// Dict keys and object fields (slice 4c): the same ring, on the row of the key or the line of the field.
const KEYS = `class Node:
    def __init__(self, val):
        self.val = val
        self.next = None
head = Node(1)
head.next = Node(2)
count = {'a': 1, 'b': 2}
count['a'] += 1
total = head.val + head.next.val
count['b'] = total
print(count)
`;
async function ringedOn(page: Page, line: number) {
  const step = await seekToMarked(page, line);
  expect(step, `a step on line ${line} that touches something`).not.toBeNull();
  return step!;
}

test('a dict key wears the ring on its row, and a field on its line or pointer compartment', async ({ page }) => {
  test.setTimeout(90000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await run(page, KEYS);
  await ringedOn(page, 8);                                      // count['a'] += 1: read and write of one key
  await expect(rings(page)).toHaveCount(1);
  await expect(rings(page).first()).toHaveAttribute('data-mode', 'readwrite');   // += reads and writes the one key: thick ring with the arrow-in
  await expect(page.locator('[data-testid^="access-ring-"][data-testid$="-row0"]')).toHaveCount(1);
  await page.locator('.structures').screenshot({ path: `${SHOTS}/access-dict-key.png` });
  await ringedOn(page, 9);                                      // head.val + head.next.val: the last two touches are drawn
  await expect(rings(page)).toHaveCount(2);
  await expect(page.locator('[data-testid="access-ring-o1-node"]')).toHaveCount(1);
  await expect(page.locator('[data-testid="access-ring-o2-node"]')).toHaveCount(1);
  await expect(page.getByTestId('lane-summaries')).toContainText(/reading fields? [a-z, ]*val/);
  await page.locator('.structures').screenshot({ path: `${SHOTS}/access-object-fields.png` });
  await ringedOn(page, 10);                                     // count['b'] = total
  await expect(page.locator('[data-testid$="-row1"]')).toHaveAttribute('data-mode', 'write');
  await page.locator('.structures').screenshot({ path: `${SHOTS}/access-dict-write.png` });
});
