// Ekspor animasi rakit ke Blender: model -> scene.glb + anim.json (matriks tiap keping per frame).
//
//   node scripts/export-blender.mjs <model.io|.ldr|.mpd> <folder-keluaran> [--fps 30] [--layout queue|circle|grid|random|neat] [--style smooth|fast|cinematic|rain|instant] [--batch 1|2|3|5|8] [--speed 0.6]
//
// Model dimuat lewat mode audit aplikasi (sama persis dengan jalur planner yang dipakai viewer), disiapkan, lalu pose
// tiap frame diambil dari __debugPoseAt. Playwright dicari lewat env PLAYWRIGHT_PATH
// (default: C:/2026/AI/qa-play/node_modules/playwright/index.mjs, yang juga dipakai scripts/audit.mjs).
// Setelah ini jalankan Blender: lihat scripts/blender/README.md.
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [modelArg, outArg] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const opt = (name, def) => { const i = process.argv.indexOf('--' + name); return i >= 0 ? process.argv[i + 1] : def; };
if (!modelArg || !outArg) { console.error('pemakaian: node scripts/export-blender.mjs <model> <folder-keluaran> [--fps 30] [--layout queue|circle|grid|random|neat] [--style smooth|fast|cinematic|rain|instant] [--batch 1|2|3|5|8] [--speed 0.6]'); process.exit(1); }
const PW = process.env.PLAYWRIGHT_PATH || 'C:/2026/AI/qa-play/node_modules/playwright/index.mjs';
const PORT = Number(opt('port', 8091));
const fps = Number(opt('fps', 30));
const tail = Number(opt('tail', 2.5));   // detik setelah keping terakhir mendarat (dipakai zoom akhir + Fairy Dust)

const modelAbs = path.resolve(modelArg);
const rel = path.relative(ROOT, modelAbs).split(path.sep).join('/');
if (rel.startsWith('..')) { console.error('model harus berada di dalam folder repo (disajikan oleh server statis)'); process.exit(1); }

const server = spawn(process.execPath, [path.join(ROOT, 'scripts', 'serve.mjs'), String(PORT)], { stdio: 'ignore' });
const stop = () => { try { server.kill(); } catch { /* sudah mati */ } };
process.on('exit', stop);
await new Promise((r) => setTimeout(r, 1500));

const { chromium } = await import(pathToFileURL(PW).href);
const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
try {
  const page = await browser.newPage({ viewport: { width: 800, height: 800 } });
  page.on('pageerror', (e) => console.error('[page error]', e.message));
  if (process.env.EXPORT_VERBOSE) page.on('console', (m) => console.log('[console]', m.text()));
  const url = `http://localhost:${PORT}/index.html?audit=1&prepareOnly=1&path=${encodeURIComponent(rel)}`
    + `&layout=${opt('layout', 'queue')}&style=${opt('style', 'smooth')}`
    + `${opt('batch', '') ? `&batch=${opt('batch')}` : ''}${opt('speed', '') ? `&speed=${opt('speed')}` : ''}`;
  await page.goto(url);
  await page.waitForFunction(() => document.title === 'AUDIT-PREPARED' || document.title === 'AUDIT-FAILED', null, { timeout: 15 * 60 * 1000 });
  const err = await page.evaluate(() => (document.title === 'AUDIT-FAILED' ? window.__auditError : null));
  if (err) throw new Error('persiapan model gagal: ' + err);
  console.log('model siap, mengekspor...');
  const data = await page.evaluate(({ f, tl }) => window.__exportBlender({ fps: f, tail: tl }), { f: fps, tl: tail });
  await fsp.mkdir(outArg, { recursive: true });
  await fsp.writeFile(path.join(outArg, 'scene.glb'), Buffer.from(data.glbBase64, 'base64'));
  delete data.glbBase64;
  await fsp.writeFile(path.join(outArg, 'anim.json'), JSON.stringify(data));
  console.log(`selesai: ${data.parts} keping, ${data.frames.length} frame, ${data.duration.toFixed(1)} dtk -> ${outArg}`);
} finally {
  await browser.close();
  stop();
}
