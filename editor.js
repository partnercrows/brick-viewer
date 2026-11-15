// EIL Bricks — Editor MPD, Fase 1: rasa navigasi viewport.
//
// Sengaja BERDIRI SENDIRI dari app.js. Perakit/perekam sudah jalan dan kameranya sudah
// ditala lama (jadwal follow-cam, ratchet sapuan, dsb.); editor butuh kamera dengan
// perilaku berbeda — tombol kiri harus bisa dipakai seleksi, dan pengguna harus boleh
// melihat dari bawah lantai. Menyatukan keduanya berarti satu set kontrol harus
// melayani dua kebutuhan yang bertentangan, jadi editor memakai scene + kamera sendiri.
// Yang dibagi lewat modul hanyalah hal yang tidak punya dua jawaban: resolusi berkas
// part LDraw lokal (connectors.js).
//
// Referensi perilaku navigasi: source LeoCAD (common/camera.cpp, common/lc_view.cpp,
// common/lc_shortcuts.cpp). Yang diadopsi dan yang TIDAK, beserta alasannya, dicatat di
// masing-masing tempat di bawah supaya tidak ada angka yang tampak sembarangan.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { LDrawLoader } from 'three/addons/loaders/LDrawLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { localLdrawManifestReady, resolveLocalLdrawPath } from './connectors.js';
import {
  parseDocument, serializeDocument, refsOf, rootFileNames, findFile, isSubfileRef, refToLine,
  setRefColour, setRefFile, translateRef, removeRefs, addRef, snapshotDocument, restoreDocument,
  mergeDocumentAsGroup, ungroupRef, groupRefs, rotateRefsAbout, setRefDecals,
} from './mpd.js';
import {
  DECAL_DEFAULTS, DECAL_FACES, normalizeDecal, attachDecals, detachDecals, localBoxOf, imageFileToDecalData, faceTowardCamera,
} from './decals.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { initTracer } from './tracer.js';
import { readModelText } from './io.js';

const PARTS_LIBRARY_PATH = 'https://raw.githubusercontent.com/gkjohnson/ldraw-parts-library/master/complete/ldraw/';
const STUDIO_COLOR = 0xc1d4d7;
const SKY_RADIUS = 12000;
// Satu stud LDraw = 20 LDU. Petak sebesar itu adalah kisi yang benar-benar dipakai part
// saat dipasang, jadi berguna bukan cuma sebagai hiasan — Fase 2 akan memakai angka yang
// sama untuk snapping geser.
const STUD_LDU = 20;

// --- DOM ---
const viewportEl = document.getElementById('viewport');
const emptyStateEl = document.getElementById('emptyState');
const fileInputEl = document.getElementById('fileInput');
const selInfoEl = document.getElementById('selInfo');
const zoomReadoutEl = document.getElementById('zoomReadout');
const gridMenuItemEl = document.getElementById('miGrid');
const edgesMenuItemEl = document.getElementById('miToggleEdges');
const fileChooserEl = document.getElementById('fileChooser');
const fileChoicesEl = document.getElementById('fileChoices');

// Edge lines (LDraw's optional/edge-line data) come baked into every loaded part as
// separate LineSegments nodes, always visible until now — the viewer has a toggle for
// this (showEdges), the editor didn't. Applied in prepareLeaf/buildInlineGeometry at
// build time and re-applied on workspace switch (see activateWorkspace).
let edgesVisible = true;

// --- Scene ---
const scene = new THREE.Scene();

// Langit dan lantai memakai material tak-tersinari yang sama seperti viewer, supaya
// keduanya benar-benar sewarna setelah tone mapping (material tersinari akan tampak
// beda walau hex-nya identik). depthWrite dimatikan agar lantai selalu menimpa langit
// dan tidak ada garis rambut di horizon.
const skyMat = new THREE.MeshBasicMaterial({ color: STUDIO_COLOR, side: THREE.BackSide, toneMapped: true });
skyMat.depthWrite = false;
const skySphere = new THREE.Mesh(new THREE.SphereGeometry(SKY_RADIUS, 32, 16), skyMat);
skySphere.renderOrder = -1000;
scene.add(skySphere);

const groundMat = new THREE.MeshBasicMaterial({ color: STUDIO_COLOR, toneMapped: true });
const ground = new THREE.Mesh(new THREE.PlaneGeometry(SKY_RADIUS * 3, SKY_RADIUS * 3), groundMat);
ground.rotation.x = -Math.PI / 2;
scene.add(ground);

const shadowCatcher = new THREE.Mesh(
  new THREE.PlaneGeometry(SKY_RADIUS * 3, SKY_RADIUS * 3),
  new THREE.ShadowMaterial({ opacity: 0.32, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 })
);
shadowCatcher.receiveShadow = true;
ground.add(shadowCatcher);

// Mirrors the viewer's studio background color (index.html/app.js persists it to this
// same localStorage key on every change) so the editor's floor doesn't sit at a fixed
// default while the viewer shows something else. Only a flat color can be mirrored —
// textured floor patterns (grass/wood/lego/sand/checker) have no single hex to copy, so
// those leave the editor at the default studio color instead of trying to fake a texture.
const VIEWER_SETTINGS_KEY = 'brickViewerSettings_v1';
function syncStudioColorFromViewer() {
  let data;
  try {
    data = JSON.parse(localStorage.getItem(VIEWER_SETTINGS_KEY) || 'null');
  } catch {
    data = null;
  }
  if (!data) return;
  let hex = null;
  if (data.backgroundPattern === 'none' && data.backgroundColorPicker) hex = data.backgroundColorPicker;
  else if (data.backgroundPattern === 'gradient' && data.gradientColorCenter) hex = data.gradientColorCenter;
  if (!hex) return;
  skyMat.color.set(hex);
  groundMat.color.set(hex);
}
syncStudioColorFromViewer();
// Fires only in OTHER tabs/windows on the same origin — lets an editor tab left open
// beside the viewer pick up a background change live instead of only on next load.
window.addEventListener('storage', (e) => {
  if (e.key === VIEWER_SETTINGS_KEY) syncStudioColorFromViewer();
});

// Petak dibiarkan di y=0, TIDAK digeser ke dasar model: y=0 adalah bidang alas LDraw
// yang sesungguhnya (setelah flip Y di bawah), jadi petak di situ menunjukkan kisi yang
// benar-benar dipakai koordinat file — bukan garis hiasan yang ikut pindah per model.
let gridHelper = null;
function rebuildGrid(modelSpan) {
  const visible = gridHelper ? gridHelper.visible : true;
  if (gridHelper) {
    scene.remove(gridHelper);
    gridHelper.geometry.dispose();
    gridHelper.material.dispose();
  }
  const studs = Math.max(16, Math.ceil((modelSpan * 1.6) / STUD_LDU));
  const size = studs * STUD_LDU;
  gridHelper = new THREE.GridHelper(size, studs, 0x8fa3a8, 0xa9bdc1);
  gridHelper.material.transparent = true;
  gridHelper.material.opacity = 0.55;
  gridHelper.position.y = 0.02; // tepat di atas lantai supaya tidak z-fighting
  gridHelper.visible = visible;
  scene.add(gridHelper);
}

const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 5000);
camera.position.set(180, 160, 260);

const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.VSMShadowMap;
// Viewer mematikan autoUpdate dan memanggil needsUpdate sendiri di setiap titik perubahan —
// hemat, karena di sana geometri hanya berubah pada momen yang jelas (impor, scatter, langkah
// rekaman). Editor tidak punya daftar momen seperti itu: geser/hapus/tempel mengubah geometri
// terus-menerus, dan peta bayangan VSM yang basi tidak tampak seperti bayangan yang salah —
// modelnya menjadi gelap seluruhnya seolah kehilangan cahaya utama (terukur: model merah/emas
// tampil coklat gelap sampai pass bayangan dijalankan ulang). Jadi di sini kebenaran didahulukan;
// kalau nanti model besar terasa berat, invalidasi manual bisa dipasang lagi dengan pengukuran.
renderer.shadowMap.autoUpdate = true;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.85;
viewportEl.appendChild(renderer.domElement);

const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
pmrem.dispose();

const LIGHT_DIR = new THREE.Vector3(200, 300, 200).normalize();
const keyLight = new THREE.DirectionalLight(0xffffff, 0.6);
keyLight.castShadow = true;
keyLight.shadow.mapSize.set(2048, 2048);
keyLight.shadow.bias = -0.00008;
keyLight.shadow.normalBias = 0.02;
keyLight.shadow.radius = 4;
keyLight.shadow.blurSamples = 8;
scene.add(keyLight);
const fillLight = new THREE.DirectionalLight(0xdce8f0, 0.22);
fillLight.position.copy(LIGHT_DIR).multiplyScalar(-420).setY(180);
scene.add(fillLight);
const rimLight = new THREE.DirectionalLight(0xfff2e0, 0.3);
rimLight.position.set(-260, 220, -420);
scene.add(rimLight);

function fitLightsTo(span) {
  const dist = Math.max(span * 1.5, 50);
  keyLight.position.copy(LIGHT_DIR).multiplyScalar(dist);
  const frustum = Math.max(span * 1.5, 50);
  const cam = keyLight.shadow.camera;
  cam.left = -frustum; cam.right = frustum; cam.top = frustum; cam.bottom = -frustum;
  cam.near = Math.max(0.1, dist - span * 3);
  cam.far = dist + span * 3;
  cam.updateProjectionMatrix();
  renderer.shadowMap.needsUpdate = true;
}

// --- Kontrol navigasi ---
//
// Pemetaan tombol mengikuti pola LeoCAD (common/lc_shortcuts.cpp Reset(): orbit di
// tombol KANAN, pan di tengah/Shift+kanan) dengan satu penyesuaian gaya Stud.io:
// tombol KIRI juga mengorbit selama tidak menyentuh piece. Alasannya sama dengan alasan
// LeoCAD menjauhkan orbit dari tombol kiri — kiri dibutuhkan untuk memilih dan menggeser
// piece (Fase 2) — tapi memaksa pengguna memakai klik kanan hanya untuk memutar model
// terasa asing di alat yang seharusnya "Canva untuk MPD". Fase 2 akan mencegat pointerdown
// di atas piece sebelum OrbitControls melihatnya, sehingga kiri-di-atas-piece = pilih,
// kiri-di-ruang-kosong = orbit.
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.mouseButtons = {
  LEFT: THREE.MOUSE.ROTATE,
  MIDDLE: THREE.MOUSE.PAN,
  RIGHT: THREE.MOUSE.ROTATE,
};

// LeoCAD memutar 0.1 * MouseSensitivity radian per piksel, dengan MouseSensitivity =
// 0.5/(21-11) = 0.05 pada setelan bawaan → 0.005 rad/px ≈ 0.29°/px. OrbitControls
// memutar 2π * rotateSpeed / tinggi-viewport per piksel, jadi pada viewport ~900px
// rotateSpeed 0.72 menghasilkan laju yang sama. Bawaan OrbitControls (1.0) terasa ~40%
// lebih cepat dari LeoCAD, yang membuat model gampang kebablasan sewaktu diputar halus.
// Dibiarkan relatif terhadap tinggi viewport (bukan absolut seperti LeoCAD) supaya satu
// tarikan penuh dari atas ke bawah selalu berarti sudut yang sama di layar kecil maupun besar.
controls.rotateSpeed = 0.72;

// Orbit HARUS mempertahankan titik fokus, jadi zoom tetap gaya OrbitControls (jarak ke
// target mengecil) dan BUKAN gaya LeoCAD. lcCamera::Zoom memaju posisi DAN target
// bersamaan (camera.cpp:1188) sehingga kamera bisa terbang menembus model tanpa batas —
// itu memang membuat zoom terasa tanpa dinding, tapi konsekuensinya titik orbit ikut
// melayang dan permintaannya justru sebaliknya: ada batas supaya kamera tidak masuk ke
// dalam model, dan orbit tetap mengelilingi titik yang sama.
controls.enableZoom = false; // diganti zoom halus sendiri di bawah — lihat applySmoothedZoom
// Editor perlu bisa melihat dari BAWAH (memeriksa sisi bawah plate, lubang axle), tidak
// seperti viewer yang mengunci kamera di atas lantai. Dipangkas sedikit dari kutub supaya
// tidak pernah terjadi gimbal flip di ujungnya.
controls.minPolarAngle = 0.05;
controls.maxPolarAngle = Math.PI - 0.05;

let targetZoomDistance = null;
let fitDistance = 260; // jarak "100%" — hasil terakhir Atur Ulang Tampilan / muat model
let modelSpan = 200;
// Peredaman zoom berbasis KONSTANTA WAKTU, bukan lerp tetap per frame.
//
// `lerp(current, target, 0.18)` sekali per frame bergantung pada frame rate: pada 60 fps
// ia mulus, tapi model LEGO besar membuat perakit turun ke belasan fps dan di situ tiap
// frame melompat jauh lebih besar - persis keluhan "zoom belum sehalus perpindahan kiri
// kanan". Orbit tidak punya masalah itu karena diredam OrbitControls dengan cara lain.
//
// Bentuk eksponensial di bawah menghasilkan peluruhan yang sama untuk selang waktu yang
// sama, berapa pun fps-nya. TAU adalah waktu yang dibutuhkan sisa jarak menyusut ke 1/e.
const ZOOM_TAU_SEC = 0.12;
let zoomLastTime = 0;
function zoomSmoothingFactor() {
  const now = performance.now();
  // Batas 50 ms, dan angkanya penting. Terukur dengan batas 100 ms: pada frame rate yang
  // tersendat langkah pertama memakan 12,5 dari total 25,3 LDU - hampir separuh perjalanan
  // dalam satu frame, yang justru terlihat sebagai lompatan. Membatasi selang membatasi
  // besar lompatan itu; harganya zoom butuh sedikit lebih lama saat aplikasi sedang berat.
  // Sekaligus menangani frame pertama dan tab yang lama tidak aktif.
  const dt = zoomLastTime ? Math.min((now - zoomLastTime) / 1000, 0.05) : 1 / 60;
  zoomLastTime = now;
  return 1 - Math.exp(-dt / ZOOM_TAU_SEC);
}
const zoomDollyVec = new THREE.Vector3();

function clampZoomTarget(value) {
  return THREE.MathUtils.clamp(value, controls.minDistance, controls.maxDistance);
}

function nudgeZoom(scale) {
  const current = camera.position.distanceTo(controls.target);
  if (targetZoomDistance === null) targetZoomDistance = current;
  targetZoomDistance = clampZoomTarget(targetZoomDistance * scale);
}

renderer.domElement.addEventListener('wheel', (e) => {
  e.preventDefault();
  // Rumusnya sama dengan viewer (dan dengan OrbitControls sendiri), tapi LeoCAD punya
  // satu ide yang layak diambil: pengubah kehalusan langkah — Shift memperhalus, Ctrl
  // mempercepat (lc_view.cpp:3184, skala 1/10/100). Tanpa itu, satu ukuran langkah tidak
  // pernah pas untuk mendekat ke satu stud sekaligus menjauh ke seluruh model.
  let step = 0.01;
  if (e.shiftKey) step = 0.004;
  else if (e.ctrlKey || e.metaKey) step = 0.025;
  nudgeZoom(Math.pow(0.95, -e.deltaY * step));
}, { passive: false });

// Pinch dua jari — `enableZoom = false` juga mematikan pinch bawaan OrbitControls, jadi
// tanpa ini perangkat sentuh kehilangan zoom sepenuhnya.
let pinchLast = null;
const pinchDistance = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
renderer.domElement.addEventListener('touchstart', (e) => {
  if (e.touches.length === 2) pinchLast = pinchDistance(e.touches);
}, { passive: true });
renderer.domElement.addEventListener('touchmove', (e) => {
  if (e.touches.length !== 2) return;
  e.preventDefault();
  const d = pinchDistance(e.touches);
  if (pinchLast === null) { pinchLast = d; return; }
  nudgeZoom(pinchLast / d);
  pinchLast = d;
}, { passive: false });
renderer.domElement.addEventListener('touchend', (e) => {
  if (e.touches.length < 2) pinchLast = null;
}, { passive: true });

// Zoom di-lerp per frame, bukan dipakai langsung: OrbitControls hanya meredam rotate/pan,
// sedangkan perubahan jaraknya sekali-jalan — jadi zoom bawaan terasa melompat
// dibandingkan orbit yang halus. Pola ini diambil dari viewer, yang sudah memperbaikinya.
function applySmoothedZoom() {
  if (targetZoomDistance === null) return;
  const current = camera.position.distanceTo(controls.target);
  if (Math.abs(current - targetZoomDistance) < 1e-4) return;
  const next = THREE.MathUtils.lerp(current, targetZoomDistance, zoomSmoothingFactor());
  zoomDollyVec.copy(camera.position).sub(controls.target).setLength(next);
  camera.position.copy(controls.target).add(zoomDollyVec);
}

// Spasi+drag = geser, seperti alat kanvas 2D pada umumnya. OrbitControls tidak punya
// pemetaan berbasis pengubah, jadi tombol kiri ditukar sementara selama spasi ditahan.
//
// Mode Pilih Area (kotak seleksi gaya Paint, lihat idsInRect di bawah) juga menukar tombol
// kiri: selama mode itu aktif, kiri LEPAS dari OrbitControls supaya tarikannya menjaring
// keping alih-alih memutar kamera. Spasi tetap menang di atasnya — geser kamera harus
// selalu bisa, apa pun mode seleksi yang aktif.
let spaceHeld = false;
let boxSelectOn = false;
function applyLeftMouseBinding() {
  controls.mouseButtons.LEFT = spaceHeld ? THREE.MOUSE.PAN : (boxSelectOn ? undefined : THREE.MOUSE.ROTATE);
  renderer.domElement.style.cursor = spaceHeld ? 'grab' : (boxSelectOn ? 'crosshair' : '');
}
function setPanOverride(on) {
  if (spaceHeld === on) return;
  spaceHeld = on;
  applyLeftMouseBinding();
}

// Klik kanan dipakai untuk orbit, jadi menu konteks browser harus dicegah — kalau tidak,
// setiap tarikan kanan diakhiri dengan menu yang muncul di tengah viewport.
renderer.domElement.addEventListener('contextmenu', (e) => e.preventDefault());

// Kotak cari di dock/palet/part-picker memegang fokus keyboard sampai diklik ke luar —
// kalau tidak, pintasan satu-huruf (B, M, W, G, F, R, ...) sengaja diam supaya tidak
// mengacak ketikan, TAPI itu berarti mengarahkan mouse ke viewport lalu langsung menekan B
// untuk memilih area tidak berbuat apa-apa: huruf "b" malah masuk ke kotak cari, dan
// tarikannya tetap orbit seperti biasa. Melepas fokus itu begitu kursor MASUK viewport
// menutup celah itu tanpa mengubah aturan mengetik di kotak carinya sendiri.
renderer.domElement.addEventListener('pointerenter', () => {
  const active = document.activeElement;
  if (active && /^(INPUT|TEXTAREA)$/.test(active.tagName)) active.blur();
});

// --- Framing ---
//
// Dipakai bersama oleh muat-model, Atur Ulang Tampilan, dan (Fase 2) Fokus ke Pilihan —
// satu tempat, supaya ketiganya tidak bisa berselisih soal seberapa longgar bingkainya.
function frameBox(box, { setFit = false } = {}) {
  if (box.isEmpty()) return;
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z) || 1;

  const vFov = THREE.MathUtils.degToRad(camera.fov);
  const hFov = 2 * Math.atan(Math.tan(vFov / 2) * camera.aspect);
  const dist = Math.max(size.y / 2 / Math.tan(vFov / 2), size.x / 2 / Math.tan(hFov / 2)) * 1.35 + maxDim * 0.5;

  // Arah pandang dipertahankan kalau kamera sudah punya sudut — Atur Ulang Tampilan
  // seharusnya membingkai ulang, bukan memutar balik pengguna ke sudut bawaan yang
  // kebetulan dipakai saat model baru dimuat.
  const dir = new THREE.Vector3().subVectors(camera.position, controls.target);
  if (dir.lengthSq() < 1e-6) dir.set(1, 0.7, 1);
  dir.normalize();

  camera.position.copy(center).addScaledVector(dir, dist);
  camera.near = Math.max(0.01, maxDim / 100);
  camera.far = Math.max(maxDim * 20, SKY_RADIUS * 1.2);
  camera.updateProjectionMatrix();
  controls.target.copy(center);

  // Batas zoom yang diminta: cukup dekat untuk memeriksa satu stud, tapi tidak sampai
  // menembus bidang near (brick akan terpotong, bukan cuma memenuhi layar), dan tidak
  // sampai model menjadi titik di kejauhan.
  controls.minDistance = Math.max(camera.near * 4, maxDim * 0.04);
  controls.maxDistance = dist * 6;

  controls.update();
  targetZoomDistance = null; // jangan biarkan target zoom lama menarik kamera setelah dibingkai ulang
  if (setFit) fitDistance = dist;
  updateZoomReadout();
}

function resetView() {
  if (!model) return;
  frameBox(new THREE.Box3().setFromObject(model), { setFit: true });
}

