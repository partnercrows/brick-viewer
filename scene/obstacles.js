// Template rintangan: model LDraw kecil yang dibuat lewat kode (tanpa berkas), siap dijatuhkan ke jalan.
// Posisi memakai sumbu LDraw (Y ke bawah, alas di y = 0); parseLDraw menegakkan dan menaruh alasnya di tanah.
// Semuanya ditambahkan sebagai actor Statis dengan Tabrakan = Padat, jadi kendaraan dan orang tidak bisa menembusnya.
const NL = String.fromCharCode(10);
const piece = (color, x, layerTop, z, part, scale = 1) =>
  `1 ${color} ${x} ${-layerTop} ${z} ${scale} 0 0 0 ${scale} 0 0 0 ${scale} ${part}`;

// Dinding bata berpola selang-seling, lebar 4 bata, tinggi 5 lapis.
function wall() {
  const out = ['0 Tembok bata'];
  for (let r = 0; r < 5; r += 1) {
    const shift = r % 2 ? 40 : 0;
    for (let i = 0; i < 4; i += 1) out.push(piece(r % 2 ? 4 : 320, i * 80 + shift, (r + 1) * 24, 0, '3001.dat'));
  }
  return out.join(NL) + NL;
}

// Barikade merah-putih setinggi dua lapis.
function barrier() {
  const out = ['0 Barikade'];
  for (let r = 0; r < 2; r += 1) {
    for (let i = 0; i < 4; i += 1) out.push(piece((i + r) % 2 ? 15 : 4, i * 80, (r + 1) * 24, 0, '3001.dat'));
  }
  return out.join(NL) + NL;
}

// Tiga kerucut oranye (dibesarkan dua kali) di atas alas pelat putih.
function cones() {
  const out = ['0 Kerucut lalu lintas'];
  for (let i = 0; i < 3; i += 1) {
    out.push(piece(15, i * 90, 8, 0, '3022.dat'));
    out.push(piece(25, i * 90, 8 + 48, 0, '4589.dat', 2));
  }
  return out.join(NL) + NL;
}

// Tumpukan peti cokelat: dua di bawah, satu di atas, tiap peti dua lapis bata 2x2.
function crates() {
  const out = ['0 Tumpukan peti'];
  const crate = (x, level) => { for (let k = 0; k < 2; k += 1) out.push(piece(6, x, (level * 2 + k + 1) * 24, 0, '3003.dat')); };
  crate(0, 0); crate(40, 0); crate(20, 1);
  return out.join(NL) + NL;
}

// Tiga tumpukan ban hitam (bata bulat 2x2 empat lapis).
function tyres() {
  const out = ['0 Tumpukan ban'];
  [[0, 0, 4], [44, 0, 3], [22, 38, 2]].forEach(([x, z, n]) => {
    for (let k = 0; k < n; k += 1) out.push(piece(0, x, (k + 1) * 24, z, '3941.dat'));
  });
  return out.join(NL) + NL;
}

// Batang penghalang rendah: pagar balok kuning-hitam (bata 1x4, dua lapis) yang melintang di jalan.
function bar() {
  const out = ['0 Palang jalan'];
  for (let r = 0; r < 2; r += 1) {
    for (let i = 0; i < 6; i += 1) out.push(piece((i + r) % 2 ? 0 : 14, i * 80, (r + 1) * 24, 0, '3010.dat'));
  }
  return out.join(NL) + NL;
}

// Ramp tangga bata: sisi rendah di -X, sisi tinggi di +X. Tiap anak tangga selebar 10 stud (40 LDU maju), tersusun dari bata
// 2x10 dan pelat 2x10; kendaraan mengikuti permukaan miring yang menghubungkan puncak-puncak anak tangga (lihat drive.js).
function steps(name, n, rise, color) {
  const out = [`0 ${name}`];
  for (let i = 0; i < n; i += 1) {
    const h = (i + 1) * rise;
    const x = i * 40 + 20;
    const bricks = Math.floor(h / 24);
    const plates = Math.round((h - bricks * 24) / 8);
    for (let k = 0; k < bricks; k += 1) out.push(`1 ${color} ${x} ${-(k + 1) * 24} 0 0 0 1 0 1 0 -1 0 0 3006.dat`);
    for (let k = 0; k < plates; k += 1) out.push(`1 ${color} ${x} ${-(bricks * 24 + (k + 1) * 8)} 0 0 0 1 0 1 0 -1 0 0 3832.dat`);
  }
  return out.join(NL) + NL;
}

