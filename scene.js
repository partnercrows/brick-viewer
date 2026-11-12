// Halaman scene: merakit kota dari banyak model. Fase 1 dari docs/GAME_MODE_DESIGN.md:
// tambah model sebagai actor, pilih/pindah/putar/skala, ganti warna, duplikat, hapus,
// undo/redo, simpan/muat JSON. Belum ada mode Play, kamera game, suara, atau rekam.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { readModelText } from './io.js';
import { parseLDraw } from './scene/ldraw.js';
import { listParts, loadWheelIds, prepareVehicle, setForward, resetPose, rollWheels, isWheelPartNode, looksLikeVehicle, partDescOf } from './scene/vehicle.js';
import { createDriver, stepDriver, worldForward, setSteerSensitivity } from './scene/drive.js';
import { isSolid, obbOf, obbsOf, ensureHull, clipSegment, overlap } from './scene/collision.js';
import { CameraRig } from './scene/cameraRig.js';
import { Look, THEMES, defaultLook } from './scene/look.js';
import { mergeActor } from './scene/merge.js';
import { bakeEdits } from './scene/exportMpd.js';
import { createCraft, stepBoat, stepPlane, floatBoat, flyPlanePath, resetAttitude, inWater } from './scene/craft.js';
import { FLOORS } from './scene/floor.js';
import { WEATHER } from './scene/sky.js';
import { SPIN_DEFAULT, prepareSpin, stepSpin, resetSpin, spinNodesOf } from './scene/spin.js';
import { prepareRig, resetRig, rigParts, animateRig, poseSeated, createWalker, stepWalker, describeLimbs, MINIFIG_LDR, MINIFIG_CAPE_LDR } from './scene/person.js';
import { OBSTACLES } from './scene/obstacles.js';
import { HazardSound } from './scene/hazardSound.js';
import { RainbowSmoke } from './scene/rainbow.js';
import { GROUND_SIZE } from './scene/world.js';
import { buildCarnival } from './scene/carnival.js';
import { NPC_ROLES, NPC_ACTIVITIES, NPC_DEFAULT, createNpcState, stepNpc } from './scene/npc.js';
import { Recorder, outputSize } from './scene/recorder.js';
import { TAKE_HZ, newTrack, pushSample, trackEnd, sampleTrack, trackFromJSON } from './scene/take.js';
import { createPalette, categoryOf, myModels } from './scene/palette.js';
import { VehicleAudio, PRESETS, SLOTS, DEFAULT_AUDIO, BUILTIN, PASSBY, passKind } from './scene/vehicleAudio.js';
import { PATH_DEFAULTS, buildCurve, createRunner, stepRunner, pathSig, followTrailers } from './scene/path.js';

const $ = (id) => document.getElementById(id);
const viewportEl = $('viewport');
const infoEl = $('info');

// ---------------------------------------------------------------- renderer & dunia
// GROUND_SIZE diimpor dari scene/world.js (satu angka untuk tanah dan batas gerak).
const GRID_STEP = 20;
const scene = new THREE.Scene();

const camera = new THREE.PerspectiveCamera(45, 1, 20, 22000);
camera.position.set(420, 320, 520);

// Presisi kedalaman tinggi (depth buffer logaritmik) meredam kedip pada permukaan sebidang yang
// bertumpuk di dalam model (mis. papan hotel Cafe Corner). Hanya bisa dipilih saat renderer dibuat,
// jadi pilihannya disimpan di localStorage dan berlaku setelah halaman dimuat ulang. Tidak
// kompatibel dengan AO (GTAO membaca kedalaman linear), jadi AO dimatikan saat ini menyala.
const logDepth = (() => { try { return localStorage.getItem('sceneLogDepth') === '1'; } catch { return false; } })();
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance', preserveDrawingBuffer: true, logarithmicDepthBuffer: logDepth });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.shadowMap.autoUpdate = false;   // peta bayangan hanya dihitung ulang saat ada yang berubah (lihat loop); di Bangun scene tidak digabung dan sangat berat
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.9;
viewportEl.insertBefore(renderer.domElement, viewportEl.firstChild);

const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
pmrem.dispose();

const sun = new THREE.DirectionalLight(0xffffff, 1.1);
sun.position.set(900, 1400, 700);
sun.castShadow = true;
sun.shadow.mapSize.set(4096, 4096);
const sc = sun.shadow.camera;
sc.left = -1600; sc.right = 1600; sc.top = 1600; sc.bottom = -1600; sc.near = 100; sc.far = 4000;
sun.shadow.bias = -0.0004;
sun.shadow.normalBias = 0.5;
scene.add(sun);
const hemi = new THREE.HemisphereLight(0xdfe9f3, 0x6b6f76, 0.35);
scene.add(hemi);
const grid = new THREE.GridHelper(GROUND_SIZE, GROUND_SIZE / GRID_STEP / 4, 0x555b66, 0x70767f);
grid.position.y = 0.2;
grid.material.transparent = true;
grid.material.opacity = 0.5;
scene.add(grid);
const looks = new Look({ scene, renderer, camera, sun, hemi, grid });
let look = looks.apply(defaultLook());

const orbit = new OrbitControls(camera, renderer.domElement);
orbit.target.set(0, 40, 0);
orbit.enableDamping = true;
orbit.dampingFactor = 0.12;
orbit.maxPolarAngle = Math.PI * 0.495;
// Gaya game strategi: klik kiri dipakai memilih/menggeser objek dan seret kotak, jadi kamera diputar dengan seret kanan
// (atau Alt + seret kiri) dan digeser dengan seret tengah atau WASD.
orbit.mouseButtons = { LEFT: -1, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.ROTATE };
orbit.zoomToCursor = true;      // roda mouse memperbesar ke arah kursor, seperti game pembangun kota

const gizmo = new TransformControls(camera, renderer.domElement);
gizmo.setSpace('world');
scene.add(gizmo.getHelper());
gizmo.addEventListener('dragging-changed', (e) => {
  orbit.enabled = !e.value;
  if (e.value) pushUndo();
});

function resize() {
  const w = viewportEl.clientWidth;
  const h = viewportEl.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  updateFrame();
}
new ResizeObserver(resize).observe(viewportEl);

// ---------------------------------------------------------------- actor
/** @type {Map<string, Actor>} */
const actors = new Map();
const sources = new Map();          // kunci sumber -> teks MPD (dipakai bersama oleh duplikat)
const soundLib = new Map();         // pustaka suara: id -> { name, mime, data (base64) }
let soundCounter = 1;
const audio = new VehicleAudio();
let previewing = false;
let selectedId = null;
let idCounter = 1;
let sourceCounter = 1;

/**
 * @typedef {{id:string, name:string, kind:'static'|'vehicle', sourceKey:string,
 *   root:THREE.Group, model:THREE.Group, color:string|null, size:THREE.Vector3,
 *   parts:THREE.Object3D[], partBase:THREE.Vector3[], edits:Object<number,Edit>,
 *   pivot:{x:number,z:number}|null, vehicle:Vehicle, helpers:THREE.Object3D[]}} Actor
 * Edit = { color?:string, hidden?:boolean, dx?:number, dy?:number, dz?:number }, kuncinya
 * nomor keping (urutan penelusuran tetap, sama setelah di-clone atau dimuat ulang).
 */

const nextId = () => `a${idCounter++}`;

// Garis tepi hitam hasil LDrawLoader (LineSegments). Dimatikan secara bawaan supaya tampilannya
// bersih seperti viewer; dinyalakan lewat kotak centang "Garis tepi".
let edgesOn = false;
function setEdgesVisible(root, visible) {
  root.traverse((n) => { if (n.isLineSegments) n.visible = visible; });
}
const meshPart = new WeakMap();     // mesh -> nomor keping di actornya
const FORWARD_CHOICES = ['auto', '+x', '-x', '+z', '-z'];

// Titik mata kamera kokpit: f = maju dari tengah (x setengah panjang), h = tinggi (x tinggi kendaraan).
const DEFAULT_EYE = { f: 0.25, h: 0.68 };
function makeActor({ id, name, kind, motion, sourceKey, model, transform, color, vehicle, pivot, edits, partBase, collide, path, spin, trailers, noAuto, audio: audioCfg, lights, ramp, hazard, npc, zone }) {
  const root = new THREE.Group();
  root.add(model);
  const size = new THREE.Box3().setFromObject(model).getSize(new THREE.Vector3());
  const actor = {
    id: id || nextId(), name, kind: kind || 'static', motion: motion || null, sourceKey, root, model, color: null, size,
    parts: listParts(model), partBase: [], edits: {}, pivot: null,
    vehicle: { forward: 'auto', cfg: null, wheels: [], eye: { ...DEFAULT_EYE } }, helpers: [], collide: collide || 'auto',
    path: path ? JSON.parse(JSON.stringify(path)) : null,
    trailers: trailers ? [...trailers] : [],
    noAuto: !!noAuto,
    ramp: !!ramp,
    hazard: hazard ? { ...hazard } : null,
    npc: npc ? { ...NPC_DEFAULT(), ...npc } : null,
    zone: zone ? JSON.parse(JSON.stringify(zone)) : null,
    lights: ['on', 'off'].includes(lights) ? lights : 'auto',
    spin: { ...SPIN_DEFAULT(), ...(spin || {}), parts: spin && spin.parts ? [...spin.parts] : [] },
    audio: { ...DEFAULT_AUDIO(), ...(audioCfg || {}), pitch: audioCfg && audioCfg.pitch ? [...audioCfg.pitch] : null },
  };
  actor.partBase = partBase ? partBase.map((v) => v.clone()) : actor.parts.map((p) => p.position.clone());
  actor.parts.forEach((p, i) => p.traverse((n) => { if (n.isMesh) meshPart.set(n, i); }));
  if (edits) actor.edits = JSON.parse(JSON.stringify(edits));
  if (vehicle) {
    actor.vehicle.forward = vehicle.forward || 'auto';
    actor.vehicle.cfg = vehicle.cfg ? vehicle.cfg.map((c) => ({ ...c })) : null;
    if (vehicle.eye) actor.vehicle.eye = { ...DEFAULT_EYE, ...vehicle.eye };
  }
  root.userData.actorId = actor.id;
  root.position.set(transform.x, transform.y || 0, transform.z);
  root.rotation.y = THREE.MathUtils.degToRad(transform.yaw || 0);
  root.scale.setScalar(transform.scale || 1);
  scene.add(root);
  actors.set(actor.id, actor);
  actor.color = color || null;
  setEdgesVisible(actor.model, edgesOn);
  actor.pivotSet = !!pivot;
  if (pivot) setPivot(actor, pivot, false);
  applyEdits(actor);
  repaint(actor);
  if (actor.kind === 'vehicle') refreshVehicle(actor);
  return actor;
}

function uniqueName(label) {
  const base = label.replace(/ \d+$/, '');
  const names = new Set([...actors.values()].map((a) => a.name));
  if (!names.has(base)) return base;
  let n = 2;
  while (names.has(`${base} ${n}`)) n += 1;
  return `${base} ${n}`;
}

// Warna. Material dikloning per mesh pada pemakaian pertama karena model hasil duplikat berbagi
// geometri DAN material dengan aslinya; menimpa warna di material bersama akan mewarnai semua
// salinannya. Garis tepi (LineSegments) sengaja tidak disentuh. Warna sebuah keping (hasil
// Edit brick) menang atas warna actor.
const origMaterial = new WeakMap(); // mesh -> material asli (userData tidak dipakai: ikut di-JSON-kan saat clone)
const ownMaterial = new WeakSet();  // mesh yang materialnya sudah dikloning milik sendiri
function repaint(actor) {
  actor.model.traverse((n) => {
    if (!n.isMesh || n.userData.isDecal) return;      // label bertekstur tidak ikut diwarnai
    if (!origMaterial.has(n)) origMaterial.set(n, n.material);
    const part = meshPart.get(n);
    const e = part === undefined ? null : actor.edits[part];
    // Warna seluruh objek tidak menimpa kaca/bahan bening; warna per keping (Edit brick) tetap menang.
    const glass = (Array.isArray(n.material) ? n.material[0] : n.material).transparent;
    const hex = (e && e.color) || (glass ? null : actor.color);
    if (!hex) {
      n.material = origMaterial.get(n);
      ownMaterial.delete(n);
      return;
    }
    if (!ownMaterial.has(n)) {
      const clone = (m) => { const c = m.clone(); c.userData = { ...m.userData }; return c; };
      n.material = Array.isArray(n.material) ? n.material.map(clone) : clone(n.material);
      ownMaterial.add(n);
    }
    (Array.isArray(n.material) ? n.material : [n.material]).forEach((m) => m.color && m.color.set(hex));
  });
  if (actor.zone && actor.zone.glow) applyGlow(actor);
}
// Keping berpendar (lava, target meteor): materialnya dikloning per mesh lalu diberi emissive; berdenyut di frame().
function applyGlow(actor) {
  actor.glowMats = [];
  if (!actor.zone || !actor.zone.glow) return;
  const want = new Set(actor.zone.glow);
  actor.parts.forEach((p, i) => {
    if (!want.has(i)) return;
    p.traverse((n) => {
      if (!n.isMesh) return;
      const clone = (m) => { const c = m.clone(); c.userData = { ...m.userData }; return c; };
      n.material = Array.isArray(n.material) ? n.material.map(clone) : clone(n.material);
      (Array.isArray(n.material) ? n.material : [n.material]).forEach((m) => {
        if (!m.emissive) return;
        m.emissive.copy(m.color); m.emissiveIntensity = 0.8;
        actor.glowMats.push(m);
      });
    });
  });
}
function applyColor(actor, hex) {
  actor.color = hex || null;
  repaint(actor);
}

// Geseran dan sembunyi per keping. Posisi selalu dihitung dari posisi dasar, jadi
// menerapkannya berulang kali memberi hasil yang sama.
const _off = new THREE.Vector3();
const _inv = new THREE.Matrix4();
function applyEdits(actor) {
  actor.hull = undefined;     // jejak tabrakan dihitung ulang bila keping berubah
  actor.root.updateMatrixWorld(true);
  const modelInv = actor.model.matrixWorld.clone().invert();
  actor.parts.forEach((p, i) => {
    const e = actor.edits[i];
    p.position.copy(actor.partBase[i]);
    p.visible = !(e && e.hidden);
    if (!e || !(e.dx || e.dy || e.dz)) return;
    // Pergeseran dinyatakan di ruang model; ubah ke ruang induk keping (LDraw memutar-mutar).
    _off.set(e.dx || 0, e.dy || 0, e.dz || 0);
    const len = _off.length();
    _inv.copy(modelInv).multiply(p.parent.matrixWorld).invert();
    _off.transformDirection(_inv).multiplyScalar(len);
    p.position.add(_off);
  });
}

// Pivot: titik tumpu rotasi actor, dinyatakan di koordinat model (pusat alas = 0,0).
// Menggesernya memindahkan model di dalam root, dan root diimbangi supaya tampilan tidak loncat.
function setPivot(actor, pivot, keepVisual) {
  const old = actor.pivot || { x: 0, z: 0 };
  actor.pivot = { x: pivot.x, z: pivot.z };
  actor.model.position.set(-pivot.x, 0, -pivot.z);
  if (keepVisual) {
    const d = new THREE.Vector3(pivot.x - old.x, 0, pivot.z - old.z)
      .applyAxisAngle(new THREE.Vector3(0, 1, 0), actor.root.rotation.y)
      .multiplyScalar(actor.root.scale.x);
    actor.root.position.add(d);
  }
}

// Roda, arah depan, dan pivot bawaan. Dipanggil lagi setiap kali keping berubah.
function refreshVehicle(actor) {
  clearHelpers(actor);
  if (actor.kind !== 'vehicle') return;
  prepareVehicle(actor, actor.parts);
  if (!actor.pivotSet) {
    setPivot(actor, actor.vehicle.defaultPivot, true);
    actor.pivotSet = true;
  }
  buildHelpers(actor);
}

function clearHelpers(actor) {
  actor.helpers.forEach((h) => { scene.remove(h); h.geometry?.dispose?.(); h.dispose?.(); });
  actor.helpers = [];
  if (actor.arrow) { actor.root.remove(actor.arrow); actor.arrow = null; }
}
function buildHelpers(actor) {
  actor.vehicle.wheels.forEach((w) => {
    const h = new THREE.BoxHelper(w.part, w.steers ? 0xff8a00 : 0x00c8ff);
    h.userData.isHelper = true;
    scene.add(h);
    actor.helpers.push(h);
  });
  const len = Math.max(actor.size.x, actor.size.z) * 0.5;
  const dir = actor.vehicle.forwardVec.clone();
  actor.arrow = new THREE.ArrowHelper(dir, new THREE.Vector3(), len, 0xffd400, len * 0.25, len * 0.15);
  actor.arrow.position.set(-actor.pivot.x, actor.size.y + 40, -actor.pivot.z).addScaledVector(dir, -len / 2);
  actor.root.add(actor.arrow);
  syncHelperVisibility();
}
function syncHelperVisibility() {
  actors.forEach((a) => {
    const show = !recording && a.id === selectedId && a.kind === 'vehicle';
    a.helpers.forEach((h) => { h.visible = show; });
    if (a.arrow) a.arrow.visible = show;
  });
}

function worldBox(actor) {
  actor.root.updateMatrixWorld(true);
  return new THREE.Box3().setFromObject(actor.root);
}

// Titik kosong terdekat di tanah dari pusat pandangan, supaya model baru tidak menimpa yang lama.
function freeSpotNear(size) {
  const snap = Number($('snap').value) || GRID_STEP;
  const snapTo = (v) => Math.round(v / snap) * snap;
  const boxes = [...actors.values()].map(worldBox);
  const half = new THREE.Vector3(size.x / 2 + 20, 0, size.z / 2 + 20);
  let x = snapTo(orbit.target.x);
  const z = snapTo(orbit.target.z);
  for (let i = 0; i < 200; i += 1) {
    const hit = boxes.find((b) => x + half.x > b.min.x && x - half.x < b.max.x && z + half.z > b.min.z && z - half.z < b.max.z);
    if (!hit) break;
    x = snapTo(hit.max.x + half.x);
  }
  return { x, z };
}

// ---------------------------------------------------------------- tambah / hapus / duplikat
let busyTimer = 0;
function setBusy(text) {
  const el = $('busy');
  clearTimeout(busyTimer);
  $('busyClose').style.display = 'none';
  if (text) busyTimer = setTimeout(() => { $('busyClose').style.display = 'inline-block'; }, 20000);
  $('busyMsg').textContent = text || '';
  el.style.display = text ? 'flex' : 'none';
  if (text && document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
}
$('busyClose').addEventListener('click', () => {
  // Proses mungkin masih berjalan di latar belakang; layar hanya dibuka supaya halaman tidak terkunci selamanya.
  $('busy').style.display = 'none';
  setInfo('Layar tunggu ditutup. Bila model yang dimuat tidak muncul, muat ulang halaman (F5).');
});
// Selama memuat, semua tombol keyboard diblokir (klik sudah diblokir oleh lapisan layar penuh).
window.addEventListener('keydown', (e) => {
  if ($('busy').style.display !== 'none' && $('busy').style.display !== '') { e.preventDefault(); e.stopImmediatePropagation(); }
}, true);
window.addEventListener('wheel', (e) => {
  if ($('busy').style.display === 'flex') e.preventDefault();
}, { capture: true, passive: false });

let placeAt = null;          // { x, z, yaw }: tempat yang dipilih pengguna (mode tempel); null = titik kosong terdekat
async function addModelFromText(text, label) {
  setBusy(`Memuat ${label}...`);
  try {
    const model = await parseLDraw(text);
    pushUndo();
    // Berkas yang sama ditambahkan dua kali berbagi satu sumber, supaya file scene tidak membengkak.
    let key = [...sources.keys()].find((k) => sources.get(k) === text);
    if (!key) { key = `s${sourceCounter++}`; sources.set(key, text); }
    const size = new THREE.Box3().setFromObject(model).getSize(new THREE.Vector3());
    const spot = placeAt || freeSpotNear(size);
    const actor = makeActor({ name: uniqueName(label), sourceKey: key, model, transform: { x: spot.x, z: spot.z, yaw: placeAt ? placeAt.yaw || 0 : 0 } });
    select(actor.id);
    refreshList();
    if (actors.size === 1) focusSelected();
    setInfo(`${actor.name} ditambahkan (${Math.round(size.x)} x ${Math.round(size.z)} LDU).`);
    if (autoDetectVehicles().includes(actor.name)) setInfo(`${actor.name} dikenali sebagai kendaraan (roda terdeteksi). Pilih Jenis > Statis bila hanya hiasan.`);
  } catch (err) {
    console.error(err);
    setInfo(`Gagal memuat ${label}: ${err.message || err}`);
  } finally {
    setBusy('');
  }
}

async function addFiles(files) {
  for (const file of files) {
    try {
      const text = await readModelText(file);
      rememberMine(file.name.replace(/\.[^.]+$/, ''), text);
      await addModelFromText(text, file.name.replace(/\.[^.]+$/, ''));
    } catch (err) {
      console.error(err);
      setInfo(`Gagal membaca ${file.name}: ${err.message || err}`);
    }
  }
}

function duplicateSelected() {
  if (multi.size > 1) {
    // Beberapa objek: salinannya digeser sejauh lebar kelompok supaya tata letak relatifnya tetap.
    const list = [...multi].map((id) => actors.get(id)).filter(Boolean);
    const box = new THREE.Box3();
    list.forEach((a) => box.union(worldBox(a)));
    const shift = Math.ceil((box.max.x - box.min.x + 40) / 20) * 20;
    pushUndo();
    stopTest();
    const copies = list.map((a) => duplicateActor(a, { x: a.root.position.x + shift, z: a.root.position.z }));
    selectMany(copies.map((c) => c.id));
    return;
  }
  const a = actors.get(selectedId);
  if (!a) return;
  pushUndo();
  stopTest();
  const copy = duplicateActor(a, freeSpotNear(a.size));
  select(copy.id);
  refreshList();
}
function duplicateActor(a, spot) {
  // Posisi kendaraan (pivot) bergeser dari pusat; salinan diletakkan di tempat kosong
  // dengan pivot yang sama, jadi titik yang diberi koordinat adalah pivotnya.
  const copy = makeActor({
    name: uniqueName(a.name), kind: a.kind, motion: a.motion, sourceKey: a.sourceKey, model: a.model.clone(true),
    transform: { x: spot.x, z: spot.z, yaw: THREE.MathUtils.radToDeg(a.root.rotation.y), scale: a.root.scale.x },
    color: a.color, edits: a.edits, pivot: a.pivot, partBase: a.partBase, collide: a.collide,
    audio: a.audio,
    spin: a.spin,
    lights: a.lights, ramp: a.ramp, hazard: a.hazard, npc: a.npc, zone: a.zone,
    trailers: [],
    path: a.path ? { ...a.path, points: a.path.points.map((p) => [p[0] + spot.x - a.root.position.x, p[1] + spot.z - a.root.position.z, ...(p[2] ? [p[2]] : [])]) } : null,
    vehicle: { forward: a.vehicle.forward, cfg: a.vehicle.cfg, eye: a.vehicle.eye },
  });
  return copy;
}

// Actor yang dihapus disimpan di sini supaya undo bisa mengembalikannya tanpa memuat ulang.
const graveyard = new Map();
function detach(id) {
  const a = actors.get(id);
  if (!a) return;
  if (selectedId === id) select(null);
  scene.remove(a.root);
  actors.delete(id);
  graveyard.set(id, a);
  evictGraveyard(6);
}
// Actor terhapus disimpan untuk undo, tetapi hanya `keep` yang terakhir; sisanya dilepas dari GPU. Geometri/bahan yang
// masih dipakai actor lain (hasil duplikat berbagi geometri) tidak disentuh. Undo ke actor yang sudah dilepas diabaikan.
function evictGraveyard(keep) {
  while (graveyard.size > keep) {
    const [id, a] = graveyard.entries().next().value;
    graveyard.delete(id);
    const used = new Set();
    [...actors.values(), ...graveyard.values()].forEach((o) => o.root.traverse((n) => {
      if (n.geometry) used.add(n.geometry);
      [].concat(n.material || []).forEach((m) => used.add(m));
    }));
    a.root.traverse((n) => {
      if (n.geometry && !used.has(n.geometry)) n.geometry.dispose();
      [].concat(n.material || []).forEach((m) => { if (!used.has(m)) m.dispose(); });
    });
    lod.delete(id);
  }
}
function reattach(id) {
  const a = graveyard.get(id);
  if (!a) return;
  scene.add(a.root);
  actors.set(id, a);
  graveyard.delete(id);
}

function deleteSelected() {
  const ids = multi.size > 1 ? [...multi] : (selectedId ? [selectedId] : []);
  if (!ids.length) return;
  pushUndo();
  multi.clear();
  ids.forEach((id) => detach(id));
  syncMultiBoxes();
  refreshList();
}

// ---------------------------------------------------------------- undo / redo
// Snapshot ringan: hanya status tiap actor (transform, nama, jenis, warna) dan siapa yang ada.
const undoStack = [];
const redoStack = [];

function snapshot() {
  return {
    selected: selectedId,
    actors: [...actors.values()].map((a) => ({
      id: a.id, name: a.name, kind: a.kind, motion: a.motion, color: a.color,
      x: a.root.position.x, y: a.root.position.y, z: a.root.position.z,
      yaw: a.root.rotation.y, scale: a.root.scale.x,
      edits: JSON.parse(JSON.stringify(a.edits)),
      pivot: a.pivot ? { ...a.pivot } : null,
      collide: a.collide,
      path: a.path ? JSON.parse(JSON.stringify(a.path)) : null,
      spin: { ...a.spin, parts: [...a.spin.parts] },
      trailers: [...a.trailers],
      noAuto: a.noAuto,
      lights: a.lights,
      ramp: a.ramp,
      hazard: a.hazard ? { ...a.hazard } : null,
      npc: a.npc ? { ...a.npc } : null,
      zone: a.zone ? JSON.parse(JSON.stringify(a.zone)) : null,
      audio: { ...a.audio, pitch: a.audio.pitch ? [...a.audio.pitch] : null },
      forward: a.vehicle.forward,
      cfg: a.vehicle.cfg ? a.vehicle.cfg.map((c) => ({ ...c })) : null,
      eye: { ...a.vehicle.eye },
    })),
  };
}

function restore(snap) {
  lodUnmergeAll();
  closeWizard();
  stopTest();
  brickMode = false;
  pathMode = false;
  selPoint = null;
  const want = new Set(snap.actors.map((s) => s.id));
  [...actors.keys()].forEach((id) => { if (!want.has(id)) detach(id); });
  snap.actors.forEach((s) => {
    if (!actors.has(s.id)) reattach(s.id);
    const a = actors.get(s.id);
    if (!a) return;
    a.name = s.name;
    a.kind = s.kind;
    a.motion = s.motion || null;
    a.root.position.set(s.x, s.y, s.z);
    a.root.rotation.y = s.yaw;
    a.root.scale.setScalar(s.scale);
    a.color = s.color;
    a.collide = s.collide || 'auto';
    a.path = s.path ? JSON.parse(JSON.stringify(s.path)) : null;
    a.spin = { ...SPIN_DEFAULT(), ...(s.spin || {}), parts: s.spin && s.spin.parts ? [...s.spin.parts] : [] };
    a.trailers = s.trailers ? [...s.trailers] : [];
    a.noAuto = !!s.noAuto;
    a.lights = s.lights || 'auto';
    a.ramp = !!s.ramp;
    a.hazard = s.hazard ? { ...s.hazard } : null;
    a.npc = s.npc ? { ...s.npc } : null;
    a.zone = s.zone ? JSON.parse(JSON.stringify(s.zone)) : null;
    a.root.rotation.x = 0; a.root.rotation.z = 0;
    a.audio = { ...DEFAULT_AUDIO(), ...s.audio, pitch: s.audio && s.audio.pitch ? [...s.audio.pitch] : null };
    a.edits = JSON.parse(JSON.stringify(s.edits));
    a.vehicle.forward = s.forward;
    a.vehicle.cfg = s.cfg ? s.cfg.map((c) => ({ ...c })) : null;
    a.vehicle.eye = { ...DEFAULT_EYE, ...(s.eye || {}) };
    if (s.pivot) setPivot(a, s.pivot, false); else if (a.pivot) setPivot(a, { x: 0, z: 0 }, false);
    a.pivotSet = !!s.pivot;
    applyEdits(a);
    repaint(a);
    refreshVehicle(a);
  });
  selPart = null;
  select(snap.selected && actors.has(snap.selected) ? snap.selected : null);
  refreshList();
}

// ---------------------------------------------------------------- LOD Bangun
// Di Bangun, tiap keping adalah satu mesh (Cafe Corner ±2.700), jadi fps jatuh walau cuma menggeser kamera.
// Actor yang tidak dipilih digabung per bahan saat idle (seperti di Play) dan dibuka lagi saat dipilih atau
// sebelum ada perubahan apa pun (undo, muat scene, Play). Actor terpilih selalu utuh untuk edit brick.
const lod = new Map();            // id actor -> hasil mergeActor
let lodIdleAt = 0;
function lodUnmerge(id) {
  const h = lod.get(id);
  if (!h) return;
  h.restore();
  lod.delete(id);
  renderer.shadowMap.needsUpdate = true;
}
function lodUnmergeAll() {
  [...lod.keys()].forEach(lodUnmerge);
  lodIdleAt = performance.now();
}
function lodTick(now) {
  lod.forEach((_, id) => { if (!actors.has(id)) lod.delete(id); });
  if (playing || entering || wizard || brickMode || gizmo.dragging || navKeys.size || now - lodIdleAt < 700) return;
  const a = [...actors.values()].find((x) => x.id !== selectedId && !lod.has(x.id));
  if (!a) return;
  try {
    ensureHull(a);      // jejak denah dihitung sebelum keping disembunyikan (Main memakai ulang gabungan ini)
    const skip = new Set(a.kind === 'vehicle' ? a.vehicle.wheels.map((w) => w.part) : []);
    lod.set(a.id, mergeActor(a, skip));
    renderer.shadowMap.needsUpdate = true;
  } catch (err) {
    console.warn('LOD Bangun gagal untuk', a.name, err);
    lod.set(a.id, { restore() {} });
  }
}

function pushUndo() {
  lodUnmergeAll();
  undoStack.push(snapshot());
  if (undoStack.length > 100) undoStack.shift();
  redoStack.length = 0;
}
function undo() {
  const prev = undoStack.pop();
  if (!prev) return;
  redoStack.push(snapshot());
  restore(prev);
}
function redo() {
  const next = redoStack.pop();
  if (!next) return;
  undoStack.push(snapshot());
  restore(next);
}

// ---------------------------------------------------------------- seleksi
let brickMode = false;      // true: klik memilih KEPING di dalam actor terpilih, bukan actor
let selPart = null;         // nomor keping terpilih (mode edit brick)
let pathMode = false;       // true: klik tanah menambah titik jalur kendaraan terpilih
let wizard = null;          // wizard Atur kendaraan: { actor, step, test }
let selPoint = null;        // nomor titik jalur terpilih
let testing = null;         // { actor, t } selama "Tes roda"
const partHelper = new THREE.BoxHelper(new THREE.Object3D(), 0xffd400);
partHelper.visible = false;
scene.add(partHelper);

const multi = new Set();      // id actor yang terpilih bersama (hanya terisi bila lebih dari satu)
function select(id) {
  multi.clear();
  const next = id && actors.has(id) ? id : null;
  if (wizard && next !== wizard.actor.id) closeWizard();
  if (next !== selectedId) { stopTest(); brickMode = false; selPart = null; pathMode = false; selPoint = null; }
  selectedId = next;
  if (next) lodUnmerge(next);
  lodIdleAt = performance.now();
  const a = selectedId ? actors.get(selectedId) : null;
  if (a && !brickMode && !pathMode && !wizard) gizmo.attach(a.root); else gizmo.detach();
  syncHelperVisibility();
  syncMultiBoxes();
  refreshList();
  renderProps();
}

function setBrickMode(on) {
  if (on) openSecs.add('brick');
  const a = actors.get(selectedId);
  brickMode = !!(on && a);
  pathMode = false;
  selPoint = null;
  selPart = null;
  stopTest();
  if (a && !brickMode) gizmo.attach(a.root); else gizmo.detach();
  renderProps();
}

const isShown = (o) => { for (let n = o; n; n = n.parent) if (!n.visible) return false; return true; };

const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();
let downAt = null;
renderer.domElement.addEventListener('pointerdown', (e) => { downAt = { x: e.clientX, y: e.clientY, b: e.button }; });
renderer.domElement.addEventListener('pointerup', (e) => {
  if (playing || !downAt || downAt.b !== 0 || gizmo.dragging) return;
  const moved = Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y);
  downAt = null;
  if (moved > 4) return; // itu seretan kamera, bukan klik
  const r = renderer.domElement.getBoundingClientRect();
  ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  if (wizard) { wizardClick(e); return; }
  if (placing) { placeNow(e); return; }

  const cur = actors.get(selectedId);
  if (pathMode && cur) {
    const g = groundPoint(e);
    if (g) addPathPoint(cur, snapXZ(g));
    return;
  }
  if (brickMode && cur) {
    const own = raycaster.intersectObject(cur.root, true).find((h) => meshPart.has(h.object) && isShown(h.object));
    if (own) { selPart = meshPart.get(own.object); renderProps(); return; }
  }
  const hits = raycaster.intersectObjects([...actors.values()].map((x) => x.root), true).filter((h) => isShown(h.object));
  let id = null;
  if (hits.length) {
    let o = hits[0].object;
    while (o && !o.userData.actorId) o = o.parent;
    id = o ? o.userData.actorId : null;
  }
  if (brickMode && !id) { selPart = null; renderProps(); return; }
  if (e.shiftKey && id) { toggleMulti(id); return; }
  if (id !== selectedId || multi.size) select(id);
});

