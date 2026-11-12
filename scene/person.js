// Actor "Orang" (minifig): berjalan, berlari, dan melompat dengan ayunan kaki dan lengan.
//
// Kerangka dikenali dari nama part LDraw (kaki 3816/3817, lengan 3818/3819, tangan 3820), lalu tiap anggota badan
// diputar di sendinya (bahu/pinggul) mengelilingi sumbu mendatar tegak lurus arah depan. Tidak ada kerangka tulang:
// putaran dihitung langsung pada node part (posisi dan kuarternion dasar disimpan supaya bisa dikembalikan).
import * as THREE from 'three';
import { resolve, obbOf, obbsOf, overlap, isSolid } from './collision.js';
import { worldForward, groundHeight } from './drive.js';
import { WORLD_HALF } from './world.js';
import { isCapePartNode, partDescOf } from './vehicle.js';

const WORLD_LIMIT = WORLD_HALF;
const WALK_H = 1.9;          // kecepatan jalan = tinggi badan x ini per detik
const RUN_H = 3.6;           // lari (Shift)
const TURN_RATE = 3.2;       // rad/detik
const JUMP_H = 1.1;          // tinggi lompatan = tinggi badan x ini
const GRAVITY_H = 14;        // gravitasi = tinggi badan x ini per detik kuadrat
const FLY_SPEED_H = 3.4;     // kecepatan terbang = tinggi badan x ini per detik
const FLY_BOOST = 2;
const FLY_TURN_RATE = 3;     // rad/dtk maksimum belok mengikuti mouse saat terbang
const FLY_STEER_GAIN = 3;    // rad/dtk per radian selisih arah kamera
const FLY_RISE_H = 3;        // kecepatan naik/turun
const FLY_CEILING = 5000;
const STEP_FRACTION = 0.3;   // benda setinggi ini atau lebih rendah dilangkahi/diinjak

const LIMB = [
  [/^381[67]/, 'leg'],
  [/^381[89]/, 'arm'],
  [/^3820/, 'hand'],
];
const baseName = (p) => String(p.userData.fileName || '').toLowerCase().replace(/\.dat$/, '');

/** Ringkasan tanpa efek samping (tidak menyiapkan rangka): menghitung kaki/lengan/tangan dari nama keping. */
export function describeLimbs(actor) {
  const n = { leg: 0, arm: 0, hand: 0, cape: 0 };
  actor.parts.forEach((part) => {
    if (isCapePartNode(part)) { n.cape += 1; return; }
    const hit = LIMB.find(([re]) => re.test(baseName(part)));
    if (hit) n[hit[1]] += 1;
  });
  return `${n.leg} kaki, ${n.arm} lengan, ${n.hand} tangan${n.cape ? ', jubah' : ''}`;
}

/** Apakah actor ini punya kaki dan lengan yang bisa digerakkan? Dipakai untuk memberi tahu pengguna. */
export function summarizeRig(rig) {
  if (!rig) return 'Belum disiapkan';
  const n = (k) => rig.limbs.filter((l) => l.kind === k).length;
  return `${n('leg')} kaki, ${n('arm')} lengan, ${n('hand')} tangan`;
}

/**
 * Mengenali anggota badan dan menyiapkan sendinya. Dipanggil dengan keping dalam posisi dasar (sebelum animasi).
 * @returns {{limbs:object[], phase:number, bob:number}}
 */
// Sendi bahu lengan minifig LDraw ada di titik asal part (3818/3819); dipakai bila dekat ujung atas lengan, supaya lengan
// berputar tepat di soket badan dan bahunya tidak terlepas. Selain itu (part bukan LDraw) kembali ke ujung atas kotaknya.
function shoulderOf(arm) {
  const top = new THREE.Vector3(arm.centre.x, arm.box.max.y - 3, arm.centre.z);
  const origin = arm.part.getWorldPosition(new THREE.Vector3());
  return origin.distanceTo(top) < 12 ? origin : top;
}

