// Real-model gate for the connector extraction.
//
// Loads each benchmark model through the app itself and reports what
// __debugConnectorStats() found: how many parts got a profile, what kinds of feature came
// out, and — the assertion that matters — how often a stud transformed into world space
// fails to land on the part's own bounding-box face.
//
// That last number is what validates the assumption everything else rests on: that a part
// Object3D's local space is the coordinate system of its .dat file. If it is high, the
// extraction is silently displaced and no downstream mating test can be trusted.
//
//   node scripts/test-connector-coverage.mjs
//   AUDIT_PORT=8795 node scripts/test-connector-coverage.mjs --models vespa

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.AUDIT_PORT || 8765);
const PLAYWRIGHT = pathToFileURL('C:/2026/AI/qa-play/node_modules/playwright/index.mjs').href;

const MODELS = {
  ironman: 'samples/41590-1 ironman.mpd',
  gorilla: 'samples/70125 - Gorilla Legend Beast.mpd',
  vespa: 'samples/10298-1 vespa.mpd',
  scrambler: 'samples/3057_a_scrambler.ldr',
  turtle: 'samples/In Progress/3223-1_Turtle.mpd',
};
const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.mpd': 'text/plain', '.ldr': 'text/plain',
  '.dat': 'text/plain', '.png': 'image/png', '.css': 'text/css',
};

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const server = http.createServer(async (req, res) => {
  const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
  const file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
  try {
    const body = await fsp.readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(body);
  } catch { res.writeHead(404).end('not found'); }
});
await new Promise((r) => server.listen(PORT, r));

const keys = (arg('models') || Object.keys(MODELS).join(',')).split(',')
  .filter((k) => MODELS[k] && fs.existsSync(path.join(ROOT, MODELS[k])));

const { chromium } = await import(PLAYWRIGHT);
const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'] });

const rows = [];
for (const key of keys) {
  const page = await browser.newPage();
  page.on('pageerror', (e) => {
    // A model referencing a subpart that is neither bundled nor on the mirror is a library
    // gap, not a failure of this test; anything else is worth seeing.
    if (!/could not be loaded/.test(e.message)) console.error(`  [page error] ${key}: ${e.message.slice(0, 200)}`);
  });
  process.stdout.write(`${key} ... `);
  try {
    await page.goto(`http://localhost:${PORT}/index.html?audit=1&prepareOnly=1&path=${encodeURIComponent(MODELS[key])}&layout=grid&seed=1`);
    await page.waitForFunction(() => document.title === 'AUDIT-PREPARED' || document.title === 'AUDIT-FAILED',
      undefined, { timeout: 300000 });
    // The profile warm-up is fire-and-forget by design, so wait for it to land rather than
    // racing it.
    await page.waitForFunction(() => {
      const s = window.__debugConnectorStats && window.__debugConnectorStats();
      return !!(s && s.load);
    }, undefined, { timeout: 300000, polling: 500 });
    const stats = await page.evaluate(() => window.__debugConnectorStats());
    stats.model = key;
    rows.push(stats);
    console.log(`ok (coverage ${stats.coveragePct}%, ${stats.studsChecked} studs, ${stats.studViolationPct}% outside own box)`);
  } catch (err) {
    console.log(`FAILED: ${String(err).split('\n')[0]}`);
  }
  await page.close();
}
await browser.close();
server.close();

console.log('\n| model | parts | coverage | features | studs checked | off-face % | lattice mismatch % |');
console.log('|---|---|---|---|---|---|---|');
let failures = 0;
for (const r of rows) {
  const total = Object.values(r.kinds).reduce((a, b) => a + b, 0);
  console.log(`| ${r.model} | ${r.parts} | ${r.coveragePct}% | ${total} | ${r.studsChecked} | ${r.studViolationPct}% | ${r.latticeMismatchPct}% |`);
  if (r.studViolationPct > 1) {
    failures++;
    console.log(`     ^ studs landing OUTSIDE their own part's box -- the part-local-frame assumption does not hold here`);
    r.violations.slice(0, 5).forEach((v) => console.log(`       ${v.part} <- ${v.src}: at ${JSON.stringify(v.pos)} box ${JSON.stringify(v.box)}`));
  }
}
console.log('\nfeature kinds per model:');
rows.forEach((r) => console.log(`  ${r.model}: ${JSON.stringify(r.kinds)}  reasons=${JSON.stringify(r.byReason)}`));
console.log(failures === 0 ? '\nGATE PASS' : `\n${failures} MODEL(S) FAILED THE OFF-FACE GATE`);
process.exit(failures === 0 ? 0 : 1);