// Gizmo: pindah hanya di bidang tanah, putar hanya di sumbu Y (kota rata).
function setMode(mode) {
  gizmo.setMode(mode);
  gizmo.showX = mode !== 'rotate';
  gizmo.showY = mode !== 'translate';
  gizmo.showZ = mode !== 'rotate';
  if (mode === 'scale') { gizmo.showX = gizmo.showY = gizmo.showZ = true; }
  ['Move', 'Rotate', 'Scale'].forEach((m, i) => $(`m${m}`).classList.toggle('on', ['translate', 'rotate', 'scale'][i] === mode));
}
function applySnap() {
  const s = Number($('snap').value);
  gizmo.setTranslationSnap(s || null);
  gizmo.setRotationSnap(s ? THREE.MathUtils.degToRad(15) : null);
  gizmo.setScaleSnap(s ? 0.25 : null);
}

gizmo.addEventListener('objectChange', () => {
  const a = actors.get(selectedId);
  if (!a) return;
  if (gizmo.mode === 'scale') {
    // Skala selalu seragam supaya model tidak penyok.
    const s = Math.max(0.1, Math.max(a.root.scale.x, a.root.scale.y, a.root.scale.z));
    a.root.scale.setScalar(s);
  }
  a.root.position.y = 0; // kota rata: actor selalu menapak tanah
  syncProps();
});

// ---------------------------------------------------------------- panel
const LIST_TAG = { person: 'orang', boat: 'perahu', plane: 'pesawat', water: 'air' };
function refreshList() {
  const ul = $('actorList');
  ul.textContent = '';
  actors.forEach((a) => {
    const li = document.createElement('li');
    li.className = a.id === selectedId || multi.has(a.id) ? 'sel' : '';
    const n = document.createElement('span');
    n.textContent = a.name;
    const k = document.createElement('span');
    k.textContent = LIST_TAG[a.motion] || (a.kind === 'vehicle' ? 'mobil' : '');
    li.append(n, k);
    li.addEventListener('click', (e) => { if (e.ctrlKey || e.shiftKey || e.metaKey) toggleMulti(a.id); else select(a.id); });
    ul.appendChild(li);
  });
  $('emptyHint').style.display = actors.size ? 'none' : 'block';
  $('count').textContent = `${actors.size} actor`;
  const ac = $('actorCount'); if (ac) ac.textContent = actors.size ? `(${actors.size})` : '';
}

const STEP_CHOICES = [[20, '1 stud (20)'], [10, '1/2 stud (10)'], [24, '1 brick tinggi (24)'], [8, '1 plate tinggi (8)']];
let nudgeStep = 20;
// Bagian panel properti yang terbuka (diingat antar penyusunan ulang panel).
const openSecs = new Set(['vehicle', 'brick']);
const secOpen = (id) => (openSecs.has(id) ? 'open' : '');

function stopTest() {
  if (!testing) return;
  resetPose(testing.actor.vehicle);
  testing = null;
  const btn = $('vTest');
  if (btn) { btn.classList.remove('on'); btn.textContent = 'Tes roda'; }
}

// Satu pintu untuk mengubah keping: mencatat undo, menerapkan, dan menyiapkan ulang roda
// (letak keping yang dipindah memengaruhi poros dan jari-jari roda).
function editPart(a, idx, patch) {
  pushUndo();
  stopTest();
  const e = { ...(a.edits[idx] || {}) };
  Object.entries(patch).forEach(([k, v]) => { if (v === null || v === undefined || v === false) delete e[k]; else e[k] = v; });
  ['dx', 'dy', 'dz'].forEach((k) => { if (e[k] === 0) delete e[k]; });
  if (Object.keys(e).length) a.edits[idx] = e; else delete a.edits[idx];
  applyEdits(a);
  repaint(a);
  a.vehicle.wheels = [];
  refreshVehicle(a);
  renderProps();
}

function nudge(a, idx, axis, dir) {
  const e = a.edits[idx] || {};
  const key = { x: 'dx', y: 'dy', z: 'dz' }[axis];
  editPart(a, idx, { [key]: Math.round(((e[key] || 0) + dir * nudgeStep) * 100) / 100 });
}

$('props').addEventListener('toggle', (e) => {
  const d = e.target;
  if (d.dataset && d.dataset.sec) { if (d.open) openSecs.add(d.dataset.sec); else openSecs.delete(d.dataset.sec); }
}, true);

// Mobil/truk yang masih statis dijadikan kendaraan otomatis (roda, arah depan, pivot disiapkan sendiri), supaya tidak perlu
// diatur satu per satu. Actor yang sengaja dipilih "Statis" (noAuto) dilewati. Kembali daftar nama yang diubah.
function autoDetectVehicles() {
  const found = [...actors.values()].filter((a) => {
    if (a.kind !== 'static' || a.motion || a.noAuto || a.vehChecked) return false;
    const r = looksLikeVehicle(a);
    if (r === null) return false;     // katalog belum siap: periksa lagi nanti
    a.vehChecked = true;
    return r;
  });
  if (!found.length) return [];
  pushUndo();
  found.forEach((a) => {
    a.kind = 'vehicle';
    a.vehicle.wheels = [];
    refreshVehicle(a);
  });
  syncHelperVisibility();
  refreshList();
  renderProps();
  return found.map((a) => a.name);
}

// Statis <-> kendaraan: kendaraan menyiapkan roda, arah depan, dan pivot.
function setActorKind(a, kindIn) {
  pushUndo();
  stopTest();
  const motion = ['person', 'boat', 'plane', 'water'].includes(kindIn) ? kindIn : null;
  const person = motion === 'person';
  const kind = motion === 'water' ? 'static' : (motion ? 'vehicle' : kindIn);
  a.kind = kind;
  a.motion = motion;
  a.noAuto = kindIn === 'static';   // pilihan manual Statis (mis. mobil terparkir sebagai dekorasi) tidak diubah otomatis
  if (motion === 'boat' || motion === 'plane') a.audio.preset = motion;
  if (person) {
    a.vehicle.forward = a.vehicle.forward === 'auto' ? '+z' : a.vehicle.forward;   // minifig LDraw menghadap -Z, setelah dibalik menjadi +Z
    a.audio.preset = 'none';
  }
  if (a.kind === 'vehicle') {
    a.vehicle.wheels = [];
    refreshVehicle(a);
  } else {
    clearHelpers(a);
    a.vehicle.wheels = [];
    if (a.pivot) setPivot(a, { x: 0, z: 0 }, true);
    a.pivotSet = false;
  }
  syncHelperVisibility();
  refreshList();
  renderProps();
}

// Pesan penting di tengah layar (footer terlalu kecil untuk dilihat), dengan satu tombol aksi opsional.
let toastTimer = null;
function toast(message, actionLabel, action) {
  const el = $('toast');
  el.textContent = '';
  const span = document.createElement('span');
  span.textContent = message;
  el.appendChild(span);
  if (actionLabel) {
    const b = document.createElement('button');
    b.textContent = actionLabel;
    b.addEventListener('click', () => { el.style.display = 'none'; action(); });
    el.appendChild(b);
  }
  const x = document.createElement('button');
  x.textContent = 'Tutup'; x.className = 'ghost';
  x.addEventListener('click', () => { el.style.display = 'none'; });
  el.appendChild(x);
  el.style.display = 'flex';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.style.display = 'none'; }, 12000);
}

function renderProps() {
  stopPreview();
  const el = $('props');
  const a = actors.get(selectedId);
  if (!a) { el.innerHTML = '<p class="hint">Pilih sebuah actor.</p>'; return; }
  const isPerson = a.kind === 'vehicle' && a.motion === 'person';
  const isCraft = a.kind === 'vehicle' && (a.motion === 'boat' || a.motion === 'plane');
  const isVehicle = a.kind === 'vehicle' && !a.motion;
  const isMover = a.kind === 'vehicle';
  const personPanel = (isPerson || isCraft) ? `
    <details class="sec" data-sec="vehicle" ${secOpen('vehicle')}><summary>${isPerson ? 'Orang' : (a.motion === 'boat' ? 'Perahu' : 'Pesawat')}</summary>
    <p class="hint" id="perInfo"></p>
    <div class="row"><label>Depan</label><select id="perForward"><option value="auto">Otomatis</option><option value="auto-r">Otomatis (dibalik)</option><option value="+x">+X</option><option value="-x">-X</option><option value="+z">+Z</option><option value="-z">-Z</option></select></div>
    <p class="hint">${isPerson ? 'WASD jalan dan berputar, Shift lari, Spasi lompat.' : (a.motion === 'boat' ? 'W/S gas dan mundur, A/D belok, Shift ngebut. Hanya bergerak di atas Perairan.' : 'W/S gas dan rem, A/D belok, Spasi atau E naik, Q turun, Shift pembakar. Lepas landas setelah cukup cepat.')} Panah kuning = arah depan.</p>
    </details>` : '';
  const npcPanel = isPerson ? `
    <details class="sec" data-sec="npc" ${a.npc ? 'open' : secOpen('npc')}><summary>NPC (bergerak sendiri)</summary>
    <div class="row"><label>NPC</label><select id="npcOn"><option value="0">Mati (orang biasa)</option><option value="1">Aktif saat Main</option></select></div>
    <div class="row"><label>Peran</label><select id="npcRole">${Object.entries(NPC_ROLES).map(([k, r]) => `<option value="${k}">${r.label}</option>`).join('')}</select></div>
    <div class="row"><label>Kegiatan</label><select id="npcMode">${Object.entries(NPC_ACTIVITIES).map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select></div>
    <div class="row"><label>Radius (LDU)</label><input id="npcRadius" type="number" step="50" min="50" title="Seberapa jauh NPC berjalan dari tempat awalnya" /></div>
    <p class="hint">Peran menentukan kegiatan acak yang paling sering (polisi berpatroli, pekerja memalu, turis menoleh). Pilih satu kegiatan untuk mengunci. NPC tidak bisa menembus bangunan, kendaraan, dan orang lain.</p>
    </details>` : '';
  const zonePanel = a.zone ? `
    <details class="sec" data-sec="zone" open><summary>Zona: ${{ color: 'Gerbang warna', lava: 'Lava', wash: 'Cuci mobil', meteor: 'Meteor', deco: 'Dekorasi' }[a.zone.kind]}</summary>
    ${a.zone.kind === 'color' ? '<div class="row"><label>Warna</label><input id="zoColor" type="color" /></div>' : ''}
    ${a.zone.kind === 'meteor' ? `<div class="row"><label>Selang (dtk)</label><input id="zoInterval" type="number" step="1" min="1" /></div>
      <div class="row"><label>Radius ledak</label><input id="zoRadius" type="number" step="20" min="50" title="Kendaraan dalam jarak ini dari pusat ikut rusak" /></div>
      <div class="row"><label>Ukuran meteor</label><input id="zoSize" type="number" step="10" min="20" /></div>` : ''}
    <p class="hint">${ZONE_HELP[a.zone.kind]}.</p>
    </details>` : '';
  const vehiclePanel = isVehicle ? `
    <details class="sec" data-sec="vehicle" ${secOpen('vehicle')}><summary>Kendaraan</summary>
    <div class="wizCard"><div class="hint" id="vSummary"></div><button id="wizStart" class="primary" type="button">Atur kendaraan</button></div>
    <div class="row"><label>Depan</label><select id="vForward">
      <option value="auto">Otomatis</option><option value="auto-r">Otomatis (dibalik)</option><option value="+x">+X</option><option value="-x">-X</option>
      <option value="+z">+Z</option><option value="-z">-Z</option></select></div>
    <p class="hint" id="vInfo"></p>
    <div class="row"><label>Lampu</label><select id="vLights" title="Lampu depan dan belakang. Otomatis = menyala saat tema gelap (Malam)."><option value="auto">Otomatis (gelap)</option><option value="on">Nyala</option><option value="off">Mati</option></select></div>
    <div class="row"><label>Mata maju</label><input id="vEyeF" type="number" step="5" min="-100" max="100" title="Kamera kokpit: % dari setengah panjang kendaraan, maju dari tengah" /></div>
    <div class="row"><label>Mata tinggi</label><input id="vEyeH" type="number" step="5" min="10" max="100" title="Kamera kokpit: % dari tinggi kendaraan" /></div>
    <div class="row"><label>Pivot X</label><input id="vPivX" type="number" step="1" /></div>
    <div class="row"><label>Pivot Z</label><input id="vPivZ" type="number" step="1" /></div>
    <div class="btns"><button id="vPivDefault">Pivot ke poros belakang</button>
      <button id="vRedetect">Deteksi ulang roda</button><button id="vTest">Tes roda</button></div>
    <p class="hint">Panah kuning = arah depan. Kotak oranye = roda depan (belok), biru = roda lain. Pakai Edit brick untuk menandai roda yang salah.</p>
    </details>` : '';
  const pathPanel = isMover ? `
    <details class="sec" data-sec="path" ${secOpen('path')}><summary>Jalur</summary>
    <div class="btns"><button id="pathToggle" class="${pathMode ? 'on' : ''}">${pathMode ? 'Selesai menggambar' : 'Gambar jalur'}</button>
      <button id="pathLast">Hapus titik terakhir</button><button id="pathClear">Hapus jalur</button></div>
    <div class="row"><label>Kecepatan</label><input id="pathSpeed" type="number" step="1" min="1" title="stud per detik" /></div>
    <div class="row"><label>Mode</label><select id="pathModeSel"><option value="loop">Berputar (loop)</option><option value="pingpong">Bolak-balik</option><option value="once">Sekali jalan</option></select></div>
    <div class="row"><label>Tunda (dtk)</label><input id="pathDelay" type="number" step="0.5" min="0" /></div>
    <div class="row" id="pathAltRow" style="display:none"><label>Ketinggian</label><input id="pathAlt" type="number" step="50" min="50" title="Pesawat terbang di jalur pada ketinggian ini (LDU); naik dari tanah di awal dan turun di ujung bila sekali jalan." /></div>
    <div class="row" id="pathWaitRow" style="display:none"><label>Tunggu di titik</label><input id="pathWait" type="number" step="1" min="0" title="Kendaraan berhenti sekian detik di titik terpilih (lampu merah, halte). 0 = tidak berhenti." /></div>
    <div class="row"><label>Gerbong</label><select id="trSel"></select></div>
    <ul id="trList" class="trlist"></ul>
    <p class="hint">Gerbong mengikuti kendaraan ini di jalurnya (kereta). Bergerak saat kendaraan berjalan otomatis di jalur.</p>
    <div class="row"><label>Sabar (dtk)</label><input id="pathPatience" type="number" step="1" min="0" title="Lama menunggu bila terhalang kendaraan lain sebelum menembus. 0 = langsung tembus." /></div>
    <div class="row"><label>Radius belok</label><input id="pathRadius" type="number" step="20" min="0" title="LDU; makin besar makin landai" /></div>
    <p class="hint" id="pathInfo"></p>
    </details>` : '';
  const audioPanel = (isVehicle || isCraft) ? `
    <details class="sec" data-sec="audio" ${secOpen('audio')}><summary>Suara</summary>
    <div class="row"><label>Jenis</label><select id="aPreset">${Object.entries(PRESETS).map(([k, p]) => `<option value="${k}">${p ? p.label : 'Tanpa suara'}</option>`).join('')}</select></div>
    ${SLOTS.map(([k, label]) => `<div class="row"><label>${label}</label><select id="a_${k}"></select></div>`).join('')}
    <div class="row"><label>Volume</label><input id="aVol" type="number" step="0.1" min="0" max="2" /></div>
    <div class="row"><label>Pitch</label><span style="display:flex;gap:4px"><input id="aPitch0" type="number" step="0.1" min="0.1" title="pitch saat diam" /><input id="aPitch1" type="number" step="0.1" min="0.1" title="pitch saat ngebut" /></span></div>
    <div class="btns"><button id="aTest">Tes suara</button></div>
    <p class="hint" id="aInfo"></p>
    </details>` : '';
  const wheelRow = isVehicle ? `<div class="row"><label>Roda</label><select id="bWheel">
      <option value="none">Bukan roda</option><option value="rear">Roda biasa</option><option value="steer">Roda depan (belok)</option></select></div>` : '';
  const partPanel = selPart === null ? '<p class="hint">Klik sebuah keping pada model.</p>' : `
    <p class="hint" id="bInfo"></p>
    <div class="row"><label>Warna</label><input id="bColor" type="color" value="#cc3333" /></div>
    <div class="row"><label>Geser</label><select id="bStep">${STEP_CHOICES.map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select></div>
    <div class="btns" id="bMove">
      <button data-a="x" data-d="-1">X −</button><button data-a="x" data-d="1">X +</button>
      <button data-a="z" data-d="-1">Z −</button><button data-a="z" data-d="1">Z +</button>
      <button data-a="y" data-d="1">Naik</button><button data-a="y" data-d="-1">Turun</button></div>
    <div class="btns"><button id="bHide">Sembunyikan</button><button id="bReset">Reset keping</button></div>
    <div class="btns"><button id="bSpin"></button></div>
    ${wheelRow}
    <p class="hint">Panah keyboard menggeser X/Z, PageUp/PageDown naik-turun, Delete menyembunyikan.</p>`;
  const spinPanel = `
    <details class="sec" data-sec="spin" ${secOpen('spin')}><summary>Putar (kincir, bianglala)</summary>
    <div class="row"><label>Mode</label><select id="spMode"><option value="off">Tidak berputar</option><option value="all">Seluruh objek</option><option value="parts">Keping pilihan</option></select></div>
    <div class="row"><label>Sumbu</label><select id="spAxis"><option value="y">Y (tegak, seperti komidi putar)</option><option value="x">X (kincir menghadap Z)</option><option value="z">Z (kincir menghadap X)</option></select></div>
    <div class="row"><label>Ayun (°)</label><input id="spSwing" type="number" step="5" min="0" title="0 = berputar penuh; lebih dari 0 = mengayun bolak-balik seperti bandul" /></div>
    <div class="row"><label>Engsel</label><select id="spHinge"><option value="center">Tengah</option><option value="top">Atas (bandul)</option></select></div>
    <div class="row"><label>Derajat/dtk</label><input id="spSpeed" type="number" step="5" title="Negatif = arah sebaliknya" /></div>
    <p class="hint" id="spInfo"></p>
    <p class="hint">Berputar mengelilingi pusat bagian yang berputar. Hanya bergerak saat Main. "Keping pilihan": pilih keping lewat Edit brick lalu tekan "Putar keping ini".</p>
    </details>`;
  const hazardPanel = a.hazard ? `
    <details class="sec" data-sec="hazard" open><summary>Bahaya</summary>
    <div class="row"><label>Kendaraan</label><select id="hzKill"><option value="1">Dihancurkan saat tersentuh</option><option value="0">Aman (hanya hiasan)</option></select></div>
    <div class="row"><label>Suara</label><select id="hzSound"><option value="1">Nyala</option><option value="0">Mati</option></select></div>
    <p class="hint">Bagian yang bergerak (lihat Putar di bawah) berbahaya. Saat mobil hancur tekan Backspace untuk memulihkannya di titik awal.</p>
    </details>` : '';
  const brickPanel = brickMode ? `
    <details class="sec" data-sec="brick" ${secOpen('brick')}><summary>Edit brick</summary>
    ${partPanel}
    <div class="btns"><button id="bShowAll">Tampilkan semua keping</button></div>
    </details>` : '';
  el.innerHTML = `
    <div class="row"><label>Nama</label><input id="pName" type="text" /></div>
    <div class="row"><label>Jenis</label><select id="pKind"><option value="static">Statis (gedung, pohon)</option><option value="vehicle">Kendaraan</option><option value="person">Orang (minifig)</option><option value="boat">Perahu</option><option value="plane">Pesawat</option><option value="water">Perairan (untuk perahu)</option></select></div>
    <div class="row"><label>X</label><input id="pX" type="number" step="20" /></div>
    <div class="row"><label>Z</label><input id="pZ" type="number" step="20" /></div>
    <div class="row"><label>Putar °</label><input id="pYaw" type="number" step="15" /></div>
    <div class="row"><label>Skala</label><input id="pScale" type="number" step="0.25" min="0.1" /></div>
    <div class="row"><label>Warna</label><input id="pColor" type="color" value="#cc3333" /></div>
    <div class="btns"><button id="pColorReset">Kembalikan warna asli</button></div>
    <p class="hint" id="pSize"></p>
    <div class="row"><label>Tabrakan</label><select id="pCollide"><option value="auto">Otomatis (pelat tembus)</option><option value="solid">Padat</option><option value="ghost">Tembus</option></select></div>
    <div class="btns"><button id="bToggle" class="${brickMode ? 'on' : ''}">${brickMode ? 'Selesai edit brick' : 'Edit brick'}</button>
      ${Object.keys(a.edits).length ? '<button id="bExport" title="Menulis geseran, sembunyi, dan warna per keping ke berkas MPD yang bisa dibuka di editor atau viewer">Unduh MPD hasil edit</button>' : ''}</div>
    ${hazardPanel}
    ${zonePanel}
    ${personPanel}
    ${npcPanel}
    ${vehiclePanel}
    ${pathPanel}
    ${spinPanel}
    ${audioPanel}
    ${brickPanel}`;

  $('pName').value = a.name;
  $('pKind').value = a.motion || a.kind;
  if (a.color) $('pColor').value = a.color;
  $('pCollide').value = a.collide;
  syncProps();

  const commit = (fn) => () => { pushUndo(); fn(a); syncProps(); refreshList(); };
  $('pName').addEventListener('change', commit((x) => { x.name = $('pName').value.trim() || x.name; }));
  $('pKind').addEventListener('change', () => {
    setActorKind(a, $('pKind').value);
    if (a.kind === 'vehicle' && !a.motion) startWizard(a);   // langsung bantu mengatur arah depan dan roda
  });
  $('pX').addEventListener('change', commit((x) => { x.root.position.x = Number($('pX').value) || 0; }));
  $('pZ').addEventListener('change', commit((x) => { x.root.position.z = Number($('pZ').value) || 0; }));
  $('pYaw').addEventListener('change', commit((x) => { x.root.rotation.y = THREE.MathUtils.degToRad(Number($('pYaw').value) || 0); }));
  $('pScale').addEventListener('change', commit((x) => { x.root.scale.setScalar(Math.max(0.1, Number($('pScale').value) || 1)); }));
  // Color picker memicu 'input' terus-menerus saat digeser; satu undo per sesi pilih warna.
  let colorUndone = false;
  $('pColor').addEventListener('input', () => {
    if (!colorUndone) { pushUndo(); colorUndone = true; }
    applyColor(a, $('pColor').value);
  });
  $('pColor').addEventListener('change', () => { colorUndone = false; });
  $('pColorReset').addEventListener('click', () => { pushUndo(); applyColor(a, null); });
  $('bToggle').addEventListener('click', () => setBrickMode(!brickMode));
  if ($('bExport')) {
    $('bExport').addEventListener('click', () => {
      try {
        const res = bakeEdits(sources.get(a.sourceKey) || '', a);
        download(`${a.name.replace(/[^\w.-]+/g, '_')}-edit.mpd`, res.text, 'text/plain');
        setInfo(`MPD hasil edit diunduh: ${res.changed} perubahan posisi/warna, ${res.hidden} keping dihapus${res.copies ? `, ${res.copies} submodel disalin khusus instans ini` : ''}. Warna objek keseluruhan dan tanda roda tidak ikut (khusus scene).`);
      } catch (err) {
        console.error(err);
        setInfo(`Gagal membuat MPD: ${err.message || err}`);
      }
    });
  }
  $('pCollide').addEventListener('change', commit((x) => { x.collide = $('pCollide').value; }));

  if (isVehicle) { bindVehiclePanel(a); bindPathPanel(a); bindAudioPanel(a); }
  if (isPerson || isCraft) { bindPersonPanel(a); bindPathPanel(a); }
  if (isCraft) bindAudioPanel(a);
  if (isPerson) {
    const n = a.npc || { ...NPC_DEFAULT(), on: false };
    $('npcOn').value = a.npc && a.npc.on ? '1' : '0';
    $('npcRole').value = n.role; $('npcMode').value = n.mode; $('npcRadius').value = n.radius;
    const upd = () => {
      pushUndo();
      a.npc = { on: $('npcOn').value === '1', role: $('npcRole').value, mode: $('npcMode').value, radius: Math.max(50, Number($('npcRadius').value) || 500) };
    };
    ['npcOn', 'npcRole', 'npcMode', 'npcRadius'].forEach((id) => $(id).addEventListener('change', upd));
  }
  if (a.zone) {
    if (a.zone.kind === 'color') {
      $('zoColor').value = a.zone.color;
      $('zoColor').addEventListener('change', () => { pushUndo(); a.zone.color = $('zoColor').value; applyColor(a, $('zoColor').value); });
    }
    if (a.zone.kind === 'meteor') {
      $('zoInterval').value = a.zone.interval; $('zoRadius').value = a.zone.radius; $('zoSize').value = a.zone.size;
      $('zoInterval').addEventListener('change', () => { pushUndo(); a.zone.interval = Math.max(1, Number($('zoInterval').value) || 6); });
      $('zoRadius').addEventListener('change', () => { pushUndo(); a.zone.radius = Math.max(50, Number($('zoRadius').value) || 320); });
      $('zoSize').addEventListener('change', () => { pushUndo(); a.zone.size = Math.max(20, Number($('zoSize').value) || 60); });
    }
  }
  bindSpinPanel(a);
  if (a.hazard) {
    $('hzKill').value = a.hazard.kill ? '1' : '0';
    $('hzSound').value = a.hazard.sound ? '1' : '0';
    $('hzKill').addEventListener('change', () => { pushUndo(); a.hazard.kill = $('hzKill').value === '1'; });
    $('hzSound').addEventListener('change', () => { pushUndo(); a.hazard.sound = $('hzSound').value === '1'; });
  }
  if (brickMode) bindBrickPanel(a);
}

function bindSpinPanel(a) {
  const sp = a.spin;
  $('spMode').value = sp.mode;
  $('spAxis').value = sp.axis;
  $('spSpeed').value = sp.speed;
  $('spSwing').value = sp.swing || 0;
  $('spHinge').value = sp.hinge || 'center';
  $('spSwing').addEventListener('change', () => { pushUndo(); a.spin.swing = Math.abs(Number($('spSwing').value) || 0); });
  $('spHinge').addEventListener('change', () => { pushUndo(); a.spin.hinge = $('spHinge').value; });
  $('spInfo').textContent = sp.mode === 'parts' ? `${sp.parts.length} keping dipilih untuk berputar.` : (sp.mode === 'all' ? 'Seluruh objek berputar.' : 'Tidak ada yang berputar.');
  const set = (patch) => { pushUndo(); Object.assign(a.spin, patch); renderProps(); };
  $('spMode').addEventListener('change', () => set({ mode: $('spMode').value }));
  $('spAxis').addEventListener('change', () => set({ axis: $('spAxis').value }));
  $('spSpeed').addEventListener('change', () => { pushUndo(); a.spin.speed = Number($('spSpeed').value) || 0; });
  if ($('bSpin') && selPart !== null) {
    const on = sp.parts.includes(selPart);
    $('bSpin').textContent = on ? 'Jangan putar keping ini' : 'Putar keping ini';
    $('bSpin').addEventListener('click', () => {
      pushUndo();
      a.spin.parts = on ? a.spin.parts.filter((i) => i !== selPart) : [...a.spin.parts, selPart];
      if (!on) a.spin.mode = 'parts';
      renderProps();
    });
  }
}

function bindPersonPanel(a) {
  $('perForward').value = a.motion === 'person' && a.vehicle.forward === 'auto' ? '+z' : a.vehicle.forward;
  if (a.motion === 'person') {
    $('perInfo').textContent = `Terdeteksi: ${describeLimbs(a)}. Kaki dan lengan hanya bergerak bila bagian itu berupa part terpisah (kaki 3816/3817, lengan 3818/3819).`;
  } else {
    const f = a.vehicle.forwardVec;
    const nm = f ? (Math.abs(f.x) > Math.abs(f.z) ? (f.x >= 0 ? '+X' : '-X') : (f.z >= 0 ? '+Z' : '-Z')) : '?';
    $('perInfo').textContent = `Depan ${nm}${a.vehicle.forward === 'auto' ? ' (otomatis)' : ''}. Ikuti panah kuning; ubah bila hidungnya terbalik.`;
  }
  $('perForward').addEventListener('change', () => {
    pushUndo();
    a.vehicle.forward = $('perForward').value;
    a.vehicle.wheels = [];
    refreshVehicle(a);
  });
}

function bindVehiclePanel(a) {
  const v = a.vehicle;
  $('vSummary').textContent = vehicleSummary(a);
  $('wizStart').addEventListener('click', () => startWizard(a));
  $('vEyeF').value = Math.round(v.eye.f * 100);
  $('vEyeH').value = Math.round(v.eye.h * 100);
  const eyeBind = (id, key, lo, hi) => $(id).addEventListener('change', () => {
    pushUndo();
    v.eye[key] = Math.min(hi, Math.max(lo, (Number($(id).value) || 0) / 100));
    $(id).value = Math.round(v.eye[key] * 100);
    setInfo('Titik mata kokpit diubah. Coba di Main dengan kamera Kokpit (tombol C).');
  });
  eyeBind('vEyeF', 'f', -1, 1);
  eyeBind('vEyeH', 'h', 0.1, 1);
  $('vLights').value = a.lights;
  $('vLights').addEventListener('change', () => { pushUndo(); a.lights = $('vLights').value; setInfo(`Lampu ${a.name}: ${{ auto: 'otomatis (menyala di tema gelap)', on: 'selalu nyala', off: 'mati' }[a.lights]}.`); });
  $('vForward').value = v.forward;
  const info = () => {
    const f = v.forwardVec;
    const name = Math.abs(f.x) > Math.abs(f.z) ? (f.x >= 0 ? '+X' : '-X') : (f.z >= 0 ? '+Z' : '-Z');
    const steer = v.wheels.filter((w) => w.steers).length;
    $('vInfo').textContent = `Depan ${name}${v.forward === 'auto' ? ' (otomatis)' : ''}. ${v.wheels.length} roda, ${steer} berbelok.`
      + (v.wheels.length ? '' : ' Tidak ada roda terdeteksi: tandai manual lewat Edit brick.');
  };
  const pivotFields = () => {
    $('vPivX').value = Math.round(a.pivot.x * 100) / 100;
    $('vPivZ').value = Math.round(a.pivot.z * 100) / 100;
  };
  info(); pivotFields();
  $('vForward').addEventListener('change', () => {
    pushUndo();
    stopTest();
    clearHelpers(a);
    setForward(a, a.parts, $('vForward').value);
    setPivot(a, v.defaultPivot, true);   // poros belakang bergantung pada mana yang depan
    buildHelpers(a);
    info(); pivotFields();
  });
  const pivotChanged = () => {
    pushUndo();
    stopTest();
    setPivot(a, { x: Number($('vPivX').value) || 0, z: Number($('vPivZ').value) || 0 }, true);
    clearHelpers(a); buildHelpers(a);
    syncProps();
  };
  $('vPivX').addEventListener('change', pivotChanged);
  $('vPivZ').addEventListener('change', pivotChanged);
  $('vPivDefault').addEventListener('click', () => {
    pushUndo();
    setPivot(a, v.defaultPivot, true);
    clearHelpers(a); buildHelpers(a);
    pivotFields(); syncProps();
  });
  $('vRedetect').addEventListener('click', () => {
    pushUndo();
    stopTest();
    v.cfg = null;
    v.wheels = [];
    refreshVehicle(a);
    info();
  });
  $('vTest').addEventListener('click', () => {
    if (testing) { stopTest(); return; }
    testing = { actor: a, t: 0 };
    $('vTest').classList.add('on');
    $('vTest').textContent = 'Hentikan tes';
  });
}

