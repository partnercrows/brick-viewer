// Jalur waypoint dan gerak otomatis (docs/GAME_MODE_DESIGN.md §6).
//
// Kendaraan "di atas rel": posisi dan arahnya dibaca dari kurva menurut jarak tempuh, bukan
// disimulasikan. Titik asal root actor = pivot = tengah poros belakang, jadi poros belakang
// menyusuri kurva persis seperti mobil sungguhan. Roda berputar sesuai jarak tempuh dan roda
// depan berbelok sesuai kelengkungan kurva di titik itu.
import * as THREE from 'three';
import { rollWheels } from './vehicle.js';
import { obbOf, obbsOf, overlap, isSolid } from './collision.js';

export const PATH_DEFAULTS = { speed: 12, mode: 'loop', delay: 0, radius: 120, patience: 6 };

const ARC_STEPS = 10;           // titik per sudut yang dibulatkan
const TURNAROUND = 0.9;         // detik, putar balik di ujung mode bolak-balik
const BLOCK_PATIENCE = 6;       // detik menunggu sebelum menembus penghalang (bawaan; bisa diatur per jalur, 0 = langsung tembus)
const BLOCK_DEPTH = 4;          // tumpang tindih (LDU) yang dianggap menghalangi

const dist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const smooth = (t) => t * t * (3 - 2 * t);
const wrapAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a));

/**
 * Kurva jalur: titik awal (posisi actor) + titik-titik yang digambar. Sudut dibulatkan dengan
 * lengkung kuadratik sejauh `radius` dari sudutnya. Mode "loop" menutup kurva ke titik awal.
 * @returns {{pts:{x:number,z:number}[], cum:number[], length:number, closed:boolean}|null}
 */
export function buildCurve(start, points, mode, radius) {
  const raw = [{ x: start.x, z: start.z }];
  points.forEach((p) => {
    const q = { x: p[0], z: p[1] };
    if (dist(raw[raw.length - 1], q) > 1) raw.push(q);
  });
  const closed = mode === 'loop';
  if (closed && raw.length > 2 && dist(raw[0], raw[raw.length - 1]) < 1) raw.pop();
  if (raw.length < 2) return null;

  const n = raw.length;
  const pts = [];
  for (let i = 0; i < n; i += 1) {
    const p = raw[i];
    const rounded = (closed && n > 2) || (i > 0 && i < n - 1);
    if (!rounded) { pts.push(p); continue; }
    const prev = raw[(i - 1 + n) % n];
    const next = raw[(i + 1) % n];
    const d1 = dist(p, prev);
    const d2 = dist(p, next);
    const cut = Math.min(radius, d1 * 0.5, d2 * 0.5);
    const a = { x: p.x + ((prev.x - p.x) / d1) * cut, z: p.z + ((prev.z - p.z) / d1) * cut };
    const b = { x: p.x + ((next.x - p.x) / d2) * cut, z: p.z + ((next.z - p.z) / d2) * cut };
    for (let k = 0; k <= ARC_STEPS; k += 1) {
      const t = k / ARC_STEPS;
      const u = 1 - t;
      pts.push({ x: u * u * a.x + 2 * u * t * p.x + t * t * b.x, z: u * u * a.z + 2 * u * t * p.z + t * t * b.z });
    }
  }
  if (closed) pts.push({ ...pts[0] });
  const cum = [0];
  for (let i = 1; i < pts.length; i += 1) cum.push(cum[i - 1] + dist(pts[i - 1], pts[i]));
  return { pts, cum, length: cum[cum.length - 1], closed };
}

function indexAt(curve, s) {
  let lo = 0;
  let hi = curve.cum.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (curve.cum[mid] <= s) lo = mid; else hi = mid;
  }
  return lo;
}

const wrapS = (curve, s) => (curve.closed ? ((s % curve.length) + curve.length) % curve.length : THREE.MathUtils.clamp(s, 0, curve.length));

/** Posisi dan arah (sudut dari +Z menuju +X) kurva pada jarak s. */
export function sampleCurve(curve, s, out = {}) {
  const ss = wrapS(curve, s);
  const i = indexAt(curve, ss);
  const a = curve.pts[i];
  const b = curve.pts[i + 1];
  const seg = curve.cum[i + 1] - curve.cum[i] || 1;
  const t = (ss - curve.cum[i]) / seg;
  out.x = a.x + (b.x - a.x) * t;
  out.z = a.z + (b.z - a.z) * t;
  out.phi = Math.atan2(b.x - a.x, b.z - a.z);
  return out;
}