function updateZoomReadout() {
  const current = camera.position.distanceTo(controls.target) || 1;
  zoomReadoutEl.textContent = `${Math.round((fitDistance / current) * 100)}%`;
}

// --- Pemuatan model ---
//
// URL modifier ini menyalin perilaku viewer: LDrawLoader menebak subpart ada di `parts/`
// padahal library yang dipakai menaruhnya di `parts/s/`, lalu apa pun yang sudah ada
// salinan lokalnya diarahkan ke sana supaya tidak bergantung pada CDN.
const loadingManager = new THREE.LoadingManager();

// Sub-berkas milik dokumen disajikan sebagai blob, bukan dibiarkan lolos ke jaringan.
//
// Ini memperbaiki bug yang terukur: MPD LEGO asli menamai submodelnya dengan awalan gaya
// subpart, mis. `0 FILE s\10298 - 3660bs01.dat`, dan rujukannya persis sama. LDrawLoader
// tetap membuang awalan `s\` lalu MENCARI BERKAS ITU KE INTERNET. Untuk Vespa 10298
// hasilnya 260 permintaan 404 dari 295 — 30 detik menunggu berkas yang sejak awal sudah
// ada di dokumen — dan ref teratasnya ikut gagal sehingga TIDAK ADA yang tampil sama
// sekali. Mencocokkan nama di sini membuat sub-berkas dokumen berperilaku seperti berkas
// library, apa pun ejaan yang dipakai loader.
//
// Nama dokumen sengaja menang atas part library dengan nama sama: itu memang arti
// definisi inline di MPD.
const normaliseSubfileKey = (name) => String(name).replace(/\\/g, '/').replace(/^(?:parts\/|p\/|s\/)+/i, '').toLowerCase();
function docSubfileBlobs() {
  if (!doc) return null;
  if (doc.__subfileBlobs) return doc.__subfileBlobs;
  const map = new Map();
  doc.files.forEach((file) => {
    if (!file.name) return;
    const text = file.items
      .map((item) => (item.kind === 'ref' && (item.dirty || item.raw === undefined) ? refToLine(item) : item.raw))
      .join('\n');
    const url = URL.createObjectURL(new Blob([`${text}\n`], { type: 'text/plain' }));
    map.set(normaliseSubfileKey(file.name), url);
  });
  doc.__subfileBlobs = map;
  return map;
}
function releaseSubfileBlobs(target) {
  if (target && target.__subfileBlobs) {
    target.__subfileBlobs.forEach((url) => URL.revokeObjectURL(url));
    target.__subfileBlobs = null;
  }
}

loadingManager.setURLModifier((url) => {
  const match = url.match(/(\/complete\/ldraw\/parts\/)([^/]*s\d+\.dat)(?=\?|$)/i);
  const cdnUrl = (!match || match[1].endsWith('/parts/s/')) ? url : url.replace(match[1], `${match[1]}s/`);
  const relMatch = cdnUrl.match(/\/complete\/ldraw\/(.+?)(?:\?|$)/i);
  const relPath = relMatch && relMatch[1];
  if (!relPath) return cdnUrl;
  const blobs = docSubfileBlobs();
  const own = blobs && blobs.get(normaliseSubfileKey(decodeURIComponent(relPath)));
  if (own) return own;
  const localHit = resolveLocalLdrawPath(relPath);
  if (localHit) return `ldraw-library/${localHit}`;
  // Jalur untuk CDN juga harus dirapikan, bukan hanya jalur untuk pencarian lokal.
  // LDrawLoader menebak lokasi sebuah berkas dengan MENUMPUK awalan: `parts/p/48/x.dat`,
  // `parts/parts/s/x.dat`. Tebakan seperti itu 404 di mana pun, jadi loader tidak pernah
  // sampai ke tebakan berikutnya yang benar. Terukur pada Vespa 10298: 59 permintaan 404
  // yang seluruhnya primitif, dan karena satu primitif yang tidak terselesaikan membuat
  // parse tidak pernah selesai, SELURUH model gagal tampil. Yang dibuang hanya tumpukan
  // awalannya — awalan terakhir dipertahankan karena itulah yang bermakna.
  const canonical = relPath.replace(/^((?:(?:parts|p)\/)+)/i, (run) => {
    const segs = run.replace(/\/$/, '').split('/');
    return `${segs[segs.length - 1]}/`;
  });
  return canonical === relPath ? cdnUrl : cdnUrl.replace(relPath, canonical);
});

// --- Keadaan dokumen ---
//
// `doc` adalah sumber kebenaran (lihat mpd.js). Scene di bawah hanyalah tampilannya:
// setiap baris tipe-1 di sub-berkas yang sedang diedit punya SATU node instance, dan
// pemetaannya dicatat dua arah. Sempat dicoba jalan yang lebih murah — biarkan
// LDrawLoader mengurai seluruh berkas lalu cocokkan anak-anak hasilnya ke baris dokumen
// berdasarkan urutan — dan itu TERUKUR tidak bisa dipercaya: cocok 37/37 pada satu model
// dan 43/43 pada model lain, tetapi pada Iron Man 5 baris dokumen hanya menghasilkan 4
// anak dan cuma 1 yang namanya cocok, karena loader menyusun ulang referensi submodel.
// Membangun sendiri dari dokumen membuat pemetaan itu dijamin, bukan diharapkan.
let model = null;            // wadah semua instance, sudah di-flip ke Y-atas
let modelName = '';
let modelText = '';          // teks asli, untuk pembanding "sudah berubah atau belum"
let doc = null;
let editFileName = '';       // sub-berkas mana yang sedang diedit
let instances = new Map(); // jalur instance -> Object3D (lihat instantiateTree)
let nodeToRef = new Map(); // Object3D (akar instance) -> ref
// Keping sesungguhnya, tanpa menghitung grup perantara. instances.size sekarang memuat
// keduanya, jadi ia bukan lagi angka yang berarti bagi pengguna.
let leafCount = 0;
let lastBuildTiming = null;

function setStatusText(text) { selInfoEl.textContent = text; }

// --- Indikator pemuatan ---
//
// Membuka model besar memakan puluhan detik dan sebelumnya layar hanya diam: tidak ada
// tanda apakah aplikasinya bekerja, menunggu jaringan, atau sudah mati.
const loadingEl = document.getElementById('loadingOverlay');
const loadingTextEl = document.getElementById('loadingText');
const loadingBarEl = document.getElementById('loadingBar');
function showLoading(text) {
  if (!loadingEl) return;
  loadingTextEl.textContent = text;
  loadingBarEl.style.width = '0%';
  loadingEl.style.display = 'grid';
}
function hideLoading() { if (loadingEl) loadingEl.style.display = 'none'; }
function reportLoadProgress(done, total) {
  if (!loadingEl || loadingEl.style.display === 'none' || !total) return;
  loadingBarEl.style.width = `${Math.round((done / total) * 100)}%`;
  loadingTextEl.textContent = `Menyiapkan geometri part — ${done} dari ${total}`;
}

// --- Pemuatan geometri part ---
//
// Satu loader dipakai berulang supaya tabel materialnya (LDConfig) hanya diunduh sekali.
let sharedLoader = null;
let templateCache = new Map(); // templateKey() -> node siap-klon
const templateKey = (file, colour) => `${String(file).toLowerCase()}|${colour}`;
const colourTable = new Map();   // kode warna LDraw -> { name, hex }

async function ensureLoader() {
  if (sharedLoader) return sharedLoader;
  // Manifest part lokal harus siap SEBELUM parse apa pun, kalau tidak
  // resolveLocalLdrawPath menjawab "tidak ada" untuk semua dan setiap part diambil dari CDN.
  await localLdrawManifestReady.catch(() => {});
  // Manager diberikan secara posisional — THREE.Loader membaca argumen pertama sebagai
  // manager, jadi membungkusnya dalam objek akan membuat URL modifier di atas tidak
  // pernah terpakai.
  const loader = new LDrawLoader(loadingManager);
  loader.smoothNormals = true;
  loader.setPartsLibraryPath(PARTS_LIBRARY_PATH);
  try {
    await loader.preloadMaterials(`${PARTS_LIBRARY_PATH}LDConfig.ldr`);
    loader.materials.forEach((m) => {
      if (!m || m.userData?.code === undefined || !m.color) return;
      const code = String(m.userData.code);
      if (colourTable.has(code)) return;
      colourTable.set(code, {
        name: (m.name || `Warna ${code}`).trim().replace(/_/g, ' '),
        hex: `#${m.color.getHexString()}`,
      });
    });
  } catch {
    // Bukan penghalang: tanpa LDConfig part tetap terbentuk dengan material bawaan loader,
    // hanya nama warnanya yang tidak tersedia.
  }
  sharedLoader = loader;
  return loader;
}

/**
 * Semua bagian dokumen SELAIN model yang sedang diedit, apa adanya. Ini yang dilampirkan
 * ke setiap permintaan template supaya LDrawLoader bisa menyelesaikan sendiri referensi ke
 * submodel inline — termasuk submodel yang isinya bukan referensi part melainkan poligon
 * mentah (baris tipe 2-5).
 *
 * Versi pertama tidak melakukan ini: submodel dirakit sendiri di sini dengan menelusuri
 * baris tipe-1-nya secara rekursif. Itu TERUKUR salah — dibandingkan dengan hasil parse
 * dokumen utuh milik perakit, Iron Man kehilangan seluruh warna Medium Azure dan Metallic
 * Silver (masing-masing 175 segitiga) sementara emas bertambah 515, karena cetakan arc
 * reactor-nya bukan referensi part sama sekali, melainkan poligon yang ditulis langsung di
 * dalam submodel — dan penelusuran "hanya baris tipe-1" melewatinya tanpa jejak.
 */
let subfileContextCache = null;
function docSubfileContext() {
  if (subfileContextCache !== null) return subfileContextCache;
  const lines = [];
  doc.files.forEach((file) => {
    if (!file.name) return; // .ldr tunggal tanpa `0 FILE` tidak bisa dirujuk namanya
    file.items.forEach((item) => {
      lines.push(item.kind === 'ref' && (item.dirty || item.raw === undefined) ? refToLine(item) : item.raw);
    });
  });
  subfileContextCache = lines.length ? `\n${lines.join('\n')}\n` : '';
  return subfileContextCache;
}

/**
 * Node siap-klon untuk satu (berkas, kode warna) — berkas boleh part dari library maupun
 * submodel di dalam dokumen. Cara memuatnya: minta LDrawLoader mengurai berkas sintetis
 * berisi SATU referensi pada warna itu, dengan seluruh sub-berkas dokumen dilampirkan
 * sebagai konteks. Terlihat memutar, tapi inilah yang membuat warna, penghalusan normal,
 * resolusi library lokal, DAN geometri inline diselesaikan persis seperti di perakit —
 * tanpa menulis pengurai .dat sendiri.
 */
// Part yang tidak ada di mana pun (bukan sub-berkas dokumen, bukan di pustaka lokal, 404 di CDN). LDrawLoader tidak pernah
// memanggil callback untuk part seperti itu: ia mengulang permintaan 404 tanpa henti, sehingga satu part hilang menahan SELURUH
// parse batch sampai 3 menit ("Menyiapkan geometri part — 0 dari N" yang tidak bergerak). Ketahuilah lebih dulu, lewat
// pemeriksaan ringan, lalu lewati part itu. Gagal jaringan dianggap "mungkin ada" supaya perilaku lama tidak berubah.
const partMissingCache = new Map();
async function partIsMissing(file) {
  if (isSubfileRef(doc, file)) return false;
  const norm = String(file).replace(/\\/g, '/').replace(/^(?:parts\/|p\/)+/i, '').toLowerCase();
  if (partMissingCache.has(norm)) return partMissingCache.get(norm);
  await localLdrawManifestReady;
  if (resolveLocalLdrawPath(`parts/${norm}`) || resolveLocalLdrawPath(`p/${norm}`) || resolveLocalLdrawPath(norm)) {
    partMissingCache.set(norm, false);
    return false;
  }
  const base = norm.split('/').pop();
  const urls = [`parts/${norm}`, `p/${norm}`, `parts/s/${base}`].map((u) => `${PARTS_LIBRARY_PATH}${u}`);
  let verdict = true;
  try {
    for (const url of urls) {
      const res = await fetch(url, { method: 'HEAD' });
      if (res.ok) { verdict = false; break; }
    }
  } catch { verdict = false; }
  partMissingCache.set(norm, verdict);
  return verdict;
}

async function getPartTemplate(file, colour) {
  const key = templateKey(file, colour);
  if (templateCache.has(key)) return templateCache.get(key);
  if (await partIsMissing(file)) { templateCache.set(key, null); return null; }
  const loader = await ensureLoader();
  // TANPA melampirkan seluruh dokumen sebagai konteks. Dulu setiap template membawa salinan
  // teks dokumen supaya submodel bisa diselesaikan; sejak sub-berkas dokumen disajikan
  // sebagai blob lewat URL modifier, loader menemukannya sendiri. Melampirkannya sekarang
  // justru kuadratik: dengan ratusan template per model, Vespa 10298 naik dari 28 ke 119
  // detik hanya karena dokumen yang sama diurai ulang di setiap template.
  const text = `0 FILE __eil_inst.ldr\n1 ${colour} 0 0 0 1 0 0 0 1 0 0 0 1 ${file}\n0 NOFILE\n`;
  // Batas waktu, dan ini bukan kehati-hatian teoretis. Kalau satu sub-berkas tidak bisa
  // diambil (part yang hanya ada di CDN sementara jaringan mati), LDrawLoader mengulang
  // permintaannya dan callback selesai/gagalnya TIDAK PERNAH dipanggil. Terukur: menukar
  // satu keping ke part yang diblokir membuat instance jatuh dari 43 ke 0 — seluruh model
  // lenyap dari layar — karena Promise.all di rebuild menunggu selamanya, dan antrean
  // mutasi ikut terkunci sehingga editor berhenti menanggapi apa pun setelah itu.
  // 30 detik, bukan 10: pada 10 detik pemuatan biasa scrambler kehilangan 11 dari 43 keping
  // saat mesinnya sibuk — batasnya ikut memangkas pengambilan yang sebenarnya sehat. Batas
  // ini hanya untuk memutus penantian yang tidak akan pernah berakhir, jadi ia harus jauh
  // di atas pengambilan terlambat yang wajar, bukan sedekat mungkin dengannya.
  const TEMPLATE_TIMEOUT_MS = 60000;
  let timedOut = false;
  const node = await new Promise((resolve) => {
    const timer = setTimeout(() => { timedOut = true; resolve(null); }, TEMPLATE_TIMEOUT_MS);
    loader.parse(text, (group) => {
      clearTimeout(timer);
      // Referensi tunggal pada matriks identitas: anak pertama adalah isinya sendiri.
      const part = group.children.length === 1 ? group.children[0] : group;
      part.updateMatrixWorld(true);
      resolve(part);
    }, undefined, () => { clearTimeout(timer); resolve(null); });
  });
  // Kegagalan yang dilaporkan loader itu final dan boleh di-cache. Kehabisan waktu TIDAK:
  // penyebabnya biasanya jaringan, dan mencatatnya sebagai "part ini tidak ada" membuat
  // part itu tetap hilang sepanjang sesi walau koneksinya sudah kembali.
  if (!timedOut) templateCache.set(key, node);
  return node;
}

// LDraw: kode 16 berarti "pakai warna induk". Harus diselesaikan saat membangun, kalau
// tidak part di dalam submodel akan tampil dengan warna bawaan alih-alih warna instansnya.
function resolveColour(refColour, inherited) {
  return refColour === 16 ? inherited : refColour;
}

/**
 * Kombinasi (berkas, warna) yang perlu dimuat untuk model yang sedang diedit. Tidak perlu
 * menelusuri ke dalam submodel: LDrawLoader menyelesaikan isinya sendiri karena seluruh
 * sub-berkas dokumen dilampirkan sebagai konteks (lihat docSubfileContext). Dikembalikan
 * sebagai Map berkunci sama dengan templateCache supaya tidak ada string yang perlu
 * dipecah lagi di pemanggil — versi pertama memakai kunci gabungan "berkas<pemisah>warna"
 * dengan pemisah yang ternyata tertulis sebagai byte NUL, tak terlihat di editor mana pun.
 */
// Sedalam apa pun penelusuran boleh turun. MPD LEGO asli sampai kedalaman 5; batas ini
// hanya penjaga terhadap rujukan melingkar yang lolos dari `stack`.
const MAX_NEST_DEPTH = 16;

/**
 * Kombinasi (part library, warna) yang perlu diurai. Submodel dokumen TIDAK diminta ke
 * LDrawLoader sebagai satu kesatuan — ia ditelusuri di sini dan dibangun sendiri, supaya
 * setiap baris di setiap kedalaman punya node sendiri yang bisa dipilih.
 *
 * Memo per (berkas, warna) itu wajib, bukan optimasi: Vespa 10298 menghasilkan 5560 node
 * instance dari 86 submodel, satu di antaranya dipakai 40 kali. Tanpa memo, penelusuran
 * kebutuhan mengulang cabang yang sama sebanyak itu juga.
 */
function collectTemplateNeeds(file, inherited, out = new Map(), seen = new Set(), depth = 0) {
  if (!file || depth > MAX_NEST_DEPTH) return out;
  refsOf(file).forEach((ref) => {
    const colour = resolveColour(ref.colour, inherited);
    const key = templateKey(ref.file, colour);
    if (isSubfileRef(doc, ref.file)) {
      if (seen.has(key)) return;
      seen.add(key);
      // Poligon mentah milik submodel itu sendiri ikut diurai sebagai satu template.
      if (hasInlineGeometry(findFile(doc, ref.file))) out.set(inlineKey(ref.file, colour), { file: ref.file, colour, inline: true });
      collectTemplateNeeds(findFile(doc, ref.file), colour, out, seen, depth + 1);
      return;
    }
    out.set(key, { file: ref.file, colour });
  });
  return out;
}

const inlineKey = (file, colour) => `${templateKey(file, colour)}inline`;
const hasInlineGeometry = (file) => !!file && file.items.some((item) => item.kind === 'raw' && /^\s*[2-5]\s/.test(item.raw));

/**
 * Semua template part diurai dalam SATU panggilan, bukan satu panggilan per template.
 *
 * Terukur pada Vespa 10298 dengan 611 template: 611 panggilan parse terpisah memakan 102
 * detik, sementara satu parse yang membangun jumlah geometri yang sama selesai dalam 28.
 * Berkasnya tidak diambil ulang (721 fetch lokal pada kedua cara) - yang mahal adalah
 * ongkos tetap menyiapkan satu parse, dikalikan 611.
 *
 * Pemetaannya berdasarkan URUTAN, dan urutan adalah asumsi yang PERNAH salah di proyek ini:
 * mencocokkan anak hasil LDrawLoader ke baris dokumen benar di dua model, lalu Iron Man
 * memberi 4 anak untuk 5 baris. Karena itu jumlahnya diperiksa; kalau tidak sama persis,
 * seluruh hasil batch dibuang dan jalur satu-per-satu yang dipakai. Cepat kalau bisa, benar
 * selalu.
 */
async function preloadTemplatesBatched(needs) {
  const candidates = needs.filter((n) => !n.inline && !templateCache.has(templateKey(n.file, n.colour)));
  // Part yang tidak ada dibuang dari batch (dan dicatat sebagai hilang) supaya parse tidak tertahan selamanya.
  const parts = [];
  for (const n of candidates) {
    if (await partIsMissing(n.file)) templateCache.set(templateKey(n.file, n.colour), null);
    else parts.push(n);
  }
  if (parts.length < 2) return false;
  const loader = await ensureLoader();
  const body = parts.map((n) => `1 ${n.colour} 0 0 0 1 0 0 0 1 0 0 0 1 ${n.file}`).join('\n');
  const text = `0 FILE __eil_batch.ldr\n${body}\n0 NOFILE\n`;
  const group = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 180000);
    loader.parse(text, (g) => { clearTimeout(timer); resolve(g); }, undefined,
      () => { clearTimeout(timer); resolve(null); });
  });
  if (!group || group.children.length !== parts.length) return false;
  const children = [...group.children];
  parts.forEach((need, i) => {
    const node = children[i];
    node.parent = null;
    node.matrixAutoUpdate = true;
    node.matrix.identity();
    templateCache.set(templateKey(need.file, need.colour), node);
  });
  return true;
}


function refMatrix(ref) {
  const [a, b, c, d, e, f, g, h, i] = ref.mat;
  // Matrix4.set menerima baris-mayor, dan susunan LDraw adalah
  //   | a b c x |
  //   | d e f y |
  //   | g h i z |
  return new THREE.Matrix4().set(
    a, b, c, ref.pos.x,
    d, e, f, ref.pos.y,
    g, h, i, ref.pos.z,
    0, 0, 0, 1
  );
}

/**
 * Transform node diambil UTUH dari matriks dokumen, bukan lewat position/quaternion.
 * Matriks LDraw boleh memuat pencerminan dan shear yang tidak bisa diwakili pasangan
 * quaternion+skala, dan karena dokumenlah sumber kebenaran, node tidak pernah perlu
 * diedit langsung — cukup ditulis ulang dari dokumen setiap kali dokumen berubah.
 */
