import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { LDrawLoader } from 'three/addons/loaders/LDrawLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

const PARTS_LIBRARY_PATH = 'https://raw.githubusercontent.com/gkjohnson/ldraw-parts-library/master/complete/ldraw/';
const STUDIO_COLOR = 0xdeebed;
const SEQUENTIAL_OVERLAP = 0.15;
const ASPECT_PRESETS = {
  '9:16': { w: 1080, h: 1920 },
  '16:9': { w: 1920, h: 1080 },
  '4:5': { w: 1080, h: 1350 },
  '1:1': { w: 1080, h: 1080 },
};

// --- DOM refs ---
const statusPillEl = document.getElementById('statusPill');
const dropEl = document.getElementById('drop');
const fileInput = document.getElementById('fileInput');
const autoRotateEl = document.getElementById('autoRotate');
const speedEl = document.getElementById('speed');
const cameraFollowEl = document.getElementById('cameraFollow');
const pieceSpeedEl = document.getElementById('pieceSpeed');
const scatterLayoutEl = document.getElementById('scatterLayout');
const resetViewBtn = document.getElementById('resetView');
const prepareAllBtn = document.getElementById('prepareAll');
const prepareSelectedBtn = document.getElementById('prepareSelected');
const playPauseBtn = document.getElementById('playPauseAssembly');
const restartBtn = document.getElementById('restartAssembly');
const stopBtn = document.getElementById('stopAssembly');
const soundEnabledEl = document.getElementById('soundEnabled');
const clearSelectionBtn = document.getElementById('clearSelection');
const selectionCountEl = document.getElementById('selectionCount');
const colorSelectEl = document.getElementById('colorSelect');
const applyColorBtn = document.getElementById('applyColor');
const colorThemeEl = document.getElementById('colorTheme');
const showEdgesEl = document.getElementById('showEdges');
const lockGroundOrbitEl = document.getElementById('lockGroundOrbit');
const materialRoughnessEl = document.getElementById('materialRoughness');
const exposureEl = document.getElementById('exposure');
const backgroundColorPickerEl = document.getElementById('backgroundColorPicker');
const watermarkTextEl = document.getElementById('watermarkText');
const watermarkFontEl = document.getElementById('watermarkFont');
const watermarkBoldEl = document.getElementById('watermarkBold');
const watermarkItalicEl = document.getElementById('watermarkItalic');
const watermarkUnderlineEl = document.getElementById('watermarkUnderline');
const watermarkColorEl = document.getElementById('watermarkColor');
const watermarkSizeEl = document.getElementById('watermarkSize');
const watermarkPlacementEl = document.getElementById('watermarkPlacement');
const clearWatermarkBtn = document.getElementById('clearWatermark');
const recordAspectEl = document.getElementById('recordAspect');
const autoAssembleOnRecordEl = document.getElementById('autoAssembleOnRecord');
const recordToggleBtn = document.getElementById('recordToggle');
const recordIndicatorEl = document.getElementById('recordIndicator');
const recordTimerEl = document.getElementById('recordTimer');
const canvasFrameEl = document.getElementById('canvasFrame');
const modelChooserEl = document.getElementById('modelChooser');
const modelChoicesEl = document.getElementById('modelChoices');
const panelEl = document.getElementById('panel');
const collapseToggleEl = document.getElementById('collapseToggle');

// --- Scene setup ---
const scene = new THREE.Scene();
scene.background = new THREE.Color(STUDIO_COLOR);

const camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 0.1, 5000);
camera.position.set(150, 150, 250);

const renderer = new THREE.WebGLRenderer({
  antialias: true,
  preserveDrawingBuffer: true, // required for smooth canvas.captureStream() recording — avoids extra internal readback copies
  powerPreference: 'high-performance',
});
renderer.setPixelRatio(window.devicePixelRatio);
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.shadowMap.autoUpdate = false; // recompute only on demand (see animate loop) so orbiting a static model doesn't redo the shadow pass every frame
renderer.toneMapping = THREE.ACESFilmicToneMapping;
canvasFrameEl.appendChild(renderer.domElement);

const pmremGenerator = new THREE.PMREMGenerator(renderer);
scene.environment = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;
pmremGenerator.dispose();

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;

renderer.toneMappingExposure = 0.85;

const dirLight = new THREE.DirectionalLight(0xffffff, 0.6);
dirLight.position.set(200, 300, 200);
dirLight.castShadow = true;
dirLight.shadow.mapSize.set(1024, 1024);
dirLight.shadow.camera.left = -400;
dirLight.shadow.camera.right = 400;
dirLight.shadow.camera.top = 400;
dirLight.shadow.camera.bottom = -400;
scene.add(dirLight);

const groundMat = new THREE.MeshStandardMaterial({ color: STUDIO_COLOR, roughness: 1, metalness: 0 });
const ground = new THREE.Mesh(new THREE.PlaneGeometry(4000, 4000), groundMat);
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
ground.visible = false;
scene.add(ground);

const rotationPivot = new THREE.Group();
scene.add(rotationPivot);

// --- State ---
let model = null;
let modelMaxDim = 100;
let explodeParts = [];
let explodeState = null;
let assemblyPhase = 'idle'; // 'idle' | 'ready' | 'playing' | 'paused' | 'done'
let currentAssemblyScope = null; // null = whole model, or an array of Part nodes
let perPartDuration = parseFloat(pieceSpeedEl.value);
let currentAspectKey = 'window';
let ldrawColorPalette = [];
let audioCtx = null;
let currentRoughness = parseFloat(materialRoughnessEl.value);

const selectedParts = new Set();
const raycaster = new THREE.Raycaster();
const pointerNDC = new THREE.Vector2();
let pointerDownPos = null;

let watermarkMesh = null;

let mediaRecorder = null;
let recordedChunks = [];
let recordTimerInterval = null;
let recordStartTime = 0;

function setStatus(text, state) {
  statusPillEl.textContent = text;
  statusPillEl.classList.remove('state-loading', 'state-ready', 'state-error', 'state-recording');
  if (state) statusPillEl.classList.add(`state-${state}`);
}

