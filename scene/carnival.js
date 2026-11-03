// Peta Karnaval: taman hiburan lengkap dari brick LDraw yang dibuat lewat kode (tanpa berkas model). Menghasilkan data scene
// versi 1 (sumber LDraw + daftar actor) yang dimuat lewat loadSceneJSON, jadi semua yang biasa ada di scene (putar, ayun,
// zona, NPC, kendaraan) langsung dipakai. Sumbu bangun: Y ke atas, alas di y = 0; parse menegakkan dan memusatkannya.
import { NPC_ROLES } from './npc.js';

const NL = String.fromCharCode(10);
const TAU = Math.PI * 2;
const I3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

class B {
  constructor(name) { this.lines = [`0 ${name}`]; this.n = 0; }
  /** color, x, y (tinggi ATAS part), z, part; m = matriks orientasi baris-demi-baris (kerangka LDraw). Kembali: nomor keping. */
  add(color, x, y, z, part, m = I3) {
    const f = (v) => Math.round(v * 100) / 100;
    this.lines.push(`1 ${color} ${f(x)} ${f(-y)} ${f(z)} ${m.map(f).join(' ')} ${part}`);
    this.n += 1;
    return this.n - 1;
  }
  // segiempat datar bersisi dua (tanpa BFC, ditambah salinan berbalik) supaya terlihat dari atas apa pun arah lilitannya
  quad(color, p1, p2, p3, p4) {
    const f = (pts) => `4 ${color} ${pts.map(([x, y, z]) => `${x} ${-y} ${z}`).join(' ')}`;
    this.lines.push(f([p1, p2, p3, p4]), f([p4, p3, p2, p1]));
  }
  get ldr() { return this.lines.join(NL) + NL; }
}

// Orientasi (kerangka LDraw). rotY: sumbu x lokal menuju (tx, tz). faceOut: sumbu -z lokal (arah turun lereng) menuju (ox, oz).
const rotYx = (tx, tz) => [tx, 0, -tz, 0, 1, 0, tz, 0, tx];
const faceOut = (ox, oz) => [-oz, 0, -ox, 0, 1, 0, ox, 0, -oz];
const rotZ = (t) => [Math.cos(t), Math.sin(t), 0, -Math.sin(t), Math.cos(t), 0, 0, 0, 1];
const ROT_X90 = [1, 0, 0, 0, 0, -1, 0, 1, 0];          // sumbu Y part menjadi sumbu Z
const ROT_Y90 = [0, 0, 1, 0, 1, 0, -1, 0, 0];           // sisi panjang dari X ke Z
const pol = (r, a) => [r * Math.cos(a), r * Math.sin(a)];

const RAINBOW = [4, 25, 14, 2, 1, 22, 13];
const PASTEL = [13, 14, 9, 2, 25, 22];

/** Piringan dari ubin bulat 2x2 (cincin 6k ubin); colorOf(sudut, cincin) memberi warna. */
function disc(b, y, R, colorOf, step = 46) {
  const idx = [];
  const rings = Math.floor(R / step);
  idx.push(b.add(colorOf(0, 0), 0, y, 0, '4150.dat'));
  for (let k = 1; k <= rings; k += 1) {
    const n = 6 * k;
    for (let i = 0; i < n; i += 1) {
      const a = (i / n) * TAU;
      const [x, z] = pol(k * step, a);
      idx.push(b.add(colorOf(a, k), x, y, z, '4150.dat'));
    }
  }
  return idx;
}

/** Tabung dari bata bulat 2x2 yang ditumpuk dari alas yTop-bawah ke atas (n lapis). Kembali nomor keping. */
function column(b, color, x, z, y0, n, part = '3941.dat', h = 24) {
  const out = [];
  for (let k = 0; k < n; k += 1) out.push(b.add(typeof color === 'function' ? color(k) : color, x, y0 + (k + 1) * h, z, part));
  return out;
}

