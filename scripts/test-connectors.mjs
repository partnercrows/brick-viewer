// Gate test for connectors.js.
//
// Runs in a real browser rather than in node, because connectors.js imports `three` as a
// bare specifier that only the page's importmap resolves — and because the module fetches
// .dat files relative to the page, which is exactly the path that has to work.
//
// It loads connectors.js on its own, without app.js knowing anything about it, so this can
// be run before the module is wired into the animation at all.
//
//   node scripts/test-connectors.mjs
//   AUDIT_PORT=8792 node scripts/test-connectors.mjs

import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.AUDIT_PORT || 8765);
const PLAYWRIGHT = pathToFileURL('C:/2026/AI/qa-play/node_modules/playwright/index.mjs').href;
const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.mpd': 'text/plain', '.ldr': 'text/plain',
  '.dat': 'text/plain', '.png': 'image/png', '.css': 'text/css',
};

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

const { chromium } = await import(PLAYWRIGHT);
const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage();
page.on('pageerror', (e) => console.error('[page error]', e.message.slice(0, 300)));
// A blank page carrying only the importmap: app.js is deliberately not loaded, so a failure
// here can only come from connectors.js.
await page.route('**/connector-test.html', (route) => route.fulfill({
  contentType: 'text/html',
  body: `<!doctype html><html><head><script type="importmap">${JSON.stringify({
    imports: {
      three: 'https://cdn.jsdelivr.net/npm/three@0.169.0/build/three.module.js',
      'three/addons/': 'https://cdn.jsdelivr.net/npm/three@0.169.0/examples/jsm/',
    },
  })}</script></head><body></body></html>`,
}));
await page.goto(`http://localhost:${PORT}/connector-test.html`);

const result = await page.evaluate(async () => {
  const C = await import('./connectors.js');
  await C.localLdrawManifestReady;
  const round = (v) => Math.round(v * 100) / 100;
  const dump = (p) => ({
    ok: p.ok, reason: p.reason,
    features: p.features.map((f) => ({
      kind: f.kind, src: f.src,
      pos: [round(f.pos.x), round(f.pos.y), round(f.pos.z)],
      axis: [round(f.axis.x), round(f.axis.y), round(f.axis.z)],
    })),
  });
  const out = {};
  for (const name of ['3001.dat', '3024.dat', '3070b.dat', '3005.dat', '3020.dat', '3673.dat', '32062.dat', '3705.dat', '6538a.dat']) {
    out[name] = dump(await C.getConnectorProfile(name));
  }
  out.__stats = C.connectorStats();
  return out;
});

await browser.close();
server.close();

// --- Assertions -----------------------------------------------------------------------
let failures = 0;
const check = (label, condition, detail) => {
  if (condition) { console.log(`  PASS  ${label}`); }
  else { console.log(`  FAIL  ${label}${detail ? ` -- ${detail}` : ''}`); failures++; }
};
const of = (name, kind) => result[name].features.filter((f) => f.kind === kind);
const vecEq = (a, b) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 0.01);

console.log('\n3001.dat (brick 2x4)');
const studs3001 = of('3001.dat', 'stud');
const tubes3001 = of('3001.dat', 'tube');
check('8 studs', studs3001.length === 8, `got ${studs3001.length}`);
// LDraw is Y-down, so a stud protrudes along -Y. If rows and columns were transposed when
// reading the type-1 matrix, this is the assertion that catches it.
check('every stud axis is (0,-1,0)', studs3001.every((f) => vecEq(f.axis, [0, -1, 0])),
  JSON.stringify(studs3001.map((f) => f.axis)));
check('studs on the 20 LDU lattice at x=+/-10,+/-30 z=+/-10',
  studs3001.every((f) => [10, -10, 30, -30].some((x) => Math.abs(f.pos[0] - x) < 0.01)
    && [10, -10].some((z) => Math.abs(f.pos[2] - z) < 0.01)),
  JSON.stringify(studs3001.map((f) => f.pos)));
check('3 underside tubes', tubes3001.length === 3, `got ${tubes3001.length}`);
// The Y-flip on the plate/brick underside tube reference has to survive the transform, or
// every anti-stud would point the same way as the studs.
check('every tube axis is (0,+1,0)', tubes3001.every((f) => vecEq(f.axis, [0, 1, 0])),
  JSON.stringify(tubes3001.map((f) => f.axis)));

console.log('\n3024.dat (plate 1x1)');
check('exactly 1 stud', of('3024.dat', 'stud').length === 1,
  JSON.stringify(result['3024.dat'].features.map((f) => f.kind)));

console.log('\n3070b.dat (tile 1x1, no studs)');
// The single most valuable thing the box heuristic could never see: a tile has nothing on
// top, so nothing can rest on it. "Resolved and genuinely has no connectors" must be a real
// answer, distinct from "could not find out".
check('resolves ok', result['3070b.dat'].ok === true, JSON.stringify(result['3070b.dat']));
check('no studs', of('3070b.dat', 'stud').length === 0,
  JSON.stringify(result['3070b.dat'].features.map((f) => f.kind)));
check("reason is 'no-features', not a failure", result['3070b.dat'].reason === 'no-features',
  result['3070b.dat'].reason);

console.log('\n3005.dat (brick 1x1) -- rotated stud reference in its subpart');
const studs3005 = of('3005.dat', 'stud');
check('1 stud', studs3005.length === 1, `got ${studs3005.length}`);
check('rotated reference still yields axis (0,-1,0)',
  studs3005.every((f) => vecEq(f.axis, [0, -1, 0])), JSON.stringify(studs3005.map((f) => f.axis)));

console.log('\n3020.dat (plate 2x4)');
check('8 studs', of('3020.dat', 'stud').length === 8, `got ${of('3020.dat', 'stud').length}`);
check('has underside tubes', of('3020.dat', 'tube').length >= 3, `got ${of('3020.dat', 'tube').length}`);

console.log('\nTechnic parts -- axle/pin features are what the rod handling depends on');
['3673.dat', '32062.dat', '3705.dat', '6538a.dat'].forEach((name) => {
  const kinds = [...new Set(result[name].features.map((f) => f.kind))];
  check(`${name} resolves with features`, result[name].ok && result[name].features.length > 0,
    `${result[name].reason}, kinds=${JSON.stringify(kinds)}`);
  console.log(`        ${name}: ${JSON.stringify(kinds)}`);
});

// LDraw draws an axle's own cruciform surface with the very same axlehol* primitives that
// form the bore receiving it. Left unhandled, every Technic axle reports itself as a socket
// and two axles would be declared able to mate. Shafts are told apart structurally: an axle
// carries its own end caps, a part that receives one does not.
console.log('');
console.log('axle shaft vs axle socket');
check('32062 (Technic Axle 2 Notched) is a shaft, no axlehole',
  of('32062.dat', 'axle').length > 0 && of('32062.dat', 'axlehole').length === 0,
  JSON.stringify(result['32062.dat'].features.map((f) => `${f.kind}<-${f.src}`)));
check('3705 (Technic Axle 4) is a shaft, no axlehole',
  of('3705.dat', 'axle').length > 0 && of('3705.dat', 'axlehole').length === 0,
  JSON.stringify(result['3705.dat'].features.map((f) => `${f.kind}<-${f.src}`)));
check('6538a (Technic Axle Joiner) DOES have an axlehole',
  of('6538a.dat', 'axlehole').length > 0,
  JSON.stringify(result['6538a.dat'].features.map((f) => `${f.kind}<-${f.src}`)));


console.log(`\nfetch stats: ${JSON.stringify(result.__stats)}`);
console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
