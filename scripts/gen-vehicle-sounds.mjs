// Suara kendaraan bawaan (audio/vehicles/*.wav), disintesis sendiri - bukan rekaman unduhan,
// karena lisensi pakai-ulangnya tidak bisa dipastikan dalam sesi ini (sama seperti gen-pop-sounds.py).
//
//   node scripts/gen-vehicle-sounds.mjs
//
// Model mesin: kereta denyut pembakaran (impuls per silinder, dengan jitter waktu dan variasi
// amplitudo agar tidak terdengar seperti dengung mesin elektronik), dilewatkan resonator knalpot dan
// badan, ditambah ketukan solar (diesel), desis intake, dan sedikit distorsi. Semua penapis
// dihitung sirkular pada loop yang berisi bilangan bulat denyut, sehingga loop tidak berklik.
// Parameter tiap kendaraan ada di tabel ENGINES di bawah supaya mudah disetel dengan telinga.
//
// Penyetelan nada terhadap rekaman pengguna (audio/car-passing.mp3, audio/truck-passing.mp3): profil
// energi per pita oktaf rekaman itu diukur lalu dipakai sebagai TARGET untuk penyamaan (eqToward).
// Hasil ukur awal: sintetis buatan pertama kekurangan bas 10-50 dB dan terlalu "hidung" di 500 Hz-2 kHz.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'audio', 'vehicles');
const SR = 32000;

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- penapis biquad (RBJ) ----
function biquad(type, f0, q, gainDb = 0) {
  const w = (2 * Math.PI * f0) / SR;
  const cos = Math.cos(w);
  const alpha = Math.sin(w) / (2 * q);
  let b0; let b1; let b2; let a0; let a1; let a2;
  if (type === 'lp') { b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = (1 - cos) / 2; a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha; }
  else if (type === 'hp') { b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = (1 + cos) / 2; a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha; }
  else { b0 = alpha; b1 = 0; b2 = -alpha; a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha; } // bp (puncak 0 dB)
  const g = 10 ** (gainDb / 20);
  return { b0: (b0 / a0) * g, b1: (b1 / a0) * g, b2: (b2 / a0) * g, a1: a1 / a0, a2: a2 / a0 };
}
function runBiquad(x, c) {
  const y = new Float64Array(x.length);
  let x1 = 0; let x2 = 0; let y1 = 0; let y2 = 0;
  for (let i = 0; i < x.length; i += 1) {
    const v = c.b0 * x[i] + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}
// Penapis sirkular: sinyal diulang 3x, hasil diambil dari bagian tengah -> sambungan loop mulus.
function circular(x, coefs) {
  const n = x.length;
  let y = new Float64Array(n * 3);
  for (let k = 0; k < 3; k += 1) y.set(x, k * n);
  coefs.forEach((c) => { y = runBiquad(y, c); });
  return y.slice(n, 2 * n);
}

function addFrac(arr, pos, amp) {
  const n = arr.length;
  const i = Math.floor(pos);
  const f = pos - i;
  arr[((i % n) + n) % n] += amp * (1 - f);
  arr[(((i + 1) % n) + n) % n] += amp * f;
}

function normalise(x, rmsTarget = 0.12, peak = 0.9) {
  let s = 0;
  for (const v of x) s += v * v;
  const rms = Math.sqrt(s / x.length) || 1;
  let g = rmsTarget / rms;
  let mx = 0;
  for (const v of x) mx = Math.max(mx, Math.abs(v));
  if (mx * g > peak) g = peak / mx;
  return x.map((v) => v * g);
}

// ---- mesin ----
// fire: denyut per detik; gaps: jarak relatif antar-denyut dalam satu siklus (tak rata = mesin V/twin);
// levels: kuat tiap silinder; formants: [frekuensi, Q, gain dB] resonansi knalpot/badan.
const ENGINES = {
  truck_engine: { fire: 62, gaps: [1, 1, 1, 1, 1, 1], levels: [1, 0.8, 0.95, 0.75, 1.05, 0.85], jitter: 0.1, ampVar: 0.22, knock: 0.55, knockHz: 1700,
    formants: [[95, 3.5, 4], [190, 4, 2], [330, 3, -2]], rumble: 1.1, rumbleHz: 70, lp: 1500, hiss: 0.02, drive: 1.6, seed: 11, seconds: 2, match: { ref: 'truck', strength: 0.85 } },
  truck_idle: { fire: 30, gaps: [1, 1, 1, 1, 1, 1], levels: [1, 0.7, 0.95, 0.65, 1.05, 0.8], jitter: 0.14, ampVar: 0.3, knock: 0.7, knockHz: 1500,
    formants: [[80, 3.5, 4], [165, 4, 1], [300, 3, -3]], rumble: 1.2, rumbleHz: 55, lp: 1100, hiss: 0.01, drive: 1.5, seed: 12, seconds: 3, match: { ref: 'truck', strength: 0.7 } },
  car_engine: { fire: 86, gaps: [1, 1, 1, 1], levels: [1, 0.96, 1.02, 0.98], jitter: 0.015, ampVar: 0.05, knock: 0.05, knockHz: 2500,
    formants: [[170, 4, 3], [380, 4, 2], [820, 3.5, 1], [1700, 3, -3]], rumble: 0.35, rumbleHz: 110, lp: 3200, hiss: 0.05, drive: 1.3, seed: 21, seconds: 2, match: { ref: 'car', strength: 0.55 } },
  car_idle: { fire: 27, gaps: [1, 1, 1, 1], levels: [1, 0.92, 1.03, 0.95], jitter: 0.03, ampVar: 0.1, knock: 0.05, knockHz: 2200,
    formants: [[130, 4, 3], [300, 4, 2], [700, 3, 0]], rumble: 0.4, rumbleHz: 85, lp: 2200, hiss: 0.02, drive: 1.2, seed: 22, seconds: 3, match: { ref: 'car', strength: 0.5 } },
  motorcycle_engine: { fire: 125, gaps: [1.5, 2.5], levels: [1, 0.92], jitter: 0.02, ampVar: 0.08, knock: 0.12, knockHz: 3000,
    formants: [[260, 4, 3], [640, 4.5, 3], [1500, 4, 1], [3000, 3, -2]], rumble: 0.2, rumbleHz: 140, lp: 5200, hiss: 0.07, drive: 2.1, seed: 31, seconds: 2 },
  // Perahu motor: dua langkah berdenyut cepat (gemuruh rendah) dengan desis air; idle lebih lambat dan gemericik.
  boat_engine: { fire: 66, gaps: [1, 1], levels: [1, 0.88], jitter: 0.06, ampVar: 0.14, knock: 0.18, knockHz: 1900,
    formants: [[110, 3.5, 4], [240, 4, 2], [560, 3, -1]], rumble: 0.7, rumbleHz: 85, lp: 2300, hiss: 0.16, drive: 1.7, seed: 41, seconds: 2 },
  boat_idle: { fire: 20, gaps: [1, 1], levels: [1, 0.8], jitter: 0.1, ampVar: 0.22, knock: 0.22, knockHz: 1600,
    formants: [[90, 3.5, 4], [200, 4, 2], [450, 3, -2]], rumble: 0.9, rumbleHz: 70, lp: 1700, hiss: 0.12, drive: 1.5, seed: 42, seconds: 3 },
  // Pesawat baling-baling: denyut pembakaran rapat + desau baling-baling (desis tinggi yang mengikuti denyut).
  plane_engine: { fire: 100, gaps: [1, 1, 1, 1, 1, 1, 1, 1, 1], levels: [1, 0.94, 1.02, 0.97, 1.03, 0.95, 1, 0.96, 1.01], jitter: 0.02, ampVar: 0.06, knock: 0.08, knockHz: 2600,
    formants: [[170, 4, 3], [420, 4, 3], [900, 3.5, 2], [1900, 3, 0]], rumble: 0.45, rumbleHz: 100, lp: 4200, hiss: 0.3, drive: 1.5, seed: 51, seconds: 2 },
  plane_idle: { fire: 24, gaps: [1, 1, 1, 1, 1, 1, 1, 1, 1], levels: [1, 0.85, 1.02, 0.9, 1.05, 0.82, 1, 0.88, 1.0], jitter: 0.07, ampVar: 0.2, knock: 0.12, knockHz: 2200,
    formants: [[110, 4, 3], [260, 4, 3], [600, 3.5, 1]], rumble: 0.6, rumbleHz: 70, lp: 2400, hiss: 0.14, drive: 1.4, seed: 52, seconds: 3 },
  motorcycle_idle: { fire: 44, gaps: [1.5, 2.5], levels: [1, 0.8], jitter: 0.05, ampVar: 0.15, knock: 0.15, knockHz: 2800,
    formants: [[220, 4, 3], [520, 4.5, 2], [1200, 4, 0]], rumble: 0.3, rumbleHz: 100, lp: 3800, hiss: 0.03, drive: 1.6, seed: 32, seconds: 3 },
};

// Profil energi per pita oktaf (31-63, 63-125, 125-250, 250-500, 500-1k, 1-2k, 2-4k, 4-8k Hz), dB relatif
// terhadap total, diukur dari rekaman pengguna.
const TARGET_BANDS = {
  truck: [-10.4, -5.3, -8.7, -9, -9.5, -8.8, -10.3, -18.2],     // truck-passing.mp3, 6 detik mesin stabil
  car: [-21.2, -0.3, -16.4, -21.1, -20.1, -19.3, -27.5, -41.6], // car-passing.mp3, 0,7 detik pertama (mendekat)
};
const BAND_EDGES = [31, 63, 125, 250, 500, 1000, 2000, 4000, 8000];

function bandEnergies(x) {
  // DFT kasar lewat penapis bandpass: energi sinyal setelah tiap bandpass sirkular
  return BAND_EDGES.slice(0, -1).map((lo, i) => {
    const hi = BAND_EDGES[i + 1];
    const y = circular(x, [biquad('bp', Math.sqrt(lo * hi), Math.sqrt(lo * hi) / (hi - lo))]);
    let e = 0;
    for (const v of y) e += v * v;
    return e;
  });
}

// Menggeser profil pita ke arah target sebesar `strength` (0..1): tiap pita ditambah/dikurangi lewat
// bandpass dengan gain hasil selisih dB.
function eqToward(x, target, strength) {
  const cur = bandEnergies(x);
  const tot = cur.reduce((a, b) => a + b, 0);
  const curDb = cur.map((e) => 10 * Math.log10(e / tot + 1e-12));
  let y = Float64Array.from(x);
  BAND_EDGES.slice(0, -1).forEach((lo, i) => {
    const hi = BAND_EDGES[i + 1];
    const gainDb = Math.max(-18, Math.min(24, (target[i] - curDb[i]) * strength));
    const f0 = Math.sqrt(lo * hi);
    const band = circular(x, [biquad('bp', f0, f0 / (hi - lo))]);
    const g = 10 ** (gainDb / 20) - 1;
    for (let k = 0; k < y.length; k += 1) y[k] += band[k] * g;
  });
  return y;
}

function engineLoop(p) {
  const rand = rng(p.seed);
  const n = Math.round(SR * p.seconds);
  const cyc = p.gaps.length;
  let events = Math.round(p.fire * p.seconds);
  events = Math.max(cyc, Math.round(events / cyc) * cyc);
  const gapSum = p.gaps.reduce((a, b) => a + b, 0) * (events / cyc);
  const unit = n / gapSum;                       // sampel per satuan jarak
  const imp = new Float64Array(n);
  const knock = new Float64Array(n);
  let t = 0;
  for (let k = 0; k < events; k += 1) {
    const gap = p.gaps[k % cyc] * unit;
    const pos = t + (rand() - 0.5) * 2 * p.jitter * gap;
    const amp = p.levels[k % cyc] * (1 + (rand() - 0.5) * 2 * p.ampVar);
    addFrac(imp, pos, amp);
    // ketukan pembakaran: ledakan derau pendek
    const len = Math.round(SR * 0.006);
    for (let j = 0; j < len; j += 1) addFrac(knock, pos + j, (rand() * 2 - 1) * amp * Math.exp(-j / (SR * 0.0018)));
    t += gap;
  }
  const shaped = circular(imp, [biquad('lp', p.lp * 0.7, 0.7)]);
  let body = new Float64Array(n);
  p.formants.forEach(([f, q, g]) => {
    const r = circular(imp, [biquad('bp', f, q, g)]);
    for (let i = 0; i < n; i += 1) body[i] += r[i] * 2.2;
  });
  const rum = circular(imp, [biquad('lp', p.rumbleHz, 0.9)]);
  const kn = circular(knock, [biquad('bp', p.knockHz, 1.2)]);
  // desis intake: derau yang amplitudonya mengikuti denyut
  const env = circular(imp.map(Math.abs), [biquad('lp', 160, 0.7)]);
  const noise = new Float64Array(n);
  for (let i = 0; i < n; i += 1) noise[i] = rand() * 2 - 1;
  const hiss = circular(noise, [biquad('bp', 1800, 0.8)]);
  let out = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    out[i] = shaped[i] * 0.6 + body[i] + rum[i] * p.rumble + kn[i] * p.knock * 1.4 + hiss[i] * env[i] * p.hiss * 6;
  }
  // distorsi lembut (knalpot/transmisi), lalu rendam frekuensi terlalu tinggi dan DC
  const peak = out.reduce((m, v) => Math.max(m, Math.abs(v)), 1e-9);
  out = out.map((v) => Math.tanh((v / peak) * p.drive * 1.5));
  out = circular(out, [biquad('lp', p.lp, 0.7), biquad('hp', 28, 0.7)]);
  if (p.match) out = eqToward(out, TARGET_BANDS[p.match.ref], p.match.strength);
  return normalise(out, 0.13);
}