// ---------------------------------------------------------------- wahana
function ferris() {
  const b = new B('Bianglala');
  const cy = 300; const R = 220; const Z = 30; const N = 20; const M = 10;
  // tiang penyangga dan poros (diam)
  for (const z of [-90, 90]) {
    b.add(72, 0, 8, z, '3031.dat');
    column(b, (k) => (k % 2 ? 15 : 4), 0, z, 8, 12, '3003.dat');
  }
  const wheel = [];
  for (const z of [-Z, Z]) {
    wheel.push(b.add(14, 0, cy, z - 12, '3941.dat', ROT_X90));
    for (let i = 0; i < 10; i += 1) {
      const a = (i / 10) * TAU;
      const [x, y] = pol(110, a);
      wheel.push(b.add(i % 2 ? 15 : 1, x, cy + y + 4, z, '4477.dat', rotZ(a)));
    }
    for (let i = 0; i < N; i += 1) {
      const a = (i / N) * TAU;
      const [x, y] = pol(R, a);
      wheel.push(b.add(RAINBOW[i % RAINBOW.length], x, cy + y + 4, z, '3710.dat', rotZ(a + Math.PI / 2)));
    }
  }
  const groups = [];
  for (let i = 0; i < M; i += 1) {
    const a = ((i + 0.5) / M) * TAU;
    const [x, yy] = pol(R, a);
    const yr = cy + yy;
    wheel.push(b.add(15, x, yr + 4, 0, '3710.dat', ROT_Y90));               // as penghubung kedua cakram
    const g = [];
    g.push(b.add(72, x, yr - 4, 0, '3062b.dat'));                          // gantungan
    g.push(b.add(15, x, yr - 28, 0, '3022.dat'));                          // atap
    g.push(b.add(RAINBOW[i % RAINBOW.length], x, yr - 36, 0, '3003.dat'));
    g.push(b.add(RAINBOW[(i + 3) % RAINBOW.length], x, yr - 60, 0, '3003.dat'));
    groups.push(g);
  }
  const all = [...wheel, ...groups.flat()];
  return { ldr: b.ldr, spin: { mode: 'parts', axis: 'z', speed: 12, parts: all, upright: groups, swing: 0, hinge: 'center' }, scale: 1.6 };
}

function carousel() {
  const b = new B('Komidi putar');
  const top = 40;
  disc(b, top, 138, (a, k) => (Math.floor(a / (Math.PI / 3)) % 2 ? 15 : 4) + (k === 0 ? 0 : 0));
  b.add(72, 0, 8, 0, '3022.dat');
  column(b, 14, 0, 0, 8, 1, '3941.dat');
  column(b, 14, 0, 0, top, 7, '3062b.dat');                                 // tiang tengah
  for (let i = 0; i < 6; i += 1) {
    const a = (i / 6) * TAU;
    const [px, pz] = pol(100, a);
    const t = [-Math.sin(a), Math.cos(a)];                                   // arah singgung = arah kuda menghadap
    const m = rotYx(t[0], t[1]);
    const col = RAINBOW[i % RAINBOW.length];
    column(b, 46, px, pz, top, 5, '3062b.dat');
    b.add(col, px, top + 48, pz, '3010.dat', m);                             // badan
    b.add(col, px + t[0] * 30, top + 24, pz + t[1] * 30, '3005.dat');       // kaki depan
    b.add(col, px - t[0] * 30, top + 24, pz - t[1] * 30, '3005.dat');       // kaki belakang
    b.add(col, px + t[0] * 40, top + 72, pz + t[1] * 40, '3005.dat');       // leher
    b.add(15, px + t[0] * 52, top + 96, pz + t[1] * 52, '3040.dat', faceOut(t[0], t[1]));   // kepala
  }
  const roofY = top + 130;
  for (let i = 0; i < 12; i += 1) {
    const a = ((i + 0.5) / 12) * TAU;
    const [x, z] = pol(105, a);
    b.add(i % 2 ? 15 : 4, x, roofY + 24, z, '3039.dat', faceOut(Math.cos(a), Math.sin(a)));
  }
  column(b, 14, 0, 0, roofY, 2, '3941.dat');
  b.add(4, 0, roofY + 96, 0, '3943b.dat');
  return { ldr: b.ldr, spin: { mode: 'all', axis: 'y', speed: 24, parts: [], swing: 0, hinge: 'center' }, scale: 1.7 };
}

