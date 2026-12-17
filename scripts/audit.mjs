// Assembly-animation audit driver.
//
// Serves the repo over http and drives the page's own `?audit=1` mode through Playwright,
// once per (model x layout), collecting whatever window.__debugAudit reports. The
// measurement itself lives in app.js on purpose — a probe that reimplements the curve maths
// has already been wrong in this project — so this file only orchestrates and prints.
//
// Playwright is borrowed by absolute path from a sibling checkout rather than installed
// here: this repo has no package.json and no build step, and it is not worth acquiring one
// for a debug harness.
//
//   node scripts/audit.mjs --tag baseline
//   node scripts/audit.mjs --tag stage-3 --compare baseline
//   node scripts/audit.mjs --tag quick --models ironman --layouts grid

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Absolute path -> file:// URL: node's ESM loader rejects a bare Windows path, reading
// the drive letter as a URL scheme.
const PLAYWRIGHT = pathToFileURL('C:/2026/AI/qa-play/node_modules/playwright/index.mjs').href;
// Overridable so an audit can run alongside a dev server already on the default port.
const PORT = Number(process.env.AUDIT_PORT || 8765);

// The benchmark models. Names are the keys used on the command line and in the results table.
//
// The 1057-part Vespa is deliberately NOT here. It takes eight minutes a layout, which is most
// of an hour for one sweep, and it has never yet been the model that revealed anything the
// others did not. Run it by hand when a change plausibly scales with part count:
//   node scripts/audit.mjs --tag x --models vespa --layouts grid
// (add it back to MODELS first, or pass the path through the page's own ?audit= mode).
const MODELS = {
  ironman: 'samples/41590-1 ironman.mpd',
  gorilla: 'samples/70125 - Gorilla Legend Beast.mpd',
  scrambler: 'samples/3057_a_scrambler.ldr',
  turtle: 'samples/In Progress/3223-1_Turtle.mpd',
  // A 48-part Technic dump truck: axles, pins, bushes and beam holes, i.e. the case where a
  // piece has to be inserted INTO another rather than set down on it. Added as a benchmark
  // because it is where sideways-entering axles showed up.
  mailman: 'models/6622 Mailman on Motorcycle.mpd',
  norton: 'models/393 Norton Motorcycle.ldr',
  challenger: 'models/1000056-dodge-challenger-srt-demon.io.mpd',
  truck3661: 'models/3661-1_Truck.io.mpd',
  ep9: 'models/EP9.io.mpd',
  harley: 'models/394 Harley-Davidson 1000cc.ldr',
  lorry6: 'City Lorry 6.io',
  lego10156: 'models/10156-1 - LEGO Truck.mpd',
  dumptruck: 'samples/26082026/Repro/3057_i_dumptruck.ldr',
};
// Rain is excluded: it is a straight vertical drop that skips the arc and the collision
// search entirely, so it measures a different code path, not a different configuration.
const LAYOUTS = ['grid', 'circle', 'neat', 'random'];

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.mpd': 'text/plain', '.ldr': 'text/plain',
  '.dat': 'text/plain', '.png': 'image/png', '.css': 'text/css',
};

function serve() {
  const server = http.createServer(async (req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
    const file = path.join(ROOT, rel);
    // Keep the server inside the repo even though it is local-only and short-lived.
    if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
    try {
      const body = await fsp.readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404).end('not found');
    }
  });
  return new Promise((resolve) => server.listen(PORT, () => resolve(server)));
}

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

// Compare two tags straight from disk, without re-measuring either. A full sweep is slow
// enough (the Vespa alone is minutes per layout) that a run interrupted partway must not cost
// the results it already wrote.
async function compareFromDisk(tagA, tagB) {
  const dirA = path.join(ROOT, 'scripts', 'audit-results', tagA);
  const files = (await fsp.readdir(dirA)).filter((f) => f.endsWith('.json')).sort();
  const rows = [];
  for (const f of files) {
    const r = JSON.parse(await fsp.readFile(path.join(dirA, f), 'utf8'));
    if (!r.model) { const [m, l] = f.replace('.json', '').split('-'); r.model = m; r.layout = l; }
    rows.push(r);
  }
  printTable(rows, tagA);
  await printComparison(rows, tagB, tagA);
}