const _s1 = {};
const _s2 = {};
/** Kelengkungan (rad per LDU, kiri positif) pada jarak s menurut arah bertambahnya s. */
export function curvatureAt(curve, s) {
  const d = Math.max(15, curve.length / 400);
  sampleCurve(curve, s - d, _s1);
  sampleCurve(curve, s + d, _s2);
  return wrapAngle(_s2.phi - _s1.phi) / (2 * d);
}

// Arah depan sebuah actor di ruang modelnya: kendaraan memakai arah depan yang sudah diatur, benda statis (gerbong)
// memakai sumbu terpanjangnya.
export function forwardOf(actor) {
  if (actor.kind === 'vehicle' && actor.vehicle.forwardVec) return actor.vehicle.forwardVec;
  return actor.size.z >= actor.size.x ? { x: 0, z: 1 } : { x: 1, z: 0 };
}

// Sudut yaw yang membuat arah depan kendaraan menghadap sudut phi (dari +Z menuju +X).
function yawFor(actor, phi) {
  const f = forwardOf(actor);
  return phi - Math.atan2(f.x, f.z);
}

/** Seperti sampleCurve, tetapi di luar ujung kurva (mode sekali/bolak-balik) diteruskan lurus menurut arah ujungnya. */
export function sampleCurveExt(curve, s, out = {}) {
  if (curve.closed || (s >= 0 && s <= curve.length)) return sampleCurve(curve, s, out);
  const edge = s < 0 ? 0 : curve.length;
  sampleCurve(curve, edge, out);
  const extra = s < 0 ? s : s - curve.length;
  out.x += Math.sin(out.phi) * extra;
  out.z += Math.cos(out.phi) * extra;
  return out;
}

/** Panjang actor sepanjang arah depannya (LDU dunia). */
export function lengthAlong(actor) {
  const f = forwardOf(actor);
  const sc = actor.root.scale.x;
  return (Math.abs(f.x) * actor.size.x + Math.abs(f.z) * actor.size.z) * sc;
}

/**
 * Kereta: gerbong mengikuti kepala kereta di jalur yang sama. Pusat tiap gerbong diletakkan di kurva pada jarak tertentu di
 * belakang pusat kepala (panjang kepala/2 + celah + panjang gerbong/2, dst.), searah kurva, dan rodanya ikut berputar.
 */
export function followTrailers(lead, r, trailers, gap = 8) {
  const f = forwardOf(lead);
  const wf = new THREE.Vector3(f.x, 0, f.z).applyAxisAngle(new THREE.Vector3(0, 1, 0), lead.root.rotation.y);
  const c0 = obbOf(lead);
  const ahead = (c0.cx - lead.root.position.x) * wf.x + (c0.cz - lead.root.position.z) * wf.z;
  const sLead = r.s + r.dir * ahead;
  let cum = lengthAlong(lead) / 2;
  trailers.forEach((t) => {
    const len = lengthAlong(t);
    cum += gap + len / 2;
    const o = sampleCurveExt(r.curve, sLead - r.dir * cum, {});
    const phi = o.phi + (r.dir < 0 ? Math.PI : 0);
    const before = { x: t.root.position.x, z: t.root.position.z };
    t.root.rotation.y = yawFor(t, phi);
    t.root.position.set(o.x, t.root.position.y, o.z);
    const c = obbOf(t);
    t.root.position.x += o.x - c.cx;
    t.root.position.z += o.z - c.cz;
    if (t.kind === 'vehicle' && t.vehicle.wheels && t.vehicle.wheels.length) {
      const wt = new THREE.Vector3(f.x, 0, f.z);
      const tf = forwardOf(t);
      wt.set(tf.x, 0, tf.z).applyAxisAngle(new THREE.Vector3(0, 1, 0), t.root.rotation.y);
      const travel = (t.root.position.x - before.x) * wt.x + (t.root.position.z - before.z) * wt.z;
      if (Math.abs(travel) < 400) rollWheels(t.vehicle, travel / t.root.scale.x, 0);
    }
    cum += len / 2;
  });
}

