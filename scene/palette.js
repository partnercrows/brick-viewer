// Pustaka aset gaya game strategi (Age of Empires): kartu bergambar per kategori, tanpa menu dropdown.
// Klik kartu = masuk mode tempel (lihat startPlacing di scene.js). Gambar kartu dirender sendiri dari modelnya,
// satu per satu di latar, dan disimpan di localStorage supaya kunjungan berikutnya langsung tampil.
import * as THREE from 'three';
import { parseLDraw } from './ldraw.js';

export const CATS = [
  ['kendaraan', 'Kendaraan'], ['bangunan', 'Bangunan'], ['orang', 'Orang'], ['rintangan', 'Rintangan'],
  ['zona', 'Zona'], ['antariksa', 'Antariksa'], ['peta', 'Peta'], ['saya', 'Model saya'],
];

const VEHICLE_RE = /truck|\bcar\b|buggy|beetle|\bvan\b|batmobile|wagon|carriage|racer|catamaran|schooner|barracuda|lander|delorean|caterham|podracer|snowspeeder|jeep|\bbus\b|tractor|bike|motor/i;
const SPACE_RE = /starfighter|x-wing|falcon|shuttle|destroyer|death star|tie |y-wing|b-wing|saturn|station|ghost|slave|galaxy|space|lunar|stinger|voyager|saucer|patrol|blaster|prowler|ionizer|recon|snooper|launch|avenger|peace keeper|baron|ice-sat|tunnelator|interceptor|hawk|thunder|outpost|decoder|security|exo suit|voltron/i;

/** Kategori sebuah item dari nilainya (nilai opsi menu bawaan atau nama berkas manifest). */
export function categoryOf(name, label) {
  if (name.startsWith('__minifig') || name.startsWith('__npc_')) return 'orang';
  if (name === '__water') return 'zona';
  if (name.startsWith('__map_')) return 'peta';
  if (name.startsWith('__ob_')) return /gate|lava|wash|meteor/.test(name) ? 'zona' : 'rintangan';
  if (VEHICLE_RE.test(label)) return 'kendaraan';
  if (SPACE_RE.test(label)) return 'antariksa';
  return 'bangunan';
}

// ---- penyimpanan "Model saya" (IndexedDB) ----------------------------------------------------------------------------
const DB_NAME = 'kotaBrickLibrary';
function openDb() {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) { reject(new Error('IndexedDB tidak tersedia')); return; }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('models', { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idb(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('models', mode);
    const out = fn(tx.objectStore('models'));
    tx.oncomplete = () => resolve(out && out.result);
    tx.onerror = () => reject(tx.error);
  });
}
export const myModels = {
  all: () => idb('readonly', (s) => s.getAll()).catch(() => []),
  put: (rec) => idb('readwrite', (s) => s.put(rec)).catch((err) => console.warn('Model saya tidak tersimpan', err)),
  remove: (id) => idb('readwrite', (s) => s.delete(id)).catch(() => {}),
};

// ---- gambar kartu ---------------------------------------------------------------------------------------------------
const THUMB = 160;
const THUMB_TEXT_LIMIT = 700_000;      // model lebih besar dari ini tidak dirender otomatis (memblokir halaman)
const THUMB_KEY = (id) => `kbThumb2:${id}`;
let thumbCtx = null;
function thumbRig() {
  if (thumbCtx) return thumbCtx;
  const canvas = document.createElement('canvas');
  canvas.width = THUMB; canvas.height = THUMB;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(THUMB, THUMB, false);
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8a96a8, 1.5));
  const sun = new THREE.DirectionalLight(0xffffff, 2.2);
  sun.position.set(1.2, 2, 1.4);
  scene.add(sun);
  const camera = new THREE.PerspectiveCamera(28, 1, 1, 100000);
  thumbCtx = { renderer, scene, camera };
  return thumbCtx;
}
async function renderThumb(text) {
  const model = await parseLDraw(text);
  const { renderer, scene, camera } = thumbRig();
  scene.add(model);
  const box = new THREE.Box3().setFromObject(model);
  const sphere = box.getBoundingSphere(new THREE.Sphere());
  const dist = (sphere.radius / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2))) * 1.05;
  camera.position.copy(sphere.center).add(new THREE.Vector3(1, 0.75, 1.15).normalize().multiplyScalar(dist));
  camera.near = Math.max(1, dist - sphere.radius * 2);
  camera.far = dist + sphere.radius * 3;
  camera.updateProjectionMatrix();
  camera.lookAt(sphere.center);
  renderer.render(scene, camera);
  const url = renderer.domElement.toDataURL('image/webp', 0.85);
  scene.remove(model);
  model.traverse((n) => { if (n.geometry) n.geometry.dispose(); });
  return url;
}

/**
 * @param {{root:HTMLElement, items:()=>Array<{id:string,name:string,label:string,cat:string,kind:string}>,
 *   loadText:(item)=>Promise<string>, onPick:(item)=>void, onRemove?:(item)=>void}} o
 */
