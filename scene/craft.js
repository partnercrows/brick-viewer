// Perahu dan pesawat. Keduanya memakai model gerak sendiri (bukan sepeda-roda seperti mobil):
//  - Perahu meluncur di atas perairan (actor bergerak "water"), melambat pelan, bergoyang naik-turun, dan tidak bisa keluar air.
//  - Pesawat berakselerasi di tanah, lepas landas bila cukup cepat dan naik, lalu terbang 3D (naik/turun, miring saat belok).
// Sikap (pitch/roll) diterapkan pada holder model supaya tabrakan dan jalur (yang hanya memakai yaw root) tetap sama.
import * as THREE from 'three';
import { resolve, obbOf, isSolid } from './collision.js';
import { worldForward } from './drive.js';
import { WORLD_HALF } from './world.js';

export const WATER_TOP = 8;          // tinggi permukaan air (pelat 3811 = 8 LDU)
const SEA_LIMIT = WORLD_HALF;
const SKY_LIMIT = 9000;

const _f = new THREE.Vector3();
const _q1 = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _c = new THREE.Vector3();
const _p = new THREE.Vector3();

/** Pusat actor (x, z) berada di atas salah satu perairan? */
export function inWater(x, z, waters, margin = 0) {
  return waters.some((w) => {
    const o = obbOf(w);
    const dx = x - o.cx;
    const dz = z - o.cz;
    return Math.abs(dx * o.ux + dz * o.uz) <= o.hx / 0.92 - margin && Math.abs(dx * o.vx + dz * o.vz) <= o.hz / 0.92 - margin;
  });
}

export function createCraft(actor) {
  const v = actor.vehicle;
  const f = v.forwardVec || new THREE.Vector3(0, 0, 1);
  const len = Math.abs(f.x) * (v.modelSize ? v.modelSize.x : actor.size.x) + Math.abs(f.z) * (v.modelSize ? v.modelSize.z : actor.size.z);
  const plane = actor.motion === 'plane';
  // Panjang "efektif": 0,7 x panjang ini = kecepatan jelajah (dipakai speedometer dan suara).
  const length = (len * (plane ? 1.3 : 0.9)) / 0.7;
  return {
    speed: 0, steer: 0, wheelbase: len * 0.6, length, craft: true, plane,
    pitch: 0, roll: 0, bobT: Math.random() * 6, alt: 0, grounded: true, braking: false, stranded: false,
  };
}

/** Sikap (pitch di sumbu lateral, roll di sumbu depan) mengelilingi pusat model, lewat holder model. */
export function applyAttitude(actor, pitch, roll) {
  const v = actor.vehicle;
  const f = v.forwardVec;
  const lat = new THREE.Vector3(-f.z, 0, f.x);
  _q1.setFromAxisAngle(lat, pitch);
  _q2.setFromAxisAngle(new THREE.Vector3(f.x, 0, f.z), roll);
  actor.model.quaternion.copy(_q1).multiply(_q2);
  const piv = actor.pivot || { x: 0, z: 0 };
  _c.copy(v.modelCentre);
  _p.copy(_c).applyQuaternion(actor.model.quaternion);
  actor.model.position.set(-piv.x + (_c.x - _p.x), _c.y - _p.y, -piv.z + (_c.z - _p.z));
}

export function resetAttitude(actor) {
  const piv = actor.pivot || { x: 0, z: 0 };
  actor.model.quaternion.identity();
  actor.model.position.set(-piv.x, 0, -piv.z);
}

const ease = (cur, target, rate, dt) => cur + (target - cur) * (1 - Math.exp(-rate * dt));