function pirate() {
  const b = new B('Kapal ayun');
  const H = 240;
  for (const z of [-90, 90]) {
    b.add(72, 0, 8, z, '3031.dat');
    column(b, (k) => (k % 2 ? 15 : 1), 0, z, 8, 9, '3003.dat');
  }
  b.add(4, 0, H + 36, 0, '3006.dat', ROT_Y90);
  const m = [];
  for (const z of [-40, 40]) for (let k = 0; k < 7; k += 1) m.push(b.add(72, 0, H - k * 24, z, '3062b.dat'));   // lengan ayun
  // lambung: lunas, dua lapis dinding, ujung miring
  for (const z of [-20, 20]) m.push(b.add(6, 0, 32, z, '3034.dat'));
  for (const z of [-30, 30]) { m.push(b.add(4, 0, 56, z, '3008.dat')); m.push(b.add(4, 0, 80, z, '3008.dat')); }
  for (const sx of [-1, 1]) for (const z of [-30, 30]) { m.push(b.add(6, sx * 90, 56, z, '3039.dat', faceOut(sx, 0))); m.push(b.add(4, sx * 90, 32, z, '3003.dat')); }
  for (const sx of [-1, 1]) m.push(b.add(14, sx * 50, 88, 0, '3710.dat', ROT_Y90));                               // bangku
  for (let k = 0; k < 4; k += 1) m.push(b.add(15, 0, 80 + (k + 1) * 24, 0, '3062b.dat'));                          // tiang layar
  m.push(b.add(4, 0, 80 + 4 * 24 + 8, 0, '3068b.dat'));
  return { ldr: b.ldr, spin: { mode: 'parts', axis: 'z', speed: 80, parts: m, swing: 50, hinge: 'top', upright: [] }, scale: 1.8 };
}

function teacups() {
  const b = new B('Cangkir putar');
  disc(b, 16, 138, (a, k) => PASTEL[(k + Math.floor(a / (Math.PI / 3))) % PASTEL.length]);
  b.add(72, 0, 8, 0, '3022.dat');
  column(b, 15, 0, 0, 16, 3, '3941.dat');
  const roofY = 16 + 3 * 24;
  for (let i = 0; i < 5; i += 1) {
    const a = (i / 5) * TAU;
    const [x, z] = pol(88, a);
    b.add(PASTEL[(i + 1) % PASTEL.length], x, 16 + 24, z, '3941.dat');
    b.add(15, x, 16 + 32, z, '4150.dat');
    const [hx, hz] = pol(110, a);
    b.add(PASTEL[(i + 1) % PASTEL.length], hx, 16 + 16, hz, '3023.dat', rotYx(Math.cos(a), -Math.sin(a)));
  }
  for (let i = 0; i < 8; i += 1) {
    const a = ((i + 0.5) / 8) * TAU;
    const [x, z] = pol(36, a);
    b.add(i % 2 ? 15 : 4, x, roofY + 24, z, '3039.dat', faceOut(Math.cos(a), Math.sin(a)));
  }
  b.add(14, 0, roofY + 72, 0, '3943b.dat');
  return { ldr: b.ldr, spin: { mode: 'all', axis: 'y', speed: -40, parts: [], swing: 0, hinge: 'center' }, scale: 1.7 };
}

// ---------------------------------------------------------------- kios dan dekorasi
function stall(variant) {
  const V = {
    popcorn: { a: 4, b: 15, name: 'Kios popcorn' }, es: { a: 13, b: 15, name: 'Kios es krim' }, balon: { a: 1, b: 14, name: 'Kios balon' },
    game: { a: 2, b: 14, name: 'Kios permainan' }, tiket: { a: 22, b: 15, name: 'Loket tiket' }, makan: { a: 25, b: 15, name: 'Kios makanan' },
  }[variant];
  const b = new B(V.name);
  b.add(72, 0, 8, 0, '3035.dat');
  for (const [x, z] of [[-70, 30], [70, 30], [-70, -30], [70, -30]]) column(b, 72, x, z, 8, 7, '3062b.dat');
  for (let k = 0; k < 2; k += 1) b.add(V.a, 0, 8 + (k + 1) * 24, 30, '3008.dat');
  for (let k = 0; k < 6; k += 1) b.add(k % 2 ? V.b : V.a, 0, 8 + (k + 1) * 24, -30, '3008.dat');
  const roof = 8 + 7 * 24;
  for (let i = 0; i < 8; i += 1) {
    const x = -70 + i * 20;
    b.add(i % 2 ? V.b : V.a, x, roof + 24, 20, '3040.dat', faceOut(0, 1));
    b.add(i % 2 ? V.b : V.a, x, roof + 24, -20, '3040.dat');
  }
  const cy = 8 + 2 * 24;
  if (variant === 'popcorn') for (let i = 0; i < 6; i += 1) b.add(i % 2 ? 15 : 14, -50 + i * 20, cy + 8, 30, '4073.dat');
  if (variant === 'es') for (let i = 0; i < 4; i += 1) { b.add(6, -45 + i * 30, cy + 24, 30, '4589.dat'); b.add(PASTEL[i], -45 + i * 30, cy + 32, 30, '4073.dat'); }
  if (variant === 'balon') for (let i = 0; i < 5; i += 1) { column(b, 72, -60 + i * 30, 30, cy, 2, '3062b.dat'); b.add(RAINBOW[i], -60 + i * 30, cy + 72, 30, '3941.dat'); }
  if (variant === 'game') for (let i = 0; i < 3; i += 1) { b.add(i % 2 ? 15 : 4, -40 + i * 40, 8 + 6 * 24 + 8, -22, '4150.dat', ROT_X90); b.add(RAINBOW[i + 2], -40 + i * 40, cy + 8, 30, '3941.dat'); }
  if (variant === 'tiket') { b.add(14, 0, roof + 48, 0, '3010.dat'); b.add(4, 30, cy + 8, 30, '3023.dat'); }
  if (variant === 'makan') for (let i = 0; i < 4; i += 1) b.add(RAINBOW[i], -45 + i * 30, cy + 24, 30, '3062b.dat');
  return { ldr: b.ldr, scale: 1.7 };
}