// ---- klakson dan rem ----
function env(i, n, attack, release) {
  const a = Math.min(1, i / (attack * SR));
  const r = Math.min(1, (n - i) / (release * SR));
  return a * r;
}
function tone(seconds, freqs, harmonics, { attack = 0.03, release = 0.08, detune = 0.002, breath = 0, seed = 1, drive = 1.4, tilt = 0, lp = 6500, bell = null } = {}) {
  const rand = rng(seed);
  const n = Math.round(SR * seconds);
  const x = new Float64Array(n);
  freqs.forEach((f, k) => {
    for (let h = 1; h <= harmonics; h += 1) {
      const fr = f * h * (1 + detune * (k - 0.5));
      if (fr > SR / 2.2) break;
      const ph = rand() * 6.283;
      // tilt < 0: harmonik atas lebih kuat (klakson terompet); tilt > 0: harmonik ke-2 menonjol (klakson mobil)
      const amp = (1 / h ** 1.1) * (tilt >= 0 ? (h === 2 ? 1 + tilt * 3 : 1) : h ** -tilt);
      for (let i = 0; i < n; i += 1) x[i] += amp * Math.sin(2 * Math.PI * fr * (i / SR) + ph);
    }
  });
  const nz = new Float64Array(n);
  for (let i = 0; i < n; i += 1) nz[i] = rand() * 2 - 1;
  const hiss = runBiquad(nz, biquad('bp', 2500, 0.7));
  const peak = x.reduce((m, v) => Math.max(m, Math.abs(v)), 1e-9);
  let out = x.map((v, i) => Math.tanh((v / peak) * drive * 1.6 + hiss[i] * breath) * env(i, n, attack, release));
  if (bell) {
    // resonansi corong klakson: dorongan di sekitar 1,5-2,2 kHz (rekaman truk pengguna punya puncak di sana)
    const b = runBiquad(out, biquad('bp', bell[0], bell[1]));
    out = out.map((v, i) => v + b[i] * bell[2]);
  }
  out = runBiquad(out, biquad('lp', lp, 0.7));
  return normalise(out, 0.12);
}
function brakeSqueal() {
  const rand = rng(77);
  const n = Math.round(SR * 0.9);
  const nz = new Float64Array(n);
  for (let i = 0; i < n; i += 1) nz[i] = rand() * 2 - 1;
  const out = new Float64Array(n);
  // dua resonansi sempit yang frekuensinya meluncur turun (roda melambat)
  [[2600, 1900, 14], [3900, 3000, 12]].forEach(([f0, f1, q]) => {
    let z1 = 0; let z2 = 0;
    for (let i = 0; i < n; i += 1) {
      const f = f0 + (f1 - f0) * (i / n);
      const c = biquad('bp', f, q);
      const v = c.b0 * nz[i] + z1;
      z1 = c.b1 * nz[i] - c.a1 * v + z2;
      z2 = c.b2 * nz[i] - c.a2 * v;
      out[i] += v * 6;
    }
  });
  const shaped = out.map((v, i) => v * env(i, n, 0.04, 0.35) * (0.7 + 0.3 * Math.sin(i / SR * 40)));
  return normalise(Float64Array.from(shaped), 0.09);
}