// ---------------------------------------------------------------- rintangan bergerak (bahaya)
// Bagian yang bergerak ditaruh paling akhir di berkas; nomor kepingnya = urutan baris tipe 1.
// `spin` dipakai sistem Putar (mode Keping pilihan); `hazard` = bahaya yang menghancurkan kendaraan.
class Build {
  constructor(name) { this.lines = [`0 ${name}`]; this.n = 0; }
  add(color, x, y, z, part, m = [1, 0, 0, 0, 1, 0, 0, 0, 1]) {
    this.lines.push(`1 ${color} ${x} ${-y} ${z} ${m.join(' ')} ${part}`);
    this.n += 1;
    return this.n - 1;
  }
  get ldr() { return this.lines.join(NL) + NL; }
}
const ROT_X90 = (k) => [k, 0, 0, 0, 0, -k, 0, k, 0];   // sumbu Y part menjadi sumbu Z
const ROT_Y90 = [0, 0, 1, 0, 1, 0, -1, 0, 0];           // sisi panjang dari X ke Z

// Gerigi raksasa berdiri tegak (sumbu mendatar searah Z) di antara dua tiang; tepinya hampir menyentuh jalan.
function sawGear() {
  const b = new Build('Gerigi raksasa');
  const cy = 62;
  const solid = [];
  for (const z of [-120, 120]) for (let k = 0; k < Math.ceil(cy / 24); k += 1) solid.push(b.add(72, 0, (k + 1) * 24, z, '3003.dat'));
  const gear = b.add(14, 0, cy, 0, '3649.dat');
  return { ldr: b.ldr, spin: { mode: 'parts', axis: 'z', speed: 200, parts: [gear], swing: 0, hinge: 'center' }, hazard: { kind: 'gear', kill: true, sound: true, solid } };
}

// Mata kapak berbentuk bulan sabit lebar: sempit di gagang, melebar ke tepi tajam yang melengkung. Disusun dari pelat 2xN
// (lebar 2-10 stud) per lapis. dir = -1 menggantung ke bawah dari y0; dir = 1 menjulang ke atas dari y0.
const BLADE_ROWS = [2, 2, 4, 6, 8, 10, 10, 10, 8, 6];
const BLADE_PART = { 2: '3022.dat', 4: '3020.dat', 6: '3795.dat', 8: '3034.dat', 10: '3832.dat' };
const ROT_Z180 = [-1, 0, 0, 0, -1, 0, 0, 0, 1];
// sideways = true: lebar mata kapak searah Z (untuk ayunan kiri-kanan melintasi jalan, sumbu ayun X).
const ROT_Z180_Y90 = [0, 0, -1, 0, -1, 0, -1, 0, 0];
function blade(b, y0, dir, out, rows = BLADE_ROWS, sideways = false) {
  rows.forEach((w, i) => {
    const edge = i >= rows.length - 2;
    const m = sideways ? (dir < 0 ? ROT_Y90 : ROT_Z180_Y90) : (dir < 0 ? undefined : ROT_Z180);
    out.push(b.add(edge ? 15 : 71, 0, dir < 0 ? y0 - i * 8 : y0 + i * 8, 0, BLADE_PART[w], m));
  });
}

// Kerangka gerbang: dua tiang selebar 260 LDU dengan palang atas. Mengembalikan indeks keping tiang.
function gate(b, H, half = 130) {
  const solid = [];
  for (const z of [-half, half]) for (let k = 0; k < H; k += 1) solid.push(b.add(72, 0, (k + 1) * 24, z, '3003.dat'));
  return solid;
}

// Kapak ayun: kapak besar tergantung dari palang atas dan mengayun kiri-kanan seperti bandul.
function axeSwing() {
  const b = new Build('Kapak ayun');
  const H = 9;
  const solid = gate(b, H, 200);                                // gerbang lebar: kapak mengayun melintang jalan
  for (const z of [-200, 0, 200]) b.add(72, 0, (H + 1) * 24, z, '3006.dat', ROT_Y90);
  const moving = [];
  const top = H * 24;
  for (let k = 0; k < 5; k += 1) moving.push(b.add(6, 0, top - k * 24, 0, '3062b.dat'));
  blade(b, top - 5 * 24, -1, moving, [2, 2, 4, 6, 8, 8, 8, 8, 6, 4], true);
  return { ldr: b.ldr, spin: { mode: 'parts', axis: 'x', speed: 150, parts: moving, swing: 35, hinge: 'top' }, hazard: { kind: 'axe', kill: true, sound: true, solid } };
}

