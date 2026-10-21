// Setup kendaraan untuk scene: mengenali roda, arah depan, dan memutarnya.
//
// Logikanya diturunkan dari mode gerak di app.js (collectDriveWheels / stepDrive), tetapi
// bekerja pada satu actor dan tidak bergantung pada variabel global halaman lain. Yang
// berbeda: poros roda dibaca dari bentuknya saja (graf sambungan part milik viewer tidak ada
// di sini), dan roda dikenali dari katalog part (kategori "wheel"), bukan dari bentuk.
import * as THREE from 'three';

export const isPartNode = (n) => !!n.userData && (n.userData.type === 'Part' || n.userData.type === 'Unofficial_Part');

/** Semua node part (keping) dalam urutan penelusuran tetap, tanpa masuk ke dalam part. */
export function listParts(model) {
  const out = [];
  const walk = (n) => {
    if (isPartNode(n)) { out.push(n); return; }
    n.children.forEach(walk);
  };
  walk(model);
  return out;
}

let wheelIds = null;
let windscreenIds = new Set();
let capeIds = new Set();
const partDescs = new Map();   // id berkas (huruf kecil) -> deskripsi katalog
export async function loadWheelIds() {
  if (wheelIds) return wheelIds;
  try {
    const data = await (await fetch('data/partsCatalog.json')).json();
    wheelIds = new Set((data.parts || []).filter((p) => p.category === 'wheel').map((p) => p.id.toLowerCase()));
    // Kaca depan (windscreen) menunjukkan ujung depan kendaraan; dipakai deteksi arah otomatis.
    (data.parts || []).forEach((p) => partDescs.set(p.id.toLowerCase(), p.desc || ''));
    capeIds = new Set((data.parts || []).filter((p) => /(?:^|[^a-z])(?:cape|cloak)(?:[^a-z]|$)/i.test(p.desc || '') && !/figure friends/i.test(p.desc || '')).map((p) => p.id.toLowerCase()));
    windscreenIds = new Set((data.parts || []).filter((p) => /wind(screen|shield)/i.test(p.desc || '')).map((p) => p.id.toLowerCase()));
  } catch {
    wheelIds = new Set();
  }
  return wheelIds;
}
const isWheelName = (name) => !!wheelIds && wheelIds.has(String(name || '').toLowerCase());

/** Deskripsi katalog sebuah keping (kosong bila tidak ada), mis. untuk mengenali senjata. */
export const partDescOf = (part) => partDescs.get(String(part.userData.fileName || '').toLowerCase()) || '';

/** Apakah keping ini jubah (cape/cloak) menurut katalog part? */
export const isCapePartNode = (part) => {
  const n = String(part.userData.fileName || '').toLowerCase();
  return capeIds.has(n) || /^(4524|522)\.dat$/.test(n);
};

/** Apakah keping ini bagian roda menurut katalog part (kategori wheel)? */
export const isWheelPartNode = (part) => isWheelName(part.userData.fileName);

/**
 * Apakah actor ini tampak seperti kendaraan beroda? Sedikitnya 3 roda (kategori "wheel" di katalog) yang menapak di dasar
 * model dan tersebar sepanjang sedikitnya 40% panjangnya; model sangat besar (gedung) dikecualikan. Dipakai untuk
 * menjadikan mobil/truk kendaraan secara otomatis tanpa pengguna mengatur satu per satu.
 */
export function looksLikeVehicle(actor) {
  if (!wheelIds || !wheelIds.size || !actor.parts.length) return false;
  return inModelFrame(actor, () => {
    const box = new THREE.Box3();
    actor.parts.forEach((p) => box.union(new THREE.Box3().setFromObject(p)));
    const size = box.getSize(new THREE.Vector3());
    const len = Math.max(size.x, size.z);
    if (len > 1600 || len < 60) return false;
    const centres = [];
    actor.parts.forEach((p) => {
      if (!isWheelName(p.userData.fileName)) return;
      const b = new THREE.Box3().setFromObject(p);
      const h = b.max.y - b.min.y;
      if (h < 8 || b.min.y > box.min.y + h * 0.5 + 4) return;
      const c = b.getCenter(new THREE.Vector3());
      if (!centres.some((o) => o.distanceTo(c) < 6)) centres.push(c);
    });
    if (centres.length < 3) return false;
    const span = (k) => Math.max(...centres.map((c) => c[k])) - Math.min(...centres.map((c) => c[k]));
    return Math.max(span('x'), span('z')) >= len * 0.4;
  });
}

