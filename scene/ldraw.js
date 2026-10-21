// Pemuat model LDraw untuk halaman scene.
//
// Sengaja TIDAK mengimpor app.js (lihat docs/GAME_MODE_DESIGN.md §11): cara memuatnya disalin
// dari viewer/editor, tetapi dibungkus sebagai satu fungsi yang tidak bergantung pada
// variabel global halaman lain.
import * as THREE from 'three';
import { LDrawLoader } from 'three/addons/loaders/LDrawLoader.js';
import { localLdrawManifestReady, resolveLocalLdrawPath } from '../connectors.js';
import { resolveCoplanar } from './coplanar.js';
import { parseDocument, refsOf } from '../mpd.js';
import { attachDecals } from '../decals.js';

const PARTS_LIBRARY_PATH = 'https://raw.githubusercontent.com/gkjohnson/ldraw-parts-library/master/complete/ldraw/';
// Sama dengan viewer: di atas ambang ini smoothNormals terlalu mahal untuk thread utama.
const SMOOTH_NORMALS_TEXT_LIMIT = 70000;

const normaliseKey = (name) => String(name).replace(/\\/g, '/').replace(/^(?:parts\/|p\/|s\/)+/i, '').toLowerCase();

// Sub-berkas milik dokumen yang sedang diurai disajikan dari memori. Hanya satu dokumen yang
// diurai pada satu waktu (lihat antrean di bawah), jadi satu peta global cukup.
let subfileBlobs = null;

const manager = new THREE.LoadingManager();
manager.setURLModifier((url) => {
  const match = url.match(/(\/complete\/ldraw\/parts\/)([^/]*s\d+\.dat)(?=\?|$)/i);
  const cdnUrl = (!match || match[1].endsWith('/parts/s/')) ? url : url.replace(match[1], `${match[1]}s/`);
  const relMatch = cdnUrl.match(/\/complete\/ldraw\/(.+?)(?:\?|$)/i);
  const relPath = relMatch && relMatch[1];
  if (!relPath) return cdnUrl;
  const own = subfileBlobs && subfileBlobs.get(normaliseKey(decodeURIComponent(relPath)));
  if (own) return own;
  const localHit = resolveLocalLdrawPath(relPath);
  if (localHit) return `ldraw-library/${localHit}`;
  const canonical = relPath.replace(/^((?:(?:parts|p)\/)+)/i, (run) => {
    const segs = run.replace(/\/$/, '').split('/');
    return `${segs[segs.length - 1]}/`;
  });
  return canonical === relPath ? cdnUrl : cdnUrl.replace(relPath, canonical);
});

function registerSubfiles(text) {
  releaseSubfiles();
  const map = new Map();
  let name = null;
  let buf = [];
  const flush = () => {
    if (!name) return;
    map.set(normaliseKey(name), URL.createObjectURL(new Blob([`${buf.join('\n')}\n`], { type: 'text/plain' })));
  };
  String(text).replace(/\r\n?/g, '\n').split('\n').forEach((line) => {
    const m = line.trim().match(/^0\s+FILE\s+(.+)$/i);
    if (m) { flush(); name = m[1].trim(); buf = [line]; return; }
    if (name) buf.push(line);
  });
  flush();
  if (map.size) subfileBlobs = map;
}

function releaseSubfiles() {
  if (!subfileBlobs) return;
  subfileBlobs.forEach((u) => URL.revokeObjectURL(u));
  subfileBlobs = null;
}