/** Perahu: input = { fwd, turn, boost }. Kembali jarak tempuh bertanda. */
export function stepBoat(actor, d, input, dt, solids, speedMul, waters) {
  const s = actor.root.scale.x;
  const cruise = d.length * 0.7 * s * speedMul;
  const top = cruise * (input.boost ? 1.5 : 1);
  d.speed += input.fwd * top * 0.55 * dt;
  d.speed *= Math.exp(-(input.fwd ? 0.5 : 0.32) * dt);
  d.speed = THREE.MathUtils.clamp(d.speed, -top * 0.3, top);
  if (!input.fwd && Math.abs(d.speed) < 2) d.speed = 0;

  const frac = Math.min(Math.abs(d.speed) / Math.max(cruise, 1), 1.4);
  const rate = input.turn * (0.18 + 0.9 * Math.min(frac, 1)) * (d.speed >= 0 ? 1 : -1);
  actor.root.rotation.y += rate * dt;
  worldForward(actor, _f);
  const travel = d.speed * dt;
  const p = actor.root.position;
  const prev = { x: p.x, z: p.z };
  p.x = THREE.MathUtils.clamp(p.x + _f.x * travel, -SEA_LIMIT, SEA_LIMIT);
  p.z = THREE.MathUtils.clamp(p.z + _f.z * travel, -SEA_LIMIT, SEA_LIMIT);
  const hit = resolve(actor, solids, 6 + Math.abs(travel) * 2);
  if (hit && d.speed !== 0) d.speed *= 0.6;

  // Tetap di perairan: bila langkah baru keluar air, coba geser di satu sumbu saja, jika tidak, berhenti.
  if (waters.length) {
    const mg = Math.min(obbOf(actor).hx, obbOf(actor).hz) * 0.9;
    const okAt = () => { const o = obbOf(actor); return inWater(o.cx, o.cz, waters, mg); };
    if (!okAt()) {
      const nx = p.x; const nz = p.z;
      p.x = prev.x; p.z = nz;
      if (!okAt()) {
        p.x = nx; p.z = prev.z;
        if (!okAt()) { p.x = prev.x; p.z = prev.z; }
      }
      d.speed *= 0.5;
    }
  }

  // Goyang di air: naik-turun, olengan pelan, dan miring ke arah belokan; haluan sedikit terangkat saat melaju.
  d.bobT += dt;
  const bob = Math.sin(d.bobT * 2.1) * (1.2 + 2.2 * Math.min(frac, 1));
  d.roll = ease(d.roll, Math.sin(d.bobT * 1.3) * 0.025 - input.turn * 0.09 * Math.min(frac, 1), 4, dt);
  d.pitch = ease(d.pitch, Math.sin(d.bobT * 1.7) * 0.02 + 0.05 * Math.min(frac, 1), 3, dt);
  p.y = (waters.length ? WATER_TOP : 0) + bob;
  applyAttitude(actor, d.pitch, d.roll);
  return travel;
}

/** Sikap perahu yang berjalan di jalur (tanpa pengemudi). */
export function floatBoat(actor, d, speed, turn, dt, onWater) {
  const s = actor.root.scale.x;
  const frac = Math.min(Math.abs(speed) / Math.max(d.length * 0.7 * s, 1), 1.4);
  d.bobT += dt;
  d.roll = ease(d.roll, Math.sin(d.bobT * 1.3) * 0.025 - turn * 0.09 * Math.min(frac, 1), 4, dt);
  d.pitch = ease(d.pitch, Math.sin(d.bobT * 1.7) * 0.02 + 0.05 * Math.min(frac, 1), 3, dt);
  actor.root.position.y = (onWater ? WATER_TOP : 0) + Math.sin(d.bobT * 2.1) * (1.2 + 2.2 * Math.min(frac, 1));
  applyAttitude(actor, d.pitch, d.roll);
}