export function prepareRig(actor) {
  const { root, model } = actor;
  const saved = { p: root.position.clone(), q: root.quaternion.clone(), s: root.scale.clone() };
  root.position.set(0, 0, 0); root.quaternion.identity(); root.scale.set(1, 1, 1);
  root.updateMatrixWorld(true);
  const f = actor.vehicle.forwardVec || new THREE.Vector3(0, 0, 1);
  const lat = new THREE.Vector3(-f.z, 0, f.x).normalize();
  const centre = new THREE.Box3().setFromObject(model).getCenter(new THREE.Vector3());
  const limbs = [];
  try {
    actor.parts.forEach((part) => {
      const name = baseName(part);
      const hit = isCapePartNode(part) ? [null, 'cape'] : LIMB.find(([re]) => re.test(name));
      if (!hit) return;
      const box = new THREE.Box3().setFromObject(part);
      if (box.isEmpty()) return;
      const c = box.getCenter(new THREE.Vector3());
      const side = Math.sign(c.clone().sub(centre).dot(lat)) || 1;
      limbs.push({ part, kind: hit[1], side, box, centre: c });
    });
    // Jubah part Studio/BrickLink sendiri (mis. 103435c01) tidak ada di katalog LDraw dan bertipe "Model", jadi tidak
    // masuk daftar keping. Dikenali dari bentuknya: menggantung di belakang badan, menutupi dada sampai di bawah pinggang.
    if (!limbs.some((l) => l.kind === 'cape')) {
      const found = findLooseCape(actor, limbs, f, lat);
      if (found) limbs.push(found);
    }
    // Sendi: kaki dan lengan berputar di ujung atasnya; tangan ikut lengan di sisi yang sama.
    limbs.forEach((l) => {
      let top = null;
      if (l.kind === 'cape') {
        top = new THREE.Vector3(l.centre.x, l.box.max.y, l.centre.z);
      } else if (l.kind === 'hand') {
        const arm = limbs.find((o) => o.kind === 'arm' && o.side === l.side);
        top = arm ? shoulderOf(arm) : null;
      } else if (l.kind === 'arm') {
        top = shoulderOf(l);
      } else {
        top = new THREE.Vector3(l.centre.x, l.box.max.y - 2, l.centre.z);
      }
      l.hinge = top;
    });
    const usable = limbs.filter((l) => l.hinge);
    usable.forEach((l) => {
      l.part.parent.updateWorldMatrix(true, false);
      const inv = new THREE.Matrix4().copy(l.part.parent.matrixWorld).invert();
      l.hingeLocal = l.hinge.clone().applyMatrix4(inv);
      l.axis = lat.clone().transformDirection(inv).normalize();
      l.basePos = l.part.position.clone();
      l.baseQuat = l.part.quaternion.clone();
      // Tanda putaran: bila sudut positif menggerakkan ujung bawah anggota ke depan, fwdSign = +1.
      const down = new THREE.Vector3(0, -1, 0).transformDirection(inv).normalize();
      const fwdL = f.clone().transformDirection(inv).normalize();
      const moved = down.clone().applyAxisAngle(l.axis, 0.2).sub(down);
      l.fwdSign = moved.dot(fwdL) >= 0 ? 1 : -1;
      if (l.kind === 'cape') prepareCape(l, f, lat, backObstacles(actor, usable, l, f));
    });
    const hasCape = usable.some((l) => l.kind === 'cape');
    return { limbs: usable, phase: 0, bob: 0, model, baseModelY: model.position.y, hasCape, flare: 0, air: 0 };
  } finally {
    root.position.copy(saved.p); root.quaternion.copy(saved.q); root.scale.copy(saved.s);
    root.updateMatrixWorld(true);
  }
}

/** Perlengkapan yang berada DI BELAKANG jubah (mis. sarung pedang): jubah yang mengembang tidak boleh menembusnya. */
function backObstacles(actor, limbs, cape, f) {
  const raw = actor.model.children.find((c) => c.userData && c.userData.fileName !== undefined) || actor.model.children[0];
  if (!raw) return [];
  const isAnc = (a, b) => { for (let n = b; n; n = n.parent) if (n === a) return true; return false; };
  const skip = limbs.map((l) => l.part);
  const capeBack = cape.centre.dot(new THREE.Vector3(f.x, 0, f.z));
  return raw.children.filter((c) => {
    if (!c.userData || c.userData.fileName === undefined) return false;
    if (skip.some((o) => isAnc(c, o) || isAnc(o, c))) return false;
    const box = new THREE.Box3().setFromObject(c);
    if (box.isEmpty()) return false;
    return box.getCenter(new THREE.Vector3()).dot(new THREE.Vector3(f.x, 0, f.z)) < capeBack - 1;
  });
}

const NOT_CAPE_DESC = /(sword|katana|blade|gun|rifle|blaster|pistol|(?<![a-z])bow(?![a-z])|axe|spear|staff|wand|scabbard|shield|wing|backpack|jetpack|quiver)/i;
const NOT_CAPE = /(973|3626|torso|head|hair|rambut|3815|3816|3817|3818|3819|3820|7320)/i;

