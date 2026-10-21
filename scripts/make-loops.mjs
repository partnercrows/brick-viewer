// Menurunkan loop dan efek "kendaraan lewat" dari rekaman milik pengguna di audio/*.mp3.
//
//   node scripts/make-loops.mjs        (perlu ffmpeg di PATH, hanya untuk mendekode mp3)
//
// Hasil (audio/vehicles/):
//   truck_engine_real.wav  loop mesin truk, dari truck-passing.mp3 bagian stabil 9-15 dtk
//   car_idle_real.wav      loop mesin mobil, dari car-idle.mp3 bagian stabil 3,2-8,9 dtk
//   truck_pass.wav         truk lewat (bagian akhir truck-passing.mp3 mulai 23,5 dtk, termasuk Doppler)
//   car_pass.wav           mobil lewat (seluruh car-passing.mp3)
// Loop disambung dengan crossfade daya-sama 1 dtk sehingga tidak berklik. Waktu puncak (saat terdekat)
// setiap efek "lewat" dicetak; angkanya dipakai PASSBY di scene/vehicleAudio.js.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(root, 'audio', 'vehicles');
const SR = 32000;

function decode(file, from, len) {
  const args = ['-v', 'error'];
  if (from) args.push('-ss', String(from));
  if (len) args.push('-t', String(len));
  args.push('-i', path.join(root, 'audio', file), '-ac', '1', '-ar', String(SR), '-f', 's16le', '-');
  const pcm = execFileSync('ffmpeg', args, { maxBuffer: 256 * 1024 * 1024 });
  const x = new Float64Array(pcm.length / 2);
  for (let i = 0; i < x.length; i += 1) x[i] = pcm.readInt16LE(i * 2) / 32768;
  return x;
}

function loopOf(x, xfade) {
  const L = Math.round(xfade * SR);
  const n = x.length;
  const out = new Float64Array(n - L);
  out.set(x.subarray(0, n - L));
  for (let i = 0; i < L; i += 1) {
    const t = i / L;
    out[i] = x[i] * Math.sin((t * Math.PI) / 2) + x[n - L + i] * Math.cos((t * Math.PI) / 2);
  }
  return out;
}

function normalise(x, { rms = 0, peak = 0.9 }) {
  let s = 0; let pk = 0;
  for (const v of x) { s += v * v; pk = Math.max(pk, Math.abs(v)); }
  let g = rms ? rms / Math.sqrt(s / x.length) : peak / pk;
  if (pk * g > peak) g = peak / pk;
  return x.map((v) => v * g);
}

function writeWav(name, x) {
  const buf = Buffer.alloc(44 + x.length * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + x.length * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(x.length * 2, 40);
  for (let i = 0; i < x.length; i += 1) buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, x[i])) * 32767), 44 + i * 2);
  fs.writeFileSync(path.join(OUT, name), buf);
  return `${name}: ${(x.length / SR).toFixed(2)} dtk, ${(buf.length / 1024).toFixed(0)} KB`;
}

function peakTime(x) {
  const w = Math.round(SR * 0.1);
  let best = 0; let at = 0;
  for (let i = 0; i + w <= x.length; i += w / 2) {
    let s = 0;
    for (let j = 0; j < w; j += 1) s += x[i + j] ** 2;
    if (s > best) { best = s; at = i + w / 2; }
  }
  return at / SR;
}

fs.mkdirSync(OUT, { recursive: true });
console.log(writeWav('truck_engine_real.wav', normalise(loopOf(decode('truck-passing.mp3', 9, 6), 1), { rms: 0.13 })));
console.log(writeWav('car_idle_real.wav', normalise(loopOf(decode('car-idle.mp3', 3.2, 5.7), 1), { rms: 0.13 })));
const truckPass = normalise(decode('truck-passing.mp3', 23.5, 0), { peak: 0.85 });
console.log(writeWav('truck_pass.wav', truckPass), `puncak (terdekat) pada ${peakTime(truckPass).toFixed(2)} dtk`);
const carPass = normalise(decode('car-passing.mp3', 0, 0), { peak: 0.85 });
console.log(writeWav('car_pass.wav', carPass), `puncak (terdekat) pada ${peakTime(carPass).toFixed(2)} dtk`);
