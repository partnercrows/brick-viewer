// Menghapus kedip (z-fighting) akibat permukaan sebidang yang saling tumpang tindih.
//
// Model LEGO sering menumpuk keping yang bidang depannya persis sama (mis. plate putih dan plate
// merah bening pada papan hotel Cafe Corner). Dua segitiga sebidang dari keping berbeda
// menghasilkan kedalaman yang sama sampai pembulatan GPU, sehingga siapa yang tampil berganti-ganti
// saat kamera bergerak. Bias kedalaman per bahan tidak cukup karena kedua keping bisa berbahan sama.
//
// Di sini permukaan yang berebut dicari satu kali saat model dimuat, lalu segitiga "pecundang"
// digeser sedikit (EPS) ke dalam, menjauhi arah hadapnya, sehingga pemenangnya selalu sama.
// Keping bening menang atas yang buram: huruf merah tetap terlihat di atas papan putih.
import * as THREE from 'three';

const EPS = 0.04;          // LDU; jauh di atas resolusi kedalaman GPU, tak terlihat mata
const CELL = 40;           // sel hash spasial pada bidang
const AREA_MIN = 0.05;
const TOUCH = 0.02;        // sentuhan tepi tidak dihitung tumpang tindih

const _v = new THREE.Vector3();

function collectTriangles(holder) {
  const tris = [];
  const meshes = [];
  holder.updateMatrixWorld(true);
  holder.traverse((m) => {
    if (!m.isMesh || !m.geometry || !m.geometry.attributes.position) return;
    const g = m.geometry;
    if (g.index) return;                 // LDrawLoader menghasilkan geometri tanpa indeks
    const pos = g.attributes.position;
    const mat = Array.isArray(m.material) ? m.material[0] : m.material;
    const trans = !!(mat && mat.transparent);
    const mi = meshes.length;
    meshes.push(m);
    const nor = g.attributes.normal;
    for (let t = 0; t + 2 < pos.count; t += 3) {
      const p = [];
      for (let k = 0; k < 3; k += 1) {
        _v.fromBufferAttribute(pos, t + k).applyMatrix4(m.matrixWorld);
        p.push(_v.x, _v.y, _v.z);
      }
      const ux = p[3] - p[0]; const uy = p[4] - p[1]; const uz = p[5] - p[2];
      const wx = p[6] - p[0]; const wy = p[7] - p[1]; const wz = p[8] - p[2];
      let nx = uy * wz - uz * wy; let ny = uz * wx - ux * wz; let nz = ux * wy - uy * wx;
      const len = Math.hypot(nx, ny, nz);
      if (len / 2 < AREA_MIN) continue;
      nx /= len; ny /= len; nz /= len;
      // Arah hadap mengikuti normal vertex (lebih dapat dipercaya daripada urutan titik): sebagian
      // segitiga LDraw berurutan terbalik.
      if (nor) {
        let sx = 0; let sy = 0; let sz = 0;
        for (let k = 0; k < 3; k += 1) { sx += nor.getX(t + k); sy += nor.getY(t + k); sz += nor.getZ(t + k); }
        _v.set(sx, sy, sz).transformDirection(m.matrixWorld);
        if (nx * _v.x + ny * _v.y + nz * _v.z < 0) { nx = -nx; ny = -ny; nz = -nz; }
      }
      tris.push({ mi, t, p, n: [nx, ny, nz], d: nx * p[0] + ny * p[1] + nz * p[2], trans, rank: 0 });
    }
  });
  return { tris, meshes };
}

// Arah bidang dinormalkan (n dan -n sama) untuk pengelompokan.
function planeKey(tr) {
  let [nx, ny, nz] = tr.n;
  let d = tr.d;
  if (nx < -1e-6 || (Math.abs(nx) < 1e-6 && (ny < -1e-6 || (Math.abs(ny) < 1e-6 && nz < 0)))) { nx = -nx; ny = -ny; nz = -nz; d = -d; }
  return `${nx.toFixed(3)},${ny.toFixed(3)},${nz.toFixed(3)}|${d.toFixed(1)}`;
}

// Koordinat 2D segitiga pada bidang (basis ortonormal dari normal).
function basis(n) {
  const a = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  let u = [n[1] * a[2] - n[2] * a[1], n[2] * a[0] - n[0] * a[2], n[0] * a[1] - n[1] * a[0]];
  const ul = Math.hypot(...u);
  u = u.map((x) => x / ul);
  const v = [n[1] * u[2] - n[2] * u[1], n[2] * u[0] - n[0] * u[2], n[0] * u[1] - n[1] * u[0]];
  return { u, v };
}

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