function findLooseCape(actor, limbs, f, lat) {
  const { model } = actor;
  const raw = model.children.find((c) => c.userData && c.userData.fileName !== undefined) || model.children[0];
  if (!raw) return null;
  const limbParts = limbs.map((l) => l.part);
  const isAnc = (a, b) => { for (let n = b; n; n = n.parent) if (n === a) return true; return false; };
  const within = (node, list) => list.some((o) => isAnc(node, o) || isAnc(o, node));
  const nodes = [...raw.children].filter((c) => c.userData && c.userData.fileName !== undefined);
  // Acuan badan: keping torso bila ada, jika tidak pusat seluruh model.
  const torsoNode = nodes.find((n) => /(973|torso)/i.test(String(n.userData.fileName)));
  const torso = torsoNode ? new THREE.Box3().setFromObject(torsoNode) : new THREE.Box3().setFromObject(model);
  const tc = torso.getCenter(new THREE.Vector3());
  let best = null;
  nodes.forEach((n) => {
    if (NOT_CAPE.test(String(n.userData.fileName))) return;
    if (NOT_CAPE_DESC.test(partDescOf(n))) return;
    if (within(n, limbParts)) return;
    const box = new THREE.Box3().setFromObject(n);
    if (box.isEmpty()) return;
    const c = box.getCenter(new THREE.Vector3());
    const height = box.max.y - box.min.y;
    const torsoH = Math.max(torso.max.y - torso.min.y, 1);
    const behind = tc.clone().sub(c).dot(f) > 2;                                    // pusatnya di belakang badan
    const covers = box.max.y > tc.y && box.min.y < torso.min.y - 5 && height >= torsoH * 1.2;   // dari dada sampai di bawah pinggang
    const centred = Math.abs(c.clone().sub(tc).dot(lat)) < 22;
    if (behind && covers && centred && (!best || height > best.height)) best = { node: n, box, c, height };
  });
  if (!best) return null;
  return { part: best.node, kind: 'cape', side: 1, box: best.box, centre: best.c };
}

// Jubah kaku (part LDraw) dilenturkan dengan menggeser titik-titiknya: makin ke bawah makin besar putarannya di sekitar
// leher, jadi ujung bawah mengembang ke belakang saat bergerak dan menjauhi lengan yang berayun. Geometri disalin
// per actor (duplikat berbagi geometri), dan dikembalikan saat Play selesai.
function prepareCape(l, f, lat, obstacles = []) {
  const part = l.part;
  part.updateWorldMatrix(true, false);
  const invPart = new THREE.Matrix4().copy(part.matrixWorld).invert();
  l.cape = {
    hingeP: l.hinge.clone().applyMatrix4(invPart),
    axisP: lat.clone().transformDirection(invPart).normalize(),
    downP: new THREE.Vector3(0, -1, 0).transformDirection(invPart).normalize(),
    length: Math.max(l.box.max.y - l.box.min.y, 1),
    meshes: [],
  };
  const fwdP = f.clone().transformDirection(invPart).normalize();
  const moved = l.cape.downP.clone().applyAxisAngle(l.cape.axisP, 0.2).sub(l.cape.downP);
  l.cape.backSign = moved.dot(fwdP) >= 0 ? -1 : 1;     // putaran dengan tanda ini menggerakkan bawah jubah ke belakang
  l.cape.obstacles = obstacles;
  part.traverse((n) => {
    if (!(n.isMesh || n.isLineSegments) || !n.geometry || !n.geometry.attributes.position) return;
    const orig = n.geometry;
    const geo = orig.clone();
    n.geometry = geo;
    n.frustumCulled = false;
    const pos = orig.attributes.position.array.slice();
    const tArr = new Float32Array(pos.length / 3);
    const H = l.cape.hingeP;
    const dn = l.cape.downP;
    for (let i = 0; i < tArr.length; i += 1) {
      const below = (pos[i * 3] - H.x) * dn.x + (pos[i * 3 + 1] - H.y) * dn.y + (pos[i * 3 + 2] - H.z) * dn.z;
      tArr[i] = THREE.MathUtils.clamp(below / l.cape.length, 0, 1);
    }
    l.cape.meshes.push({
      node: n,
      orig,
      geo,
      pos,
      tArr,
      kmax: null,
      nor: orig.attributes.normal ? orig.attributes.normal.array.slice() : null,
    });
  });
  if (obstacles.length) computeClearance(l);
}