function applyRefTransform(node, ref, { updateWorld = true } = {}) {
  node.matrixAutoUpdate = false;
  node.matrix.copy(refMatrix(ref));
  // Saat membangun pohon, JANGAN perbarui matriks dunia per node: updateMatrixWorld(true)
  // menelusuri seluruh subpohon, dan dipanggil di tiap tingkat sarang biayanya berlipat
  // sedalam sarangnya. Sekali di akhir, pada akar model, hasilnya sama.
  if (updateWorld) node.updateMatrixWorld(true);
}

/**
 * Bangun satu instance. Submodel maupun part library ditangani jalur yang SAMA, karena
 * loader-lah yang merakit isi submodel (lihat docSubfileContext) — jadi satu referensi
 * submodel tetap menjadi SATU keping yang bisa dipilih, seperti di LeoCAD dan seperti yang
 * dibutuhkan "impor sebagai grup sementara" nanti. Isi submodel tidak bisa dipilih
 * satu-satu di fase ini; itu batas yang disengaja, bukan kelalaian.
 */
/**
 * Satu node per baris tipe-1, di SETIAP kedalaman — bukan hanya di berkas yang sedang
 * disunting.
 *
 * Sebelumnya satu submodel diminta ke LDrawLoader sebagai satu kesatuan, jadi seluruh
 * Vespa 10298 adalah satu objek: bilah status menulis "1 piece" dan tidak ada satu keping
 * pun yang bisa diklik. Menelusuri dokumen sendiri membuat rodanya, orangnya, dan setiap
 * bata di dalamnya jadi node tersendiri.
 *
 * Kuncinya JALUR instance (`12/45/78`), bukan id baris. Sebuah submodel boleh dipakai
 * berkali-kali — 41 dari 86 submodel Vespa begitu, satu di antaranya 40 kali — jadi satu
 * baris dokumen bisa muncul sebagai puluhan keping di layar. Untuk ref di berkas teratas
 * jalurnya sengaja tetap berupa id baris apa adanya, supaya kode lama yang memakai id
 * tetap benar.
 */
function instantiateTree(ref, inherited, pathPrefix, depth, stack, stats) {
  const colour = resolveColour(ref.colour, inherited);
  const pathKey = pathPrefix === null ? ref.id : `${pathPrefix}/${ref.id}`;
  const submodel = isSubfileRef(doc, ref.file);
  let node;
  if (submodel) {
    const guard = templateKey(ref.file, colour);
    if (depth > MAX_NEST_DEPTH || stack.has(guard)) return null; // rujukan melingkar
    stack.add(guard);
    node = new THREE.Group();
    refsOf(findFile(doc, ref.file)).forEach((child) => {
      const childNode = instantiateTree(child, colour, pathKey, depth + 1, stack, stats);
      if (childNode) node.add(childNode);
      else { stats.missing += 1; stats.missingFiles.add(child.file); }
    });
    const inline = templateCache.get(inlineKey(ref.file, colour));
    if (inline) node.add(prepareLeaf(inline.clone()));
    stack.delete(guard);
  } else {
    const template = templateCache.get(templateKey(ref.file, colour));
    if (!template) return null; // gagal dimuat — dihitung dan dilaporkan di status
    node = prepareLeaf(template.clone());
    stats.leaves += 1;
  }
  node.userData.refId = ref.id;
  node.userData.pathKey = pathKey;
  node.userData.isSubmodel = submodel;
  // Warna yang benar-benar terlihat, bukan kode mentah pada barisnya. Kode 16 berarti
  // "ikut warna induk", jadi hanya nilai yang sudah diselesaikan ini yang bisa menjawab
  // "keping mana lagi yang warnanya sama dengan ini".
  node.userData.effColour = colour;
  // Label teks di part ini (lihat decals.js). Dipasang SEBELUM transform part diterapkan:
  // ukurannya dihitung di ruang lokal part, jadi tidak bergantung di mana part berada.
  if (ref.decals && ref.decals.length) attachDecals(node, ref.decals);
  applyRefTransform(node, ref, { updateWorld: false });
  instances.set(pathKey, node);
  nodeToRef.set(node, ref);
  return node;
}

// Bayangan diatur sekali di daun. Melakukannya lewat traverse di setiap tingkat berarti
// mesh yang sama disentuh ulang sedalam sarangnya.
function prepareLeaf(node) {
  node.traverse((n) => {
    if (n.isMesh) { n.castShadow = true; n.receiveShadow = false; }
    else if (n.isLineSegments) n.visible = edgesVisible;
  });
  return node;
}

/**
 * Model yang sedang diedit boleh memuat poligon mentah sendiri (baris tipe 2-5), bukan
 * hanya referensi part. Itu bukan keping yang bisa dipilih — tidak ada baris tipe-1 yang
 * mewakilinya — tapi harus tetap tampil, kalau tidak model terlihat kehilangan bagian.
 */
async function buildInlineGeometry(file, inherited = 16) {
  const rawGeom = file ? file.items.filter((item) => item.kind === 'raw' && /^\s*[2-5]\s/.test(item.raw)) : [];
  if (!rawGeom.length) return null;
  const loader = await ensureLoader();
  // Dibungkus satu referensi berwarna `inherited`: poligon mentah di submodel LDraw lazim
  // berkode 16 ("ikut warna induk"), jadi mengurainya tanpa induk membuat separuh model
  // keluar dengan warna bawaan.
  const text = `0 FILE __eil_inline.ldr\n1 ${inherited} 0 0 0 1 0 0 0 1 0 0 0 1 __eil_inline_body.ldr\n0 NOFILE\n`
    + `0 FILE __eil_inline_body.ldr\n${rawGeom.map((i) => i.raw).join('\n')}\n0 NOFILE\n`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 30000);
    loader.parse(text, (group) => {
      clearTimeout(timer);
      group.traverse((n) => {
        if (n.isMesh) { n.castShadow = true; n.receiveShadow = false; }
        else if (n.isLineSegments) n.visible = edgesVisible;
      });
      resolve(group);
    }, undefined, () => { clearTimeout(timer); resolve(null); });
  });
}

async function buildScene() {
  if (model) {
    scene.remove(model);
    disposeTree(model, { keepShared: true });
  }
  instances.clear();
  nodeToRef.clear();
  selection.clear();

  model = new THREE.Group();
  // LDraw memakai Y ke bawah; putar 180° di X supaya model berdiri benar. Sama seperti
  // viewer — dan ini yang membuat y=0 tetap bidang alas, tempat petak berada.
  model.rotation.x = Math.PI;
  scene.add(model);

  const file = findFile(doc, editFileName) || doc.files[0];
  const refs = refsOf(file);

  // Muat semua template yang dibutuhkan secara paralel (dibatasi) dulu, supaya instansiasi
  // di bawah bisa sinkron dan urutannya persis urutan baris dokumen.
  const tCollect = performance.now();
  const needs = [...collectTemplateNeeds(file, 16).values()];
  const tNeeds = performance.now();
  const CONCURRENCY = 8; // sama seperti connectors.js: lebih dari ini menyumbat pool koneksi
  let cursor = 0;
  let done = 0;
  reportLoadProgress(0, needs.length);
  await preloadTemplatesBatched(needs);
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, needs.length) }, async () => {
    while (cursor < needs.length) {
      const need = needs[cursor++];
      if (need.inline) {
        const key = inlineKey(need.file, need.colour);
        if (!templateCache.has(key)) templateCache.set(key, await buildInlineGeometry(findFile(doc, need.file), need.colour));
      } else {
        await getPartTemplate(need.file, need.colour);
      }
      done += 1;
      reportLoadProgress(done, needs.length);
    }
  }));

  const tTemplates = performance.now();
  const stats = { missing: 0, leaves: 0, missingFiles: new Set() };
  refs.forEach((ref) => {
    const node = instantiateTree(ref, 16, null, 0, new Set(), stats);
    if (!node) { stats.missing += 1; stats.missingFiles.add(ref.file); return; }
    model.add(node);
  });
  const missing = stats.missing;
  leafCount = stats.leaves;
  if (missing) console.warn('EIL editor: part gagal dimuat:', [...stats.missingFiles]);

  const inline = await buildInlineGeometry(file);
  if (inline) model.add(inline);
  const tBuild = performance.now();
  // Sekali, di akar: setiap node di bawahnya ikut terhitung.
  model.updateMatrixWorld(true);
  lastBuildTiming = {
    needs: needs.length,
    kumpulkan: Math.round(tNeeds - tCollect),
    template: Math.round(tTemplates - tNeeds),
    bangun: Math.round(tBuild - tTemplates),
    matriks: Math.round(performance.now() - tBuild),
  };

  const box = new THREE.Box3().setFromObject(model);
  if (!box.isEmpty()) {
    const size = box.getSize(new THREE.Vector3());
    modelSpan = Math.max(size.x, size.y, size.z) || 1;
    fitLightsTo(modelSpan);
    rebuildGrid(modelSpan);
  }
  renderer.shadowMap.needsUpdate = true;
  return { placed: leafCount, missing, box };
}

function disposeTree(root, { keepShared = false } = {}) {
  root.traverse((n) => {
    if (!n.isMesh && !n.isLineSegments) return;
    // Geometri/material part berasal dari template yang di-cache dan dipakai banyak
    // instance — membuangnya saat membangun ulang akan mengosongkan cache-nya juga dan
    // membuat instance berikutnya tampil kosong. Hanya milik outline seleksi yang dibuang.
    if (keepShared && !n.userData.isSelectionOutline) return;
    n.geometry?.dispose();
    const mats = Array.isArray(n.material) ? n.material : [n.material];
    mats.forEach((m) => m?.dispose());
  });
}

/** Pilih sub-berkas mana yang dibuka, tanyakan kalau memang ada beberapa model utuh. */
function chooseRootFile(text) {
  const roots = rootFileNames(doc);
  if (roots.length <= 1) return Promise.resolve(roots[0] || (doc.files[0] && doc.files[0].name) || '');
  return new Promise((resolve) => {
    fileChoicesEl.innerHTML = '';
    roots.forEach((name) => {
      const file = findFile(doc, name);
      const count = file ? refsOf(file).length : 0;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.innerHTML = `<div>${name.replace(/\.(ldr|mpd|dat)$/i, '')}</div><div class="meta">${count} baris part</div>`;
      btn.addEventListener('click', () => {
        fileChooserEl.style.display = 'none';
        resolve(name);
      });
      fileChoicesEl.appendChild(btn);
    });
    fileChooserEl.style.display = 'grid';
  });
}

function loadText(text, label, opts = {}) {
  return enqueue(() => loadTextNow(text, label, opts));
}

async function loadTextNow(text, label, opts = {}) {
  // Aktivasi lembar kerja tujuan dikerjakan DI SINI, di dalam tugas yang sudah antre di
  // mutationQueue — bukan oleh pemanggil sebelum memanggil loadText(). Aktivasi itu
  // memindahkan doc/instances GLOBAL ke lembar kerja lain secara instan (lihat
  // activateWorkspace); dilakukan di luar antrean, ia bisa menyusup DI TENGAH pemuatan
  // sebelumnya yang belum selesai (masih menunggu template part), lalu tugas lama itu
  // menulis hasilnya ke lembar kerja yang SALAH begitu ia lanjut jalan. Menjadikannya bagian
  // dari tugas yang diantre menjamin ia baru jalan setelah tugas sebelumnya benar-benar tuntas.
  if (opts.activate) activateWorkspace(opts.activate);
  setStatusText(`Memuat ${label}...`);
  showLoading(`Membaca ${label}`);
  try {

  // Berkas yang dibuka masuk ke lembar kerja BARU, kecuali lembar kerja aktif masih kosong
  // dan belum disentuh — membiarkan tab kosong menggantung di sebelah tab yang baru dibuka
  // hanya menambah sampah yang harus ditutup pengguna.
  if (!opts.intoActive) {
    const activeIsBlank = !activeWs || !activeWs.doc || (instances.size === 0 && !wsIsDirty(activeWs));
    if (!activeIsBlank) activateWorkspace(createWorkspace({ label }));
  }

  doc = parseDocument(text);
  subfileContextCache = null; // konteks milik dokumen lama tidak boleh ikut terbawa
  templateCache.clear();      // template dibangun DENGAN konteks itu, jadi ikut kedaluwarsa
  modelText = text;
  modelName = opts.blank ? '' : label;
  editFileName = opts.file !== undefined ? opts.file : await chooseRootFile(text);
  history = { past: [], future: [] }; // riwayat milik dokumen sebelumnya tidak berlaku lagi

  const result = await buildScene();
  // Lembar kerja kosong tetap menampilkan kartu sambutan: di situ Tempel (Ctrl+V) sudah
  // bisa dipakai, jadi kartunya menyebut itu selain tombol buka berkas.
  emptyStateEl.style.display = result.placed ? 'none' : 'grid';
  if (result.placed) frameBox(result.box, { setFit: true });
  if (activeWs) {
    if (!opts.blank) activeWs.label = label;
    activeWs.modelName = modelName;
    activeWs.editFileName = editFileName;
  }
  captureActive();
  renderTabs();
  syncHistoryUI();
  updateSelectionInfo(result.missing);
  return model;
  } finally { hideLoading(); }
}

async function openFile(file) {
  if (!file) return;
  try {
    const text = await readModelText(file);
    await loadText(text, file.name);
  } catch (err) {
    setStatusText(`Gagal memuat: ${err?.message || err}`);
    console.error(err);
  }
}

// --- Seleksi ---
//
// Indikator seleksi TIDAK boleh mengubah warna asli part (permintaan eksplisit): warna
// adalah data yang sedang diedit, jadi memakainya sebagai penanda membuat pengguna tidak
// bisa membedakan "part ini merah" dari "part ini terpilih". Jadi penandanya berupa kotak
// garis di sekeliling keping, digambar menembus geometri (depthTest mati) supaya keping
// yang terpilih di balik model tetap terlihat saat memilih banyak.
let selection = new Set(); // id ref
const SELECTION_COLOUR = 0xffa200;
const selectionMaterial = new THREE.LineBasicMaterial({
  color: SELECTION_COLOUR, depthTest: false, transparent: true, opacity: 0.95,
});

/** Kotak batas dalam ruang node itu sendiri, jadi penanda ikut miring bersama keping. */
function localBoundingBox(node) {
  const box = new THREE.Box3();
  const tmp = new THREE.Box3();
  const toLocal = new THREE.Matrix4();
  node.updateMatrixWorld(true);
  const inv = new THREE.Matrix4().copy(node.matrixWorld).invert();
  node.traverse((child) => {
    if (!child.isMesh || !child.geometry || child.userData.isSelectionOutline) return;
    if (!child.geometry.boundingBox) child.geometry.computeBoundingBox();
    tmp.copy(child.geometry.boundingBox);
    toLocal.multiplyMatrices(inv, child.matrixWorld);
    tmp.applyMatrix4(toLocal);
    box.union(tmp);
  });
  return box;
}

function addOutline(node) {
  if (node.userData.outline) return;
  const box = localBoundingBox(node);
  if (box.isEmpty()) return;
  const size = box.getSize(new THREE.Vector3());
  const centre = box.getCenter(new THREE.Vector3());
  const geom = new THREE.EdgesGeometry(new THREE.BoxGeometry(
    Math.max(size.x, 0.5), Math.max(size.y, 0.5), Math.max(size.z, 0.5)
  ));
  const outline = new THREE.LineSegments(geom, selectionMaterial);
  outline.position.copy(centre);
  outline.renderOrder = 999;
  outline.userData.isSelectionOutline = true;
  node.add(outline);
  node.userData.outline = outline;
}

function removeOutline(node) {
  const outline = node.userData.outline;
  if (!outline) return;
  node.remove(outline);
  outline.geometry.dispose(); // materialnya dibagi, jangan dibuang
  node.userData.outline = null;
}

function refreshSelectionVisuals() {
  instances.forEach((node, id) => {
    if (selection.has(id)) addOutline(node);
    else removeOutline(node);
  });
}

function colourLabel(code) {
  const entry = colourTable.get(String(code));
  return entry ? `${entry.name} (${code})` : `Kode ${code}`;
}

function updateSelectionInfo(missing = 0) {
  const total = leafCount;
  const missingNote = missing ? ` · ${missing} part gagal dimuat` : '';
  if (!selection.size) {
    setStatusText(`${modelName || 'Belum ada model'}${total ? ` — ${total} piece` : ''}${missingNote}`);
    return;
  }
  if (selection.size === 1) {
    const ref = nodeToRef.get(instances.get([...selection][0]));
    if (ref) {
      const p = ref.pos;
      const kind = isSubfileRef(doc, ref.file) ? 'Submodel' : 'Part';
      setStatusText(`${kind}: ${ref.file} · Warna: ${colourLabel(ref.colour)} · Posisi: ${p.x} / ${p.y} / ${p.z}`);
      return;
    }
  }
  setStatusText(`${selection.size} piece dipilih dari ${total}${missingNote}`);
}

function setSelection(ids) {
  selection.clear();
  ids.forEach((id) => { if (instances.has(id)) selection.add(id); });
  refreshSelectionVisuals();
  updateSelectionInfo();
  syncSelectionDependentUI();
  labelOnSelectionChange();
}

function toggleSelection(id) {
  if (selection.has(id)) selection.delete(id);
  else selection.add(id);
  refreshSelectionVisuals();
  updateSelectionInfo();
  syncSelectionDependentUI();
  labelOnSelectionChange();
}

// Hanya keping sungguhan. Kalau grup perantara ikut terpilih, satu operasi akan mengenai
// keping yang sama dua kali: sekali lewat grupnya, sekali lewat dirinya sendiri.
function selectAll() {
  setSelection([...instances.entries()].filter(([, n]) => !n.userData.isSubmodel).map(([k]) => k));
}
function clearSelection() { setSelection([]); }

/** Semua keping dengan kode warna LDraw yang sama dengan yang sedang dipilih. */
/**
 * Semua keping yang TERLIHAT sewarna dengan yang sedang dipilih.
 *
 * Dua hal yang dulu salah di sini. Pencocokannya memakai kode warna mentah, padahal kode 16
 * berarti "ikut warna induk" - memilih satu keping di dalam submodel lalu mencari yang
 * sama akan menyapu setiap keping berkode 16 di seluruh model, apa pun warna tampaknya.
 * Dan ia ikut memilih node GRUP, sehingga satu perintah ganti warna bisa mengenai keping
 * yang sama dua kali: sekali lewat grupnya, sekali lewat dirinya sendiri.
 */
function selectSameColour() {
  if (!selection.size) return;
  const wanted = new Set();
  selection.forEach((id) => {
    const node = instances.get(id);
    if (node && node.userData.effColour !== undefined) wanted.add(node.userData.effColour);
  });
  if (!wanted.size) return;
  const ids = [];
  instances.forEach((node, id) => {
    if (node.userData.isSubmodel) return; // grup bukan keping
    if (wanted.has(node.userData.effColour)) ids.push(id);
  });
  setSelection(ids);
  const names = [...wanted].map((c) => colourLabel(c)).join(', ');
  setStatusText(`${ids.length} piece berwarna ${names} dipilih`);
}

/** Node instance terluar yang memuat objek hasil raycast. */
function instanceRootOf(object) {
  let node = object;
  while (node && node !== model) {
    if (nodeToRef.has(node)) return node;
    node = node.parent;
  }
  return null;
}