function bindBrickPanel(a) {
  $('bShowAll').addEventListener('click', () => showAllParts(a));
  if (selPart === null) return;
  const idx = selPart;
  const part = a.parts[idx];
  const e = a.edits[idx] || {};
  $('bInfo').textContent = `Keping ${idx + 1} dari ${a.parts.length}: ${part.userData.fileName || '?'}${e.hidden ? ' (tersembunyi)' : ''}`;
  if (e.color) $('bColor').value = e.color;
  $('bStep').value = String(nudgeStep);
  $('bStep').addEventListener('change', () => { nudgeStep = Number($('bStep').value); });
  let undone = false;
  $('bColor').addEventListener('input', () => {
    if (!undone) { pushUndo(); undone = true; }
    a.edits[idx] = { ...(a.edits[idx] || {}), color: $('bColor').value };
    repaint(a);
  });
  $('bColor').addEventListener('change', () => { undone = false; });
  $('bMove').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => nudge(a, idx, b.dataset.a, Number(b.dataset.d))));
  $('bHide').addEventListener('click', () => hidePart(a, idx));
  $('bReset').addEventListener('click', () => {
    pushUndo(); stopTest();
    delete a.edits[idx];
    applyEdits(a); repaint(a); a.vehicle.wheels = []; refreshVehicle(a); renderProps();
  });
  if ($('bWheel')) {
    const cur = (a.vehicle.cfg || []).find((c) => c.idx === idx);
    $('bWheel').value = cur ? (cur.steer ? 'steer' : 'rear') : 'none';
    $('bWheel').addEventListener('change', () => {
      pushUndo(); stopTest();
      const rest = (a.vehicle.cfg || []).filter((c) => c.idx !== idx);
      const val = $('bWheel').value;
      if (val !== 'none') rest.push({ idx, steer: val === 'steer' });
      a.vehicle.cfg = rest;
      a.vehicle.wheels = [];
      refreshVehicle(a);
      renderProps();
    });
  }
}

function hidePart(a, idx) { selPart = null; editPart(a, idx, { hidden: true }); }
function showAllParts(a) {
  pushUndo(); stopTest();
  Object.keys(a.edits).forEach((k) => {
    delete a.edits[k].hidden;
    if (!Object.keys(a.edits[k]).length) delete a.edits[k];
  });
  applyEdits(a); a.vehicle.wheels = []; refreshVehicle(a); renderProps();
}

function syncProps() {
  const a = actors.get(selectedId);
  if (!a || !$('pX')) return;
  const set = (id, v) => { const el = $(id); if (el && document.activeElement !== el) el.value = v; };
  set('pX', Math.round(a.root.position.x * 100) / 100);
  set('pZ', Math.round(a.root.position.z * 100) / 100);
  set('pYaw', Math.round(THREE.MathUtils.radToDeg(a.root.rotation.y) * 100) / 100);
  set('pScale', Math.round(a.root.scale.x * 1000) / 1000);
  const s = a.size.clone().multiplyScalar(a.root.scale.x);
  $('pSize').textContent = `Ukuran: ${Math.round(s.x)} x ${Math.round(s.z)} x ${Math.round(s.y)} LDU (${(s.x / 20).toFixed(1)} x ${(s.z / 20).toFixed(1)} stud)`;
}

function setInfo(text) { infoEl.textContent = text; }

function focusSelected() {
  const a = actors.get(selectedId);
  if (!a) return;
  const box = worldBox(a);
  const c = box.getCenter(new THREE.Vector3());
  const r = Math.max(box.getSize(new THREE.Vector3()).length(), 120);
  const dir = camera.position.clone().sub(orbit.target).normalize();
  orbit.target.copy(c);
  camera.position.copy(c).addScaledVector(dir, r * 1.5);
}

// ---------------------------------------------------------------- bingkai rasio video
function updateFrame() {
  const kind = $('aspect').value;
  const frame = $('frame');
  if (kind === 'free') { frame.style.display = 'none'; return; }
  const [aw, ah] = kind.split(':').map(Number);
  const W = viewportEl.clientWidth;
  const H = viewportEl.clientHeight;
  let w = W;
  let h = (W * ah) / aw;
  if (h > H) { h = H; w = (H * aw) / ah; }
  const box = frame.firstElementChild;
  box.style.width = `${w}px`;
  box.style.height = `${h}px`;
  box.style.left = `${(W - w) / 2}px`;
  box.style.top = `${(H - h) / 2}px`;
  frame.style.display = 'block';
}

// ---------------------------------------------------------------- simpan / muat
function sceneToJSON() {
  const used = new Set();
  const list = [...actors.values()].map((a) => {
    used.add(a.sourceKey);
    return {
      id: a.id, name: a.name, kind: a.kind, motion: a.motion || undefined, source: a.sourceKey,
      transform: {
        x: a.root.position.x, z: a.root.position.z,
        yaw: THREE.MathUtils.radToDeg(a.root.rotation.y), scale: a.root.scale.x,
      },
      color: a.color,
      pivot: a.pivot,
      collide: a.collide === 'auto' ? undefined : a.collide,
      path: a.path || undefined,
      track: a.track && a.track.t.length > 1 ? a.track : undefined,
      spin: a.spin.mode !== 'off' ? a.spin : undefined,
      trailers: a.trailers.length ? a.trailers : undefined,
      noAuto: a.noAuto || undefined,
      lights: a.lights !== 'auto' ? a.lights : undefined,
      ramp: a.ramp || undefined,
      hazard: a.hazard || undefined,
      npc: a.npc || undefined,
      zone: a.zone || undefined,
      audio: a.kind === 'vehicle' ? a.audio : undefined,
      edits: Object.keys(a.edits).length ? a.edits : undefined,
      vehicle: a.kind === 'vehicle' ? { forward: a.vehicle.forward, cfg: a.vehicle.cfg, eye: a.vehicle.eye } : undefined,
    };
  });
  const src = {};
  used.forEach((k) => { src[k] = sources.get(k); });
  return {
    version: 1,
    name: 'Scene',
    ground: { size: GROUND_SIZE },
    sources: src,           // teks MPD, dipakai bersama oleh actor duplikat
    cameras: cameras.map((c) => ({ ...c })),
    sounds: Object.fromEntries(soundLib),
    actors: list,
    settings: { snap: Number($('snap').value), aspect: $('aspect').value, edges: edgesOn, look },
  };
}

function download(name, text, type = 'application/json') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

async function loadSceneJSON(data) {
  if (!data || data.version !== 1 || !Array.isArray(data.actors)) throw new Error('berkas bukan scene versi 1');
  if (playing) exitPlay();
  lodUnmergeAll();
  await loadWheelIds();
  const failed = [];
  try {
    [...actors.keys()].forEach(detach);
    evictGraveyard(0);
    undoStack.length = 0; redoStack.length = 0;
    sources.clear();
    sourceCounter = 1; idCounter = 1;
    const parsed = new Map();
    const entries = Object.entries(data.sources || {});
    let done = 0;
    for (const [key, text] of entries) {
      done += 1;
      setBusy(`Memuat scene... model ${done} dari ${entries.length}`);
      const n = Number(key.replace(/\D/g, '')) || 0;
      sourceCounter = Math.max(sourceCounter, n + 1);
      // Satu model yang gagal (mis. part tidak ada di library) tidak boleh membuat seluruh
      // scene kosong: yang lain tetap dimuat dan yang gagal dilaporkan.
      try {
        parsed.set(key, await parseLDraw(text));
        sources.set(key, text);
      } catch (err) {
        console.error(`Sumber ${key} gagal dimuat`, err);
        failed.push(`${key}: ${(err && err.message) || err}`);
      }
    }
    for (const s of data.actors) {
      const base = parsed.get(s.source);
      if (!base) { failed.push(`actor "${s.name}" dilewati (model gagal dimuat)`); continue; }
      const loaded = makeActor({
        id: s.id, name: s.name, kind: s.kind, motion: s.motion, sourceKey: s.source,
        model: base.clone(true), transform: s.transform, color: s.color,
        pivot: s.pivot, edits: s.edits, vehicle: s.vehicle, collide: s.collide, path: s.path, spin: s.spin, trailers: s.trailers, noAuto: s.noAuto, audio: s.audio, lights: s.lights, ramp: s.ramp, hazard: s.hazard, npc: s.npc, zone: s.zone,
      });
      loaded.track = trackFromJSON(s.track);
      idCounter = Math.max(idCounter, (Number(String(s.id).replace(/\D/g, '')) || 0) + 1);
    }
    soundLib.clear();
    Object.entries(data.sounds || {}).forEach(([id, snd]) => {
      soundLib.set(id, snd);
      soundCounter = Math.max(soundCounter, (Number(id.replace(/\D/g, '')) || 0) + 1);
    });
    audio.setLibrary(soundLib);
    refreshSounds();
    cameras.length = 0;
    (data.cameras || []).forEach((c) => cameras.push({ ...c }));
    camCounter = cameras.length + 1;
    refreshCameras();
    setLook(data.settings && data.settings.look ? data.settings.look : defaultLook());
    if (data.settings) {
      edgesOn = !!data.settings.edges;
      $('edges').checked = edgesOn;
      actors.forEach((a) => setEdgesVisible(a.model, edgesOn));
      if (data.settings.aspect) $('aspect').value = data.settings.aspect;
      if (data.settings.snap !== undefined) $('snap').value = String(data.settings.snap);
      applySnap(); updateFrame();
    }
    select(null);
    refreshList();
    frameAll();   // kamera bawaan bisa menghadap tempat kosong; selalu arahkan ke isi scene
    setInfo(failed.length
      ? `Scene dimuat sebagian: ${actors.size} actor. Gagal: ${failed.join('; ')}`
      : `Scene dimuat: ${actors.size} actor.`);
  } finally {
    setBusy('');
  }
}

// Mengarahkan kamera Edit supaya semua actor terlihat, mempertahankan arah pandang sekarang.
function frameAll() {
  if (!actors.size) return;
  const box = new THREE.Box3();
  actors.forEach((a) => box.union(worldBox(a)));
  const c = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const radius = Math.max(size.length() / 2, 100);
  const dist = (radius / Math.sin(THREE.MathUtils.degToRad(Math.min(camera.fov, camera.fov * camera.aspect) / 2))) * 1.1;
  const dir = camera.position.clone().sub(orbit.target);
  if (dir.lengthSq() < 1) dir.set(1, 0.8, 1);
  dir.normalize();
  orbit.target.copy(c);
  camera.position.copy(c).addScaledVector(dir, dist);
}

// ---------------------------------------------------------------- mode Play
// Edit <-> Play. Play menyimpan tata letak, mengemudikan satu kendaraan dengan WASD, dan
// mengembalikan semuanya saat keluar. Kamera di sini hanya pengejar sederhana (TPS);
// ragam kamera menyusul di Fase 4.
let playing = false;
let player = null;              // actor yang dikemudikan
let playSnap = null;            // tata letak sebelum Play
let playCamBackup = null;
let speedMul = 1;
const rig = new CameraRig(camera);
const cameras = [];             // kamera tetap: { id, name, pos, target, follow, fov }
let camCounter = 1;
let editFov = camera.fov;
let showColliders = false;
const drivers = new Map();      // id actor -> status pengemudi
const keys = new Set();
const hudEl = $('hud');
const sunOffset = sun.position.clone();
scene.add(sun.target);

const vehicles = () => [...actors.values()].filter((a) => a.kind === 'vehicle');
const isNpc = (a) => !!(a.npc && a.npc.on && a.motion === 'person');
const drivable = () => vehicles().filter((a) => !isNpc(a));

// Luas peta bayangan (LDU di tiap sisi). Saat Play dipersempit mengikuti kendaraan: bayangan lebih tajam
// dan lebih sedikit keping yang digambar ulang tiap frame.
function setShadowExtent(half) {
  sc.left = -half; sc.right = half; sc.top = half; sc.bottom = -half;
  sc.updateProjectionMatrix();
}

let entering = false;
let autoScale = 1;           // pengali kerapatan piksel kualitas Otomatis (0,5-1)
const npcStates = new Map();       // id NPC -> keadaan kegiatan
const playMergeOf = new Map();   // id actor -> hasil mergeActor (untuk dibuka saat kendaraan hancur)
let playMerges = [];          // pemulih penggabungan geometri selama Play

// Kerapatan piksel render: di Play dibatasi 1,5 (layar resolusi tinggi dengan 2x membuat piksel 1,8x lebih banyak).
function applyPixelRatio() {
  if (recording || recCounting) return;
  const cap = QUALITY[quality].pr;
  const base = Math.min(window.devicePixelRatio, playing ? Math.min(cap, 1.5 + (quality === 'high' ? 0.5 : 0)) : cap);
  renderer.setPixelRatio(Math.max(0.5, base * (QUALITY[quality].auto ? autoScale : 1)));
  renderer.setSize(viewportEl.clientWidth, viewportEl.clientHeight, false);
}

// Actor yang gabungan geometrinya boleh dipakai bersama oleh Bangun (LOD) dan Main: tanpa orang (rig) dan tanpa bagian berputar,
// jadi cara menggabungkannya sama persis di kedua mode. Pindah Bangun <-> Main tidak perlu menggabung ulang (±0,7 dtk).
const playReusable = (a) => a.motion !== 'person' && (!a.spin || a.spin.mode === 'off');

async function enterPlay() {
  if (entering || playing) return;
  cancelPlacing(true);
  take.mode = 'idle';
  [...lod.keys()].forEach((id) => { const a = actors.get(id); if (!a || !playReusable(a)) lodUnmerge(id); });
  lodIdleAt = performance.now();
  const auto = autoDetectVehicles();
  if (auto.length) setInfo(`Kendaraan terdeteksi otomatis: ${auto.join(', ')}. Pilih Jenis > Statis pada actor yang hanya hiasan.`);
  const list = drivable();
  if (!list.length) {
    // Tanpa kendaraan tidak ada yang bisa disetir atau berjalan, jadi Play tampak "tidak berbuat apa-apa".
    const cand = actors.get(selectedId) || [...actors.values()][0];
    const msg = cand
      ? 'Belum ada kendaraan, jadi tidak ada yang bisa digerakkan di mode Main.'
      : 'Scene masih kosong. Tambahkan model dulu lewat + Model.';
    toast(msg, cand ? `Jadikan "${cand.name}" kendaraan dan Play` : null, () => { setActorKind(cand, 'vehicle'); enterPlay(); });
    setInfo(msg);
    return;
  }
  closeWizard();
  navKeys.clear();
  // Fokus tombol yang tersisa dari klik "Play" akan menelan Spasi (rem) sebagai klik tombol.
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  stopTest();
  // Ribuan mesh kecil digabung per bahan supaya Play tidak terhambat jumlah draw call (lihat merge.js).
  entering = true;
  setBusy('Menyiapkan mode Main (menggabungkan geometri)...');
  await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
  let stats = { before: 0, after: 0 };
  try {
    playMerges = [];
    playMergeOf.clear();
    actors.forEach((a) => { if (a.motion === 'person') a.rig = prepareRig(a); });
    actors.forEach((a) => { a.spinRig = prepareSpin(a); });
    actors.forEach((a) => ensureHull(a));       // jejak denah dihitung sebelum keping digabung/disembunyikan
    actors.forEach((a) => {
      const reuse = playReusable(a) ? lod.get(a.id) : null;
      let m;
      if (reuse) { m = reuse; lod.delete(a.id); }
      else {
        const skip = new Set([...(a.motion === 'person' ? rigParts(a.rig) : (a.kind === 'vehicle' ? a.vehicle.wheels.map((w) => w.part) : [])), ...spinNodesOf(a.spinRig)]);
        m = mergeActor(a, skip);
      }
      // Ditandai supaya keluar dari Main bisa menyerahkannya kembali ke LOD Bangun, kecuali sudah dibuka (kendaraan hancur).
      m.__reuse = playReusable(a);
      if (!m.__wrapped) { const orig = m.restore; m.restore = () => { m.__gone = true; orig(); }; m.__wrapped = true; }
      m.__gone = false;
      playMerges.push(m);
      playMergeOf.set(a.id, m);
      stats = { before: stats.before + m.before, after: stats.after + m.after };
    });
  } catch (err) {
    console.warn('Penggabungan geometri gagal, Play memakai mesh asli:', err);
    playMerges.forEach((m) => m.restore());
    playMerges = [];
  } finally {
    setBusy('');
    entering = false;
  }
  brickMode = false;
  const cur = actors.get(selectedId);
  player = cur && cur.kind === 'vehicle' ? cur : list[0];
  playSnap = snapshot();
  select(null);
  playCamBackup = { pos: camera.position.clone(), target: orbit.target.clone() };
  audio.setLibrary(soundLib);
  audio.start().then(() => audio.prepare(vehicles().map((v) => v.audio))).catch((err) => console.warn('Audio tidak aktif', err));
  drivers.clear(); npcStates.clear();
  runners.clear(); manual.clear(); everRan.clear(); playStarts.clear();
  passState.clear(); passCam = { prev: null, vel: new THREE.Vector3() };
  showPathsPlay = false;
  vehicles().forEach((v) => { if (hasPath(v)) playStarts.set(v.id, { x: v.root.position.x, z: v.root.position.z }); });
  keys.clear();
  playing = true;
  setShadowExtent(1100);
  renderer.shadowMap.autoUpdate = false;     // bayangan diperbarui tiap 2 frame saat Play (lihat loop)
  renderer.shadowMap.needsUpdate = true;
  applyPixelRatio();
  editFov = camera.fov;
  rig.baseFov = camera.fov;
  rig.reset();
  orbit.enabled = false;
  document.body.classList.add('playing');
  hudEl.style.display = 'flex';
  playT0 = performance.now();
  buildCamPicker();
  lastVehSig = '';
  setModeTabs();
  syncTakeBtns();
  syncHelperVisibility();
  setInfo(`Mode Main: WASD jalan, Spasi rem, Shift ngebut, Tab kembali ke Bangun, 1-9 ganti kendaraan, Esc jeda. (${stats.before} mesh jadi ${stats.after} draw call)`);
}

function exitPlay(keep = false) {
  if (!playing) return;
  take.mode = 'idle'; take.rec = new Set();
  $('toast').style.display = 'none';
  if (paused) setPaused(false);
  if (pathRec) stopPathRec();
  playing = false;
  keys.clear();
  document.body.classList.remove('playing');
  hudEl.style.display = 'none';
  setModeTabs();
  const keepMerged = [];
  playMergeOf.forEach((m, id) => { if (m.__reuse && !m.__gone && actors.has(id)) keepMerged.push([id, m]); else m.restore(); });
  playMerges = [];
  renderer.shadowMap.needsUpdate = true;
  applyPixelRatio();
  audio.silence();
  const id = player && player.id;
  runners.clear(); manual.clear(); everRan.clear(); playStarts.clear();
  // Esc: tata letak, roda, dan pivot kembali seperti sebelum Play. Enter: posisi sekarang dipertahankan
  // dan keadaan sebelum Play menjadi satu langkah undo.
  actors.forEach((a) => { a.seat = null; a.rider = null; a.seatLocal = undefined; });
  actors.forEach((a) => { if (a.motion === 'boat' || a.motion === 'plane') resetAttitude(a); });
  actors.forEach((a) => { if (a.rig) { resetRig(a.rig); a.rig = null; } });
  actors.forEach((a) => { if (a.spinRig) { resetSpin(a.spinRig); a.spinRig = null; } });
  unshatterAll();
  resetRocket();
  resetZones();
  const kept = keep ? snapshot() : null;
  if (kept) { undoStack.push(playSnap); redoStack.length = 0; }
  restore(kept || playSnap);
  player = null;
  orbit.enabled = true;
  camera.position.copy(playCamBackup.pos);
  orbit.target.copy(playCamBackup.target);
  camera.fov = editFov;
  camera.updateProjectionMatrix();
  camera.lookAt(orbit.target);
  sun.position.copy(sunOffset);
  sun.target.position.set(0, 0, 0);
  setShadowExtent(1600);
  colliderLines.forEach((l) => { l.visible = false; });
  keepMerged.forEach(([aid, m]) => { if (actors.has(aid) && !lod.has(aid) && aid !== id) lod.set(aid, m); else m.restore(); });
  const applied = applyPendingPaths();
  if (id && actors.has(id)) select(id);
  if (applied) { setInfo(`Jalur rekaman dipasang pada ${applied}. Kendaraan dikembalikan ke titik awal rekaman; Main untuk melihatnya berjalan sendiri (Ctrl+Z membatalkan).`); return; }
  setInfo(keep ? 'Kembali ke mode Bangun dengan posisi sekarang (Ctrl+Z mengembalikan posisi sebelum Main).' : 'Kembali ke mode Bangun.');
}

function switchPlayer(next) {
  if (!next || next === player) return;
  if (pathRec) stopPathRec();
  manual.delete(player.id);   // kendaraan lama kembali ke jalurnya bila punya
  player = next;
  rig.startTransition();
  setInfo(`Mengemudi: ${player.name}`);
}

const camFwd = new THREE.Vector3();
// Kamera kokpit untuk orang = pandangan orang pertama: setinggi mata dan sedikit di depan wajah supaya kepala/rambut tidak terlihat.
const PERSON_EYE = { f: 1.65, h: 0.84 };
function updatePlayCamera(dt, d) {
  const a = player;
  const s = a.root.scale.x;
  const o = obbOf(a);
  worldForward(a, camFwd);
  const alongX = Math.abs(a.vehicle.forwardVec.x) > Math.abs(a.vehicle.forwardVec.z);
  const solids = [...actors.values()].filter((x) => !x.seat);
  rig.update(dt, {
    center: { x: o.cx, z: o.cz },
    fwd: camFwd,
    span: Math.max(a.size.x, a.size.z) * s,
    height: a.size.y * s,
    halfLen: (alongX ? a.size.x : a.size.z) * s / 2,
    speedFrac: Math.min(Math.abs(d.speed) / Math.max(d.length * s * 0.7 * speedMul, 1), 1.6),
    steer: d.steer,
    lift: a.root.position.y,
    liftFull: a.motion === 'plane',
    keys,
    eye: a.motion === 'person' ? PERSON_EYE : a.vehicle.eye,
    fixed: cameras,
    clip: (from, to) => clipSegment(from, to, solids, a),
  });
  // Matahari ikut kendaraan supaya bayangannya tetap tajam di seluruh kota.
  // Titik bidik dibulatkan ke kisi texel peta bayangan (di ruang cahaya): tanpa itu tepi bayangan
  // "berenang" saat kendaraan bergerak dan terlihat berkedut.
  const L = sunOffset.clone().normalize().negate();               // arah cahaya
  const right = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), L).normalize();
  const upL = new THREE.Vector3().crossVectors(L, right).normalize();
  const texel = (sc.right - sc.left) / sun.shadow.mapSize.x;
  const tgt = new THREE.Vector3(o.cx, 0, o.cz);
  const qx = Math.round(tgt.dot(right) / texel) * texel;
  const qy = Math.round(tgt.dot(upL) / texel) * texel;
  tgt.copy(right).multiplyScalar(qx).addScaledVector(upL, qy).addScaledVector(L, tgt.dot(L));
  sun.position.copy(tgt).add(sunOffset);
  sun.target.position.copy(tgt);
}

const colliderLines = new Map();
function updateColliders() {
  actors.forEach((a) => {
    let line = colliderLines.get(a.id);
    if (!line) {
      line = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints([0, 1, 2, 3, 4, 5, 6, 7].map(() => new THREE.Vector3())),
        new THREE.LineBasicMaterial({ color: 0xff3366 }));
      line.frustumCulled = false;
      scene.add(line);
      colliderLines.set(a.id, line);
    }
    line.visible = showColliders && playing && !recording;
    if (!line.visible) return;
    const pts = [];
    obbsOf(a).forEach((o) => {
      const c = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) => new THREE.Vector3(
        o.cx + o.ux * o.hx * i + o.vx * o.hz * j, 3, o.cz + o.uz * o.hx * i + o.vz * o.hz * j));
      for (let k = 0; k < 4; k += 1) pts.push(c[k], c[(k + 1) % 4]);
    });
    line.geometry.dispose();
    line.geometry = new THREE.BufferGeometry().setFromPoints(pts);
    line.material.color.set(isSolid(a) ? 0xff3366 : 0x66ff99);
  });
}

function stepPlay(dt) {
    if (!player || !actors.has(player.id)) { exitPlay(); return; }
  const driverOf = (a) => {
    let d = drivers.get(a.id);
    if (!d) { d = a.motion === 'person' ? createWalker(a) : ((a.motion === 'boat' || a.motion === 'plane') ? createCraft(a) : createDriver(a)); drivers.set(a.id, d); }
    return d;
  };
  const d = driverOf(player);
  const down = (...names) => names.some((n) => keys.has(n));
  // Dalam mode terbang bebas, WASD menggerakkan kamera, bukan kendaraan.
  const driving = rig.mode !== 'fly';
  const input = {
    fwd: driving ? (down('w', 'arrowup') ? 1 : 0) - (down('s', 'arrowdown') ? 1 : 0) : 0,
    turn: driving ? (down('a', 'arrowleft') ? 1 : 0) - (down('d', 'arrowright') ? 1 : 0) : 0,
    brake: driving && down('space'),
    rocket: driving && !player.motion && rocket && rocket.id === player.id && rocket.left > 0 && !wrecked.has(player.id),
    boost: driving && down('shift'),
    jump: driving && down('space'),
    climb: driving && down('space', 'e'),
    descend: driving && down('q'),
    camFwd: null,
  };
  if (driving && player.motion === 'person' && d.flying) {
    // arah pandang kamera TPS (yaw badan + geseran mouse) dipakai sebagai "depan" saat terbang
    worldForward(player, _flyF);
    input.camFwd = _flyF.applyAxisAngle(_flyUp, rig.look ? rig.look.yaw : 0);
  }
  // Pemain yang kendaraannya berjalur mengikuti jalur sampai ia menyentuh kemudi (P = lanjut jalur).
  if (hasPath(player) && !manual.has(player.id) && (input.fwd || input.turn || input.brake)) {
    const r = runners.get(player.id);
    d.speed = r ? r.speed : 0;
    runners.delete(player.id);
    manual.add(player.id);
  }
  const auto = hasPath(player) && !manual.has(player.id);
  const solids = [...actors.values()].filter((x) => !x.seat);
  const waters = solids.filter((x) => x.motion === 'water');
  if (!auto && !wrecked.has(player.id) && !isPuppet(player)) {
    // Langkah dipecah supaya frame lambat tidak menembus dinding tipis.
    const steps = Math.max(1, Math.ceil(dt / (1 / 60)));
    for (let i = 0; i < steps; i += 1) {
      if (player.motion === 'person') stepWalker(player, d, input, dt / steps, solids, speedMul);
      else if (player.motion === 'boat') stepBoat(player, d, input, dt / steps, solids, speedMul, waters);
      else if (player.motion === 'plane') stepPlane(player, d, input, dt / steps, solids, speedMul);
      else stepDriver(player, d, input, dt / steps, solids, speedMul * damageFactor(player));
    }
    if (player.motion === 'person' && !wrecked.has(player.id)) animateRig(player, player.rig, d.speed, !d.grounded, dt);
  }
  d.braking = !auto && !player.motion && (input.brake || (input.fwd < 0 && d.speed > 20));
  samplePathRec(dt);
  stepTake(dt);
  vehicles().forEach((v) => {
    if (v.seat || wrecked.has(v.id) || isTrailer(v) || isPuppet(v) || !hasPath(v) || (v === player && manual.has(v.id))) return;
    let r = runners.get(v.id);
    if (!r || r.sig !== pathSig(v.path)) {
      const dv = driverOf(v);
      const attach = everRan.has(v.id);
      r = createRunner(v, dv.wheelbase, { attach, speed: attach ? dv.speed : 0, start: playStarts.get(v.id) });
      dv.speed = 0;
      if (!r) return;
      runners.set(v.id, r);
      everRan.add(v.id);
    }
    stepRunner(v, r, dt, v.trailers.length ? solids.filter((o) => !v.trailers.includes(o.id)) : solids);
    if (v.trailers.length) followTrailers(v, r, v.trailers.map((id) => actors.get(id)).filter(Boolean));
    if (v.motion === 'person') animateRig(v, v.rig, r.speed, false, dt);
    else if (v.motion === 'boat') floatBoat(v, driverOf(v), r.speed, r.steer || 0, dt, waters.length > 0 && inWater(v.root.position.x, v.root.position.z, waters));
    else if (v.motion === 'plane') flyPlanePath(v, driverOf(v), r, v.path.alt ?? 500, dt);
  });
  updateRocket(dt, input, d);
  actors.forEach((a) => {
    if (!isNpc(a) || a === player || a.seat || wrecked.has(a.id) || hasPath(a) || !a.rig || isPuppet(a)) return;
    let st = npcStates.get(a.id);
    if (!st) { st = createNpcState(a); npcStates.set(a.id, st); }
    stepNpc(a, st, driverOf(a), dt, solids);
  });
  syncSeated();
  actors.forEach((a) => { if (a.spinRig) stepSpin(a.spinRig, dt); });
  updateHazards(dt);
  stepShatter(dt);
  updateZones();
  updateMeteors(dt);
  fx.update(dt, camera, renderer);
  const pr = auto ? runners.get(player.id) : null;
  const view = auto ? { speed: pr ? pr.speed : 0, steer: pr ? pr.steer || 0 : 0, length: d.length } : d;
  updatePlayCamera(dt, view);
  updateColliders();
  // Suara: tiap kendaraan membaca kecepatannya dari pelari jalur atau pengemudi.
  audio.update(camera, vehicles().filter((v) => !wrecked.has(v.id)).map((v) => {
    const r = runners.get(v.id);
    const dv = driverOf(v);
    const speed = r ? r.speed : ((v === player || isPuppet(v)) ? dv.speed : 0);
    const manualDrive = v === player && !auto;
    return {
      id: v.id, cfg: v.audio, x: v.root.position.x, y: 40, z: v.root.position.z,
      speedFrac: Math.min(Math.abs(speed) / Math.max(dv.length * v.root.scale.x * 0.7 * speedMul, 1), 1.6),
      throttle: manualDrive ? Math.abs(input.fwd) * (input.boost ? 1 : 0.8) : (r ? 0.5 : 0),
    };
  }));
  updatePassBy(dt);
  const now = performance.now();
  if (!auto && !player.motion && input.brake && Math.abs(view.speed) > d.length * player.root.scale.x * 0.28 && now - lastBrakeSound > 1800) {
    lastBrakeSound = now;
    audio.oneShot(player.id, 'brake');
  }
  const kmh = Math.abs(view.speed) / 20;
  const mode = hasPath(player) ? (auto ? ' · jalur otomatis' : ' · manual (P = lanjut jalur)') : '';
  // HUD diperbarui ~10x per detik: menulis DOM tiap frame memicu tata letak ulang di atas kanvas.
  if (performance.now() - lastHudWrite > 90) {
    lastHudWrite = performance.now();
    renderHud(view, input, auto, driving, mode);
  }
}

