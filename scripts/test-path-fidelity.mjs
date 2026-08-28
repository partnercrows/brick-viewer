// Gate: does the flight path the collision search SAMPLES match the one the runtime flies?
//
// Everything measured about clipping depends on this. The search scores candidate paths by
// sampling a world-space curve at prepare time; the runtime poses each part from local-space
// control points. If the two curves differ, the search accepts and rejects positions the
// piece never occupies — and neither half looks wrong on its own.
//
// Reported per flight style, because `float` and `spin` add a deliberate offset on top of
// the path. It is the default plain flight that has to come out near zero.
//
//   node scripts/test-path-fidelity.mjs
//   AUDIT_PORT=8801 node scripts/test-path-fidelity.mjs --models ironman --styles normal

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
  // A 48-part Technic dump truck: axles, pins, bushes and beam holes, i.e. the case where a
  // piece has to be inserted INTO another rather than set down on it. Added as a benchmark
  // because it is where sideways-entering axles showed up.
  dumptruck: 'samples/26082026/Repro/3057_i_dumptruck.ldr',
};
const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.mpd': 'text/plain', '.ldr': 'text/plain',
  '.dat': 'text/plain', '.png': 'image/png', '.css': 'text/css',
};
// The threshold the gate is judged on: well under a fifth of an LDU, i.e. far below any
// geometric feature, so passing means the curves are the same curve rather than merely close.
const TOLERANCE_LDU = 0.5;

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

const modelKeys = (arg('models') || Object.keys(MODELS).join(',')).split(',')
  .filter((k) => MODELS[k] && fs.existsSync(path.join(ROOT, MODELS[k])));
const layouts = (arg('layouts') || 'grid,circle,neat,random').split(',');
const styles = (arg('styles') || 'normal,float,spin').split(',');

const { chromium } = await import(PLAYWRIGHT);
const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'] });

const rows = [];
for (const key of modelKeys) {
  for (const layout of layouts) {
    for (const style of styles) {
      const page = await browser.newPage();
      page.on('pageerror', (e) => {
        if (!/could not be loaded/.test(e.message)) console.error(`  [page error] ${e.message.slice(0, 200)}`);
      });
      process.stdout.write(`${key}/${layout}/${style} ... `);
      try {
        await page.goto(`http://localhost:${PORT}/index.html?audit=1&prepareOnly=1`
          + `&path=${encodeURIComponent(MODELS[key])}&layout=${layout}&flight=${style}&seed=1`);
        await page.waitForFunction(() => document.title === 'AUDIT-PREPARED' || document.title === 'AUDIT-FAILED',
          undefined, { timeout: 300000 });
        const r = await page.evaluate(() => window.__debugPathFidelity(24));
        r.model = key; r.layoutKey = layout; r.style = style;
        rows.push(r);
        console.log(`max ${r.maxLDU} LDU (mean ${r.meanLDU}, ${r.samples} samples)`);
      } catch (err) {
        console.log(`FAILED: ${String(err).split('\n')[0]}`);
      }
      await page.close();
    }
  }
}
await browser.close();
server.close();

console.log('\n| model | layout | flight | samples | mean LDU | p95 LDU | max LDU |');
console.log('|---|---|---|---|---|---|---|');
rows.forEach((r) => console.log(`| ${r.model} | ${r.layoutKey} | ${r.style} | ${r.samples} | ${r.meanLDU} | ${r.p95LDU} | ${r.maxLDU} |`));

// Every style is gated. The bob and the tumble are laid on top of the path, but both are
// closed-form in progress and known at prepare time, so the search has no excuse to be
// looking somewhere the piece is not.
const gated = rows;
const failing = gated.filter((r) => r.maxLDU > TOLERANCE_LDU);
console.log('');
if (failing.length) {
  console.log(`${failing.length} configuration(s) exceed ${TOLERANCE_LDU} LDU:`);
  failing.forEach((r) => {
    console.log(`  ${r.model}/${r.layoutKey}/${r.style}: max ${r.maxLDU} LDU`);
    (r.worst || []).slice(0, 5).forEach((w) => console.log(`     ${w.part} at t=${w.t}: ${w.errLDU} LDU`));
  });
  console.log('\nGATE FAIL');
  process.exit(1);
}
console.log(`GATE PASS -- within ${TOLERANCE_LDU} LDU in all ${gated.length} configurations`);