const raycaster = new THREE.Raycaster();
const pointerNDC = new THREE.Vector2();
function pickAt(clientX, clientY) {
  if (!model) return null;
  const rect = renderer.domElement.getBoundingClientRect();
  pointerNDC.x = ((clientX - rect.left) / rect.width) * 2 - 1;
  pointerNDC.y = -((clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(pointerNDC, camera);
  const hits = raycaster.intersectObject(model, true);
  const hit = hits.find((h) => h.object.isMesh && !h.object.userData.isSelectionOutline);
  return hit ? instanceRootOf(hit.object) : null;
}

// Klik memilih, tarikan mengorbit — batas 6 piksel, sama seperti yang dipakai viewer.
// Tarikan TIDAK dicegat di atas keping (tidak seperti LeoCAD yang menyisakan tombol kiri
// khusus untuk seleksi): dengan begitu orbit tetap bisa dimulai dari mana saja, termasuk
// dari atas model, dan memindahkan keping nanti dikerjakan lewat gizmo yang punya
// pegangannya sendiri.
//
// Mode Pilih Area (tombol B, lihat setBoxSelectMode) adalah pengecualiannya: selama mode
// itu aktif tarikan kiri menjaring keping lewat kotak seleksi gaya Paint, bukan mengorbit —
// dipakai untuk menandai banyak keping sekaligus sebelum dihapus, diganti warna, atau
// dipindahkan bersama.
const CLICK_SLOP_PX = 6;
let pointerDownAt = null;
let boxDragFrom = null; // {x, y} klien, selama tarikan kotak seleksi berlangsung

const boxSelectEl = document.createElement('div');
boxSelectEl.id = 'boxSelect';
Object.assign(boxSelectEl.style, {
  position: 'fixed', border: '1px solid #2a7fff', background: 'rgba(42, 127, 255, 0.15)',
  pointerEvents: 'none', display: 'none', zIndex: 30,
});
document.body.appendChild(boxSelectEl);

const clampedRect = (x0, y0, x1, y1) => ({
  minX: Math.min(x0, x1), maxX: Math.max(x0, x1), minY: Math.min(y0, y1), maxY: Math.max(y0, y1),
});
function showBoxOverlay(rect) {
  boxSelectEl.style.display = 'block';
  boxSelectEl.style.left = `${rect.minX}px`;
  boxSelectEl.style.top = `${rect.minY}px`;
  boxSelectEl.style.width = `${rect.maxX - rect.minX}px`;
  boxSelectEl.style.height = `${rect.maxY - rect.minY}px`;
}
const hideBoxOverlay = () => { boxSelectEl.style.display = 'none'; };

function setBoxSelectMode(on) {
  if (boxSelectOn === on) return;
  boxSelectOn = on;
  if (boxSelectOn) setMoveMode(false); // gizmo geser dan kotak seleksi berebut tombol kiri
  applyLeftMouseBinding();
  const item = document.getElementById('miBoxSelect');
  if (item) { item.textContent = boxSelectOn ? 'Selesai Pilih Area' : 'Pilih Area'; const k = document.createElement('kbd'); k.textContent = 'B'; item.appendChild(k); }
  setStatusText(boxSelectOn
    ? 'Mode Pilih Area: seret untuk menjaring beberapa keping sekaligus.'
    : 'Mode Pilih Area dimatikan.');
}

/** Delapan sudut kotak batas node itu sendiri (bukan turunannya), dalam ruang dunia. */
function worldCornersOf(node) {
  const box = localBoundingBox(node);
  if (box.isEmpty()) return null;
  node.updateMatrixWorld(true);
  return [
    [box.min.x, box.min.y, box.min.z], [box.max.x, box.min.y, box.min.z],
    [box.min.x, box.max.y, box.min.z], [box.max.x, box.max.y, box.min.z],
    [box.min.x, box.min.y, box.max.z], [box.max.x, box.min.y, box.max.z],
    [box.min.x, box.max.y, box.max.z], [box.max.x, box.max.y, box.max.z],
  ].map(([x, y, z]) => new THREE.Vector3(x, y, z).applyMatrix4(node.matrixWorld));
}

/**
 * Keping (bukan grup submodel) yang kotak layarnya bersinggungan dengan `rect` (koordinat
 * klien) — granularitas yang sama dengan klik tunggal: satu keping fisik, bukan grup yang
 * membungkusnya (lihat "grup bukan keping" di selectSameColour).
 */
function idsInRect(rect) {
  const domRect = renderer.domElement.getBoundingClientRect();
  const ids = [];
  instances.forEach((node, id) => {
    if (node.userData.isSubmodel) return;
    const corners = worldCornersOf(node);
    if (!corners) return;
    let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
    corners.forEach((c) => {
      const p = c.clone().project(camera);
      const x = (p.x * 0.5 + 0.5) * domRect.width + domRect.left;
      const y = (-p.y * 0.5 + 0.5) * domRect.height + domRect.top;
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    });
    if (minX <= rect.maxX && maxX >= rect.minX && minY <= rect.maxY && maxY >= rect.minY) ids.push(id);
  });
  return ids;
}

renderer.domElement.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) { pointerDownAt = null; return; }
  pointerDownAt = { x: e.clientX, y: e.clientY };
  if (boxSelectOn) boxDragFrom = { x: e.clientX, y: e.clientY };
});
renderer.domElement.addEventListener('pointermove', (e) => {
  if (!boxDragFrom) return;
  showBoxOverlay(clampedRect(boxDragFrom.x, boxDragFrom.y, e.clientX, e.clientY));
});
renderer.domElement.addEventListener('pointerup', (e) => {
  if (e.button !== 0 || !pointerDownAt) return;
  const moved = Math.hypot(e.clientX - pointerDownAt.x, e.clientY - pointerDownAt.y);
  pointerDownAt = null;

  if (boxDragFrom) {
    const rect = clampedRect(boxDragFrom.x, boxDragFrom.y, e.clientX, e.clientY);
    boxDragFrom = null;
    hideBoxOverlay();
    if (moved > CLICK_SLOP_PX) {
      const ids = idsInRect(rect);
      if (e.ctrlKey || e.metaKey || e.shiftKey) {
        const next = new Set(selection);
        ids.forEach((id) => next.add(id));
        setSelection([...next]);
      } else {
        setSelection(ids);
      }
      setStatusText(ids.length ? `${ids.length} piece dijaring` : 'Tidak ada piece di area itu.');
      return;
    }
    // Tarikan sekecil ini dianggap klik biasa, bukan kotak seleksi — lanjut ke jalur klik.
  }

  if (moved > CLICK_SLOP_PX) return; // itu tarikan orbit, bukan klik
  const node = pickAt(e.clientX, e.clientY);
  if (!node) {
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
    // Klik di ruang kosong membubarkan grup sementara hasil impor, sesuai perilaku yang
    // diminta ("setelah klik area kosong, pieces kembali jadi object individual"). Ini
    // operasi biasa yang masuk riwayat, jadi Ctrl+Z mengembalikan grupnya kalau tidak sengaja.
    if (temporaryGroupId !== null && selection.has(temporaryGroupId)) {
      ungroupSelection();
      return;
    }
    clearSelection();
    return;
  }
  // Klik memilih keping TERDALAM di bawah kursor - itu yang dimaksud "pilih bannya saja".
  // Alt+klik naik satu tingkat, jadi grup yang membungkusnya (misalnya satu minifig utuh)
  // bisa dipilih tanpa ikut membawa seluruh model.
  let id = node.userData.pathKey;
  if (e.altKey) {
    const parent = String(id).includes('/') ? String(id).slice(0, String(id).lastIndexOf('/')) : null;
    const parentKey = parent !== null && !instances.has(parent) && instances.has(Number(parent)) ? Number(parent) : parent;
    if (parentKey !== null && instances.has(parentKey)) id = parentKey;
  }
  if (e.ctrlKey || e.metaKey || e.shiftKey) toggleSelection(id);
  else setSelection([id]);
});

// --- Lembar kerja (tab) ---
//
// Pendekatannya: variabel modul di atas tetap menjadi SATU set "yang sedang aktif" yang
// dipakai seluruh kode, dan berpindah tab menyimpan set itu ke objek lembar kerja lama lalu
// memuat set dari yang baru. Alternatifnya — mengubah setiap acuan menjadi `ws.doc`,
// `ws.selection`, dan seterusnya — menyentuh hampir semua fungsi di berkas ini demi hasil
// yang sama, dengan risiko satu acuan terlewat yang tidak akan tertangkap pemeriksa sintaks.
// Yang penting justru daftar state-nya lengkap, dan itu diuji langsung: pindah tab lalu
// periksa semuanya pulih.
//
// templateCache DAN subfileContextCache ikut per-lembar-kerja, bukan dibagi. Template
// dibangun dengan melampirkan sub-berkas dokumennya sebagai konteks (lihat
// docSubfileContext), jadi template milik dokumen A bisa memuat definisi submodel yang
// artinya lain di dokumen B — persis jenis kesalahan yang tampil sebagai "part tiba-tiba
// salah bentuk" dan sangat sulit dilacak.
let workspaces = [];
let activeWs = null;
let wsCounter = 0;

const wsTabsEl = document.getElementById('wsTabs');

function captureActive() {
  if (!activeWs) return;
  Object.assign(activeWs, {
    doc, model, modelName, modelText, editFileName,
    instances, nodeToRef, selection, history, templateCache, subfileContextCache,
    modelSpan, fitDistance, moveMode: moveModeOn,
    camPos: camera.position.clone(),
    camTarget: controls.target.clone(),
    gridVisible: gridHelper ? gridHelper.visible : true,
  });
}

/**
 * Ganti tab dari LUAR sebuah tugas yang sudah diantre (klik tab, tutup tab, hook debug) —
 * lewat mutationQueue supaya menunggu giliran, bukan menyusup di tengah pemuatan lain yang
 * masih berjalan (lihat catatan di loadTextNow). Kode internal yang SUDAH berjalan sebagai
 * bagian dari tugas yang diantre (mis. baris "activeIsBlank" di loadTextNow) tetap memanggil
 * activateWorkspace() langsung — mengantre ulang di sana hanya akan menundanya ke giliran
 * berikutnya, padahal ia harus berlaku SEKARANG, di tugas yang sedang jalan.
 */
function switchToWorkspace(ws) {
  return enqueue(async () => activateWorkspace(ws));
}

function activateWorkspace(ws) {
  if (activeWs === ws) return;
  captureActive();
  setMoveMode(false);
  closePalette();

  if (activeWs && activeWs.model) scene.remove(activeWs.model);
  activeWs = ws;

  doc = ws.doc;
  model = ws.model;
  modelName = ws.modelName;
  modelText = ws.modelText;
  editFileName = ws.editFileName;
  instances = ws.instances;
  nodeToRef = ws.nodeToRef;
  selection = ws.selection;
  history = ws.history;
  templateCache = ws.templateCache;
  subfileContextCache = ws.subfileContextCache;
  modelSpan = ws.modelSpan;
  fitDistance = ws.fitDistance;

  if (model) scene.add(model);
  fitLightsTo(modelSpan);
  rebuildGrid(modelSpan);
  if (gridHelper) gridHelper.visible = ws.gridVisible !== false;
  // Edge-line visibility is a global display preference (menu Tampilan), not per-workspace —
  // a cached tab's model was built while the toggle held whatever value it had back then, so
  // it needs re-applying here or switching tabs could silently bring back edges the user
  // just turned off.
  if (model) model.traverse((n) => { if (n.isLineSegments) n.visible = edgesVisible; });

  // Kamera dipulihkan apa adanya, bukan dibingkai ulang: berpindah tab lalu kembali harus
  // memberi sudut dan zoom yang sama persis seperti saat ditinggalkan.
  camera.position.copy(ws.camPos);
  controls.target.copy(ws.camTarget);
  targetZoomDistance = null;
  controls.update();

  emptyStateEl.style.display = instances.size ? 'none' : 'grid';
  refreshSelectionVisuals();
  updateSelectionInfo();
  syncSelectionDependentUI();
  syncHistoryUI();
  updateZoomReadout();
  renderTabs();
  renderer.shadowMap.needsUpdate = true;
  if (ws.moveMode) setMoveMode(true);
}

function createWorkspace({ label }) {
  wsCounter += 1;
  const ws = {
    id: wsCounter,
    label: label || `Lembar Kerja ${wsCounter}`,
    doc: null,
    model: null,
    modelName: '',
    modelText: '',
    editFileName: '',
    instances: new Map(),
    nodeToRef: new Map(),
    selection: new Set(),
    history: { past: [], future: [] },
    templateCache: new Map(),
    subfileContextCache: null,
    modelSpan: 200,
    fitDistance: 260,
    moveMode: false,
    camPos: new THREE.Vector3(180, 160, 260),
    camTarget: new THREE.Vector3(0, 0, 0),
    gridVisible: true,
  };
  workspaces.push(ws);
  return ws;
}

/**
 * Lembar kerja kosong tetap punya dokumen, supaya Tempel bisa langsung bekerja.
 *
 * Aktivasinya dilewatkan ke loadText() sebagai `activate` alih-alih dipanggil langsung di
 * sini — kalau lembar kerja aktif SEBELUMNYA masih memuat sesuatu (mis. Buka Berkas yang
 * modelnya besar dan belum tuntas), memindahkan doc/instances global ke lembar kerja baru
 * di tengah jalan membuat pemuatan lama itu berakhir menimpa lembar kerja yang salah. Lihat
 * catatan di loadTextNow().
 */
async function newWorkspace() {
  const ws = createWorkspace({});
  const name = `${ws.label}.ldr`;
  await loadText(`0 FILE ${name}\n0 NOFILE\n`, ws.label, { file: name, intoActive: true, blank: true, activate: ws });
  renderTabs();
  return ws;
}

function closeWorkspace(ws) {
  if (ws.doc && serializeDocument(ws.doc) !== ws.modelText.replace(/\r\n?/g, '\n')) {
    // eslint-disable-next-line no-alert
    if (!window.confirm(`"${ws.label}" punya perubahan yang belum disimpan. Tutup saja?`)) return;
  }
  // Diantre lewat mutationQueue, bukan dijalankan langsung: menutup tab ini SAAT
  // loadTextNow/buildScene miliknya sendiri masih berjalan (mis. set resmi besar yang
  // masih mengambil part lewat jaringan) dulu meninggalkan THREE.Group setengah-jadi
  // yang tidak pernah terbuang. Sebabnya ws.model hanyalah SNAPSHOT yang ditulis
  // captureActive() — dan saat itu belum sempat berjalan — sedangkan Group yang sudah
  // ditambahkan buildScene() ke scene sejak awal (sebelum kontennya lengkap) terus
  // menerima keping baru dari proses yang masih jalan, dan muncul lagi setelah pindah
  // tab sebagai keping "cache" dari lembar kerja yang seharusnya sudah tertutup.
  // Mengantre di sini menjamin closeWorkspace baru bekerja setelah pemuatan itu (kalau
  // ada) benar-benar tuntas dan ws.model sudah mencerminkan keadaan sebenarnya.
  enqueue(async () => {
    const idx = workspaces.indexOf(ws);
    if (idx < 0) return;
    workspaces.splice(idx, 1);
    if (ws.model) {
      scene.remove(ws.model);
      disposeTree(ws.model, { keepShared: true });
    }
    if (activeWs === ws) {
      activeWs = null; // sudah dilepas dari scene; jangan dicoba disimpan lagi
      const next = workspaces[Math.min(idx, workspaces.length - 1)];
      // Panggil activateWorkspace() langsung, bukan switchToWorkspace(): kita SUDAH ada
      // di dalam tugas yang diantre, jadi mengantre ulang di sini hanya akan menundanya
      // ke giliran berikutnya, padahal ia harus berlaku sekarang.
      if (next) activateWorkspace(next);
      else newWorkspace();
    } else {
      renderTabs();
    }
  });
}

function wsIsDirty(ws) {
  return !!ws.doc && serializeDocument(ws.doc) !== ws.modelText.replace(/\r\n?/g, '\n');
}

function renderTabs() {
  wsTabsEl.innerHTML = '';
  workspaces.forEach((ws) => {
    const tab = document.createElement('div');
    tab.className = `wsTab${ws === activeWs ? ' active' : ''}`;
    tab.title = ws.modelName ? `${ws.modelName}${ws.editFileName ? ` — ${ws.editFileName}` : ''}` : ws.label;
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = ws.label;
    tab.appendChild(name);
    if (wsIsDirty(ws)) {
      const dot = document.createElement('span');
      dot.className = 'dirty';
      dot.textContent = '•';
      dot.title = 'Ada perubahan yang belum disimpan';
      tab.appendChild(dot);
    }
    const close = document.createElement('button');
    close.className = 'close';
    close.type = 'button';
    close.textContent = '×';
    close.title = 'Tutup lembar kerja';
    close.addEventListener('click', (e) => { e.stopPropagation(); closeWorkspace(ws); });
    tab.appendChild(close);
    tab.addEventListener('click', () => switchToWorkspace(ws));
    wsTabsEl.appendChild(tab);
  });
}

// --- Clipboard (berlaku antar lembar kerja) ---
//
// Isinya data biasa, bukan acuan ke ref atau node — itulah yang membuat tempel antar-tab
// benar dengan sendirinya: tidak ada apa pun yang masih menunjuk dokumen sumber, jadi
// menutup tab sumber setelah menyalin tetap aman.
let clipboard = null;

function copySelection() {
  const refs = selectedRefsInOrder();
  if (!refs.length) return;
  clipboard = {
    sourceWorkspaceId: activeWs ? activeWs.id : null,
    items: refs.map((ref) => ({
      file: ref.file, colour: ref.colour, pos: { ...ref.pos }, mat: Array.from(ref.mat),
      decals: ref.decals ? ref.decals.map((d) => ({ ...d })) : undefined,
    })),
  };
  setStatusText(`${refs.length} piece disalin`);
  syncSelectionDependentUI();
}

function pasteClipboard() {
  if (!clipboard || !clipboard.items.length || !doc) return Promise.resolve();
  const file = findFile(doc, editFileName) || doc.files[0];
  if (!file) return Promise.resolve();
  // Ditempel pada koordinat aslinya, kecuali menempel kembali ke lembar kerja yang sama —
  // di situ salinannya akan tertimpa persis di atas aslinya dan pengguna tidak bisa melihat
  // hasilnya, jadi digeser satu stud. Antar-tab justru sebaliknya: koordinat asli itulah
  // yang membuat bagian yang disalin mendarat di tempat yang sama seperti di model sumber.
  const sameWs = clipboard.sourceWorkspaceId === (activeWs ? activeWs.id : null);
  const offset = sameWs ? STUD_LDU : 0;
  const created = [];
  return commit(`Tempel ${clipboard.items.length} piece`, () => {
    clipboard.items.forEach((item) => {
      const clone = addRef(doc, file, item);
      clone.pos.x += offset;
      created.push(clone.id);
    });
  }).then(() => {
    // Hasil tempel langsung terpilih, supaya bisa digeser bersama-sama tanpa memilih ulang.
    setSelection(created);
    return created;
  });
}

// --- Fase 4: gabung model, grup sementara, putar ---
//
// Model yang diimpor masuk sebagai SATU sub-berkas .mpd dengan satu baris referensi ke sana.
// Itu bukan trik: submodel memang mekanisme MPD untuk "sekumpulan part yang diperlakukan
// sebagai satu benda", jadi impornya langsung bisa digeser/diputar utuh, dan berkas hasil
// simpannya tetap sah dibaca alat LDraw lain. "Lepaskan Grup" mengganti baris itu dengan
// isinya, dengan transform grup dikomposisikan ke tiap keping — lihat ungroupRef.
let temporaryGroupId = null; // id ref grup yang baru diimpor dan belum dilepas

function setTemporaryGroup(refId) {
  temporaryGroupId = refId;
  syncSelectionDependentUI();
}

const ADD_GAP_LDU = STUD_LDU * 3; // jarak antar model yang ditambahkan, supaya tidak menumpuk

/** Kotak batas dunia seluruh isi lembar kerja (kosong bila belum ada piece). */
function workspaceWorldBox() {
  const box = new THREE.Box3();
  if (model) box.setFromObject(model);
  return box;
}

/**
 * Tambahkan satu atau banyak berkas (.mpd/.ldr/.dat/.l3b/.io) ke lembar kerja yang aktif.
 * Tiap berkas otomatis menjadi SATU grup (submodel), dan grup kedua dst. diletakkan di
 * sebelah kanan isi yang sudah ada, bukan ditumpuk di titik asal — jadi tidak perlu lagi
 * salin-tempel antar lembar kerja. Seluruh penambahan satu kali jalan jadi satu langkah Undo.
 */
async function addModelsToWorkspace(files) {
  const list = Array.from(files || []).filter(Boolean);
  if (!list.length) return;
  if (!doc) await newWorkspace();
  const targetFile = findFile(doc, editFileName) || doc.files[0];
  if (!targetFile) return;

  const addedKeys = [];
  const failed = [];
  let lastRefId = null;
  const hadContent = !workspaceWorldBox().isEmpty();
  const undoDepth = history.past.length;
  for (let i = 0; i < list.length; i += 1) {
    const file = list[i];
    setStatusText(`Menambahkan ${file.name} (${i + 1}/${list.length})...`);
    let source;
    try {
      source = parseDocument(await readModelText(file));
    } catch (err) {
      console.error(err);
      failed.push(file.name);
      continue;
    }
    if (!source.files.length) { failed.push(file.name); continue; }
    const before = workspaceWorldBox();

    let groupRefId = null;
    await commit(`Tambahkan ${file.name}`, () => {
      const groupRef = mergeDocumentAsGroup(doc, source, targetFile, { groupName: file.name });
      if (groupRef) groupRefId = groupRef.id;
    });
    if (groupRefId === null) { failed.push(file.name); continue; }
    lastRefId = groupRefId;

    // Model berikutnya digeser ke kanan isi lembar kerja (sumbu X sama di dunia dan LDraw),
    // dasarnya rata dan pusat Z-nya disejajarkan. Pengukuran memakai node hasil rebuild.
    const ref = refsOf(targetFile).find((r) => r.id === groupRefId);
    const [key] = ref ? pathKeysForRefs([ref]) : [];
    const node = key === undefined ? null : instances.get(key);
    if (ref && node && !before.isEmpty()) {
      const mine = new THREE.Box3().setFromObject(node);
      if (!mine.isEmpty()) {
        const dx = before.max.x + ADD_GAP_LDU - mine.min.x;
        const dyWorld = before.min.y - mine.min.y;
        const dzWorld = (before.min.z + before.max.z) / 2 - (mine.min.z + mine.max.z) / 2;
        await commit(`Atur posisi ${file.name}`, () => translateRef(ref, dx, -dyWorld, -dzWorld));
      }
    }
    const placed = refsOf(targetFile).find((r) => r.id === groupRefId);
    const [placedKey] = placed ? pathKeysForRefs([placed]) : [];
    if (placedKey !== undefined) addedKeys.push(placedKey);
  }

  // Penambahan + penataan posisi seluruh berkas dijadikan SATU langkah Undo.
  if (history.past.length > undoDepth + 1) {
    const first = history.past[undoDepth];
    history.past.splice(undoDepth, history.past.length - undoDepth, {
      label: list.length === 1 ? first.label : `Tambahkan ${list.length} model`,
      snapshot: first.snapshot,
    });
    syncHistoryUI();
  }

  if (!addedKeys.length) { setStatusText('Gagal menambahkan model.'); return; }
  setSelection(addedKeys);
  const failNote = failed.length ? ` (gagal: ${failed.join(', ')})` : '';
  if (list.length === 1 && lastRefId !== null) {
    // Langsung terpilih sebagai satu keping, persis seperti menaruh objek ke kanvas: bisa
    // langsung digeser/diputar tanpa memilih apa pun lebih dulu.
    setTemporaryGroup(lastRefId);
    setMoveMode(true);
    setStatusText(`${list[0].name} ditambahkan sebagai grup — geser/putar, lalu Lepaskan Grup kalau sudah pas`);
  } else {
    setTemporaryGroup(null);
    const box = workspaceWorldBox();
    if (!box.isEmpty() && (!hadContent || addedKeys.length > 1)) frameBox(box);
    setStatusText(`${addedKeys.length} model ditambahkan, masing-masing sebagai satu grup${failNote}`);
  }
}
const addModelToWorkspace = (file) => addModelsToWorkspace(file ? [file] : []);