// ---------------------------------------------------------------- rintangan bergerak dan kendaraan hancur
// Actor ber-`hazard` memakai sistem Putar (spin) untuk bergeraknya. Tiap frame kotak bagian yang bergerak diuji terhadap
// kotak setiap kendaraan; bila bertemu, kendaraan pecah: tiap keping terlempar menjauhi bahaya, jatuh, memantul, lalu diam.
// Backspace memulihkan kendaraan di titik awal Main.
const hazSound = new HazardSound(audio);
const shat = new Map();            // id kendaraan -> { items }
const hazState = new Map();        // id bahaya -> { t, sign }
const _hb = new THREE.Box3();
const _hn = new THREE.Box3();
const _hc = new THREE.Vector3();
const _hs = new THREE.Vector3();
const _hq = new THREE.Quaternion();

function hazardGain(h) {
  h.root.getWorldPosition(_hc);
  const d = camera.position.distanceTo(_hc);
  return Math.max(0, 1 - d / 3200) ** 2;
}

function boxHitsVehicle(box, v) {
  const o = obbOf(v);
  const s = v.root.scale.x;
  const y0 = v.root.position.y;
  if (box.max.y < y0 || box.min.y > y0 + v.size.y * s) return false;
  const bcx = (box.min.x + box.max.x) / 2; const bcz = (box.min.z + box.max.z) / 2;
  const bhx = (box.max.x - box.min.x) / 2; const bhz = (box.max.z - box.min.z) / 2;
  const dx = o.cx - bcx; const dz = o.cz - bcz;
  const axes = [[1, 0], [0, 1], [o.ux, o.uz], [o.vx, o.vz]];
  return axes.every(([nx, nz]) => {
    const rb = bhx * Math.abs(nx) + bhz * Math.abs(nz);
    const ro = o.hx * Math.abs(nx * o.ux + nz * o.uz) + o.hz * Math.abs(nx * o.vx + nz * o.vz);
    return Math.abs(dx * nx + dz * nz) <= rb + ro;
  });
}

function updateHazards(dt) {
  actors.forEach((h) => {
    if (!h.hazard || !h.spinRig) return;
    const rig = h.spinRig;
    _hb.makeEmpty();
    spinNodesOf(rig).forEach((n) => { _hn.setFromObject(n); _hb.union(_hn); });
    if (_hb.isEmpty()) return;
    let st = hazState.get(h.id);
    if (!st) { st = { t: 0, sign: 0 }; hazState.set(h.id, st); }
    st.t += dt;
    if (h.hazard.sound && hazSound.ok) {
      const g = hazardGain(h);
      if (g > 0.02) {
        if (h.hazard.kind === 'axe') {
          // Ayun: tiap melewati titik terendah; berputar penuh: tiap setengah putaran (kapak melewati bawah atau atas).
          const mark = rig.swing ? Math.sign(rig.theta) : Math.floor(rig.theta / Math.PI);
          if (st.sign !== undefined && st.sign !== 0 && mark && mark !== st.sign) hazSound.axeHit(g);
          if (mark || !rig.swing) st.sign = mark;
        } else if (h.hazard.kind === 'gear' && st.t > 0.13) { st.t = 0; hazSound.saw(g); }
        else if (h.hazard.kind === 'grinder' && st.t > 0.26) { st.t = 0; hazSound.grind(g); }
      }
    }
    if (!h.hazard.kill) return;
    // Tiap keping yang bergerak diuji sendiri-sendiri (kotak gabungan bagian yang berputar terlalu besar dan salah kena).
    const shrink = h.hazard.kind === 'gear' ? 0.18 : 0.1;
    const nodes = spinNodesOf(rig);
    for (const v of vehicles()) {
      if ((v.motion && v.motion !== 'person') || v.seat || wrecked.has(v.id) || v === h) continue;
      for (const n of nodes) {
        _hn.setFromObject(n);
        _hn.getSize(_hs);
        _hn.min.addScaledVector(_hs, shrink);
        _hn.max.addScaledVector(_hs, -shrink);
        if (boxHitsVehicle(_hn, v)) {
          // Titik tabrak = titik kotak bagian bahaya yang terdekat dari pusat kendaraan.
          const o = obbOf(v);
          _hc.set(o.cx, v.root.position.y + (v.size.y * v.root.scale.x) / 2, o.cz).clamp(_hn.min, _hn.max);
          damageVehicle(v, _hc, h.hazard.kind === 'grinder' || v.motion === 'person');
          break;
        }
      }
    }
  });
}

const ZONE_HELP = {
  color: 'kendaraan yang lewat di antara tiangnya berganti warna',
  lava: 'kendaraan yang masuk ke lava jadi hitam gosong',
  wash: 'kendaraan yang lewat dibersihkan: warna asli kembali dan kerusakan diperbaiki',
  deco: 'dekorasi (gerbang, lampu yang berpendar)',
  meteor: 'meteor jatuh berulang tepat di tengah cincin ini saat Main; kendaraan di dekatnya rusak',
};
const wrecked = new Set();         // kendaraan yang hancur total (tidak bisa jalan lagi sampai dipulihkan)
const HIT_COOLDOWN = 0.35;         // detik antar benturan pada kendaraan yang sama
const WRECK_FRACTION = 0.5;        // bila segini bagian keping sudah lepas, sisanya ikut runtuh

/** Faktor kecepatan maksimum kendaraan rusak: makin banyak keping lepas, makin lambat. */
function damageFactor(a) {
  const st = shat.get(a.id);
  return st && st.total ? 1 - 0.6 * (st.broken.size / st.total) : 1;
}

function breakPart(st, p, from, center) {
  const dir = new THREE.Vector3(center.x - from.x, 0, center.z - from.z);
  if (dir.lengthSq() < 1) dir.set(Math.random() - 0.5, 0, Math.random() - 0.5);
  dir.normalize();
  const sp = 120 + Math.random() * 480;
  st.broken.add(p);
  st.items.push({
    node: p, pos: p.position.clone(), quat: p.quaternion.clone(),
    inv: p.parent.matrixWorld.clone().invert(), wp: p.getWorldPosition(new THREE.Vector3()), off: new THREE.Vector3(),
    vel: new THREE.Vector3(dir.x * sp, 250 + Math.random() * 650, dir.z * sp),
    axis: new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize(),
    w: (Math.random() * 2 - 1) * 11, floor: center.floorY, rest: false,
  });
}

/**
 * Benturan dengan bahaya di titik `from`: keping di dekat titik itu lepas dan terlempar (radius makin besar bila makin cepat),
 * kendaraan berhenti mendadak dan jadi lebih lambat. Bila `all` (penggiling) atau kerusakan melewati WRECK_FRACTION,
 * seluruh kendaraan runtuh dan harus dipulihkan dengan Backspace.
 */
function damageVehicle(a, from, all, power = 1) {
  if (wrecked.has(a.id)) return;
  let st = shat.get(a.id);
  if (st && st.cd > 0) return;
  if (!st) {
    const m = playMergeOf.get(a.id);
    if (m) { m.restore(); playMergeOf.delete(a.id); }       // keping harus lepas satu per satu, jadi tidak boleh digabung
    st = { items: [], broken: new Set(), cd: 0, total: a.parts.filter((p) => p.visible).length };
    shat.set(a.id, st);
  }
  st.cd = HIT_COOLDOWN;
  a.root.updateMatrixWorld(true);
  const d = drivers.get(a.id);
  const len = Math.max(a.size.x, a.size.z) * a.root.scale.x;
  const speedFrac = d ? Math.min(1, Math.abs(d.speed) / Math.max(d.length * a.root.scale.x * 0.7, 1)) : 0;
  let radius = len * (0.16 + 0.3 * speedFrac) * power;
  const box = new THREE.Box3();
  const cands = [];
  a.parts.forEach((p) => {
    if (!p.visible || st.broken.has(p)) return;
    box.setFromObject(p);
    if (box.isEmpty()) return;
    const c = box.getCenter(new THREE.Vector3());
    c.floorY = box.min.y;
    cands.push({ p, c, dist: c.distanceTo(from) });
  });
  cands.sort((x, y) => x.dist - y.dist);
  if (cands.length) radius = Math.max(radius, cands[Math.min(cands.length - 1, 5)].dist + 1);   // sedikitnya beberapa keping lepas
  cands.forEach((x) => { if (all || x.dist <= radius) breakPart(st, x.p, from, x.c); });
  const total = all || st.broken.size / Math.max(1, st.total) >= WRECK_FRACTION;
  if (total) {
    cands.forEach((x) => { if (!st.broken.has(x.p)) breakPart(st, x.p, from, x.c); });
    wrecked.add(a.id);
    if (d) d.speed = 0;
    runners.delete(a.id);
  } else if (d) d.speed *= -0.15;                              // terpental sedikit ke belakang
  if (hazSound.ok) hazSound.crash(Math.max(0.4, hazardGain(a)) * (total ? 1 : 0.7));
  const pct = Math.round((100 * st.broken.size) / Math.max(1, st.total));
  if (total) {
    setInfo(`${a.name} hancur total! Tekan Backspace untuk memulihkannya.`);
    toast(`${a.name} hancur total!`, 'Pulihkan (Backspace)', respawnAll);
  } else {
    setInfo(`${a.name} rusak (${pct}% keping lepas). Makin parah bila terus menabrak; Backspace memulihkan.`);
  }
  renderer.shadowMap.needsUpdate = true;
}

function stepShatter(dt) {
  shat.forEach((s, id) => {
    if (!actors.has(id)) { shat.delete(id); wrecked.delete(id); return; }
    if (s.cd > 0) s.cd -= dt;
    s.items.forEach((it) => {
      if (it.rest) return;
      it.vel.y -= 1800 * dt;
      it.off.addScaledVector(it.vel, dt);
      if (it.off.y + it.floor <= 0) {
        it.off.y = -it.floor;
        if (Math.abs(it.vel.y) > 140) { it.vel.y *= -0.3; it.vel.x *= 0.6; it.vel.z *= 0.6; it.w *= 0.6; } else { it.rest = true; return; }
      }
      _hq.setFromAxisAngle(it.axis, it.w * dt);
      it.node.quaternion.premultiply(_hq);
      it.node.position.copy(it.wp).add(it.off).applyMatrix4(it.inv);
    });
  });
}

function unshatter(a) {
  const s = shat.get(a.id);
  if (!s) return;
  s.items.forEach((it) => { it.node.position.copy(it.pos); it.node.quaternion.copy(it.quat); });
  shat.delete(a.id);
}
function unshatterAll() {
  [...shat.keys()].forEach((id) => { const a = actors.get(id); if (a) unshatter(a); });
  shat.clear();
  wrecked.clear();
  hazState.clear();
}
function respawnAll() {
  if (!shat.size) return;
  [...shat.keys()].forEach((id) => {
    const a = actors.get(id);
    if (!a) { shat.delete(id); wrecked.delete(id); return; }
    unshatter(a);
    wrecked.delete(id);
    const st = playSnap && playSnap.actors.find((x) => x.id === id);
    if (st) { a.root.position.set(st.x, st.y, st.z); a.root.rotation.y = st.yaw; a.root.rotation.x = 0; a.root.rotation.z = 0; }
    drivers.delete(id);
    runners.delete(id);
    everRan.delete(id);
    if (hasPath(a)) playStarts.set(id, { x: a.root.position.x, z: a.root.position.z });
  });
  $('toast').style.display = 'none';
  renderer.shadowMap.needsUpdate = true;
  setInfo('Kendaraan dipulihkan di titik awal.');
}

// ---------------------------------------------------------------- rekaman aksi (take)
// Tombol Rekam aksi (T): gerakan actor yang sedang kamu setir dicatat 30x per detik sebagai trek. Actor lain yang sudah
// punya trek diputar ulang sambil kamu merekam (rekam berlapis), jadi satu orang bisa menyutradarai banyak kendaraan satu
// per satu. Putar adegan (Y) memutar semua trek bersamaan dari awal. Trek disimpan di file scene.
const take = { mode: 'idle', t: 0, last: -1, duration: 0, rec: new Set(), labelSec: -1 };
const _tp = { x: 0, y: 0, z: 0, r: 0 };
const _tf = new THREE.Vector3();

function driverOfActor(a) {
  let d = drivers.get(a.id);
  if (!d) { d = a.motion === 'person' ? createWalker(a) : ((a.motion === 'boat' || a.motion === 'plane') ? createCraft(a) : createDriver(a)); drivers.set(a.id, d); }
  return d;
}
const tracked = () => [...actors.values()].filter((a) => a.track && a.track.t.length > 1);
function takeDuration() { return tracked().reduce((m, a) => Math.max(m, trackEnd(a.track)), 0); }
/** Actor yang gerakannya diputar dari trek (bukan disetir atau dijalankan jalur). */
function isPuppet(a) {
  if (!a || !a.track || take.mode === 'idle') return false;
  return take.mode === 'play' || a !== player;
}

/** Semua actor kembali ke tata letak saat Main dimulai, supaya tiap pengambilan berawal dari titik yang sama. */
function resetToStart() {
  respawnAll();
  actors.forEach((a) => {
    wrecked.delete(a.id);
    const st = playSnap && playSnap.actors.find((x) => x.id === a.id);
    if (st) { a.root.position.set(st.x, st.y, st.z); a.root.rotation.set(0, st.yaw, 0); }
    drivers.delete(a.id);
    runners.delete(a.id);
    everRan.delete(a.id);
    manual.delete(a.id);
    npcStates.delete(a.id);
    if (hasPath(a)) playStarts.set(a.id, { x: a.root.position.x, z: a.root.position.z });
  });
  resetRocket();
  renderer.shadowMap.needsUpdate = true;
}

function syncTakeBtns() {
  const rb = $('takeRecBtn');
  const pb = $('takePlayBtn');
  const cb = $('takeClearBtn');
  if (!rb) return;
  rb.classList.toggle('on', take.mode === 'rec');
  pb.classList.toggle('on', take.mode === 'play');
  const mm = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  rb.lastChild.textContent = take.mode === 'rec' ? `Hentikan aksi ${mm(take.t)}` : 'Rekam aksi';
  pb.lastChild.textContent = take.mode === 'play' ? `Hentikan ${mm(take.t)} / ${mm(take.duration)}` : 'Putar adegan';
  const has = tracked().length > 0;
  pb.style.display = has || take.mode === 'play' ? '' : 'none';
  cb.style.display = has && take.mode === 'idle' ? '' : 'none';
}

function startTakeRec() {
  if (!playing || paused || !player || take.mode === 'rec') return;
  if (take.mode === 'play') stopTake();
  resetToStart();
  Object.assign(take, { mode: 'rec', t: 0, last: -1, rec: new Set(), labelSec: -1 });
  take.duration = takeDuration();
  syncTakeBtns();
  const others = tracked().length;
  toast(others ? `Merekam aksi ${player.name} sambil memutar ${others} rekaman lain. Tekan T untuk berhenti. 1-9 mengganti actor yang kamu setir.` : `Merekam aksi ${player.name}. Tekan T untuk berhenti. 1-9 mengganti actor yang kamu setir.`);
}

function startTakePlay() {
  if (!playing || paused || take.mode === 'play') return;
  if (take.mode === 'rec') stopTake();
  if (!tracked().length) { setInfo('Belum ada rekaman aksi. Tekan T untuk merekam.'); return; }
  resetToStart();
  Object.assign(take, { mode: 'play', t: 0, last: -1, labelSec: -1 });
  take.duration = takeDuration();
  syncTakeBtns();
  toast('Memutar adegan. Tekan Y untuk berhenti.');
}

function stopTake(msg = null) {
  if (take.mode === 'idle') return;
  const wasRec = take.mode === 'rec';
  const n = take.rec.size;
  const secs = take.t;
  take.mode = 'idle';
  take.rec = new Set();
  $('toast').style.display = 'none';
  syncTakeBtns();
  if (wasRec) setInfo(`Aksi tersimpan: ${secs.toFixed(1)} detik, ${n} actor direkam. Tekan Y untuk memutar adegan, T untuk merekam actor lain.`);
  else if (msg) setInfo(msg);
}

function clearTakes() {
  const list = tracked();
  if (!list.length) return;
  if (!window.confirm(`Hapus rekaman aksi ${list.length} actor?`)) return;
  list.forEach((a) => { a.track = null; });
  syncTakeBtns();
  setInfo('Rekaman aksi dihapus.');
}

function applyPuppet(a, dt) {
  if (!sampleTrack(a.track, take.t, _tp)) return;
  const root = a.root;
  const px = root.position.x;
  const pz = root.position.z;
  const pr = root.rotation.y;
  root.position.set(_tp.x, _tp.y, _tp.z);
  root.rotation.y = _tp.r;
  const dx = _tp.x - px;
  const dz = _tp.z - pz;
  const dist = Math.hypot(dx, dz);
  worldForward(a, _tf);
  const sign = dx * _tf.x + dz * _tf.z >= 0 ? 1 : -1;
  const speed = dt > 0 && dist < 400 ? (sign * dist) / dt : 0;
  driverOfActor(a).speed = speed;
  if (a.motion === 'person') { if (a.rig) animateRig(a, a.rig, speed, _tp.y > 1, dt); return; }
  if (!a.motion && a.kind === 'vehicle' && dist < 400) {
    const dyaw = Math.atan2(Math.sin(_tp.r - pr), Math.cos(_tp.r - pr));
    const steer = THREE.MathUtils.clamp((dyaw / Math.max(dt, 1e-3)) * 0.12 * sign, -0.5, 0.5);
    rollWheels(a.vehicle, (sign * dist) / (root.scale.x || 1), steer);
  }
}

function stepTake(dt) {
  if (take.mode === 'idle') return;
  take.t += dt;
  if (take.mode === 'rec') {
    if (player && !wrecked.has(player.id) && take.t - take.last >= 1 / TAKE_HZ) {
      take.last = take.t;
      if (!take.rec.has(player.id)) { take.rec.add(player.id); player.track = newTrack(); }
      const p = player.root.position;
      pushSample(player.track, take.t, p.x, p.y, p.z, player.root.rotation.y);
    }
  } else if (take.t >= take.duration + 0.3) {
    stopTake('Adegan selesai.');
    return;
  }
  actors.forEach((a) => { if (isPuppet(a) && !wrecked.has(a.id) && !a.seat) applyPuppet(a, dt); });
  const sec = Math.floor(take.t);
  if (sec !== take.labelSec) { take.labelSec = sec; syncTakeBtns(); }
}

$('takeRecBtn').addEventListener('click', () => { if (take.mode === 'rec') stopTake(); else startTakeRec(); $('takeRecBtn').blur(); });
$('takePlayBtn').addEventListener('click', () => { if (take.mode === 'play') stopTake('Adegan dihentikan.'); else startTakePlay(); $('takePlayBtn').blur(); });
$('takeClearBtn').addEventListener('click', () => { clearTakes(); $('takeClearBtn').blur(); });

// ---------------------------------------------------------------- zona: gerbang warna, lava, cuci mobil, meteor
// Gerbang warna / lava / cuci mobil menguji kotak pemicunya terhadap tiap kendaraan; saat kendaraan baru masuk, warnanya
// diganti (gerbang), dihitamkan (lava), atau dikembalikan dan diperbaiki (cuci). Meteor jatuh berulang di titik target.
const fx = new RainbowSmoke(scene);
const zoneInside = new Set();
const meteors = new Map();         // id penanda -> { phase, wait, t, dur, from, to, mesh }

function recolorVehicle(a, hex) {
  const m = playMergeOf.get(a.id);
  if (m) { m.restore(); playMergeOf.delete(a.id); }       // mesh yang digabung tidak bisa diwarnai ulang
  applyColor(a, hex);
  renderer.shadowMap.needsUpdate = true;
}

function zoneObb(z) {
  const s = z.root.scale.x; const th = z.root.rotation.y;
  const c = Math.cos(th); const sn = Math.sin(th);
  return { cx: z.root.position.x, cz: z.root.position.z, ux: c, uz: -sn, vx: sn, vz: c, hx: z.zone.trigger.hx * s, hz: z.zone.trigger.hz * s };
}

const _fxAt = new THREE.Vector3();
const _fxDir = new THREE.Vector3();
function burst(at, n, mode, color, speed = 300, spread = 14, lift = 220) {
  for (let i = 0; i < n; i += 1) {
    const a = Math.random() * Math.PI * 2;
    _fxDir.set(Math.cos(a), 0, Math.sin(a));
    fx.emit(at, _fxDir, 1, speed * (0.3 + Math.random()), spread, mode, color, lift);
  }
}

function zoneEnter(z, v) {
  const o = obbOf(v);
  _fxAt.set(o.cx, v.root.position.y + (v.size.y * v.root.scale.x) / 2, o.cz);
  const g = Math.max(0.5, hazardGain(z));
  const kind = z.zone.kind;
  if (kind === 'color') {
    if (v.color === z.zone.color) return;
    recolorVehicle(v, z.zone.color);
    burst(_fxAt, 70, 'color', new THREE.Color(z.zone.color), 260, 16, 260);
    if (hazSound.ok) hazSound.ding(g);
    setInfo(`${v.name} berganti warna.`);
  } else if (kind === 'lava') {
    if (v.color === z.zone.color) return;
    recolorVehicle(v, z.zone.color);
    burst(_fxAt, 60, 'fire', null, 260, 18, 420);
    burst(_fxAt, 40, 'smoke', null, 140, 22, 300);
    if (hazSound.ok) hazSound.sizzle(g);
    setInfo(`${v.name} hangus terkena lava!`);
  } else if (kind === 'wash') {
    const dirty = v.color || shat.has(v.id);
    if (shat.has(v.id) && !wrecked.has(v.id)) unshatter(v);   // kerusakan sebagian diperbaiki; yang hancur total tetap Backspace
    if (v.color) recolorVehicle(v, null);
    burst(_fxAt, 80, 'foam', null, 260, 16, 300);
    if (hazSound.ok) hazSound.splash(g);
    setInfo(dirty ? `${v.name} dicuci: bersih seperti semula.` : `${v.name} sudah bersih.`);
  }
}

function updateZones() {
  actors.forEach((z) => {
    if (!z.zone || !['color', 'lava', 'wash'].includes(z.zone.kind)) return;
    const zo = zoneObb(z);
    vehicles().forEach((v) => {
      if ((v.motion && v.motion !== 'person') || v.seat || wrecked.has(v.id) || v === z) return;
      const key = `${v.id}|${z.id}`;
      if (overlap(obbOf(v), zo)) {
        if (!zoneInside.has(key)) { zoneInside.add(key); zoneEnter(z, v); }
      } else zoneInside.delete(key);
    });
  });
}

const rnd = (a, b) => a + Math.random() * (b - a);
function meteorMesh(size) {
  const g = new THREE.Group();
  const rock = new THREE.Mesh(new THREE.IcosahedronGeometry(1, 1), new THREE.MeshStandardMaterial({ color: 0x2b1e18, emissive: 0xff5a14, emissiveIntensity: 1.3, roughness: 0.9, flatShading: true }));
  rock.castShadow = true;
  g.add(rock);
  const glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, color: 0xff7a22, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
  glow.scale.setScalar(5);
  g.add(glow);
  g.scale.setScalar(size);
  g.visible = false;
  scene.add(g);
  return g;
}

function meteorImpact(m, at) {
  const z = m.zone;
  at.y = 20;
  burst(at, 160, 'fire', null, 650, z.size * 0.5, 650);
  burst(at, 70, 'smoke', null, 260, z.size * 0.6, 500);
  const gain = Math.max(0.5, hazardGain(m));
  if (hazSound.ok) { hazSound.boom(gain); hazSound.crash(gain * 0.6); }
  // Kendaraan atau orang di dekat titik jatuh ikut rusak (jarak dari pusat kotaknya; makin dekat makin parah).
  vehicles().forEach((v) => {
    if ((v.motion && v.motion !== 'person') || v.seat || wrecked.has(v.id)) return;
    const o = obbOf(v);
    const d = Math.hypot(o.cx - at.x, o.cz - at.z);
    if (d > z.radius + Math.min(o.hx, o.hz)) return;
    damageVehicle(v, new THREE.Vector3(at.x, Math.min(at.y, v.size.y * v.root.scale.x), at.z), v.motion === 'person', 2.2 - Math.min(1, d / Math.max(1, z.radius)));
  });
  setInfo(`Meteor menghantam ${m.name}!`);
}

function updateMeteors(dt) {
  actors.forEach((m) => {
    if (!m.zone || m.zone.kind !== 'meteor') return;
    let st = meteors.get(m.id);
    if (!st) { st = { phase: 'wait', wait: rnd(1, 3), t: 0, dur: 1.4, from: new THREE.Vector3(), to: new THREE.Vector3(), mesh: null, burn: 0 }; meteors.set(m.id, st); }
    const z = m.zone;
    const target = new THREE.Vector3(m.root.position.x, 0, m.root.position.z);
    if (st.burn > 0) {
      st.burn -= dt;
      if (Math.random() < dt * 30) {
        _fxAt.set(target.x + rnd(-1, 1) * z.size * 1.6, 12, target.z + rnd(-1, 1) * z.size * 1.6);
        fx.emit(_fxAt, _fxDir.set(0, 0, 0), 1, 0, z.size * 0.35, Math.random() < 0.6 ? 'fire' : 'smoke', null, 220);
      }
    }
    if (st.phase === 'wait') {
      st.wait -= dt;
      if (st.wait > 0) return;
      const a = Math.random() * Math.PI * 2;
      st.from.set(target.x + Math.cos(a) * 750, 1300, target.z + Math.sin(a) * 750);
      st.to.copy(target); st.to.y = z.size * 0.4;
      st.t = 0; st.dur = 1.3; st.phase = 'fall';
      if (!st.mesh) st.mesh = meteorMesh(z.size);
      st.mesh.scale.setScalar(z.size);
      st.mesh.visible = true;
      if (hazSound.ok) hazSound.whistle(hazardGain(m));
      return;
    }
    st.t += dt;
    const p = Math.min(1, st.t / st.dur);
    const e = p * p * (0.4 + 0.6 * p);
    st.mesh.position.lerpVectors(st.from, st.to, e);
    st.mesh.rotation.x += dt * 4; st.mesh.rotation.z += dt * 3;
    _fxDir.copy(st.from).sub(st.to).normalize();
    fx.emit(st.mesh.position, _fxDir, 4, 220, z.size * 0.45, 'fire', null, 80);
    fx.emit(st.mesh.position, _fxDir, 2, 140, z.size * 0.6, 'smoke', null, 60);
    if (p >= 1) {
      st.mesh.visible = false;
      st.phase = 'wait';
      st.wait = z.interval * rnd(0.8, 1.2);
      st.burn = 3;
      meteorImpact(m, target.clone());
    }
  });
}

function resetZones() {
  zoneInside.clear();
  meteors.forEach((st) => { if (st.mesh) st.mesh.visible = false; });
  meteors.clear();
  fx.clear();
}

// ---------------------------------------------------------------- terbang (orang)
// X menyalakan/mematikan mode terbang untuk orang yang dipegang: seperti jetpack yang tidak terlihat. Saat mati, orang jatuh
// kembali ke tanah atau atap.
function toggleFly() {
  if (!playing || paused || !player || player.motion !== 'person' || wrecked.has(player.id)) return;
  const d = drivers.get(player.id);
  if (!d) return;
  d.flying = !d.flying;
  if (d.flying) { d.grounded = false; d.vy = Math.max(d.vy || 0, 160); setInfo('Jetpack menyala: mouse mengarahkan, W maju, S mundur, A/D belok, Spasi/E naik, Q turun (di tanah = mati), Shift ngebut, X mematikan.'); }
  else setInfo('Terbang dimatikan, orang turun.');
}

// ---------------------------------------------------------------- roket pelangi
// G menyalakan roket 3 detik pada kendaraan yang sedang disetir: dorongan maju besar (lihat ROCKET di drive.js) dan asap
// pelangi dari dua knalpot. Setelah padam ada jeda sebelum bisa dipakai lagi.
const ROCKET_TIME = 3;
const ROCKET_COOLDOWN = 6;
const rainbow = new RainbowSmoke(scene);
let rocket = null;                 // { id, left, cool, acc }
const _rp = new THREE.Vector3();
const _rf = new THREE.Vector3();
function resetRocket() { rocket = null; rainbow.clear(); }
function fireRocket() {
  if (!playing || paused || !player || player.kind !== 'vehicle' || player.motion || wrecked.has(player.id)) return;
  if (rocket && (rocket.left > 0 || rocket.cool > 0)) {
    if (rocket.left <= 0) setInfo(`Roket belum siap, tunggu ${Math.ceil(rocket.cool)} dtk lagi.`);
    return;
  }
  rocket = { id: player.id, left: ROCKET_TIME, cool: ROCKET_TIME + ROCKET_COOLDOWN, acc: 0 };
  if (hazSound.ok) hazSound.rocket(1);
  setInfo('Roket pelangi menyala!');
}
function updateRocket(dt, input, d) {
  if (rocket) {
    rocket.cool -= dt;
    if (rocket.left > 0) rocket.left -= dt;
    if (rocket.cool <= -1) rocket = null;
  }
  if (rocket && input.rocket && rocket.left > 0) {
    const v = player.vehicle;
    const f = v.forwardVec;
    if (f && v.modelSize) {
      const alongX = Math.abs(f.x) > Math.abs(f.z);
      const half = (alongX ? v.modelSize.x : v.modelSize.z) / 2;
      const width = alongX ? v.modelSize.z : v.modelSize.x;
      const lat = new THREE.Vector3(-f.z, 0, f.x);
      worldForward(player, _rf);
      rocket.acc += dt * 150;
      const n = Math.floor(rocket.acc);
      rocket.acc -= n;
      const speed = 160 + Math.abs(d.speed) * 0.25;
      [-1, 1].forEach((side) => {
        _rp.copy(v.modelCentre).addScaledVector(f, -half * 1.02).addScaledVector(lat, side * width * 0.28);
        _rp.y = v.modelSize.y * 0.22;
        _rp.add(player.model.position);
        player.root.localToWorld(_rp);
        rainbow.emit(_rp, _rf.clone().multiplyScalar(-1), Math.ceil(n / 2), speed, Math.max(10, width * 0.05 * player.root.scale.x));
      });
    }
  }
  rainbow.update(dt, camera, renderer);
}

// ---------------------------------------------------------------- rekam jalur dengan menyetir (R6)
// J mulai/berhenti merekam: poros belakang kendaraan dicuplik tiap ~80 LDU. Saat kembali ke Bangun, titik-titik itu
// menjadi jalur kendaraan dan kendaraan dikembalikan ke titik awal rekaman (kurva selalu berawal dari posisi actor).
const REC_STEP = 80;
let pathRec = null;               // { actor, start:{x,z,yaw}, pts:[[x,z]] }
const pendingPath = new Map();    // id actor -> { start, pts }

function syncPathRecBtn() {
  const b = $('pathRecBtn');
  b.classList.toggle('on', !!pathRec);
  b.lastChild.textContent = pathRec ? 'Hentikan jalur' : 'Rekam jalur';
}
function togglePathRec() {
  togglePathRecCore();
  syncPathRecBtn();
}
function togglePathRecCore() {
  if (pathRec) { stopPathRec(); return; }
  if (!player || player.kind !== 'vehicle') return;
  if (hasPath(player)) manual.add(player.id);       // jalur lama tidak boleh menyetir kendaraan selama merekam
  const p = player.root.position;
  pathRec = { actor: player, start: { x: p.x, z: p.z, yaw: player.root.rotation.y }, pts: [], moveT: 0, moveSum: 0 };
  pendingPath.delete(player.id);
  toast('Merekam jalur: setir sampai selesai, lalu tekan J lagi.');
}