const FORWARD_VECTORS = {
  '+x': [1, 0, 0], '-x': [-1, 0, 0], '+z': [0, 0, 1], '-z': [0, 0, -1],
};
const CONCENTRIC_TOL = 4;      // LDU antara pusat dua roda yang dianggap satu poros
const ROUND_LIMIT = 0.15;      // di atas ini bukan roda yang menggelinding
const STEER_FRACTION = 0.1;    // roda lebih jauh dari ini (x panjang) ke depan ikut berbelok

// Menghitung dalam ruang "holder" actor: root dan geseran pivot dilepas sementara, supaya
// kotak-kotaknya tidak ikut posisi/putaran/skala actor di scene.
function inModelFrame(actor, fn) {
  const { root, model } = actor;
  const saved = {
    p: root.position.clone(), q: root.quaternion.clone(), s: root.scale.clone(), m: model.position.clone(),
  };
  root.position.set(0, 0, 0); root.quaternion.identity(); root.scale.set(1, 1, 1); model.position.set(0, 0, 0);
  root.updateMatrixWorld(true);
  try { return fn(); } finally {
    root.position.copy(saved.p); root.quaternion.copy(saved.q); root.scale.copy(saved.s); model.position.copy(saved.m);
    root.updateMatrixWorld(true);
  }
}

// Tebakan arah depan tanpa pilihan pengguna. Sumbu: poros panjang pusat roda yang menapak tanah (lebih tepat daripada
// kotak model, yang menyesatkan pada kendaraan berbentuk L atau berbagai aksesori); bila roda kurang dari 3, sumbu
// terpanjang kotak. Tanda: ke arah kaca depan (windscreen) dari pusat; tanpa kaca depan tetap positif.
// Arah depan dari petunjuk di model, berurutan dari yang paling dapat dipercaya. Mengembalikan +1 (searah `along`),
// -1 (berlawanan), atau 0 (tidak ada petunjuk):
//  1. lampu belakang merah bening -> ujung belakang; lampu depan bening/putih/kuning -> ujung depan
//  2. setir -> lebih dekat ke depan
//  3. kaca depan -> ujung depan (kaca belakang juga sering berupa "windscreen", jadi ini petunjuk terlemah)
function frontCue(parts, centre, along, size) {
  const len = Math.abs(along.x) * size.x + Math.abs(along.z) * size.z;
  const proj = (p) => {
    const c = new THREE.Box3().setFromObject(p).getCenter(new THREE.Vector3());
    return (c.x - centre.x) * along.x + (c.z - centre.z) * along.z;
  };
  const mean = (list) => list.reduce((a, p) => a + proj(p), 0) / list.length;
  const clearEnough = (off) => Math.abs(off) > len * 0.08;
  const red = [];
  const white = [];
  parts.forEach((p) => {
    const b = new THREE.Box3().setFromObject(p);
    const s = b.getSize(new THREE.Vector3());
    if (Math.max(s.x, s.y, s.z) > 48) return;            // lampu itu kecil; kaca/panel bening besar bukan lampu
    let col = null;
    p.traverse((o) => { if (!col && o.isMesh && o.material && !Array.isArray(o.material) && o.material.transparent) col = o.material.color; });
    if (!col) return;
    const c = col.clone().convertLinearToSRGB();
    if (c.r > 0.55 && c.g < 0.35 && c.b < 0.35) red.push(p);
    else if (c.r > 0.75 && c.g > 0.65 && (c.b > 0.7 || c.b < 0.45)) white.push(p);
  });
  if (red.length && white.length) {
    const off = mean(white) - mean(red);
    if (clearEnough(off)) return off > 0 ? 1 : -1;
  }
  if (red.length) { const off = mean(red); if (clearEnough(off)) return off > 0 ? -1 : 1; }
  const steer = parts.filter((p) => /steering/i.test(partDescs.get(String(p.userData.fileName || '').toLowerCase()) || ''));
  if (steer.length) { const off = mean(steer); if (Math.abs(off) > len * 0.03) return off > 0 ? 1 : -1; }
  const glass = parts.filter((p) => windscreenIds.has(String(p.userData.fileName || '').toLowerCase()));
  if (glass.length) { const off = mean(glass); if (Math.abs(off) > len * 0.03) return off > 0 ? 1 : -1; }
  return 0;
}

