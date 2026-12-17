// Satu perintah: model -> video rakit "foto" (Blender) lengkap dengan suara ctak ctak.
//
//   node scripts/make-video.mjs "City Lorry 6.io" out/lorry --palette purple --res 1080x1350 --samples 12 --batch 3 --speed 0.6
//
// Langkah (masing-masing bisa dilanjutkan bila terputus; frame/berkas yang sudah ada dilewati):
//   1. export-blender.mjs  -> out/<nama>/scene.glb + anim.json   (urutan/jalur rakit dari aplikasi)
//   2. Blender (Cycles)    -> out/<nama>/png/frame_#####.png     (SATU proses Blender; jangan jalankan dua sekaligus)
//   3. make_audio.py       -> out/<nama>/audio.wav               (ctak ctak tiap keping mendarat + Fairy Dust)
//   4. ffmpeg              -> out/<nama>/<nama>.mp4              (frame + audio; tanpa mempercepat video)
// Instant Snap (belasan still + orbit, jauh lebih cepat): tambahkan --instant 12 [--orbit 2.0]
// Opsi: --fps 24 --palette purple|grey|white --res WxH --samples N --batch N --speed S --layout queue --dof --frames a-b
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const pos = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--') && !['--dof'].includes(args[i - 1])));
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const flag = (n) => args.includes('--' + n);
const [model, outDir] = pos;
if (!model || !outDir) { console.error('pemakaian: node scripts/make-video.mjs <model> <folder-keluaran> [opsi]'); process.exit(1); }

const fps = opt('fps', '24'), palette = opt('palette', 'grey'), res = opt('res', '1080x1350'), samples = opt('samples', '12');
const name = path.basename(path.resolve(outDir));
const png = path.join(outDir, 'png');
const run = (label, cmd, a) => {
  console.log(`\n=== ${label} ===`);
  const r = spawnSync(cmd, a, { stdio: 'inherit', cwd: ROOT });
  if (r.status !== 0) { console.error(`gagal di langkah: ${label}`); process.exit(r.status || 1); }
};

function findBlender() {
  if (process.env.BLENDER) return process.env.BLENDER;
  const base = 'C:/Program Files/Blender Foundation';
  if (fs.existsSync(base)) {
    for (const d of fs.readdirSync(base).sort().reverse()) {
      const exe = path.join(base, d, 'blender.exe');
      if (fs.existsSync(exe)) return exe;
    }
  }
  return 'blender';
}

const t0 = Date.now();
if (!fs.existsSync(path.join(outDir, 'anim.json'))) {
  const a = ['scripts/export-blender.mjs', model, outDir, '--fps', fps, '--layout', opt('layout', 'queue')];
  for (const k of ['batch', 'speed', 'style', 'tail']) if (opt(k)) a.push('--' + k, opt(k));
  run('1/4 ekspor dari aplikasi', process.execPath, a);
} else console.log('1/4 ekspor: sudah ada, dilewati');

const instant = opt('instant', '');
const b = ['-b', '-P', 'scripts/blender/render_assembly.py', '--', '--scene', outDir, '--out', png, '--res', res, '--samples', samples, '--palette', palette];
if (flag('dof')) b.push('--dof');
for (const k of ['zoom', 'zoomfill']) if (opt(k)) b.push('--' + k, opt(k));
if (opt('frames')) b.push('--frames', opt('frames'));
if (instant) b.push('--instant', instant, '--orbit', opt('orbit', '2.0'));
run('2/4 render Blender', findBlender(), b);

const name2 = path.join(outDir, `${name}.mp4`);
if (instant) {
  run('3-4/4 audio + rakit video (Instant Snap)', 'python', ['scripts/blender/make_instant_video.py', png, name2]);
  console.log(`\nselesai dalam ${((Date.now() - t0) / 60000).toFixed(1)} menit -> ${name2}`);
  process.exit(0);
}

const audio = path.join(outDir, 'audio.wav');
run('3/4 audio', 'python', ['scripts/blender/make_audio.py', outDir, audio]);

const mp4 = name2;
run('4/4 rakit video', 'ffmpeg', ['-v', 'error', '-y', '-framerate', fps, '-i', path.join(png, 'frame_%05d.png'), '-i', audio,
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '14', '-c:a', 'aac', '-b:a', '192k', '-shortest', mp4]);
console.log(`\nselesai dalam ${((Date.now() - t0) / 60000).toFixed(1)} menit -> ${mp4}`);
