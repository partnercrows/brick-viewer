// Gate for the mating graph.
//
// The question this has to answer is whether the feature-derived joins are real. The check
// that settles it needs no ground truth: a genuine join requires the two parts to touch, so
// the gap between their bounding boxes must be ~0. A feature edge claiming a join across a
// gap means the feature positions are wrong, and it would license placing a part before
// whatever actually holds it — the exact failure this whole effort exists to remove.
//
// Also reported: how many parts the graph finds NO join for. Every part in a real model
// touches something, so a part with no mating is one the extraction could not describe, and it
// falls back to the box behaviour.
//
//   node scripts/test-mating-graph.mjs
//   AUDIT_PORT=8811 node scripts/test-mating-graph.mjs --models scrambler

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
    if (!/could not be loaded/.test(e.message)) console.error(`  [page error] ${key}: ${e.message.slice(0, 200)}`);
  });
  process.stdout.write(`${key} ... `);
  try {
    await page.goto(`http://localhost:${PORT}/index.html?audit=1&prepareOnly=1&path=${encodeURIComponent(MODELS[key])}&layout=grid&seed=1`);
    await page.waitForFunction(() => document.title === 'AUDIT-PREPARED' || document.title === 'AUDIT-FAILED',
      undefined, { timeout: 300000 });
    // The graph is only meaningful once the profiles have landed.
    await page.waitForFunction(() => {
      const s = window.__debugConnectorStats && window.__debugConnectorStats();
      return !!(s && s.load);
    }, undefined, { timeout: 300000, polling: 500 });
    const g = await page.evaluate(() => window.__debugConnectionGraph());
    g.model = key;
    rows.push(g);
    console.log(`ok (${g.directedEdges} edges, ${g.precedenceEdges} precedence, ${g.partsWithNoMating}/${g.parts} unjoined, max box gap ${g.boxGap ? g.boxGap.max : 'n/a'} LDU)`);
  } catch (err) {
    console.log(`FAILED: ${String(err).split('\n')[0]}`);
  }
  await page.close();
}
await browser.close();
server.close();

console.log('\n| model | parts | sites | edges | precedence | via face | unjoined | box gap p95 | box gap max | over 2 LDU |');
console.log('|---|---|---|---|---|---|---|---|---|---|');
let failures = 0;
for (const r of rows) {
  const g = r.boxGap || {};
  console.log(`| ${r.model} | ${r.parts} | ${r.stats.sites} | ${r.directedEdges} | ${r.precedenceEdges} | ${r.stats.viaFace} | ${r.partsWithNoMating} | ${g.p95} | ${g.max} | ${g.overToleranceCount} |`);
  if (g.overToleranceCount > 0) {
    failures++;
    console.log(`     ^ ${g.overToleranceCount} feature edge(s) claim a join across a box gap -- feature positions are wrong`);
    r.suspect.slice(0, 5).forEach((v) => console.log(`       ${v.a} <-> ${v.b}: gap ${v.boxGapLDU} LDU, ${JSON.stringify(v.kinds)}`));
  }
}
console.log('\njoin kinds per model:');
rows.forEach((r) => console.log(`  ${r.model}: ${JSON.stringify(r.stats.byKind)}`));
console.log('');
rows.forEach((r) => {
  if (r.partsWithNoMating > 0) {
    console.log(`  ${r.model}: ${r.partsWithNoMating} part(s) with no mating (fall back to boxes): ${r.partsWithNoMatingNames.slice(0, 8).join(', ')}`);
  }
});
console.log(failures === 0 ? '\nGATE PASS' : `\n${failures} MODEL(S) HAVE FEATURE EDGES ACROSS A GAP`);
process.exit(failures === 0 ? 0 : 1);