function frameCameraToBox(box) {
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z) || 1;

  const vFov = THREE.MathUtils.degToRad(camera.fov);
  const hFov = 2 * Math.atan(Math.tan(vFov / 2) * camera.aspect);
  const distForHeight = size.y / 2 / Math.tan(vFov / 2);
  const distForWidth = size.x / 2 / Math.tan(hFov / 2);
  const dist = Math.max(distForHeight, distForWidth) * 1.35 + maxDim * 0.5;

  const dir = new THREE.Vector3(1, 0.7, 1).normalize();
  camera.position.copy(center).addScaledVector(dir, dist);
  camera.near = Math.max(0.01, maxDim / 100);
  camera.far = maxDim * 20;
  camera.updateProjectionMatrix();
  controls.target.copy(center);
  controls.update();
}

function frameCameraToBoxAroundAnchor(box, anchor) {
  let maxDist = 0.001;
  const corner = new THREE.Vector3();
  BOX_CORNER_OFFSETS.forEach(([fx, fy, fz]) => {
    corner.set(fx ? box.max.x : box.min.x, fy ? box.max.y : box.min.y, fz ? box.max.z : box.min.z);
    const d = corner.distanceTo(anchor);
    if (d > maxDist) maxDist = d;
  });

  const vFov = THREE.MathUtils.degToRad(camera.fov);
  const hFov = 2 * Math.atan(Math.tan(vFov / 2) * camera.aspect);
  const minHalfFov = Math.min(vFov, hFov) / 2;
  const dist = maxDist / Math.sin(minHalfFov) * 1.05 + maxDist * 0.1;

  const dir = new THREE.Vector3(1, 0.7, 1).normalize();
  camera.position.copy(anchor).addScaledVector(dir, dist);
  camera.near = Math.max(0.01, dist / 100);
  camera.far = dist * 20;
  camera.updateProjectionMatrix();
  controls.target.copy(anchor);
  controls.update();
}

function frameModel(object) {
  const box = new THREE.Box3().setFromObject(object);
  const center = box.getCenter(new THREE.Vector3());

  object.position.sub(center);
  object.updateMatrixWorld(true);
  box.translate(center.clone().negate());

  const size = box.getSize(new THREE.Vector3());
  modelMaxDim = Math.max(size.x, size.y, size.z) || 1;

  frameCameraToBox(box);

  ground.position.y = box.min.y - modelMaxDim * 0.01;
  ground.visible = true;
}

function collectParts(root) {
  const parts = [];
  root.traverse((node) => {
    if (node.userData && node.userData.type === 'Part') parts.push(node);
  });
  return parts;
}

function getLocalBoundingBox(part) {
  if (part.userData.localBox) return part.userData.localBox;
  const box = new THREE.Box3();
  part.traverse((node) => {
    if (node.isMesh) {
      node.geometry.computeBoundingBox();
      box.union(node.geometry.boundingBox);
    }
  });
  part.userData.localBox = box;
  return box;
}

const BOX_CORNER_OFFSETS = [
  [0, 0, 0], [0, 0, 1], [0, 1, 0], [0, 1, 1],
  [1, 0, 0], [1, 0, 1], [1, 1, 0], [1, 1, 1],
];

function getLowestPointOffset(part, quat) {
  const box = getLocalBoundingBox(part);
  if (box.isEmpty()) return 0;
  let minY = Infinity;
  const corner = new THREE.Vector3();
  BOX_CORNER_OFFSETS.forEach(([fx, fy, fz]) => {
    corner
      .set(fx ? box.max.x : box.min.x, fy ? box.max.y : box.min.y, fz ? box.max.z : box.min.z)
      .applyQuaternion(quat);
    if (corner.y < minY) minY = corner.y;
  });
  return minY;
}

function setEdgesVisible(root, visible) {
  root.traverse((node) => {
    if (node.isLineSegments) node.visible = visible;
  });
}

// --- Surface finish (glossy <-> doff): mutates roughness on every material a mesh
// currently uses AND on its tracked base/original materials, so recolored or
// highlighted parts keep respecting the chosen finish too ---
function applyMaterialFinish(root, roughness) {
  root.traverse((node) => {
    if (!node.isMesh) return;
    const touch = (m) => {
      if (m && 'roughness' in m) m.roughness = roughness;
    };
    (Array.isArray(node.material) ? node.material : [node.material]).forEach(touch);
    ['baseMaterial', 'originalMaterial'].forEach((key) => {
      const stored = node.userData[key];
      if (!stored) return;
      (Array.isArray(stored) ? stored : [stored]).forEach(touch);
    });
  });
}

// --- Watermark: rendered as an actual textured plane in the 3D scene (not an HTML
// overlay) so it's captured by canvas.captureStream() and shows up in recorded video ---
function buildWatermarkTexture(text, opts) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const fontSize = 128;
  const fontSpec = `${opts.italic ? 'italic ' : ''}${opts.bold ? 'bold ' : ''}${fontSize}px ${opts.font}`;

  ctx.font = fontSpec;
  const measured = ctx.measureText(text);
  canvas.width = Math.max(64, Math.ceil(measured.width) + 48);
  canvas.height = Math.ceil(fontSize * 1.5);

  // canvas resize resets context state, so font/fill must be re-applied
  ctx.font = fontSpec;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';
  ctx.fillStyle = opts.color;
  ctx.fillText(text, canvas.width / 2, canvas.height / 2);

  if (opts.underline) {
    const w = ctx.measureText(text).width;
    const lineY = canvas.height / 2 + fontSize * 0.38;
    ctx.strokeStyle = opts.color;
    ctx.lineWidth = fontSize * 0.06;
    ctx.beginPath();
    ctx.moveTo(canvas.width / 2 - w / 2, lineY);
    ctx.lineTo(canvas.width / 2 + w / 2, lineY);
    ctx.stroke();
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return { texture, aspect: canvas.width / canvas.height };
}

