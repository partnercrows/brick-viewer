// Label (decal) teks yang menempel di permukaan sebuah part, dipakai bersama oleh editor dan
// viewer. Format penyimpanannya ada di mpd.js (`0 !EIL_DECAL {json}` setelah baris part).
//
// Label berupa bidang tipis bertekstur yang jadi ANAK node part, dalam ruang lokal part
// (satuan LDU, sumbu Y ke bawah seperti LDraw). Jadi ia ikut bergeser, berputar, dan
// beranimasi bersama partnya tanpa perhitungan tambahan, dan di viewer ikut terekam video.
//
// Bidang ditempel di salah satu dari enam sisi kotak pembatas part, lalu digeser (u, v) dan
// diputar (rot) di permukaan itu. Kotak pembatasnya diukur dari geometri, jadi label di
// submodel/grup menempel di sisi seluruh grup.
import * as THREE from 'three';

export const DECAL_DEFAULTS = Object.freeze({
  type: 'text',
  text: 'LABEL',
  font: 'Arial',
  bold: true,
  italic: false,
  color: '#ffffff',
  bg: '', // '' = transparan
  outline: '', // '' = tanpa garis tepi huruf
  face: 'z+',
  u: 0, // geser mendatar di permukaan (LDU)
  v: 0, // geser tegak di permukaan (LDU)
  h: 16, // tinggi seluruh label (LDU); 20 LDU = 1 stud
  rot: 0, // derajat, memutar di permukaan
});

// Normal sisi dan arah "atas" teks pada sisi itu, dalam ruang lokal part. Sumbu Y LDraw
// mengarah ke bawah, jadi "atas" untuk sisi samping adalah -Y.
export const DECAL_FACES = Object.freeze({
  'z+': { label: 'Sisi +Z', n: [0, 0, 1], up: [0, -1, 0] },
  'z-': { label: 'Sisi −Z', n: [0, 0, -1], up: [0, -1, 0] },
  'x+': { label: 'Sisi +X', n: [1, 0, 0], up: [0, -1, 0] },
  'x-': { label: 'Sisi −X', n: [-1, 0, 0], up: [0, -1, 0] },
  'y-': { label: 'Atas', n: [0, -1, 0], up: [0, 0, -1] },
  'y+': { label: 'Bawah', n: [0, 1, 0], up: [0, 0, 1] },
});

const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
const str = (v, fallback) => (typeof v === 'string' ? v : fallback);

const IMAGE_SRC = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

/** Isi apa pun (mis. dari berkas yang diedit tangan) dipaksa jadi label yang aman dirender. */
export function normalizeDecal(raw) {
  const d = { ...DECAL_DEFAULTS, ...(raw || {}) };
  if (raw && raw.type === 'image') {
    return {
      type: 'image',
      src: typeof raw.src === 'string' && raw.src.length < 4_000_000 && IMAGE_SRC.test(raw.src) ? raw.src : '',
      ar: Math.min(50, Math.max(0.02, num(raw.ar, 1))), // lebar / tinggi gambar
      face: DECAL_FACES[d.face] ? d.face : 'z+',
      u: num(d.u, 0),
      v: num(d.v, 0),
      h: Math.min(2000, Math.max(1, num(raw.h, 24))),
      rot: num(d.rot, 0),
    };
  }
  return {
    type: 'text',
    text: str(d.text, DECAL_DEFAULTS.text).slice(0, 400),
    font: str(d.font, DECAL_DEFAULTS.font).replace(/["';{}]/g, '').slice(0, 60) || 'Arial',
    bold: !!d.bold,
    italic: !!d.italic,
    color: str(d.color, DECAL_DEFAULTS.color),
    bg: str(d.bg, ''),
    outline: str(d.outline, ''),
    face: DECAL_FACES[d.face] ? d.face : 'z+',
    u: num(d.u, 0),
    v: num(d.v, 0),
    h: Math.min(2000, Math.max(1, num(d.h, 16))),
    rot: num(d.rot, 0),
  };
}

// --- Gambar ---
// Gambar disimpan UTUH di dalam baris label (data URL), supaya berkas MPD tetap satu berkas
// yang bisa dipindahkan. Karena itu gambar diperkecil lebih dulu: label seukuran beberapa stud
// tidak butuh lebih dari ini, dan satu baris berisi puluhan MB akan memberatkan semuanya.
const IMAGE_MAX_SIDE = 640;
const IMAGE_MAX_BYTES = 1_500_000;
const imageCache = new Map(); // data URL -> HTMLImageElement yang sudah terdekode

function loadImage(src) {
  if (imageCache.has(src)) return Promise.resolve(imageCache.get(src));
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => { imageCache.set(src, img); resolve(img); };
    img.onerror = () => reject(new Error('gambar tidak bisa dibaca'));
    img.src = src;
  });
}