function guessForward(parts, box, centre, size) {
  // Rata-rata poros roda yang menapak (searah satu sama lain); depan = tegak lurus poros di bidang tanah.
  const axles = [];
  parts.forEach((p) => {
    if (!isWheelName(p.userData.fileName)) return;
    const b = new THREE.Box3().setFromObject(p);
    const h = b.max.y - b.min.y;
    if (b.min.y > box.min.y + h * 0.35 + 1) return;
    const ax = wheelAxle(p);
    if (!ax || ax.roundness > ROUND_LIMIT || Math.abs(ax.axisWorld.y) > 0.5) return;
    axles.push(ax.axisWorld);
  });
  let along = null;
  if (axles.length >= 2) {
    const ref = axles[0];
    const sum = new THREE.Vector3();
    axles.forEach((a) => sum.addScaledVector(a, a.dot(ref) >= 0 ? 1 : -1));
    sum.y = 0;
    if (sum.lengthSq() > 1e-6) {
      sum.normalize();
      along = new THREE.Vector3(-sum.z, 0, sum.x);
      // hampir sejajar sumbu: luruskan (hindari kemiringan semu akibat pembulatan)
      const ang = Math.atan2(along.x, along.z);
      const snap = Math.round(ang / (Math.PI / 2)) * (Math.PI / 2);
      if (Math.abs(ang - snap) < 0.05) along.set(Math.round(Math.sin(snap)), 0, Math.round(Math.cos(snap)));
    }
  }
  if (along) {
    // Bentuk baku: komponen terbesar positif (sama dengan aturan lama +X/+Z). Lalu dibalik ke arah kaca depan bila ada.
    if ((Math.abs(along.x) >= Math.abs(along.z) ? along.x : along.z) < 0) along.negate();
    if (frontCue(parts, centre, along, size) < 0) along.negate();
    return along;
  }
  const centres = [];
  parts.forEach((p) => {
    if (!isWheelName(p.userData.fileName)) return;
    const b = new THREE.Box3().setFromObject(p);
    const h = b.max.y - b.min.y;
    if (b.min.y > box.min.y + h * 0.35 + 1) return;       // bukan roda yang menapak
    const c = b.getCenter(new THREE.Vector3());
    if (!centres.some((o) => o.distanceTo(c) < 6)) centres.push(c);
  });
  let alongX = size.x >= size.z;
  if (centres.length >= 3) {
    const span = (k) => Math.max(...centres.map((c) => c[k])) - Math.min(...centres.map((c) => c[k]));
    const sx = span('x');
    const sz = span('z');
    if (sx > sz * 1.1) alongX = true; else if (sz > sx * 1.1) alongX = false;
  }
  const base = new THREE.Vector3(alongX ? 1 : 0, 0, alongX ? 0 : 1);
  if (frontCue(parts, centre, base, size) < 0) base.negate();
  return base;
}

function context(parts, choice) {
  const box = new THREE.Box3();
  parts.forEach((p) => box.union(new THREE.Box3().setFromObject(p)));
  const centre = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const chosen = FORWARD_VECTORS[choice];
  let forward = chosen ? new THREE.Vector3(...chosen) : guessForward(parts, box, centre, size);
  if (choice === 'auto-r') forward = forward.clone().negate();
  const forwardIsX = Math.abs(forward.x) > Math.abs(forward.z);
  const sign = (forwardIsX ? forward.x : forward.z) >= 0 ? 1 : -1;
  return { centre, size, forward, forwardIsX, sign, minY: box.min.y };
}

function steersAt(centreWorld, ctx) {
  const f = ctx.forward;
  const along = (centreWorld.x - ctx.centre.x) * f.x + (centreWorld.z - ctx.centre.z) * f.z;
  const extent = Math.abs(f.x) * ctx.size.x + Math.abs(f.z) * ctx.size.z;
  return along > extent * STEER_FRACTION;
}