/**
 * Piece yang sedang terpilih dan BISA dijadikan grup sekarang: minimal dua, dan sama-sama
 * berada LANGSUNG di satu berkas yang sama — berkas utama, ATAU submodel manapun yang sudah
 * bersarang (mis. satu bagian gedung di model resmi yang hampir seluruhnya submodel).
 * Batasnya "satu induk yang sama", bukan "harus di berkas utama": mencampur piece dari dua
 * induk berbeda dalam satu grup baru berarti menghitung ulang transform lintas keduanya, dan
 * itu bukan operasi yang jelas maknanya (grup yang mana yang jadi acuan?).
 */
function groupableRefs() {
  const refs = selectedRefsInOrder();
  if (!doc || refs.length < 2) return [];
  const owner = doc.files.find((f) => refsOf(f).includes(refs[0]));
  if (!owner) return [];
  const here = refsOf(owner);
  return refs.every((ref) => here.includes(ref)) ? refs : [];
}

/**
 * Kebalikan dari Lepaskan Grup: bungkus piece yang sedang terpilih jadi satu submodel baru,
 * supaya bisa digeser/diputar sebagai satu benda dan gampang dilepas lagi nanti.
 */
function groupSelection() {
  const refs = groupableRefs();
  if (!refs.length) {
    const selected = selectedRefsInOrder();
    setStatusText(selected.length < 2
      ? 'Pilih minimal dua piece untuk dijadikan grup.'
      : 'Piece yang dipilih harus berada di grup/berkas yang sama untuk dijadikan satu grup.');
    return Promise.resolve();
  }
  let groupRef = null;
  return commit(`Jadikan grup (${refs.length} piece)`, () => {
    groupRef = groupRefs(doc, refs);
  }).then(() => {
    if (!groupRef) return;
    // Kalau grup barunya sendiri bersarang (dibuat dari piece yang sudah di dalam submodel
    // lain), kuncinya di `instances` BUKAN groupRef.id polos, melainkan gabungan jalur milik
    // induknya (mis. "1/5") — lihat pathKeysForRefs().
    const [key] = pathKeysForRefs([groupRef]);
    setSelection(key === undefined ? [] : [key]);
    setTemporaryGroup(key === undefined ? null : key);
    setStatusText(`${refs.length} piece dijadikan satu grup — Lepaskan Grup untuk memisahkannya lagi.`);
  });
}

function ungroupSelection() {
  const refs = selectedRefsInOrder().filter((ref) => isSubfileRef(doc, ref.file));
  if (!refs.length) return Promise.resolve();
  const createdIds = [];
  return commit(`Lepaskan grup (${refs.length})`, () => {
    refs.forEach((ref) => {
      const ids = ungroupRef(doc, ref);
      if (ids) createdIds.push(...ids);
    });
  }).then(() => {
    setTemporaryGroup(null);
    if (!createdIds.length) return;
    // Grup yang dilepas bisa saja sendiri sudah bersarang (mis. submodel di dalam submodel
    // lain), jadi anak-anak barunya juga bersarang — cari ref-nya lebih dulu (ungroupRef
    // cuma mengembalikan id polos), baru selesaikan jalurnya lewat pathKeysForRefs().
    const wanted = new Set(createdIds);
    const createdRefs = [];
    doc.files.forEach((f) => refsOf(f).forEach((r) => { if (wanted.has(r.id)) createdRefs.push(r); }));
    setSelection(pathKeysForRefs(createdRefs));
  });
}

// --- Putar ---
//
// Sudutnya dikunci ke kelipatan 90 derajat. Model LDraw hampir selalu dibangun pada orientasi
// tegak lurus, dan sudut bebas hasil tarikan mouse akan menghasilkan matriks berisi angka
// seperti 0.9998 yang membuat part tidak pernah benar-benar duduk pas di stud.
const ROTATION_STEP_DEG = 90;

/** Matriks rotasi LDraw untuk satu sumbu dunia. */
function rotationMatrixFor(axis, degrees) {
  const r = THREE.MathUtils.degToRad(degrees);
  const c = Math.round(Math.cos(r) * 1e9) / 1e9; // 90 derajat harus menghasilkan 0 dan 1 bulat,
  const s = Math.round(Math.sin(r) * 1e9) / 1e9; // bukan 6.1e-17 yang mengotori berkas
  if (axis === 'x') return [1, 0, 0, 0, c, -s, 0, s, c];
  if (axis === 'z') return [c, -s, 0, s, c, 0, 0, 0, 1];
  return [c, 0, s, 0, 1, 0, -s, 0, c]; // y
}

/** Titik pusat pilihan dalam ruang LDraw (rata-rata posisi referensinya). */
function selectionCentreLdraw() {
  const refs = selectedRefsInOrder();
  if (!refs.length) return { x: 0, y: 0, z: 0 };
  const sum = refs.reduce((acc, r) => ({ x: acc.x + r.pos.x, y: acc.y + r.pos.y, z: acc.z + r.pos.z }), { x: 0, y: 0, z: 0 });
  return { x: sum.x / refs.length, y: sum.y / refs.length, z: sum.z / refs.length };
}

function rotateSelection(axis, degrees = ROTATION_STEP_DEG) {
  const refs = selectedRefsInOrder();
  if (!refs.length) return Promise.resolve();
  const centre = selectionCentreLdraw();
  const ids = refs.map((r) => r.id);
  const label = `Putar ${refs.length} piece ${degrees}° (${axis.toUpperCase()})`;
  return commit(label, () => {
    const file = findFile(doc, editFileName) || doc.files[0];
    const live = refsOf(file).filter((r) => ids.includes(r.id));
    rotateRefsAbout(live, rotationMatrixFor(axis, degrees), centre);
  });
}

// --- Simpan ---
//
// Dokumenlah yang ditulis, bukan scene — jadi berkas keluaran memuat baris yang tidak
// disentuh persis seperti aslinya (lihat serializeDocument), dan hanya baris yang benar-benar
// diedit yang diformat ulang.
function downloadText(filename, text) {
  const blob = new Blob([text], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function suggestedFileName() {
  const base = (modelName || activeWs?.label || 'model').replace(/\.(mpd|ldr)$/i, '');
  const ext = /\.ldr$/i.test(modelName) ? 'ldr' : 'mpd';
  return `${base}.${ext}`;
}

// Dialog "Simpan Sebagai" bergaya kartu yang sama dengan palet warna/bantuan, bukan
// window.prompt() bawaan browser yang tidak bisa ditata dan terasa lepas dari aplikasi.
const saveAsDialogEl = document.getElementById('saveAsDialog');
const saveAsInputEl = document.getElementById('saveAsInput');
let saveAsResolve = null;

function saveAsOpen() { return saveAsDialogEl.style.display !== 'none'; }

function askSaveAsName(defaultName) {
  saveAsInputEl.value = defaultName;
  saveAsDialogEl.style.display = 'grid';
  saveAsInputEl.focus();
  const dot = defaultName.lastIndexOf('.');
  saveAsInputEl.setSelectionRange(0, dot > 0 ? dot : defaultName.length);
  return new Promise((resolve) => { saveAsResolve = resolve; });
}

function closeSaveAsDialog(answer) {
  saveAsDialogEl.style.display = 'none';
  const resolve = saveAsResolve;
  saveAsResolve = null;
  resolve?.(answer);
}

document.getElementById('saveAsConfirm').addEventListener('click', () => closeSaveAsDialog(saveAsInputEl.value.trim() || null));
document.getElementById('saveAsCancel').addEventListener('click', () => closeSaveAsDialog(null));
document.getElementById('saveAsClose').addEventListener('click', () => closeSaveAsDialog(null));
saveAsDialogEl.addEventListener('click', (e) => { if (e.target === saveAsDialogEl) closeSaveAsDialog(null); });
saveAsInputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); closeSaveAsDialog(saveAsInputEl.value.trim() || null); }
});

async function saveActive({ askName = false } = {}) {
  if (!doc) return;
  let filename = suggestedFileName();
  if (askName) {
    const answer = await askSaveAsName(filename);
    if (!answer) return;
    filename = answer;
  }
  const text = serializeDocument(doc);
  downloadText(filename, text);
  // Setelah disimpan, teks inilah acuan "belum berubah" yang baru — kalau tidak, tanda •
  // akan tetap menyala walau pengguna baru saja menyimpan.
  modelText = text;
  if (activeWs) {
    activeWs.modelText = text;
    activeWs.label = filename;
    activeWs.modelName = filename;
  }
  modelName = filename;
  updateDirtyMarker();
  renderTabs();
  setStatusText(`Disimpan sebagai ${filename}`);
}

// --- Interaksi UI ---
fileInputEl.addEventListener('change', () => {
  const file = fileInputEl.files?.[0];
  fileInputEl.value = ''; // supaya memilih berkas yang sama dua kali tetap memicu change
  openFile(file);
});
const pickFile = () => fileInputEl.click();
document.getElementById('emptyOpenBtn').addEventListener('click', pickFile);
document.getElementById('miOpen').addEventListener('click', pickFile);

['dragenter', 'dragover'].forEach((type) => {
  viewportEl.addEventListener(type, (e) => {
    e.preventDefault();
    viewportEl.classList.add('dragover');
  });
});
['dragleave', 'drop'].forEach((type) => {
  viewportEl.addEventListener(type, (e) => {
    e.preventDefault();
    if (type === 'dragleave' && e.relatedTarget && viewportEl.contains(e.relatedTarget)) return;
    viewportEl.classList.remove('dragover');
  });
});
// Seret berkas ke kanvas = TAMBAHKAN ke lembar kerja aktif, tiap berkas jadi satu grup (bisa
// banyak sekaligus). Tahan Shift untuk perilaku lama: buka sebagai lembar kerja baru.
viewportEl.addEventListener('drop', (e) => {
  const files = Array.from(e.dataTransfer?.files || []);
  if (!files.length) return;
  if (e.shiftKey) openFile(files[0]);
  else addModelsToWorkspace(files);
});

// Menu bar: satu menu terbuka sekaligus, tertutup saat klik di luar atau Esc.
const menus = Array.from(document.querySelectorAll('[data-menu]'));
function closeMenus() { menus.forEach((m) => m.classList.remove('open')); }
menus.forEach((menu) => {
  menu.querySelector('.menuBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    const wasOpen = menu.classList.contains('open');
    closeMenus();
    if (!wasOpen) menu.classList.add('open');
  });
  // Berpindah menu dengan hover hanya SETELAH satu menu dibuka, meniru perilaku menu bar
  // desktop: sebelum ada yang terbuka, sekadar melewatkan kursor tidak membuka apa pun.
  menu.querySelector('.menuBtn').addEventListener('mouseenter', () => {
    if (!menus.some((m) => m.classList.contains('open'))) return;
    closeMenus();
    menu.classList.add('open');
  });
});
document.addEventListener('click', closeMenus);
document.querySelectorAll('.menuItem').forEach((item) => {
  item.addEventListener('click', closeMenus);
  // Item yang belum aktif diberi keterangan fase, bukan dibiarkan mati tanpa penjelasan.
  const phase = item.dataset.phase;
  if (phase && item.disabled) item.title = `Tersedia di Fase ${phase}`;
});

// --- Riwayat (Urungkan / Ulangi) ---
//
// Berbasis snapshot dokumen, bukan pasangan do/undo per operasi. Alasannya: dokumen ini
// kecil (ratusan baris, bukan ratusan ribu), dan setiap operasi baru otomatis dapat undo
// yang benar tanpa harus menulis kebalikannya — kebalikan yang salah tulis adalah sumber
// bug undo yang paling umum dan paling sulit dilihat. Batas riwayat menjaga memori.
const HISTORY_LIMIT = 60;
let history = { past: [], future: [] };

async function applyDocumentChange() {
  // Selalu bangun ulang penuh dari dokumen, bukan menambal node yang berubah. Untuk model
  // sebesar ini biayanya klon puluhan node (template sudah di-cache, tidak ada unduhan),
  // dan imbalannya scene TIDAK MUNGKIN menyimpang dari dokumen — kelas bug tambal-sebagian
  // yang paling mahal untuk dilacak nanti.
  const keep = [...selection];
  const result = await buildScene();
  setSelection(keep.filter((id) => instances.has(id)));
  updateDirtyMarker();
  updateSelectionInfo(result.missing);
  syncHistoryUI();
  // Kartu kosong harus ikut hilang begitu piece pertama ditambahkan ke lembar kerja yang
  // baru dibuat — sebelumnya hanya disinkronkan saat memuat berkas, jadi "Mulai Rakit Baru"
  // menambah piece yang tertutup kartu ini (transparan tapi tetap menangkap klik).
  emptyStateEl.style.display = result.placed ? 'none' : 'grid';
  return result;
}

// Mutasi dijalankan berurutan, satu per satu. Membangun ulang scene itu async (template
// bisa perlu dimuat), dan di tengahnya `instances` sengaja dikosongkan dulu — jadi operasi
// kedua yang menyusul sebelum yang pertama selesai akan membaca keadaan setengah jadi dan
// diam-diam tidak melakukan apa pun. Itu bukan skenario karangan: menekan Hapus dua kali
// cepat, atau memilih warna sementara rebuild sebelumnya masih jalan, sudah cukup.
let mutationQueue = Promise.resolve();
function enqueue(task) {
  mutationQueue = mutationQueue.then(task, task); // kegagalan satu operasi tidak boleh membekukan sisanya
  return mutationQueue;
}

function commit(label, mutate) {
  return enqueue(async () => {
    const before = snapshotDocument(doc);
    mutate();
    history.past.push({ label, snapshot: before });
    if (history.past.length > HISTORY_LIMIT) history.past.shift();
    history.future.length = 0;
    subfileContextCache = null; releaseSubfileBlobs(doc); // dokumen berubah: konteks & template ikut kedaluwarsa
    templateCache.clear();
    await applyDocumentChange();
  });
}

function undo() {
  return enqueue(async () => {
    if (!history.past.length) return;
    const entry = history.past.pop();
    history.future.push({ label: entry.label, snapshot: snapshotDocument(doc) });
    restoreDocument(doc, entry.snapshot);
    subfileContextCache = null; releaseSubfileBlobs(doc);
    templateCache.clear();
    await applyDocumentChange();
    setStatusText(`Diurungkan: ${entry.label}`);
  });
}

function redo() {
  return enqueue(async () => {
    if (!history.future.length) return;
    const entry = history.future.pop();
    history.past.push({ label: entry.label, snapshot: snapshotDocument(doc) });
    restoreDocument(doc, entry.snapshot);
    subfileContextCache = null; releaseSubfileBlobs(doc);
    templateCache.clear();
    await applyDocumentChange();
    setStatusText(`Diulangi: ${entry.label}`);
  });
}

function syncHistoryUI() {
  const undoBtn = document.getElementById('miUndo');
  const redoBtn = document.getElementById('miRedo');
  if (undoBtn) {
    undoBtn.disabled = !history.past.length;
    undoBtn.title = history.past.length ? `Urungkan: ${history.past[history.past.length - 1].label}` : '';
  }
  if (redoBtn) {
    redoBtn.disabled = !history.future.length;
    redoBtn.title = history.future.length ? `Ulangi: ${history.future[history.future.length - 1].label}` : '';
  }
}

/**
 * Tanda "belum disimpan" digambar ulang bersama seluruh tab strip. Tab-nya dinamis sekarang
 * (satu per lembar kerja), jadi menambal satu elemen tanda tidak lagi cukup — dan tandanya
 * juga harus benar untuk tab yang TIDAK sedang aktif.
 */
function updateDirtyMarker() {
  if (activeWs) activeWs.doc = doc;
  renderTabs();
}

// --- Operasi pada keping terpilih ---
// Dedup per BARIS dokumen. Submodel yang dipakai berkali-kali memunculkan satu baris
// sebagai beberapa keping; tanpa ini "geser 20 LDU" pada dua salinan menggeser barisnya
// 40 LDU.
const selectedRefsInOrder = () => {
  const seen = new Set();
  return [...selection]
    .map((id) => nodeToRef.get(instances.get(id)))
    .filter((ref) => ref && !seen.has(ref.id) && seen.add(ref.id));
};

/**
 * Berkas yang benar-benar MEMUAT `ref` sebagai baris langsung — bisa berkas utama, atau
 * submodel manapun kalau ref-nya sudah bersarang. Operasi yang menyalin sebuah ref (Duplikat,
 * Tempel dalam lembar kerja yang sama) harus menaruh salinannya di SINI, bukan selalu di
 * berkas yang sedang disunting: `ref.pos`/`ref.mat` adalah koordinat LOKAL relatif ke induk
 * TEMPAT ref itu berada, jadi menaruh nilai yang sama di berkas lain (mis. berkas utama)
 * berarti ruang koordinatnya beda — hasilnya piece muncul di tempat yang salah sama sekali.
 */
function ownerFileOf(ref) {
  return doc.files.find((f) => refsOf(f).includes(ref)) || null;
}

/**
 * Kunci `instances` (lihat instantiateTree) untuk sekumpulan ref, apa pun kedalaman
 * bersarangnya. Untuk ref di berkas utama kuncinya sama dengan ref.id, tapi untuk ref
 * bersarang kuncinya jalur gabungan ("induk/id") — jadi tidak bisa ditebak dari id polos,
 * harus dicari lewat nodeToRef setelah scene dibangun ulang.
 */
function pathKeysForRefs(refs) {
  const wanted = new Set(refs);
  const keys = [];
  instances.forEach((node, key) => { if (wanted.has(nodeToRef.get(node))) keys.push(key); });
  return keys;
}

function deleteSelection() {
  const refs = selectedRefsInOrder();
  if (!refs.length) return Promise.resolve();
  const ids = refs.map((r) => r.id);
  return commit(`Hapus ${refs.length} piece`, () => removeRefs(doc, ids));
}

function duplicateSelection() {
  const refs = selectedRefsInOrder();
  if (!refs.length) return Promise.resolve();
  const created = [];
  return commit(`Duplikat ${refs.length} piece`, () => {
    refs.forEach((ref) => {
      // Duplikat harus mendarat di berkas yang SAMA dengan aslinya (lihat ownerFileOf) —
      // bukan selalu berkas utama. Sebelumnya klon piece yang sudah bersarang di submodel
      // ditaruh di berkas utama memakai posisi lokalnya apa adanya, jadi lepas dari transform
      // induknya dan muncul di tempat yang sama sekali salah — persis keluhan "posisinya
      // jadi tidak sama" saat menduplikat piece dari dalam grup/submodel.
      const owner = ownerFileOf(ref);
      if (!owner) return;
      const clone = addRef(doc, owner, ref);
      // Digeser satu stud supaya salinannya terlihat, bukan tersembunyi persis di bawah
      // aslinya — kalau menumpuk, pengguna tidak tahu duplikatnya jadi atau tidak.
      clone.pos.x += STUD_LDU;
      created.push(clone);
    });
  }).then(() => setSelection(pathKeysForRefs(created)));
}

function applyColourToSelection(code) {
  const refs = selectedRefsInOrder();
  if (!refs.length) return Promise.resolve();
  const label = colourTable.get(String(code))?.name || `kode ${code}`;
  return commit(`Ganti warna ${refs.length} piece ke ${label}`, () => {
    refs.forEach((ref) => setRefColour(ref, code));
  });
}

// --- Palet warna ---
const paletteEl = document.getElementById('palette');
const paletteGridEl = document.getElementById('paletteGrid');
const paletteSearchEl = document.getElementById('paletteSearch');
const paletteTitleEl = document.getElementById('paletteTitle');

