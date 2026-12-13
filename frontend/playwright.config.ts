import { defineConfig } from '@playwright/test';
// Two servers: the Vite dev server (the app) and the FastAPI backend (/api, proxied by Vite).
// CODEVIZ_PYTHON picks the Python that has backend/requirements.txt installed (default: python3).
const python = process.env.CODEVIZ_PYTHON || 'python3';
export default defineConfig({
  testDir: './tests', testMatch: '**/*.spec.ts', workers: 1,
  // 60 s per test, not Playwright's 30 s: the failures this repo has seen were all a first navigation into a cold Vite dev
  // server, which is setup rather than behaviour. A page that never loads still fails inside a minute, and the suite
  // averages about 3 s a test, so nothing that passes today gets slower.
  timeout: 60000,
  // 10 s for an assertion, not the 5 s default: a panel that fills in after a run can take a second or two on a slow
  // machine, while a wrong value never becomes right however long the expect waits.
  expect: { timeout: 10000 },
  // Dark system theme: the app follows it, and the tests were written against the dark theme by default.
  use: { baseURL: 'http://127.0.0.1:5173', headless: true, colorScheme: 'dark',
    // A slow navigation fails on its own budget (1.5x the 30 s that used to fail) and leaves time in the test for what
    // follows it, so the error names navigation instead of whichever line was running.
    navigationTimeout: 45000 },
  // Three engines: Chromium, Firefox (Gecko) and WebKit (Safari's engine). Pick one with --project=firefox, for example.
  projects: [
    { name: 'chromium', use: { browserName: 'chromium', launchOptions: { executablePath: process.env.CHROME_BIN || undefined } } },
    { name: 'firefox', use: { browserName: 'firefox' } },
    { name: 'webkit', use: { browserName: 'webkit' } },
  ],
  webServer: [
    { command: 'npm run dev -- --port 5173 --strictPort', url: 'http://127.0.0.1:5173', reuseExistingServer: !process.env.CI },
    { command: `${python} -m uvicorn backend.app:app --host 127.0.0.1 --port 8000`, cwd: '..', url: 'http://127.0.0.1:8000/api/health', reuseExistingServer: !process.env.CI },
  ],
});