/** File gambar pengguna -> { src, ar } siap disimpan di label (diperkecil, PNG bila perlu alpha). */
export async function imageFileToDecalData(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    const keepAlpha = /png|webp|gif|svg/i.test(file.type);
    let side = IMAGE_MAX_SIDE;
    for (;;) {
      const scale = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const h = Math.max(1, Math.round(img.naturalHeight * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!keepAlpha) { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h); }
      ctx.drawImage(img, 0, 0, w, h);
      const src = keepAlpha ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', 0.88);
      if (src.length <= IMAGE_MAX_BYTES || side <= 96) return { src, ar: w / h };
      side = Math.floor(side * 0.7);
    }
  } finally {
    URL.revokeObjectURL(url);
    imageCache.delete(url);
  }
}

const MAX_CANVAS = 4096;
const BASE_PX = 96;

/** Menggambar teks (boleh banyak baris) ke canvas yang pas dengan isinya. */
export function renderTextCanvas(decal) {
  const d = normalizeDecal(decal);
  const lines = d.text.split('\n');
  const probe = document.createElement('canvas').getContext('2d');
  const fontOf = (px) => `${d.italic ? 'italic ' : ''}${d.bold ? 'bold ' : ''}${px}px ${d.font}, sans-serif`;
  let px = BASE_PX;
  const measure = () => {
    probe.font = fontOf(px);
    const widest = Math.max(...lines.map((l) => probe.measureText(l || ' ').width));
    const pad = d.bg ? px * 0.35 : px * 0.12;
    return { pad, w: Math.ceil(widest + pad * 2), lineH: px * 1.2 };
  };
  let m = measure();
  if (m.w > MAX_CANVAS) { px = Math.floor(px * (MAX_CANVAS / m.w)); m = measure(); }
  const h = Math.ceil(m.lineH * lines.length + m.pad * 2);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(8, m.w);
  canvas.height = Math.max(8, Math.min(MAX_CANVAS, h));
  const ctx = canvas.getContext('2d');
  if (d.bg) {
    ctx.fillStyle = d.bg;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.font = fontOf(px);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  lines.forEach((line, i) => {
    const x = canvas.width / 2;
    const y = m.pad + m.lineH * (i + 0.5);
    if (d.outline) {
      ctx.lineWidth = px * 0.1;
      ctx.strokeStyle = d.outline;
      ctx.strokeText(line, x, y);
    }
    ctx.fillStyle = d.color;
    ctx.fillText(line, x, y);
  });
  return canvas;
}

/**
 * Kotak pembatas geometri sebuah node dalam ruang LOKAL node itu (transformnya sendiri tidak
 * ikut). Label dan garis tepi tidak dihitung: label bukan volume, garis hanya hiasan.
 */
export function localBoxOf(node) {
  const box = new THREE.Box3();
  const scratch = new THREE.Box3();
  const walk = (n, matrix) => {
    if (n.userData && n.userData.isDecal) return;
    if (n.isMesh && n.geometry) {
      if (!n.geometry.boundingBox) n.geometry.computeBoundingBox();
      if (n.geometry.boundingBox) box.union(scratch.copy(n.geometry.boundingBox).applyMatrix4(matrix));
    }
    n.children.forEach((child) => {
      if (child.isLineSegments) return;
      child.updateMatrix();
      walk(child, new THREE.Matrix4().multiplyMatrices(matrix, child.matrix));
    });
  };
  walk(node, new THREE.Matrix4());
  return box;
}

/** Bidang bertekstur untuk satu label, sudah diposisikan di ruang lokal part. */
export function buildDecalMesh(decal, localBox) {
  if (!localBox || localBox.isEmpty()) return null;
  const d = normalizeDecal(decal);
  const isImage = d.type === 'image';
  if (isImage && !d.src) return null;
  let aspect;
  let texture;
  if (isImage) {
    aspect = d.ar;
    texture = new THREE.Texture();
  } else {
    const canvas = renderTextCanvas(d);
    aspect = canvas.width / canvas.height;
    texture = new THREE.CanvasTexture(canvas);
  }
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;

  const height = d.h;
  const width = height * aspect;
  const material = new THREE.MeshStandardMaterial({
    map: texture,
    // Sedikit memancarkan cahaya sendiri: tanpa ini teks putih tampil abu-abu di bawah
    // pencahayaan studio, padahal warna branding harus tetap setia pada yang dipilih.
    emissive: 0xffffff,
    emissiveMap: texture,
    emissiveIntensity: 0.45,
    transparent: true,
    roughness: 0.55,
    metalness: 0,
    depthWrite: false,
    // Menempel pada permukaan yang sama: tanpa offset kedalaman, label dan part saling
    // berebut piksel (z-fighting) dan teks berkedip.
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(width, height), material);
  mesh.userData.isDecal = true;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.renderOrder = 2;
  if (isImage) {
    // Gambar didekode async: bidangnya disembunyikan sampai teksturnya benar-benar ada, kalau
    // tidak yang tampak sesaat adalah kotak putih polos.
    const show = (img) => {
      if (mesh.userData.disposed) return;
      texture.image = img;
      texture.needsUpdate = true;
      mesh.visible = true;
    };
    const cached = imageCache.get(d.src);
    if (cached) show(cached);
    else {
      mesh.visible = false;
      loadImage(d.src).then(show).catch((err) => console.warn('Label gambar gagal dimuat:', err));
    }
  }

  const face = DECAL_FACES[d.face];
  const n = new THREE.Vector3(...face.n);
  const up = new THREE.Vector3(...face.up);
  const right = new THREE.Vector3().crossVectors(up, n); // arah baca teks dilihat dari luar
  const center = localBox.getCenter(new THREE.Vector3());
  const axis = face.n[0] ? 'x' : face.n[1] ? 'y' : 'z';
  center[axis] = (face.n[0] || face.n[1] || face.n[2]) > 0 ? localBox.max[axis] : localBox.min[axis];
  center.addScaledVector(n, 0.4).addScaledVector(right, d.u).addScaledVector(up, d.v);

  const q = new THREE.Quaternion().setFromAxisAngle(n, THREE.MathUtils.degToRad(d.rot));
  const r = right.clone().applyQuaternion(q);
  const u = up.clone().applyQuaternion(q);
  mesh.position.copy(center);
  mesh.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(r, u, n));
  return mesh;
}

export function disposeDecalMesh(mesh) {
  mesh.userData.disposed = true;
  mesh.geometry?.dispose();
  mesh.material?.map?.dispose();
  mesh.material?.dispose();
}

/**
 * Sisi part yang paling menghadap kamera. Label hanya terlihat dari luar permukaannya, jadi
 * sisi bawaan yang asal (+Z) sering berakhir di belakang part - label "tidak muncul" padahal
 * ada. Memakai sisi yang sedang terlihat membuat label baru langsung tampak.
 */
export function faceTowardCamera(node, cameraPosition) {
  node.updateWorldMatrix(true, false);
  const box = localBoxOf(node);
  if (box.isEmpty()) return DECAL_DEFAULTS.face;
  const centre = box.getCenter(new THREE.Vector3()).applyMatrix4(node.matrixWorld);
  const toCamera = cameraPosition.clone().sub(centre).normalize();
  let best = DECAL_DEFAULTS.face;
  let bestScore = -Infinity;
  Object.entries(DECAL_FACES).forEach(([key, f]) => {
    const n = new THREE.Vector3(...f.n).transformDirection(node.matrixWorld);
    const score = n.dot(toCamera);
    if (score > bestScore) { bestScore = score; best = key; }
  });
  return best;
}

/** Pasang semua label sebuah part sebagai anak node-nya; mengembalikan mesh yang dibuat. */
export function attachDecals(node, decals) {
  if (!decals || !decals.length) return [];
  const box = localBoxOf(node);
  const made = [];
  decals.forEach((decal) => {
    const mesh = buildDecalMesh(decal, box);
    if (mesh) { node.add(mesh); made.push(mesh); }
  });
  return made;
}

/** Lepas semua label dari node (mis. sebelum dibangun ulang atau saat pratinjau dibatalkan). */
export function detachDecals(node) {
  node.children.filter((c) => c.userData && c.userData.isDecal).forEach((c) => {
    node.remove(c);
    disposeDecalMesh(c);
  });
}