function updateWatermark() {
  if (watermarkMesh) {
    scene.remove(watermarkMesh);
    watermarkMesh.material.map?.dispose();
    watermarkMesh.material.dispose();
    watermarkMesh.geometry.dispose();
    watermarkMesh = null;
  }

  const text = watermarkTextEl.value.trim();
  if (!text) return;

  const { texture, aspect } = buildWatermarkTexture(text, {
    font: watermarkFontEl.value,
    bold: watermarkBoldEl.checked,
    italic: watermarkItalicEl.checked,
    underline: watermarkUnderlineEl.checked,
    color: watermarkColorEl.value,
  });

  const height = modelMaxDim * 0.22 * parseFloat(watermarkSizeEl.value);
  const width = height * aspect;
  const geometry = new THREE.PlaneGeometry(width, height);
  const material = new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false });
  watermarkMesh = new THREE.Mesh(geometry, material);
  watermarkMesh.renderOrder = 999;
  watermarkMesh.userData.placement = watermarkPlacementEl.value;

  if (watermarkPlacementEl.value === 'floor') {
    watermarkMesh.rotation.x = -Math.PI / 2;
    watermarkMesh.position.set(0, ground.position.y + modelMaxDim * 0.005, modelMaxDim * 0.9);
  } else {
    watermarkMesh.position.set(0, modelMaxDim * 1.15, 0);
  }
  scene.add(watermarkMesh);
}

// Reads a part's TRUE assembled ("home") world position via its parent's current
// matrixWorld, instead of the part's live position — which is unreliable as a
// reference point since the part is very often sitting scattered, not assembled,
// whenever prepareAssembly() runs (nothing auto-plays anymore). Using the live
// position here would make the scatter center drift further every time prepare
// re-runs while already scattered (e.g. switching the layout dropdown repeatedly).
const restMatrixScratch = new THREE.Matrix4();
function getRestWorldPosition(part, target) {
  target.copy(part.userData.restPosition || part.position);
  let node = part.parent;
  while (node) {
    // if an ancestor is itself a scatterable Part (nested parts do occur in some
    // LDraw models), use ITS rest transform too — its live transform may currently
    // be mid-scatter, which would otherwise leak into every descendant's "rest" world
    // position. Non-Part ancestors (submodel containers, the rotation turntable) use
    // their real current transform, since those aren't affected by scattering.
    const isPart = node.userData && node.userData.type === 'Part';
    const pos = isPart && node.userData.restPosition ? node.userData.restPosition : node.position;
    const quat = isPart && node.userData.restQuaternion ? node.userData.restQuaternion : node.quaternion;
    restMatrixScratch.compose(pos, quat, node.scale);
    target.applyMatrix4(restMatrixScratch);
    node = node.parent;
  }
  return target;
}

// --- Scatter layouts ---
// Every layout keeps a "clearRadius" around `center` empty, so the main model being
// built always has a clean, undisturbed stage — spare parts never sit on top of it.
function computeRandomLayout(parts, center, clearRadius) {
  const worldPos = new THREE.Vector3();
  return parts.map((part) => {
    getRestWorldPosition(part, worldPos);
    const dir = worldPos.clone().sub(center);
    if (dir.lengthSq() < 1e-6) {
      dir.set(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5);
    }
    dir.normalize();
    const pushDistance = Math.max(
      modelMaxDim * 0.25 + worldPos.distanceTo(center) * 1.6,
      clearRadius + modelMaxDim * 0.1
    );
    const pos = center.clone().addScaledVector(dir, pushDistance);
    const quat = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(
        (Math.random() - 0.5) * Math.PI,
        (Math.random() - 0.5) * Math.PI,
        (Math.random() - 0.5) * Math.PI
      )
    );
    return { pos, quat };
  });
}

function computeGridLayout(parts, center, clearRadius) {
  const n = parts.length;
  const cols = Math.ceil(Math.sqrt(n));
  const rows = Math.ceil(n / cols);
  const cellSize = (modelMaxDim * 1.2) / Math.max(cols, rows) + modelMaxDim * 0.05;
  const y = ground.position.y;
  // shift the whole neat grid sideways, clear of the build zone, instead of centering
  // it on top of where the main model is being assembled
  const gridRadius = Math.hypot((cols * cellSize) / 2, (rows * cellSize) / 2);
  const offsetX = clearRadius + gridRadius;
  return parts.map((part, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = center.x + offsetX + (col - (cols - 1) / 2) * cellSize;
    const z = center.z + (row - (rows - 1) / 2) * cellSize;
    return { pos: new THREE.Vector3(x, y, z), quat: new THREE.Quaternion() };
  });
}

function computeCircleLayout(parts, center, clearRadius) {
  const n = parts.length;
  // radius scales with sqrt(n) (circle packing), not n, so it stays close around the
  // model instead of growing into a huge thin ring that pushes parts out of frame
  const radius = Math.max(modelMaxDim * 0.55 + Math.sqrt(n) * modelMaxDim * 0.18, clearRadius + modelMaxDim * 0.1);
  const baseY = ground.position.y;
  return parts.map((part, i) => {
    const angle = (i / n) * Math.PI * 2;
    const x = center.x + Math.cos(angle) * radius;
    const z = center.z + Math.sin(angle) * radius;
    return { pos: new THREE.Vector3(x, baseY, z), quat: new THREE.Quaternion() };
  });
}

const LAYOUT_FNS = { grid: computeGridLayout, circle: computeCircleLayout, random: computeRandomLayout };

function resolveLayoutOverlaps(parts, layout, iterations = 8) {
  const radii = parts.map((part) => {
    const box = getLocalBoundingBox(part);
    if (box.isEmpty()) return modelMaxDim * 0.05;
    const size = box.getSize(new THREE.Vector3());
    // full horizontal diagonal, not just the longer side — guarantees the circular
    // separation bound fully contains the part's footprint at any Y rotation
    return Math.hypot(size.x, size.z) / 2;
  });

  for (let iter = 0; iter < iterations; iter++) {
    for (let i = 0; i < layout.length; i++) {
      for (let j = i + 1; j < layout.length; j++) {
        const a = layout[i].pos;
        const b = layout[j].pos;
        const minDist = (radii[i] + radii[j]) * 1.05;
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const dist = Math.hypot(dx, dz);
        if (dist < minDist) {
          const push = (minDist - dist) / 2;
          const nx = dist > 1e-4 ? dx / dist : 1;
          const nz = dist > 1e-4 ? dz / dist : 0;
          a.x -= nx * push;
          a.z -= nz * push;
          b.x += nx * push;
          b.z += nz * push;
        }
      }
    }
  }
}

function sortByBuildStep(parts) {
  return [...parts].sort((a, b) => {
    const sa = a.userData && typeof a.userData.startingBuildingStep === 'number' ? a.userData.startingBuildingStep : 0;
    const sb = b.userData && typeof b.userData.startingBuildingStep === 'number' ? b.userData.startingBuildingStep : 0;
    return sa - sb;
  });
}