// Dua segitiga 2D tumpang tindih dengan luas positif? (SAT dengan toleransi sentuh)
function overlap2D(A, B) {
  for (const T of [A, B]) {
    for (let i = 0; i < 3; i += 1) {
      const j = (i + 1) % 3;
      const ex = T[j][0] - T[i][0];
      const ey = T[j][1] - T[i][1];
      const nx = -ey; const ny = ex;
      const l = Math.hypot(nx, ny) || 1;
      let a0 = Infinity; let a1 = -Infinity; let b0 = Infinity; let b1 = -Infinity;
      for (const q of A) { const s = (q[0] * nx + q[1] * ny) / l; a0 = Math.min(a0, s); a1 = Math.max(a1, s); }
      for (const q of B) { const s = (q[0] * nx + q[1] * ny) / l; b0 = Math.min(b0, s); b1 = Math.max(b1, s); }
      if (a1 <= b0 + TOUCH || b1 <= a0 + TOUCH) return false;
    }
  }
  return true;
}

/**
 * Mencari dan memisahkan permukaan sebidang yang menghadap sama dan saling tumpang tindih.
 * Mengubah posisi vertex (menggandakan geometri meshnya lebih dulu bila perlu).
 * @returns {{triangles:number, planes:number, overlaps:number, moved:number, meshesCloned:number, ms:number}}
 */
export function resolveCoplanar(holder) {
  const t0 = performance.now();
  const { tris, meshes } = collectTriangles(holder);
  const groups = new Map();
  tris.forEach((tr, i) => {
    const k = planeKey(tr);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(i);
  });

  let overlaps = 0;
  groups.forEach((ids) => {
    if (ids.length < 2) return;
    const meshIds = new Set(ids.map((i) => tris[i].mi));
    if (meshIds.size < 2) return;
    const nrm = tris[ids[0]].n;
    const { u, v } = basis(nrm);
    const flat = new Map();
    const cells = new Map();
    ids.forEach((i) => {
      const tr = tris[i];
      const pts = [0, 1, 2].map((k) => { const q = [tr.p[k * 3], tr.p[k * 3 + 1], tr.p[k * 3 + 2]]; return [dot(q, u), dot(q, v)]; });
      flat.set(i, pts);
      const xs = pts.map((q) => q[0]); const ys = pts.map((q) => q[1]);
      for (let cx = Math.floor(Math.min(...xs) / CELL); cx <= Math.floor(Math.max(...xs) / CELL); cx += 1) {
        for (let cy = Math.floor(Math.min(...ys) / CELL); cy <= Math.floor(Math.max(...ys) / CELL); cy += 1) {
          const key = `${cx},${cy}`;
          if (!cells.has(key)) cells.set(key, []);
          cells.get(key).push(i);
        }
      }
    });
    const seen = new Set();
    cells.forEach((list) => {
      for (let a = 0; a < list.length; a += 1) {
        for (let b = a + 1; b < list.length; b += 1) {
          const i = list[a]; const j = list[b];
          const A = tris[i]; const B = tris[j];
          if (A.mi === B.mi) continue;
          if (dot(A.n, B.n) < 0.5) continue;            // saling membelakangi: tak berebut
          const key = i < j ? i * 4194304 + j : j * 4194304 + i;
          if (seen.has(key)) continue;
          seen.add(key);
          if (!overlap2D(flat.get(i), flat.get(j))) continue;
          overlaps += 1;
          // Pemenang: bening menang atas buram; selebihnya yang peringkatnya lebih rendah ditimpa.
          let win = A; let lose = B;
          if (B.trans && !A.trans) { win = B; lose = A; }
          else if (A.trans === B.trans && B.rank > A.rank) { win = B; lose = A; }
          if (lose.rank <= win.rank) lose.rank = win.rank + 1;
        }
      }
    });
  });

  // Terapkan: geser segitiga pecundang ke dalam (berlawanan arah hadapnya) sejauh rank * EPS.
  const byMesh = new Map();
  tris.forEach((tr) => { if (tr.rank > 0) { if (!byMesh.has(tr.mi)) byMesh.set(tr.mi, []); byMesh.get(tr.mi).push(tr); } });
  let moved = 0;
  const inv = new THREE.Matrix4();
  const dir = new THREE.Vector3();
  byMesh.forEach((list, mi) => {
    const mesh = meshes[mi];
    mesh.geometry = mesh.geometry.clone();      // geometri bagian disimpan di cache loader dan dipakai bersama
    const pos = mesh.geometry.attributes.position;
    inv.copy(mesh.matrixWorld).invert();
    list.forEach((tr) => {
      dir.set(-tr.n[0], -tr.n[1], -tr.n[2]).transformDirection(inv).multiplyScalar(EPS * tr.rank);
      for (let k = 0; k < 3; k += 1) pos.setXYZ(tr.t + k, pos.getX(tr.t + k) + dir.x, pos.getY(tr.t + k) + dir.y, pos.getZ(tr.t + k) + dir.z);
      moved += 1;
    });
    pos.needsUpdate = true;
    mesh.geometry.computeBoundingSphere();
    mesh.geometry.computeBoundingBox();
  });
  return {
    triangles: tris.length, planes: groups.size, overlaps, moved, meshesCloned: byMesh.size, ms: Math.round(performance.now() - t0),
  };
}