// ---- WAV ----
function writeWav(name, data) {
  const n = data.length;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i += 1) buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, data[i])) * 32767), 44 + i * 2);
  fs.writeFileSync(path.join(OUT, `${name}.wav`), buf);
  return buf.length;
}

fs.mkdirSync(OUT, { recursive: true });
const files = {};
Object.entries(ENGINES).forEach(([name, p]) => { files[name] = engineLoop(p); });
// Disetel terhadap klakson rekaman pengguna: truk = dasar 219 Hz dengan harmonik atas kuat (pusat spektrum ±3 kHz);
// mobil = dua nada 404/490 Hz dengan harmonik ke-2 terkuat, serangan ±80 md, durasi ±0,6 dtk.
files.truck_horn = tone(1.5, [219, 221.5], 14, { attack: 0.06, release: 0.2, breath: 0.1, seed: 3, drive: 2.4, tilt: -0.35, lp: 5200, bell: [1850, 2.2, 1.6] });
files.bus_horn = tone(1.3, [196, 247], 12, { attack: 0.05, release: 0.15, breath: 0.08, seed: 4, drive: 2.2, tilt: -0.45, lp: 4800, bell: [1700, 2.2, 1.2] });
files.car_horn = tone(0.7, [404, 490], 5, { attack: 0.07, release: 0.1, seed: 5, drive: 2.0, tilt: 0.2, lp: 4200 });
files.motorcycle_horn = tone(0.5, [560, 700], 5, { attack: 0.01, release: 0.04, seed: 6, drive: 2.2 });
files.boat_horn = tone(1.8, [124, 156], 14, { attack: 0.09, release: 0.35, breath: 0.12, seed: 7, drive: 2.2, tilt: -0.5, lp: 3600 });
files.brake = brakeSqueal();
let total = 0;
Object.entries(files).forEach(([name, data]) => { total += writeWav(name, data); });
console.log(`${Object.keys(files).length} berkas, ${(total / 1024).toFixed(0)} KB ->`, OUT);