function prepareAssembly(root, parts = null) {
  root.updateMatrixWorld(true);
  const targetParts = parts || collectParts(root);
  currentAssemblyScope = parts;

  if (!targetParts.length) {
    explodeParts = [];
    assemblyPhase = 'idle';
    return;
  }

  const center = new THREE.Vector3();
  const worldPos = new THREE.Vector3();
  const combinedBox = new THREE.Box3();
  targetParts.forEach((part) => {
    getRestWorldPosition(part, worldPos);
    center.add(worldPos);
    combinedBox.expandByPoint(worldPos);
  });
  center.divideScalar(targetParts.length);

  const footprintSize = combinedBox.getSize(new THREE.Vector3());
  const clearRadius = Math.max(footprintSize.x, footprintSize.z) / 2 + modelMaxDim * 0.15;

  const layoutFn = LAYOUT_FNS[scatterLayoutEl.value] || computeCircleLayout;
  const layout = layoutFn(targetParts, center, clearRadius);
  resolveLayoutOverlaps(targetParts, layout);

  const minAllowedY = ground.position.y + modelMaxDim * 0.01;

  explodeParts = targetParts.map((part, i) => {
    const { pos: scatteredWorldPos, quat: fromQuat } = layout[i];

    const lowestPointY = scatteredWorldPos.y + getLowestPointOffset(part, fromQuat);
    if (lowestPointY < minAllowedY) {
      scatteredWorldPos.y += minAllowedY - lowestPointY;
    }
    combinedBox.expandByPoint(scatteredWorldPos);

    part.parent.updateWorldMatrix(true, false);
    const invParent = new THREE.Matrix4().copy(part.parent.matrixWorld).invert();
    const scatteredLocalPos = scatteredWorldPos.clone().applyMatrix4(invParent);

    return {
      part,
      fromPos: scatteredLocalPos,
      toPos: (part.userData.restPosition || part.position).clone(),
      fromQuat: fromQuat.clone(),
      toQuat: (part.userData.restQuaternion || part.quaternion).clone(),
      delay: 0,
      landed: false,
    };
  });

  const entryByPart = new Map(explodeParts.map((e) => [e.part, e]));
  sortByBuildStep(targetParts).forEach((part, i) => {
    entryByPart.get(part).delay = i * (perPartDuration - SEQUENTIAL_OVERLAP);
  });

  explodeParts.forEach((e) => {
    e.part.position.copy(e.fromPos);
    e.part.quaternion.copy(e.fromQuat);
  });

  explodeState = { elapsed: 0 };
  assemblyPhase = 'ready';
  updatePlayPauseButton();
  frameCameraToBoxAroundAnchor(combinedBox, center);

  if (cameraFollowEl.checked) {
    followViewDir.copy(camera.position).sub(controls.target).normalize();
    // a stable "typical part size" for this run, so the follow-cam's zoom/near-plane
    // hold steady instead of re-tightening every time a different-sized part becomes active
    let smallestPartDim = Infinity;
    targetParts.forEach((part) => {
      const box = getLocalBoundingBox(part);
      if (!box.isEmpty()) {
        const s = box.getSize(new THREE.Vector3());
        smallestPartDim = Math.min(smallestPartDim, Math.max(s.x, s.y, s.z));
      }
    });
    const typicalPartDim = Number.isFinite(smallestPartDim) ? smallestPartDim : modelMaxDim * 0.05;
    followNear = Math.max(0.01, typicalPartDim * 0.05);
    followCloseDistance = Math.max(modelMaxDim * 0.35, typicalPartDim * 6);
    followSmoothedInit = false;
  }
}

// --- Playback transport (play / pause / restart / stop) ---
function playAssembly() {
  if (!model || !explodeParts.length) return;
  if (assemblyPhase === 'done' || assemblyPhase === 'idle') {
    prepareAssembly(model, currentAssemblyScope);
  }
  assemblyPhase = 'playing';
  updatePlayPauseButton();
}

function pauseAssembly() {
  if (assemblyPhase === 'playing') {
    assemblyPhase = 'paused';
    updatePlayPauseButton();
  }
}

function stopAssembly() {
  if (!explodeParts.length) return;
  explodeState.elapsed = 0;
  explodeParts.forEach((e) => {
    e.part.position.copy(e.fromPos);
    e.part.quaternion.copy(e.fromQuat);
    e.landed = false;
  });
  assemblyPhase = 'ready';
  updatePlayPauseButton();
  setStatus('Dihentikan. Tekan "Mulai rakit" untuk merakit lagi.', 'ready');
}

function updatePlayPauseButton() {
  playPauseBtn.textContent = assemblyPhase === 'playing' ? 'Jeda' : 'Mulai rakit';
}

// --- Procedurally synthesized "brick snap" sound effect (Web Audio API, no external audio file) ---
function getAudioContext() {
  if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  return audioCtx;
}

function ensureAudioUnlocked() {
  const ctx = getAudioContext();
  if (ctx.state === 'suspended') ctx.resume();
}

function playSnapSound() {
  if (!soundEnabledEl.checked) return;
  const ctx = getAudioContext();
  if (ctx.state === 'suspended') return; // not unlocked by a user gesture yet
  const now = ctx.currentTime;

  // short decaying noise burst filtered to a narrow band = the percussive "click"
  const duration = 0.06;
  const bufferSize = Math.floor(ctx.sampleRate * duration);
  const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < bufferSize; i++) {
    data[i] = (Math.random() * 2 - 1) * (1 - i / bufferSize);
  }
  const noise = ctx.createBufferSource();
  noise.buffer = buffer;

  const bandpass = ctx.createBiquadFilter();
  bandpass.type = 'bandpass';
  bandpass.frequency.value = 1600 + Math.random() * 500;
  bandpass.Q.value = 1.1;

  const noiseGain = ctx.createGain();
  noiseGain.gain.setValueAtTime(0.5, now);
  noiseGain.gain.exponentialRampToValueAtTime(0.001, now + duration);

  noise.connect(bandpass).connect(noiseGain).connect(ctx.destination);
  noise.start(now);
  noise.stop(now + duration);

  // short low "thock" body underneath the click
  const osc = ctx.createOscillator();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(220, now);
  osc.frequency.exponentialRampToValueAtTime(90, now + 0.04);
  const oscGain = ctx.createGain();
  oscGain.gain.setValueAtTime(0.3, now);
  oscGain.gain.exponentialRampToValueAtTime(0.001, now + 0.05);
  osc.connect(oscGain).connect(ctx.destination);
  osc.start(now);
  osc.stop(now + 0.05);
}

