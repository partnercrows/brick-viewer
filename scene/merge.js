// Menggabungkan mesh sebuah actor per bahan untuk mode Play (mengurangi panggilan gambar).
//
// Model LEGO terdiri dari ribuan mesh kecil (Cafe Corner: ±2.700). Setiap mesh = satu draw call di
// lintasan utama DAN satu lagi di lintasan bayangan, sehingga CPU/driver jadi penghambat dan fps
// jatuh (16 fps) padahal segitiganya sendiri tidak terlalu banyak untuk GPU. Di Play isi actor tidak
// berubah, jadi geometrinya digabung per bahan (dengan matriks keping "dipanggang") dan baru
// dikembalikan saat keluar. Roda kendaraan tidak digabung karena harus berputar sendiri.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const visibleChain = (o) => { for (let n = o; n; n = n.parent) if (!n.visible) return false; return true; };

function materialKey(m, kind) {
  return [kind, m.type, m.color ? m.color.getHex() : 0, m.opacity, m.transparent ? 1 : 0, m.side, m.roughness, m.metalness,
    m.polygonOffset ? `${m.polygonOffsetFactor}/${m.polygonOffsetUnits}` : 0, m.vertexColors ? 1 : 0, m.depthWrite ? 1 : 0].join('|');
}

/**
 * Menggabungkan semua mesh dan garis tepi yang terlihat milik `actor`, kecuali yang berada di bawah
 * salah satu node `skip` (mis. keping roda). Mengembalikan fungsi pemulih dan statistik.
 */
export function mergeActor(actor, skip = new Set()) {
  const model = actor.model;
  model.updateMatrixWorld(true);
  const inv = new THREE.Matrix4().copy(model.matrixWorld).invert();
  const rel = new THREE.Matrix4();

  const groups = new Map();         // kunci bahan -> { material, geos, lines, shadow }
  const hidden = [];
  let before = 0;
  model.traverse((n) => {
    if (!(n.isMesh || n.isLineSegments) || !n.geometry || !n.geometry.attributes.position) return;
    if (n.userData.isDecal) return;                   // label bertekstur dibiarkan apa adanya (UV tidak ikut digabung)
    if (!visibleChain(n)) return;
    for (let a = n.parent; a; a = a.parent) if (skip.has(a)) return;
    if (Array.isArray(n.material)) return;            // multi-bahan: biarkan apa adanya
    const kind = n.isLineSegments ? 'L' : 'M';
    const key = materialKey(n.material, kind);
    let g = groups.get(key);
    if (!g) { g = { material: n.material, geos: [], line: n.isLineSegments }; groups.set(key, g); }
    rel.multiplyMatrices(inv, n.matrixWorld);
    // Hanya atribut yang pasti ada di semua keping (agar mergeGeometries tidak menolak).
    const src = n.geometry;
    const ng = new THREE.BufferGeometry();
    const flat = src.index ? src.toNonIndexed() : src;
    ng.setAttribute('position', flat.attributes.position.clone());
    if (!g.line && flat.attributes.normal) ng.setAttribute('normal', flat.attributes.normal.clone());
    ng.applyMatrix4(rel);
    g.geos.push(ng);
    hidden.push({ node: n, visible: n.visible });
    before += 1;
  });

  const container = new THREE.Group();
  container.name = 'merged';
  let after = 0;
  groups.forEach((g) => {
    // Semua geometri dalam grup harus punya normal, atau semuanya tidak.
    const hasNormal = g.geos.every((x) => x.attributes.normal);
    if (!hasNormal) g.geos.forEach((x) => x.deleteAttribute('normal'));
    const merged = mergeGeometries(g.geos, false);
    g.geos.forEach((x) => x.dispose());
    if (!merged) return;
    const obj = g.line ? new THREE.LineSegments(merged, g.material) : new THREE.Mesh(merged, g.material);
    obj.castShadow = !g.line;
    obj.receiveShadow = !g.line;
    obj.frustumCulled = true;
    merged.computeBoundingSphere();
    container.add(obj);
    after += 1;
  });
  // Simpul asli yang disembunyikan juga tidak dihitung ulang matriksnya tiap frame (ribuan keping di gedung besar).
  hidden.forEach((h) => { h.node.visible = false; h.node.matrixWorldAutoUpdate = false; });
  model.add(container);
  // Cabang yang seluruh isinya sudah digabung (tak ada mesh tampak, mis. bukan roda/anggota badan yang bergerak) tidak
  // perlu dihitung ulang matriksnya tiap frame.
  const frozen = [];
  const live = (n) => {
    if (n === container) return true;
    if ((n.isMesh || n.isLineSegments || n.isSprite || n.isLight) && n.visible) return true;
    let any = false;
    n.children.forEach((c) => { if (live(c)) any = true; });
    return any;
  };
  const freeze = (n) => {
    n.children.forEach((c) => {
      if (c === container) return;
      if (!live(c)) { if (c.matrixWorldAutoUpdate) { c.matrixWorldAutoUpdate = false; frozen.push(c); } } else freeze(c);
    });
  };
  freeze(model);

  return {
    before,
    after,
    restore() {
      frozen.forEach((n) => { n.matrixWorldAutoUpdate = true; });
      hidden.forEach((h) => { h.node.visible = h.visible; h.node.matrixWorldAutoUpdate = true; });
      model.updateMatrixWorld(true);
      model.remove(container);
      container.traverse((o) => { if (o.geometry) o.geometry.dispose(); });
    },
  };
}