// Kotak sebuah keping di ruang lokalnya sendiri. Keping LDraw digambar sejajar sumbunya sendiri, jadi poros roda ada
// di salah satu sumbu lokal; kotak dunia (sejajar sumbu dunia) menyesatkan bila model atau keping diputar miring.
function localBox(part) {
  part.updateWorldMatrix(true, true);
  const inv = new THREE.Matrix4().copy(part.matrixWorld).invert();
  const box = new THREE.Box3();
  const tmp = new THREE.Box3();
  const m = new THREE.Matrix4();
  part.traverse((o) => {
    if (!(o.isMesh || o.isLineSegments) || !o.geometry || o.userData.isDecal) return;
    if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
    tmp.copy(o.geometry.boundingBox).applyMatrix4(m.multiplyMatrices(inv, o.matrixWorld));
    box.union(tmp);
  });
  return box;
}

/** Poros sebuah keping roda di dunia (vektor satuan), jari-jari, kebulatan, dan pusat hub di dunia. */
export function wheelAxle(part) {
  const lb = localBox(part);
  if (lb.isEmpty()) return null;
  const s = lb.getSize(new THREE.Vector3());
  const dims = [s.x, s.y, s.z];
  let bestAxis = 0;
  let bestRoundness = Infinity;
  for (let i = 0; i < 3; i += 1) {
    const a = dims[(i + 1) % 3];
    const b = dims[(i + 2) % 3];
    const roundness = Math.abs(a - b) / Math.max(a, b, 1e-6);
    if (roundness < bestRoundness) { bestRoundness = roundness; bestAxis = i; }
  }
  const local = new THREE.Vector3(bestAxis === 0 ? 1 : 0, bestAxis === 1 ? 1 : 0, bestAxis === 2 ? 1 : 0);
  const axisWorld = local.transformDirection(part.matrixWorld).normalize();
  const across = dims.filter((_, i) => i !== bestAxis);
  const centreWorld = lb.getCenter(new THREE.Vector3()).applyMatrix4(part.matrixWorld);
  return { axisWorld, radius: Math.max(...across, 1) / 2, roundness: bestRoundness, centreWorld };
}

// Satu roda: poros (sumbu yang paling bulat), jari-jari, dan pusat hub. Bagian ini diambil
// dari viewer: part berputar mengelilingi porosnya LEWAT PUSAT HUB, bukan titik asal part,
// karena asal part LDraw bisa di mana saja.
function measureWheel(part, idx, ctx, { force }) {
  const box = new THREE.Box3().setFromObject(part);
  if (box.isEmpty()) return null;
  const ax = wheelAxle(part);
  if (!ax) return null;
  const bestRoundness = ax.roundness;
  if (!force && bestRoundness > ROUND_LIMIT) return null;
  const axisWorld = ax.axisWorld;
  part.parent.updateWorldMatrix(true, false);
  const invParent = new THREE.Matrix4().copy(part.parent.matrixWorld).invert();
  const centreWorld = ax.centreWorld;
  // Arah putar yang membuat roda menggelinding SEARAH depan: titik sentuh tanah harus
  // bergerak berlawanan dengan arah jalan; tanda (poros x atas) . depan menentukannya.
  // Contoh: poros +X, depan +Z -> x x y = +Z -> putaran positif memajukan bagian atas roda.
  const dir = Math.sign(axisWorld.clone().cross(new THREE.Vector3(0, 1, 0)).dot(ctx.forward)) || 1;
  return {
    dir,
    upLocal: new THREE.Vector3(0, 1, 0).transformDirection(invParent).normalize(),
    idx,
    part,
    axisLocal: axisWorld.clone().transformDirection(invParent).normalize(),
    radius: ax.radius,
    steers: steersAt(centreWorld, ctx),
    restQuat: part.quaternion.clone(),
    restPos: part.position.clone(),
    centreWorld,
    bottom: box.min.y,
    centreLocal: centreWorld.clone().applyMatrix4(invParent),
    roundness: bestRoundness,
    spin: 0,
  };
}

// Pelek di dalam ban adalah satu roda, bukan dua: poros dan jari-jarinya diambil dari anggota
// terluar (yang menyentuh tanah) supaya keduanya berputar serempak.
function groupConcentric(wheels) {
  wheels.forEach((w) => {
    let leader = w;
    wheels.forEach((o) => {
      if (o === w || o.centreWorld.distanceTo(w.centreWorld) > CONCENTRIC_TOL) return;
      if (o.radius > leader.radius + 1e-6
        || (Math.abs(o.radius - leader.radius) <= 1e-6 && o.roundness < leader.roundness)) leader = o;
    });
    if (leader === w) return;
    w.axisLocal = leader.axisLocal.clone();
    w.radius = leader.radius;
  });
}