function balloons() {
  const b = new B('Balon warna-warni');
  const spots = [[0, 0, 5], [40, 20, 7], [-40, 25, 6], [20, -40, 8], [-30, -35, 5], [60, -15, 6], [-65, -5, 7]];
  spots.forEach(([x, z, n], i) => {
    const col = RAINBOW[i % RAINBOW.length];
    column(b, 72, x, z, 0, n, '3062b.dat');
    const top = n * 24;
    b.add(col, x, top + 24, z, '3941.dat');
    b.add(col, x, top + 48, z, '3941.dat');
    b.add(col, x, top + 56, z, '4150.dat');
    b.add(col, x, top + 8, z, '4589.dat');
  });
  return { ldr: b.ldr, scale: 1.6 };
}

function arch() {
  const b = new B('Gerbang karnaval');
  const solid = [];
  for (const x of [-210, 210]) {
    for (let k = 0; k < 12; k += 1) solid.push(b.add(RAINBOW[k % RAINBOW.length], x, (k + 1) * 24, 0, '3003.dat'));
    b.add(14, x, 12 * 24 + 48, 0, '3943b.dat');
  }
  for (const x of [-110, 110]) b.add(4, x, 12 * 24 + 24, 0, '3006.dat');
  for (let i = 0; i < 10; i += 1) b.add(RAINBOW[i % RAINBOW.length], -180 + i * 40, 12 * 24 + 48, 0, '3004.dat');
  for (let i = 0; i < 5; i += 1) b.add(RAINBOW[i], -160 + i * 80, 12 * 24 + 72, 0, '3941.dat');
  return { ldr: b.ldr, zone: { kind: 'deco', solid, trigger: { hx: 10, hz: 10 } }, scale: 2 };
}

function tree(kind) {
  const b = new B('Pohon');
  column(b, 6, 0, 0, 0, kind === 'pine' ? 3 : 4, '3062b.dat');
  const y0 = (kind === 'pine' ? 3 : 4) * 24;
  if (kind === 'pine') { for (let k = 0; k < 3; k += 1) b.add(2, 0, y0 + 48 + k * 40, 0, '3943b.dat'); } else {
    const leaf = kind === 'blossom' ? 13 : 2;
    for (let k = 0; k < 3; k += 1) b.add(k === 2 && kind === 'round2' ? 10 : leaf, 0, y0 + (k + 1) * 24, 0, '3941.dat');
    for (const [x, z] of [[-30, 0], [30, 0], [0, 30], [0, -30]]) b.add(leaf, x, y0 + 40, z, '3941.dat');
  }
  return { ldr: b.ldr, scale: 1.8 };
}

function lamp() {
  const b = new B('Lampu taman');
  column(b, 72, 0, 0, 0, 8, '3062b.dat');
  const bulb = b.add(14, 0, 8 * 24 + 24, 0, '3941.dat');
  b.add(72, 0, 8 * 24 + 32, 0, '4150.dat');
  return { ldr: b.ldr, zone: { kind: 'deco', glow: [bulb], trigger: { hx: 10, hz: 10 } }, scale: 1.7 };
}

function bench() {
  const b = new B('Bangku taman');
  for (const x of [-50, 50]) b.add(72, x, 32, 0, '3004.dat');
  b.add(6, 0, 40, 0, '3032.dat');
  for (let k = 0; k < 2; k += 1) b.add(6, 0, 40 + (k + 1) * 8 + 16, -18, '3710.dat');
  return { ldr: b.ldr, scale: 1.7 };
}