function renderPalette(filter = '') {
  const q = filter.trim().toLowerCase();
  const current = new Set(selectedRefsInOrder().map((r) => String(r.colour)));
  paletteGridEl.innerHTML = '';
  const entries = [...colourTable.entries()]
    .filter(([code, info]) => !q || info.name.toLowerCase().includes(q) || code.includes(q))
    .sort((a, b) => Number(a[0]) - Number(b[0]));
  if (!entries.length) {
    const note = document.createElement('div');
    note.id = 'paletteEmpty';
    note.textContent = 'Tidak ada warna yang cocok.';
    paletteGridEl.appendChild(note);
    return;
  }
  entries.forEach(([code, info]) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.style.background = info.hex;
    btn.title = `${info.name} (kode ${code})`;
    if (current.has(code)) btn.classList.add('current');
    btn.addEventListener('click', () => {
      closePalette();
      applyColourToSelection(Number(code));
    });
    paletteGridEl.appendChild(btn);
  });
}

function openPalette() {
  if (!selection.size) return;
  paletteTitleEl.textContent = `Ganti Warna — ${selection.size} piece terpilih`;
  paletteSearchEl.value = '';
  renderPalette();
  paletteEl.style.display = 'grid';
  paletteSearchEl.focus();
}
function closePalette() { paletteEl.style.display = 'none'; }
const paletteOpen = () => paletteEl.style.display !== 'none';

paletteSearchEl.addEventListener('input', () => renderPalette(paletteSearchEl.value));
document.getElementById('paletteClose').addEventListener('click', closePalette);
paletteEl.addEventListener('click', (e) => { if (e.target === paletteEl) closePalette(); });

// --- Label teks ---
//
// Label menempel di SATU part terpilih (lihat decals.js untuk bentuknya dan mpd.js untuk cara
// disimpan). Panel bekerja pada salinan kerja (`labelDraft`): setiap perubahan hanya membangun
// ulang label di node itu supaya hasilnya langsung terlihat, dan baru "Simpan" yang menulisnya
// ke dokumen lewat commit() - jadi satu langkah undo per penyimpanan, bukan per ketikan.
const labelPanelEl = document.getElementById('labelPanel');
const labelEls = Object.fromEntries([
  'Target', 'List', 'New', 'NewImage', 'ImageInput', 'Text', 'Font', 'Face', 'Color', 'H', 'Bold', 'Italic', 'BgOn', 'Bg',
  'OutlineOn', 'Outline', 'U', 'V', 'Rot', 'UVal', 'VVal', 'RotVal', 'Save', 'Delete', 'Close',
].map((k) => [k, document.getElementById(`label${k}`)]));
let labelRef = null; // ref dokumen yang sedang diberi label
let labelDraft = []; // daftar label kerja (sudah dinormalisasi)
let labelIndex = 0;
let labelPristine = false; // satu-satunya label adalah teks bawaan yang belum disentuh

Object.entries(DECAL_FACES).forEach(([key, f]) => {
  const opt = document.createElement('option');
  opt.value = key;
  opt.textContent = f.label;
  labelEls.Face.appendChild(opt);
});

/** Sisi yang sedang menghadap kamera untuk part yang sedang diberi label. */
const labelVisibleFace = () => {
  const node = labelNode();
  return node ? faceTowardCamera(node, camera.position) : DECAL_DEFAULTS.face;
};

const labelPanelOpen = () => labelPanelEl.style.display !== 'none';
const labelNode = () => {
  if (!labelRef) return null;
  const key = pathKeysForRefs([labelRef])[0];
  return key === undefined ? null : instances.get(key);
};

/** Bangun ulang label di node sesuai draf, tanpa menyentuh dokumen. */
function labelPreview() {
  const node = labelNode();
  if (!node) return;
  detachDecals(node);
  attachDecals(node, labelDraft);
}

function labelRestorePreview() {
  const node = labelNode();
  if (!node || !labelRef) return;
  detachDecals(node);
  attachDecals(node, labelRef.decals);
}

const labelFormFields = () => [
  labelEls.Text, labelEls.Font, labelEls.Face, labelEls.Color, labelEls.H, labelEls.Bold,
  labelEls.Italic, labelEls.BgOn, labelEls.Bg, labelEls.OutlineOn, labelEls.Outline,
  labelEls.U, labelEls.V, labelEls.Rot, labelEls.Delete,
];

function labelFillForm() {
  const d = labelDraft[labelIndex];
  labelFormFields().forEach((el) => { el.disabled = !d; });
  // Kolom khusus teks disembunyikan untuk label gambar - tidak ada artinya di sana.
  labelPanelEl.querySelectorAll('.onlyText').forEach((el) => {
    el.style.display = d && d.type === 'image' ? 'none' : '';
  });
  if (!d) return;
  labelEls.Face.value = d.face;
  labelEls.H.value = d.h;
  if (d.type === 'text') {
    labelEls.Text.value = d.text;
    labelEls.Font.value = d.font;
    labelEls.Color.value = d.color;
    labelEls.Bold.checked = d.bold;
    labelEls.Italic.checked = d.italic;
    labelEls.BgOn.checked = !!d.bg;
    if (d.bg) labelEls.Bg.value = d.bg;
    labelEls.OutlineOn.checked = !!d.outline;
    if (d.outline) labelEls.Outline.value = d.outline;
  }
  const node = labelNode();
  const size = node ? localBoxOf(node).getSize(new THREE.Vector3()) : null;
  const span = Math.ceil(Math.max(size ? size.x : 0, size ? size.y : 0, size ? size.z : 0, 40) * 1.2);
  [labelEls.U, labelEls.V].forEach((el) => { el.min = -span; el.max = span; });
  labelEls.U.value = d.u;
  labelEls.V.value = d.v;
  labelEls.Rot.value = d.rot;
  labelEls.UVal.textContent = Math.round(d.u);
  labelEls.VVal.textContent = Math.round(d.v);
  labelEls.RotVal.textContent = `${Math.round(d.rot)}°`;
}

function labelFillList() {
  labelEls.List.innerHTML = '';
  if (!labelDraft.length) {
    const opt = document.createElement('option');
    opt.textContent = '(belum ada label)';
    labelEls.List.appendChild(opt);
  }
  labelDraft.forEach((d, i) => {
    const opt = document.createElement('option');
    opt.value = String(i);
    const first = d.type === 'image' ? '[gambar]' : d.text.split('\n')[0];
    opt.textContent = `${i + 1}. ${first.length > 28 ? `${first.slice(0, 28)}…` : first || '(kosong)'}`;
    labelEls.List.appendChild(opt);
  });
  labelEls.List.value = String(labelIndex);
  labelEls.List.disabled = !labelDraft.length;
}

function labelRefresh() {
  labelFillList();
  labelFillForm();
}

function openLabelPanel() {
  const refs = selectedRefsInOrder();
  if (refs.length !== 1) {
    setStatusText('Pilih satu piece untuk diberi label.');
    return;
  }
  if (labelPanelOpen()) labelRestorePreview();
  labelRef = refs[0];
  labelDraft = (labelRef.decals || []).map((d) => normalizeDecal(d));
  labelIndex = 0;
  labelEls.Target.textContent = `Piece: ${labelRef.file}`;
  labelPanelEl.style.display = 'flex';
  labelPristine = false;
  if (!labelDraft.length) {
    labelDraft.push(normalizeDecal({ ...DECAL_DEFAULTS, face: labelVisibleFace() }));
    labelPristine = true;
    labelPreview();
  }
  labelRefresh();
  labelEls.Text.focus();
  labelEls.Text.select();
}

function closeLabelPanel() {
  if (!labelPanelOpen()) return;
  labelRestorePreview(); // yang belum disimpan dibuang
  labelPanelEl.style.display = 'none';
  labelRef = null;
  labelDraft = [];
}

/** Dipanggil setiap seleksi berubah: panel hanya berlaku untuk piece yang sama. */
function labelOnSelectionChange() {
  if (!labelPanelOpen()) return;
  const refs = selectedRefsInOrder();
  if (refs.length === 1 && refs[0] === labelRef) return;
  labelPanelEl.style.display = 'none';
  labelRef = null;
  labelDraft = [];
}

function labelEdit(patch) {
  if (!labelDraft[labelIndex]) return;
  labelPristine = false;
  const d = normalizeDecal({ ...labelDraft[labelIndex], ...patch });
  labelDraft[labelIndex] = d;
  labelPreview();
  labelFillList();
  labelEls.UVal.textContent = Math.round(d.u);
  labelEls.VVal.textContent = Math.round(d.v);
  labelEls.RotVal.textContent = `${Math.round(d.rot)}°`;
}

const onLabel = (el, evt, fn) => el.addEventListener(evt, fn);
onLabel(labelEls.Text, 'input', () => labelEdit({ text: labelEls.Text.value }));
onLabel(labelEls.Font, 'change', () => labelEdit({ font: labelEls.Font.value }));
onLabel(labelEls.Face, 'change', () => labelEdit({ face: labelEls.Face.value, u: 0, v: 0 }));
onLabel(labelEls.Color, 'input', () => labelEdit({ color: labelEls.Color.value }));
onLabel(labelEls.H, 'input', () => labelEdit({ h: Number(labelEls.H.value) }));
onLabel(labelEls.Bold, 'change', () => labelEdit({ bold: labelEls.Bold.checked }));
onLabel(labelEls.Italic, 'change', () => labelEdit({ italic: labelEls.Italic.checked }));
const labelBgSync = () => labelEdit({ bg: labelEls.BgOn.checked ? labelEls.Bg.value : '' });
onLabel(labelEls.BgOn, 'change', labelBgSync);
onLabel(labelEls.Bg, 'input', () => { labelEls.BgOn.checked = true; labelBgSync(); });
const labelOutlineSync = () => labelEdit({ outline: labelEls.OutlineOn.checked ? labelEls.Outline.value : '' });
onLabel(labelEls.OutlineOn, 'change', labelOutlineSync);
onLabel(labelEls.Outline, 'input', () => { labelEls.OutlineOn.checked = true; labelOutlineSync(); });
onLabel(labelEls.U, 'input', () => labelEdit({ u: Number(labelEls.U.value) }));
onLabel(labelEls.V, 'input', () => labelEdit({ v: Number(labelEls.V.value) }));
onLabel(labelEls.Rot, 'input', () => labelEdit({ rot: Number(labelEls.Rot.value) }));
onLabel(labelEls.List, 'change', () => { labelIndex = Number(labelEls.List.value) || 0; labelFillForm(); });
onLabel(labelEls.NewImage, 'click', () => labelEls.ImageInput.click());
onLabel(labelEls.ImageInput, 'change', async () => {
  const file = labelEls.ImageInput.files && labelEls.ImageInput.files[0];
  labelEls.ImageInput.value = '';
  if (!file || !labelRef) return;
  try {
    const { src, ar } = await imageFileToDecalData(file);
    if (!labelRef) return; // panel ditutup selagi gambar diproses
    if (labelPristine && labelDraft.length === 1) { labelDraft = []; labelIndex = 0; }
    labelPristine = false;
    const face = labelVisibleFace();
    labelDraft.push(normalizeDecal({ type: 'image', src, ar, face }));
    labelIndex = labelDraft.length - 1;
    labelPreview();
    labelRefresh();
  } catch (err) {
    console.error(err);
    setStatusText(`Gambar tidak bisa dipakai: ${err.message || err}`);
  }
});
onLabel(labelEls.New, 'click', () => {
  labelDraft.push(normalizeDecal({ ...DECAL_DEFAULTS, text: 'LABEL', face: labelVisibleFace() }));
  labelIndex = labelDraft.length - 1;
  labelPreview();
  labelRefresh();
  labelEls.Text.focus();
  labelEls.Text.select();
});
onLabel(labelEls.Save, 'click', () => {
  if (!labelRef) return;
  const ref = labelRef;
  const list = labelDraft.map((d) => ({ ...d }));
  commit(`Label teks pada ${ref.file}`, () => setRefDecals(ref, list)).then(() => {
    setStatusText('Label disimpan.');
    if (labelRef === ref) { labelDraft = (ref.decals || []).map((d) => normalizeDecal(d)); labelRefresh(); }
  });
});
onLabel(labelEls.Delete, 'click', () => {
  if (!labelRef || !labelDraft[labelIndex]) return;
  const ref = labelRef;
  labelDraft.splice(labelIndex, 1);
  labelIndex = Math.max(0, Math.min(labelIndex, labelDraft.length - 1));
  const list = labelDraft.map((d) => ({ ...d }));
  commit(`Hapus label pada ${ref.file}`, () => setRefDecals(ref, list)).then(() => {
    if (labelRef === ref) { labelDraft = (ref.decals || []).map((d) => normalizeDecal(d)); labelIndex = 0; labelRefresh(); }
  });
});
onLabel(labelEls.Close, 'click', closeLabelPanel);
document.getElementById('miLabel').addEventListener('click', openLabelPanel);

// --- Ganti Piece ---
//
// Menukar part di baris tipe-1 yang terpilih. Hanya nama berkasnya yang berubah: matriks,
// posisi dan warna tetap milik baris itu, jadi keping penggantinya muncul di tempat dan
// dengan warna yang sama — persis yang diharapkan dari kata "ganti".
//
// Ref yang menunjuk submodel di dalam MPD SENGAJA tidak ikut. Menimpanya dengan satu part
// akan menghapus seluruh isi grup tanpa jejak, dan itu penghapusan yang menyamar sebagai
// penggantian. Untuk grup, jalannya Lepaskan Grup dulu.
const PART_RESULT_LIMIT = 120;
const partPickerEl = document.getElementById('partPicker');
const partListEl = document.getElementById('partList');
const partSearchEl = document.getElementById('partSearch');
const partTitleEl = document.getElementById('partTitle');
const partNoteEl = document.getElementById('partNote');

// Katalog 6267 part (nama + deskripsi + ukuran stud) sudah dibuat offline oleh
// scripts/generate-parts-catalog.mjs. Berkasnya ~1 MB, jadi diambil saat dialog pertama
// kali dibuka, bukan saat halaman dimuat: sebagian besar sesi mengedit tanpa pernah
// menukar part sama sekali.
let partCatalogPromise = null;
function loadPartCatalog() {
  if (!partCatalogPromise) {
    partCatalogPromise = Promise.all([
      fetch('data/partsCatalog.json').then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))),
      localLdrawManifestReady,
    ])
      .then(([data]) => (data.parts || []).map((p) => ({
        id: p.id,
        desc: p.desc || p.id,
        category: p.category || 'other',
        dim: p.studsX && p.studsZ ? `${p.studsX}×${p.studsZ}` : '',
        // Katalog memuat 6267 part sementara salinan lokal hanya ~1268; sisanya diambil
        // dari CDN saat dipakai. Ditandai di daftar karena tanpa koneksi part seperti itu
        // gagal dimuat dan kepingnya hilang dari layar — pengguna berhak tahu SEBELUM
        // memilih, bukan sesudah kepingnya lenyap.
        local: !!resolveLocalLdrawPath(`parts/${p.id}`),
        hay: `${p.id} ${p.desc || ''}`.toLowerCase(),
      })))
      .catch((err) => { partCatalogPromise = null; throw err; });
  }
  return partCatalogPromise;
}

/** Ref terpilih yang benar-benar bisa ditukar: baris part, bukan baris submodel. */
function swappableRefs() {
  return doc ? selectedRefsInOrder().filter((ref) => !isSubfileRef(doc, ref.file)) : [];
}

function swapPartOnSelection(fileName) {
  const refs = swappableRefs();
  if (!refs.length) return Promise.resolve();
  return commit(`Ganti ${refs.length} piece ke ${fileName}`, () => {
    refs.forEach((ref) => setRefFile(ref, fileName));
  }).then(() => {
    // Part yang gagal diambil tidak menjatuhkan rebuild — instansnya saja yang tidak
    // terbentuk (lihat rebuild: `missing`). Tanpa laporan ini kepingnya cuma lenyap dari
    // layar dan pengguna menyangka Ganti Piece-lah yang menghapusnya, padahal barisnya
    // masih ada di dokumen dan Ctrl+Z tetap mengembalikannya.
    const gone = refs.filter((ref) => !instances.has(ref.id));
    if (gone.length) {
      setStatusText(`${gone.length} piece tidak bisa dimuat (${fileName}) — part ini diambil dari internet. `
        + 'Barisnya tetap ada di dokumen; Ctrl+Z untuk membatalkan.');
    }
  });
}

function renderPartList(catalog, filter) {
  const q = filter.trim().toLowerCase();
  const current = new Set(swappableRefs().map((r) => r.file.toLowerCase()));
  partListEl.innerHTML = '';
  // Tanpa kata kunci, yang ditawarkan adalah part yang SUDAH dipakai di lembar kerja ini.
  // Itu daftar pendek dan hampir selalu yang dimaui (menyeragamkan satu keping dengan
  // tetangganya), sementara mencari di 6267 entri butuh kata kunci untuk jadi berguna.
  let rows;
  if (!q) {
    const used = new Map();
    (doc ? refsOf(findFile(doc, editFileName) || doc.files[0]) : []).forEach((ref) => {
      if (isSubfileRef(doc, ref.file)) return;
      used.set(ref.file, (used.get(ref.file) || 0) + 1);
    });
    const byId = new Map(catalog.map((p) => [p.id.toLowerCase(), p]));
    rows = [...used.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([file, n]) => {
        const hit = byId.get(file.toLowerCase());
        // Sudah terpakai di model ini, jadi sudah pasti bisa dimuat - tandanya tidak perlu.
        return { id: file, desc: hit ? hit.desc : file, dim: `${n}× dipakai`, local: true };
      });
    partNoteEl.textContent = rows.length
      ? `${rows.length} part yang dipakai di lembar kerja ini. Ketik untuk mencari di seluruh katalog.`
      : 'Ketik untuk mencari part.';
  } else {
    const all = catalog.filter((p) => p.hay.includes(q));
    rows = all.slice(0, PART_RESULT_LIMIT);
    partNoteEl.textContent = all.length > rows.length
      ? `${rows.length} dari ${all.length} hasil ditampilkan — persempit kata kuncinya.`
      : `${all.length} hasil.`;
  }
  if (!rows.length) {
    partNoteEl.textContent = 'Tidak ada part yang cocok.';
    return;
  }
  rows.forEach((row) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    if (current.has(row.id.toLowerCase())) btn.classList.add('current');
    const pid = document.createElement('span'); pid.className = 'pid'; pid.textContent = row.id;
    const desc = document.createElement('span'); desc.className = 'pdesc'; desc.textContent = row.desc;
    const dim = document.createElement('span'); dim.className = 'pdim';
    dim.textContent = row.local ? row.dim : [row.dim, 'perlu unduh'].filter(Boolean).join(' · ');
    if (!row.local) btn.title = 'Part ini tidak ada di salinan lokal — diambil dari internet saat dipakai.';
    btn.append(pid, desc, dim);
    btn.addEventListener('click', () => {
      closePartPicker();
      if (partPickerMode === 'add') addPartToDocument(row.id);
      else swapPartOnSelection(row.id);
    });
    partListEl.appendChild(btn);
  });
}

// --- Tambah Piece ---
//
// Menyisipkan baris tipe-1 baru ke berkas yang sedang disunting. Dialog pemilih part yang
// sama dipakai ulang, hanya modenya berbeda - satu daftar, satu kotak cari, satu katalog.
//
// Keping baru muncul di TITIK YANG SEDANG DILIHAT kamera, bukan di titik nol dokumen: pada
// model besar titik nol bisa jauh di luar layar, dan keping yang lahir di tempat yang tidak
// terlihat sama saja dengan tidak muncul. Setelah disisipkan ia langsung terpilih dan gizmo
// geser dinyalakan, jadi langkah berikutnya - memindahkannya ke tempatnya - sudah siap tanpa
// perlu dicari sendiri.
let partPickerMode = 'swap';

/** Warna yang paling banyak dipakai di berkas ini; jatuh ke merah kalau berkasnya kosong. */
function dominantColour() {
  const file = doc && (findFile(doc, editFileName) || doc.files[0]);
  if (!file) return 4;
  const tally = new Map();
  refsOf(file).forEach((r) => { if (r.colour !== 16) tally.set(r.colour, (tally.get(r.colour) || 0) + 1); });
  let best = 4; let n = 0;
  tally.forEach((count, colour) => { if (count > n) { n = count; best = colour; } });
  return best;
}

/** Titik bidik kamera dalam koordinat LDraw, dibulatkan ke kisi. */
function viewCentreLdraw() {
  const t = controls.target;
  // Model diputar 180 derajat pada sumbu X (LDraw Y ke bawah), jadi y dan z berlawanan
  // tanda terhadap dunia - konvensi yang sama dengan worldDeltaToLdraw.
  return {
    x: snapTo(t.x, SNAP_HORIZONTAL_LDU),
    y: snapTo(-t.y, SNAP_VERTICAL_LDU),
    z: snapTo(-t.z, SNAP_HORIZONTAL_LDU),
  };
}

/**
 * Titik kosong terdekat dari `start`, melangkah satu stud ke samping.
 *
 * Tanpa ini setiap keping baru mendarat di titik bidik kamera yang sama persis, jadi
 * menambah tiga bata berturut-turut menumpuk ketiganya di satu tempat dan hanya yang
 * terakhir terlihat. Melangkah di sumbu X karena itu arah "berikutnya" yang paling
 * terbaca saat berjajar di lantai.
 */