// Kelonggaran jubah: untuk tiap titik, mengembang sampai berapa (nilai "flare") sebelum jalurnya menembus perlengkapan di
// belakangnya. Jalur titik = busur putaran di sekitar leher; diuji terhadap segitiga penghalang lewat hash ruang.
function computeClearance(l) {
  const c = l.cape;
  const part = l.part;
  part.updateWorldMatrix(true, false);
  const inv = new THREE.Matrix4().copy(part.matrixWorld).invert();
  const CELL = 6;
  const grid = new Map();
  const tris = [];
  const key = (x, y, z) => `${x},${y},${z}`;
  c.obstacles.forEach((node) => {
    node.updateWorldMatrix(true, true);
    node.traverse((o) => {
      if (!o.isMesh || !o.geometry || !o.geometry.attributes.position) return;
      const p = o.geometry.attributes.position;
      const idx = o.geometry.index;
      const m = new THREE.Matrix4().multiplyMatrices(inv, o.matrixWorld);
      const n = idx ? idx.count : p.count;
      for (let i = 0; i < n; i += 3) {
        const v = [0, 1, 2].map((k) => new THREE.Vector3().fromBufferAttribute(p, idx ? idx.getX(i + k) : i + k).applyMatrix4(m));
        const t = tris.length;
        tris.push(v);
        const mn = new THREE.Vector3().copy(v[0]).min(v[1]).min(v[2]);
        const mx = new THREE.Vector3().copy(v[0]).max(v[1]).max(v[2]);
        for (let x = Math.floor(mn.x / CELL); x <= Math.floor(mx.x / CELL); x += 1) for (let y = Math.floor(mn.y / CELL); y <= Math.floor(mx.y / CELL); y += 1) for (let z = Math.floor(mn.z / CELL); z <= Math.floor(mx.z / CELL); z += 1) {
          const k = key(x, y, z);
          if (!grid.has(k)) grid.set(k, []);
          grid.get(k).push(t);
        }
      }
    });
  });
  if (!tris.length) return;
  // Titik jubah yang dekat penghalang (< NEAR) tetap di tempat; makin jauh makin bebas mengembang (sampai FAR). Mencegah
  // jubah menyapu sarung/pedang yang menempel di punggung saat berlari, termasuk yang lolos dari uji tembus di bawah.
  const NEAR = 7;
  const FAR = 42;
  const CC = 24;
  const coarse = new Map();
  tris.forEach((v, t) => {
    const mn = new THREE.Vector3().copy(v[0]).min(v[1]).min(v[2]);
    const mx = new THREE.Vector3().copy(v[0]).max(v[1]).max(v[2]);
    for (let x = Math.floor(mn.x / CC); x <= Math.floor(mx.x / CC); x += 1) for (let y = Math.floor(mn.y / CC); y <= Math.floor(mx.y / CC); y += 1) for (let z = Math.floor(mn.z / CC); z <= Math.floor(mx.z / CC); z += 1) {
      const k2 = key(x, y, z);
      if (!coarse.has(k2)) coarse.set(k2, []);
      coarse.get(k2).push(t);
    }
  });
  const tri3 = new THREE.Triangle();
  const cp = new THREE.Vector3();
  const nearest = (pt) => {
    let best = Infinity;
    const seen = new Set();
    const cx = Math.floor(pt.x / CC); const cy = Math.floor(pt.y / CC); const cz = Math.floor(pt.z / CC);
    for (let x = cx - 2; x <= cx + 2; x += 1) for (let y = cy - 2; y <= cy + 2; y += 1) for (let z = cz - 2; z <= cz + 2; z += 1) {
      const list = coarse.get(key(x, y, z));
      if (!list) continue;
      for (const t of list) {
        if (seen.has(t)) continue;
        seen.add(t);
        tri3.set(tris[t][0], tris[t][1], tris[t][2]);
        tri3.closestPointToPoint(pt, cp);
        const d = cp.distanceTo(pt);
        if (d < best) best = d;
      }
    }
    return best;
  };
  const segHits = (a, b) => {
    const mnx = Math.min(a.x, b.x); const mxx = Math.max(a.x, b.x);
    const mny = Math.min(a.y, b.y); const mxy = Math.max(a.y, b.y);
    const mnz = Math.min(a.z, b.z); const mxz = Math.max(a.z, b.z);
    const seen = new Set();
    const d = new THREE.Vector3().subVectors(b, a);
    for (let x = Math.floor(mnx / CELL); x <= Math.floor(mxx / CELL); x += 1) for (let y = Math.floor(mny / CELL); y <= Math.floor(mxy / CELL); y += 1) for (let z = Math.floor(mnz / CELL); z <= Math.floor(mxz / CELL); z += 1) {
      const list = grid.get(key(x, y, z));
      if (!list) continue;
      for (const t of list) {
        if (seen.has(t)) continue;
        seen.add(t);
        const [v0, v1, v2] = tris[t];
        const e1 = _e1.subVectors(v1, v0); const e2 = _e2.subVectors(v2, v0);
        const h = _h.crossVectors(d, e2);
        const det = e1.dot(h);
        if (Math.abs(det) < 1e-9) continue;
        const f = 1 / det;
        const s = _s.subVectors(a, v0);
        const u = f * s.dot(h);
        if (u < 0 || u > 1) continue;
        const q = _qv.crossVectors(s, e1);
        const w = f * d.dot(q);
        if (w < 0 || u + w > 1) continue;
        const tt = f * e2.dot(q);
        if (tt >= 0 && tt <= 1) return true;
      }
    }
    return false;
  };
  const STEPS = 22;
  const STEP = 0.05;
  const cache = new Map();
  const H = c.hingeP;
  const k = c.axisP;
  const cur = new THREE.Vector3();
  const prev = new THREE.Vector3();
  c.meshes.forEach((m) => {
    const n = m.tArr.length;
    m.kmax = new Float32Array(n).fill(STEPS * STEP);
    for (let i = 0; i < n; i += 1) {
      const t = m.tArr[i];
      if (t === 0) continue;
      const j = i * 3;
      const ck = `${m.pos[j].toFixed(2)},${m.pos[j + 1].toFixed(2)},${m.pos[j + 2].toFixed(2)}`;
      if (cache.has(ck)) { m.kmax[i] = cache.get(ck); continue; }
      prev.set(m.pos[j], m.pos[j + 1], m.pos[j + 2]);
      const dist = nearest(prev);
      const free = dist <= NEAR ? 0 : (dist >= FAR ? STEPS * STEP : ((dist - NEAR) / (FAR - NEAR)) * STEPS * STEP);
      let safe = STEPS * STEP;
      for (let s = 1; s <= STEPS; s += 1) {
        const ang = c.backSign * (s * STEP * t * (0.4 + 0.6 * t));
        cur.set(m.pos[j] - H.x, m.pos[j + 1] - H.y, m.pos[j + 2] - H.z);
        _q2.setFromAxisAngle(k, ang);
        cur.applyQuaternion(_q2).add(H);
        if (segHits(prev, cur)) { safe = Math.max(0, (s - 2) * STEP); break; }
        prev.copy(cur);
      }
      safe = Math.min(safe, free);
      cache.set(ck, safe);
      m.kmax[i] = safe;
    }
  });
}