function fountain() {
  const b = new B('Air mancur');
  disc(b, 16, 138, (a, k) => (k >= 3 ? 15 : 9));
  for (let i = 0; i < 16; i += 1) {
    const a = (i / 16) * TAU;
    const [x, z] = pol(172, a);
    b.add(i % 2 ? 15 : 4, x, 40, z, '3010.dat', rotYx(-Math.sin(a), -Math.cos(a)));
  }
  column(b, 15, 0, 0, 16, 4, '3941.dat');
  for (let i = 0; i < 6; i += 1) { const [x, z] = pol(30, (i / 6) * TAU); b.add(43, x, 16 + 4 * 24 + 24, z, '4073.dat'); }
  b.add(9, 0, 16 + 4 * 24 + 48, 0, '3941.dat');
  return { ldr: b.ldr, scale: 1.6 };
}

function flowerbed() {
  const b = new B('Petak bunga');
  b.add(2, 0, 8, 0, '3031.dat');
  [[-24, -24], [24, -24], [-24, 24], [24, 24], [0, 0]].forEach(([x, z], i) => b.add(RAINBOW[i], x, 8 + 24, z, '3742.dat'));
  return { ldr: b.ldr, scale: 1.7 };
}

function kart(color, label) {
  const b = new B(label);
  b.add(color, 0, 8 + 8, 0, '3035.dat', ROT_Y90);                                   // lantai (panjang searah Z)
  for (const z of [-62, 62]) b.add(15, 0, 8 + 8 + 24, z, '3010.dat');                // bemper depan-belakang
  for (const x of [-38, 38]) b.add(15, x, 8 + 8 + 24, 0, '3008.dat', ROT_Y90);
  b.add(0, 0, 8 + 8 + 24, -20, '3004.dat');                                           // kursi
  b.add(0, 0, 8 + 8 + 48, -30, '3022.dat');
  b.add(14, 0, 8 + 8 + 24, 25, '3062b.dat');                                          // tiang kemudi
  b.add(15, 0, 8 + 8 + 32, 25, '4150.dat');
  for (const x of [-42, 42]) for (const z of [-48, 48]) b.add(0, x, 24, z, '6014b.dat', ROT_Y90);
  return { ldr: b.ldr, scale: 2 };
}

/** Permukaan tanah rata: rumput, jalan setapak, plaza catur, dan lapangan berwarna. Dibuat dari ubin 2x2 (3068b, tanpa stud)
 *  yang diperbesar lewat matriks, supaya normalnya benar (segiempat LDraw polos tampil hitam di scene ini). */
function ground() {
  const b = new B('Tanah karnaval');
  // ubin datar: pusat (cx, cz), ukuran (w, d), tinggi permukaan atas y
  const flat = (c, cx, cz, w, d, y) => b.add(c, cx, y, cz, '3068b.dat', [w / 40, 0, 0, 0, 0.25, 0, 0, 0, d / 40]);
  flat(2, 0, 0, 5600, 5600, 3);
  flat(19, 0, -1400, 400, 2200, 3.5);                      // jalan dari gerbang ke plaza
  flat(19, 0, 0, 4200, 400, 3.5);                          // jalan melintang
  const cell = 160;
  for (let i = -4; i < 4; i += 1) for (let j = -4; j < 4; j += 1) flat((i + j) % 2 ? 15 : 4, (i + 0.5) * cell, (j + 0.5) * cell, cell, cell, 4);
  [[-1400, 900, 4], [1300, 700, 14], [-1300, -300, 1], [1300, -600, 22]].forEach(([cx, cz, c]) => flat(c, cx, cz, 840, 840, 3.5));
  return { ldr: b.ldr, scale: 1 };
}