// Label (decal) disimpan sebagai baris `0 !EIL_DECAL {json}` setelah baris part-nya (lihat mpd.js). LDrawLoader
// mengabaikannya, jadi dipetakan ke node hasil parse seperti di viewer: anak sebuah model dibuat satu per baris
// tipe-1 dengan urutan yang sama, lalu label dipasang sebagai anak node part-nya.
const normaliseDecalFile = (n) => String(n).replace(/\\/g, '/').toLowerCase();
function applyDecalsFromText(group, text) {
  if (!/^\s*0\s+!EIL_DECAL\s/m.test(text)) return 0;
  let doc;
  try { doc = parseDocument(text); } catch (err) { console.warn('Label dilewati:', err); return 0; }
  const files = new Map(doc.files.map((f) => [normaliseDecalFile(f.name), f]));
  let attached = 0;
  const walk = (node, file, depth) => {
    if (depth > 8) return;
    const kids = node.children.filter((c) => c.userData && c.userData.fileName !== undefined);
    let from = 0;
    refsOf(file).forEach((ref) => {
      const want = normaliseDecalFile(ref.file);
      let k = -1;
      for (let i = from; i < kids.length; i += 1) {
        if (normaliseDecalFile(kids[i].userData.fileName) === want) { k = i; break; }
      }
      if (k < 0) return;
      const kid = kids[k];
      from = k + 1;
      if (ref.decals && ref.decals.length) attached += attachDecals(kid, ref.decals).length;
      const sub = files.get(want);
      if (sub) walk(kid, sub, depth + 1);
    });
  };
  walk(group, doc.files[0], 0);
  return attached;
}

let loaderPromise = null;
function getLoader() {
  if (!loaderPromise) {
    loaderPromise = (async () => {
      // Manifest lokal harus siap sebelum parse apa pun, kalau tidak semua part ke CDN.
      await localLdrawManifestReady.catch(() => {});
      const loader = new LDrawLoader(manager);
      loader.setPartsLibraryPath(PARTS_LIBRARY_PATH);
      try { await loader.preloadMaterials(`${PARTS_LIBRARY_PATH}LDConfig.ldr`); } catch { /* material bawaan */ }
      return loader;
    })();
  }
  return loaderPromise;
}

// Dua parse tidak boleh berjalan bersamaan karena peta sub-berkas dipakai bersama.
let queue = Promise.resolve();

/**
 * Mengurai teks LDraw/MPD menjadi Group berdiri tegak (Y ke atas), alasnya di y = 0 dan
 * pusat alasnya di x = z = 0. Satuan LDU.
 */
export function parseLDraw(text) {
  const job = queue.then(async () => {
    const loader = await getLoader();
    registerSubfiles(text);
    loader.smoothNormals = text.length <= SMOOTH_NORMALS_TEXT_LIMIT;
    try {
      const raw = await new Promise((resolve, reject) => loader.parse(text, resolve, reject));
      raw.rotation.x = Math.PI; // LDraw: Y ke bawah
      const holder = new THREE.Group();
      holder.add(raw);
      holder.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(holder);
      raw.position.set(-(box.min.x + box.max.x) / 2, -box.min.y, -(box.min.z + box.max.z) / 2);
      holder.traverse((n) => {
        if (!n.isMesh) return;
        n.castShadow = true;
        n.receiveShadow = true;
        // Kepingan bening sering sebidang dengan keping buram di belakangnya (mis. huruf merah bening
        // pada papan putih); tanpa bias, keduanya berebut kedalaman dan berkedip saat kamera bergerak.
        (Array.isArray(n.material) ? n.material : [n.material]).forEach((m) => {
          if (m && m.transparent && !m.polygonOffset) {
            m.polygonOffset = true;
            m.polygonOffsetFactor = -2;
            m.polygonOffsetUnits = -8;
          }
        });
      });
      // Permukaan sebidang yang bertumpuk dipisahkan sedikit supaya tidak berkedip (lihat coplanar.js).
      holder.userData.coplanar = resolveCoplanar(holder);
      // Setelah coplanar (label memang sebidang dengan permukaan keping); berlaku untuk Part maupun submodel.
      holder.userData.decals = applyDecalsFromText(raw, text);
      return holder;
    } finally {
      releaseSubfiles();
    }
  });
  queue = job.catch(() => {});
  return job;
}