async function main() {
  const compareOnly = arg('compare-only');
  if (compareOnly) {
    const against = arg('compare');
    if (!against) { console.error('usage: --compare-only <tag> --compare <baselineTag>'); process.exit(1); }
    await compareFromDisk(compareOnly, against);
    return;
  }
  const tag = arg('tag');
  if (!tag) { console.error('usage: node scripts/audit.mjs --tag <name> [--compare <name>] [--models a,b] [--layouts a,b]'); process.exit(1); }
  const compare = arg('compare');
  const modelKeys = (arg('models') || Object.keys(MODELS).join(',')).split(',').filter((k) => MODELS[k]);
  const layoutKeys = (arg('layouts') || LAYOUTS.join(',')).split(',');
  const seed = arg('seed', '1');
  // Which connection-graph mode to measure: aabb (the previous behaviour, the A/B control),
  // union (feature edges added on top), or features (feature edges REPLACE the box ones
  // wherever a part has real connectors).
  const graph = arg('graph', null);
  // Clearance skin around the moving part's collision box, in LDU. Swept to choose a value.
  const clearance = arg('clearance', null);
  const proxy = arg('proxy', null);
  const presnap = arg('presnap', null);
  const axisMode = arg('axisMode', null);
  const seat = arg('seat', null);
  const axialLock = arg('axialLock', null);
  const access = arg('access', null);
  const shaftsOnly = arg('shaftsOnly', null);
  const detour = arg('detour', null);
  // Build style, e.g. instant — which has no flight at all, so it measures a different thing.
  const style = arg('style', null);
  const continuity = arg('continuity', null);
  const continuityEpsFactor = arg('continuityEpsFactor', null);
  const direction = arg('direction', null);
  const exactVerify = arg('exactVerify', null);
  const avoidClip = arg('avoidClip', null);
  const disasm = arg('disasm', null);
  const rawTri = arg('rawTriPairs', null);
  const disasmMax = arg('disasmMax', null);
  const noClipArg = arg('noClip', null);

  const missing = modelKeys.filter((k) => !fs.existsSync(path.join(ROOT, MODELS[k])));
  if (missing.length) console.warn(`skipping (file not found): ${missing.join(', ')}`);
  const runnable = modelKeys.filter((k) => !missing.includes(k));

  const outDir = path.join(ROOT, 'scripts', 'audit-results', tag);
  await fsp.mkdir(outDir, { recursive: true });

  const server = await serve();
  const { chromium } = await import(PLAYWRIGHT);
  // WebGL in headless Chromium needs the software rasterizer; the animation never has to
  // look right here, only to be posed and measured.
  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'] });

  const rows = [];
  for (const modelKey of runnable) {
    for (const layout of layoutKeys) {
      const page = await browser.newPage();
      page.on('pageerror', (e) => console.error(`  [page error] ${modelKey}/${layout}: ${e.message}`));
      if (process.env.AUDIT_VERBOSE) page.on('console', (m) => console.log(`  [console] ${m.text()}`));
      const url = `http://localhost:${PORT}/index.html?audit=1&path=${encodeURIComponent(MODELS[modelKey])}`
        + `&layout=${layout}&seed=${seed}${graph ? `&graph=${graph}` : ''}`
        + `${clearance !== null ? `&clearance=${clearance}` : ''}`
        + `${proxy ? `&proxy=${proxy}` : ''}`
        + `${presnap !== null ? `&presnap=${presnap}` : ''}`
        + `${axisMode ? `&axisMode=${axisMode}` : ''}`
        + `${seat !== null ? `&seat=${seat}` : ''}`
        + `${axialLock !== null ? `&axialLock=${axialLock}` : ''}`
        + `${access !== null ? `&access=${access}` : ''}`
        + `${shaftsOnly !== null ? `&shaftsOnly=${shaftsOnly}` : ''}`
        + `${detour !== null ? `&detour=${detour}` : ''}`
        + `${style ? `&style=${style}` : ''}`
        + `${continuity !== null ? `&continuity=${continuity}` : ''}`
        + `${continuityEpsFactor !== null ? `&continuityEpsFactor=${continuityEpsFactor}` : ''}`
        + `${direction ? `&direction=${direction}` : ''}`
        + `${avoidClip !== null ? `&avoidClip=${avoidClip}` : ''}`
        + `${disasm !== null ? `&disasm=${disasm}` : ''}`
        + `${rawTri !== null ? `&rawTriPairs=${rawTri}` : ''}`
        + `${disasmMax !== null ? `&disasmMax=${disasmMax}` : ''}`
        + `${noClipArg !== null ? `&noClip=${noClipArg}` : ''}`
        + `${exactVerify !== null ? `&exactVerify=${exactVerify}` : ''}`;
      process.stdout.write(`${modelKey} / ${layout} ... `);
      const started = Date.now();
      try {
        await page.goto(url);
        // The second argument is waitForFunction's `arg`, not its options — passing the
        // options object there silently leaves the default 30s timeout in place, which no
        // model of any size finishes inside.
        await page.waitForFunction(
          () => document.title === 'AUDIT-DONE' || document.title === 'AUDIT-FAILED',
          undefined,
          { timeout: 900000, polling: 500 }
        );
        const failed = await page.evaluate(() => window.__auditError || null);
        if (failed) throw new Error(failed);
        const result = await page.evaluate(() => window.__auditResult);
        result.model = modelKey;
        result.layout = layout;
        rows.push(result);
        await fsp.writeFile(path.join(outDir, `${modelKey}-${layout}.json`), JSON.stringify(result, null, 2));
        console.log(`ok (${Math.round((Date.now() - started) / 1000)}s, ${result.penetrationEvents} events, ${result.detachedGeometric} detached)`);
      } catch (err) {
        console.log(`FAILED: ${String(err).split('\n')[0]}`);
      }
      await page.close();
    }
  }

  await browser.close();
  server.close();

  printTable(rows, tag);
  if (compare) await printComparison(rows, compare, tag);
}