/** Jarak s pada kurva yang terdekat dengan posisi actor (untuk melanjutkan jalur). */
export function nearestS(curve, x, z) {
  let best = Infinity;
  let bestS = 0;
  for (let i = 0; i < curve.pts.length - 1; i += 1) {
    const a = curve.pts[i];
    const b = curve.pts[i + 1];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len2 = dx * dx + dz * dz || 1;
    const t = THREE.MathUtils.clamp(((x - a.x) * dx + (z - a.z) * dz) / len2, 0, 1);
    const d = Math.hypot(x - (a.x + dx * t), z - (a.z + dz * t));
    if (d < best) { best = d; bestS = curve.cum[i] + (curve.cum[i + 1] - curve.cum[i]) * t; }
  }
  return bestS;
}

/**
 * Pelari jalur untuk satu actor. `start` = posisi actor saat Play dimulai (bentuk kurva
 * tetap sama walau actor sudah berpindah). Dengan `attach` pelari melanjutkan dari titik
 * kurva terdekat (misalnya setelah pemain berhenti menyetirnya) dan membawa kecepatannya.
 */
export function createRunner(actor, wheelbase, { attach = false, speed = 0, start = null } = {}) {
  const path = actor.path;
  const p = actor.root.position;
  const origin = start || { x: p.x, z: p.z };
  const curve = buildCurve(origin, path.points, path.mode, path.radius);
  if (!curve) return null;
  const runner = {
    curve, s: 0, dir: 1, speed, wheelbase, state: 'run', turnT: 0, turnBase: 0,
    delayLeft: attach ? 0 : path.delay, blockedT: 0, finished: false, sig: pathSig(path),
    // Titik dengan waktu tunggu (elemen ke-3: detik), mis. lampu merah atau halte: posisinya pada kurva.
    stops: path.points.map((q, i) => (q[2] > 0 ? { i, t: q[2], s: nearestS(curve, q[0], q[1]) } : null)).filter(Boolean),
    waitLeft: 0, lastStop: -1,
  };
  // Pada loop, sudut di titik awal dibulatkan sehingga kurva tidak tepat melewatinya:
  // mulai dari titik kurva terdekat (selisih paling jauh sebesar radius belok).
  runner.s = nearestS(curve, p.x, p.z);
  placeOnCurve(actor, runner);
  return runner;
}

export const pathSig = (path) => JSON.stringify([path.points, path.mode, path.radius]);

function placeOnCurve(actor, r) {
  const o = sampleCurve(r.curve, r.s, {});
  // Geser menyamping (menghindar): tegak lurus arah jalan; r.dir menentukan arah jalan sebenarnya.
  const phi = o.phi + (r.dir < 0 ? Math.PI : 0);
  const lat = r.lat || 0;
  actor.root.position.set(o.x + Math.cos(phi) * lat, actor.root.position.y, o.z - Math.sin(phi) * lat);
  actor.root.rotation.y = yawFor(actor, o.phi + (r.dir < 0 ? Math.PI : 0));
}

const isFreeAt = (actor, x, z, solids) => {
  const p = actor.root.position;
  const save = { x: p.x, z: p.z };
  p.x = x; p.z = z;
  const me = obbOf(actor);
  const free = !solids.some((o) => o !== actor && isSolid(o) && obbsOf(o).some((ob) => (overlap(me, ob) || { depth: 0 }).depth > BLOCK_DEPTH));
  p.x = save.x; p.z = save.z;
  return free;
};

// Menghindar: bila terhalang lebih dari 0,8 dtk, geser ke samping selebar kendaraan bila ruangnya kosong, lalu
// kembali ke jalur begitu jalur aslinya di titik itu sudah bebas.
function stepDetour(actor, r, dt, solids, blocked) {
  if (r.latGoal === undefined) { r.latGoal = 0; r.lat = 0; r.checkT = 0; }
  const sc = actor.root.scale.x;
  const width = Math.min(actor.size.x, actor.size.z) * sc;
  if (blocked && r.latGoal === 0 && r.blockedT > 0.8) {
    const o = sampleCurve(r.curve, r.s, {});
    const phi = o.phi + (r.dir < 0 ? Math.PI : 0);
    for (const sign of [1, -1]) {
      const off = sign * width * 1.15;
      if (isFreeAt(actor, o.x + Math.cos(phi) * off, o.z - Math.sin(phi) * off, solids)) { r.latGoal = off; r.blockedT = 0; break; }
    }
  } else if (r.latGoal !== 0) {
    r.checkT += dt;
    if (r.checkT > 0.4) {
      r.checkT = 0;
      const o = sampleCurve(r.curve, r.s, {});
      // jalur asli bebas untuk kendaraan selebar dirinya + sedikit ruang di depan
      const ahead = sampleCurve(r.curve, r.s + r.dir * width * 1.2, {});
      if (isFreeAt(actor, o.x, o.z, solids) && isFreeAt(actor, ahead.x, ahead.z, solids)) r.latGoal = 0;
    }
  }
  r.lat += (r.latGoal - r.lat) * (1 - Math.exp(-2.5 * dt));
  if (Math.abs(r.lat) < 0.5 && r.latGoal === 0) r.lat = 0;
}