const _e1 = new THREE.Vector3();
const _e2 = new THREE.Vector3();
const _h = new THREE.Vector3();
const _s = new THREE.Vector3();
const _qv = new THREE.Vector3();
const _q2 = new THREE.Quaternion();

// Putaran Rodrigues skalar per titik (tanpa alokasi): jubah bisa berisi puluhan ribu titik dan dihitung tiap frame.
function bendCape(l, flare, flutter, phase) {
  const c = l.cape;
  const H = c.hingeP;
  const k = c.axisP;
  const quiet = flare < 0.002 && flutter < 0.002;
  c.meshes.forEach((m) => {
    const pos = m.geo.attributes.position;
    const nor = m.geo.attributes.normal;
    const pa = pos.array;
    const na = nor ? nor.array : null;
    const n = pos.count;
    for (let i = 0; i < n; i += 1) {
      const t = m.tArr[i];
      const j = i * 3;
      if (quiet || t === 0) {
        pa[j] = m.pos[j]; pa[j + 1] = m.pos[j + 1]; pa[j + 2] = m.pos[j + 2];
        if (na) { na[j] = m.nor[j]; na[j + 1] = m.nor[j + 1]; na[j + 2] = m.nor[j + 2]; }
        continue;
      }
      const lim = m.kmax ? m.kmax[i] : 9;
      const fl = flare < lim ? flare : lim;
      const ang = c.backSign * (fl * t * (0.4 + 0.6 * t) + flutter * (fl < flare ? 0.25 : 1) * Math.sin(phase * 2 + t * 3.2) * t);
      const cs = Math.cos(ang);
      const sn = Math.sin(ang);
      const omc = 1 - cs;
      let x = m.pos[j] - H.x; let y = m.pos[j + 1] - H.y; let z = m.pos[j + 2] - H.z;
      let d = k.x * x + k.y * y + k.z * z;
      pa[j] = H.x + x * cs + (k.y * z - k.z * y) * sn + k.x * d * omc;
      pa[j + 1] = H.y + y * cs + (k.z * x - k.x * z) * sn + k.y * d * omc;
      pa[j + 2] = H.z + z * cs + (k.x * y - k.y * x) * sn + k.z * d * omc;
      if (na) {
        x = m.nor[j]; y = m.nor[j + 1]; z = m.nor[j + 2];
        d = k.x * x + k.y * y + k.z * z;
        na[j] = x * cs + (k.y * z - k.z * y) * sn + k.x * d * omc;
        na[j + 1] = y * cs + (k.z * x - k.x * z) * sn + k.y * d * omc;
        na[j + 2] = z * cs + (k.x * y - k.y * x) * sn + k.z * d * omc;
      }
    }
    pos.needsUpdate = true;
    if (nor) nor.needsUpdate = true;
  });
}

