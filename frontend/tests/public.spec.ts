import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { createServer as netServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The page as a public server serves it (backend CODEVIZ_PUBLIC=1, the built frontend from the same address), with the
// Turnstile visitor check on: the page passes the check before its first run, the Content-Security-Policy lets
// everything it needs load and nothing more (no violation during a Python run, a C++ run and a growth estimate), and the
// wording, terms and privacy fit a public site. Cloudflare is faked on both sides: the Turnstile script in the browser
// and siteverify for the backend. Needs the built page (npx vite build) and a working sandbox (public mode refuses to
// start without one), so it runs in the CI job that has both and is skipped elsewhere.
const repo = fileURLToPath(new URL('../..', import.meta.url));
const dist = join(repo, 'frontend', 'dist');
const python = process.env.CODEVIZ_PYTHON || 'python3';
let backend: ChildProcess | null = null, verify: Server | null = null, base = '', folder = '', log = '';
const verified: string[] = [];

async function freePort(): Promise<number> {
  return new Promise((resolve) => { const s = netServer().listen(0, '127.0.0.1', () => { const { port } = s.address() as AddressInfo; s.close(() => resolve(port)); }); });
}

test.beforeAll(async () => {
  test.setTimeout(60000);
  if (!existsSync(join(dist, 'index.html'))) return;
  verify = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const token = new URLSearchParams(body).get('response') ?? '';
      verified.push(token);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ success: token === 'good', action: 'visitor' }));
    });
  });
  await new Promise<void>((r) => verify!.listen(0, '127.0.0.1', () => r()));
  const port = await freePort();
  folder = mkdtempSync(join(tmpdir(), 'codeviz-public-spec-'));
  backend = spawn(python, ['-m', 'uvicorn', 'backend.app:app', '--host', '127.0.0.1', '--port', String(port)], {
    cwd: repo, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, CODEVIZ_PUBLIC: '1', CODEVIZ_SANDBOX: 'on', CODEVIZ_STATIC: dist, CODEVIZ_TOKEN_FILE: join(folder, 'token'),
      CODEVIZ_CONTACT: 'help@example.org', CODEVIZ_TURNSTILE_SITE_KEY: 'site-key-for-tests', CODEVIZ_TURNSTILE_SECRET: 'secret-for-tests',
      CODEVIZ_TURNSTILE_VERIFY_URL: `http://127.0.0.1:${(verify.address() as AddressInfo).port}/siteverify` },
  });
  backend.stderr?.on('data', (c) => { log += c; });
  for (let i = 0; i < 100 && backend.exitCode === null; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) { base = `http://127.0.0.1:${port}`; break; } } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
});

test.afterAll(async () => {
  backend?.kill();
  verify?.close();
  if (folder) rmSync(folder, { recursive: true, force: true });
});

