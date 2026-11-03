// Tabrakan "tidak bisa tembus" (docs/GAME_MODE_DESIGN.md §13): kotak berorientasi (OBB) di
// bidang tanah, tanpa fisika dan tanpa efek hancur. Actor yang bergerak didorong keluar dari
// kotak lain sepanjang arah tumpang tindih terpendek, sehingga ia menyusuri tepi, bukan macet.

import * as THREE from 'three';

const SHRINK = 0.92;        // kotak sedikit lebih kecil dari model: tepi yang menjorok tidak menahan
const FLAT_HEIGHT = 40;     // di bawah ini (kurang dari ±1 brick) dianggap pelat/jalan: tembus

/** @returns {boolean} true bila actor menahan actor lain. */
export function isSolid(actor) {
  if (actor.collide === 'solid') return true;
  if (actor.collide === 'ghost') return false;
  return actor.size.y * actor.root.scale.x >= FLAT_HEIGHT;
}

/** Kotak tanah actor di dunia: pusat, dua sumbu satuan, dan setengah ukuran. */
export function obbOf(actor) {
  const { root, pivot, size } = actor;
  const s = root.scale.x;
  const th = root.rotation.y;
  const c = Math.cos(th);
  const sn = Math.sin(th);
  // Sumbu x lokal (c, -sn) dan z lokal (sn, c) setelah diputar sebesar th mengelilingi Y.
  const ox = -(pivot ? pivot.x : 0) * s;
  const oz = -(pivot ? pivot.z : 0) * s;
  return {
    cx: root.position.x + ox * c + oz * sn,
    cz: root.position.z - ox * sn + oz * c,
    ux: c, uz: -sn,
    vx: sn, vz: c,
    hx: (size.x * s * SHRINK) / 2,
    hz: (size.z * s * SHRINK) / 2,
  };
}

// ---------------------------------------------------------------- kotak tabrakan berbentuk denah (L, U, dst.)
// Bangunan yang denahnya bukan persegi panjang (mis. Cafe Corner) dipecah jadi beberapa persegi panjang dari jejak
// keping-kepingnya, supaya bagian kosong di sudut tidak menahan kendaraan. Kendaraan tetap satu kotak.
const CELL = 20;                 // LDU, resolusi jejak
const HULL_MARGIN = 3;           // tiap kotak dikecilkan sedikit di semua sisi (setara SHRINK)
const MIN_PART_TOP = FLAT_HEIGHT; // keping yang puncaknya di bawah ini (plat jalan/alas) tidak menahan
const MAX_BOXES = 60;
const RECT_COVERAGE = 0.88;      // bila jejak mengisi sebagian besar kotak pembatas, cukup satu persegi panjang

/**
 * Menghitung kotak denah actor dalam bingkai model (pusat alas = 0,0). Hasil disimpan di `actor.hull`:
 * 'rect' (pakai satu kotak) atau daftar { x, z, hx, hz }. Dipanggil sebelum model digabung (Play) karena
 * keping yang digabung disembunyikan.
 */
export function ensureHull(actor) {
  if (actor.hull !== undefined) return actor.hull;
  if (actor.kind === 'vehicle' || !isSolid(actor)) { actor.hull = 'rect'; return actor.hull; }
  const { root, model } = actor;
  const saved = { p: root.position.clone(), q: root.quaternion.clone(), s: root.scale.clone() };
  root.position.set(0, 0, 0); root.quaternion.identity(); root.scale.set(1, 1, 1);
  root.updateMatrixWorld(true);
  const mx = model.position.x;
  const mz = model.position.z;
  const rects = [];
  const box = new THREE.Box3();
  try {
    const solidList = (actor.hazard && actor.hazard.solid) || (actor.zone && actor.zone.solid) || null;
  actor.parts.forEach((part, idx) => {
      // Bahaya bergerak: hanya keping `hazard.solid` (tiang/dinding) yang menahan; bagian bergerak dan palang atas tidak.
      if (solidList && !solidList.includes(idx)) return;
      for (let n = part; n && n !== root; n = n.parent) if (!n.visible) return;
      box.setFromObject(part);
      if (box.isEmpty() || box.max.y < (solidList ? 0 : MIN_PART_TOP)) return;
      rects.push([box.min.x - mx, box.min.z - mz, box.max.x - mx, box.max.z - mz]);
    });
  } finally {
    root.position.copy(saved.p); root.quaternion.copy(saved.q); root.scale.copy(saved.s);
    root.updateMatrixWorld(true);
  }
  actor.hull = rects.length ? hullFromRects(rects, actor.size) : 'rect';
  return actor.hull;
}