function getActiveAssemblyPart(elapsed) {
  let active = null;
  explodeParts.forEach((e) => {
    if (e.delay <= elapsed && (!active || e.delay > active.delay)) {
      active = e;
    }
  });
  return active ? active.part : null;
}

// --- Selection & highlight ---
function getSelectableMeshes(partNode) {
  return partNode.children.filter((c) => c.isMesh);
}

function setPartHighlighted(partNode, on) {
  getSelectableMeshes(partNode).forEach((mesh) => {
    if (!mesh.userData.originalMaterial) mesh.userData.originalMaterial = mesh.material;
    if (!mesh.userData.baseMaterial) mesh.userData.baseMaterial = mesh.material;
    const base = mesh.userData.baseMaterial;
    if (on) {
      const tint = (m) => {
        const clone = m.clone();
        clone.emissive = new THREE.Color(0xffa500);
        clone.emissiveIntensity = 0.6;
        if ('roughness' in clone) clone.roughness = currentRoughness;
        return clone;
      };
      mesh.material = Array.isArray(base) ? base.map(tint) : tint(base);
    } else {
      mesh.material = base;
    }
  });
}

function updateSelectionCount() {
  selectionCountEl.textContent = `${selectedParts.size} bagian dipilih`;
}

function pickPartAtPointer(clientX, clientY) {
  if (!model) return null;
  const rect = renderer.domElement.getBoundingClientRect();
  pointerNDC.x = ((clientX - rect.left) / rect.width) * 2 - 1;
  pointerNDC.y = -((clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(pointerNDC, camera);
  const hits = raycaster.intersectObject(model, true);
  const meshHit = hits.find((h) => h.object.isMesh);
  if (!meshHit) return null;
  let node = meshHit.object;
  while (node && !(node.userData && node.userData.type === 'Part')) {
    node = node.parent;
  }
  return node;
}

// --- Recolor ---
function populateColorSelect(list) {
  colorSelectEl.innerHTML = '';
  list.forEach(({ code, name }) => {
    const opt = document.createElement('option');
    opt.value = code;
    opt.textContent = name;
    colorSelectEl.appendChild(opt);
  });
  colorSelectEl.disabled = false;
  applyColorBtn.disabled = false;
}

function applyColorToPart(partNode, hex) {
  getSelectableMeshes(partNode).forEach((mesh) => {
    if (!mesh.userData.originalMaterial) mesh.userData.originalMaterial = mesh.material;
    if (!mesh.userData.baseMaterial) mesh.userData.baseMaterial = mesh.material;
    if (!mesh.userData.materialIsPersonal) {
      const cloneWithFinish = (m) => {
        const c = m.clone();
        if ('roughness' in c) c.roughness = currentRoughness;
        return c;
      };
      mesh.userData.baseMaterial = Array.isArray(mesh.userData.baseMaterial)
        ? mesh.userData.baseMaterial.map(cloneWithFinish)
        : cloneWithFinish(mesh.userData.baseMaterial);
      mesh.userData.materialIsPersonal = true;
    }
    const mats = Array.isArray(mesh.userData.baseMaterial) ? mesh.userData.baseMaterial : [mesh.userData.baseMaterial];
    mats.forEach((m) => m.color.set(hex));
  });
  setPartHighlighted(partNode, selectedParts.has(partNode));
}

// --- Color themes: recompute from each part's ORIGINAL color via HSL, so switching
// themes is a non-destructive "mode switch" rather than stacking edits ---
const COLOR_THEMES = {
  'mono-white': (hsl) => ({ h: hsl.h, s: 0.04, l: THREE.MathUtils.clamp(hsl.l * 0.4 + 0.6, 0.55, 0.97) }),
  'mono-black': (hsl) => ({ h: hsl.h, s: 0.04, l: THREE.MathUtils.clamp(hsl.l * 0.35 + 0.05, 0.06, 0.32) }),
  pastel: (hsl) => ({
    h: hsl.h,
    s: THREE.MathUtils.clamp(hsl.s * 0.35 + 0.15, 0.1, 0.55),
    l: THREE.MathUtils.clamp(hsl.l * 0.3 + 0.68, 0.55, 0.92),
  }),
  vibrant: (hsl) => ({ h: hsl.h, s: THREE.MathUtils.clamp(hsl.s * 1.3 + 0.15, 0, 1), l: THREE.MathUtils.clamp(hsl.l, 0.35, 0.65) }),
};

function resetColorsToDefault(root) {
  collectParts(root).forEach((part) => {
    getSelectableMeshes(part).forEach((mesh) => {
      if (mesh.userData.originalMaterial) {
        mesh.userData.baseMaterial = mesh.userData.originalMaterial;
        mesh.userData.materialIsPersonal = false;
      }
    });
    setPartHighlighted(part, selectedParts.has(part));
  });
}

function applyColorTheme(root, themeKey) {
  if (themeKey === 'default') {
    resetColorsToDefault(root);
    return;
  }
  const transform = COLOR_THEMES[themeKey];
  if (!transform) return;

  const hsl = { h: 0, s: 0, l: 0 };
  collectParts(root).forEach((part) => {
    getSelectableMeshes(part).forEach((mesh) => {
      if (!mesh.userData.originalMaterial) mesh.userData.originalMaterial = mesh.material;
      const origMats = Array.isArray(mesh.userData.originalMaterial)
        ? mesh.userData.originalMaterial
        : [mesh.userData.originalMaterial];

      const newMats = origMats.map((m) => {
        m.color.getHSL(hsl);
        const themed = transform(hsl);
        const clone = m.clone();
        clone.color.setHSL(themed.h, themed.s, themed.l);
        if ('roughness' in clone) clone.roughness = currentRoughness;
        return clone;
      });

      mesh.userData.baseMaterial = newMats.length === 1 ? newMats[0] : newMats;
      mesh.userData.materialIsPersonal = true;
    });
    setPartHighlighted(part, selectedParts.has(part));
  });
}

// --- Loading ---
function loadLDrawText(text) {
  setStatus('Memuat model...', 'loading');

  const loader = new LDrawLoader();
  loader.smoothNormals = true;
  loader.setPartsLibraryPath(PARTS_LIBRARY_PATH);

  loader
    .preloadMaterials(PARTS_LIBRARY_PATH + 'LDConfig.ldr')
    .then(() => {
      if (!ldrawColorPalette.length) {
        const seen = new Map();
        loader.materials.forEach((m) => {
          if (!m || !m.color || !m.userData || m.userData.code === undefined) return;
          const code = String(m.userData.code);
          if (!seen.has(code)) {
            seen.set(code, {
              code,
              name: (m.name || `Warna ${code}`).replace(/_/g, ' '),
              hex: '#' + m.color.getHexString(),
            });
          }
        });
        ldrawColorPalette = Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name));
        populateColorSelect(ldrawColorPalette);
      }

      loader.parse(
        text,
        (group) => {
          if (model) {
            rotationPivot.remove(model);
          }

          selectedParts.clear();
          updateSelectionCount();

          group.rotation.x = Math.PI; // LDraw uses Y-down; flip for a natural upright view
          group.traverse((node) => {
            if (node.isMesh) node.castShadow = true;
          });
          rotationPivot.add(group);
          model = group;

          setEdgesVisible(group, showEdgesEl.checked);
          applyMaterialFinish(group, parseFloat(materialRoughnessEl.value));
          frameModel(group);
          collectParts(group).forEach((part) => {
            part.userData.restPosition = part.position.clone();
            part.userData.restQuaternion = part.quaternion.clone();
          });
          renderer.shadowMap.needsUpdate = true;
          prepareAssembly(group);
          setStatus('Model dimuat. Tekan "Mulai rakit" untuk merakit.', 'ready');
        },
        (err) => {
          console.error(err);
          setStatus('Gagal memuat model. Cek console (F12) untuk detail.', 'error');
        }
      );
    })
    .catch((err) => {
      console.error(err);
      setStatus('Gagal memuat parts library. Cek koneksi internet.', 'error');
    });
}