export function createPalette(o) {
  const els = {};
  const state = { cat: 'kendaraan', q: '', active: null };
  const thumbs = new Map();           // id -> dataURL
  const queue = [];
  let running = false;
  const imgFor = new Map();           // id -> <img>

  o.root.innerHTML = '<input class="palSearch" type="search" placeholder="Cari model..." aria-label="Cari model" />'
    + '<div class="palTabs" role="tablist"></div><div class="palGrid"></div>';
  els.search = o.root.querySelector('.palSearch');
  els.tabs = o.root.querySelector('.palTabs');
  els.grid = o.root.querySelector('.palGrid');

  const io = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
    entries.forEach((en) => { if (en.isIntersecting) { io.unobserve(en.target); want(en.target.__item); } });
  }, { root: els.grid, rootMargin: '120px' }) : null;

  function setImg(id, url) {
    thumbs.set(id, url);
    const img = imgFor.get(id);
    if (img) { img.src = url; img.classList.add('ready'); }
  }
  function want(item) {
    if (thumbs.has(item.id)) { setImg(item.id, thumbs.get(item.id)); return; }
    try { const c = localStorage.getItem(THUMB_KEY(item.id)); if (c) { setImg(item.id, c); return; } } catch { /* tanpa cache */ }
    if (!queue.includes(item)) queue.push(item);
    pump();
  }
  async function pump() {
    if (running) return;
    running = true;
    while (queue.length) {
      const item = queue.shift();
      if (thumbs.has(item.id)) continue;
      try {
        const text = await o.loadText(item);
        if (text.length > THUMB_TEXT_LIMIT) { markBig(item.id); continue; }
        const url = await renderThumb(text);
        setImg(item.id, url);
        try { localStorage.setItem(THUMB_KEY(item.id), url); } catch { /* penuh: lewati */ }
      } catch (err) { console.warn('Gambar kartu gagal', item.id, err); }
      await new Promise((r) => setTimeout(r, 40));
    }
    running = false;
  }
  function markBig(id) {
    const img = imgFor.get(id);
    if (img && img.parentElement) img.parentElement.classList.add('big');
  }

  function render() {
    queue.length = 0;               // gambar yang tidak lagi terlihat tidak perlu dikerjakan lebih dulu
    imgFor.clear();
    els.grid.textContent = '';
    const q = state.q.trim().toLowerCase();
    const list = o.items().filter((it) => (q ? it.label.toLowerCase().includes(q) : it.cat === state.cat));
    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'palEmpty';
      empty.textContent = state.cat === 'saya' && !q ? 'Belum ada. Tombol "+ Model" atau seret berkas ke sini; modelnya tersimpan di perambah ini.' : 'Tidak ada hasil.';
      els.grid.appendChild(empty);
    }
    list.forEach((it) => {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = `palCard${state.active === it.id ? ' on' : ''}`;
      card.dataset.id = it.id;
      card.title = `${it.label} — klik, lalu klik di peta untuk menaruh`;
      const holder = document.createElement('div');
      holder.className = 'palThumb';
      const img = document.createElement('img');
      img.alt = '';
      img.draggable = false;
      imgFor.set(it.id, img);
      holder.appendChild(img);
      const name = document.createElement('span');
      name.className = 'palName';
      name.textContent = it.label;
      card.append(holder, name);
      if (it.kind === 'mine' && o.onRemove) {
        const x = document.createElement('span');
        x.className = 'palDel';
        x.textContent = '×';
        x.title = 'Hapus dari pustaka';
        x.addEventListener('click', (e) => { e.stopPropagation(); o.onRemove(it); });
        card.appendChild(x);
      }
      card.addEventListener('click', () => o.onPick(it));
      // Seret kartu ke peta: pointer diteruskan ke scene.js lewat peristiwa khusus.
      card.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        card.dispatchEvent(new CustomEvent('palettedrag', { bubbles: true, detail: { item: it, x: e.clientX, y: e.clientY } }));
      });
      card.__item = it;
      els.grid.appendChild(card);
      if (thumbs.has(it.id)) setImg(it.id, thumbs.get(it.id));
      else if (io) io.observe(card); else want(it);
    });
  }

  CATS.forEach(([id, label]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'palTab';
    b.dataset.cat = id;
    b.textContent = label;
    b.addEventListener('click', () => { state.cat = id; els.search.value = ''; state.q = ''; syncTabs(); render(); });
    els.tabs.appendChild(b);
  });
  function syncTabs() {
    [...els.tabs.children].forEach((b) => b.classList.toggle('on', !state.q && b.dataset.cat === state.cat));
  }
  els.search.addEventListener('input', () => { state.q = els.search.value; syncTabs(); render(); });
  syncTabs();

  return {
    refresh: render,
    setActive(id) {
      state.active = id;
      [...els.grid.children].forEach((c) => c.classList.toggle('on', c.dataset.id === id));
    },
    showCat(cat) { state.cat = cat; els.search.value = ''; state.q = ''; syncTabs(); render(); },
  };
}