const _r = new THREE.Quaternion();
const _v = new THREE.Vector3();

function setAngle(l, angle) {
  _r.setFromAxisAngle(l.axis, angle);
  _v.copy(l.basePos).sub(l.hingeLocal).applyQuaternion(_r).add(l.hingeLocal);
  l.part.position.copy(_v);
  l.part.quaternion.copy(_r).multiply(l.baseQuat);
}

/** Pose: ayunan jalan (amp 0..1, fase radian) dan pose di udara (air 0..1). */
export function poseRig(rig, phase, amp, air = 0, speedFrac = 0) {
  if (!rig) return;
  const swing = Math.sin(phase) * amp * 0.75;
  // Dengan jubah, ayunan ke belakang dibatasi (jubah kaku tidak boleh ditembus tangan/kaki); ke depan tetap penuh.
  const back = rig.hasCape ? { arm: 0.1, leg: 0.28 } : null;
  rig.limbs.forEach((l) => {
    if (l.kind === 'cape') return;
    let a;
    if (l.kind === 'leg') a = l.side * swing - air * 0.55;
    else a = -l.side * swing * 1.15 + air * 2.3;
    if (back && air < 0.5) {
      const limit = l.kind === 'leg' ? back.leg : back.arm;
      const forward = a * l.fwdSign;
      if (forward < -limit) a = -limit * l.fwdSign;
    }
    setAngle(l, a);
  });
  if (rig.hasCape) {
    const target = Math.min(0.95, 0.12 + speedFrac * 0.85) + air * 0.35;
    rig.flare += (target - rig.flare) * 0.15;
    rig.limbs.forEach((l) => { if (l.kind === 'cape') bendCape(l, rig.flare, 0.05 + 0.07 * Math.min(1, speedFrac * 2), phase); });
  }
  // badan naik-turun sedikit tiap langkah
  rig.model.position.y = rig.baseModelY + Math.abs(Math.cos(phase)) * amp * 3;
}

/** Gerakan di tempat untuk NPC: 'wave' = satu lengan melambai di atas kepala, 'work' = kedua lengan memalu bergantian. */
export function poseGesture(rig, kind, t) {
  if (!rig) return;
  poseRig(rig, 0, 0.0001);
  rig.limbs.forEach((l) => {
    if (l.kind !== 'arm' && l.kind !== 'hand') return;     // tangan ikut lengan di sisi yang sama (sendi yang sama)
    if (kind === 'wave' && l.side === 1) setAngle(l, 2.5 + Math.sin(t * 10) * 0.3);
    else if (kind === 'work') setAngle(l, 0.8 + Math.sin(t * 8 + (l.side > 0 ? 0 : Math.PI)) * 0.45);
  });
}

export function resetRig(rig) {
  if (!rig) return;
  rig.limbs.forEach((l) => {
    l.part.position.copy(l.basePos);
    l.part.quaternion.copy(l.baseQuat);
    if (l.cape) {
      l.cape.meshes.forEach((m) => {
        m.node.geometry = m.orig;
        m.node.frustumCulled = true;
        m.geo.dispose();
      });
      l.cape.meshes = [];
    }
  });
  rig.hasCape = false;
  rig.model.position.y = rig.baseModelY;
  rig.phase = 0;
}

/** Bagian yang tidak boleh digabung saat Play (harus bergerak sendiri). */
export const rigParts = (rig) => (rig ? rig.limbs.map((l) => l.part) : []);

/** Animasi untuk kecepatan tertentu (dipakai pejalan manual maupun pelari jalur). */
export function animateRig(actor, rig, speed, airborne, dt) {
  if (!rig) return;
  const h = actor.size.y * actor.root.scale.x;
  const run = h * RUN_H;
  const stride = Math.max(h * 0.8, 1);
  rig.phase += (Math.abs(speed) * dt / stride) * Math.PI;
  const amp = Math.min(1, Math.abs(speed) / (run * 0.5)) * (Math.abs(speed) > 4 ? 1 : 0);
  rig.air = THREE.MathUtils.lerp(rig.air || 0, airborne ? 1 : 0, 1 - Math.exp(-14 * dt));
  poseRig(rig, rig.phase, Math.max(amp, 0.0001) * (1 - rig.air * 0.6), rig.air, Math.min(1.3, Math.abs(speed) / Math.max(run * 0.6, 1)));
  if (!airborne && Math.abs(speed) <= 4) rig.phase *= Math.exp(-6 * dt);
}