function samplePathRec(dt) {
  if (!pathRec || player !== pathRec.actor) return;
  const drv = drivers.get(player.id);
  if (drv && Math.abs(drv.speed) > 20) { pathRec.moveT += dt; pathRec.moveSum += Math.abs(drv.speed) * dt; }
  const p = player.root.position;
  const last = pathRec.pts.length ? pathRec.pts[pathRec.pts.length - 1] : [pathRec.start.x, pathRec.start.z];
  if (Math.hypot(p.x - last[0], p.z - last[1]) >= REC_STEP) pathRec.pts.push([Math.round(p.x), Math.round(p.z)]);
}

function stopPathRec() {
  const r = pathRec;
  setTimeout(syncPathRecBtn, 0);
  pathRec = null;
  if (!r) return;
  const p = r.actor.root.position;
  const last = r.pts.length ? r.pts[r.pts.length - 1] : [r.start.x, r.start.z];
  if (Math.hypot(p.x - last[0], p.z - last[1]) > 10) r.pts.push([Math.round(p.x), Math.round(p.z)]);
  if (r.pts.length < 2) { toast('Jalur terlalu pendek, tidak disimpan. Setir lebih jauh sebelum menekan J.'); return; }
  pendingPath.set(r.actor.id, { start: r.start, pts: r.pts, avg: r.moveT > 0.5 ? r.moveSum / r.moveT : 0 });
  toast(`Jalur direkam: ${r.pts.length} titik. Tekan Esc lalu Kembali ke Bangun (atau Enter) untuk memasangnya.`);
}

function applyPendingPaths() {
  const names = [];
  pendingPath.forEach(({ start, pts, avg }, id) => {
    const a = actors.get(id);
    if (!a) return;
    if (!names.length) pushUndo();
    const endGap = Math.hypot(pts[pts.length - 1][0] - start.x, pts[pts.length - 1][1] - start.z);
    const old = a.path || { ...PATH_DEFAULTS, speed: defaultPathSpeed(a) };
    a.root.position.x = start.x;
    a.root.position.z = start.z;
    a.root.rotation.y = start.yaw;
    // Kecepatan jalur = rata-rata kecepatan saat bergerak (pelari melambat di tikungan, jadi dinaikkan sedikit).
    const speed = avg ? Math.max(3, Math.round((avg * 1.15) / 20)) : old.speed;
    a.path = { ...old, mode: pts.length >= 4 && endGap < 300 ? 'loop' : 'once', points: pts, speed };
    names.push(a.name);
  });
  pendingPath.clear();
  if (names.length) renderProps();
  return names.join(', ');
}

const _flyF = new THREE.Vector3();
const _flyUp = new THREE.Vector3(0, 1, 0);
let lastSpaceAt = 0;
function playKey(e, down) {
  const k = e.key === ' ' ? 'space' : e.key.toLowerCase();
  if (down && !e.repeat) {
    if (k === 'escape') {
      e.preventDefault();
      // Saat merekam, Esc menghentikan rekaman lebih dulu; selain itu membuka/menutup menu jeda.
      if (recorder.active || recCounting) { stopRecording(); return; }
      setPaused(!paused);
      return;
    }
    if (paused) return;                 // menu jeda terbuka: tombol lain diabaikan (Enter menekan tombol terfokus)
    if (k === 'enter') { exitPlay(true); e.preventDefault(); return; }
    if (k === 'tab') { e.preventDefault(); exitPlay(true); return; }      // Tab: kembali ke Bangun dengan posisi sekarang
    if (k === '[' || k === ']') {
      const list = drivable();
      switchPlayer(list[(list.indexOf(player) + (k === '[' ? -1 : 1) + list.length) % list.length]);
      return;
    }
    if (/^[1-9]$/.test(k)) { switchPlayer(drivable()[Number(k) - 1]); return; }
    if (k === 'b') { showColliders = !showColliders; return; }
    if (k === 'p') { manual.delete(player.id); return; }
    if (k === 'j') { togglePathRec(); return; }
    if (k === 't') { if (take.mode === 'rec') stopTake(); else startTakeRec(); return; }
    if (k === 'y') { if (take.mode === 'play') stopTake('Adegan dihentikan.'); else startTakePlay(); return; }
    if (k === 'f') { toggleSeat(); return; }
    if (k === 'r') { toggleRecording(); return; }
    if (k === 'g') { fireRocket(); return; }
    if (k === 'x') { toggleFly(); return; }
    if (k === 'space' && player && player.motion === 'person') {
      // Spasi dua kali cepat (lompat lalu Spasi lagi di udara) menyalakan jetpack, seperti di GTA San Andreas.
      const now = performance.now();
      const dd = drivers.get(player.id);
      if (dd && !dd.flying && now - lastSpaceAt < 450) toggleFly();
      lastSpaceAt = now;
    }
    if (k === 'backspace') { e.preventDefault(); respawnAll(); return; }
    if (k === 'l') { if (player && player.kind === 'vehicle' && !player.motion) { const dark = look.light !== undefined && look.light <= 0.5; const on = player.lights === 'on' || (player.lights !== 'off' && dark); player.lights = on ? 'off' : 'on'; setInfo(`Lampu ${player.name} ${on ? 'dimatikan' : 'dinyalakan'}.`); } return; }
    if (k === 'h') { audio.oneShot(player.id, 'horn'); return; }
    if (k === 'm') { audio.muted = !audio.muted; return; }
    if (k === 'v') { showPathsPlay = !showPathsPlay; return; }
    if (k === 'c') { e.preventDefault(); rig.cycle(cameras, e.shiftKey ? -1 : 1); return; }
    if (k === '+' || k === '=') speedMul = Math.min(3, speedMul * 1.25);
    if (k === '-' || k === '_') speedMul = Math.max(0.25, speedMul / 1.25);
  }
  if (['w', 'a', 's', 'd', 'q', 'e', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'space', 'shift'].includes(k)) {
    e.preventDefault();
    if (down) keys.add(k); else keys.delete(k);
  }
}

// ---------------------------------------------------------------- wizard "Atur kendaraan" (R3)
// Tiga langkah: (1) klik hidung mobil = arah depan, (2) klik roda untuk mengganti perannya, (3) mobil berjalan
// sendiri sebentar dengan kamera di belakang supaya terlihat benar atau salah. Menggantikan pilihan +X/-X.
const OPPOSITE = { '+x': '-x', '-x': '+x', '+z': '-z', '-z': '+z' };
const wizEl = $('wizard');
const wizMarker = new THREE.Mesh(new THREE.SphereGeometry(1, 14, 10), new THREE.MeshBasicMaterial({ color: 0xffc83d, depthTest: false }));
wizMarker.renderOrder = 20;
wizMarker.visible = false;
scene.add(wizMarker);
const WIZ_TEXT = {
  1: 'Arahkan kursor ke hidung mobil lalu klik. Panah kuning akan menunjukkan arah maju, dan roda di dekatnya otomatis menjadi roda depan. Putar kamera dulu bila hidungnya tidak terlihat.',
  2: 'Roda depan (berbelok) berlabel oranye, roda belakang biru. Klik sebuah roda untuk mengganti: Depan, lalu Belakang, lalu Bukan roda. Klik bagian lain yang bulat untuk menjadikannya roda.',
  3: 'Mobil berjalan sendiri sebentar. Pastikan hidungnya menghadap ke depan dan roda depan berbelok. Kalau terbalik, tekan Balik arah.',
};

function vehicleSummary(a) {
  const w = a.vehicle.wheels;
  return `Depan: ikuti panah kuning · ${w.length} roda · ${w.filter((x) => x.steers).length} berbelok`;
}

function forwardKey(a) {
  const f = a.vehicle.forwardVec;
  return Math.abs(f.x) > Math.abs(f.z) ? (f.x >= 0 ? '+x' : '-x') : (f.z >= 0 ? '+z' : '-z');
}

function applyForward(a, choice) {
  stopWizardTest();
  clearHelpers(a);
  setForward(a, a.parts, choice);
  setPivot(a, a.vehicle.defaultPivot, true);   // poros belakang bergantung pada mana yang depan
  buildHelpers(a);
}

function wizardHit(e) {
  const r = renderer.domElement.getBoundingClientRect();
  ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  return raycaster.intersectObject(wizard.actor.root, true).find((h) => meshPart.has(h.object) && isShown(h.object)) || null;
}

// Sumbu depan = sumbu terpanjang mobil (mobil lebih panjang daripada lebar), tandanya dari sisi mana yang diklik
// terhadap pusat. Klik pada sisi samping dekat ujung tetap dihitung sebagai ujung itu. Bila bentuknya hampir
// persegi, dipakai sumbu yang paling jauh dari pusat (dinormalkan terhadap setengah ukuran).
function forwardFromHit(a, hit) {
  const p = a.model.worldToLocal(hit.point.clone());
  const c = a.vehicle.modelCentre;
  const s = a.vehicle.modelSize;
  const dx = p.x - c.x;
  const dz = p.z - c.z;
  // Model miring (arah otomatis tidak sejajar sumbu): pakai arah otomatis atau kebalikannya, sesuai sisi yang diklik.
  const fv = a.vehicle.forwardVec;
  if (fv && (a.vehicle.forward === 'auto' || a.vehicle.forward === 'auto-r') && Math.min(Math.abs(fv.x), Math.abs(fv.z)) > 0.05) {
    const autoVec = a.vehicle.forward === 'auto-r' ? fv.clone().negate() : fv;
    return dx * autoVec.x + dz * autoVec.z >= 0 ? 'auto' : 'auto-r';
  }
  if (s.x >= s.z * 1.15) return dx >= 0 ? '+x' : '-x';
  if (s.z >= s.x * 1.15) return dz >= 0 ? '+z' : '-z';
  const nx = dx / Math.max(s.x / 2, 1);
  const nz = dz / Math.max(s.z / 2, 1);
  return Math.abs(nx) >= Math.abs(nz) ? (nx >= 0 ? '+x' : '-x') : (nz >= 0 ? '+z' : '-z');
}

// Klik pada roda mengganti perannya: Depan (belok) -> Belakang -> Bukan roda -> Depan. Pelek dan ban yang
// seporos (jarak pusat < 6 LDU) berganti bersama, seperti pengelompokan otomatis.
function cycleWheel(a, idx) {
  const v = a.vehicle;
  const w = v.wheels.find((x) => x.idx === idx);
  let group;
  if (w) {
    group = v.wheels.filter((x) => x.centreWorld.distanceTo(w.centreWorld) < 6).map((x) => x.idx);
  } else {
    // Menjadikan keping sebagai roda: sertakan keping roda lain (pelek/ban) yang seporos dengannya.
    const c = new THREE.Box3().setFromObject(a.parts[idx]).getCenter(new THREE.Vector3());
    group = a.parts.map((p, i) => i).filter((i) => i === idx
      || (isWheelPartNode(a.parts[i]) && new THREE.Box3().setFromObject(a.parts[i]).getCenter(new THREE.Vector3()).distanceTo(c) < 6));
  }
  const cur = w ? (w.steers ? 'steer' : 'rear') : 'none';
  const next = cur === 'none' ? 'steer' : (cur === 'steer' ? 'rear' : 'none');
  const cfg = (v.cfg || []).filter((c) => !group.includes(c.idx));
  if (next !== 'none') group.forEach((i) => cfg.push({ idx: i, steer: next === 'steer' }));
  v.cfg = cfg;
  v.wheels = [];
  refreshVehicle(a);
}

// Roda yang sedang diklik: bagian yang kena sinar, atau roda yang kotaknya memuat titik kena (mis. klik pada
// spakbor/badan di dekat ban tetap dihitung sebagai roda itu).
function wheelAtHit(a, hit) {
  const idx = meshPart.get(hit.object);
  if (a.vehicle.wheels.some((w) => w.idx === idx)) return idx;
  const near = a.vehicle.wheels.find((w) => new THREE.Box3().setFromObject(w.part).expandByScalar(6).containsPoint(hit.point));
  if (near) return near.idx;
  // Roda yang sedang "Bukan roda" tidak ada di daftar roda: cari keping roda menurut katalog di titik itu.
  const cand = a.parts.findIndex((p) => isWheelPartNode(p) && new THREE.Box3().setFromObject(p).expandByScalar(6).containsPoint(hit.point));
  return cand >= 0 ? cand : idx;
}

function wizardClick(e) {
  const hit = wizardHit(e);
  if (!hit || !wizard || wizard.test) return;
  const a = wizard.actor;
  if (wizard.step === 1) applyForward(a, forwardFromHit(a, hit));
  else if (wizard.step === 2) cycleWheel(a, wheelAtHit(a, hit));
  renderWizard();
}

renderer.domElement.addEventListener('pointermove', (e) => {
  if (!wizard || wizard.test || wizard.step === 3 || e.buttons) return;
  const tip = $('wizTip');
  const hit = wizardHit(e);
  if (!hit) { tip.style.display = 'none'; wizMarker.visible = false; return; }
  wizMarker.position.copy(hit.point);
  wizMarker.scale.setScalar(Math.max(3, camera.position.distanceTo(hit.point) * 0.012));
  wizMarker.visible = true;
  const r = viewportEl.getBoundingClientRect();
  tip.style.left = `${e.clientX - r.left + 16}px`;
  tip.style.top = `${e.clientY - r.top + 12}px`;
  tip.textContent = wizard.step === 1 ? 'Klik: ini DEPAN mobil' : 'Klik: ganti peran roda';
  tip.style.display = 'block';
});

// Label "Depan"/"Belakang" mengambang di atas tiap roda (satu per rakitan roda).
const _wc = new THREE.Vector3();
function updateWizardLabels() {
  const box = $('wizLabels');
  const shown = [];
  wizard.actor.vehicle.wheels.forEach((w) => {
    const c = new THREE.Box3().setFromObject(w.part).getCenter(_wc.clone());
    if (shown.some((s) => s.distanceTo(c) < 6)) return;
    shown.push(c);
  });
  while (box.children.length < shown.length) box.appendChild(document.createElement('div'));
  [...box.children].forEach((el, i) => {
    if (i >= shown.length) { el.style.display = 'none'; return; }
    const w = wizard.actor.vehicle.wheels.find((x) => new THREE.Box3().setFromObject(x.part).getCenter(_wc.clone()).distanceTo(shown[i]) < 6);
    const p = shown[i].clone().project(camera);
    const r = viewportEl.getBoundingClientRect();
    el.style.display = p.z < 1 ? 'block' : 'none';
    el.style.left = `${((p.x + 1) / 2) * r.width}px`;
    el.style.top = `${((1 - p.y) / 2) * r.height}px`;
    el.className = `wlabel ${w && w.steers ? 'front' : 'rear'}`;
    el.textContent = w && w.steers ? 'Depan' : 'Belakang';
  });
}

// Tes jalan: maju sebentar dengan roda depan berbelok kiri-kanan, berhenti, kembali ke tempat awal, ulang.
function startWizardTest() {
  const a = wizard.actor;
  stopWizardTest();
  const drv = createDriver(a);
  wizard.test = { t: 0, last: 0, wb: drv.wheelbase, len: drv.length, start: { x: a.root.position.x, z: a.root.position.z, yaw: a.root.rotation.y } };
  orbit.enabled = false;
}
function stopWizardTest() {
  if (!wizard || !wizard.test) return;
  const { start } = wizard.test;
  const a = wizard.actor;
  a.root.position.x = start.x; a.root.position.z = start.z; a.root.rotation.y = start.yaw;
  resetPose(a.vehicle);
  wizard.test = null;
  orbit.enabled = true;
}
const _wf = new THREE.Vector3();
function stepWizardTest(dt) {
  const t = wizard.test;
  const a = wizard.actor;
  const s = a.root.scale.x;
  t.t += dt;
  const ph = t.t % 4.4;
  if (ph < t.last) {          // awal putaran baru: kembali ke posisi awal
    a.root.position.x = t.start.x; a.root.position.z = t.start.z; a.root.rotation.y = t.start.yaw;
    resetPose(a.vehicle);
  }
  t.last = ph;
  const driving = ph < 3.2;
  const speed = driving ? t.len * s * 0.3 : 0;
  const steer = driving ? 0.45 * Math.sin(ph * 2.2) : 0;
  a.root.rotation.y += (speed / (t.wb * s)) * Math.tan(steer) * dt;
  worldForward(a, _wf);
  a.root.position.x += _wf.x * speed * dt;
  a.root.position.z += _wf.z * speed * dt;
  rollWheels(a.vehicle, (speed * dt) / s, steer);
  // kamera mengejar dari belakang
  const o = obbOf(a);
  const span = Math.max(a.size.x, a.size.z) * s;
  const want = new THREE.Vector3(o.cx, 0, o.cz).addScaledVector(_wf, -(span * 1.3 + 140)).setY(a.size.y * s * 1.2 + 70);
  camera.position.lerp(want, 1 - Math.exp(-3 * dt));
  orbit.target.lerp(new THREE.Vector3(o.cx, a.size.y * s * 0.4, o.cz), 1 - Math.exp(-5 * dt));
}

function renderWizard() {
  const w = wizard;
  document.body.classList.toggle('wizard', !!w);
  wizEl.style.display = w ? 'block' : 'none';
  if (!w) return;
  $('wizTitle').textContent = `Atur kendaraan: ${w.actor.name}`;
  [...$('wizSteps').children].forEach((c, i) => {
    c.classList.toggle('on', i + 1 === w.step);
    c.classList.toggle('done', i + 1 < w.step);
  });
  $('wizText').textContent = WIZ_TEXT[w.step];
  $('wizSummary').textContent = vehicleSummary(w.actor);
  $('wizBack').style.display = w.step > 1 ? '' : 'none';
  $('wizFlip').style.display = w.step === 2 ? 'none' : '';
  $('wizRedetect').style.display = w.step === 2 ? '' : 'none';
  $('wizRetest').style.display = w.step === 3 ? '' : 'none';
  $('wizNext').textContent = ['', 'Lanjut: roda ›', 'Lanjut: tes jalan ›', 'Sudah benar'][w.step];
  if (w.step !== 3) { wizMarker.visible = wizMarker.visible && w.step < 3; }
}

function goWizardStep(n) {
  if (!wizard) return;
  stopWizardTest();
  wizard.step = n;
  wizMarker.visible = false;
  $('wizTip').style.display = 'none';
  if (n === 3) startWizardTest();
  renderWizard();
}

function startWizard(a) {
  if (playing || !a || a.kind !== 'vehicle' || a.motion) return;
  brickMode = false; pathMode = false; selPart = null; selPoint = null;
  stopTest();
  if (selectedId !== a.id) select(a.id);
  gizmo.detach();
  pushUndo();                          // satu Ctrl+Z membatalkan seluruh perubahan wizard
  wizard = { actor: a, step: 1, test: null };
  focusSelected();
  renderWizard();
  renderProps();
}

function closeWizard() {
  if (!wizard) return;
  stopWizardTest();
  const a = wizard.actor;
  wizard = null;
  wizMarker.visible = false;
  $('wizTip').style.display = 'none';
  renderWizard();
  if (actors.has(a.id) && selectedId === a.id && !brickMode && !pathMode) gizmo.attach(a.root);
  renderProps();
}

function finishWizard() {
  const a = wizard.actor;
  closeWizard();
  setInfo(`Kendaraan siap: ${vehicleSummary(a)}. Klik Main untuk menyetirnya.`);
}

$('wizClose').addEventListener('click', closeWizard);
$('wizBack').addEventListener('click', () => goWizardStep(wizard.step - 1));
$('wizNext').addEventListener('click', () => { if (wizard.step < 3) goWizardStep(wizard.step + 1); else finishWizard(); });
$('wizFlip').addEventListener('click', () => {
  const a = wizard.actor;
  const cur = a.vehicle.forward;
  applyForward(a, cur === 'auto' ? 'auto-r' : (cur === 'auto-r' ? 'auto' : OPPOSITE[forwardKey(a)]));
  if (wizard.step === 3) startWizardTest();
  renderWizard();
});
$('wizRedetect').addEventListener('click', () => { const a = wizard.actor; a.vehicle.cfg = null; a.vehicle.wheels = []; refreshVehicle(a); renderWizard(); });
$('wizRetest').addEventListener('click', startWizardTest);

// ---------------------------------------------------------------- naik/turun kendaraan (F, seperti GTA)
// Orang yang dekat kendaraan menekan F: ia duduk di dalam (terlihat lewat kaca) dan pemain berpindah mengendalikan
// kendaraan itu. F lagi: orang turun di sisi pengemudi dan kembali dikendalikan. Orang yang duduk tidak ikut tabrakan.
const _sv = new THREE.Vector3();
function reachOf(p) { return Math.max(70, p.size.y * p.root.scale.x * 0.9); }

function nearestRideable(person) {
  let best = null;
  const px = person.root.position.x;
  const pz = person.root.position.z;
  vehicles().forEach((v) => {
    if (v.motion === 'person' || v.rider) return;
    const o = obbOf(v);
    const dx = px - o.cx;
    const dz = pz - o.cz;
    const lx = dx * o.ux + dz * o.uz;
    const lz = dx * o.vx + dz * o.vz;
    const d = Math.hypot(Math.max(Math.abs(lx) - o.hx, 0), Math.max(Math.abs(lz) - o.hz, 0));
    if (d <= reachOf(person) && (!best || d < best.d)) best = { v, d };
  });
  return best ? best.v : null;
}

function toggleSeat() {
  if (!player) return;
  if (player.motion === 'person') {
    const v = nearestRideable(player);
    if (!v) { toast('Tidak ada kendaraan di dekat. Dekati mobil atau truk lalu tekan F.'); return; }
    const p = player;
    p.seat = v.id;
    p.baseScale = p.root.scale.x;
    v.rider = p.id;
    runners.delete(p.id);
    manual.add(p.id);
    const d = drivers.get(p.id);
    if (d) { d.speed = 0; d.vy = 0; d.grounded = true; }
    manual.delete(v.id);
    switchPlayer(v);
    setInfo(`Masuk ${v.name}. Tekan F untuk turun.`);
  } else if (player.rider) {
    leaveSeat(player);
  }
}

function leaveSeat(v) {
  const p = actors.get(v.rider);
  v.rider = null;
  if (!p) return;
  p.seat = null;
  p.root.scale.setScalar(p.baseScale || 1);
  const o = obbOf(v);
  const wf = worldForward(v, new THREE.Vector3());
  const lat = new THREE.Vector3(-wf.z, 0, wf.x);
  const gap = Math.max(40, p.size.x * p.root.scale.x);
  const solids = [...actors.values()].filter((a) => !a.seat);
  const tries = [-1, 1].map((sg) => new THREE.Vector3(o.cx, 0, o.cz).addScaledVector(lat, sg * (Math.max(o.hx, o.hz) + gap)));
  tries.push(new THREE.Vector3(o.cx, 0, o.cz).addScaledVector(wf, -(Math.max(o.hx, o.hz) + gap)));
  let spot = tries[0];
  for (const t of tries) {
    p.root.position.set(t.x, 0, t.z);
    const probe = obbOf(p);
    const blocked = solids.some((a) => a !== p && a !== v && isSolid(a) && obbsOf(a).some((ob) => {
      const dx = probe.cx - ob.cx; const dz = probe.cz - ob.cz;
      return Math.abs(dx * ob.ux + dz * ob.uz) < ob.hx + probe.hx && Math.abs(dx * ob.vx + dz * ob.vz) < ob.hz + probe.hz;
    }));
    if (!blocked) { spot = t; break; }
  }
  p.root.position.set(spot.x, 0, spot.z);
  p.root.rotation.y = v.root.rotation.y;
  const d = drivers.get(p.id);
  if (d) { d.speed = 0; d.vy = 0; d.grounded = true; }
  switchPlayer(p);
  setInfo('Turun dari kendaraan.');
}

// Menempatkan orang yang duduk di kursi pengemudi (kiri depan) dan mengikuti kendaraan tiap frame.
// Titik pinggul pengemudi di ruang model kendaraan: di atas keping kursi terdepan, atau di belakang setir, atau tebakan.
function findSeat(v) {
  const vv = v.vehicle;
  const f = vv.forwardVec;
  v.model.updateMatrixWorld(true);
  const inv = new THREE.Matrix4().copy(v.model.matrixWorld).invert();
  const local = (p) => {
    const b = new THREE.Box3().setFromObject(p);
    const c = b.getCenter(new THREE.Vector3());
    return { c: c.clone().applyMatrix4(inv), top: new THREE.Vector3(c.x, b.max.y, c.z).applyMatrix4(inv) };
  };
  const seats = v.parts.filter((p) => /seat/i.test(partDescOf(p)) && !/seatbelt/i.test(partDescOf(p)));
  if (seats.length) {
    const info = seats.map((p) => local(p));
    info.sort((a, b) => (b.c.x * f.x + b.c.z * f.z) - (a.c.x * f.x + a.c.z * f.z));
    const s0 = info[0];
    return { x: s0.c.x, y: s0.top.y + 1, z: s0.c.z, from: 'kursi' };
  }
  const glass = v.parts.filter((p) => /wind(screen|shield)/i.test(partDescOf(p)));
  if (glass.length) {
    // Di belakang kaca depan, sedikit di bawah tepi bawahnya; di tengah kabin.
    const g = glass.map((p) => {
      const b = new THREE.Box3().setFromObject(p);
      return { c: b.getCenter(new THREE.Vector3()).applyMatrix4(inv), bottom: new THREE.Vector3(0, b.min.y, 0).applyMatrix4(inv).y };
    });
    g.sort((a, b) => (b.c.x * f.x + b.c.z * f.z) - (a.c.x * f.x + a.c.z * f.z));
    return { x: g[0].c.x - f.x * 30, y: g[0].bottom - 4, z: g[0].c.z - f.z * 30, from: 'kaca depan' };
  }
  const steer = v.parts.filter((p) => /steering/i.test(partDescOf(p)));
  if (steer.length) {
    const w = local(steer[0]);
    return { x: w.c.x - f.x * 30, y: w.c.y - 14, z: w.c.z - f.z * 30, from: 'setir' };
  }
  return null;
}

function syncSeated() {
  actors.forEach((p) => {
    if (!p.seat) return;
    const v = actors.get(p.seat);
    if (!v || !v.vehicle.forwardVec || !v.vehicle.modelSize) { p.seat = null; return; }
    const vv = v.vehicle;
    const f = vv.forwardVec;
    const alongX = Math.abs(f.x) > Math.abs(f.z);
    const half = (alongX ? vv.modelSize.x : vv.modelSize.z) / 2;
    const width = alongX ? vv.modelSize.z : vv.modelSize.x;
    const lat = new THREE.Vector3(-f.z, 0, f.x);
    if (v.seatLocal === undefined) v.seatLocal = findSeat(v);
    // Orang yang lebih tinggi dari kabin dikecilkan selama duduk supaya muat.
    const fit = Math.min(p.baseScale || 1, (vv.modelSize.y * v.root.scale.x * 0.5) / p.size.y);
    p.root.scale.setScalar(fit);
    v.root.updateMatrixWorld(true);
    v.model.updateMatrixWorld(true);
    if (v.seatLocal) {
      // Pinggul tepat di atas kursi: titik asal orang (telapak kaki) diturunkan setinggi pinggulnya.
      _sv.set(v.seatLocal.x, v.seatLocal.y, v.seatLocal.z);
      v.model.localToWorld(_sv);
      _sv.y -= p.size.y * fit * 0.38;
    } else {
      _sv.copy(vv.modelCentre).addScaledVector(f, half * 0.28).addScaledVector(lat, -width * 0.12);
      _sv.y = vv.modelSize.y * 0.16;
      v.model.localToWorld(_sv);
    }
    p.root.position.copy(_sv);
    const wf = worldForward(v, new THREE.Vector3());
    const fp = p.vehicle.forwardVec;
    p.root.rotation.y = Math.atan2(wf.x, wf.z) - Math.atan2(fp.x, fp.z);
    poseSeated(p.rig);
  });
}

// ---------------------------------------------------------------- HUD Main (R2): speedometer, kartu kendaraan, kamera, jeda
let paused = false;
let playT0 = 0;
let lastVehSig = '';
let lastCamSig = '';
// Skala kecepatan ala game arcade: angka km/jam bukan konversi fisik. Kecepatan jelajah kendaraan (0,7 x panjangnya per detik)
// ditampilkan sebagai kecepatan jelajah umum jenisnya, dan ngebut/gas penuh otomatis lebih tinggi. Jadi model kecil dan besar
// sama-sama terbaca wajar (mobil ~60, truk ~50, bus ~45, motor ~70 km/jam saat jelajah).
const CRUISE_KMH = { car: 60, truck: 50, bus: 45, motorcycle: 70, none: 60 };
const CAM_ICONS = {
  tps: 'M4 17l3-9h10l3 9M7 8l1-3h8l1 3M8 17v2M16 17v2',
  side: 'M3 15h18l-2-5H8l-2 3zM7 15v2M17 15v2',
  top: 'M12 3v18M3 12h18M7 7l10 10M17 7L7 17',
  bumper: 'M4 14l2-5h12l2 5v3H4zM8 14h8',
  cockpit: 'M12 5a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM12 9v3l2 2',
  orbit: 'M21 12a9 9 0 1 1-3-6.7M21 4v5h-5',
  fly: 'M4 12l16-8-6 16-2-7z',
  fixed: 'M12 21s-6-5.2-6-10a6 6 0 0 1 12 0c0 4.8-6 10-6 10zM12 8a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
};

// Busur speedometer 270 derajat (dari kiri-bawah lewat atas ke kanan-bawah), panjang busur dinormalkan ke 100.
(function drawGauge() {
  const cx = 110; const cy = 105; const r = 80;
  const pt = (deg) => `${(cx + r * Math.cos((deg * Math.PI) / 180)).toFixed(1)} ${(cy + r * Math.sin((deg * Math.PI) / 180)).toFixed(1)}`;
  const d = `M${pt(135)} A${r} ${r} 0 1 1 ${pt(405)}`;
  $('speedoBg').setAttribute('d', d);
  $('speedoArc').setAttribute('d', d);
}());

function buildCamPicker() {
  const box = $('camButtons');
  box.textContent = '';
  rig.modes(cameras).forEach((id) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'camBtn';
    b.dataset.mode = id;
    const label = id.startsWith('fixed:') ? (cameras[Number(id.slice(6))] || {}).name || 'Kamera tetap' : rig.labelOf(id);
    b.title = label;
    b.setAttribute('aria-label', label);
    const base = id.startsWith('fixed:') ? 'fixed' : id;
    b.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${CAM_ICONS[base]}"/></svg>${base === 'fixed' ? `<span class="n">${Number(id.slice(6)) + 1}</span>` : ''}`;
    b.addEventListener('click', () => { rig.setMode(id, cameras); lastCamSig = ''; b.blur(); });
    box.appendChild(b);
  });
  lastCamSig = '';
}

function vehicleState(v) {
  if (v === player) return manual.has(v.id) || !hasPath(v) ? 'Kamu menyetir' : 'Kamu, jalur otomatis';
  return runners.has(v.id) ? 'Jalur otomatis' : 'Diam';
}
const swatchOf = (v) => v.color || '#f7d44c';