// --- Multi-model MPD detection (e.g. Main Model + Alternate B/C builds in one file) ---
function analyzeMultiModel(text) {
  const lines = text.split(/\r?\n/);
  const preamble = [];
  const sections = new Map();
  const order = [];
  const referenced = new Set();
  let current = null;

  lines.forEach((line) => {
    const fileMatch = line.match(/^0\s+FILE\s+(.+)$/i);
    if (fileMatch) {
      current = fileMatch[1].trim();
      order.push(current);
      sections.set(current, []);
    }
    if (current) {
      sections.get(current).push(line);
    } else {
      preamble.push(line);
    }

    const tokens = line.trim().split(/\s+/);
    if (tokens[0] === '1' && tokens.length >= 15) {
      referenced.add(tokens.slice(14).join(' ').toLowerCase());
    }
  });

  const rootNames = order.filter((name) => !referenced.has(name.toLowerCase()));
  return { preamble, sections, order, rootNames };
}

function buildReorderedText(analysis, chosenName) {
  const chosen = analysis.sections.get(chosenName) || [];
  const rest = [];
  analysis.order.forEach((name) => {
    if (name !== chosenName) rest.push(...analysis.sections.get(name));
  });
  return [...analysis.preamble, ...chosen, ...rest].join('\n');
}

function displayModelName(name) {
  return name.replace(/\.(ldr|mpd|dat)$/i, '').replace(/[_-]+/g, ' ').trim() || name;
}

function showModelChooser(analysis, onChoose) {
  modelChoicesEl.innerHTML = '';
  analysis.rootNames.forEach((name) => {
    const btn = document.createElement('button');
    btn.textContent = displayModelName(name);
    btn.addEventListener('click', () => {
      modelChooserEl.style.display = 'none';
      onChoose(name);
    });
    modelChoicesEl.appendChild(btn);
  });
  modelChooserEl.style.display = 'flex';
}

function handleFile(file) {
  if (!file) return;
  setStatus(`Membaca ${file.name}...`, 'loading');
  const reader = new FileReader();
  reader.onload = () => {
    const text = reader.result;
    const analysis = analyzeMultiModel(text);
    if (analysis.rootNames.length > 1) {
      setStatus(`Ditemukan ${analysis.rootNames.length} model dalam file ini.`, 'loading');
      showModelChooser(analysis, (chosenName) => {
        loadLDrawText(buildReorderedText(analysis, chosenName));
      });
    } else {
      loadLDrawText(text);
    }
  };
  reader.onerror = () => setStatus('Gagal membaca file.', 'error');
  reader.readAsText(file);
}

// --- Aspect ratio / recording canvas sizing ---
function layoutCanvasFrame() {
  if (currentAspectKey === 'window') {
    canvasFrameEl.style.width = '100%';
    canvasFrameEl.style.height = '100%';
    return;
  }
  const preset = ASPECT_PRESETS[currentAspectKey];
  const targetAspect = preset.w / preset.h;
  let w = window.innerWidth;
  let h = w / targetAspect;
  if (h > window.innerHeight) {
    h = window.innerHeight;
    w = h * targetAspect;
  }
  canvasFrameEl.style.width = `${w}px`;
  canvasFrameEl.style.height = `${h}px`;
}

function applyAspectPreset(key) {
  currentAspectKey = key;
  if (key === 'window') {
    renderer.setPixelRatio(window.devicePixelRatio);
    renderer.setSize(window.innerWidth, window.innerHeight);
    camera.aspect = window.innerWidth / window.innerHeight;
  } else {
    const { w, h } = ASPECT_PRESETS[key];
    renderer.setPixelRatio(1);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
  }
  camera.updateProjectionMatrix();
  if (model) frameModel(model);
  layoutCanvasFrame();
}

// --- Recording ---
function pickSupportedMimeType() {
  const candidates = [
    'video/mp4;codecs=avc1.4d002a',
    'video/mp4;codecs=avc1',
    'video/mp4',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
  ];
  return candidates.find((c) => window.MediaRecorder && MediaRecorder.isTypeSupported(c)) || '';
}