/** Pesawat: input = { fwd, turn, boost, climb, descend }. */
export function stepPlane(actor, d, input, dt, solids, speedMul) {
  const s = actor.root.scale.x;
  const cruise = d.length * 0.7 * s * speedMul;
  const top = cruise * (input.boost ? 1.6 : 1);
  const p = actor.root.position;
  const airborne = p.y > 0.5;
  const takeoff = cruise * 0.55;
  const stall = cruise * 0.38;

  if (input.fwd > 0) d.speed += top * (airborne ? 0.5 : 0.35) * dt;
  else if (input.fwd < 0) d.speed -= top * 0.7 * dt;
  d.speed *= Math.exp(-(input.fwd ? 0.12 : (airborne ? 0.12 : 0.55)) * dt);
  d.speed = THREE.MathUtils.clamp(d.speed, 0, top);
  if (!input.fwd && !airborne && d.speed < 3) d.speed = 0;

  const frac = Math.min(d.speed / Math.max(cruise, 1), 1.6);
  // Naik/turun: di tanah baru bisa terangkat bila sudah cukup cepat.
  const climb = (input.climb ? 1 : 0) - (input.descend ? 1 : 0);
  let targetPitch = 0;
  if (airborne || (climb > 0 && d.speed >= takeoff)) {
    targetPitch = climb * 0.6;
    if (d.speed < stall) targetPitch = Math.min(targetPitch, -0.25 * (1 - d.speed / stall));   // kehabisan tenaga: moncong turun
  }
  d.pitch = ease(d.pitch, targetPitch, 2.4, dt);

  // Belok: miring (roll) lalu yaw mengikuti kemiringan; di tanah belok jauh lebih lambat.
  const bank = -input.turn * 0.6 * Math.min(1, d.speed / Math.max(cruise * 0.5, 1)) * (airborne ? 1 : 0.15);
  d.roll = ease(d.roll, bank, 3.2, dt);
  const yawRate = input.turn * (airborne ? 0.4 + 0.8 * Math.min(frac, 1) : 0.9 * Math.min(frac * 1.5, 1));
  actor.root.rotation.y += yawRate * dt;

  worldForward(actor, _f);
  const travel = d.speed * Math.cos(d.pitch) * dt;
  p.x = THREE.MathUtils.clamp(p.x + _f.x * travel, -SKY_LIMIT, SKY_LIMIT);
  p.z = THREE.MathUtils.clamp(p.z + _f.z * travel, -SKY_LIMIT, SKY_LIMIT);

  let y = p.y;
  if (airborne || (climb > 0 && d.speed >= takeoff)) {
    y += Math.sin(d.pitch) * d.speed * dt;
    if (d.speed < stall) y -= (1 - d.speed / stall) * cruise * 0.5 * dt;     // kehilangan daya angkat
  }
  if (y <= 0) {
    y = 0;
    if (d.pitch < 0) d.pitch = ease(d.pitch, 0, 6, dt);
    if (d.speed > 0 && !input.fwd) d.speed *= Math.exp(-0.6 * dt);          // mendarat: roda menggesek
    d.roll = ease(d.roll, 0, 6, dt);
  }
  p.y = y;

  // Terbang melewati gedung rendah: hanya yang puncaknya di atas perut pesawat yang menghalangi.
  const blockers = solids.filter((o) => o !== actor && isSolid(o) && o.size.y * o.root.scale.x > p.y + 6);
  const hit = resolve(actor, blockers, 6 + Math.abs(travel) * 2);
  if (hit && d.speed > 0) d.speed *= 0.7;

  d.alt = p.y;
  d.grounded = p.y <= 0.5;
  applyAttitude(actor, d.grounded ? d.pitch * 0.4 : d.pitch, d.roll);
  return travel;
}

/** Sikap pesawat yang terbang di jalur otomatis (naik dari tanah, terbang pada ketinggian, turun di ujung). */
export function flyPlanePath(actor, d, r, alt, dt) {
  const len = r.curve.length;
  const run = 500;
  const smooth = (t) => { const x = THREE.MathUtils.clamp(t, 0, 1); return x * x * (3 - 2 * x); };
  const sFromStart = r.dir > 0 ? r.s : len - r.s;
  const sToEnd = r.curve.closed ? Infinity : (r.dir > 0 ? len - r.s : r.s);
  const target = alt * smooth(sFromStart / run) * (r.curve.closed ? 1 : smooth(sToEnd / run));
  const y = ease(actor.root.position.y, target, 3, dt);
  const climbRate = (y - actor.root.position.y) / Math.max(dt, 1e-3);
  actor.root.position.y = y;
  const pitch = Math.atan2(climbRate, Math.max(r.speed, 1));
  d.pitch = ease(d.pitch, THREE.MathUtils.clamp(pitch, -0.5, 0.5), 4, dt);
  const sc = actor.root.scale.x;
  const bank = THREE.MathUtils.clamp(-(r.steer || 0) * 1.4, -0.6, 0.6);
  d.roll = ease(d.roll, bank, 3, dt);
  d.alt = y;
  applyAttitude(actor, d.pitch, d.roll);
  return sc;
}
