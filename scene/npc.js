// NPC: orang (minifig) yang bergerak sendiri saat Main. Setiap NPC memilih kegiatan acak (berdiri, jalan-jalan, melambai,
// bekerja, menoleh) dengan bobot menurut perannya, atau satu kegiatan tetap bila pengguna memilihnya. Jalan memakai
// stepWalker yang sama dengan pemain, jadi tidak menembus bangunan, kendaraan, tiang, atau NPC lain.
import * as THREE from 'three';
import { stepWalker, animateRig, poseGesture } from './person.js';
import { worldForward } from './drive.js';
import { WORLD_HALF } from './world.js';

export const NPC_ACTIVITIES = {
  auto: 'Acak',
  idle: 'Berdiri diam',
  wander: 'Jalan-jalan',
  wave: 'Melambai',
  work: 'Bekerja (memalu)',
  look: 'Menoleh sekeliling',
};

const WORLD_LIMIT = WORLD_HALF - 50;
const rnd = (a, b) => a + Math.random() * (b - a);

// Susunan minifig standar LDraw dengan warna dan atribut per peran.
function minifig({ name, torso, legs, hips = legs, head = '3626bp01', gear = null, arms = torso }) {
  const lines = [`0 ${name}`,
    `1 14 0 -24 0 1 0 0 0 1 0 0 0 1 ${head}.dat`,
    `1 ${torso} 0 0 0 1 0 0 0 1 0 0 0 1 973.dat`,
    `1 ${hips} 0 32 0 1 0 0 0 1 0 0 0 1 3815.dat`,
    `1 ${arms} -15.552 9 0 1 -0.17 0 0.17 1 0 0 0 1 3818.dat`,
    `1 ${arms} 15.552 9 0 1 0.17 0 -0.17 1 0 0 0 1 3819.dat`,
    '1 14 -23.863 26.596 -10.321 1 -0.12 0.12 0.17 0.696 -0.696 0 0.707 0.707 3820.dat',
    '1 14 23.863 26.596 -10.321 1 0.12 -0.12 -0.17 0.696 -0.696 0 0.707 0.707 3820.dat',
    `1 ${legs} 0 44 0 1 0 0 0 1 0 0 0 1 3816.dat`,
    `1 ${legs} 0 44 0 1 0 0 0 1 0 0 0 1 3817.dat`];
  if (gear) lines.push(`1 ${gear[1]} 0 -24 0 1 0 0 0 1 0 0 0 1 ${gear[0]}.dat`);
  return lines.join(String.fromCharCode(10)) + String.fromCharCode(10);
}

// weights: bobot kegiatan acak; speed: pengali kecepatan jalan; scale: ukuran relatif (anak lebih kecil).
export const NPC_ROLES = {
  polisi: { label: 'Polisi', scale: 1, speed: 0.55, weights: { idle: 2, wander: 5, look: 3, wave: 1, work: 0 }, ldr: minifig({ name: 'Polisi', torso: 272, legs: 272, gear: ['3624', 0] }) },
  dokter: { label: 'Dokter', scale: 1, speed: 0.5, weights: { idle: 3, wander: 4, look: 2, wave: 2, work: 0 }, ldr: minifig({ name: 'Dokter', torso: 15, legs: 15, head: '3626bp03', gear: ['3901', 6] }) },
  pekerja: { label: 'Pekerja bangunan', scale: 1, speed: 0.5, weights: { idle: 1, wander: 2, look: 1, wave: 0, work: 6 }, ldr: minifig({ name: 'Pekerja bangunan', torso: 25, legs: 1, gear: ['3833', 14] }) },
  murid: { label: 'Anak sekolah', scale: 0.82, speed: 0.75, weights: { idle: 1, wander: 6, look: 1, wave: 3, work: 0 }, ldr: minifig({ name: 'Anak sekolah', torso: 15, legs: 272, head: '3626bp04', gear: ['3901', 0] }) },
  koki: { label: 'Koki', scale: 1, speed: 0.45, weights: { idle: 2, wander: 2, look: 1, wave: 1, work: 5 }, ldr: minifig({ name: 'Koki', torso: 15, legs: 0, gear: ['3896', 15] }) },
  pemadam: { label: 'Petugas pemadam', scale: 1, speed: 0.6, weights: { idle: 3, wander: 3, look: 3, wave: 1, work: 2 }, ldr: minifig({ name: 'Petugas pemadam', torso: 4, legs: 0, gear: ['3834', 4] }) },
  petani: { label: 'Petani', scale: 1, speed: 0.45, weights: { idle: 2, wander: 3, look: 1, wave: 1, work: 5 }, ldr: minifig({ name: 'Petani', torso: 2, legs: 1, gear: ['3629', 19] }) },
  kurir: { label: 'Kurir paket', scale: 1, speed: 0.8, weights: { idle: 1, wander: 7, look: 2, wave: 2, work: 0 }, ldr: minifig({ name: 'Kurir paket', torso: 14, legs: 0, gear: ['4485', 1] }) },
  turis: { label: 'Turis', scale: 1, speed: 0.4, weights: { idle: 2, wander: 4, look: 5, wave: 3, work: 0 }, ldr: minifig({ name: 'Turis', torso: 5, legs: 1, head: '3626bp05', gear: ['3625', 25] }) },
  badut: { label: 'Badut', scale: 1, speed: 0.7, weights: { idle: 1, wander: 5, look: 2, wave: 5, work: 0 }, ldr: minifig({ name: 'Badut', torso: 14, legs: 4, arms: 25, head: '3626bp05', gear: ['3901', 4] }) },
  pesulap: { label: 'Pesulap', scale: 1, speed: 0.45, weights: { idle: 3, wander: 2, look: 2, wave: 5, work: 1 }, ldr: minifig({ name: 'Pesulap', torso: 0, legs: 0, head: '3626bp03', gear: ['3878', 0] }) },
  penjualEs: { label: 'Penjual es krim', scale: 1, speed: 0.5, weights: { idle: 3, wander: 3, look: 1, wave: 3, work: 2 }, ldr: minifig({ name: 'Penjual es krim', torso: 13, legs: 15, head: '3626bp08', gear: ['4485', 15] }) },
  penjaga: { label: 'Penjaga toko', scale: 1, speed: 0.4, weights: { idle: 5, wander: 2, look: 2, wave: 3, work: 1 }, ldr: minifig({ name: 'Penjaga toko', torso: 1, legs: 0, head: '3626bp08', gear: ['3625', 0] }) },
};