function hullFromRects(rects, size) {
  let x0 = Infinity; let z0 = Infinity; let x1 = -Infinity; let z1 = -Infinity;
  rects.forEach(([a, b, c, d]) => { x0 = Math.min(x0, a); z0 = Math.min(z0, b); x1 = Math.max(x1, c); z1 = Math.max(z1, d); });
  for (let cell = CELL; cell <= CELL * 8; cell *= 2) {
    const nx = Math.max(1, Math.ceil((x1 - x0) / cell));
    const nz = Math.max(1, Math.ceil((z1 - z0) / cell));
    const grid = Array.from({ length: nz }, () => new Uint8Array(nx));
    rects.forEach(([a, b, c, d]) => {
      // sel terisi bila tumpang tindih sedikitnya 4 LDU di kedua sumbu (tepi yang hanya bersentuhan tidak dihitung)
      const i0 = Math.max(0, Math.floor((a + 4 - x0) / cell));
      const i1 = Math.min(nx - 1, Math.floor((c - 4 - x0) / cell));
      const j0 = Math.max(0, Math.floor((b + 4 - z0) / cell));
      const j1 = Math.min(nz - 1, Math.floor((d - 4 - z0) / cell));
      for (let j = j0; j <= j1; j += 1) for (let i = i0; i <= i1; i += 1) grid[j][i] = 1;
    });
    // gabungkan: deretan sel per baris, lalu baris berurutan dengan deretan sama menjadi satu persegi panjang
    const open = new Map();
    const boxes = [];
    const flush = (key, o) => { boxes.push(o); open.delete(key); };
    for (let j = 0; j <= nz; j += 1) {
      const runs = [];
      if (j < nz) {
        let i = 0;
        while (i < nx) {
          if (!grid[j][i]) { i += 1; continue; }
          let k = i;
          while (k < nx && grid[j][k]) k += 1;
          runs.push([i, k]);
          i = k;
        }
      }
      const keys = new Set(runs.map(([a, b]) => `${a}:${b}`));
      [...open.keys()].forEach((key) => { if (!keys.has(key)) flush(key, open.get(key)); });
      runs.forEach(([a, b]) => {
        const key = `${a}:${b}`;
        if (open.has(key)) open.get(key).j1 = j; else open.set(key, { i0: a, i1: b, j0: j, j1: j });
      });
    }
    if (boxes.length > MAX_BOXES && cell < CELL * 8) continue;
    const area = boxes.reduce((s, o) => s + (o.i1 - o.i0) * (o.j1 - o.j0 + 1) * cell * cell, 0);
    if (area / Math.max(size.x * size.z, 1) > RECT_COVERAGE) return 'rect';
    return boxes.map((o) => {
      const bx0 = x0 + o.i0 * cell; const bx1 = x0 + o.i1 * cell;
      const bz0 = z0 + o.j0 * cell; const bz1 = z0 + (o.j1 + 1) * cell;
      return { x: (bx0 + bx1) / 2, z: (bz0 + bz1) / 2, hx: Math.max(2, (bx1 - bx0) / 2 - HULL_MARGIN), hz: Math.max(2, (bz1 - bz0) / 2 - HULL_MARGIN) };
    });
  }
  return 'rect';
}

/** Daftar kotak tanah actor di dunia: satu kotak, atau beberapa bila denahnya bukan persegi panjang. */
export function obbsOf(actor) {
  const h = actor.hull;
  if (!h || h === 'rect') return [obbOf(actor)];
  const { root, pivot } = actor;
  const s = root.scale.x;
  const th = root.rotation.y;
  const c = Math.cos(th);
  const sn = Math.sin(th);
  return h.map((b) => {
    const lx = (b.x - (pivot ? pivot.x : 0)) * s;
    const lz = (b.z - (pivot ? pivot.z : 0)) * s;
    return {
      cx: root.position.x + lx * c + lz * sn,
      cz: root.position.z - lx * sn + lz * c,
      ux: c, uz: -sn, vx: sn, vz: c,
      hx: b.hx * s, hz: b.hz * s,
    };
  });
}