// Kapak berputar: gagang panjang dengan kapak di kedua ujung berputar penuh seperti baling-baling di antara dua tiang.
function axeSpin() {
  const b = new Build('Kapak berputar');
  const H = 7;
  const solid = gate(b, H);
  const P = 140;                                               // tinggi poros putar
  b.add(72, 0, P + 12, 0, '3006.dat', ROT_Y90);               // poros penahan di tengah (diam)
  const moving = [];
  for (let k = 0; k < 2; k += 1) moving.push(b.add(6, 0, P - k * 24, 0, '3062b.dat'));        // gagang bawah
  for (let k = 0; k < 2; k += 1) moving.push(b.add(6, 0, P + 48 - k * 24, 0, '3062b.dat'));   // gagang atas
  blade(b, P - 48, -1, moving);
  blade(b, P + 48, 1, moving);
  return { ldr: b.ldr, spin: { mode: 'parts', axis: 'z', speed: 140, parts: moving, swing: 0, hinge: 'center' }, hazard: { kind: 'axe', kill: true, sound: true, solid } };
}

// Penggiling: tabung bergigi (stud) berputar di antara dua dinding bata.
function grinder() {
  const b = new Build('Penggiling daging');
  const k = 2.5; const cy = 56; const N = 6; const pz = 24 * k;
  const solid = [];
  for (const z of [-(N * pz) / 2 - 30, (N * pz) / 2 + 30]) for (let r = 0; r < 5; r += 1) solid.push(b.add(72, 0, (r + 1) * 24, z, '3006.dat'));
  const moving = [];
  for (let i = 0; i < N; i += 1) moving.push(b.add(4, 0, cy, (i - (N - 1) / 2) * pz, '3941.dat', ROT_X90(k)));
  return { ldr: b.ldr, spin: { mode: 'parts', axis: 'z', speed: -300, parts: moving, swing: 0, hinge: 'center' }, hazard: { kind: 'grinder', kill: true, sound: true, solid } };
}

// ---------------------------------------------------------------- zona (gerbang warna, lava, cuci mobil, meteor)
// `zone` dibaca scene.js saat Main: kind 'color' | 'lava' | 'wash' | 'meteor'. `trigger` = setengah ukuran area pemicu di
// tengah model (LDU, sebelum skala); `solid` = nomor keping yang menahan (tiang, batu); `glow` = keping yang berpendar.
const GATE_COLORS = {
  merah: ['Merah', 4, '#d01012'], biru: ['Biru', 1, '#0d5cc8'], hijau: ['Hijau', 2, '#12a14b'], kuning: ['Kuning', 14, '#f7d117'],
  oranye: ['Oranye', 25, '#f08a18'], ungu: ['Ungu', 22, '#8e3fb5'], pink: ['Pink', 13, '#ff7fbf'], putih: ['Putih', 15, '#f2f3f2'],
};
function colorGate(label, ldrColor, hex) {
  const b = new Build(`Gerbang ${label}`);
  const half = 180; const H = 8;
  const solid = [];
  for (const z of [-half, half]) for (let k = 0; k < H; k += 1) solid.push(b.add(ldrColor, 0, (k + 1) * 24, z, '3003.dat'));
  for (const z of [-100, 100]) b.add(ldrColor, 0, (H + 1) * 24, z, '3006.dat', ROT_Y90);
  for (const z of [-60, 0, 60]) b.add(15, 0, (H + 2) * 24, z, '3003.dat');       // papan putih di atas palang
  return { ldr: b.ldr, zone: { kind: 'color', color: hex, solid, trigger: { hx: 40, hz: half - 20 } } };
}

// Kolam lava: pelat jingga/merah/kuning yang berpendar, dikelilingi batu hitam simetris.
function lava() {
  const b = new Build('Lava gunung berapi');
  const cols = [25, 4, 14, 25, 25, 4, 25, 14, 4, 25];
  const glow = [];
  let i = 0;
  for (const x of [-100, 100]) for (let iz = -2; iz <= 2; iz += 1) glow.push(b.add(cols[i++ % cols.length], x, 8, iz * 80, '3030.dat'));
  const solid = [];
  // Batu hanya di empat sudut (dicerminkan) supaya setiap sisi tengah tetap terbuka untuk masuk dan pusat model di tengah.
  const rocks = [[230, 230, 3], [230, 170, 2], [170, 230, 2]];
  for (const [x, z, h] of rocks) {
    for (const [sx, sz] of [[1, 1], [-1, 1], [1, -1], [-1, -1]]) {
      for (let k = 0; k < h; k += 1) solid.push(b.add((sx * sz > 0) ? 72 : 0, sx * x, (k + 1) * 24, sz * z, '3003.dat'));
    }
  }
  return { ldr: b.ldr, zone: { kind: 'lava', color: '#161616', solid, glow, trigger: { hx: 175, hz: 195 } } };
}

