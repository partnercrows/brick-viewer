// Actor "Orang" (minifig): berjalan, berlari, dan melompat dengan ayunan kaki dan lengan.
//
// Kerangka dikenali dari nama part LDraw (kaki 3816/3817, lengan 3818/3819, tangan 3820), lalu tiap anggota badan
// diputar di sendinya (bahu/pinggul) mengelilingi sumbu mendatar tegak lurus arah depan. Tidak ada kerangka tulang:
// putaran dihitung langsung pada node part (posisi dan kuarternion dasar disimpan supaya bisa dikembalikan).
import * as THREE from 'three';
import { resolve, obbOf, obbsOf, overlap, isSolid } from './collision.js';
import { worldForward } from './drive.js';

const WORLD_LIMIT = 1950;
const WALK_H = 1.9;          // kecepatan jalan = tinggi badan x ini per detik
const RUN_H = 3.6;           // lari (Shift)
const TURN_RATE = 3.2;       // rad/detik
const JUMP_H = 1.1;          // tinggi lompatan = tinggi badan x ini
const GRAVITY_H = 14;        // gravitasi = tinggi badan x ini per detik kuadrat
const STEP_FRACTION = 0.3;   // benda setinggi ini atau lebih rendah dilangkahi/diinjak

const LIMB = [
  [/^381[67]/, 'leg'],
  [/^381[89]/, 'arm'],
  [/^3820/, 'hand'],
];
const baseName = (p) => String(p.userData.fileName || '').toLowerCase().replace(/\.dat$/, '');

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
      const hit = LIMB.find(([re]) => re.test(name));
      if (!hit) return;
      const box = new THREE.Box3().setFromObject(part);
      if (box.isEmpty()) return;
      const c = box.getCenter(new THREE.Vector3());
      const side = Math.sign(c.clone().sub(centre).dot(lat)) || 1;
      limbs.push({ part, kind: hit[1], side, box, centre: c });
    });
    // Sendi: kaki dan lengan berputar di ujung atasnya; tangan ikut lengan di sisi yang sama.
    limbs.forEach((l) => {
      let top = null;
      if (l.kind === 'hand') {
        const arm = limbs.find((o) => o.kind === 'arm' && o.side === l.side);
        top = arm ? new THREE.Vector3(arm.centre.x, arm.box.max.y - 3, arm.centre.z) : null;
      } else {
        top = new THREE.Vector3(l.centre.x, l.box.max.y - (l.kind === 'leg' ? 2 : 3), l.centre.z);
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
    });
    return { limbs: usable, phase: 0, bob: 0, model, baseModelY: model.position.y };
  } finally {
    root.position.copy(saved.p); root.quaternion.copy(saved.q); root.scale.copy(saved.s);
    root.updateMatrixWorld(true);
  }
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
export function poseRig(rig, phase, amp, air = 0) {
  if (!rig) return;
  const swing = Math.sin(phase) * amp * 0.75;
  rig.limbs.forEach((l) => {
    let a;
    if (l.kind === 'leg') a = l.side * swing - air * 0.55;
    else a = -l.side * swing * 1.15 + air * 2.3;
    setAngle(l, a);
  });
  // badan naik-turun sedikit tiap langkah
  rig.model.position.y = rig.baseModelY + Math.abs(Math.cos(phase)) * amp * 3;
}

export function resetRig(rig) {
  if (!rig) return;
  rig.limbs.forEach((l) => { l.part.position.copy(l.basePos); l.part.quaternion.copy(l.baseQuat); });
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
  poseRig(rig, rig.phase, Math.max(amp, 0.0001) * (1 - rig.air * 0.6), rig.air);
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
  const target = input.fwd > 0 ? (input.boost ? run : walk) : (input.fwd < 0 ? -walk * 0.5 : 0);
  d.speed += (target - d.speed) * (1 - Math.exp(-(target ? 9 : 12) * dt));
  if (!input.fwd && Math.abs(d.speed) < 3) d.speed = 0;

  actor.root.rotation.y += input.turn * TURN_RATE * dt;
  worldForward(actor, _f);
  const travel = d.speed * dt;
  actor.root.position.x = THREE.MathUtils.clamp(actor.root.position.x + _f.x * travel, -WORLD_LIMIT, WORLD_LIMIT);
  actor.root.position.z = THREE.MathUtils.clamp(actor.root.position.z + _f.z * travel, -WORLD_LIMIT, WORLD_LIMIT);

  // Benda yang puncaknya masih terjangkau kaki (dilangkahi atau dilompati) tidak menghalangi.
  const y = actor.root.position.y;
  const blockers = solids.filter((o) => o !== actor && isSolid(o) && o.size.y * o.root.scale.x > y + step);
  const hit = resolve(actor, blockers, 6 + Math.abs(travel) * 2);
  if (hit && d.speed !== 0) {
    worldForward(actor, _f);
    const into = -(hit.nx * _f.x + hit.nz * _f.z) * Math.sign(d.speed);
    if (into > 0) d.speed *= 1 - Math.min(1, into) * 0.95;
  }

  // Vertikal: lompat, gravitasi, mendarat di tanah atau di atas benda rendah.
  const g = h * GRAVITY_H;
  const ground = groundAt(actor, solids, step);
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