/** Satu langkah gerak otomatis. `solids` = semua actor (penghalang dipilih di dalam). */
export function stepRunner(actor, r, dt, solids) {
  const path = actor.path;
  const sc = actor.root.scale.x;
  const vTop = path.speed * 20;
  if (r.delayLeft > 0) { r.delayLeft -= dt; return; }

  if (r.state === 'turn') {
    r.turnT = Math.min(1, r.turnT + dt / TURNAROUND);
    actor.root.rotation.y = r.turnBase + Math.PI * smooth(r.turnT);
    if (r.turnT >= 1) { r.dir = -r.dir; r.state = 'run'; r.turnT = 0; }
    return;
  }
  if (r.finished) { r.speed *= Math.exp(-4 * dt); return; }
  if (r.waitLeft > 0) { r.waitLeft -= dt; r.speed *= Math.exp(-8 * dt); return; }

  const curve = r.curve;
  const kappa = curvatureAt(curve, r.s) * r.dir;
  // Melambat di tikungan tajam dan menjelang ujung jalur (mode sekali dan bolak-balik).
  let target = vTop / (1 + 8 * Math.abs(kappa) * r.wheelbase * sc);
  target = Math.max(target, vTop * 0.3);
  if (!curve.closed) {
    const remaining = r.dir > 0 ? curve.length - r.s : r.s;
    target = Math.min(target, Math.sqrt(2 * vTop * 1.2 * Math.max(remaining, 0)) + 6);
  }
  // Titik tunggu di depan: melambat dan berhenti tepat di titik, menunggu, lalu lanjut.
  const L = curve.length;
  r.stops.forEach((st) => {
    let ahead = (st.s - r.s) * r.dir;
    if (curve.closed) ahead = ((ahead % L) + L) % L;
    if (st.i === r.lastStop) { if (ahead > 80 && ahead < L - 80) r.lastStop = -1; return; }
    if (ahead < 0 || ahead > 400) return;
    target = Math.min(target, Math.sqrt(2 * vTop * 1.2 * Math.max(ahead - 6, 0)) + 6);
    if (ahead < 10) { r.waitLeft = st.t; r.lastStop = st.i; r.speed = 0; }
  });
  r.speed += (target - r.speed) * (1 - Math.exp(-1.8 * dt));

  const pos = actor.root.position;
  const before = { x: pos.x, z: pos.z, yaw: actor.root.rotation.y, s: r.s };
  const travel = r.speed * dt;
  r.s += r.dir * travel;
  if (!curve.closed && (r.s <= 0 || r.s >= curve.length)) {
    r.s = THREE.MathUtils.clamp(r.s, 0, curve.length);
    if (path.mode === 'pingpong') {
      r.speed = 0;
      r.state = 'turn';
      r.turnT = 0;
      r.turnBase = actor.root.rotation.y;
    } else { r.finished = true; }
  } else if (curve.closed) {
    r.s = wrapS(curve, r.s);
  }
  placeOnCurve(actor, r);

  // Penghalang: berhenti menunggu; kalau terlalu lama, menembus supaya lalu lintas tidak macet.
  const me = obbOf(actor);
  const blocked = solids.some((o) => o !== actor && isSolid(o) && obbsOf(o).some((ob) => (overlap(me, ob) || { depth: 0 }).depth > BLOCK_DEPTH));
  if (blocked && r.blockedT < (path.patience ?? BLOCK_PATIENCE)) {
    pos.x = before.x; pos.z = before.z; actor.root.rotation.y = before.yaw; r.s = before.s;
    r.speed = 0;
    r.blockedT += dt;
    stepDetour(actor, r, dt, solids, true);
    return;
  }
  r.blockedT = blocked ? r.blockedT : 0;
  stepDetour(actor, r, dt, solids, blocked);

  const steer = Math.atan(r.wheelbase * sc * kappa);
  r.steer = steer;
  rollWheels(actor.vehicle, travel / sc, steer);
}
