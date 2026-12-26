// Speed budget, checked in CI on every push: the built page must stay within the limits in perf/budget.json, so speed
// cannot quietly get worse. Usage (from frontend/, after npm run build):
//   node perf/budget.mjs
// It checks two things:
// 1. Size: the JavaScript and CSS the first screen loads (what dist/index.html references), and all JavaScript, gzipped.
// 2. Replay speed in real Chromium (perf/measure.mjs against vite preview): opening a 10,000-step recording, and the
//    95th-percentile time of a Next click and of a slider seek. CI machines vary, so these limits leave room.
// Prints a table and exits 1 when anything is over. Raise a limit only on purpose, in the same change that needs it.
// allJsKb went from 145 to 155 when share links and Ask the recording landed: they add 8.2 KB gzipped to the replay
// chunk (140.3 -> 148.5 KB on this build), while the first screen, the number that decides how fast the page opens,
// is unchanged at 87.9 KB of its 95 KB. A bigger raise than that, or a rise in the first-screen budget, is a
// different decision and should be argued for on its own.
// allJsKb went from 155 to 156 for the structure fixes (a graph label with no row, an edge list read either way round,
// a matrix that keeps its grid and names the row it draws, and the arrow-in on a grid cell): 0.03 KB gzipped of new
// code, over a baseline that was already sitting on the 155 limit, so the limit moves by 1 KB rather than by 0.03.
// The first screen is unchanged at 89.3 KB of its 95 KB, and every replay timing is unchanged.
// allJsKb went from 156 to 158 for the structure work that landed on main after #83 (weighted Node/Edge graphs, parent
// chains kept out of trees, more Python graph shapes, captions spaced side by side): structures.ts went from 116 KB to
// 133 KB of source, which is +2.3 KB gzipped on the build (155.1 -> 157.4 KB). None of it is dead weight to remove -
// the only unused exports left are two helpers under a hundred bytes - so the limit moves to 158, one and a half KB
// over the measurement rather than the 2.3 KB the feature cost. The first screen is unchanged at 89.3 KB of its 95 KB,
// and the replay timings are unchanged (336 ms to open 10,000 steps, 33.5 ms Next, 33.4 ms seek).
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';

const here = new URL('.', import.meta.url).pathname, dist = join(here, '..', 'dist');
const budget = JSON.parse(readFileSync(join(here, 'budget.json'), 'utf8'));
const kb = (bytes) => bytes / 1024, gz = (file) => gzipSync(readFileSync(join(dist, file)), { level: 9 }).length;
const rows = [];
const check = (name, value, limit, unit) => rows.push({ name, value: +value.toFixed(1), limit, unit, ok: value <= limit });

// 1. Size
const html = readFileSync(join(dist, 'index.html'), 'utf8');
const first = [...html.matchAll(/(?:src|href)="\.?\/?(assets\/[^"]+\.(?:js|css))"/g)].map((m) => m[1]);
const firstJs = first.filter((f) => f.endsWith('.js')), firstCss = first.filter((f) => f.endsWith('.css'));
if (!firstJs.length) throw new Error('dist/index.html references no script: run npm run build first');
const allJs = readdirSync(join(dist, 'assets')).filter((f) => f.endsWith('.js')).map((f) => 'assets/' + f);
check('first screen JavaScript (gzip)', kb(firstJs.reduce((s, f) => s + gz(f), 0)), budget.firstScreenJsKb, 'KB');
check('first screen CSS (gzip)', kb(firstCss.reduce((s, f) => s + gz(f), 0)), budget.firstScreenCssKb, 'KB');
check('all JavaScript (gzip)', kb(allJs.reduce((s, f) => s + gz(f), 0)), budget.allJsKb, 'KB');

// 2. Replay speed
const port = 4199, base = `http://127.0.0.1:${port}`;
const preview = spawn('npx', ['vite', 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { cwd: join(here, '..'), stdio: 'ignore', detached: true });
const stop = () => { try { process.kill(-preview.pid, 'SIGTERM'); } catch { /* already gone */ } };
try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(base)).ok) break; } catch { /* not up yet */ }
    if (i > 150) throw new Error('vite preview did not start');
    await new Promise((r) => setTimeout(r, 200));
  }
  const out = await new Promise((resolve, reject) => {
    const m = spawn(process.execPath, [join(here, 'measure.mjs'), base], { stdio: ['ignore', 'pipe', 'inherit'] });
    let text = '';
    m.stdout.on('data', (d) => { text += d; });
    m.on('close', (code) => (code === 0 ? resolve(text) : reject(new Error(`measure.mjs exited with ${code}`))));
  });
  const results = Object.fromEntries(out.trim().split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l)).map((r) => [r.scenario, r]));
  const big = results['synthetic-10000-events'];
  if (!big) throw new Error('measure.mjs gave no result for synthetic-10000-events');
  check('open a 10,000-step recording', big.loadMs, budget.load10000Ms, 'ms');
  check('Next click, 95th percentile', big.stepP95Ms, budget.stepP95Ms, 'ms');
  check('slider seek, 95th percentile', big.seekP95Ms, budget.seekP95Ms, 'ms');
} finally {
  stop();
}

const width = Math.max(...rows.map((r) => r.name.length));
for (const r of rows) console.log(`${r.ok ? 'ok  ' : 'OVER'}  ${r.name.padEnd(width)}  ${String(r.value).padStart(7)} ${r.unit}  (limit ${r.limit} ${r.unit})`);
const over = rows.filter((r) => !r.ok);
if (over.length) {
  console.log(`\n${over.length} over the speed budget (perf/budget.json). Make it faster, or raise the limit on purpose in this change.`);
  process.exit(1);
}
