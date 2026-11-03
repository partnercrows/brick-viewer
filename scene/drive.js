// Kendali kendaraan (Fase 3): model kinematik "sepeda", tanpa fisika.
//
// Titik asal root actor = pivot = tengah poros belakang. Kendaraan maju sepanjang arah
// depannya; belok mengubah arah menurut jarak sumbu roda (L): dyaw = v / L * tan(steer).
// Putaran yaw positif mengelilingi sumbu Y ke atas = belok KIRI, apa pun arah depannya.
import * as THREE from 'three';
import { rollWheels } from './vehicle.js';
import { resolve, obbOf } from './collision.js';
import { WORLD_HALF } from './world.js';

const AXIS_Y = new THREE.Vector3(0, 1, 0);
const CRUISE_FRACTION = 0.7;     // kecepatan jelajah = panjang kendaraan x ini per detik
const FRICTION = 1.1;            // per detik; jelajah = akselerasi / gesekan
const BOOST = 1.6;
const ROCKET = 3.4;              // pengali batas kecepatan saat roket pelangi menyala
const REVERSE_LIMIT = 0.5;
const STEER_MAX_SLOW = 0.62;     // radian, sudut roda depan maksimum saat pelan
const STEER_MAX_FAST = 0.28;     // dan saat ngebut
const STEER_EASE = 7;            // per detik
let steerMul = 1;                // pengali kepekaan kemudi dari pengaturan
export function setSteerSensitivity(m) { steerMul = m; }
const BRAKE = 6;                 // per detik
const GRAVITY = 600;             // LDU/dtk^2 saat melayang di atas ramp (sengaja ringan supaya lompatan terlihat)
const WORLD_LIMIT = WORLD_HALF;   // tepi tanah (lihat world.js)

export function createDriver(actor) {
  const v = actor.vehicle;
  const f = v.forwardVec;
  const along = (w) => w.centreWorld.x * f.x + w.centreWorld.z * f.z;
  const avg = (list) => list.reduce((a, w) => a + along(w), 0) / list.length;
  const front = v.wheels.filter((w) => w.steers);
  const rear = v.wheels.filter((w) => !w.steers);
  const length = Math.abs(f.x) > Math.abs(f.z) ? v.modelSize.x : v.modelSize.z;
  let wheelbase = front.length && rear.length ? avg(front) - avg(rear) : 0;
  if (!(wheelbase > length * 0.15)) wheelbase = length * 0.6; // tanpa roda depan/belakang yang jelas
  return { speed: 0, steer: 0, wheelbase, length };
}

/** Arah depan kendaraan di dunia (satuan, mendatar). */
export function worldForward(actor, out = new THREE.Vector3()) {
  return out.copy(actor.vehicle.forwardVec).applyAxisAngle(AXIS_Y, actor.root.rotation.y).setY(0).normalize();
}

const _f = new THREE.Vector3();

/** Tinggi permukaan ramp (actor ber-`ramp`) di titik dunia (x, z); 0 bila tidak ada ramp di situ. Sisi rendah ramp = -X lokal. */
export function groundHeight(ramps, x, z) {
  let h = 0;
  for (const r of ramps) {
    const o = obbOf(r);
    const s = r.root.scale.x;
    const dx = x - o.cx; const dz = z - o.cz;
    const lx = dx * o.ux + dz * o.uz;
    const lz = dx * o.vx + dz * o.vz;
    const hx = (r.size.x * s) / 2; const hz = (r.size.z * s) / 2;
    if (Math.abs(lx) > hx || Math.abs(lz) > hz) continue;
    h = Math.max(h, r.root.position.y + r.size.y * s * (lx + hx) / (2 * hx));
  }
  return h;
}

/** Memiringkan actor (hidung naik bila pitch > 0) mengelilingi sumbu mendatar tegak lurus arah depan modelnya. */
function setPitch(actor, pitch) {
  const f = actor.vehicle.forwardVec;
  actor.root.rotation.order = 'YXZ';
  if (Math.abs(f.z) >= Math.abs(f.x)) { actor.root.rotation.x = -pitch * Math.sign(f.z); actor.root.rotation.z = 0; }
  else { actor.root.rotation.z = pitch * Math.sign(f.x); actor.root.rotation.x = 0; }
}