export function createWalker(actor) {
  const h = actor.size.y * actor.root.scale.x;
  return {
    speed: 0, steer: 0, wheelbase: 40, length: (h * WALK_H) / 0.7 / actor.root.scale.x, person: true,
    vy: 0, grounded: true, jumpHeld: false, braking: false,
  };
}

const _f = new THREE.Vector3();

// Tinggi tanah di bawah kaki: puncak benda padat terdekat yang kakinya masih bisa menapaknya (dalam tinggi langkah).
function groundAt(actor, solids, step) {
  const me = obbOf(actor);
  const y = actor.root.position.y;
  let g = 0;
  solids.forEach((o) => {
    if (o === actor || !isSolid(o)) return;
    const top = o.size.y * o.root.scale.x;
    if (top > y + step || top <= g) return;
    if (obbsOf(o).some((ob) => overlap(me, ob))) g = top;
  });
  return g;
}

/**
 * Satu langkah pejalan. input = { fwd, turn, boost, jump }. Menggeser root; kembali jarak tempuh bertanda.
 * W/S maju-mundur, A/D berputar di tempat, Shift berlari, Spasi melompat.
 */
export function stepWalker(actor, d, input, dt, solids, speedMul = 1) {
  const s = actor.root.scale.x;
  const h = actor.size.y * s;
  const walk = h * WALK_H * speedMul;
  const run = h * RUN_H * speedMul;
  const step = Math.max(14, h * STEP_FRACTION);
  const fly = !!d.flying;
  const fwdSpeed = fly ? h * FLY_SPEED_H * speedMul * (input.boost ? FLY_BOOST : 1) : (input.boost ? run : walk);
  // Terbang gaya jetpack: mouse mengarahkan (badan berbelok mulus ke arah pandang kamera, makin jauh geser makin tajam),
  // W maju ke arah itu, S mundur, A/D tetap membelokkan badan. Tanpa arah kamera: kontrol tank lama.
  if (fly && input.camFwd) {
    worldForward(actor, _f);
    const cf = input.camFwd;
    const diff = -Math.atan2(_f.x * cf.z - _f.z * cf.x, _f.x * cf.x + _f.z * cf.z);
    if (input.fwd > 0) actor.root.rotation.y += THREE.MathUtils.clamp(diff * FLY_STEER_GAIN, -FLY_TURN_RATE, FLY_TURN_RATE) * dt;
  }
  const target = input.fwd > 0 ? fwdSpeed : (input.fwd < 0 ? -fwdSpeed * 0.5 : 0);
  d.speed += (target - d.speed) * (1 - Math.exp(-(target ? 9 : 12) * dt));
  if (!input.fwd && Math.abs(d.speed) < 3) d.speed = 0;
  actor.root.rotation.y += input.turn * TURN_RATE * dt;
  worldForward(actor, _f);
  const travel = d.speed * dt;
  const ramps = solids.filter((o) => o.ramp);
  const before = { x: actor.root.position.x, z: actor.root.position.z };
  actor.root.position.x = THREE.MathUtils.clamp(actor.root.position.x + _f.x * travel, -WORLD_LIMIT, WORLD_LIMIT);
  actor.root.position.z = THREE.MathUtils.clamp(actor.root.position.z + _f.z * travel, -WORLD_LIMIT, WORLD_LIMIT);

  // Benda yang puncaknya masih terjangkau kaki (dilangkahi atau dilompati) tidak menghalangi.
  const y = actor.root.position.y;
  // Ramp: bisa dinaiki dari sisi rendah; sisi tinggi dan samping menghalangi seperti dinding.
  if (ramps.length && groundHeight(ramps, actor.root.position.x, actor.root.position.z) > Math.max(groundHeight(ramps, before.x, before.z), y) + step) {
    actor.root.position.x = before.x; actor.root.position.z = before.z; d.speed *= 0.2;
  }
  const blockers = solids.filter((o) => o !== actor && isSolid(o) && o.size.y * o.root.scale.x > y + step);
  const hit = resolve(actor, blockers, 6 + Math.abs(travel) * 2);
  if (hit && d.speed !== 0) {
    worldForward(actor, _f);
    const into = -(hit.nx * _f.x + hit.nz * _f.z) * Math.sign(d.speed);
    if (into > 0) d.speed *= 1 - Math.min(1, into) * 0.95;
  }

  // Vertikal: lompat, gravitasi, mendarat di tanah atau di atas benda rendah.
  const g = h * GRAVITY_H;
  const ground = Math.max(groundAt(actor, solids, step), ramps.length ? groundHeight(ramps, actor.root.position.x, actor.root.position.z) : 0);
  // Terbang (jetpack tak terlihat): tanpa gravitasi; Spasi/E naik, Q turun, W/S maju-mundur, A/D belok. Tetap tidak menembus:
  // yang lebih tinggi dari ketinggian sekarang menghalangi samping (blockers di atas), dan atap/tanah menjadi lantai.
  actor.root.rotation.order = 'YXZ';
  if (fly) {
    const want = ((input.climb ? 1 : 0) - (input.descend ? 1 : 0)) * h * FLY_RISE_H * (input.boost ? 1.5 : 1);
    d.vy += (want - d.vy) * (1 - Math.exp(-9 * dt));
    let ny = actor.root.position.y + d.vy * dt;
    if (ny >= FLY_CEILING) { ny = FLY_CEILING; d.vy = Math.min(d.vy, 0); }
    if (ny <= ground) {
      ny = ground; if (d.vy < 0) d.vy = 0; d.grounded = true;
      if (input.descend) d.flying = false;     // Q saat sudah di tanah: jetpack mati sendiri
    } else d.grounded = false;
    actor.root.position.y = ny;
    d.jumpHeld = !!input.jump;
    const lean = Math.min(1, Math.abs(d.speed) / Math.max(h * FLY_SPEED_H, 1)) * 0.45 * Math.sign(d.speed || 1);
    actor.root.rotation.x += (lean - actor.root.rotation.x) * (1 - Math.exp(-6 * dt));
    return travel;
  }
  actor.root.rotation.x *= Math.exp(-8 * dt);
  if (d.grounded && input.jump && !d.jumpHeld) { d.vy = Math.sqrt(2 * g * h * JUMP_H); d.grounded = false; }
  d.jumpHeld = !!input.jump;
  if (!d.grounded || actor.root.position.y > ground + 0.5) {
    d.vy -= g * dt;
    actor.root.position.y += d.vy * dt;
    if (actor.root.position.y <= ground && d.vy <= 0) { actor.root.position.y = ground; d.vy = 0; d.grounded = true; }
    else d.grounded = false;
  } else {
    actor.root.position.y = ground;
    d.vy = 0;
    d.grounded = true;
  }
  return travel;
}