function freeSpotNear(file, start) {
  const taken = new Set(refsOf(file).map((r) => `${r.pos.x}|${r.pos.y}|${r.pos.z}`));
  for (let step = 0; step < 64; step += 1) {
    const x = start.x + step * SNAP_HORIZONTAL_LDU;
    if (!taken.has(`${x}|${start.y}|${start.z}`)) return { x, y: start.y, z: start.z };
  }
  return start;
}

function addPartToDocument(fileName, colourOverride) {
  if (!doc) return Promise.resolve();
  const file = findFile(doc, editFileName) || doc.files[0];
  if (!file) return Promise.resolve();
  const colour = Number.isFinite(colourOverride) ? colourOverride : dominantColour();
  const pos = freeSpotNear(file, viewCentreLdraw());
  let created = null;
  return commit(`Tambah ${fileName}`, () => {
    created = addRef(doc, file, { colour, pos, mat: [1, 0, 0, 0, 1, 0, 0, 0, 1], file: fileName });
  }).then(() => {
    if (!created) return;
    setSelection([created.id]);
    if (instances.has(created.id)) {
      setMoveMode(true);
      setStatusText(`${fileName} ditambahkan — seret gizmo untuk menempatkannya, atau tekan M untuk mematikan gizmo.`);
    } else {
      setStatusText(`${fileName} ditambahkan ke dokumen, tapi geometrinya gagal dimuat.`);
    }
  });
}

function openPartPicker(mode = 'swap') {
  partPickerMode = mode;
  if (mode === 'add') {
    if (!doc) { setStatusText('Buka atau buat lembar kerja dulu.'); return; }
    partTitleEl.textContent = 'Tambah Piece';
    openPartPickerShell();
    return;
  }
  const refs = swappableRefs();
  const skipped = selection.size - refs.length;
  if (!refs.length) {
    setStatusText(selection.size
      ? 'Yang terpilih adalah grup/submodel — lepaskan grupnya dulu sebelum menukar piece.'
      : 'Pilih piece dulu.');
    return;
  }
  partTitleEl.textContent = `Ganti Piece — ${refs.length} piece terpilih`
    + (skipped ? ` (${skipped} grup dilewati)` : '');
  openPartPickerShell();
}

function openPartPickerShell() {
  partSearchEl.value = '';
  partListEl.innerHTML = '';
  partNoteEl.textContent = 'Memuat katalog part...';
  partPickerEl.style.display = 'grid';
  partSearchEl.focus();
  loadPartCatalog().then((catalog) => {
    if (!partPickerOpen()) return; // pengguna sudah menutupnya sebelum katalog datang
    renderPartList(catalog, partSearchEl.value);
  }).catch(() => {
    partNoteEl.textContent = 'Katalog part tidak bisa dimuat (data/partsCatalog.json).';
  });
}
function closePartPicker() { partPickerEl.style.display = 'none'; }
const partPickerOpen = () => partPickerEl.style.display !== 'none';

partSearchEl.addEventListener('input', () => {
  loadPartCatalog().then((catalog) => {
    if (partPickerOpen()) renderPartList(catalog, partSearchEl.value);
  }).catch(() => {});
});
document.getElementById('partClose').addEventListener('click', closePartPicker);
partPickerEl.addEventListener('click', (e) => { if (e.target === partPickerEl) closePartPicker(); });

// --- Geser: gizmo X/Y/Z dengan snap kisi LDraw ---
//
// Snap-nya BEDA per sumbu, dan itu bukan pilihan gaya: kisi LEGO memang tidak seragam —
// jarak stud 20 LDU secara horizontal, sedangkan tinggi satu plate 8 LDU (bata = 3 plate =
// 24). TransformControls hanya punya satu nilai snap seragam (setTranslationSnap), jadi
// snapnya dikerjakan sendiri di sini, di ruang LDraw, bukan diserahkan ke gizmo.
const SNAP_HORIZONTAL_LDU = STUD_LDU; // 20
const SNAP_VERTICAL_LDU = 8;          // tinggi satu plate

const gizmo = new TransformControls(camera, renderer.domElement);
gizmo.setMode('translate');
gizmo.setSize(0.85);
// Proxy hidup di ruang DUNIA, bukan sebagai anak `model`. `model` diputar 180° di X untuk
// membalik Y-bawah milik LDraw, jadi gizmo yang menjadi anaknya akan menampilkan panah
// atas-bawah terbalik terhadap yang dilihat pengguna. Dengan proxy di ruang dunia, panah
// hijau selalu benar-benar ke atas layar, dan selisihnya dikonversi ke ruang LDraw di bawah.
const gizmoProxy = new THREE.Object3D();
scene.add(gizmoProxy);
let gizmoDragStart = null; // { proxy: Vector3, refs: [{ref, pos, node}] }
const _snappedWorld = new THREE.Vector3();
const _localDelta = new THREE.Vector3();
const _parentInv = new THREE.Matrix4();

/** Selisih dunia -> selisih di ruang lokal induk `node` (hanya rotasi/skala, tanpa translasi). */
function worldDeltaToParentLocal(node, worldDelta, out) {
  const parent = node.parent;
  if (!parent) return out.copy(worldDelta);
  parent.updateWorldMatrix(true, false);
  _parentInv.copy(parent.matrixWorld).invert();
  _parentInv.elements[12] = 0; _parentInv.elements[13] = 0; _parentInv.elements[14] = 0;
  return out.copy(worldDelta).applyMatrix4(_parentInv);
}

/** Awal tarikan gizmo: tiap ref terpilih beserta SATU node-nya (dipakai menghitung ruang lokal induknya). */
function beginGizmoDrag() {
  const nodeOf = new Map();
  selection.forEach((id) => {
    const node = instances.get(id);
    const ref = node && nodeToRef.get(node);
    if (ref && !nodeOf.has(ref)) nodeOf.set(ref, node);
  });
  return {
    proxy: gizmoProxy.position.clone(),
    refs: selectedRefsInOrder().map((ref) => ({ ref, pos: { ...ref.pos }, node: nodeOf.get(ref) || null })),
  };
}
let gizmoAttached = false;

// Selisih dunia -> selisih LDraw. `model.rotation.x = Math.PI` memetakan (x,y,z) menjadi
// (x,-y,-z), jadi kebalikannya membalik Y DAN Z. Sempat mudah keliru hanya membalik Y.
function worldDeltaToLdraw(d) {
  return { x: d.x, y: -d.y, z: -d.z };
}
const snapTo = (value, step) => Math.round(value / step) * step;

function selectionCentreWorld(out = new THREE.Vector3()) {
  const box = new THREE.Box3();
  selection.forEach((id) => {
    const node = instances.get(id);
    if (node) box.expandByObject(node);
  });
  return box.isEmpty() ? out.set(0, 0, 0) : box.getCenter(out);
}

function attachGizmo() {
  if (!selection.size) { detachGizmo(); return; }
  selectionCentreWorld(gizmoProxy.position);
  gizmoProxy.rotation.set(0, 0, 0);
  gizmoProxy.updateMatrixWorld(true);
  if (!gizmoAttached) {
    gizmo.attach(gizmoProxy);
    scene.add(gizmo.getHelper ? gizmo.getHelper() : gizmo);
    gizmoAttached = true;
  }
}

function detachGizmo() {
  if (!gizmoAttached) return;
  gizmo.detach();
  scene.remove(gizmo.getHelper ? gizmo.getHelper() : gizmo);
  gizmoAttached = false;
}

let moveModeOn = false;
function setMoveMode(on) {
  moveModeOn = on && selection.size > 0;
  if (moveModeOn) setBoxSelectMode(false); // gizmo geser dan kotak seleksi berebut tombol kiri
  const item = document.getElementById('miMoveGizmo');
  if (item) item.textContent = moveModeOn ? 'Selesai Geser' : 'Geser';
  if (item) { const k = document.createElement('kbd'); k.textContent = 'M'; item.appendChild(k); }
  if (moveModeOn) attachGizmo(); else detachGizmo();
}

// Orbit harus mati selama pegangan gizmo ditarik, kalau tidak kamera ikut berputar sambil
// keping digeser dan tidak ada yang bisa dikendalikan dengan tepat.
gizmo.addEventListener('dragging-changed', (e) => {
  controls.enabled = !e.value;
  if (e.value) {
    gizmoDragStart = beginGizmoDrag();
  } else if (gizmoDragStart) {
    const moved = gizmoDragStart.refs.some(({ ref, pos }) => (
      ref.pos.x !== pos.x || ref.pos.y !== pos.y || ref.pos.z !== pos.z
    ));
    if (moved) {
      // Riwayat dicatat SEKALI per tarikan, bukan per frame: kembalikan dulu ke posisi
      // awal lalu jalankan lewat commit(), supaya satu Ctrl+Z membatalkan seluruh
      // gerakan itu — bukan memutar ulang puluhan langkah kecil.
      const target = gizmoDragStart.refs.map(({ ref }) => ({ id: ref.id, pos: { ...ref.pos } }));
      gizmoDragStart.refs.forEach(({ ref, pos }) => { ref.pos = { ...pos }; ref.dirty = false; });
      const label = `Geser ${target.length} piece`;
      commit(label, () => {
        // Cari ref di SEMUA berkas, bukan hanya berkas utama: keping di dalam submodel adalah baris di berkas
        // submodelnya. Mencari hanya di berkas utama membuat gerakan keping bersarang tidak pernah diterapkan
        // (posisinya sudah dikembalikan di atas), jadi "Pilih semua" lalu geser tidak menggeser apa pun.
        const byId = new Map(doc.files.flatMap((f) => refsOf(f)).map((r) => [r.id, r]));
        target.forEach(({ id, pos }) => {
          const ref = byId.get(id);
          if (ref) { ref.pos = { ...pos }; ref.dirty = true; }
        });
      }).then(() => { if (moveModeOn) attachGizmo(); });
    }
    gizmoDragStart = null;
  }
});

gizmo.addEventListener('objectChange', () => {
  if (!gizmoDragStart) return;
  const worldDelta = gizmoProxy.position.clone().sub(gizmoDragStart.proxy);
  const d = worldDeltaToLdraw(worldDelta);
  const snapped = {
    x: snapTo(d.x, SNAP_HORIZONTAL_LDU),
    y: snapTo(d.y, SNAP_VERTICAL_LDU),
    z: snapTo(d.z, SNAP_HORIZONTAL_LDU),
  };
  // Posisi ditulis ulang dari posisi AWAL setiap kali, bukan ditambahkan bertahap —
  // menambahkan bertahap akan mengakumulasi pembulatan snap sepanjang tarikan.
  // Selisih yang sudah di-snap kembali ke ruang dunia, lalu ke ruang LOKAL induk tiap keping: ref.pos adalah koordinat
  // relatif ke induknya, dan keping di dalam submodel yang diputar punya ruang yang berbeda dari berkas utama. Memakai
  // angka LDraw yang sama untuk semuanya menggeser keping ke arah yang berlainan dan merobek model.
  _snappedWorld.set(snapped.x, -snapped.y, -snapped.z);
  gizmoDragStart.refs.forEach(({ ref, pos, node }) => {
    const local = node ? worldDeltaToParentLocal(node, _snappedWorld, _localDelta) : { x: snapped.x, y: snapped.y, z: snapped.z };
    // Dibulatkan 3 desimal: invers matriks meninggalkan derau float (16.000000000000004) yang tidak boleh masuk ke berkas.
    const r3 = (v) => Math.round(v * 1000) / 1000;
    ref.pos = { x: r3(pos.x + local.x), y: r3(pos.y + local.y), z: r3(pos.z + local.z) };
    ref.dirty = true;
    const target = node || instances.get(ref.id);
    if (target) applyRefTransform(target, ref);
  });
  updateSelectionInfo();
});

// --- UI yang bergantung pada seleksi ---
//
// Satu tempat yang menyalakan/mematikan semuanya, dipanggil setiap seleksi berubah. Tanpa
// ini setiap operasi baru harus ingat mengurus tombolnya sendiri, dan yang terlupa akan
// tampak aktif padahal tidak melakukan apa pun.
const focusButtons = [document.getElementById('navFocus'), document.getElementById('miFocus')];
// Semua yang hanya bermakna kalau ada keping terpilih — satu daftar, jadi operasi baru
// cukup ditambahkan di sini dan tidak bisa tertinggal dalam keadaan aktif-tapi-tak-berfungsi.
const selectionOnlyItems = [
  'miSelectSameColour', 'miColour', 'miMoveGizmo', 'miDelete', 'miDuplicate', 'miCopy',
  'miRotateX', 'miRotateY', 'miRotateZ',
  'actColour', 'actDelete', 'actDuplicate', 'miSwapPart', 'actSwapPart', 'miLabel',
].map((id) => document.getElementById(id));
function syncSelectionDependentUI() {
  const hasModel = !!model && instances.size > 0;
  const hasSelection = selection.size > 0;
  document.getElementById('miSelectAll').disabled = !hasModel;
  document.getElementById('miDeselect').disabled = !hasSelection;
  selectionOnlyItems.forEach((el) => { if (el) el.disabled = !hasSelection; });
  // Tempel tidak butuh pilihan — hanya butuh isi clipboard dan dokumen tujuan.
  const pasteBtn = document.getElementById('miPaste');
  if (pasteBtn) {
    pasteBtn.disabled = !clipboard || !clipboard.items.length || !doc;
    pasteBtn.title = clipboard && clipboard.items.length
      ? `Tempel ${clipboard.items.length} piece`
      : 'Clipboard kosong';
  }
  ['miSave', 'miSaveAs'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.disabled = !doc;
  });
  const closeWsBtn = document.getElementById('miCloseWs');
  if (closeWsBtn) closeWsBtn.disabled = !activeWs;
  const addBtn = document.getElementById('miAddModel');
  if (addBtn) addBtn.disabled = !doc;
  // Lepaskan Grup hanya bermakna kalau yang terpilih memang submodel — untuk part biasa
  // tidak ada yang bisa dilepas.
  const ungroupBtn = document.getElementById('miUngroup');
  if (ungroupBtn) {
    const groups = doc ? selectedRefsInOrder().filter((r) => isSubfileRef(doc, r.file)).length : 0;
    ungroupBtn.disabled = groups === 0;
    ungroupBtn.title = groups ? `Lepaskan ${groups} grup menjadi keping masing-masing` : 'Pilih grup/submodel dulu';
  }
  // Jadikan Grup butuh minimal dua piece yang sama-sama langsung di satu induk yang sama —
  // lihat groupableRefs().
  const groupBtn = document.getElementById('miGroup');
  if (groupBtn) {
    const count = groupableRefs().length;
    groupBtn.disabled = count < 2;
    groupBtn.title = count >= 2 ? `Jadikan ${count} piece satu grup` : 'Pilih minimal dua piece di grup/berkas yang sama';
  }
  // Gizmo tidak boleh tertinggal menggantung di tempat keping yang sudah tidak terpilih.
  if (!hasSelection) setMoveMode(false);
  else if (moveModeOn) attachGizmo();
  // Fokus ke Pilihan tetap berguna tanpa seleksi — jatuh ke seluruh model — jadi cukup
  // butuh model, dan judulnya menjelaskan mana yang sedang berlaku.
  focusButtons.forEach((el) => {
    if (!el) return;
    el.disabled = !hasModel;
    el.title = hasSelection ? 'Fokus ke Pilihan (F)' : 'Fokus ke seluruh model (F)';
  });
}

/** Bingkai ulang kamera ke keping terpilih, atau ke seluruh model kalau belum ada pilihan. */
function focusSelection() {
  if (!model) return;
  const box = new THREE.Box3();
  if (selection.size) {
    selection.forEach((id) => {
      const node = instances.get(id);
      if (node) box.expandByObject(node);
    });
  }
  if (box.isEmpty()) box.setFromObject(model);
  // `setFit` sengaja TIDAK dipakai: 100% harus tetap berarti "seluruh model terlihat",
  // kalau tidak, angka zoom akan berubah artinya setiap kali fokus dipindah ke satu keping.
  frameBox(box);
}

const ZOOM_BUTTON_STEP = 1.25;
document.getElementById('navZoomIn').addEventListener('click', () => nudgeZoom(1 / ZOOM_BUTTON_STEP));
document.getElementById('navZoomOut').addEventListener('click', () => nudgeZoom(ZOOM_BUTTON_STEP));
document.getElementById('miZoomIn').addEventListener('click', () => nudgeZoom(1 / ZOOM_BUTTON_STEP));
document.getElementById('miZoomOut').addEventListener('click', () => nudgeZoom(ZOOM_BUTTON_STEP));
document.getElementById('navReset').addEventListener('click', resetView);
document.getElementById('miReset').addEventListener('click', resetView);
document.getElementById('navFocus').addEventListener('click', focusSelection);
document.getElementById('miFocus').addEventListener('click', focusSelection);
document.getElementById('miSelectAll').addEventListener('click', selectAll);
document.getElementById('miSelectSameColour').addEventListener('click', selectSameColour);
document.getElementById('miDeselect').addEventListener('click', clearSelection);
document.getElementById('miUndo').addEventListener('click', undo);
document.getElementById('miRedo').addEventListener('click', redo);
document.getElementById('miDelete').addEventListener('click', deleteSelection);
document.getElementById('miDuplicate').addEventListener('click', duplicateSelection);
document.getElementById('miColour').addEventListener('click', openPalette);
document.getElementById('miMoveGizmo').addEventListener('click', () => setMoveMode(!moveModeOn));
document.getElementById('actColour').addEventListener('click', openPalette);
// --- Thumbnail part, dirender sendiri ---
//
// Nama seperti "3069bpw0.dat" tidak memberi tahu apa pun, dan deskripsi teks hanya sedikit
// membantu. Gambarnya dibuat di sini dari geometri part yang toh sudah dimuat - bukan
// diambil dari layanan gambar di luar, supaya tetap bekerja tanpa internet dan tidak
// bergantung pada pihak lain yang bisa berubah atau hilang.
//
// Renderer kedua yang kecil, bukan renderer utama: menumpang renderer utama berarti
// mengubah ukuran, kamera dan target render editor di tengah sesi, dan mengembalikannya
// persis seperti semula setiap kali. Satu konteks 96x96 jauh lebih murah daripada risiko itu.
const THUMB_PX = 96;
const THUMB_COLOUR = 71; // Light Bluish Gray - netral, tidak menyaru dengan warna model
const thumbCache = new Map();
const thumbPending = new Map();
let thumbRig = null;

function ensureThumbRig() {
  if (thumbRig) return thumbRig;
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setSize(THUMB_PX, THUMB_PX, false);
  renderer.setClearColor(0x000000, 0);
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8899aa, 2.2));
  const key = new THREE.DirectionalLight(0xffffff, 1.6);
  key.position.set(1, 1.4, 1);
  scene.add(key);
  const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 10000);
  thumbRig = { renderer, scene, camera };
  return thumbRig;
}

/** data URL gambar part, atau null kalau geometrinya tidak bisa dimuat. */
function partThumbnail(fileName) {
  if (thumbCache.has(fileName)) return Promise.resolve(thumbCache.get(fileName));
  if (thumbPending.has(fileName)) return thumbPending.get(fileName);
  const job = (async () => {
    let url = null;
    try {
      const template = await getPartTemplate(fileName, THUMB_COLOUR);
      if (template) {
        const { renderer, scene, camera } = ensureThumbRig();
        const node = template.clone();
        node.rotation.x = Math.PI; // LDraw memakai Y ke bawah
        scene.add(node);
        node.updateMatrixWorld(true);
        const box = new THREE.Box3().setFromObject(node);
        if (!box.isEmpty()) {
          const centre = box.getCenter(new THREE.Vector3());
          const radius = box.getSize(new THREE.Vector3()).length() * 0.5 || 1;
          const dist = radius / Math.sin(THREE.MathUtils.degToRad(camera.fov) / 2) * 1.15;
          // Tiga-perempat dari atas: sudut yang sama dipakai katalog part mana pun, karena
          // ia memperlihatkan tinggi, panjang DAN permukaan stud sekaligus.
          camera.position.copy(centre).add(new THREE.Vector3(0.62, 0.55, 0.9).normalize().multiplyScalar(dist));
          camera.lookAt(centre);
          camera.near = Math.max(0.01, dist - radius * 2);
          camera.far = dist + radius * 4;
          camera.updateProjectionMatrix();
          renderer.render(scene, camera);
          url = renderer.domElement.toDataURL('image/png');
        }
        scene.remove(node);
      }
    } catch { url = null; }
    thumbCache.set(fileName, url);
    thumbPending.delete(fileName);
    return url;
  })();
  thumbPending.set(fileName, job);
  return job;
}

// Gambar baru dirender saat barisnya benar-benar terlihat. Katalognya 6267 entri; merender
// semuanya di muka akan menggantung tab selama beberapa menit untuk gambar yang tidak
// pernah dilihat siapa pun.
const thumbObserver = new IntersectionObserver((entries) => {
  entries.forEach((entry) => {
    if (!entry.isIntersecting) return;
    const img = entry.target;
    thumbObserver.unobserve(img);
    partThumbnail(img.dataset.part).then((url) => {
      if (url) { img.src = url; img.classList.remove('pending'); }
      else img.classList.add('missing');
    });
  });
}, { root: document.getElementById('dockList'), rootMargin: '160px' });