// ---------------------------------------------------------------- susunan peta
export function buildCarnival() {
  const sources = {};
  const keyOf = new Map();
  let nSrc = 0;
  const src = (id, ldr) => {
    if (!keyOf.has(id)) { nSrc += 1; keyOf.set(id, `s${nSrc}`); sources[`s${nSrc}`] = ldr; }
    return keyOf.get(id);
  };
  const list = [];
  let nid = 0;
  const put = (id, tpl, name, x, z, yaw = 0, extra = {}) => {
    nid += 1;
    list.push({
      id: `a${nid}`, name, kind: 'static', source: src(id, tpl.ldr), transform: { x, z, yaw, scale: tpl.scale || 1 },
      spin: tpl.spin, zone: tpl.zone ? { ...tpl.zone } : undefined, collide: tpl.zone && tpl.zone.solid ? 'solid' : undefined, noAuto: true, ...extra,
    });
  };

  put('ground', ground(), 'Tanah karnaval', 0, 0);
  put('arch', arch(), 'Gerbang karnaval', 0, -2500, 0);
  put('fountain', fountain(), 'Air mancur', 0, 0);

  // wahana
  put('ferris', ferris(), 'Bianglala', -1400, 900, 90);
  put('carousel', carousel(), 'Komidi putar', 1300, 700);
  put('pirate', pirate(), 'Kapal ayun', -1300, -300, 90);
  put('teacups', teacups(), 'Cangkir putar', 1300, -600);

  // kios di kiri-kanan jalan utama
  const variants = ['popcorn', 'es', 'balon', 'game', 'tiket', 'makan'];
  variants.forEach((v, i) => {
    put(`stall_${v}`, stall(v), stall(v).ldr.split(NL)[0].slice(2), -560, -2050 + i * 330, 90);
    put(`stall_${v}`, stall(v), stall(v).ldr.split(NL)[0].slice(2), 560, -2050 + ((i + 3) % 6) * 330, -90);
  });

  // lampu, bangku, pohon, balon, bunga
  for (let i = 0; i < 8; i += 1) { put('lamp', lamp(), 'Lampu taman', -300, -2200 + i * 260, 0); put('lamp', lamp(), 'Lampu taman', 300, -2200 + i * 260, 0); }
  for (const [x, z, r] of [[-250, 330, 0], [250, 330, 180], [-250, -330, 0], [250, -330, 180], [-330, 0, 90], [330, 0, -90]]) put('bench', bench(), 'Bangku taman', x, z, r);
  [[-2300, -2300], [2300, -2300], [-2300, 2300], [2300, 2300], [-2300, 0], [2300, 0], [0, 2400], [-900, 2300], [900, 2300], [-2400, -1200], [2400, -1200], [-2400, 1300], [2400, 1500]]
    .forEach(([x, z], i) => { const kind = ['pine', 'round', 'blossom'][i % 3]; put(`tree_${kind}`, tree(kind), 'Pohon', x, z); });
  [[-250, -2350], [250, -2350], [-700, -1250], [700, -1250], [0, 700], [-700, 700], [700, 150], [-850, 300]].forEach(([x, z]) => put('balloons', balloons(), 'Balon warna-warni', x, z));
  [[-420, -420], [420, -420], [-420, 420], [420, 420]].forEach(([x, z]) => put('flowerbed', flowerbed(), 'Petak bunga', x, z));

  // go-kart yang bisa disetir
  const karts = [[4, 'Go-kart merah'], [1, 'Go-kart biru'], [14, 'Go-kart kuning'], [2, 'Go-kart hijau']];
  karts.forEach(([c, label], i) => {
    nid += 1;
    list.push({
      id: `a${nid}`, name: label, kind: 'vehicle', source: src(`kart_${c}`, kart(c, label).ldr), transform: { x: -270 + i * 180, z: -2150, yaw: 0, scale: 2 },
      vehicle: { forward: '+z', cfg: null }, noAuto: false,
    });
  });

  // keramaian: NPC dari semua peran, tersebar di dekat wahana dan kios
  const roles = Object.keys(NPC_ROLES);
  const spots = [[-1400, 600], [1300, 400], [-1300, -60], [1300, -300], [0, 250], [0, -250], [-700, -1500], [700, -1500], [-250, 900], [250, 800], [-1000, 1100], [1000, 900]];
  let rn = 0;
  spots.forEach(([cx, cz]) => {
    for (let k = 0; k < 4; k += 1) {
      const key = roles[rn % roles.length];
      rn += 1;
      const r = NPC_ROLES[key];
      const a = Math.random() * TAU; const d = 80 + Math.random() * 160;
      nid += 1;
      list.push({
        id: `a${nid}`, name: r.label, kind: 'vehicle', motion: 'person', source: src(`npc_${key}`, r.ldr),
        transform: { x: Math.round(cx + Math.cos(a) * d), z: Math.round(cz + Math.sin(a) * d), yaw: Math.round(Math.random() * 360), scale: r.scale },
        vehicle: { forward: '+z', cfg: null }, npc: { on: true, role: key, mode: 'auto', radius: 450 }, noAuto: true,
      });
    }
  });

  return { version: 1, name: 'Karnaval', ground: { size: 16000 }, sources, cameras: [], sounds: {}, actors: list, settings: { snap: 20, aspect: 'free', edges: false } };
}