// build* first: a piece driven through the finished model is the defect this whole effort is
// about, and it should not be averaged in with brushing the parts heap on the way out.
const COLS = [
  ['buildEvents', 'build', 'lower'],
  ['maxBuildDepthLDU', 'bDepth', 'lower'],
  ['pileEvents', 'pile', 'lower'],
  ['penetrationEvents', 'penTot', 'lower'],
  ['maxDepthLDU', 'depth', 'lower'],
  ['detachedGeometric', 'detach', 'lower'],
  ['unattachedPlacements', 'unatt', 'lower'],
  ['instantFallbackCount', 'fallback', 'lower'],
];

function printTable(rows, tag) {
  if (!rows.length) { console.log('\nno results'); return; }
  console.log(`\n## ${tag}\n`);
  console.log(`| model | layout | ${COLS.map((c) => c[1]).join(' | ')} | swing mean/max | liftJumpMax | pk/mean spread |`);
  console.log(`|---|---|${COLS.map(() => '---').join('|')}|---|---|---|`);
  for (const r of rows) {
    const spread = `${r.peakOverMeanSpeed.min}-${r.peakOverMeanSpeed.max}`;
    const swing = `${r.runInSwingDeg.mean}/${r.runInSwingDeg.max}`;
    console.log(`| ${r.model} | ${r.layout} | ${COLS.map((c) => r[c[0]]).join(' | ')} | ${swing} | ${r.liftJump.max} | ${spread} |`);
  }
  console.log('\nSample density differs between runs only if --models/--layouts/--seed differ;');
  console.log('penetration counts are comparable ONLY at equal density.');
}

async function printComparison(rows, baseTag, tag) {
  const baseDir = path.join(ROOT, 'scripts', 'audit-results', baseTag);
  console.log(`\n## ${tag} vs ${baseTag}  (delta; negative is better for every column here except runIn°)\n`);
  console.log(`| model | layout | ${COLS.map((c) => c[1]).join(' | ')} |`);
  console.log(`|---|---|${COLS.map(() => '---').join('|')}|`);
  for (const r of rows) {
    let base;
    try {
      base = JSON.parse(await fsp.readFile(path.join(baseDir, `${r.model}-${r.layout}.json`), 'utf8'));
    } catch { console.log(`| ${r.model} | ${r.layout} | ${COLS.map(() => 'n/a').join(' | ')} |`); continue; }
    if (base.sampleTimes !== r.sampleTimes) {
      // Not fatal, but the counts are not directly comparable, and silently printing a
      // delta anyway is exactly how a measurement gets trusted when it should not be.
      console.log(`| ${r.model} | ${r.layout} | SAMPLE DENSITY DIFFERS (${base.sampleTimes} vs ${r.sampleTimes}) — deltas suppressed |`);
      continue;
    }
    const cells = COLS.map((c) => {
      const d = +(r[c[0]] - base[c[0]]).toFixed(2);
      return d > 0 ? `+${d}` : `${d}`;
    });
    console.log(`| ${r.model} | ${r.layout} | ${cells.join(' | ')} |`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