// Naik ramp dan melompat: poros belakang mengikuti permukaan, hidung mengikuti kemiringan antara poros belakang dan depan.
// Meninggalkan ujung atas ramp sambil menanjak = melayang (kecepatan naik terakhir) sampai mendarat.
function stepVertical(actor, d, dt, ramps) {
  const s = actor.root.scale.x;
  const pos = actor.root.position;
  worldForward(actor, _f);
  const wb = d.wheelbase * s;
  const rear = groundHeight(ramps, pos.x, pos.z);
  const front = groundHeight(ramps, pos.x + _f.x * wb, pos.z + _f.z * wb);
  let target;
  if (d.air) {
    d.vy -= GRAVITY * dt;
    pos.y += d.vy * dt;
    target = Math.atan2(d.vy, Math.max(Math.abs(d.speed), 60)) * Math.sign(d.speed || 1);
    if (pos.y <= rear) { pos.y = rear; d.air = false; d.vy = 0; }
  } else {
    const gv = (rear - pos.y) / dt;
    if (rear < pos.y - 0.5 && d.gv > 40) { d.air = true; d.vy = d.gv; pos.y += d.vy * dt; } else { pos.y = rear; d.gv = gv; }
    target = Math.atan2(front - rear, wb);
    if (Math.abs(d.speed) < 1) target = Math.atan2(front - rear, wb);
  }
  d.pitch = (d.pitch || 0) + (target - (d.pitch || 0)) * (1 - Math.exp(-14 * dt));
  if (Math.abs(d.pitch) < 0.0005 && !ramps.length) d.pitch = 0;
  setPitch(actor, d.pitch);
}

/**
 * Maju satu langkah. `input` = { fwd: -1..1, turn: -1..1 (kiri positif), brake, boost }.
 * @returns jarak tempuh bertanda (LDU dunia) pada langkah ini
 */
export function stepDriver(actor, d, input, dt, solids, speedMul = 1) {
  const s = actor.root.scale.x;
  const cruise = d.length * s * CRUISE_FRACTION * speedMul;
  // Roket: dorongan maju terus dengan batas kecepatan beberapa kali lipat; setelah padam kecepatan turun halus.
  const top = cruise * (input.boost ? BOOST : 1) * (input.rocket ? ROCKET : 1);
  const fwd = input.rocket ? 1 : input.fwd;

  d.speed += fwd * top * (input.rocket ? FRICTION * 1.6 : FRICTION) * dt;
  d.speed *= Math.exp(-(fwd ? FRICTION : FRICTION * 1.4) * dt);
  if (input.brake && !input.rocket) d.speed *= Math.exp(-BRAKE * dt);
  if (!fwd && Math.abs(d.speed) < 3) d.speed = 0;
  if (d.speed > top) d.speed += (top - d.speed) * (1 - Math.exp(-1.5 * dt));
  d.speed = Math.max(d.speed, -top * REVERSE_LIMIT);

  const fast = Math.min(Math.abs(d.speed) / Math.max(cruise, 1), 1);
  const maxSteer = (STEER_MAX_SLOW + (STEER_MAX_FAST - STEER_MAX_SLOW) * fast) / Math.max(1, Math.abs(d.speed) / Math.max(cruise, 1));
  d.steer += (input.turn * maxSteer - d.steer) * (1 - Math.exp(-STEER_EASE * dt));

  // Arah baru dihitung dulu, lalu bergerak sepanjang arah itu (model sepeda nyata: roda depan membelokkan,
  // laju putar mengikuti jarak sumbu roda, bukan dipaksa ke laju tetap).
  actor.root.rotation.y += (d.speed / (d.wheelbase * s)) * Math.tan(d.steer) * steerMul * dt;
  const travel = d.speed * dt;
  const ramps = solids.filter((o) => o.ramp);
  const before = ramps.length ? { x: actor.root.position.x, z: actor.root.position.z } : null;
  worldForward(actor, _f);
  actor.root.position.x = THREE.MathUtils.clamp(actor.root.position.x + _f.x * travel, -WORLD_LIMIT, WORLD_LIMIT);
  actor.root.position.z = THREE.MathUtils.clamp(actor.root.position.z + _f.z * travel, -WORLD_LIMIT, WORLD_LIMIT);

  // Didorong keluar dari penghalang; kecepatan berkurang menurut seberapa tegak lurus
  // benturannya, sehingga gesekan miring hanya memperlambat sedikit.
  const hit = resolve(actor, solids, 6 + Math.abs(travel) * 2);
  if (hit && d.speed !== 0) {
    worldForward(actor, _f);
    const into = -(hit.nx * _f.x + hit.nz * _f.z) * Math.sign(d.speed);
    if (into > 0) d.speed *= 1 - Math.min(1, into) * 0.95;
  }

  if (before && !d.air) {
    // Ramp hanya bisa dinaiki dari sisi rendahnya: sisi tinggi dan sisi samping adalah dinding.
    const wb = d.wheelbase * s;
    const pos = actor.root.position;
    const lift = (x, z, fx, fz) => groundHeight(ramps, x + fx * wb, z + fz * wb) - groundHeight(ramps, before.x + fx * wb, before.z + fz * wb);
    worldForward(actor, _f);
    const limit = 30 * s;
    if (lift(pos.x, pos.z, 0, 0) > limit || lift(pos.x, pos.z, _f.x, _f.z) > limit) {
      pos.x = before.x; pos.z = before.z;
      d.speed *= 0.2;
    }
  }
  if (ramps.length || d.air || actor.root.position.y !== 0 || d.pitch) stepVertical(actor, d, dt, ramps);

  rollWheels(actor.vehicle, travel / s, d.steer);
  return travel;
}