// Gerbang cuci mobil: gerbang biru-putih dengan sikat gulung berputar di bawah palang.
function washGate() {
  const b = new Build('Gerbang cuci mobil');
  const half = 180; const H = 8;
  const solid = [];
  for (const z of [-half, half]) for (let k = 0; k < H; k += 1) solid.push(b.add(k % 2 ? 15 : 1, 0, (k + 1) * 24, z, '3003.dat'));
  for (const z of [-100, 100]) b.add(1, 0, (H + 1) * 24, z, '3006.dat', ROT_Y90);
  const k = 1.5; const pz = 24 * k; const N = 9;
  const moving = [];
  for (let n = 0; n < N; n += 1) moving.push(b.add(n % 2 ? 15 : 7, 0, 150, (n - (N - 1) / 2) * pz, '3941.dat', ROT_X90(k)));
  return {
    ldr: b.ldr,
    spin: { mode: 'parts', axis: 'z', speed: 420, parts: moving, swing: 0, hinge: 'center' },
    zone: { kind: 'wash', solid, trigger: { hx: 40, hz: half - 20 } },
  };
}

// Target meteor: cincin ubin bulat gosong; meteor jatuh tepat di tengahnya, berulang, saat Main.
function craterMark() {
  const b = new Build('Target meteor');
  const glow = [];
  glow.push(b.add(4, 0, 8, 0, '4150.dat'));
  for (let n = 0; n < 6; n += 1) { const a = (n / 6) * Math.PI * 2; glow.push(b.add(25, Math.round(Math.cos(a) * 46), 8, Math.round(Math.sin(a) * 46), '4150.dat')); }
  for (let n = 0; n < 12; n += 1) { const a = (n / 12) * Math.PI * 2 + 0.2; b.add(n % 2 ? 72 : 0, Math.round(Math.cos(a) * 92), 8, Math.round(Math.sin(a) * 92), '4150.dat'); }
  return { ldr: b.ldr, zone: { kind: 'meteor', interval: 6, radius: 320, size: 60, glow, trigger: { hx: 100, hz: 100 } } };
}

const SAW = sawGear(); const AXE = axeSwing(); const AXE_SPIN = axeSpin(); const GRIND = grinder();

const GATES = Object.fromEntries(Object.entries(GATE_COLORS).map(([k, [label, code, hex]]) => {
  const g = colorGate(label, code, hex);
  return [`gate_${k}`, { label: `Gerbang ${label}`, ldr: g.ldr, zone: g.zone, scale: 2 }];
}));
const LAVA = lava(); const WASH = washGate(); const CRATER = craterMark();

export const OBSTACLES = {
  ...GATES,
  lava: { label: 'Lava gunung berapi', ldr: LAVA.ldr, zone: LAVA.zone, scale: 1.5 },
  wash: { label: 'Gerbang cuci mobil', ldr: WASH.ldr, zone: WASH.zone, spin: WASH.spin, scale: 2 },
  meteor: { label: 'Meteor jatuh', ldr: CRATER.ldr, zone: CRATER.zone, scale: 1.5 },
  saw: { label: 'Gerigi raksasa', ldr: SAW.ldr, spin: SAW.spin, hazard: SAW.hazard, scale: 2 },
  axe: { label: 'Kapak ayun', ldr: AXE.ldr, spin: AXE.spin, hazard: AXE.hazard, scale: 2 },
  axespin: { label: 'Kapak berputar', ldr: AXE_SPIN.ldr, spin: AXE_SPIN.spin, hazard: AXE_SPIN.hazard, scale: 2 },
  grinder: { label: 'Penggiling daging', ldr: GRIND.ldr, spin: GRIND.spin, hazard: GRIND.hazard, scale: 1.5 },
  barrier: { label: 'Barikade', ldr: barrier() },
  cones: { label: 'Kerucut lalu lintas', ldr: cones() },
  wall: { label: 'Tembok bata', ldr: wall() },
  crates: { label: 'Tumpukan peti', ldr: crates() },
  tyres: { label: 'Tumpukan ban', ldr: tyres() },
  bar: { label: 'Palang jalan', ldr: bar() },
  ramp: { label: 'Ramp landai', ldr: steps('Ramp landai', 14, 8, 14), ramp: true },
  jump: { label: 'Ramp lompat', ldr: steps('Ramp lompat', 10, 16, 25), ramp: true },
};