function renderHud(view, input, auto, driving, modeText) {
  const isPersonP = player.motion === 'person';
  const baseKmh = isPersonP ? 6 : (player.motion === 'boat' ? 25 : (player.motion === 'plane' ? 220 : (CRUISE_KMH[player.audio.preset] || 60)));
  const kmh = (Math.abs(view.speed) / Math.max(view.length * player.root.scale.x * 0.7, 1)) * baseKmh;
  const cruiseKmh = baseKmh * speedMul;
  const gaugeMax = Math.max(60, Math.ceil((cruiseKmh * 1.7) / 20) * 20);
  $('speedoArc').setAttribute('stroke-dashoffset', String(100 * (1 - Math.min(1, kmh / gaugeMax))));
  $('speedoVal').textContent = String(Math.round(kmh));
  const badges = [];
  if (!auto && driving && isPersonP && !drivers.get(player.id).grounded) badges.push(['Lompat', 'warn']);
  else if (!auto && driving && isPersonP && input.boost && input.fwd > 0) badges.push(['Lari', 'warn']);
  else if (!auto && driving && isPersonP && input.fwd) badges.push([input.fwd > 0 ? 'Jalan' : 'Mundur', 'go']);
  else if (!auto && driving && player.motion === 'plane') badges.push([drivers.get(player.id).grounded ? (drivers.get(player.id).speed > 5 ? 'Landas' : 'Parkir') : 'Terbang', drivers.get(player.id).grounded ? '' : 'go']);
  else if (!auto && driving && input.brake && !isPersonP && !player.motion) badges.push(['Rem', 'bad']);
  else if (!auto && driving && input.boost && input.fwd && !isPersonP) badges.push(['Ngebut', 'warn']);
  else if (!auto && driving && input.fwd > 0) badges.push(['Gas', 'go']);
  else if (!auto && driving && input.fwd < 0) badges.push(['Mundur', 'warn']);
  else if (auto) badges.push(['Otomatis', 'go']);
  else badges.push(['Santai', '']);
  $('speedoBadges').innerHTML = badges.map(([t, c]) => `<span class="chip ${c}">${t}</span>`).join('');

  // kartu kendaraan aktif (kiri atas)
  $('hudSwatch').style.background = swatchOf(player);
  $('hudName').textContent = player.name;
  const chips = [[vehicleState(player), auto ? 'go' : '']];
  if (pathRec) chips.push([`Merekam jalur: ${pathRec.pts.length} titik`, 'bad']);
  else if (pendingPath.has(player.id)) chips.push(['Jalur baru siap', 'go']);
  if (speedMul !== 1) chips.push([`Kecepatan x${speedMul.toFixed(2)}`, 'warn']);
  if (audio.muted) chips.push(['Suara mati', 'bad']);
  if (showColliders) chips.push(['Kotak tabrakan', '']);
  if (player.motion === 'plane') chips.push([`Tinggi ${Math.round(player.root.position.y)}`, '']);
  if (player.motion === 'boat' && !([...actors.values()].some((x) => x.motion === 'water'))) chips.push(['Belum ada perairan', 'warn']);
  if (player.motion === 'person' && drivers.get(player.id) && drivers.get(player.id).flying) chips.push([`Terbang · tinggi ${Math.round(player.root.position.y)} (X = turun)`, 'go']);
  if (player.motion === 'person') { const nv = nearestRideable(player); if (nv) chips.push([`F: masuk ${nv.name}`, 'go']); }
  else if (player.rider) chips.push(['F: turun', 'go']);
  $('hudChips').innerHTML = chips.map(([t, c]) => `<span class="chip ${c}">${t}</span>`).join('');

  // pemilih kamera
  const camSig = `${rig.mode}|${cameras.length}`;
  if (camSig !== lastCamSig) {
    if (cameras.length !== (lastCamSig.split('|')[1] | 0) || !$('camButtons').children.length) buildCamPicker();
    lastCamSig = camSig;
    [...$('camButtons').children].forEach((b) => b.classList.toggle('on', b.dataset.mode === rig.mode));
    $('camLabel').innerHTML = `Kamera: <b style="font-weight:600">${rig.label(cameras)}</b> &middot; tekan <b style="font-weight:600">C</b> untuk ganti`;
  }

  // kartu kendaraan bawah-kiri (dibangun ulang hanya bila berubah)
  const list = drivable();
  const sig = list.map((v) => `${v.id}:${v === player ? 1 : 0}:${vehicleState(v)}`).join('|');
  if (sig !== lastVehSig) {
    lastVehSig = sig;
    const box = $('vehcards');
    box.textContent = '';
    list.slice(0, 9).forEach((v, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `vcard${v === player ? ' on' : ''}`;
      b.innerHTML = `<div class="top"><span class="no">${i + 1}</span><span class="sw" style="background:${swatchOf(v)}"></span></div><div class="nm"></div><div class="st">${vehicleState(v)}</div>`;
      b.querySelector('.nm').textContent = v.name;
      b.addEventListener('click', () => { switchPlayer(v); lastVehSig = ''; b.blur(); });
      box.appendChild(b);
    });
  }
}

function setPaused(on) {
  if (!playing || paused === on) return;
  paused = on;
  keys.clear();
  $('pause').style.display = on ? 'grid' : 'none';
  if (audio.ctx) { if (on) audio.ctx.suspend(); else audio.ctx.resume(); }
  if (on) {
    const sec = (performance.now() - playT0) / 1000;
    $('pauseTime').textContent = `Waktu main ${pad2(sec / 60)}:${pad2(sec % 60)}`;
    $('pauseCount').textContent = `${vehicles().length} kendaraan · ${actors.size} model`;
    $('pSound').textContent = audio.muted ? 'Suara: bisu' : 'Suara: nyala';
    $('pSound').classList.toggle('on', !audio.muted);
    $('pShadow').classList.toggle('on', look.shadows !== false);
    $('pAO').classList.toggle('on', !!look.ao);
    $('pAO').disabled = logDepth;
    $('pResume').focus();
  }
}

// Mengulang dari awal: semua actor ke tata letak saat Main dimulai, pengemudi dan jalur dimulai lagi.
function restartPlay() {
  setPaused(false);
  actors.forEach((a) => { if (a.motion === 'boat' || a.motion === 'plane') resetAttitude(a); });
  actors.forEach((a) => { a.seat = null; a.rider = null; });
  actors.forEach((a) => { if (a.rig) resetRig(a.rig); if (a.spinRig) resetSpin(a.spinRig); });
  pathRec = null; pendingPath.clear(); syncPathRecBtn();
  unshatterAll();
  resetRocket();
  resetZones();
  restore(playSnap);
  select(null);                       // restore memilih ulang actor; di Main tidak boleh ada gizmo
  drivers.clear(); npcStates.clear(); runners.clear(); manual.clear(); everRan.clear(); passState.clear(); playStarts.clear();
  vehicles().forEach((v) => { if (hasPath(v)) playStarts.set(v.id, { x: v.root.position.x, z: v.root.position.z }); });
  playT0 = performance.now();
  rig.reset();
  lastVehSig = '';
  setInfo('Dimulai dari awal.');
}

$('pResume').addEventListener('click', () => setPaused(false));
$('pBangun').addEventListener('click', () => exitPlay());
$('pSave').addEventListener('click', () => exitPlay(true));
$('pRestart').addEventListener('click', restartPlay);
$('pSound').addEventListener('click', () => {
  audio.muted = !audio.muted;
  $('pSound').textContent = audio.muted ? 'Suara: bisu' : 'Suara: nyala';
  $('pSound').classList.toggle('on', !audio.muted);
});
$('pShadow').addEventListener('click', () => { setLook({ shadows: look.shadows === false }); $('pShadow').classList.toggle('on', look.shadows !== false); });
$('pAO').addEventListener('click', () => { setLook({ ao: !look.ao }); $('pAO').classList.toggle('on', !!look.ao); });

// ---------------------------------------------------------------- mode (tab) dan petunjuk tombol
const HINTS = {
  bangun: [['Klik kartu', 'taruh model'], ['Tab', 'Main'], ['Seret', 'geser objek'], ['Seret di kosong', 'pilih banyak'], ['Seret kanan', 'putar kamera'], ['WASD', 'geser kamera'], ['Roda', 'zoom'], ['Del', 'hapus'], ['Ctrl D', 'duplikat']],
  tempel: [['Klik', 'taruh'], ['R', 'putar'], ['Esc / klik kanan', 'selesai'], ['WASD', 'geser kamera'], ['Roda', 'zoom']],
  main: [['WASD', 'jalan'], ['X / Spasi 2x', 'jetpack (orang)'], ['G', 'roket pelangi'], ['Spasi', 'rem / lompat / naik'], ['Shift', 'ngebut'], ['H', 'klakson'], ['F', 'naik/turun'], ['C', 'kamera'], ['J', 'rekam jalur'], ['Tab', 'ke Bangun'], ['T', 'rekam aksi'], ['Y', 'putar adegan'], ['1-9 [ ]', 'ganti kendaraan'], ['Esc', 'jeda']],
};
function setModeTabs() {
  $('tabBangun').classList.toggle('on', !playing);
  $('tabMain').classList.toggle('on', playing);
  $('tabBangun').setAttribute('aria-pressed', String(!playing));
  $('tabMain').setAttribute('aria-pressed', String(playing));
  const box = $('hintItems');
  box.textContent = '';
  (playing ? HINTS.main : (placing ? HINTS.tempel : HINTS.bangun)).forEach(([key, text]) => {
    const item = document.createElement('div');
    item.className = 'hintItem';
    const cap = document.createElement('span');
    cap.className = 'keycap';
    cap.textContent = key;
    item.append(cap, document.createTextNode(text));
    box.appendChild(item);
  });
}
$('tabBangun').addEventListener('click', () => { if (playing) exitPlay(); });
$('tabMain').addEventListener('click', () => { if (!playing) enterPlay(); });
$('settingsBtn').addEventListener('click', () => {
  document.body.classList.toggle('settings');
  $('settingsBtn').classList.toggle('on', document.body.classList.contains('settings'));
});

// ---------------------------------------------------------------- layar sambutan
const WELCOME_KEY = 'kotaBrickWelcome';
function welcomeWanted() { try { return localStorage.getItem(WELCOME_KEY) !== 'off'; } catch { return true; } }
function showWelcome() { $('welcomeAgain').checked = welcomeWanted(); $('welcome').style.display = 'grid'; }
function closeWelcome() {
  try { localStorage.setItem(WELCOME_KEY, $('welcomeAgain').checked ? 'on' : 'off'); } catch { /* tanpa penyimpanan */ }
  $('welcome').style.display = 'none';
}

// Kota contoh dari model bawaan: kafe, sebuah mobil yang sudah menjadi kendaraan, dan truk.
// Peta Karnaval: taman hiburan lengkap (wahana, kios, pohon, lampu, go-kart, keramaian NPC) dari scene/carnival.js.
async function loadCarnival() {
  if (actors.size && !window.confirm('Peta Karnaval akan menggantikan isi scene sekarang. Lanjutkan?')) return;
  try {
    await loadSceneJSON(buildCarnival());
    const kart = [...actors.values()].find((a) => /Go-kart/.test(a.name));
    if (kart) select(kart.id);
    orbit.target.set(0, 150, -300);
    camera.position.set(1900, 1500, -3500);
    orbit.update();
    setInfo('Peta Karnaval siap: bianglala, komidi putar, kapal ayun, cangkir putar, kios, dan keramaian NPC. Pilih go-kart lalu tekan Main untuk keliling.');
  } catch (err) {
    console.error(err);
    setInfo(`Peta Karnaval gagal dimuat: ${err.message || err}`);
  }
}

async function loadSample() {
  const items = [
    ['10182-1 - Cafe Corner.mpd', 'Cafe Corner', { x: -520, z: -60, yaw: 0 }, false],
    ['10220 - Volkswagen T1 Camper Van.mpd', 'Camper Van', { x: 160, z: 260, yaw: 0 }, true],
    ['10156-1 - LEGO Truck.mpd', 'Truk', { x: 520, z: -220, yaw: -30 }, false],
  ];
  try {
    for (let i = 0; i < items.length; i += 1) {
      const [file, label, pos, vehicle] = items[i];
      setBusy(`Memuat contoh ${i + 1} dari ${items.length}: ${label}...`);
      const res = await fetch(`models/${encodeURIComponent(file)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status} untuk ${file}`);
      await addModelFromText(await res.text(), label);
      const a = [...actors.values()].pop();
      if (!a) throw new Error(`${label} gagal dimuat`);
      a.root.position.set(pos.x, 0, pos.z);
      a.root.rotation.y = THREE.MathUtils.degToRad(pos.yaw);
      if (vehicle) setActorKind(a, 'vehicle');   // dipasang setelah posisi supaya pivot tidak menggeser tempatnya
    }
    select(null);
    frameAll();
    setInfo('Kota contoh siap. Klik mobil untuk memilihnya, lalu tekan Main untuk menyetir.');
  } catch (err) {
    console.error(err);
    setInfo(`Kota contoh gagal dimuat: ${err.message || err}`);
  } finally {
    setBusy('');
  }
}
$('welcomeSample').addEventListener('click', () => { closeWelcome(); loadSample(); });
$('welcomeCarnival').addEventListener('click', () => { closeWelcome(); loadCarnival(); });
$('welcomeEmpty').addEventListener('click', closeWelcome);
$('welcomeOpen').addEventListener('click', () => { closeWelcome(); $('sceneInput').click(); });
$('helpWelcome').addEventListener('click', () => { $('help').style.display = 'none'; showWelcome(); });
window.addEventListener('blur', () => keys.clear());
window.addEventListener('keyup', (e) => { if (playing) { playKey(e, false); if (e.key === ' ') e.preventDefault(); } });
renderer.domElement.addEventListener('wheel', (e) => {
  if (!playing) return;
  e.preventDefault();
  rig.wheel(e.deltaY);
}, { passive: false });
// Seret mouse di Play = lihat sekeliling (TPS/bumper/kokpit/orbit/terbang).
let lookDrag = null;
renderer.domElement.addEventListener('pointerdown', (e) => { if (playing) lookDrag = { x: e.clientX, y: e.clientY }; });
window.addEventListener('pointermove', (e) => {
  if (!playing || !lookDrag) return;
  rig.drag(e.clientX - lookDrag.x, e.clientY - lookDrag.y);
  lookDrag = { x: e.clientX, y: e.clientY };
});
window.addEventListener('pointerup', () => { lookDrag = null; });

// ---------------------------------------------------------------- jalur (waypoint)
// Jalur digambar di tanah untuk kendaraan terpilih (tombol "Gambar jalur"): klik tanah menambah
// titik, seret titik memindahkannya, Delete menghapus titik terpilih. Titik awal = posisi
// kendaraan, jadi jalur selalu bermula dari tempat kendaraan diletakkan.
const pathGroup = new THREE.Group();
scene.add(pathGroup);
const pathVis = new Map();          // id actor -> { group, sig }
const playStarts = new Map();       // posisi awal tiap kendaraan berjalur saat Play dimulai
const runners = new Map();          // id actor -> pelari jalur
const manual = new Set();           // kendaraan berjalur yang sedang disetir pemain
const everRan = new Set();
let showPathsPlay = false;
let lastHudWrite = 0;
let lastBrakeSound = 0;
const passState = new Map();    // id kendaraan -> { prev, vel, until } untuk memperkirakan saat terdekat dengan kamera
let passCam = { prev: null, vel: new THREE.Vector3() };

// "Kendaraan lewat": bila sebuah kendaraan akan melintas dekat kamera dalam waktu singkat, putar rekaman
// lewat (Doppler) yang puncaknya diselaraskan dengan saat terdekat. Terasa hidup terutama dengan kamera tetap.
function updatePassBy(dt) {
  if (dt <= 0 || !audio.ready) return;
  const camPos = camera.position;
  if (passCam.prev) passCam.vel.lerp(new THREE.Vector3().subVectors(camPos, passCam.prev).divideScalar(dt), 0.3);
  passCam.prev = camPos.clone();
  const right = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
  const now = performance.now() / 1000;
  vehicles().forEach((v) => {
    const kind = passKind(v.audio.preset);
    const pos = new THREE.Vector3(v.root.position.x, 0, v.root.position.z);
    let st = passState.get(v.id);
    if (!st) { st = { prev: pos.clone(), vel: new THREE.Vector3(), until: 0 }; passState.set(v.id, st); return; }
    st.vel.lerp(new THREE.Vector3().subVectors(pos, st.prev).divideScalar(dt), 0.25);
    st.prev.copy(pos);
    if (!kind || now < st.until) return;
    // gerak relatif terhadap kamera pada bidang tanah
    const rel = new THREE.Vector3(pos.x - camPos.x, 0, pos.z - camPos.z);
    const vr = new THREE.Vector3(st.vel.x - passCam.vel.x, 0, st.vel.z - passCam.vel.z);
    const sp2 = vr.lengthSq();
    if (sp2 < 90 * 90) return;                        // terlalu pelan (atau ikut bergerak bersama kamera)
    const t = -rel.dot(vr) / sp2;                      // detik menuju terdekat
    const peak = PASSBY[kind].peak;
    if (t <= 0.05 || t > peak + 0.05) return;
    const closest = rel.clone().addScaledVector(vr, t);
    const dmin = closest.length();
    if (dmin > 700) return;
    st.until = now + 6;                                // jeda antar-efek untuk kendaraan yang sama
    audio.passBy(v.id, v.audio.preset, {
      offset: Math.max(0, peak - t),
      gain: THREE.MathUtils.clamp(1 - dmin / 950, 0.3, 1),
      pan: THREE.MathUtils.clamp((closest.dot(right) / 350) * 0.8, -0.8, 0.8),
    });
  });
}
let dragPoint = null;
const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);

const isTrailer = (a) => [...actors.values()].some((x) => x.trailers.includes(a.id));
const hasPath = (a) => a.kind === 'vehicle' && !!a.path && a.path.points.length > 0;
const defaultPathSpeed = (a) => (a.motion === 'person'
  ? Math.max(3, Math.round((a.size.y * a.root.scale.x * 1.9) / 20))
  : Math.max(3, Math.round((Math.max(a.size.x, a.size.z) * a.root.scale.x * 0.4) / 20)));
function ensurePath(a) {
  if (!a.path) a.path = { ...PATH_DEFAULTS, points: [], speed: defaultPathSpeed(a) };
  return a.path;
}
const pathOrigin = (a) => (playing && playStarts.get(a.id)) || { x: a.root.position.x, z: a.root.position.z };

function groundPoint(e) {
  const r = renderer.domElement.getBoundingClientRect();
  ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  return raycaster.ray.intersectPlane(groundPlane, new THREE.Vector3());
}
function snapXZ(v) {
  const s = Number($('snap').value) || 1;
  return [Math.round(v.x / s) * s, Math.round(v.z / s) * s];
}

function setPathMode(on) {
  if (on) openSecs.add('path');
  const a = actors.get(selectedId);
  pathMode = !!(on && a && a.kind === 'vehicle');
  brickMode = false;
  selPart = null;
  selPoint = null;
  stopTest();
  if (a && !pathMode) gizmo.attach(a.root); else gizmo.detach();
  renderProps();
}

function addPathPoint(a, pt) {
  pushUndo();
  const path = ensurePath(a);
  path.points.push(pt);
  selPoint = path.points.length - 1;
  renderProps();
}

function removePathPoint(a, i) {
  if (!a.path || i === null || !a.path.points[i]) return;
  pushUndo();
  a.path.points.splice(i, 1);
  selPoint = null;
  renderProps();
}

// Titik jalur terdekat dengan kursor (dalam piksel layar); lebih mudah dikena daripada bola 3D.
function pickMarker(e) {
  const a = actors.get(selectedId);
  if (!a || !a.path) return null;
  const r = renderer.domElement.getBoundingClientRect();
  let best = null;
  let bestD = 18;
  a.path.points.forEach((p, i) => {
    const v = new THREE.Vector3(p[0], 10, p[1]).project(camera);
    if (v.z > 1) return;
    const d = Math.hypot(e.clientX - (r.left + ((v.x + 1) / 2) * r.width), e.clientY - (r.top + ((1 - v.y) / 2) * r.height));
    if (d < bestD) { bestD = d; best = i; }
  });
  return best;
}

// Ditangkap di tahap capture pada kontainer viewport supaya OrbitControls dan gizmo di canvas
// tidak ikut memutar kamera saat sebuah titik diseret.
viewportEl.addEventListener('pointerdown', (e) => {
  if (!pathMode || playing || e.button !== 0) return;
  const i = pickMarker(e);
  if (i === null) return;
  pushUndo();
  selPoint = i;
  dragPoint = i;
  orbit.enabled = false;
  e.stopPropagation();
  e.preventDefault();
  renderProps();
}, true);
window.addEventListener('pointermove', (e) => {
  if (dragPoint === null) return;
  const a = actors.get(selectedId);
  const g = groundPoint(e);
  if (a && a.path && g) { const old = a.path.points[dragPoint]; a.path.points[dragPoint] = old && old[2] ? [...snapXZ(g), old[2]] : snapXZ(g); }
});
window.addEventListener('pointerup', () => {
  if (dragPoint === null) return;
  dragPoint = null;
  orbit.enabled = !playing;
});

function disposeVis(v) {
  v.group.traverse((o) => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose(); });
  pathGroup.remove(v.group);
}

// Garis jalur (sudah dibulatkan di tikungan) dan penanda titik. Dibangun ulang hanya saat
// tanda-tangannya berubah.
function updatePathVisuals() {
  actors.forEach((a) => {
    const show = hasPath(a) && (!playing || showPathsPlay);
    let v = pathVis.get(a.id);
    if (!show) { if (v) { disposeVis(v); pathVis.delete(a.id); } return; }
    const o = pathOrigin(a);
    const sel = a.id === selectedId;
    const sig = JSON.stringify([a.path.points, a.path.mode, a.path.radius, o.x, o.z, sel, selPoint, pathMode]);
    if (v && v.sig === sig) return;
    if (v) disposeVis(v);
    const group = new THREE.Group();
    const curve = buildCurve(o, a.path.points, a.path.mode, a.path.radius);
    if (curve) {
      const geo = new THREE.BufferGeometry().setFromPoints(curve.pts.map((p) => new THREE.Vector3(p.x, 5, p.z)));
      group.add(new THREE.Line(geo, new THREE.LineBasicMaterial({ color: sel ? 0xff8a00 : 0x2fb7d6 })));
    }
    if (sel && !playing) {
      [[o.x, o.z, -1], ...a.path.points.map((p, i) => [p[0], p[1], i])].forEach(([x, z, i]) => {
        const color = i === -1 ? 0x35d07f : (i === selPoint ? 0xffffff : (a.path.points[i][2] > 0 ? 0xff7a1a : 0xffd400));
        const m = new THREE.Mesh(new THREE.SphereGeometry(i === selPoint ? 20 : 14, 12, 8),
          new THREE.MeshBasicMaterial({ color, depthTest: false }));
        m.position.set(x, 10, z);
        m.renderOrder = 10;
        group.add(m);
      });
    }
    pathGroup.add(group);
    pathVis.set(a.id, { group, sig });
  });
  pathVis.forEach((v, id) => { if (!actors.has(id)) { disposeVis(v); pathVis.delete(id); } });
}

function bindTrailers(a) {
  const taken = new Set([...actors.values()].flatMap((x) => x.trailers));
  const sel = $('trSel');
  sel.innerHTML = '<option value="">+ Tambah gerbong...</option>';
  [...actors.values()].filter((x) => x !== a && !taken.has(x.id) && x.trailers.length === 0).forEach((x) => {
    const o = document.createElement('option');
    o.value = x.id; o.textContent = x.name;
    sel.appendChild(o);
  });
  sel.addEventListener('change', () => {
    if (!sel.value) return;
    pushUndo();
    a.trailers.push(sel.value);
    renderProps();
  });
  const ul = $('trList');
  a.trailers.forEach((id, i) => {
    const t = actors.get(id);
    if (!t) return;
    const li = document.createElement('li');
    const n = document.createElement('span');
    n.textContent = `${i + 1}. ${t.name}`;
    const del = document.createElement('button');
    del.textContent = 'x'; del.className = 'danger'; del.title = 'Lepas gerbong';
    del.addEventListener('click', () => { pushUndo(); a.trailers.splice(i, 1); renderProps(); });
    li.append(n, del);
    ul.appendChild(li);
  });
}

function bindPathPanel(a) {
  bindTrailers(a);
  const pp = a.path || { ...PATH_DEFAULTS, speed: defaultPathSpeed(a), points: [] };
  $('pathSpeed').value = pp.speed;
  $('pathModeSel').value = pp.mode;
  $('pathDelay').value = pp.delay;
  $('pathRadius').value = pp.radius;
  $('pathPatience').value = pp.patience ?? PATH_DEFAULTS.patience;
  const sp = a.path && selPoint !== null ? a.path.points[selPoint] : null;
  $('pathWaitRow').style.display = sp ? '' : 'none';
  $('pathAltRow').style.display = a.motion === 'plane' ? '' : 'none';
  $('pathAlt').value = pp.alt ?? 500;
  if (sp) $('pathWait').value = sp[2] || 0;
  $('pathWait').addEventListener('change', () => {
    const pt = a.path && a.path.points[selPoint];
    if (!pt) return;
    pushUndo();
    const w = Math.max(0, Number($('pathWait').value) || 0);
    pt.length = 2;
    if (w > 0) pt[2] = w;
  });
  $('pathInfo').textContent = a.path && a.path.points.length
    ? `${a.path.points.length} titik. Titik hijau = awal (posisi kendaraan). Kendaraan lain bergerak sendiri saat Main.`
    : 'Belum ada jalur. Klik "Gambar jalur", lalu klik tanah untuk menambah titik.';
  $('pathToggle').addEventListener('click', () => setPathMode(!pathMode));
  $('pathLast').addEventListener('click', () => {
    if (!a.path || !a.path.points.length) return;
    pushUndo(); a.path.points.pop(); selPoint = null; renderProps();
  });
  $('pathClear').addEventListener('click', () => {
    if (!a.path) return;
    pushUndo(); a.path = null; selPoint = null; renderProps();
  });
  const bind = (id, key, read) => $(id).addEventListener('change', () => { pushUndo(); ensurePath(a)[key] = read(); });
  bind('pathSpeed', 'speed', () => Math.max(1, Number($('pathSpeed').value) || 1));
  bind('pathModeSel', 'mode', () => $('pathModeSel').value);
  bind('pathDelay', 'delay', () => Math.max(0, Number($('pathDelay').value) || 0));
  bind('pathAlt', 'alt', () => Math.max(50, Number($('pathAlt').value) || 500));
  bind('pathPatience', 'patience', () => Math.max(0, Number($('pathPatience').value) || 0));
  bind('pathRadius', 'radius', () => Math.max(0, Number($('pathRadius').value) || 0));
}

