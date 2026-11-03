// Benda berputar di tempat (kincir, bianglala, baling-baling, piringan): seluruh objek atau keping pilihan berputar
// mengelilingi pusatnya pada sumbu X, Y, atau Z. Hanya jalan saat Main; posisi dasar disimpan dan dikembalikan.
import * as THREE from 'three';

// upright: daftar kelompok keping (nomor keping) yang ikut mengorbit tetapi tidak ikut berputar, mis. gondola bianglala yang
// tetap tegak; titik gantungnya = tengah atas kotak kelompok itu.
// swing > 0: mengayun bolak-balik seperti bandul (amplitudo derajat; speed = frekuensi sudut); hinge 'top' = engsel di tepi atas.
export const SPIN_DEFAULT = () => ({ mode: 'off', axis: 'y', speed: 45, parts: [], swing: 0, hinge: 'center', upright: [] });

const AXES = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
const _r = new THREE.Quaternion();
const _v = new THREE.Vector3();

/** Simpul yang akan berputar: seluruh anak-anak langsung model, atau keping yang dipilih. */
function spinNodes(actor) {
  const s = actor.spin;
  if (!s || s.mode === 'off') return [];
  if (s.mode === 'parts') return (s.parts || []).map((i) => actor.parts[i]).filter(Boolean);
  const raw = actor.model.children.find((c) => c.userData && c.userData.fileName !== undefined) || actor.model.children[0];
  return raw ? raw.children.filter((c) => c.userData && c.userData.fileName !== undefined) : [];
}

export function prepareSpin(actor) {
  const nodes = spinNodes(actor);
  if (!nodes.length) return null;
  const { root } = actor;
  const saved = { p: root.position.clone(), q: root.quaternion.clone(), s: root.scale.clone() };
  root.position.set(0, 0, 0); root.quaternion.identity(); root.scale.set(1, 1, 1);
  root.updateMatrixWorld(true);
  try {
    const union = new THREE.Box3();
    nodes.forEach((n) => union.union(new THREE.Box3().setFromObject(n)));
    if (union.isEmpty()) return null;
    const hub = union.getCenter(new THREE.Vector3());
    if (actor.spin.hinge === 'top') hub.y = union.max.y;
    const axis = new THREE.Vector3(...(AXES[actor.spin.axis] || AXES.y));
    const pivotOf = new Map();       // simpul -> titik gantung dunia (kelompok tegak)
    (actor.spin.upright || []).forEach((group) => {
      const gn = group.map((i) => actor.parts[i]).filter(Boolean);
      const gb = new THREE.Box3();
      gn.forEach((n) => gb.union(new THREE.Box3().setFromObject(n)));
      if (gb.isEmpty()) return;
      const c = gb.getCenter(new THREE.Vector3());
      const pv = new THREE.Vector3(c.x, gb.max.y, c.z);
      gn.forEach((n) => pivotOf.set(n, pv));
    });
    const items = nodes.map((node) => {
      node.parent.updateWorldMatrix(true, false);
      const inv = new THREE.Matrix4().copy(node.parent.matrixWorld).invert();
      return {
        node,
        pivotLocal: pivotOf.has(node) ? pivotOf.get(node).clone().applyMatrix4(inv) : null,
        hingeLocal: hub.clone().applyMatrix4(inv),
        axis: axis.clone().transformDirection(inv).normalize(),
        basePos: node.position.clone(),
        baseQuat: node.quaternion.clone(),
      };
    });
    return { items, angle: 0, theta: 0, swing: THREE.MathUtils.degToRad(Math.abs(actor.spin.swing) || 0), speed: THREE.MathUtils.degToRad(actor.spin.speed || 0) };
  } finally {
    root.position.copy(saved.p); root.quaternion.copy(saved.q); root.scale.copy(saved.s);
    root.updateMatrixWorld(true);
  }
}

export function stepSpin(rig, dt) {
  if (!rig) return;
  rig.angle += rig.speed * dt;
  rig.theta = rig.swing ? rig.swing * Math.sin(rig.angle) : rig.angle;
  rig.items.forEach((it) => {
    _r.setFromAxisAngle(it.axis, rig.theta);
    if (it.pivotLocal) {
      // Tegak: titik gantungnya mengorbit seperti keping lain, tetapi arah keping tidak berputar.
      _v.copy(it.pivotLocal).sub(it.hingeLocal).applyQuaternion(_r).add(it.hingeLocal).sub(it.pivotLocal).add(it.basePos);
      it.node.position.copy(_v);
      it.node.quaternion.copy(it.baseQuat);
      return;
    }
    _v.copy(it.basePos).sub(it.hingeLocal).applyQuaternion(_r).add(it.hingeLocal);
    it.node.position.copy(_v);
    it.node.quaternion.copy(_r).multiply(it.baseQuat);
  });
}

export function resetSpin(rig) {
  if (!rig) return;
  rig.items.forEach((it) => { it.node.position.copy(it.basePos); it.node.quaternion.copy(it.baseQuat); });
  rig.angle = 0; rig.theta = 0;
}

export const spinNodesOf = (rig) => (rig ? rig.items.map((i) => i.node) : []);