// Jari-jari proyeksi kotak pada sumbu (ax, az).
const radius = (b, ax, az) => b.hx * Math.abs(b.ux * ax + b.uz * az) + b.hz * Math.abs(b.vx * ax + b.vz * az);

/**
 * Tumpang tindih dua kotak (SAT). Mengembalikan null bila tidak bersentuhan; selain itu
 * arah dorong satuan (nx, nz) yang menjauhkan `a` dari `b`, dan kedalamannya.
 */
export function overlap(a, b) {
  const axes = [[a.ux, a.uz], [a.vx, a.vz], [b.ux, b.uz], [b.vx, b.vz]];
  const dx = a.cx - b.cx;
  const dz = a.cz - b.cz;
  let best = null;
  for (const [ax, az] of axes) {
    const d = dx * ax + dz * az;
    const depth = radius(a, ax, az) + radius(b, ax, az) - Math.abs(d);
    if (depth <= 0) return null;
    if (!best || depth < best.depth) best = { nx: d >= 0 ? ax : -ax, nz: d >= 0 ? az : -az, depth };
  }
  return best;
}

/**
 * Mendorong `actor` keluar dari semua actor padat lain. `maxPush` membatasi dorongan per
 * panggilan, supaya dua model yang sejak awal bertumpuk tidak membuat kendaraan melompat.
 * @returns {{nx:number,nz:number}|null} normal tumbukan terakhir (menjauh dari penghalang)
 */
export function resolve(actor, others, maxPush = Infinity) {
  let hit = null;
  for (let pass = 0; pass < 3; pass += 1) {
    let any = false;
    const me = obbOf(actor);
    for (const other of others) {
      if (other === actor || !isSolid(other)) continue;
      let m = null;
      for (const ob of obbsOf(other)) {
        const mm = overlap(me, ob);
        if (mm && (!m || mm.depth > m.depth)) m = mm;
      }
      if (!m) continue;
      const push = Math.min(m.depth, maxPush);
      actor.root.position.x += m.nx * push;
      actor.root.position.z += m.nz * push;
      hit = { nx: m.nx, nz: m.nz };
      any = true;
      break; // kotak berubah: hitung ulang dari awal
    }
    if (!any) break;
  }
  return hit;
}

/**
 * Titik tabrak pertama garis `from`->`to` (3D) dengan actor padat selain `ignore`,
 * sebagai pecahan 0..1 sepanjang garis (1 = bebas). Dipakai kamera supaya tidak masuk
 * ke dalam bangunan. Kotaknya 2D di tanah; actor yang lebih rendah dari garis diabaikan.
 */
export function clipSegment(from, to, actors, ignore) {
  let best = 1;
  for (const a of actors) {
    if (a === ignore || !isSolid(a)) continue;
    const top = a.size.y * a.root.scale.x;
    for (const o of obbsOf(a)) {
    // Ke ruang lokal kotak: (u, v) = proyeksi pada sumbu x dan z lokal.
    const toLocal = (p) => [(p.x - o.cx) * o.ux + (p.z - o.cz) * o.uz, (p.x - o.cx) * o.vx + (p.z - o.cz) * o.vz];
    const [x0, z0] = toLocal(from);
    const [x1, z1] = toLocal(to);
    let t0 = 0;
    let t1 = 1;
    let ok = true;
    for (const [p0, d, h] of [[x0, x1 - x0, o.hx], [z0, z1 - z0, o.hz]]) {
      if (Math.abs(d) < 1e-9) { if (Math.abs(p0) > h) ok = false; continue; }
      let ta = (-h - p0) / d;
      let tb = (h - p0) / d;
      if (ta > tb) [ta, tb] = [tb, ta];
      t0 = Math.max(t0, ta);
      t1 = Math.min(t1, tb);
      if (t0 > t1) ok = false;
    }
    if (!ok || t0 >= best) continue;
    // Garis harus masih di bawah atap pada titik masuk.
    const y = from.y + (to.y - from.y) * t0;
    if (y > top) continue;
    best = t0;
    }
  }
  return best;
}