/** Minifig bawaan (susunan standar LDraw) supaya orang bisa langsung ditambahkan tanpa model sendiri. */
export const MINIFIG_LDR = `0 Orang (minifig)
1 14 0 -24 0 1 0 0 0 1 0 0 0 1 3626bp01.dat
1 4 0 0 0 1 0 0 0 1 0 0 0 1 973.dat
1 1 0 32 0 1 0 0 0 1 0 0 0 1 3815.dat
1 4 -15.552 9 0 1 -0.17 0 0.17 1 0 0 0 1 3818.dat
1 4 15.552 9 0 1 0.17 0 -0.17 1 0 0 0 1 3819.dat
1 14 -23.863 26.596 -10.321 1 -0.12 0.12 0.17 0.696 -0.696 0 0.707 0.707 3820.dat
1 14 23.863 26.596 -10.321 1 0.12 -0.12 -0.17 0.696 -0.696 0 0.707 0.707 3820.dat
1 1 0 44 0 1 0 0 0 1 0 0 0 1 3816.dat
1 1 0 44 0 1 0 0 0 1 0 0 0 1 3817.dat
`;

/** Minifig dengan jubah (4524) untuk mencoba pelenturan jubah dan batas ayunan lengan. */
export const MINIFIG_CAPE_LDR = MINIFIG_LDR.replace('0 Orang (minifig)', '0 Orang berjubah') + '1 4 0 -2 0 1 0 0 0 1 0 0 0 1 4524.dat\n';

/** Pose duduk di kursi kendaraan: kaki dan lengan ke depan (memegang kemudi). */
export function poseSeated(rig) {
  if (!rig) return;
  rig.limbs.forEach((l) => {
    if (l.kind === 'cape') return;
    setAngle(l, (l.kind === 'leg' ? 1.5 : 0.85) * l.fwdSign);
  });
  rig.model.position.y = rig.baseModelY;
}