export const NPC_DEFAULT = () => ({ on: true, role: 'polisi', mode: 'auto', radius: 500 });

function pickActivity(npc) {
  if (npc.mode && npc.mode !== 'auto') return npc.mode;
  const w = (NPC_ROLES[npc.role] || NPC_ROLES.polisi).weights;
  const entries = Object.entries(w).filter(([, v]) => v > 0);
  let r = Math.random() * entries.reduce((s, [, v]) => s + v, 0);
  for (const [k, v] of entries) { r -= v; if (r <= 0) return k; }
  return 'idle';
}

export function createNpcState(actor) {
  return { act: 'idle', left: rnd(0.3, 2.5), t: Math.random() * 10, home: { x: actor.root.position.x, z: actor.root.position.z }, target: null, last: null, lastT: 0, stuck: 0, dir: 1 };
}

const _f = new THREE.Vector3();

/** Satu langkah NPC. `d` = pengemudi jalan (createWalker), `solids` = semua actor padat. */
export function stepNpc(actor, st, d, dt, solids) {
  const cfg = actor.npc;
  const role = NPC_ROLES[cfg.role] || NPC_ROLES.polisi;
  st.t += dt;
  st.left -= dt;
  const pos = actor.root.position;
  const input = { fwd: 0, turn: 0, boost: false, jump: false };

  if (st.left <= 0 || (st.act === 'wander' && !st.target)) {
    st.act = pickActivity(cfg);
    st.stuck = 0;
    st.target = null;
    if (st.act === 'wander') {
      const r = (cfg.radius || 500) * rnd(0.3, 1);
      const ang = rnd(0, Math.PI * 2);
      st.target = {
        x: THREE.MathUtils.clamp(st.home.x + Math.cos(ang) * r, -WORLD_LIMIT, WORLD_LIMIT),
        z: THREE.MathUtils.clamp(st.home.z + Math.sin(ang) * r, -WORLD_LIMIT, WORLD_LIMIT),
      };
      st.left = 14;
    } else {
      st.left = { idle: rnd(2, 6), wave: rnd(2, 4), work: rnd(4, 9), look: rnd(3, 6) }[st.act] || 3;
      st.dir = Math.random() < 0.5 ? -1 : 1;
    }
    st.last = { x: pos.x, z: pos.z }; st.lastT = st.t;
  }

  if (st.act === 'wander' && st.target) {
    const dx = st.target.x - pos.x;
    const dz = st.target.z - pos.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 30) { st.left = 0; st.target = null; } else {
      worldForward(actor, _f);
      const theta = Math.atan2(_f.z * dx - _f.x * dz, _f.x * dx + _f.z * dz);
      input.turn = THREE.MathUtils.clamp(theta * 3, -1, 1);
      input.fwd = Math.abs(theta) < 0.9 ? 1 : 0.0;
      // Macet (terhalang) = ganti kegiatan.
      if (st.t - st.lastT > 0.8) {
        if (Math.hypot(pos.x - st.last.x, pos.z - st.last.z) < 8) st.stuck += 1; else st.stuck = 0;
        st.last = { x: pos.x, z: pos.z }; st.lastT = st.t;
        if (st.stuck >= 2) { st.left = 0; st.target = null; st.act = 'idle'; }
      }
    }
  } else if (st.act === 'look') {
    input.turn = Math.sin(st.t * 1.1) * 0.35 * st.dir;
  }

  const steps = Math.max(1, Math.ceil(dt / (1 / 60)));
  for (let i = 0; i < steps; i += 1) stepWalker(actor, d, input, dt / steps, solids, role.speed);
  if (st.act === 'wave' || st.act === 'work') {
    d.speed = 0;
    poseGesture(actor.rig, st.act, st.t);
  } else {
    animateRig(actor, actor.rig, d.speed, !d.grounded, dt);
  }
}