/** Mengembalikan semua roda ke pose diam. */
export function resetPose(vehicle) {
  vehicle.wheels.forEach((w) => {
    w.part.quaternion.copy(w.restQuat);
    w.part.position.copy(w.restPos);
    w.spin = 0;
  });
}

/**
 * Menyiapkan (ulang) kendaraan sebuah actor. `vehicle.cfg` null berarti deteksi otomatis;
 * selain itu daftar [{ idx, steer }] yang sudah ditetapkan (hasil deteksi sebelumnya atau
 * koreksi pengguna) dipakai apa adanya.
 * @returns vehicle
 */
export function prepareVehicle(actor, parts) {
  const vehicle = actor.vehicle;
  resetPose(vehicle);
  inModelFrame(actor, () => {
    const ctx = context(parts, vehicle.forward);
    let wheels;
    if (!vehicle.cfg) {
      wheels = [];
      parts.forEach((part, idx) => {
        if (!isWheelName(part.userData.fileName)) return;
        const w = measureWheel(part, idx, ctx, { force: false });
        // Roda yang menapak tanah: dasarnya dekat dasar kendaraan. Ini menyaring roda cadangan
        // di punggung dan setir di dalam kabin, yang di katalog juga berkategori roda.
        if (w && w.bottom <= ctx.minY + w.radius * 0.6) wheels.push(w);
      });
      groupConcentric(wheels);
      vehicle.cfg = wheels.map((w) => ({ idx: w.idx, steer: w.steers }));
    } else {
      wheels = vehicle.cfg
        .filter((c) => parts[c.idx])
        .map((c) => {
          const w = measureWheel(parts[c.idx], c.idx, ctx, { force: true });
          if (w) w.steers = !!c.steer;
          return w;
        })
        .filter(Boolean);
      groupConcentric(wheels);
    }
    vehicle.wheels = wheels;
    vehicle.forwardVec = ctx.forward.clone();
    vehicle.modelSize = ctx.size.clone();
    vehicle.modelCentre = ctx.centre.clone();
    // Pivot bawaan: tengah poros belakang, seperti mobil sungguhan berbelok.
    const rear = wheels.filter((w) => !w.steers);
    const basis = rear.length ? rear : wheels;
    vehicle.defaultPivot = basis.length
      ? { x: basis.reduce((a, w) => a + w.centreWorld.x, 0) / basis.length, z: basis.reduce((a, w) => a + w.centreWorld.z, 0) / basis.length }
      : { x: 0, z: 0 };
  });
  return vehicle;
}

/** Ganti arah depan: roda yang berbelok ditentukan ulang dari posisinya. */
export function setForward(actor, parts, choice) {
  const vehicle = actor.vehicle;
  vehicle.forward = choice;
  if (vehicle.cfg) {
    resetPose(vehicle);
    inModelFrame(actor, () => {
      const ctx = context(parts, choice);
      vehicle.cfg.forEach((c) => {
        const w = vehicle.wheels.find((x) => x.idx === c.idx);
        if (w) c.steer = steersAt(w.centreWorld, ctx);
      });
    });
  }
  return prepareVehicle(actor, parts);
}

const spinQ = new THREE.Quaternion();
const turnQ = new THREE.Quaternion();
const steerQ = new THREE.Quaternion();
const offset = new THREE.Vector3();

/** Menggelindingkan roda sejauh `distance` (LDU) dan membelokkan roda depan sebesar `steer` radian. */
export function rollWheels(vehicle, distance, steer) {
  vehicle.wheels.forEach((w) => {
    w.spin += (w.dir * distance) / w.radius;
    spinQ.setFromAxisAngle(w.axisLocal, w.spin);
    turnQ.copy(spinQ);
    if (w.steers) {
      // Dikalikan di depan (premultiply): belok memutar poros yang sudah menggelinding.
      steerQ.setFromAxisAngle(w.upLocal, steer);
      turnQ.premultiply(steerQ);
    }
    w.part.quaternion.copy(w.restQuat).premultiply(turnQ);
    // Berputar di hub, bukan di asal part.
    offset.copy(w.restPos).sub(w.centreLocal).applyQuaternion(turnQ);
    w.part.position.copy(w.centreLocal).add(offset);
  });
}