// ---------------------------------------------------------------- suara (pustaka + panel)
function formatBytes(n) { return n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`; }

function refreshSounds() {
  const ul = $('soundList');
  ul.textContent = '';
  let total = 0;
  soundLib.forEach((snd, id) => {
    const size = Math.round((snd.data.length * 3) / 4);
    total += size;
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = `${snd.name} (${formatBytes(size)})`;
    name.title = snd.name;
    const play = document.createElement('button');
    play.textContent = '▶'; play.title = 'Dengarkan';
    play.addEventListener('click', () => { new Audio(`data:${snd.mime};base64,${snd.data}`).play().catch(() => {}); });
    const del = document.createElement('button');
    del.textContent = 'x'; del.className = 'danger'; del.title = 'Hapus dari pustaka';
    del.addEventListener('click', () => {
      soundLib.delete(id);
      actors.forEach((a) => SLOTS.forEach(([k]) => { if (a.audio[k] === id) a.audio[k] = null; }));
      audio.setLibrary(soundLib);
      refreshSounds();
      renderProps();
    });
    li.append(name, play, del);
    ul.appendChild(li);
  });
  $('soundHint').style.display = soundLib.size ? 'none' : 'block';
  $('soundTotal').textContent = soundLib.size
    ? `Total ${formatBytes(total)}${total > 20 * 1048576 ? ' - besar: file scene ikut membengkak' : ''}`
    : '';
  persistSounds();
}

// Pustaka suara dicerminkan ke IndexedDB supaya tidak hilang saat halaman dimuat ulang. Muat scene mengganti isi pustaka
// (suara milik scene), dan cerminannya ikut diperbarui. Gagal menyimpan (mode privat, kuota) hanya melewatkan.
const SOUND_DB = 'kotaBrickSounds';
let soundsRestored = false;
let persistTimer = 0;
function soundDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SOUND_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('sounds');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function persistSounds() {
  if (!soundsRestored) return;
  clearTimeout(persistTimer);
  persistTimer = setTimeout(async () => {
    try {
      const db = await soundDb();
      const tx = db.transaction('sounds', 'readwrite');
      const st = tx.objectStore('sounds');
      st.clear();
      soundLib.forEach((snd, id) => st.put(snd, id));
      tx.oncomplete = () => db.close();
    } catch (err) { console.warn('Pustaka suara tidak tersimpan di browser', err); }
  }, 400);
}
async function restoreSounds() {
  try {
    const db = await soundDb();
    const st = db.transaction('sounds').objectStore('sounds');
    const keys = await new Promise((res, rej) => { const r = st.getAllKeys(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const vals = await new Promise((res, rej) => { const r = st.getAll(); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    db.close();
    if (!soundLib.size) {          // scene yang sudah termuat lebih dulu tidak ditimpa
      keys.forEach((id, i) => {
        soundLib.set(id, vals[i]);
        soundCounter = Math.max(soundCounter, (Number(String(id).replace(/\D/g, '')) || 0) + 1);
      });
      audio.setLibrary(soundLib);
    }
  } catch (err) { console.warn('Pustaka suara dari browser tidak terbaca', err); }
  soundsRestored = true;
  refreshSounds();
}

function readAsBase64(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(file);
  });
}

async function addSounds(files) {
  for (const file of files) {
    if (!/^audio\//.test(file.type) && !/\.(mp3|wav|ogg|m4a|aac|flac)$/i.test(file.name)) {
      setInfo(`${file.name} bukan berkas audio.`);
      continue;
    }
    const id = `snd${soundCounter++}`;
    soundLib.set(id, { name: file.name.replace(/\.[^.]+$/, ''), mime: file.type || 'audio/mpeg', data: await readAsBase64(file) });
    setInfo(`Suara "${soundLib.get(id).name}" ditambahkan ke pustaka.`);
  }
  audio.setLibrary(soundLib);
  refreshSounds();
  renderProps();
}

function bindAudioPanel(a) {
  const au = a.audio;
  $('aPreset').value = au.preset;
  // Pilihan tiap slot: bawaan sesuai jenis (otomatis), sintetis/tanpa, semua suara bawaan, lalu unggahanmu.
  const fill = (slot, extraValue, extraLabel) => {
    const sel = $(`a_${slot}`);
    const own = [...soundLib].map(([id, s]) => `<option value="${id}">${s.name}</option>`).join('');
    sel.innerHTML = '<option value="">Bawaan (sesuai jenis)</option>'
      + `<option value="${extraValue}">${extraLabel}</option>`
      + `<optgroup label="Suara bawaan">${Object.entries(BUILTIN).map(([id, s]) => `<option value="${id}">${s.name}</option>`).join('')}</optgroup>`
      + (own ? `<optgroup label="Unggahanmu">${own}</optgroup>` : '');
    const cur = au[slot];
    sel.value = cur && [...sel.options].some((o) => o.value === cur) ? cur : '';
    sel.addEventListener('change', () => { pushUndo(); stopPreview(); au[slot] = sel.value || null; });
  };
  fill('engine', 'synth', 'Sintetis (osilator)');
  fill('idle', 'none', 'Tanpa idle');
  fill('horn', 'synth', 'Nada sintetis');
  fill('brake', 'synth', 'Nada sintetis');
  const pitch = au.pitch || (PRESETS[au.preset] ? PRESETS[au.preset].pitch : [1, 1]);
  $('aVol').value = au.volume;
  $('aPitch0').value = pitch[0];
  $('aPitch1').value = pitch[1];
  $('aPreset').addEventListener('change', () => {
    pushUndo(); stopPreview();
    au.preset = $('aPreset').value;
    au.pitch = null;
    renderProps();
  });
  $('aVol').addEventListener('change', () => { pushUndo(); au.volume = THREE.MathUtils.clamp(Number($('aVol').value) || 0, 0, 2); });
  const pitchChanged = () => {
    pushUndo();
    const lo = Number($('aPitch0').value);
    const hi = Number($('aPitch1').value);
    au.pitch = lo > 0 && hi > 0 ? [lo, hi] : null;
  };
  $('aPitch0').addEventListener('change', pitchChanged);
  $('aPitch1').addEventListener('change', pitchChanged);
  $('aTest').addEventListener('click', async () => {
    if (previewing) { stopPreview(); return; }
    audio.setLibrary(soundLib);
    const ok = await audio.preview(au);
    if (!ok) { setInfo('Jenis suara "Tanpa suara" tidak punya bunyi untuk dites.'); return; }
    previewing = true;
    $('aTest').classList.add('on');
    $('aTest').textContent = 'Hentikan tes suara';
  });
  $('aInfo').textContent = PRESETS[au.preset]
    ? 'Tes suara menaikkan lalu menurunkan putaran mesin tiap 4 detik. "Bawaan" memakai suara sesuai jenis kendaraan; unggah suaramu sendiri untuk menggantinya.'
    : 'Kendaraan ini diam (tanpa suara).';
}

function stopPreview() {
  audio.stopPreview();
  previewing = false;
  const b = $('aTest');
  if (b) { b.classList.remove('on'); b.textContent = 'Tes suara'; }
}

$('soundAdd').addEventListener('click', () => $('soundInput').click());
$('soundInput').addEventListener('change', (e) => { addSounds([...e.target.files]); e.target.value = ''; });

// ---------------------------------------------------------------- kamera tetap (daftar)
function refreshCameras() {
  const ul = $('camList');
  ul.textContent = '';
  cameras.forEach((c) => {
    const li = document.createElement('li');
    const name = document.createElement('input');
    name.type = 'text'; name.value = c.name; name.className = 'camName';
    name.addEventListener('change', () => { c.name = name.value.trim() || c.name; });
    const follow = document.createElement('label');
    follow.className = 'camFollow';
    follow.title = 'Kamera menoleh mengikuti kendaraan';
    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.checked = c.follow;
    cb.addEventListener('change', () => { c.follow = cb.checked; });
    follow.append(cb, ' ikuti');
    const go = document.createElement('button');
    go.textContent = 'Lihat'; go.title = 'Pindah ke sudut pandang ini';
    go.addEventListener('click', () => {
      camera.position.fromArray(c.pos);
      orbit.target.fromArray(c.target);
      camera.fov = c.fov; camera.updateProjectionMatrix();
    });
    const del = document.createElement('button');
    del.textContent = 'x'; del.className = 'danger'; del.title = 'Hapus kamera';
    del.addEventListener('click', () => { cameras.splice(cameras.indexOf(c), 1); refreshCameras(); });
    li.append(name, follow, go, del);
    ul.appendChild(li);
  });
  $('camHint').style.display = cameras.length ? 'none' : 'block';
}
function saveCamera() {
  cameras.push({
    id: `c${camCounter++}`, name: `Kamera ${cameras.length + 1}`,
    pos: camera.position.toArray(), target: orbit.target.toArray(), follow: true, fov: camera.fov,
  });
  refreshCameras();
  setInfo(`Kamera ${cameras.length} disimpan. Di mode Main, tombol C berpindah antar kamera.`);
}
$('camSave').addEventListener('click', saveCamera);

// ---------------------------------------------------------------- rekam video
const recorder = new Recorder();
let recording = false;          // true selama merekam atau hitung mundur: sembunyikan alat bantu 3D
let recTimer = null;
let recCounting = false;
let recAspect = null;          // rasio yang dipakai selama merekam ("bebas" dipetakan ke 16:9 atau 9:16)
let recSession = 0;            // membedakan hitung mundur yang dibatalkan dari yang baru dimulai
let lastRecording = null;
let recPrevAO = false;         // AO dimatikan sementara saat merekam (berat + tak bisa dipotong lewat scissor)
let recWasFree = false;        // true bila Bingkai masih "Bebas" sebelum direkam, supaya dikembalikan sesudahnya

// Kotak bingkai (piksel CSS) di dalam viewport; "bebas" = seluruh viewport.
function frameRectCss(kind = $('aspect').value) {
  const W = viewportEl.clientWidth;
  const H = viewportEl.clientHeight;
  if (kind === 'free') return { x: 0, y: 0, w: W, h: H };
  const [aw, ah] = kind.split(':').map(Number);
  let w = W;
  let h = (W * ah) / aw;
  if (h > H) { h = H; w = (H * aw) / ah; }
  return { x: (W - w) / 2, y: (H - h) / 2, w, h };
}

// Potongan kanvas renderer (piksel buffer) yang dimasukkan ke video.
function cropRect() {
  const cv = renderer.domElement;
  const kx = cv.width / viewportEl.clientWidth;
  const ky = cv.height / viewportEl.clientHeight;
  const f = frameRectCss(recAspect || undefined);
  return { sx: f.x * kx, sy: f.y * ky, sw: f.w * kx, sh: f.h * ky };
}

function setRecordingVisuals(on) {
  recording = on;
  if (on) gizmo.detach();
  else {
    const a = actors.get(selectedId);
    if (a && !brickMode && !pathMode && !playing) gizmo.attach(a.root);
  }
  syncHelperVisibility();
  // Bingkai tetap terlihat saat merekam dan menutup area di luarnya (yang tidak digambar ulang) dengan gelap pekat.
  document.body.classList.toggle('recording', on);
  document.body.classList.toggle('hudhidden', on && $('recHideHud').checked);
  $('recBtn').classList.toggle('rec', on);
  $('aspect').disabled = on;
}

const pad2 = (n) => String(Math.floor(n)).padStart(2, '0');
function updateRecLabel() {
  const s = recorder.elapsed / 1000;
  $('recBtn').textContent = `■ Berhenti ${pad2(s / 60)}:${pad2(s % 60)}`;
}

async function countdown(n) {
  const el = $('countdown');
  for (let i = n; i > 0; i -= 1) {
    el.textContent = String(i);
    el.style.display = 'grid';
    await new Promise((r) => setTimeout(r, 1000));
    if (!recCounting) break;
  }
  el.style.display = 'none';
}

async function startRecording() {
  if (recording || recCounting) return;
  const session = ++recSession;
  try {
    // Suara kendaraan: konteks audio harus dinyalakan dari gestur pengguna ini.
    await audio.start();
    audio.setLibrary(soundLib);
    const res = Number($('recRes').value);
    // "Bebas" mengikuti bentuk jendela (mis. 2460x1080) sehingga video sangat lebar dan berat di-encode.
    // Selama merekam dipakai bingkai baku: 16:9 untuk jendela lebar, 9:16 untuk jendela tegak.
    recWasFree = $('aspect').value === 'free';
    recAspect = recWasFree
      ? (viewportEl.clientWidth >= viewportEl.clientHeight ? '16:9' : '9:16')
      : $('aspect').value;
    if (recWasFree) { $('aspect').value = recAspect; updateFrame(); }
    const size = outputSize(recAspect, res, viewportEl.clientWidth, viewportEl.clientHeight);
    const f = frameRectCss(recAspect);
    // AO tidak bisa dipotong lewat scissor (lintasannya butuh seluruh layar) dan merupakan beban GPU
    // terberat; dimatikan sementara selama merekam supaya fps tidak anjlok, lalu dikembalikan sesudahnya.
    recPrevAO = !!look.ao;
    if (recPrevAO) setLook({ ao: false });
    // Kerapatan piksel dibuat tepat cukup untuk bingkai (bukan seluruh jendela), dibatasi juga oleh
    // preset kualitas yang dipilih, dan hanya area bingkai yang diarsir (scissor): area di luar bingkai
    // tidak dihitung GPU.
    const want = Math.max(size.w / f.w, size.h / f.h);
    renderer.setPixelRatio(THREE.MathUtils.clamp(want, 1, Math.max(QUALITY[quality].pr, 1)));
    renderer.setSize(viewportEl.clientWidth, viewportEl.clientHeight, false);
    renderer.setScissorTest(true);
    renderer.setScissor(f.x, viewportEl.clientHeight - f.y - f.h, f.w, f.h);
    if ($('recCountdown').checked) {
      recCounting = true;
      setRecordingVisuals(true);
      $('recBtn').textContent = 'Batal (siap-siap)';
      await countdown(3);
      if (!recCounting || session !== recSession) {   // dibatalkan saat hitung mundur
        if (session === recSession) endRecordingState();
        return;
      }
      recCounting = false;
    } else {
      setRecordingVisuals(true);
    }
    if ($('recHideGrid').checked) grid.visible = false;
    recorder.start({
      source: renderer.domElement, getCrop: cropRect, w: size.w, h: size.h,
      fps: Number($('recFps').value), mbps: Number($('recMbps').value), audioStream: audio.stream, format: $('recFormat').value,
    });
    recTimer = setInterval(updateRecLabel, 250);
    updateRecLabel();
    setInfo(`Merekam ${size.w}x${size.h}, ${$('recFps').value} fps${recorder.hasAudio ? ' dengan suara' : ''}. Tekan R untuk berhenti.`);
  } catch (err) {
    console.error(err);
    recCounting = false;
    endRecordingState();
    setInfo(`Gagal merekam: ${err.message || err}`);
  }
}

function endRecordingState() {
  clearInterval(recTimer);
  recCounting = false;
  $('countdown').style.display = 'none';
  grid.visible = !!look.grid;
  renderer.setScissorTest(false);
  recAspect = null;
  setRecordingVisuals(false);
  applyPixelRatio();
  if (recPrevAO && !look.ao) setLook({ ao: true });
  recPrevAO = false;
  if (recWasFree) { $('aspect').value = 'free'; updateFrame(); }
  recWasFree = false;
  $('recBtn').textContent = '● Rekam';
}

async function stopRecording() {
  if (recCounting) { recCounting = false; recSession += 1; endRecordingState(); return; }
  if (!recorder.active) return;
  const result = await recorder.stop();
  endRecordingState();
  if (!result || !result.blob.size) { setInfo('Rekaman kosong.'); return; }
  lastRecording = result;
  const ext = /mp4/.test(result.mime) ? 'mp4' : 'webm';
  const d = new Date();
  const name = `kota-${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}.${ext}`;
  const url = URL.createObjectURL(result.blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  // Laju frame sebenarnya yang berhasil ditangkap; di bawah target berarti komputer kewalahan (video patah-patah).
  const target = Number($('recFps').value);
  const real = result.frames / (result.ms / 1000);
  if (real < target * 0.85) {
    toast(`Rekaman berat: hanya ${real.toFixed(0)} dari ${target} frame per detik yang tertangkap, jadi video akan patah-patah. Coba resolusi 720p, FPS 30, matikan "Kualitas tinggi (AO)" dan Bayangan, atau kecilkan jendela browser.`);
  }
  const mb = (result.blob.size / 1048576).toFixed(1);
  setInfo(`Rekaman disimpan: ${name} (${mb} MB, ${(result.ms / 1000).toFixed(1)} dtk, ${result.width}x${result.height}, ${real.toFixed(0)} fps${result.hasAudio ? ', ada suara' : ''}).`);
}

function toggleRecording() {
  if (recorder.active || recCounting) stopRecording(); else startRecording();
}
$('recBtn').addEventListener('click', toggleRecording);
$('pathRecBtn').addEventListener('click', () => { togglePathRec(); $('pathRecBtn').blur(); });

// ---------------------------------------------------------------- kualitas grafis (R5)
// Satu pilihan menggantikan tiga saklar terpisah: bayangan, AO, dan batas kerapatan piksel.
const QUALITY = {
  low: { label: 'Rendah', rain: 0.3, shadows: false, ao: false, pr: 1, hint: 'Paling ringan: tanpa bayangan, piksel 1x. Untuk komputer lemah atau scene besar.' },
  mid: { label: 'Sedang', rain: 0.6, shadows: true, ao: false, pr: 2, hint: 'Seimbang: bayangan menyala, tanpa AO. Pilihan awal.' },
  auto: { label: 'Otomatis', rain: 0.6, shadows: true, ao: false, pr: 2, auto: true, hint: 'Bayangan menyala; kerapatan piksel naik-turun sendiri mengikuti beban supaya tetap lancar (gambar sedikit buram saat berat, tajam lagi saat ringan). Dikunci saat merekam.' },
  high: { label: 'Tinggi', rain: 1, shadows: true, ao: true, pr: 2, hint: 'Paling indah: bayangan dan AO, piksel penuh. Berat; kurang cocok untuk merekam.' },
};
let quality = (() => { try { const q = localStorage.getItem('sceneQuality'); return QUALITY[q] ? q : 'mid'; } catch { return 'mid'; } })();

// Kualitas yang cocok dengan saklar sekarang, atau null bila diubah manual (Kustom).
function matchQuality() {
  const fits = (k) => (look.shadows !== false) === QUALITY[k].shadows && !!look.ao === QUALITY[k].ao;
  if (fits(quality)) return quality;
  return Object.keys(QUALITY).find((k) => (look.shadows !== false) === QUALITY[k].shadows && !!look.ao === QUALITY[k].ao) || null;
}

function syncQualityUI() {
  const m = matchQuality();
  [...$('qualSeg').children].forEach((b) => b.classList.toggle('on', b.dataset.q === m));
  $('qualHint').textContent = m ? QUALITY[m].hint : 'Kustom: bayangan dan AO diatur manual di bawah.';
  $('pQual').textContent = `Kualitas: ${m ? QUALITY[m].label : 'Kustom'}`;
}

function setQuality(q) {
  const p = QUALITY[q];
  if (!p) return;
  quality = q;
  autoScale = 1;
  try { localStorage.setItem('sceneQuality', q); } catch { /* tanpa penyimpanan */ }
  looks.rainDensity = p.rain;
  setLook({ shadows: p.shadows, ao: logDepth ? false : p.ao });
  applyPixelRatio();
  if (q === 'high' && logDepth) setInfo('AO tidak tersedia karena presisi kedalaman tinggi menyala.');
}
$('qualSeg').addEventListener('click', (e) => { const b = e.target.closest('button[data-q]'); if (b) setQuality(b.dataset.q); });
$('pQual').addEventListener('click', () => {
  const keys = Object.keys(QUALITY);
  setQuality(keys[(keys.indexOf(matchQuality()) + 1) % keys.length]);
  $('pShadow').classList.toggle('on', look.shadows !== false);
  $('pAO').classList.toggle('on', !!look.ao);
});

// ---------------------------------------------------------------- tampilan (tema, tanah, AO)
function syncLookUI() {
  $('lookTheme').value = look.theme;
  $('lookMode').value = look.mode;
  $('lookA').value = look.a;
  $('lookB').value = look.b;
  $('lookGround').value = look.ground;
  const cove = look.mode === 'cove';
  $('lookFloor').value = look.floor || 'plain';
  $('lookFloorScale').value = look.floorScale || 1;
  $('lookWeather').value = look.weather || 'clear';
  $('lookGroundRow').style.display = cove || (look.floor && look.floor !== 'plain') ? 'none' : '';
  $('lookFloorRow').style.display = cove ? 'none' : '';
  $('lookFloorScaleRow').style.display = cove || !look.floor || look.floor === 'plain' ? 'none' : '';
  $('lookWeatherRow').style.display = cove ? 'none' : '';
  $('lookGrid').checked = !!look.grid;
  $('lookShadows').checked = look.shadows !== false;
  $('lookAO').checked = !!look.ao;
  $('lookALabel').textContent = look.mode === 'cove' ? 'Tengah' : 'Langit atas';
  $('lookBLabel').textContent = look.mode === 'cove' ? 'Pinggir' : 'Cakrawala';
  if (typeof syncQualityUI === 'function' && $('qualSeg')) syncQualityUI();
}

function setLook(next) {
  look = looks.apply({ ...look, ...next });
  renderer.shadowMap.needsUpdate = true;
  syncLookUI();
}

function bindLookUI() {
  const sel = $('lookTheme');
  sel.innerHTML = Object.entries(THEMES).map(([k, t]) => `<option value="${k}">${t.label}</option>`).join('');
  syncLookUI();
  sel.addEventListener('change', () => {
    const t = THEMES[sel.value];
    // Tema bawaan menimpa warna dan gaya; AO dan bayangan adalah pilihan kualitas, tetap.
    setLook({ theme: sel.value, ...t });
  });
  const custom = (patch) => setLook({ theme: 'kustom', ...patch });
  $('lookMode').addEventListener('change', () => custom({ mode: $('lookMode').value, grid: $('lookMode').value === 'sky' }));
  $('lookA').addEventListener('input', () => custom({ a: $('lookA').value }));
  $('lookB').addEventListener('input', () => custom({ b: $('lookB').value }));
  $('lookGround').addEventListener('input', () => custom({ ground: $('lookGround').value }));
  $('lookGrid').addEventListener('change', () => setLook({ grid: $('lookGrid').checked }));
  $('lookFloor').innerHTML = Object.entries(FLOORS).map(([k, f]) => `<option value="${k}">${f.label}</option>`).join('');
  $('lookWeather').innerHTML = Object.entries(WEATHER).map(([k, w]) => `<option value="${k}">${w.label}</option>`).join('');
  $('lookFloor').addEventListener('change', () => setLook({ floor: $('lookFloor').value, grid: $('lookFloor').value === 'plain' ? look.grid : false }));
  $('lookFloorScale').addEventListener('input', () => setLook({ floorScale: Number($('lookFloorScale').value) }));
  $('lookWeather').addEventListener('change', () => setLook({ weather: $('lookWeather').value }));
  $('lookShadows').addEventListener('change', () => setLook({ shadows: $('lookShadows').checked }));
  $('lookLog').checked = logDepth;
  if (logDepth) { $('lookAO').disabled = true; $('lookAO').parentElement.title = 'AO tidak tersedia saat presisi kedalaman tinggi menyala'; setLook({ ao: false }); }
  $('lookLog').addEventListener('change', () => {
    try { localStorage.setItem('sceneLogDepth', $('lookLog').checked ? '1' : '0'); } catch { /* tanpa penyimpanan */ }
    setInfo('Presisi kedalaman diubah. Simpan scene bila perlu, lalu muat ulang halaman (F5) agar berlaku.');
  });
  $('lookAO').addEventListener('change', () => {
    setLook({ ao: $('lookAO').checked });
    if ($('lookAO').checked) setInfo('Kualitas tinggi (AO) menambah beban render; matikan bila terasa berat saat Main atau merekam.');
  });
}

// ---------------------------------------------------------------- bantuan
const helpEl = $('help');
$('helpBtn').addEventListener('click', () => { helpEl.style.display = 'grid'; });
helpEl.addEventListener('click', (e) => { if (e.target === helpEl || e.target.id === 'helpClose') helpEl.style.display = 'none'; });
window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && helpEl.style.display === 'grid') { helpEl.style.display = 'none'; e.stopPropagation(); } }, true);

// ---------------------------------------------------------------- pengukuran performa dan kualitas otomatis
// CPU = waktu kerja JS + submit render per frame; GPU = waktu eksekusi GPU lewat EXT_disjoint_timer_query_webgl2
// (hanya tersedia di sebagian browser, terutama Chrome/Edge desktop). Tanpa itu, GPU tampil "n/a".
renderer.info.autoReset = false;
const glx = renderer.getContext();
const gpuExt = (() => { try { return glx.getExtension('EXT_disjoint_timer_query_webgl2'); } catch { return null; } })();
// GPU yang dipakai browser (nama mentah dari driver), supaya terlihat bila yang dipakai bukan kartu grafis.
const gpuName = (() => {
  try {
    const x = glx.getExtension('WEBGL_debug_renderer_info');
    const raw = x ? String(glx.getParameter(x.UNMASKED_RENDERER_WEBGL)) : String(glx.getParameter(glx.RENDERER));
    return raw.replace(/^ANGLE \((.*)\)$/, '$1').replace(/\(0x[0-9a-f]+\)/gi, '').replace(/Direct3D11.*$/i, '').replace(/,\s*$/, '').trim();
  } catch { return 'tidak diketahui'; }
})();
const gpuSoftware = /swiftshader|basic render|llvmpipe|software|microsoft basic/i.test(gpuName);
const gpuIntegrated = /intel\(r\)|uhd|iris|radeon\(tm\) graphics|vega \d+ graphics/i.test(gpuName) && !/arc|nvidia|geforce|rtx|gtx|radeon rx/i.test(gpuName);
const perfStat = { cpu: 0, gpu: null, frame: 0, calls: 0, tris: 0 };
const gpuQueries = [];
let perfOn = (() => { try { return localStorage.getItem('scenePerf') === '1'; } catch { return false; } })();
let perfDrawT = 0;
const ema = (old, v, k = 0.1) => (old ? old + (v - old) * k : v);

let gpuPoll = 0;
function gpuBegin() {
  // Pengukur waktu GPU hanya saat panel performa terbuka: kueri dan getParameter bisa memaksa sinkronisasi dengan GPU.
  if (!gpuExt || !perfOn || gpuQueries.length > 3) return null;
  const q = glx.createQuery();
  glx.beginQuery(gpuExt.TIME_ELAPSED_EXT, q);
  return q;
}
function gpuEnd(q) {
  if (q) glx.endQuery(gpuExt.TIME_ELAPSED_EXT);
  if (q) gpuQueries.push(q);
  if (!gpuQueries.length) return;
  gpuPoll += 1;
  if (gpuPoll % 6) return;                 // memeriksa hasil kueri juga sinkron; cukup sesekali
  const first = gpuQueries[0];
  if (!glx.getQueryParameter(first, glx.QUERY_RESULT_AVAILABLE)) return;
  const bad = glx.getParameter(gpuExt.GPU_DISJOINT_EXT);
  if (!bad) perfStat.gpu = ema(perfStat.gpu, glx.getQueryParameter(first, glx.QUERY_RESULT) / 1e6);
  glx.deleteQuery(first);
  gpuQueries.shift();
}

function setPerfPanel(on) {
  perfOn = on;
  try { localStorage.setItem('scenePerf', on ? '1' : '0'); } catch { /* tanpa penyimpanan */ }
  $('perf').style.display = on ? 'block' : 'none';
  $('perfChk').checked = on;
}
function drawPerf(now) {
  if (!perfOn || now - perfDrawT < 400) return;
  perfDrawT = now;
  const fps = 1000 / Math.max(perfStat.frame, 0.1);
  const gpu = perfStat.gpu;
  const worst = Math.max(perfStat.cpu, gpu || 0);
  const verdict = fps >= 55 ? 'Lancar'
    : (gpu !== null && gpu > perfStat.cpu * 1.3 ? 'Berat di GPU (kurangi piksel/bayangan)'
      : (perfStat.calls > 800 ? 'Berat di CPU (terlalu banyak draw call)'
        : (perfStat.cpu > (gpu || 0) * 1.3 ? (perfStat.logic > perfStat.submit ? 'Berat di CPU (logika permainan)' : 'Berat di CPU (pengiriman gambar ke GPU)') : 'Seimbang / dibatasi layar')));
  $('perf').innerHTML = `<span style="color:${gpuSoftware ? '#ff6b5f' : (gpuIntegrated ? '#ffc83d' : 'inherit')}">${gpuName}${gpuSoftware ? ' (TANPA GPU, lambat!)' : (gpuIntegrated ? ' (GPU bawaan prosesor)' : '')}</span><br><b>${fps.toFixed(0)} fps</b> · ${verdict}<br>CPU ${perfStat.cpu.toFixed(1)} ms (logika ${(perfStat.logic || 0).toFixed(1)}, gambar ${(perfStat.submit || 0).toFixed(1)}) · GPU ${gpu === null ? 'n/a' : `${gpu.toFixed(1)} ms`}<br>`
    + `${perfStat.calls} draw · ${(perfStat.tris / 1000).toFixed(0)}k segitiga · piksel ${renderer.getPixelRatio().toFixed(2)}x${QUALITY[quality].auto ? ` (otomatis ${Math.round(autoScale * 100)}%)` : ''}`
    + (worst > 33 ? '<br>Perlu diringankan' : '');
}
if (gpuSoftware || gpuIntegrated) setTimeout(() => setInfo(gpuSoftware ? `Browser memakai render perangkat lunak (${gpuName}), bukan kartu grafis. Aktifkan akselerasi perangkat keras di pengaturan browser (chrome://gpu).` : `Browser memakai ${gpuName}. Bila komputer punya kartu grafis terpisah, atur chrome.exe ke "Performa tinggi" di Pengaturan Windows > Tampilan > Grafik.`), 2500);
setPerfPanel(perfOn);
$('perfChk').addEventListener('change', () => setPerfPanel($('perfChk').checked));
window.addEventListener('keydown', (e) => { if (e.key === 'F3') { e.preventDefault(); setPerfPanel(!perfOn); } });

// Kualitas Otomatis: tiap 0,6 dtk bandingkan waktu frame dengan sasaran ~55 fps. Terlalu lambat -> turunkan kerapatan
// piksel; ringan beberapa detik berturut-turut -> naikkan pelan. Turun cepat, naik pelan, supaya tidak berayun.
let autoT = 0;
let autoOk = 0;
function stepAutoQuality(now) {
  if (!QUALITY[quality].auto || recording || recCounting || document.hidden) return;
  if (now - autoT < 600) return;
  autoT = now;
  const frame = perfStat.frame;
  if (frame > 21 && autoScale > 0.5) {
    autoScale = Math.max(0.5, autoScale - (frame > 40 ? 0.15 : 0.08));
    autoOk = 0;
    applyPixelRatio();
  } else if (frame < 18.5) {
    autoOk += 1;
    if (autoOk >= 6 && autoScale < 1) { autoScale = Math.min(1, autoScale + 0.05); autoOk = 0; applyPixelRatio(); }
  } else autoOk = 0;
}

// ---------------------------------------------------------------- lampu depan kendaraan (tema gelap)
// Saat tema gelap (cahaya <= 0,5, mis. Malam) tiga kendaraan terdekat dari kamera menyalakan dua lampu depan (SpotLight).
// Jumlah lampu dibuat tetap (kolam) supaya shader tidak dikompilasi ulang tiap berganti kendaraan; di luar tema gelap
// semua lampu dilepas dari scene.
const HEAD_MAX = 3;
const glowTex = (() => {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(255,248,220,1)'); grad.addColorStop(0.25, 'rgba(255,240,190,.55)'); grad.addColorStop(1, 'rgba(255,230,160,0)');
  g.fillStyle = grad; g.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
})();
const headPool = [];     // { spots:[SpotLight,SpotLight], targets:[Object3D,Object3D], actor }
function headPoolEntry(i) {
  if (!headPool[i]) {
    const spots = [0, 1].map(() => {
      const l = new THREE.SpotLight(0xfff0c8, 1400000, 3000, 0.5, 0.65, 2);
      l.castShadow = false;
      return l;
    });
    const glows = [0, 1].map(() => {
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
      sp.scale.setScalar(70);
      return sp;
    });
    const tails = [0, 1].map(() => {
      const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, color: 0xff2a1a, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false }));
      sp.scale.setScalar(40);
      return sp;
    });
    headPool[i] = { spots, glows, tails, targets: [new THREE.Object3D(), new THREE.Object3D()], actor: null };
    spots.forEach((l, k) => { l.target = headPool[i].targets[k]; });
  }
  return headPool[i];
}
function releaseHeadlights(e) {
  [...e.spots, ...e.glows, ...e.tails, ...e.targets].forEach((o) => { if (o.parent) o.parent.remove(o); });
  e.actor = null;
}
function isBraking(a) {
  const d = drivers.get(a.id);
  if (a === player && manual.has(a.id) || (a === player && !hasPath(a))) return !!(d && d.braking);
  const r = runners.get(a.id);
  return !!(r && (r.waitLeft > 0 || r.blockedT > 0 || r.finished));
}
const _hp = new THREE.Vector3();
function updateVehicleLights() {
  const dark = look.light !== undefined && look.light <= 0.5;
  const lit = (a) => a.lights === 'on' || (a.lights !== 'off' && dark);
  const list = [...actors.values()].filter((a) => a.kind === 'vehicle' && a.motion !== 'person' && !wrecked.has(a.id) && lit(a) && a.vehicle.forwardVec && a.vehicle.modelSize)
    .map((a) => ({ a, d: camera.position.distanceToSquared(a.root.getWorldPosition(_hp)) }))
    .sort((x, y) => x.d - y.d).slice(0, HEAD_MAX).map((x) => x.a);
  for (let i = 0; i < HEAD_MAX; i += 1) {
    const e = headPoolEntry(i);
    const a = list[i] || null;
    if (!a) { if (e.actor) releaseHeadlights(e); continue; }
    if (e.actor !== a) {
      if (e.actor) releaseHeadlights(e);
      e.actor = a;
      [...e.spots, ...e.glows, ...e.tails, ...e.targets].forEach((o) => a.root.add(o));
    }
    const v = a.vehicle;
    const f = v.forwardVec;
    const alongX = Math.abs(f.x) > Math.abs(f.z);
    const half = (alongX ? v.modelSize.x : v.modelSize.z) / 2;
    const width = alongX ? v.modelSize.z : v.modelSize.x;
    const lat = new THREE.Vector3(-f.z, 0, f.x);
    [-1, 1].forEach((side, k) => {
      const p = v.modelCentre.clone().addScaledVector(f, half * 0.96).addScaledVector(lat, side * width * 0.3);
      p.y = v.modelSize.y * 0.3;
      p.add(a.model.position);
      e.spots[k].position.copy(p);
      e.glows[k].position.copy(p);
      // Lampu belakang merah; lebih besar dan terang saat mengerem (pemain: rem/mundur; kendaraan berjalur: berhenti atau terhalang)
      const t = v.modelCentre.clone().addScaledVector(f, -half * 0.97).addScaledVector(lat, side * width * 0.32);
      t.y = v.modelSize.y * 0.32;
      t.add(a.model.position);
      e.tails[k].position.copy(t);
      const brake = isBraking(a);
      e.tails[k].scale.setScalar(brake ? 95 : 42);
      e.tails[k].material.opacity = brake ? 1 : 0.6;
      e.targets[k].position.copy(p).addScaledVector(f, 900).setY(0);
    });
  }
}

let fpsFrames = 0;
let fpsT = performance.now();
function tickFps(now) {
  fpsFrames += 1;
  if (now - fpsT < 1000) return;
  $('fps').textContent = `${Math.round((fpsFrames * 1000) / (now - fpsT))} fps`;
  fpsFrames = 0;
  fpsT = now;
}

// Panel Pengaturan dirapikan: tiap judul (h3) menjadi bagian yang bisa dilipat; keadaannya diingat. Kualitas dan
// Sensitivitas terbuka secara bawaan, sisanya tertutup supaya panel tidak panjang.
(function foldSettings() {
  const box = $('settings');
  const key = 'sceneSettingsOpen';
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(key) || '{}'); } catch { /* abaikan */ }
  const openByDefault = new Set(['Sensitivitas kamera', 'Kualitas grafis']);
  [...box.querySelectorAll('h3')].forEach((h3) => {
    const det = document.createElement('details');
    det.className = 'sec';
    const title = h3.textContent;
    det.open = title in saved ? saved[title] : openByDefault.has(title);
    const sum = document.createElement('summary');
    sum.textContent = title;
    det.appendChild(sum);
    let n = h3.nextSibling;
    box.insertBefore(det, h3);
    while (n && n.nodeName !== 'H3') { const nx = n.nextSibling; det.appendChild(n); n = nx; }
    h3.remove();
    det.addEventListener('toggle', () => {
      saved[title] = det.open;
      try { localStorage.setItem(key, JSON.stringify(saved)); } catch { /* tanpa penyimpanan */ }
    });
  });
})();

// ---------------------------------------------------------------- sensitivitas kamera
// Tiga penggeser (gerak WASD, mouse, zoom) berlaku di Bangun dan Main; pilihan disimpan di browser.
const sens = (() => {
  const d = { move: 0.7, mouse: 0.7, zoom: 0.7, steer: 1 };
  try { return { ...d, ...JSON.parse(localStorage.getItem('sceneSens') || '{}') }; } catch { return d; }
})();
function applySens() {
  orbit.rotateSpeed = sens.mouse;
  orbit.panSpeed = sens.mouse;
  orbit.zoomSpeed = sens.zoom;
  rig.sens = sens.mouse;
  rig.zoomMul = sens.zoom;
  rig.moveMul = sens.move;
  setSteerSensitivity(sens.steer);
  [['sensMove', 'move'], ['sensMouse', 'mouse'], ['sensZoom', 'zoom'], ['sensSteer', 'steer'], ['pSens', 'mouse']].forEach(([id, k]) => {
    $(id).value = sens[k];
    $(`${id}V`).textContent = `${Math.round(sens[k] * 100)}%`;
  });
}
[['sensMove', 'move'], ['sensMouse', 'mouse'], ['sensZoom', 'zoom'], ['sensSteer', 'steer'], ['pSens', 'mouse']].forEach(([id, k]) => {
  $(id).addEventListener('input', () => {
    sens[k] = Number($(id).value);
    applySens();
    try { localStorage.setItem('sceneSens', JSON.stringify(sens)); } catch { /* tanpa penyimpanan */ }
  });
});

