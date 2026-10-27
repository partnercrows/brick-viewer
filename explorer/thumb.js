// Thumbnail model: satu renderer three.js dipakai berulang (bukan dibuat per model, berat),
// antrean serial karena scene/ldraw.js parseLDraw juga berbagi satu loader.
import * as THREE from 'three';
import { parseLDraw } from '../scene/ldraw.js';

const SIZE = 320;
let renderer = null;
let scene = null;
let camera = null;

function ensureRenderer() {
  if (renderer) return;
  const canvas = document.createElement('canvas');
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(SIZE, SIZE, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x1d2026);
  camera = new THREE.PerspectiveCamera(32, 1, 1, 100000);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x30343c, 1.5));
  const dir = new THREE.DirectionalLight(0xffffff, 1.7);
  dir.position.set(600, 900, 500);
  scene.add(dir);
}

function disposeGroup(group) {
  group.traverse((o) => {
    if (!o.isMesh) return;
    o.geometry?.dispose();
    (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => m && m.dispose());
  });
}

function frameAndShoot(group) {
  scene.add(group);
  try {
    const box = new THREE.Box3().setFromObject(group);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(size.x, size.y, size.z, 1) * 0.62;
    const dist = radius / Math.tan((camera.fov * Math.PI) / 360);
    camera.position.set(center.x + dist * 0.62, center.y + dist * 0.52, center.z + dist * 0.62);
    camera.near = Math.max(dist * 0.01, 1);
    camera.far = dist * 6 + radius * 4;
    camera.lookAt(center);
    camera.updateProjectionMatrix();
    renderer.render(scene, camera);
    return renderer.domElement.toDataURL('image/jpeg', 0.82);
  } finally {
    scene.remove(group);
    disposeGroup(group);
  }
}

let queue = Promise.resolve();
function enqueue(job) {
  const run = queue.then(job);
  queue = run.then(() => {}, () => {});
  return run;
}

/** @param {string} ldrawText teks LDraw/MPD (atau hasil konversi .io) @returns {Promise<string>} data URL jpeg */
export function renderLdrawThumbnail(ldrawText) {
  return enqueue(async () => {
    ensureRenderer();
    const group = await parseLDraw(ldrawText);
    return frameAndShoot(group);
  });
}

let gltfLoaderPromise = null;
function getGltfLoader() {
  if (!gltfLoaderPromise) {
    gltfLoaderPromise = import('three/addons/loaders/GLTFLoader.js').then((m) => new m.GLTFLoader());
  }
  return gltfLoaderPromise;
}

/** @param {ArrayBuffer} buf isi berkas .glb @returns {Promise<string>} data URL jpeg */
export function renderGlbThumbnail(buf) {
  return enqueue(async () => {
    ensureRenderer();
    const loader = await getGltfLoader();
    const gltf = await new Promise((resolve, reject) => loader.parse(buf, '', resolve, reject));
    const group = gltf.scene;
    group.updateMatrixWorld(true);
    return frameAndShoot(group);
  });
}