// Turnstile in the browser: hands over `token` as soon as the page asks, the way the invisible widget does.
async function fakeTurnstile(page: Page, token: string) {
  await page.route('https://challenges.cloudflare.com/**', (route) => route.fulfill({ contentType: 'text/javascript', body:
    `window.turnstile = { render(el, o) { setTimeout(() => o.callback(${JSON.stringify(token)}), 20); return 'w1'; }, remove() {} };` }));
  await page.addInitScript(() => {
    (window as unknown as { cspViolations: string[] }).cspViolations = [];
    document.addEventListener('securitypolicyviolation', (e) =>
      (window as unknown as { cspViolations: string[] }).cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
}

async function record(page: Page, language: 'python' | 'cpp', source: string) {
  await page.getByLabel('Language').selectOption(language);
  const edit = page.getByRole('button', { name: 'Edit code' });
  if (await edit.isVisible()) await edit.click();
  await page.getByLabel(language === 'cpp' ? 'C++ source code' : 'Python source code').fill(source);
  await page.getByRole('button', { name: 'Run and record' }).click();
}

test('a public server: the visitor check, a policy that blocks nothing the page needs, and public wording', async ({ page, browserName }) => {
  test.skip(!base, `needs the built page and a working sandbox${log ? `: ${log.trim().split('\n').pop()}` : ''}`);
  test.skip(browserName !== 'chromium', 'one engine is enough for the server side');
  test.setTimeout(90000);
  await fakeTurnstile(page, 'good');
  await page.goto(base);
  await expect(page.getByTestId('backend-state')).toContainText('Server online');
  await expect(page.getByText('runs on the server, in a sandbox')).toBeVisible();
  await expect(page.getByTestId('hosted-note').getByRole('link', { name: 'Privacy' })).toHaveAttribute('href', '/privacy');

  await record(page, 'python', 'n = 5\ntotal = 0\nfor i in range(n):\n    total += i\nprint(total)\n');
  await expect(page.locator('.run-status')).toContainText('Recorded run: ok', { timeout: 30000 });
  expect(verified).toEqual(['good']);                              // checked once, before the first run

  await page.getByRole('tab', { name: 'Cost' }).click();           // the growth estimate's counting runs need the cookie too
  await page.getByTestId('growth-run').click();
  await expect(page.getByTestId('growth-verdict')).toBeVisible({ timeout: 60000 });

  await record(page, 'cpp', '#include <cstdio>\nint main() {\n    int* p = new int[2];\n    p[0] = 7;\n    printf("%d\\n", p[0]);\n    delete[] p;\n}\n');
  await expect(page.locator('.run-status')).toContainText('Recorded run: ok', { timeout: 30000 });
  expect(verified).toEqual(['good']);
  expect(await page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations)).toEqual([]);

  await page.getByTestId('hosted-note').getByRole('link', { name: 'Privacy' }).click();
  await expect(page.getByRole('heading', { name: 'Privacy', level: 1 })).toBeVisible();
  await expect(page.getByRole('link', { name: 'help@example.org' })).toHaveAttribute('href', 'mailto:help@example.org');
  // exact: the footer's acceptance line links "terms of use" to the same page, and both names contain "Terms".
  await page.getByRole('link', { name: 'Terms', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Terms of use', level: 1 })).toBeVisible();
});

test('a failed visitor check says what to do, and runs nothing', async ({ page, browserName }) => {
  test.skip(!base, 'needs the built page and a working sandbox');
  test.skip(browserName !== 'chromium', 'one engine is enough for the server side');
  await fakeTurnstile(page, 'bad');
  await page.goto(base);
  await expect(page.getByTestId('backend-state')).toContainText('Server online');
  await record(page, 'python', 'x = 1\n');
  await expect(page.getByTestId('run-error')).toContainText('The browser check did not pass. Reload the page to try again.');
  await expect(page.locator('.run-status')).toHaveCount(0);                     // no recording opened
});

// The embed page under the policy a public server actually sends it: the brand mark is this site's own file, so the embed
// policy has to let it load, and the page has to stay frameable and free of analytics. No real recording is needed: the
// bar and its mark are drawn before the trace is asked for, so an expired link still says whose recording it is.
test('the embed page: the brand mark loads under the embed policy, the page stays frameable, and nothing is tracked', async ({ page, browserName }) => {
  test.skip(!base, `needs the built page and a working sandbox${log ? `: ${log.trim().split('\n').pop()}` : ''}`);
  test.skip(browserName !== 'chromium', 'one engine is enough for the server side');
  const id = 'C'.repeat(22);
  const marks: number[] = [], outside: string[] = [];
  page.on('response', (r) => { if (/\/brand\/runsight-logo(-dark)?\.svg$/.test(r.url())) marks.push(r.status()); });
  page.on('request', (r) => { if (!r.url().startsWith(base)) outside.push(r.url()); });
  await page.addInitScript(() => {
    (window as unknown as { cspViolations: string[] }).cspViolations = [];
    document.addEventListener('securitypolicyviolation', (e) =>
      (window as unknown as { cspViolations: string[] }).cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`));
  });

  // What the embed is served with: the image is this site's own, any site may frame the page, no analytics host is named.
  const headers = (await page.request.get(`${base}/embed/${id}`)).headers();
  const csp = headers['content-security-policy'];
  expect(csp).toContain("img-src 'self'");
  expect(csp).toContain('frame-ancestors *');
  expect(csp).not.toMatch(/clarity|googletagmanager|google-analytics|doubleclick/);
  expect(headers['x-frame-options']).toBeUndefined();

  await page.goto(`${base}/embed/${id}`);
  const mark = page.getByTestId('embed-brand-logo');
  await expect(mark).toBeVisible();
  await expect(mark).toHaveAttribute('alt', 'RunSight');
  await expect(mark).toHaveAttribute('src', /^\/brand\/runsight-logo(-dark)?\.svg$/);
  // Decoded, not merely declared in the markup: an image the policy blocked never gets a natural width.
  expect(await mark.evaluate((img: HTMLImageElement) => img.complete)).toBe(true);
  expect(await mark.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  expect(await mark.evaluate((img: HTMLImageElement) => img.naturalHeight)).toBeGreaterThan(0);
  expect(marks).toEqual([200]);
  expect(await page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations)).toEqual([]);
  expect(outside).toEqual([]);
  expect((await page.context().cookies()).filter((c) => c.name === 'codeviz_visitor')).toEqual([]);
});