function formatTimer(ms) {
  const totalSec = Math.floor(ms / 1000);
  const m = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const s = String(totalSec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function updateRecordTimer() {
  recordTimerEl.textContent = formatTimer(performance.now() - recordStartTime);
}

function triggerConfiguredAssembly() {
  if (!model) return;
  ensureAudioUnlocked();
  prepareAssembly(model, selectedParts.size > 0 ? Array.from(selectedParts) : null);
  playAssembly();
}

function finalizeRecording(mimeType) {
  const blob = new Blob(recordedChunks, { type: mimeType || 'video/webm' });
  const ext = mimeType && mimeType.startsWith('video/mp4') ? 'mp4' : 'webm';
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `brick-recording-${Date.now()}.${ext}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setStatus(`Rekaman selesai (${ext.toUpperCase()}). File terunduh.`, 'ready');
}

function startRecording() {
  const stream = renderer.domElement.captureStream(24);
  const mimeType = pickSupportedMimeType();

  try {
    mediaRecorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  } catch (err) {
    console.error(err);
    setStatus('Gagal memulai rekaman di browser ini.', 'error');
    return;
  }

  recordedChunks = [];
  mediaRecorder.ondataavailable = (e) => {
    if (e.data && e.data.size) recordedChunks.push(e.data);
  };
  mediaRecorder.onstop = () => finalizeRecording(mediaRecorder.mimeType || mimeType);
  mediaRecorder.start();

  recordStartTime = performance.now();
  recordIndicatorEl.style.display = 'flex';
  recordTimerInterval = setInterval(updateRecordTimer, 250);
  setStatus('Merekam...', 'recording');

  if (autoAssembleOnRecordEl.checked) triggerConfiguredAssembly();
}

function stopRecording() {
  if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop();
  clearInterval(recordTimerInterval);
  recordIndicatorEl.style.display = 'none';
}

// --- Event wiring ---
dropEl.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', (e) => handleFile(e.target.files[0]));

['dragenter', 'dragover'].forEach((evt) =>
  dropEl.addEventListener(evt, (e) => {
    e.preventDefault();
    dropEl.classList.add('dragover');
  })
);
['dragleave', 'drop'].forEach((evt) =>
  dropEl.addEventListener(evt, (e) => {
    e.preventDefault();
    dropEl.classList.remove('dragover');
  })
);
dropEl.addEventListener('drop', (e) => handleFile(e.dataTransfer.files[0]));

resetViewBtn.addEventListener('click', () => {
  if (model) frameCameraToBox(new THREE.Box3().setFromObject(model));
});

prepareAllBtn.addEventListener('click', () => {
  if (!model) return;
  prepareAssembly(model);
  setStatus('Siap dirakit. Tekan "Mulai rakit".', 'ready');
});

prepareSelectedBtn.addEventListener('click', () => {
  if (!model) return;
  if (!selectedParts.size) {
    setStatus('Pilih minimal satu part dulu.', 'error');
    return;
  }
  prepareAssembly(model, Array.from(selectedParts));
  setStatus(`Siap merakit ${selectedParts.size} bagian terpilih.`, 'ready');
});

playPauseBtn.addEventListener('click', () => {
  if (!model) {
    setStatus('Muat model dulu.', 'error');
    return;
  }
  ensureAudioUnlocked();
  if (assemblyPhase === 'playing') {
    pauseAssembly();
    setStatus('Dijeda.', 'ready');
  } else {
    if (assemblyPhase === 'idle') prepareAssembly(model, currentAssemblyScope);
    playAssembly();
    setStatus('Merakit...', 'loading');
  }
});

restartBtn.addEventListener('click', () => {
  if (!model) return;
  prepareAssembly(model, currentAssemblyScope);
  setStatus('Disiapkan ulang. Tekan "Mulai rakit".', 'ready');
});

scatterLayoutEl.addEventListener('change', () => {
  if (!model) return;
  prepareAssembly(model, currentAssemblyScope);
  setStatus('Susunan diperbarui. Tekan "Mulai rakit".', 'ready');
});

stopBtn.addEventListener('click', () => {
  stopAssembly();
});

clearSelectionBtn.addEventListener('click', () => {
  selectedParts.forEach((p) => setPartHighlighted(p, false));
  selectedParts.clear();
  updateSelectionCount();
});

applyColorBtn.addEventListener('click', () => {
  if (!model) {
    setStatus('Muat model dulu sebelum ganti warna.', 'error');
    return;
  }
  const chosen = ldrawColorPalette.find((c) => c.code === colorSelectEl.value);
  if (!chosen) return;

  if (selectedParts.size > 0) {
    selectedParts.forEach((part) => applyColorToPart(part, chosen.hex));
    setStatus(`Warna diterapkan ke ${selectedParts.size} bagian terpilih.`, 'ready');
  } else {
    collectParts(model).forEach((part) => applyColorToPart(part, chosen.hex));
    setStatus('Warna diterapkan ke seluruh model.', 'ready');
  }
});

showEdgesEl.addEventListener('change', () => {
  if (model) setEdgesVisible(model, showEdgesEl.checked);
});

materialRoughnessEl.addEventListener('input', () => {
  currentRoughness = parseFloat(materialRoughnessEl.value);
  if (model) applyMaterialFinish(model, currentRoughness);
});

exposureEl.addEventListener('input', () => {
  renderer.toneMappingExposure = parseFloat(exposureEl.value);
});

document.querySelectorAll('.tabBtn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tabBtn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tabPanel').forEach((p) => { p.hidden = true; });
    btn.classList.add('active');
    document.querySelector(`.tabPanel[data-tabpanel="${btn.dataset.tab}"]`).hidden = false;
  });
});

[watermarkTextEl, watermarkFontEl, watermarkColorEl, watermarkSizeEl, watermarkPlacementEl].forEach((el) => {
  el.addEventListener('input', updateWatermark);
  el.addEventListener('change', updateWatermark);
});
[watermarkBoldEl, watermarkItalicEl, watermarkUnderlineEl].forEach((el) => {
  el.addEventListener('change', updateWatermark);
});
clearWatermarkBtn.addEventListener('click', () => {
  watermarkTextEl.value = '';
  updateWatermark();
});

colorThemeEl.addEventListener('change', () => {
  if (!model) return;
  applyColorTheme(model, colorThemeEl.value);
  setStatus(colorThemeEl.value === 'default' ? 'Warna dikembalikan ke default.' : 'Tema warna diterapkan.', 'ready');
});

function applyGroundLock() {
  controls.maxPolarAngle = lockGroundOrbitEl.checked ? Math.PI / 2 - 0.02 : Math.PI;
}
lockGroundOrbitEl.addEventListener('change', applyGroundLock);
applyGroundLock();

backgroundColorPickerEl.addEventListener('input', () => {
  const hex = backgroundColorPickerEl.value;
  scene.background = new THREE.Color(hex);
  groundMat.color.set(hex);
});

pieceSpeedEl.addEventListener('input', () => {
  perPartDuration = parseFloat(pieceSpeedEl.value);
  // re-pace parts that haven't started flying yet, so the slider is responsive mid-play
  // without yanking a part that's already mid-flight back to its starting pose
  if (explodeState) {
    const elapsed = explodeState.elapsed;
    explodeParts
      .filter((e) => e.delay > elapsed)
      .sort((a, b) => a.delay - b.delay)
      .forEach((e, i) => {
        e.delay = elapsed + (i + 1) * (perPartDuration - SEQUENTIAL_OVERLAP);
      });
  }
});

recordAspectEl.addEventListener('change', () => applyAspectPreset(recordAspectEl.value));

recordToggleBtn.addEventListener('click', () => {
  if (!model) {
    setStatus('Muat model dulu sebelum merekam.', 'error');
    return;
  }
  if (!mediaRecorder || mediaRecorder.state === 'inactive') {
    startRecording();
    recordToggleBtn.textContent = 'Berhenti rekam';
  } else {
    stopRecording();
    recordToggleBtn.textContent = 'Mulai rekam';
  }
});

collapseToggleEl.addEventListener('click', (e) => {
  e.stopPropagation();
  panelEl.classList.toggle('collapsed');
  collapseToggleEl.textContent = panelEl.classList.contains('collapsed') ? '+' : '−';
});

renderer.domElement.addEventListener('pointerdown', (e) => {
  pointerDownPos = { x: e.clientX, y: e.clientY };
});
renderer.domElement.addEventListener('pointerup', (e) => {
  if (!pointerDownPos) return;
  const dragDist = Math.hypot(e.clientX - pointerDownPos.x, e.clientY - pointerDownPos.y);
  pointerDownPos = null;
  if (dragDist > 6) return;

  const part = pickPartAtPointer(e.clientX, e.clientY);
  if (!part) return;

  if (selectedParts.has(part)) {
    selectedParts.delete(part);
    setPartHighlighted(part, false);
  } else {
    selectedParts.add(part);
    setPartHighlighted(part, true);
  }
  updateSelectionCount();
});

window.addEventListener('resize', () => {
  if (currentAspectKey === 'window') {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  }
  layoutCanvasFrame();
});

layoutCanvasFrame();

// --- TEMP TEST HOOK (read-only introspection for automated verification; no behavior change) ---
window.__debug = {
  scene, camera, controls, renderer, THREE, ground, groundMat,
  get model() { return model; },
  get assemblyPhase() { return assemblyPhase; },
  get explodeParts() { return explodeParts; },
  get explodeState() { return explodeState; },
  get modelMaxDim() { return modelMaxDim; },
};

// --- Render loop ---
const clock = new THREE.Clock();
const followWorldPos = new THREE.Vector3();
const followViewDir = new THREE.Vector3(1, 0.7, 1).normalize();
const followSmoothed = new THREE.Vector3();
let followSmoothedInit = false;
let followNear = 0.1;
let followCloseDistance = 50;

function animate() {
  requestAnimationFrame(animate);
  const delta = clock.getDelta();
  const isFollowing = cameraFollowEl.checked && assemblyPhase === 'playing';

  if (assemblyPhase === 'playing') {
    explodeState.elapsed += delta;
    let allDone = true;
    explodeParts.forEach((e) => {
      const t = THREE.MathUtils.clamp((explodeState.elapsed - e.delay) / perPartDuration, 0, 1);
      if (t < 1) allDone = false;
      if (t >= 1 && !e.landed) {
        e.landed = true;
        playSnapSound();
      }
      const eased = t * t * (3 - 2 * t);
      e.part.position.lerpVectors(e.fromPos, e.toPos, eased);
      e.part.quaternion.slerpQuaternions(e.fromQuat, e.toQuat, eased);
    });

    if (cameraFollowEl.checked) {
      const activePart = getActiveAssemblyPart(explodeState.elapsed);
      if (activePart) {
        activePart.getWorldPosition(followWorldPos);

        if (!followSmoothedInit) {
          followSmoothed.copy(followWorldPos);
          followSmoothedInit = true;
        } else {
          // broadcast-camera-style easing: the tracked point drifts smoothly toward
          // whichever brick is active instead of snapping straight to it every switch
          followSmoothed.lerp(followWorldPos, Math.min(1, delta * 1.2));
        }

        const desiredCamPos = followSmoothed.clone().addScaledVector(followViewDir, followCloseDistance);
        const followLerp = Math.min(1, delta * 1.8);
        controls.target.lerp(followSmoothed, followLerp);
        camera.position.lerp(desiredCamPos, followLerp);

        camera.near = followNear;
        camera.updateProjectionMatrix();
      }
    }

    if (allDone) {
      assemblyPhase = 'done';
      updatePlayPauseButton();
      if (cameraFollowEl.checked) {
        frameCameraToBox(new THREE.Box3().setFromObject(model));
      } else {
        controls.target.set(0, 0, 0);
      }
      setStatus('Model dimuat. Siap direkam.', 'ready');
    }
  }

  if (autoRotateEl.checked && !isFollowing) {
    rotationPivot.rotation.y += delta * parseFloat(speedEl.value);
  }

  if (assemblyPhase === 'playing' || (autoRotateEl.checked && !isFollowing)) {
    renderer.shadowMap.needsUpdate = true;
  }

  if (watermarkMesh && watermarkMesh.userData.placement !== 'floor') {
    watermarkMesh.quaternion.copy(camera.quaternion);
  }

  controls.update();
  renderer.render(scene, camera);
}
animate();