// --- Panel Tambah Piece yang tertambat ---
//
// Menambah piece itu pekerjaan berulang: pilih part, tempatkan, pilih lagi. Dialog modal
// menutup model dan harus dibuka ulang tiap kali. Panel ini tinggal di sisi kanan area
// kerja - viewport menyusut, bukan tertutup - jadi Anda bisa melihat model sambil memilih,
// dan menambahkan beberapa piece berturut-turut tanpa membuka apa pun lagi.
const dockEl = document.getElementById('partDock');
const dockListEl = document.getElementById('dockList');
const dockSearchEl = document.getElementById('dockSearch');
const dockNoteEl = document.getElementById('dockNote');
const dockCategoryEl = document.getElementById('dockCategory');
// Gambar dirender hanya untuk baris yang terlihat, jadi daftar panjang tidak mahal.
const DOCK_RESULT_LIMIT = 250;

const dockOpen = () => !!dockEl && !dockEl.hidden;

function setDockOpen(on) {
  if (!dockEl || dockEl.hidden === !on) return;
  dockEl.hidden = !on;
  // Viewport berubah lebar tanpa jendela ikut berubah ukuran, jadi renderer tidak akan
  // tahu sendiri.
  resize();
  if (on) {
    // Lembar kerja kosong tidak punya "part yang dipakai", dan daftar kosong adalah hal
    // pertama yang dilihat orang yang justru ingin merakit dari nol. Untuk kasus itu
    // panel dibuka pada kategori Bata.
    const file = doc ? (findFile(doc, editFileName) || doc.files[0]) : null;
    const adaPart = !!file && refsOf(file).some((r) => !isSubfileRef(doc, r.file));
    if (!adaPart && dockCategoryEl.value === 'used') dockCategoryEl.value = 'brick';
    dockSearchEl.focus();
    loadPartCatalog().then((catalog) => { if (dockOpen()) renderDockList(catalog, dockSearchEl.value); })
      .catch(() => { dockNoteEl.textContent = 'Katalog part tidak bisa dimuat.'; });
  }
}

function renderDockList(catalog, filter) {
  const q = String(filter || '').trim().toLowerCase();
  const cat = dockCategoryEl.value;
  dockListEl.innerHTML = '';

  const usedCounts = new Map();
  const file = doc ? (findFile(doc, editFileName) || doc.files[0]) : null;
  (file ? refsOf(file) : []).forEach((ref) => {
    if (isSubfileRef(doc, ref.file)) return;
    usedCounts.set(ref.file, (usedCounts.get(ref.file) || 0) + 1);
  });

  let rows;
  if (cat === 'used' && !q) {
    const byId = new Map(catalog.map((p) => [p.id.toLowerCase(), p]));
    rows = [...usedCounts.entries()].sort((a, b) => b[1] - a[1]).map(([id, n]) => {
      const hit = byId.get(id.toLowerCase());
      return { id, desc: hit ? hit.desc : id, note: `${n}×`, local: true };
    });
    dockNoteEl.textContent = rows.length
      ? `${rows.length} part dari lembar kerja ini`
      : 'Lembar kerja ini masih kosong — pilih kategori lain, atau ketik untuk mencari.';
  } else {
    // Mengetik mencari di SELURUH katalog; pemilih kategori hanya mengatur daftar saat
    // kotak carinya kosong. Sebaliknya adalah jebakan: mengetik "3020.dat" sementara
    // kategori masih di Bata memberi nol hasil, padahal partnya ada - ia Plate. Filter yang
    // tidak terlihat menyembunyikan apa yang jelas-jelas diminta pengguna.
    const browsing = cat !== 'all' && cat !== 'used';
    const pool = q || !browsing ? catalog : catalog.filter((p) => (p.category || 'other') === cat);
    const hits = q ? pool.filter((p) => p.hay.includes(q)) : pool;
    // Yang ada salinan lokalnya didahulukan: part itu muncul seketika dan tetap bekerja
    // tanpa internet, sementara sisanya harus diunduh saat dipakai.
    const sorted = [...hits].sort((a, b) => (b.local ? 1 : 0) - (a.local ? 1 : 0) || a.id.localeCompare(b.id));
    rows = sorted.slice(0, DOCK_RESULT_LIMIT).map((p) => ({
      id: p.id, desc: p.desc, note: p.local ? '' : 'unduh', local: p.local,
    }));
    const cakupan = q ? ' (semua kategori)' : '';
    dockNoteEl.textContent = hits.length > rows.length
      ? `${rows.length} dari ${hits.length} part${cakupan} — persempit dengan kata kunci`
      : `${hits.length} part${cakupan}`;
  }

  if (!rows.length) { dockNoteEl.textContent = 'Tidak ada part yang cocok.'; return; }
  rows.forEach((row) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.title = `${row.id} — ${row.desc}${row.local ? '' : ' (diambil dari internet saat dipakai)'}`;
    const img = document.createElement('img');
    img.className = 'thumb pending';
    img.alt = '';
    img.dataset.part = row.id;
    const text = document.createElement('span');
    text.className = 'dockText';
    const d = document.createElement('span'); d.className = 'dockDesc'; d.textContent = row.desc;
    const i = document.createElement('span'); i.className = 'dockId';
    i.textContent = row.note ? `${row.id} · ${row.note}` : row.id;
    text.append(d, i);
    btn.append(img, text);
    btn.addEventListener('click', () => addPartToDocument(row.id));
    dockListEl.appendChild(btn);
    thumbObserver.observe(img);
  });
}

dockCategoryEl.addEventListener('change', () => {
  loadPartCatalog().then((catalog) => { if (dockOpen()) renderDockList(catalog, dockSearchEl.value); }).catch(() => {});
});
dockSearchEl.addEventListener('input', () => {
  loadPartCatalog().then((catalog) => { if (dockOpen()) renderDockList(catalog, dockSearchEl.value); }).catch(() => {});
});
document.getElementById('dockClose').addEventListener('click', () => setDockOpen(false));
document.getElementById('emptyBuildBtn').addEventListener('click', () => setDockOpen(true));

// --- Bantuan & pintasan ---
//
// Sebelumnya tidak ada satu tempat pun yang menjelaskan cara memakai editor ini: pintasan
// hanya terlihat kalau menunya dibuka satu per satu, dan cara memindahkan piece sama sekali
// tidak disebutkan di layar. Dua jalan masuk, karena pengguna baru dan pengguna lama mencari
// di tempat berbeda: F1 dari mana saja, dan sebaris ajakan di kartu lembar kerja kosong.
const helpPanelEl = document.getElementById('helpPanel');
function openHelp() { if (helpPanelEl) helpPanelEl.style.display = 'grid'; }
function closeHelp() { if (helpPanelEl) helpPanelEl.style.display = 'none'; }
const helpOpen = () => !!helpPanelEl && helpPanelEl.style.display !== 'none';
document.getElementById('miHelp').addEventListener('click', openHelp);
document.getElementById('helpClose').addEventListener('click', closeHelp);
helpPanelEl.addEventListener('click', (e) => { if (e.target === helpPanelEl) closeHelp(); });

document.getElementById('miBoxSelect').addEventListener('click', () => setBoxSelectMode(!boxSelectOn));
document.getElementById('miSwapPart').addEventListener('click', () => openPartPicker('swap'));
document.getElementById('miAddPart').addEventListener('click', () => setDockOpen(!dockOpen()));

// --- Tiru dari Petunjuk (tracer.js) ---
const tracer = initTracer({
  addPart: (file, colour) => addPartToDocument(file, colour),
  placedCounts() {
    const counts = new Map();
    const file = doc ? (findFile(doc, editFileName) || doc.files[0]) : null;
    (file ? refsOf(file) : []).forEach((r) => {
      if (isSubfileRef(doc, r.file)) return;
      const key = `${r.file.toLowerCase()}|${r.colour}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    });
    return counts;
  },
  // Part unofficial (mis. 5807) tidak ada di katalog tapi ada di pustaka lokal, jadi cek keduanya.
  catalogHas: (file) => localLdrawManifestReady.then(() => (
    resolveLocalLdrawPath(`parts/${file}`) ? true
      : loadPartCatalog().then((c) => c.some((p) => p.id.toLowerCase() === file)))),
  setStatus: setStatusText,
});
document.getElementById('miTracer').addEventListener('click', () => {
  if (!doc) { setStatusText('Buka atau buat lembar kerja dulu.'); return; }
  tracer.toggle();
});

document.getElementById('actSwapPart').addEventListener('click', () => openPartPicker('swap'));
document.getElementById('actDelete').addEventListener('click', deleteSelection);
document.getElementById('actDuplicate').addEventListener('click', duplicateSelection);
document.getElementById('miCopy').addEventListener('click', copySelection);
document.getElementById('miPaste').addEventListener('click', pasteClipboard);
document.getElementById('miNewWs').addEventListener('click', newWorkspace);
document.getElementById('newTabBtn').addEventListener('click', newWorkspace);
document.getElementById('miCloseWs').addEventListener('click', () => { if (activeWs) closeWorkspace(activeWs); });
document.getElementById('miSave').addEventListener('click', () => saveActive());
document.getElementById('miSaveAs').addEventListener('click', () => saveActive({ askName: true }));
document.getElementById('miGroup').addEventListener('click', groupSelection);
document.getElementById('miUngroup').addEventListener('click', ungroupSelection);
document.getElementById('miRotateY').addEventListener('click', () => rotateSelection('y'));
document.getElementById('miRotateX').addEventListener('click', () => rotateSelection('x'));
document.getElementById('miRotateZ').addEventListener('click', () => rotateSelection('z'));

const addModelInputEl = document.getElementById('addModelInput');
document.getElementById('miAddModel').addEventListener('click', () => addModelInputEl.click());
addModelInputEl.addEventListener('change', () => {
  const files = Array.from(addModelInputEl.files || []);
  addModelInputEl.value = '';
  addModelsToWorkspace(files);
});

function toggleGrid() {
  if (!gridHelper) return;
  gridHelper.visible = !gridHelper.visible;
  gridMenuItemEl.textContent = gridHelper.visible ? 'Sembunyikan Petak' : 'Tampilkan Petak';
  const kbd = document.createElement('kbd');
  kbd.textContent = 'G';
  gridMenuItemEl.appendChild(kbd);
}
gridMenuItemEl.addEventListener('click', toggleGrid);

function toggleEdges() {
  edgesVisible = !edgesVisible;
  if (model) model.traverse((n) => { if (n.isLineSegments) n.visible = edgesVisible; });
  edgesMenuItemEl.textContent = edgesVisible ? 'Sembunyikan Garis Tepi' : 'Tampilkan Garis Tepi';
  const kbd = document.createElement('kbd');
  kbd.textContent = 'E';
  edgesMenuItemEl.appendChild(kbd);
}
edgesMenuItemEl.addEventListener('click', toggleEdges);

window.addEventListener('keydown', (e) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName || '');
  // Esc tetap lewat kalau salah satu dialog sedang terbuka. Keduanya memfokuskan kotak
  // carinya sendiri saat dibuka, jadi tanpa pengecualian ini Esc TIDAK PERNAH menutupnya —
  // penjaga `typing` di atas menelan tombolnya lebih dulu. Sengaja disempitkan ke dua
  // dialog itu supaya Esc di kotak isian lain tidak ikut menghapus pilihan.
  if (e.key === 'F1' || (e.key === '?' && !typing)) { e.preventDefault(); openHelp(); return; }
  if (typing && !(e.key === 'Escape' && (paletteOpen() || partPickerOpen() || helpOpen() || saveAsOpen()))) return;
  if (e.code === 'Space') {
    e.preventDefault(); // kalau tidak, spasi menekan tombol yang sedang fokus
    setPanOverride(true);
    return;
  }
  if (e.key === 'Escape') {
    // Esc melepas satu lapis keadaan sekaligus, dari yang paling "di depan": palet dulu,
    // lalu menu, baru pilihan. Kalau semuanya dilepas bersamaan, menutup palet akan ikut
    // menghapus pilihan yang baru saja mau diwarnai.
    if (saveAsOpen()) { closeSaveAsDialog(null); return; }
    if (helpOpen()) { closeHelp(); return; }
    if (paletteOpen()) { closePalette(); return; }
    if (partPickerOpen()) { closePartPicker(); return; }
    const menuOpen = menus.some((m) => m.classList.contains('open'));
    closeMenus();
    if (menuOpen) return;
    if (moveModeOn) { setMoveMode(false); return; }
    if (boxSelectOn) { setBoxSelectMode(false); return; }
    clearSelection();
    return;
  }
  if (e.ctrlKey || e.metaKey) {
    const key = e.key.toLowerCase();
    if (key === 'a' && e.shiftKey) { e.preventDefault(); setDockOpen(!dockOpen()); }
    else if (key === 'o') { e.preventDefault(); pickFile(); }
    else if (key === 'a') { e.preventDefault(); selectAll(); }
    else if (key === 'd') { e.preventDefault(); duplicateSelection(); }
    else if (key === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
    else if (key === 'y') { e.preventDefault(); redo(); }
    else if (key === 'c') { e.preventDefault(); copySelection(); }
    else if (key === 'v') { e.preventDefault(); pasteClipboard(); }
    else if (key === 'g' && e.shiftKey) { e.preventDefault(); ungroupSelection(); }
    else if (key === 'g') { e.preventDefault(); groupSelection(); }
    else if (key === 'n') { e.preventDefault(); newWorkspace(); }
    else if (key === 'w') { e.preventDefault(); if (activeWs) closeWorkspace(activeWs); }
    else if (key === 's') { e.preventDefault(); saveActive({ askName: e.shiftKey }); }
    return;
  }
  switch (e.key) {
    case '+': case '=': nudgeZoom(1 / ZOOM_BUTTON_STEP); break;
    case '-': case '_': nudgeZoom(ZOOM_BUTTON_STEP); break;
    case 'Home': resetView(); break;
    case 'g': case 'G': toggleGrid(); break;
    case 'e': case 'E': toggleEdges(); break;
    case 'f': case 'F': focusSelection(); break;
    case 'w': case 'W': selectSameColour(); break;
    case 'm': case 'M': if (!e.repeat) setMoveMode(!moveModeOn); break;
    case 'b': case 'B': if (!e.repeat) setBoxSelectMode(!boxSelectOn); break;
    case 'r': case 'R':
      // Satu tombol, tiga sumbu lewat pengubah — memutar hampir selalu berarti "putar tegak",
      // jadi itu yang dapat tombol polosnya.
      rotateSelection(e.shiftKey ? 'x' : (e.altKey ? 'z' : 'y'));
      break;
    case 'Delete': case 'Backspace': e.preventDefault(); deleteSelection(); break;
    default: break;
  }
});
window.addEventListener('keyup', (e) => {
  if (e.code === 'Space') setPanOverride(false);
});
// Melepas spasi di luar jendela tidak menghasilkan keyup — tanpa ini, kontrol bisa
// tertinggal dalam mode geser setelah pengguna berpindah aplikasi.
window.addEventListener('blur', () => setPanOverride(false));

function resize() {
  const w = viewportEl.clientWidth;
  const h = viewportEl.clientHeight;
  if (!w || !h) return;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h, false);
}
window.addEventListener('resize', resize);
resize();

// Lembar kerja pertama dibuat sejak awal, kosong: dengan begitu tidak ada keadaan khusus
// "belum ada lembar kerja" yang harus ditangani di mana-mana — Tempel, Simpan, dan tab strip
// semuanya bekerja dengan aturan yang sama sejak halaman terbuka.
newWorkspace();

// Keadaan awal: belum ada model dan belum ada pilihan, jadi semua tombol yang butuh salah
// satunya harus sudah mati sejak halaman terbuka — bukan menunggu interaksi pertama.
syncSelectionDependentUI();
syncHistoryUI();

// Angka zoom hanya ditulis ke DOM saat jaraknya benar-benar berubah — orbit dan pan
// tidak mengubah jarak, jadi menulis ulang tiap frame hanya menambah kerja layout gratis.
let lastZoomDistance = -1;
function tick() {
  requestAnimationFrame(tick);
  applySmoothedZoom();
  controls.update();
  const distance = camera.position.distanceTo(controls.target);
  if (Math.abs(distance - lastZoomDistance) > 1e-3) {
    lastZoomDistance = distance;
    updateZoomReadout();
  }
  renderer.render(scene, camera);
}
tick();

// Dibuka lewat hook debug supaya bisa diuji otomatis (Playwright) tanpa dialog berkas,
// dan supaya keadaan kamera bisa diperiksa dari luar seperti di viewer.
window.__editor = {
  THREE, scene, camera, controls, renderer,
  get model() { return model; },
  get modelText() { return modelText; },
  get modelName() { return modelName; },
  get doc() { return doc; },
  get editFileName() { return editFileName; },
  get instanceCount() { return leafCount; },
  get nodeCount() { return instances.size; },
  instanceKeys: () => [...instances.keys()],
  instanceNode: (k) => instances.get(k),
  get buildTiming() { return lastBuildTiming; },
  get selection() { return [...selection]; },
  get selectedRefs() {
    return [...selection].map((id) => {
      const ref = nodeToRef.get(instances.get(id));
      return ref ? { id: ref.id, file: ref.file, colour: ref.colour, pos: { ...ref.pos } } : null;
    }).filter(Boolean);
  },
  get statusText() { return selInfoEl.textContent; },
  serialize: () => serializeDocument(doc),
  probeTemplate: (file, colour) => getPartTemplate(file, colour),
  refList: () => refsOf(findFile(doc, editFileName) || doc.files[0])
    .map((r) => ({ id: r.id, file: r.file, colour: r.colour, pos: { ...r.pos }, dirty: r.dirty })),
  setSelection, toggleSelection, selectAll, selectSameColour, clearSelection, focusSelection,
  deleteSelection, duplicateSelection, applyColourToSelection, undo, redo,
  copySelection, pasteClipboard, newWorkspace, saveActive,
  ungroupSelection, rotateSelection, addModelsToWorkspace,
  addModelText: async (text, name) => {
    // Jalur yang sama dengan menu "Tambahkan MPD", tapi menerima teks langsung supaya bisa
    // diuji tanpa dialog berkas.
    await addModelToWorkspace({ name, text: async () => text });
    return temporaryGroupId;
  },
  get temporaryGroupId() { return temporaryGroupId; },
  simulateEmptyClick: () => {
    if (temporaryGroupId !== null && selection.has(temporaryGroupId)) return ungroupSelection();
    clearSelection();
    return Promise.resolve();
  },
  closeWorkspace: (id) => {
    const ws = workspaces.find((w) => w.id === id) || activeWs;
    if (ws) closeWorkspace(ws);
  },
  activateWorkspace: (id) => {
    const ws = workspaces.find((w) => w.id === id);
    if (ws) switchToWorkspace(ws);
    return !!ws;
  },
  get workspaces() {
    return workspaces.map((w) => ({
      id: w.id, label: w.label, active: w === activeWs,
      refs: w.doc ? refsOf(findFile(w.doc, w.editFileName) || w.doc.files[0] || { items: [] }).length : 0,
      instances: w === activeWs ? instances.size : w.instances.size,
      selection: w === activeWs ? selection.size : w.selection.size,
      historyPast: (w === activeWs ? history : w.history).past.length,
      dirty: wsIsDirty(w),
      camPos: (w === activeWs ? camera.position : w.camPos).toArray().map((v) => +v.toFixed(2)),
      camTarget: (w === activeWs ? controls.target : w.camTarget).toArray().map((v) => +v.toFixed(2)),
    }));
  },
  get activeWorkspaceId() { return activeWs ? activeWs.id : null; },
  get clipboard() { return clipboard ? { count: clipboard.items.length, from: clipboard.sourceWorkspaceId } : null; },
  setMoveMode: (on) => setMoveMode(on),
  get moveMode() { return moveModeOn; },
  get historyDepth() { return { past: history.past.length, future: history.future.length }; },
  get isDirty() { return doc ? serializeDocument(doc) !== modelText.replace(/\r\n?/g, '\n') : false; },
  get colourCount() { return colourTable.size; },
  get gizmoPos() { return gizmoAttached ? gizmoProxy.position.toArray() : null; },
  // Untuk uji gizmo tanpa harus menggerakkan mouse di atas pegangan 3D-nya.
  simulateGizmoDrag: (worldDelta) => {
    if (!selection.size) return null;
    gizmoDragStart = beginGizmoDrag();
    gizmoProxy.position.add(new THREE.Vector3(worldDelta.x || 0, worldDelta.y || 0, worldDelta.z || 0));
    gizmo.dispatchEvent({ type: 'objectChange' });
    gizmo.dispatchEvent({ type: 'dragging-changed', value: false });
    return true;
  },
  loadText,
  resetView,
  nudgeZoom,
  get zoomPercent() { return Math.round((fitDistance / (camera.position.distanceTo(controls.target) || 1)) * 100); },
  get limits() { return { min: controls.minDistance, max: controls.maxDistance, fit: fitDistance }; },
};