// ---------------------------------------------------------------- navigasi kamera Bangun dan toolbar mengambang (R4)
const NAV_KEYS = new Set(['w', 'a', 's', 'd', 'q', 'e']);
const navKeys = new Set();
const navVel = new THREE.Vector3();
let navFast = false;
window.addEventListener('keyup', (e) => { navKeys.delete(e.key.toLowerCase()); navFast = e.shiftKey; });
window.addEventListener('blur', () => navKeys.clear());

// WASD menggeser kamera di tanah (relatif arah pandang), Q/E memutar mengelilingi titik bidik, Shift lebih cepat.
// Kecepatan mengikuti jarak kamera, jadi nyaman saat zoom jauh maupun dekat; berhenti dengan peredaman halus.
function stepNav(dt) {
  const want = new THREE.Vector3();
  const fwd = new THREE.Vector3().subVectors(orbit.target, camera.position);
  fwd.y = 0;
  if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, -1);
  fwd.normalize();
  const right = new THREE.Vector3(-fwd.z, 0, fwd.x);
  if (navKeys.has('w')) want.add(fwd);
  if (navKeys.has('s')) want.sub(fwd);
  if (navKeys.has('d')) want.add(right);
  if (navKeys.has('a')) want.sub(right);
  const speed = Math.max(250, camera.position.distanceTo(orbit.target) * 1.1) * (navFast ? 2.5 : 1) * sens.move;
  if (want.lengthSq() > 0) want.normalize().multiplyScalar(speed);
  navVel.lerp(want, 1 - Math.exp(-12 * dt));
  if (navVel.lengthSq() < 1) navVel.set(0, 0, 0);
  const delta = navVel.clone().multiplyScalar(dt);
  camera.position.add(delta);
  orbit.target.add(delta);
  const turn = ((navKeys.has('e') ? 1 : 0) - (navKeys.has('q') ? 1 : 0)) * 1.5 * sens.move * dt;
  if (turn) {
    const off = camera.position.clone().sub(orbit.target).applyAxisAngle(new THREE.Vector3(0, 1, 0), turn);
    camera.position.copy(orbit.target).add(off);
  }
}

// Toolbar di atas objek terpilih; posisi dihitung dari kotak tanah actor (murah), bukan dari seluruh meshnya.
const floatEl = $('floatbar');
function updateFloatbar() {
  const a = actors.get(selectedId);
  if (!a || playing || wizard || brickMode || pathMode || gizmo.dragging) { floatEl.style.display = 'none'; return; }
  const o = obbOf(a);
  const top = new THREE.Vector3(o.cx, a.size.y * a.root.scale.x, o.cz).project(camera);
  if (top.z > 1) { floatEl.style.display = 'none'; return; }
  $('fbVehicle').style.display = a.kind === 'vehicle' && !a.motion ? '' : 'none';
  floatEl.style.display = 'flex';
  const r = viewportEl.getBoundingClientRect();
  const w = floatEl.offsetWidth;
  const h = floatEl.offsetHeight;
  const x = THREE.MathUtils.clamp(((top.x + 1) / 2) * r.width, w / 2 + 8, r.width - w / 2 - 8);
  const y = Math.max(h + 14, ((1 - top.y) / 2) * r.height - 16);
  floatEl.style.left = `${x}px`;
  floatEl.style.top = `${y}px`;
}
$('fbVehicle').addEventListener('click', () => { const a = actors.get(selectedId); if (a) startWizard(a); });
let fbUndone = false;
$('fbColor').addEventListener('click', () => {
  const a = actors.get(selectedId);
  if (!a) return;
  $('fbColorInput').value = a.color || '#d83d35';
  $('fbColorInput').click();
});
$('fbColorInput').addEventListener('input', () => {
  const a = actors.get(selectedId);
  if (!a) return;
  if (!fbUndone) { pushUndo(); fbUndone = true; }
  applyColor(a, $('fbColorInput').value);
  if ($('pColor')) $('pColor').value = $('fbColorInput').value;
});
$('fbColorInput').addEventListener('change', () => { fbUndone = false; });

// ---------------------------------------------------------------- pengikatan UI
$('addBtn').addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', (e) => { addFiles([...e.target.files]); e.target.value = ''; });
$('mMove').addEventListener('click', () => setMode('translate'));
$('mRotate').addEventListener('click', () => setMode('rotate'));
$('mScale').addEventListener('click', () => setMode('scale'));
$('snap').addEventListener('change', applySnap);
$('edges').addEventListener('change', () => {
  edgesOn = $('edges').checked;
  actors.forEach((a) => setEdgesVisible(a.model, edgesOn));
});
$('aspect').addEventListener('change', updateFrame);
$('fitBtn').addEventListener('click', frameAll);
$('dupBtn').addEventListener('click', duplicateSelected);
$('delBtn').addEventListener('click', deleteSelected);
$('saveBtn').addEventListener('click', () => {
  if (!actors.size) { setInfo('Scene masih kosong.'); return; }
  download('kota.scene.json', JSON.stringify(sceneToJSON()));
  setInfo('Scene disimpan.');
});
$('loadBtn').addEventListener('click', () => $('sceneInput').click());
$('sceneInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try { await loadSceneJSON(JSON.parse(await file.text())); } catch (err) {
    console.error(err);
    setInfo(`Gagal memuat scene: ${err.message || err}`);
  }
});

window.addEventListener('keydown', (e) => {
  if (playing) { playKey(e, true); return; }
  const tag = (document.activeElement && document.activeElement.tagName) || '';
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  const k = e.key.toLowerCase();
  if (wizard) {
    if (k === 'escape') closeWizard();
    else if (k === 'enter') $('wizNext').click();
    return;
  }
  if (placing) {
    if (k === 'escape') { cancelPlacing(); return; }
    if (k === 'r') { placing.yaw += e.shiftKey ? -90 : 90; updateGhost(); return; }
  }
  if (k === 'tab' && !e.ctrlKey && !e.altKey && !e.metaKey) { e.preventDefault(); enterPlay(); return; }     // Tab: langsung Main
  if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
  if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); redo(); return; }
  if ((e.ctrlKey || e.metaKey) && k === 'd') { e.preventDefault(); duplicateSelected(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (NAV_KEYS.has(k)) { navKeys.add(k); navFast = e.shiftKey; return; }
  const cur = actors.get(selectedId);
  if (brickMode && cur && selPart !== null) {
    const arrows = { arrowleft: ['x', -1], arrowright: ['x', 1], arrowup: ['z', -1], arrowdown: ['z', 1], pageup: ['y', 1], pagedown: ['y', -1] };
    if (arrows[k]) { e.preventDefault(); nudge(cur, selPart, ...arrows[k]); return; }
    if (k === 'delete' || k === 'backspace') { hidePart(cur, selPart); return; }
    if (k === 'escape') { selPart = null; renderProps(); return; }
  }
  if (pathMode) {
    if (k === 'delete' || k === 'backspace') { removePathPoint(cur, selPoint); return; }
    if (k === 'escape') { setPathMode(false); return; }
  }
  if (brickMode && k === 'escape') { setBrickMode(false); return; }
  if (k === 'g' || k === '1') setMode('translate');
  else if (k === 'r' || k === '2') setMode('rotate');
  else if (k === '3') setMode('scale');
  else if (k === 'f') focusSelected();
  else if (k === 'home') frameAll();
  else if (k === 'delete' || k === 'backspace') deleteSelected();
  else if (k === 'escape') select(null);
});

// Seret-lepas berkas.
let dragDepth = 0;
const dropEl = $('drop');
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth += 1; dropEl.style.display = 'grid'; });
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) dropEl.style.display = 'none'; });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0; dropEl.style.display = 'none';
  const files = [...e.dataTransfer.files].filter((f) => /\.(mpd|ldr|io|dat)$/i.test(f.name));
  if (files.length) addFiles(files); else setInfo('Berkas tidak dikenali. Pakai .mpd, .ldr, atau .io.');
});

// Perairan: pelat biru bening 1920 x 1920 x 8 LDU dari segiempat LDraw langsung (tanpa part, supaya ringan; 3x3 pelat dasar
// berstud membuat halaman macet saat diurai dan digambar).
const WATER_LDR = (() => {
  const h = 960;
  const quad = (a, b, c, d) => `4 43 ${[a, b, c, d].map((p) => p.join(' ')).join(' ')}`;
  const T = [[-h, -8, -h], [h, -8, -h], [h, -8, h], [-h, -8, h]];
  const B = T.map(([x, , z]) => [x, 0, z]);
  return ['0 Perairan', quad(...T), quad(B[0], B[1], B[2], B[3]),
    quad(T[0], T[1], B[1], B[0]), quad(T[1], T[2], B[2], B[1]), quad(T[2], T[3], B[3], B[2]), quad(T[3], T[0], B[0], B[3])].join(String.fromCharCode(10)) + String.fromCharCode(10);
})();

// Model bawaan dari models/manifest.json.
fetch('models/manifest.json').then((r) => r.json()).then((names) => {
  const sel = $('builtin');
  names.forEach((n) => {
    const o = document.createElement('option');
    o.value = n; o.textContent = n.replace(/\.[^.]+$/, '');
    sel.appendChild(o);
  });
  palette.refresh();
}).catch(() => { $('builtin').style.display = 'none'; });
async function addBuiltinInner(name) {
  if (!name) return;
  if (name === '__water') {
    setBusy('Menyiapkan perairan...');
    try {
      await addModelFromText(WATER_LDR, 'Perairan');
      const a = [...actors.values()].pop();
      if (a) setActorKind(a, 'water');
    } catch (err) { console.error(err); setInfo(`Gagal menambah perairan: ${err.message || err}`); } finally { setBusy(''); }
    return;
  }
  if (name.startsWith('__ob_')) {
    const ob = OBSTACLES[name.slice(5)];
    if (!ob) return;
    await addModelFromText(ob.ldr, ob.label);
    const a = [...actors.values()].pop();
    if (a) { a.collide = ob.ramp ? 'ghost' : 'solid'; a.ramp = !!ob.ramp; a.noAuto = true; if (ob.ramp) a.root.scale.setScalar(1.5);
      if (ob.zone) {
        a.zone = JSON.parse(JSON.stringify(ob.zone));
        a.collide = a.zone.solid && a.zone.solid.length ? 'solid' : 'ghost';
        if (ob.spin) a.spin = { ...SPIN_DEFAULT(), ...ob.spin, parts: [...ob.spin.parts] };
        a.root.scale.setScalar(ob.scale || 1);
        repaint(a);
        renderProps();
        setInfo(`${a.name} ditambahkan (${ZONE_HELP[a.zone.kind]}).`);
      }
      if (ob.hazard) { a.hazard = { ...ob.hazard }; a.spin = { ...SPIN_DEFAULT(), ...ob.spin, parts: [...ob.spin.parts] }; a.collide = 'solid'; a.root.scale.setScalar(ob.scale || 1); } renderProps(); setInfo(`${a.name} ditambahkan sebagai rintangan${ob.zone ? ` (${ZONE_HELP[a.zone.kind]})` : ob.hazard ? ' (bahaya bergerak: menghancurkan kendaraan saat Main)' : ob.ramp ? ' (ramp: kendaraan naik dan melompat saat Main)' : ' (Tabrakan: Padat)'}. Geser dan putar di tengah jalan.`); }
    return;
  }
  if (name === '__map_carnival') { await loadCarnival(); return; }
  if (name.startsWith('__npc_')) {
    const key = name.slice(6);
    const role = NPC_ROLES[key];
    if (!role) return;
    setBusy('Menyiapkan NPC...');
    try {
      await addModelFromText(role.ldr, role.label);
      const a = [...actors.values()].pop();
      if (a) {
        setActorKind(a, 'person');
        a.npc = { ...NPC_DEFAULT(), role: key };
        a.root.scale.setScalar(role.scale);
        renderProps();
        setInfo(`${a.name} ditambahkan sebagai NPC: berjalan, melambai, dan bekerja sendiri saat Main (atur kegiatan di panel NPC).`);
      }
    } catch (err) { console.error(err); setInfo(`Gagal menambah NPC: ${err.message || err}`); } finally { setBusy(''); }
    return;
  }
  if (name === '__minifig' || name === '__minifig_cape') {
    setBusy('Menyiapkan orang...');
    try {
      await addModelFromText(name === '__minifig_cape' ? MINIFIG_CAPE_LDR : MINIFIG_LDR, name === '__minifig_cape' ? 'Orang berjubah' : 'Orang');
      const a = [...actors.values()].pop();
      if (a) setActorKind(a, 'person');
    } catch (err) { console.error(err); setInfo(`Gagal menambah orang: ${err.message || err}`); } finally { setBusy(''); }
    return;
  }
  try {
    setBusy(`Mengunduh ${name}...`);
    const res = await fetch(`models/${encodeURIComponent(name)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    await addModelFromText(text, name.replace(/\.[^.]+$/, ''));
  } catch (err) {
    console.error(err);
    setInfo(`Gagal mengambil ${name}: ${err.message || err}`);
    setBusy('');
  }
}
/** Menambah item bawaan/berkas manifest; `at` = { x, z, yaw } bila pengguna memilih tempatnya. */
async function addBuiltin(name, at = null) {
  placeAt = at;
  try { await addBuiltinInner(name); } finally { placeAt = null; }
}
$('builtin').addEventListener('change', async (e) => {
  const name = e.target.value;
  e.target.value = '';
  await addBuiltin(name);
});

// ================================================================ Pustaka, mode tempel, geser, dan pilih banyak
// Gaya game strategi (Age of Empires): klik kartu di pustaka, bayangan model mengikuti kursor di tanah (menempel ke
// kisi), klik untuk menaruh, R memutar, Esc atau klik kanan selesai. Objek digeser langsung dengan menyeretnya;
// seret kotak di tempat kosong memilih banyak objek sekaligus.
const multiBoxes = new Map();   // id actor terpilih bersama -> { helper, box }
function syncMultiBoxes() {
  const keep = multi.size >= 2;
  multiBoxes.forEach((m, id) => {
    if (keep && multi.has(id)) return;
    scene.remove(m.helper);
    m.helper.geometry?.dispose?.();
    multiBoxes.delete(id);
  });
  if (!keep) return;
  multi.forEach((id) => {
    if (multiBoxes.has(id)) return;
    const a = actors.get(id);
    if (!a) return;
    const box = worldBox(a).clone();
    const helper = new THREE.Box3Helper(box, 0xffd400);
    scene.add(helper);
    multiBoxes.set(id, { helper, box });
  });
}
function selectMany(ids) {
  const list = ids.filter((id) => actors.has(id));
  if (list.length <= 1) { select(list[0] || null); return; }
  select(list[0]);
  list.forEach((id) => multi.add(id));
  gizmo.detach();
  syncMultiBoxes();
  refreshList();
  setInfo(`${list.length} objek terpilih: seret untuk menggeser bersama, Del menghapus, Ctrl+D menggandakan.`);
}
function toggleMulti(id) {
  const cur = new Set(multi.size ? multi : (selectedId ? [selectedId] : []));
  if (cur.has(id)) cur.delete(id); else cur.add(id);
  selectMany([...cur]);
}

// ---- isi pustaka
const mineItems = [];
function currentItems() {
  const out = [];
  [...$('builtin').options].forEach((o) => {
    if (!o.value) return;
    const label = o.textContent.replace(/^(Rintangan|Bahaya|NPC|Zona|Peta):\s*/, '');
    out.push({ id: o.value, name: o.value, label, cat: categoryOf(o.value, o.textContent), kind: 'builtin' });
  });
  return out.concat(mineItems);
}
const libTextCache = new Map();
async function libText(item) {
  if (libTextCache.has(item.id)) return libTextCache.get(item.id);
  let text = null;
  if (item.kind === 'mine') text = item.text;
  else if (item.name === '__minifig') text = MINIFIG_LDR;
  else if (item.name === '__minifig_cape') text = MINIFIG_CAPE_LDR;
  else if (item.name === '__water') text = WATER_LDR;
  else if (item.name.startsWith('__ob_')) { const ob = OBSTACLES[item.name.slice(5)]; text = ob && ob.ldr; }
  else if (item.name.startsWith('__npc_')) { const r = NPC_ROLES[item.name.slice(6)]; text = r && r.ldr; }
  else if (!item.name.startsWith('__')) {
    const res = await fetch(`models/${encodeURIComponent(item.name)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    text = await res.text();
  }
  if (text == null) throw new Error('item ini tidak punya model');
  libTextCache.set(item.id, text);
  return text;
}
function rememberMine(label, text) {
  const rid = `${label}|${text.length}`;
  if (mineItems.some((m) => m.rid === rid)) return;
  mineItems.push({ id: `mine:${rid}`, rid, name: label, label, cat: 'saya', kind: 'mine', text });
  myModels.put({ id: rid, label, text, added: Date.now() });
  palette.refresh();
}
const palette = createPalette({
  root: $('palette'),
  items: currentItems,
  loadText: libText,
  onPick: (item) => pickItem(item),
  onRemove: (item) => {
    const i = mineItems.indexOf(item);
    if (i >= 0) mineItems.splice(i, 1);
    myModels.remove(item.rid);
    palette.refresh();
  },
});
myModels.all().then((list) => {
  list.sort((a, b) => (a.added || 0) - (b.added || 0)).forEach((r) => {
    mineItems.push({ id: `mine:${r.id}`, rid: r.id, name: r.label, label: r.label, cat: 'saya', kind: 'mine', text: r.text });
  });
  palette.refresh();
});
function setLeftTab(t) {
  $('left').dataset.tab = t;
  $('tabLib').classList.toggle('on', t === 'lib');
  $('tabActors').classList.toggle('on', t === 'actors');
}
$('tabLib').addEventListener('click', () => setLeftTab('lib'));
$('tabActors').addEventListener('click', () => setLeftTab('actors'));

// ---- mode tempel
let placing = null;             // { item, yaw, x, z, ghost, token, adding }
const ghostMats = new Map();
function ghostMat(m) {
  let g = ghostMats.get(m);
  if (!g) { g = m.clone(); g.transparent = true; g.opacity = 0.5; g.depthWrite = false; ghostMats.set(m, g); }
  return g;
}
function itemScale(item) {
  if (item.name.startsWith('__ob_')) { const ob = OBSTACLES[item.name.slice(5)]; return ob ? (ob.ramp ? 1.5 : (ob.scale || 1)) : 1; }
  if (item.name.startsWith('__npc_')) { const r = NPC_ROLES[item.name.slice(6)]; return r ? r.scale : 1; }
  return 1;
}
function pickItem(item) {
  if (item.name.startsWith('__map_')) { addBuiltin(item.name); return; }
  if (placing && placing.item.id === item.id) { cancelPlacing(); return; }
  startPlacing(item);
}
async function startPlacing(item) {
  cancelPlacing(true);
  if (brickMode) setBrickMode(false);
  if (pathMode) setPathMode(false);
  if (wizard) closeWizard();
  select(null);
  const token = {};
  placing = { item, yaw: 0, x: orbit.target.x, z: orbit.target.z, ghost: null, token, adding: false };
  document.body.classList.add('placing');
  palette.setActive(item.id);
  setModeTabs();
  setInfo(`Menaruh ${item.label}: klik di peta untuk menaruh, R memutar, Esc atau klik kanan selesai.`);
  try {
    const text = await libText(item);
    const model = await parseLDraw(text);
    if (!placing || placing.token !== token) { model.traverse((n) => { if (n.geometry) n.geometry.dispose(); }); return; }
    const root = new THREE.Group();
    root.add(model);
    model.traverse((n) => {
      if (n.isLineSegments) { n.visible = false; return; }
      if (!n.isMesh) return;
      n.castShadow = false;
      n.receiveShadow = false;
      n.material = Array.isArray(n.material) ? n.material.map(ghostMat) : ghostMat(n.material);
    });
    root.scale.setScalar(itemScale(item));
    scene.add(root);
    placing.ghost = root;
    updateGhost();
  } catch (err) {
    console.error(err);
    setInfo(`Gagal menyiapkan ${item.label}: ${err.message || err}`);
    if (placing && placing.token === token) cancelPlacing(true);
  }
}
function updateGhost() {
  if (!placing || !placing.ghost) return;
  placing.ghost.position.set(placing.x, 0, placing.z);
  placing.ghost.rotation.y = THREE.MathUtils.degToRad(placing.yaw);
}
function cancelPlacing(silent = false) {
  if (!placing) return;
  const g = placing.ghost;
  if (g) { scene.remove(g); g.traverse((n) => { if (n.geometry) n.geometry.dispose(); }); }
  placing = null;
  document.body.classList.remove('placing');
  palette.setActive(null);
  setModeTabs();
  if (!silent) setInfo('Selesai menaruh.');
}
async function placeNow(e) {
  if (!placing || !placing.ghost || placing.adding) return;
  const g = groundPoint(e);
  if (!g) return;
  const [x, z] = snapXZ(g);
  const item = placing.item;
  const at = { x, z, yaw: placing.yaw };
  placing.adding = true;
  try {
    if (item.kind === 'mine') {
      placeAt = at;
      try { await addModelFromText(item.text, item.label); } finally { placeAt = null; }
    } else {
      await addBuiltin(item.name, at);
    }
  } finally {
    if (placing) placing.adding = false;
  }
  select(null);     // gizmo tidak muncul selagi masih menempel; model yang baru ditaruh bisa langsung diseret
}
renderer.domElement.addEventListener('contextmenu', (e) => e.preventDefault());

// ---- seret kartu ke peta, geser objek, seret kotak
let libDrag = null;
let dragArm = null;
let rubber = null;
let rightDown = null;
const rubberEl = $('rubber');
$('palette').addEventListener('palettedrag', (e) => { libDrag = { item: e.detail.item, x: e.detail.x, y: e.detail.y, started: false }; });

function actorIdAt(e) {
  const r = renderer.domElement.getBoundingClientRect();
  ndc.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  const hits = raycaster.intersectObjects([...actors.values()].map((x) => x.root), true).filter((h) => isShown(h.object));
  if (!hits.length) return null;
  let o = hits[0].object;
  while (o && !o.userData.actorId) o = o.parent;
  return o ? o.userData.actorId : null;
}

// Capture di kontainer viewport: berjalan sebelum OrbitControls dan gizmo di canvas.
viewportEl.addEventListener('pointerdown', (e) => {
  if (playing) return;
  if (e.button === 2) { rightDown = { x: e.clientX, y: e.clientY }; return; }
  if (e.button !== 0) return;
  orbit.mouseButtons.LEFT = e.altKey ? THREE.MOUSE.ROTATE : -1;
  if (e.altKey || placing || wizard || pathMode || brickMode || gizmo.axis || e.target !== renderer.domElement) return;
  const id = actorIdAt(e);
  if (id) {
    const g = groundPoint(e);
    if (!g) return;
    const ids = multi.has(id) ? [...multi] : [id];
    dragArm = {
      id, ids, start: g, moved: false, x: e.clientX, y: e.clientY,
      origins: new Map(ids.map((i) => [i, { x: actors.get(i).root.position.x, z: actors.get(i).root.position.z }])),
      boxes: new Map(),
    };
  } else {
    rubber = { x: e.clientX, y: e.clientY, moved: false, add: e.shiftKey };
  }
}, true);

window.addEventListener('pointermove', (e) => {
  if (libDrag && !libDrag.started && Math.hypot(e.clientX - libDrag.x, e.clientY - libDrag.y) > 8) {
    libDrag.started = true;
    startPlacing(libDrag.item);
  }
  if (placing && e.target === renderer.domElement) {
    const g = groundPoint(e);
    if (g) { [placing.x, placing.z] = snapXZ(g); updateGhost(); }
  }
  if (dragArm) {
    if (!dragArm.moved) {
      if (Math.hypot(e.clientX - dragArm.x, e.clientY - dragArm.y) < 5) return;
      dragArm.moved = true;
      pushUndo();
      if (!multi.has(dragArm.id) && selectedId !== dragArm.id) select(dragArm.id);
      multiBoxes.forEach((m, id) => dragArm.boxes.set(id, m.box.clone()));
    }
    const g = groundPoint(e);
    if (!g) return;
    const o = dragArm.origins.get(dragArm.id);
    const [sx, sz] = snapXZ({ x: o.x + (g.x - dragArm.start.x), z: o.z + (g.z - dragArm.start.z) });
    const dx = sx - o.x;
    const dz = sz - o.z;
    dragArm.ids.forEach((i) => {
      const a = actors.get(i);
      const oo = dragArm.origins.get(i);
      if (a) { a.root.position.x = oo.x + dx; a.root.position.z = oo.z + dz; }
    });
    dragArm.boxes.forEach((b, id) => { const m = multiBoxes.get(id); if (m) m.box.copy(b).translate(new THREE.Vector3(dx, 0, dz)); });
    syncProps();
    return;
  }
  if (rubber) {
    if (!rubber.moved && Math.hypot(e.clientX - rubber.x, e.clientY - rubber.y) < 5) return;
    rubber.moved = true;
    const vr = viewportEl.getBoundingClientRect();
    rubberEl.style.display = 'block';
    rubberEl.style.left = `${Math.min(rubber.x, e.clientX) - vr.left}px`;
    rubberEl.style.top = `${Math.min(rubber.y, e.clientY) - vr.top}px`;
    rubberEl.style.width = `${Math.abs(e.clientX - rubber.x)}px`;
    rubberEl.style.height = `${Math.abs(e.clientY - rubber.y)}px`;
  }
});

window.addEventListener('pointerup', (e) => {
  if (libDrag) {
    const d = libDrag;
    libDrag = null;
    if (d.started) {
      if (e.target === renderer.domElement) placeNow(e).then(() => cancelPlacing(true));
      else cancelPlacing(true);
    }
  }
  if (e.button === 2 && rightDown) {
    const moved = Math.hypot(e.clientX - rightDown.x, e.clientY - rightDown.y);
    rightDown = null;
    if (moved < 5 && placing) cancelPlacing();
  }
  if (dragArm) {
    const was = dragArm;
    dragArm = null;
    if (was.moved) { was.boxes.clear(); refreshList(); return; }
  }
  if (rubber) {
    const rb = rubber;
    rubber = null;
    rubberEl.style.display = 'none';
    if (!rb.moved) return;
    const r = renderer.domElement.getBoundingClientRect();
    const x0 = Math.min(rb.x, e.clientX); const x1 = Math.max(rb.x, e.clientX);
    const y0 = Math.min(rb.y, e.clientY); const y1 = Math.max(rb.y, e.clientY);
    const ids = rb.add ? [...(multi.size ? multi : (selectedId ? [selectedId] : []))] : [];
    const c = new THREE.Vector3();
    actors.forEach((a) => {
      const b = worldBox(a);
      if (b.isEmpty()) return;
      b.getCenter(c).project(camera);
      if (c.z > 1) return;
      const sx = r.left + ((c.x + 1) / 2) * r.width;
      const sy = r.top + ((1 - c.y) / 2) * r.height;
      if (sx >= x0 && sx <= x1 && sy >= y0 && sy <= y1 && !ids.includes(a.id)) ids.push(a.id);
    });
    if (ids.length) selectMany(ids); else select(null);
  }
});

// ---------------------------------------------------------------- loop
restoreSounds();
loadWheelIds();
bindLookUI();
applySens();
setQuality(quality);
setModeTabs();
if (welcomeWanted()) showWelcome();
setMode('translate');
applySnap();
resize();
refreshList();
let lastT = performance.now();
let shadowTick = 0;
let editShadowSig = '';
function frame() {
  const now = performance.now();
  // Saat merekam, gambar dibatasi ke laju rekam (mis. 30 fps) supaya jarak antar-frame rata dan beban GPU turun.
  if (recorder.active && now - lastT < recorder.interval - 1.5) { requestAnimationFrame(frame); return; }
  perfStat.frame = ema(perfStat.frame, Math.min(now - lastT, 200), 0.1);
  renderer.info.reset();
  tickFps(now);
  const dt = Math.min((now - lastT) / 1000, 0.1);
  lastT = now;
  lodTick(now);
  if (!playing && !wizard && orbit.enabled && (navKeys.size || navVel.lengthSq() > 0)) stepNav(dt);
  updateFloatbar();
  if (wizard) {
    if (wizard.test) stepWizardTest(dt);
    if (wizard.step >= 2) updateWizardLabels(); else $('wizLabels').textContent = '';
  }
  if (testing) {
    testing.t += dt;
    // Menggelinding di tempat sambil membelokkan roda depan kiri-kanan.
    rollWheels(testing.actor.vehicle, 150 * dt, 0.5 * Math.sin(testing.t * 1.6));
  }
  if (playing && !paused) {
    stepPlay(dt);
    shadowTick += 1;
    // Bermain: bayangan 30x per detik cukup, 20x bila frame berat (>18 ms) supaya gerak tetap lancar.
    // Merekam: SETIAP frame. Bayangan yang diperbarui jarang tertinggal dari benda yang bergerak lalu melompat, dan
    // di video lompatan itu tampak sebagai bayangan berkedip.
    if (recording || shadowTick % (perfStat.frame > 18 ? 3 : 2) === 0) renderer.shadowMap.needsUpdate = true;
  }
  if (!playing) {
    // Bangun: bayangan dihitung ulang hanya bila posisi/ukuran actor berubah (atau tiap ~0,5 dtk untuk perubahan lain).
    shadowTick += 1;
    let sig = `${actors.size}`;
    actors.forEach((a) => { sig += `|${a.id}:${a.root.position.x.toFixed(1)},${a.root.position.z.toFixed(1)},${a.root.rotation.y.toFixed(3)},${a.root.scale.x.toFixed(3)},${a.root.visible}`; });
    if (sig !== editShadowSig || shadowTick % 30 === 0 || gizmo.dragging) { editShadowSig = sig; renderer.shadowMap.needsUpdate = true; }
  }
  updatePathVisuals();
  actors.forEach((a) => { if (a.id === selectedId) a.helpers.forEach((h) => h.update()); });
  const sa = actors.get(selectedId);
  const sp = sa && brickMode && selPart !== null ? sa.parts[selPart] : null;
  partHelper.visible = !!sp && !recording;
  pathGroup.visible = !recording;
  if (sp) partHelper.setFromObject(sp);
  if (!playing) orbit.update();
  updateVehicleLights();
  const pulse = 0.75 + 0.3 * Math.sin(now / 240);
  actors.forEach((a) => { if (a.glowMats && a.glowMats.length) a.glowMats.forEach((m) => { m.emissiveIntensity = pulse; }); });
  looks.tick(dt);
  if (playing && audio.ctx) audio.setRain(look.mode !== 'cove' && look.weather === 'rain' ? 1 : 0);
  const tLogic = performance.now();
  const gq = gpuBegin();
  looks.render();
  gpuEnd(gq);
  const tEnd = performance.now();
  if (recorder.active) recorder.capture(tEnd);
  perfStat.cpu = ema(perfStat.cpu, tEnd - now);
  perfStat.logic = ema(perfStat.logic, tLogic - now);
  perfStat.submit = ema(perfStat.submit, tEnd - tLogic);
  perfStat.calls = renderer.info.render.calls;
  perfStat.tris = renderer.info.render.triangles;
  drawPerf(now);
  stepAutoQuality(now);
  requestAnimationFrame(frame);
}
frame();

// Untuk pengujian dan debug dari console.
window.__scene = { renderer, drivers, sources, bakeEdits, editPartFn: null, passState, looks, getLook: () => look, setLook, recorder, getLastRecording: () => lastRecording, startRecording, stopRecording, audio, soundLib, addSounds, runners, manual, pathState: () => ({ pathMode, selPoint }), setPathMode, addPathPoint, rig, cameras, saveCamera, THREE, enterPlay, exitPlay, keys, getPlay: () => ({ playing, player, drivers }), stepPlay, setBrickMode, editPart, getSel: () => ({ selectedId, selPart, brickMode }), pickPart: (i) => { selPart = i; renderProps(); }, actors, scene, camera, orbit, sceneToJSON, loadSceneJSON, addModelFromText, select };
