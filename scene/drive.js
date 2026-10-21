// Kendali kendaraan (Fase 3): model kinematik "sepeda", tanpa fisika.
//
// Titik asal root actor = pivot = tengah poros belakang. Kendaraan maju sepanjang arah
// depannya; belok mengubah arah menurut jarak sumbu roda (L): dyaw = v / L * tan(steer).
// Putaran yaw positif mengelilingi sumbu Y ke atas = belok KIRI, apa pun arah depannya.
import * as THREE from 'three';
import { rollWheels } from './vehicle.js';
import { resolve } from './collision.js';

const AXIS_Y = new THREE.Vector3(0, 1, 0);
const CRUISE_FRACTION = 0.7;     // kecepatan jelajah = panjang kendaraan x ini per detik
const FRICTION = 1.1;            // per detik; jelajah = akselerasi / gesekan
const BOOST = 1.6;
const REVERSE_LIMIT = 0.5;
const STEER_MAX_SLOW = 0.62;     // radian, sudut roda depan maksimum saat pelan
const STEER_MAX_FAST = 0.4;      // dan saat ngebut
const STEER_EASE = 16;           // per detik (cepat tanggap, seperti setir bertenaga)
const ARCADE_YAW = 2.3;          // rad/dtk: laju belok minimum saat setir penuh (ala game), dikali pengali kemudi
let steerMul = 1;                // pengali kepekaan kemudi dari pengaturan
export function setSteerSensitivity(m) { steerMul = m; }
const BRAKE = 6;                 // per detik
const WORLD_LIMIT = 1950;        // tepi tanah (setengah GROUND_SIZE dikurangi margin)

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

/**
 * Maju satu langkah. `input` = { fwd: -1..1, turn: -1..1 (kiri positif), brake, boost }.
 * @returns jarak tempuh bertanda (LDU dunia) pada langkah ini
 */
export function stepDriver(actor, d, input, dt, solids, speedMul = 1) {
  const s = actor.root.scale.x;
  const cruise = d.length * s * CRUISE_FRACTION * speedMul;
  const top = cruise * (input.boost ? BOOST : 1);

  d.speed += input.fwd * top * FRICTION * dt;
  d.speed *= Math.exp(-(input.fwd ? FRICTION : FRICTION * 1.4) * dt);
  if (input.brake) d.speed *= Math.exp(-BRAKE * dt);
  if (!input.fwd && Math.abs(d.speed) < 3) d.speed = 0;
  d.speed = THREE.MathUtils.clamp(d.speed, -top * REVERSE_LIMIT, top);

  const fast = Math.min(Math.abs(d.speed) / Math.max(cruise, 1), 1);
  const maxSteer = STEER_MAX_SLOW + (STEER_MAX_FAST - STEER_MAX_SLOW) * fast;
  d.steer += (input.turn * maxSteer - d.steer) * (1 - Math.exp(-STEER_EASE * dt));

  // Arah baru dihitung dulu, lalu bergerak sepanjang arah itu. Model sepeda saja terasa berat untuk kendaraan panjang
  // (jarak sumbu besar = belok lambat), jadi laju belok dijamin sedikitnya ARCADE_YAW saat setir penuh dan sudah melaju.
  const bike = (d.speed / (d.wheelbase * s)) * Math.tan(d.steer);
  const arcade = (d.steer / Math.max(maxSteer, 1e-3)) * ARCADE_YAW * steerMul
    * Math.min(1, Math.abs(d.speed) / Math.max(cruise * 0.25, 1)) * Math.sign(d.speed)
    * (input.brake && input.turn ? 1.5 : 1);     // rem tangan + belok = putar lebih tajam
  actor.root.rotation.y += (Math.abs(arcade) > Math.abs(bike) ? arcade : bike * steerMul) * dt;
  const travel = d.speed * dt;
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

  rollWheels(actor.vehicle, travel / s, d.steer);
  return travel;
}
