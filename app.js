import * as THREE from 'three';
import { readModelText } from './io.js';
import { parseDocument, refsOf } from './mpd.js';
import { attachDecals } from './decals.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { LDrawLoader } from 'three/addons/loaders/LDrawLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { parseColorIntent, describeColorDirective } from './ai-color-intent.js';
import { selectFewShotExample } from './ai-fewshot.js';
import { startPhotoRender } from './photo.js';
import { computeAABB, detectOverlaps, detectFloating, findRestingSurfaceY, xzOverlapFraction } from './ai-geometry.js';
import {
  KIND, kindsMate, isAxialKind, deriveSocketField, getConnectorProfile,
  ensureConnectorProfiles, primeFromParts, partFileName, connectorStats,
  resolveLocalLdrawPath, setDocumentSubfileNames, localLdrawManifestReady,
} from './connectors.js';

const PARTS_LIBRARY_PATH = 'https://raw.githubusercontent.com/gkjohnson/ldraw-parts-library/master/complete/ldraw/';
// Abu-abu netral, seperti meja foto produk: latar berwarna ikut mewarnai kesan plastiknya.
const STUDIO_COLOR = 0x96989b;
let sequentialOverlap = 0.15; // mutable — build-style presets tune this

// Locally bundled part geometry (see scripts/bundle-common-parts.py) — every part our
// own built-in model library (models/*.mpd) and the AI generator's core whitelist
// actually use, fetched once so the app doesn't depend on the live CDN mirror's uptime
// or rate limits for the common case. Anything not bundled (rare/uncommon parts) still
// falls back to the CDN below, so coverage is never reduced, just made more resilient.
//
// The manifest and the path resolver now live in connectors.js, which needs exactly the
// same resolution to read a part's .dat for its connectors. Kept in one place rather than
// duplicated, so the two can never disagree about where a file lives.
// The current gkjohnson library keeps LDraw subparts in `parts/s/`, while the
// Three.js LDrawLoader first probes `parts/<name>.dat` for a reference such as
// `6015s01.dat`. Redirect only that subpart naming pattern; ordinary parts must
// continue resolving from `parts/` and primitives from `p/`.
const ldrawLoadingManager = new THREE.LoadingManager();
// --- Sub-berkas MPD disajikan dari memori, bukan dari jaringan ---
//
// MPD LEGO asli menamai submodelnya dengan awalan gaya subpart, misalnya
// `0 FILE s\10298 - 3660bs01.dat`, dan rujukannya sama persis. LDrawLoader tetap membuang
// awalan `s\` lalu mencari berkas itu ke internet. Terukur pada samples/10298-1 vespa.mpd:
// 436 permintaan 404, hampir semuanya untuk sub-berkas yang sejak awal ADA di dalam berkas
// yang sedang dibuka, dan modelnya tidak selesai disiapkan dalam 180 detik.
//
// Perbaikan yang sama sudah terbukti di editor. Nama dokumen sengaja menang atas part
// library bernama sama: begitulah arti definisi inline di MPD.
let mpdSubfileBlobs = null;
const normaliseMpdKey = (name) => String(name)
  .replace(/\\/g, '/')
  .replace(/^(?:parts\/|p\/|s\/)+/i, '')
  .toLowerCase();

function releaseMpdSubfiles() {
  if (!mpdSubfileBlobs) return;
  mpdSubfileBlobs.forEach((url) => URL.revokeObjectURL(url));
  mpdSubfileBlobs = null;
}

function registerMpdSubfiles(text) {
  releaseMpdSubfiles();
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const map = new Map();
  let name = null;
  let buf = [];
  const rawNames = [];
  const flush = () => {
    if (!name) return;
    rawNames.push(name);
    map.set(normaliseMpdKey(name), URL.createObjectURL(new Blob([`${buf.join('\n')}\n`], { type: 'text/plain' })));
  };
  lines.forEach((line) => {
    const m = line.trim().match(/^0\s+FILE\s+(.+)$/i);
    if (m) { flush(); name = m[1].trim(); buf = [line]; return; }
    if (name) buf.push(line);
  });
  flush();
  if (map.size) mpdSubfileBlobs = map;
  // connectors.js mengambil berkas part sendiri, di luar loading manager, jadi ia perlu
  // diberi tahu nama mana yang milik dokumen - kalau tidak, tiap nama menghabiskan empat
  // permintaan CDN yang pasti gagal.
  setDocumentSubfileNames(rawNames);
}

ldrawLoadingManager.setURLModifier((url) => {
  const match = url.match(/(\/complete\/ldraw\/parts\/)([^/]*s\d+\.dat)(?=\?|$)/i);
  const cdnUrl = (!match || match[1].endsWith('/parts/s/')) ? url : url.replace(match[1], `${match[1]}s/`);

  const relMatch = cdnUrl.match(/\/complete\/ldraw\/(.+?)(?:\?|$)/i);
  const relPath = relMatch && relMatch[1];
  if (!relPath) return cdnUrl;

  const own = mpdSubfileBlobs && mpdSubfileBlobs.get(normaliseMpdKey(decodeURIComponent(relPath)));
  if (own) return own;

  const localHit = resolveLocalLdrawPath(relPath);
  if (localHit) return `ldraw-library/${localHit}`;
  // Jalur untuk CDN dirapikan juga, bukan hanya jalur pencarian lokal. LDrawLoader menebak
  // lokasi berkas dengan MENUMPUK awalan (`parts/p/48/x.dat`, `parts/parts/s/x.dat`);
  // tebakan seperti itu 404 di mana pun, jadi loader tidak pernah sampai ke tebakan
  // berikutnya yang benar. Yang dibuang hanya tumpukannya - awalan terakhir dipertahankan.
  const canonical = relPath.replace(/^((?:(?:parts|p)\/)+)/i, (run) => {
    const segs = run.replace(/\/$/, '').split('/');
    return `${segs[segs.length - 1]}/`;
  });
  return canonical === relPath ? cdnUrl : cdnUrl.replace(relPath, canonical);
});
const ASPECT_PRESETS = {
  '9:16': { w: 1080, h: 1920 },
  '16:9': { w: 1920, h: 1080 },
  '4:5': { w: 1080, h: 1350 },
  '1:1': { w: 1080, h: 1080 },
};

// --- AI model generation (Gemini) ---
// Curated whitelist of common LDraw part filenames known to resolve against
// PARTS_LIBRARY_PATH. Kept intentionally small and mostly brick/plate/tile/slope
// shapes so the AI has a reliable, buildable vocabulary for furniture/vehicles
// without risking hallucinated part filenames that would silently fail to load.
// studsX/studsZ = footprint in studs (footprint LDU = studs * 20); heightLDU = the
// part's own height along Y. Given explicitly so the AI can compute non-overlapping
// bounding boxes and correct stacking offsets instead of guessing from a category name.
const AI_PART_WHITELIST = [
  { id: '3005.dat', name: 'Brick 1x1', category: 'brick', studsX: 1, studsZ: 1, heightLDU: 24 },
  { id: '3004.dat', name: 'Brick 1x2', category: 'brick', studsX: 1, studsZ: 2, heightLDU: 24 },
  { id: '3622.dat', name: 'Brick 1x3', category: 'brick', studsX: 1, studsZ: 3, heightLDU: 24 },
  { id: '3010.dat', name: 'Brick 1x4', category: 'brick', studsX: 1, studsZ: 4, heightLDU: 24 },
  { id: '3009.dat', name: 'Brick 1x6', category: 'brick', studsX: 1, studsZ: 6, heightLDU: 24 },
  { id: '3008.dat', name: 'Brick 1x8', category: 'brick', studsX: 1, studsZ: 8, heightLDU: 24 },
  { id: '3003.dat', name: 'Brick 2x2', category: 'brick', studsX: 2, studsZ: 2, heightLDU: 24 },
  { id: '3002.dat', name: 'Brick 2x3', category: 'brick', studsX: 2, studsZ: 3, heightLDU: 24 },
  { id: '3001.dat', name: 'Brick 2x4', category: 'brick', studsX: 2, studsZ: 4, heightLDU: 24 },
  { id: '2456.dat', name: 'Brick 2x6', category: 'brick', studsX: 2, studsZ: 6, heightLDU: 24 },
  { id: '3007.dat', name: 'Brick 2x8', category: 'brick', studsX: 2, studsZ: 8, heightLDU: 24 },
  { id: '3062b.dat', name: 'Brick Round 1x1', category: 'brick', studsX: 1, studsZ: 1, heightLDU: 24 },
  { id: '3941.dat', name: 'Brick Round 2x2', category: 'brick', studsX: 2, studsZ: 2, heightLDU: 24 },
  { id: '3024.dat', name: 'Plate 1x1', category: 'plate', studsX: 1, studsZ: 1, heightLDU: 8 },
  { id: '3023.dat', name: 'Plate 1x2', category: 'plate', studsX: 1, studsZ: 2, heightLDU: 8 },
  { id: '3623.dat', name: 'Plate 1x3', category: 'plate', studsX: 1, studsZ: 3, heightLDU: 8 },
  { id: '3710.dat', name: 'Plate 1x4', category: 'plate', studsX: 1, studsZ: 4, heightLDU: 8 },
  { id: '3666.dat', name: 'Plate 1x6', category: 'plate', studsX: 1, studsZ: 6, heightLDU: 8 },
  { id: '3022.dat', name: 'Plate 2x2', category: 'plate', studsX: 2, studsZ: 2, heightLDU: 8 },
  { id: '3021.dat', name: 'Plate 2x3', category: 'plate', studsX: 2, studsZ: 3, heightLDU: 8 },
  { id: '3020.dat', name: 'Plate 2x4', category: 'plate', studsX: 2, studsZ: 4, heightLDU: 8 },
  { id: '3031.dat', name: 'Plate 4x4', category: 'plate', studsX: 4, studsZ: 4, heightLDU: 8 },
  { id: '4073.dat', name: 'Plate Round 1x1', category: 'plate', studsX: 1, studsZ: 1, heightLDU: 8 },
  { id: '3070b.dat', name: 'Tile 1x1', category: 'tile', studsX: 1, studsZ: 1, heightLDU: 8 },
  { id: '3069b.dat', name: 'Tile 1x2', category: 'tile', studsX: 1, studsZ: 2, heightLDU: 8 },
  { id: '3068b.dat', name: 'Tile 2x2', category: 'tile', studsX: 2, studsZ: 2, heightLDU: 8 },
  { id: '3040.dat', name: 'Slope 45 2x1', category: 'slope', studsX: 1, studsZ: 2, heightLDU: 24 },
  { id: '3039.dat', name: 'Slope 45 2x2', category: 'slope', studsX: 2, studsZ: 2, heightLDU: 24 },
  { id: '3037.dat', name: 'Slope 45 4x2', category: 'slope', studsX: 2, studsZ: 4, heightLDU: 24 },
  { id: '4589.dat', name: 'Cone 1x1', category: 'other', studsX: 1, studsZ: 1, heightLDU: 24 },
  { id: '3958.dat', name: 'Plate 6x6', category: 'plate', studsX: 6, studsZ: 6, heightLDU: 8 },
];
// Standard LDraw palette codes, labeled in Indonesian for the AI tab's UI/prompt.
const AI_COLOR_TABLE = [
  { code: '0', name: 'Hitam' },
  { code: '1', name: 'Biru' },
  { code: '2', name: 'Hijau' },
  { code: '4', name: 'Merah' },
  { code: '6', name: 'Coklat' },
  { code: '7', name: 'Abu-abu terang' },
  { code: '8', name: 'Abu-abu tua' },
  { code: '14', name: 'Kuning' },
  { code: '15', name: 'Putih' },
  { code: '25', name: 'Oranye' },
  { code: '27', name: 'Lime' },
  { code: '71', name: 'Abu-abu kebiruan terang' },
  { code: '72', name: 'Abu-abu kebiruan tua' },
  { code: '191', name: 'Oranye terang' },
  { code: '226', name: 'Kuning terang' },
  { code: '320', name: 'Merah tua' },
  // Ditambahkan setelah menghitung pemakaian warna di empat model nyata (Cafe Corner, Iron
  // Man, gerobak, rumah sheriff). Reddish Brown dan Tan masing-masing warna ke-5 dan ke-6
  // paling sering dipakai di sana - 246 dan 164 baris - dan keduanya TIDAK ada di daftar
  // ini, sementara Lime dan Bright Light Yellow yang ada nyaris tidak muncul sama sekali.
  // AI tidak bisa memilih warna yang tidak pernah ditawarkan kepadanya.
  { code: '70', name: 'Coklat kemerahan' },
  { code: '19', name: 'Krem (tan)' },
  { code: '28', name: 'Krem tua' },
  { code: '272', name: 'Biru tua' },
  { code: '73', name: 'Biru medium' },
  { code: '78', name: 'Kulit terang' },
];
const AI_COLOR_CODE_SET = new Set(AI_COLOR_TABLE.map((c) => c.code));

// Row-major 3x3 rotation matrices for the fixed rotation presets exposed to the AI,
// so it never has to emit raw (and easily-invalid) matrix floats itself.
const ROTATION_MATRICES = {
  IDENTITY: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  ROT_X_90: [1, 0, 0, 0, 0, -1, 0, 1, 0],
  ROT_X_180: [1, 0, 0, 0, -1, 0, 0, 0, -1],
  ROT_X_270: [1, 0, 0, 0, 0, 1, 0, -1, 0],
  ROT_Y_90: [0, 0, 1, 0, 1, 0, -1, 0, 0],
  ROT_Y_180: [-1, 0, 0, 0, 1, 0, 0, 0, -1],
  ROT_Y_270: [0, 0, -1, 0, 1, 0, 1, 0, 0],
  ROT_Z_90: [0, -1, 0, 1, 0, 0, 0, 0, 1],
  ROT_Z_180: [-1, 0, 0, 0, -1, 0, 0, 0, 1],
  ROT_Z_270: [0, 1, 0, -1, 0, 0, 0, 0, 1],
};

// Schema enum is built per-request from the retrieved candidate subset (see
// selectCandidateParts below), never from the full multi-thousand-entry catalog — an
// enum that large would blow up the request size and likely break structured output.
function buildAIPlanSchema(candidateParts) {
  return {
    type: 'OBJECT',
    properties: {
      modelName: { type: 'STRING', description: 'Nama singkat model yang dibangun, dalam Bahasa Indonesia.' },
      parts: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            partId: { type: 'STRING', enum: candidateParts.map((p) => p.id) },
            color: { type: 'STRING', enum: AI_COLOR_TABLE.map((c) => c.code) },
            position: {
              type: 'OBJECT',
              properties: {
                x: { type: 'NUMBER' },
                y: { type: 'NUMBER' },
                z: { type: 'NUMBER' },
              },
              required: ['x', 'y', 'z'],
            },
            rotation: { type: 'STRING', enum: Object.keys(ROTATION_MATRICES) },
          },
          required: ['partId', 'color', 'position', 'rotation'],
        },
      },
    },
    required: ['modelName', 'parts'],
  };
}

const AI_POSITION_LIMIT = 2000; // LDU — defensive clamp regardless of what the model returns

// --- Real parts catalog (large, verified) + retrieval ---
// Bundled once via scripts/generate-parts-catalog.mjs from the same LDraw parts library
// PARTS_LIBRARY_PATH already fetches geometry from at runtime — thousands of real,
// verified-to-exist part filenames, categorized with best-effort dimensions. Loaded once;
// AI_PART_WHITELIST above stays as the always-included "core structural" subset (already
// tested in the app) rather than being replaced outright.
let PARTS_CATALOG = [];
function loadPartsCatalog() {
  return fetch('data/partsCatalog.json')
    .then((res) => res.json())
    .then((data) => { PARTS_CATALOG = data.parts || []; })
    .catch((err) => { console.warn('Gagal memuat katalog part (fallback ke daftar inti):', err); PARTS_CATALOG = []; });
}
const partsCatalogReady = loadPartsCatalog();

const AI_STOPWORDS = new Set([
  'buatkan', 'buat', 'tolong', 'yang', 'dengan', 'dan', 'untuk', 'sebuah', 'ini', 'itu',
  'saya', 'aku', 'ke', 'di', 'dari', 'the', 'a', 'an', 'of', 'for', 'to', 'me', 'please',
]);

// Bridges Indonesian/English furniture-and-object concepts to the English part-shape
// vocabulary LDraw descriptions actually use ("meja"/"table" never literally appears in a
// part description, but "plate"/"tile" does) — small and meant to grow over time.
const AI_PROMPT_KEYWORD_MAP = {
  meja: ['table', 'plate', 'tile'],
  table: ['table', 'plate', 'tile'],
  kursi: ['chair', 'seat'],
  chair: ['chair', 'seat'],
  mobil: ['car', 'wheel', 'window'],
  car: ['car', 'wheel', 'window'],
  roda: ['wheel', 'tyre', 'tire'],
  jendela: ['window'],
  window: ['window'],
  pintu: ['door'],
  door: ['door'],
  atap: ['roof', 'slope'],
  roof: ['roof', 'slope'],
  rumah: ['door', 'window', 'roof', 'slope'],
  house: ['door', 'window', 'roof', 'slope'],
  pohon: ['plant', 'leaf', 'leaves'],
  tree: ['plant', 'leaf', 'leaves'],
};

function tokenizeAIPrompt(text) {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !AI_STOPWORDS.has(w));
}

function expandAITokens(tokens) {
  const expanded = new Set(tokens);
  tokens.forEach((t) => (AI_PROMPT_KEYWORD_MAP[t] || []).forEach((s) => expanded.add(s)));
  return expanded;
}

function getAIDefaultStarterSet(limitPerCategory = 15) {
  const byCategory = new Map();
  for (const p of PARTS_CATALOG) {
    if (p.heightLDU == null || p.studsX == null || p.studsZ == null) continue;
    const bucket = byCategory.get(p.category) || [];
    if (bucket.length < limitPerCategory) {
      bucket.push(p);
      byCategory.set(p.category, bucket);
    }
  }
  return [...byCategory.values()].flat();
}

// Simple keyword/category scorer over the catalog (not a real search engine — one linear
// pass is plenty for a few-thousand-entry array run once per button click). Always unions
// in the small, already-tested AI_PART_WHITELIST core so basic bricks/plates are available
// regardless of what the prompt matches.
function selectCandidateParts(promptText, { limit = 200, hardCap = 300 } = {}) {
  const core = AI_PART_WHITELIST;
  if (!PARTS_CATALOG.length) return core;

  const expanded = expandAITokens(tokenizeAIPrompt(promptText));
  const scored = [];
  for (const p of PARTS_CATALOG) {
    if (p.heightLDU == null || p.studsX == null || p.studsZ == null) continue;
    let score = 0;
    const descLower = p.desc.toLowerCase();
    for (const term of expanded) {
      if (p.category === term) score += 5;
      if (descLower.includes(term)) score += 3;
    }
    if (p.dimsConfident && p.heightConfident) score += 1;
    if (score > 0) scored.push({ p, score });
  }
  // Part yang punya salinan lokal didahulukan, bukan sekadar diberi nilai tambah.
  //
  // Alasannya bukan kecepatan: part yang tidak dibundel diambil dari CDN saat dipakai, dan
  // kalau gagal keping itu hilang dari model yang baru saja dibuatkan AI. Dari 4.684 part
  // yang lolos saringan dimensi hanya 686 yang lokal - tanpa pemisahan ini 85% saran AI
  // adalah part yang belum tentu muncul. Kolam non-lokal tetap dipakai untuk menambal kalau
  // yang lokal terlalu sedikit, karena permintaan yang tidak umum lebih baik dijawab dengan
  // part yang mungkin perlu diunduh daripada tidak dijawab sama sekali.
  scored.sort((a, b) => b.score - a.score);
  const isBundled = (p) => !!resolveLocalLdrawPath(`parts/${p.id}`);
  const localFirst = scored.filter((s) => isBundled(s.p));
  const remote = scored.filter((s) => !isBundled(s.p));
  let candidates = [...localFirst, ...remote].slice(0, limit).map((s) => s.p);
  if (candidates.length === 0) candidates = getAIDefaultStarterSet();

  const seen = new Set();
  const merged = [...core, ...candidates].filter((p) => {
    if (seen.has(p.id)) return false;
    seen.add(p.id);
    return true;
  });
  // Normalize shape: AI_PART_WHITELIST entries use `name` (hand-verified, always confident);
  // catalog entries use `desc` and carry their own confidence flags from the generator script.
  return merged.slice(0, hardCap).map((p) => ({
    id: p.id,
    name: p.name || p.desc,
    category: p.category,
    studsX: p.studsX,
    studsZ: p.studsZ,
    heightLDU: p.heightLDU,
    dimsConfident: p.dimsConfident !== undefined ? p.dimsConfident : true,
    heightConfident: p.heightConfident !== undefined ? p.heightConfident : true,
  }));
}

function easeAssembly(t) {
  return t * t * (3 - 2 * t); // smoothstep
}

// Per-build-style easing for the main position/orientation tween. Everything but
// "rain" keeps the original smoothstep (symmetric ease-in/ease-out — reads as a
// deliberate, controlled placement). "Rain" uses a pure quadratic ease-IN instead:
// real falling objects accelerate the whole way down, they don't decelerate into
// place, so sharing smoothstep with the other styles made drops look like they were
// floating down rather than actually falling.
const EASING_FNS = {
  smoothstep: easeAssembly,
  gravity: (t) => t * t,
};

const BUILD_STYLE_PRESETS = {
  // "Smooth Build" is the neutral baseline — it deliberately leaves cameraFollow
  // untouched (the checkbox's own default, checked, already gives it Cinematic Camera).
  // The in-transit tumble it used to always add is now its own independent "Gaya
  // terbang" choice (Berputar) instead of being tied to this one build style.
  smooth: { pieceSpeed: 0.6, overlap: 0.15 },
  // fast + static wide shot: a lingering per-part dolly would fight the snappy pace
  fast: { pieceSpeed: 0.25, overlap: 0.05, cameraFollow: false },
  // slower and deliberately dramatic, with the camera dollying to each brick
  cinematic: { pieceSpeed: 0.9, overlap: 0.2, cameraFollow: true },
  // one piece fully lands before the next starts (no overlap), camera close on each
  // step — reads like following along a real instruction booklet
  stepbystep: { pieceSpeed: 1.2, overlap: 0, cameraFollow: true },
  // parts fall straight down from above their own resting spot instead of scattering
  // outward on the ground, bottom-of-the-model first up to the top — like rain, and
  // it also means gravity order actually makes physical sense (nothing lands on top
  // of empty air). A wide static-ish shot reads the overall shower better than a
  // tight per-part dolly, so cameraFollow stays off.
  // hideUntilTurn: keping yang belum gilirannya TIDAK terlihat. Sebelumnya semuanya menggantung
  // di atas model sejak awal - awan keping di langit yang terpotong tepi bingkai - padahal hujan
  // mestinya muncul lalu jatuh. Jarak jatuhnya juga dipendekkan (lihat computeRainLayout).
  rain: { pieceSpeed: 0.38, overlap: 0.1, cameraFollow: false, scatterLayout: 'rain', orderBy: 'height', easing: 'gravity', hideUntilTurn: true },
  // Rak komponen: keping menunggu di rak (kisi) di sisi layar, ditarik satu per satu dengan kabel ke tempatnya. Mode baru,
  // tidak mengubah mode lain. Posisi awal tiap keping diatur oleh setupRack() setelah urutan rakit diketahui.
  rack: { pieceSpeed: 0.7, overlap: 0.1, cameraFollow: false, scatterLayout: 'rack', hideUntilTurn: true, rack: true },
  // No flight at all: each part is simply absent until its turn, then present at its finished
  // pose with a click. Every defect this project has spent its time on — pieces passing
  // through the build, arriving from an impossible side, tumbling as they land — is a property
  // of the journey, and this style has no journey. What it still has to get right is the
  // ORDER, which is shared with every other style, so an inner piece appearing after the shell
  // that covers it would be just as wrong here.
  //
  // One at a time (no overlap) and quick: the reason to watch this is to read the sequence,
  // and two pieces appearing at once makes it harder, not faster.
  instant: {
    pieceSpeed: 0.22, overlap: 0, cameraFollow: false,
    scatterLayout: 'instant', instantSnap: true,
  },
};

// --- DOM refs ---
const statusPillEl = document.getElementById('statusPill');
const loadedModelNameEl = document.getElementById('loadedModelName');
const dropEl = document.getElementById('drop');
const fileInput = document.getElementById('fileInput');
const builtinModelSelectEl = document.getElementById('builtinModelSelect');
const builtinModelDatalistEl = document.getElementById('builtinModelDatalist');
const autoRotateEl = document.getElementById('autoRotate');
const autoRotateRowEl = document.getElementById('autoRotateRow');
const rotateSpeedRowEl = document.getElementById('rotateSpeedRow');
const speedEl = document.getElementById('speed');
const cameraFollowEl = document.getElementById('cameraFollow');
const cameraFollowModeEl = document.getElementById('cameraFollowMode');
const followZoomEl = document.getElementById('followZoom');
const followSmoothnessEl = document.getElementById('followSmoothness');
const revealEnabledEl = document.getElementById('revealEnabled');
const showcaseBtn = document.getElementById('showcasePreset');
const heroPresetBtn = document.getElementById('heroPreset');
const reelsBtn = document.getElementById('reelsRecord');
const buildStyleEl = document.getElementById('buildStyle');
const instantSnapFlipEl = document.getElementById('instantSnapFlip');
const instantSnapFlipRowEl = document.getElementById('instantSnapFlipRow');
const instantSnapFlipHintEl = document.getElementById('instantSnapFlipHint');
const pieceSpeedEl = document.getElementById('pieceSpeed');
const batchSizeEl = document.getElementById('batchSize');
const batchHintEl = document.getElementById('batchHint');
const batchAvoidClipEl = document.getElementById('batchAvoidClip');
const noClipEl = document.getElementById('noClipGuarantee');
const disasmEl = document.getElementById('disasmOrder');
// Gaya "Rak komponen" meniru orang merakit: selalu bebas tembus (kelompok hanya keping yang saling bebas + pencarian jalur penuh).
const avoidClipOn = () => !!(batchAvoidClipEl && batchAvoidClipEl.checked) || isRackStyle();
const autoTargetDurationEl = document.getElementById('autoTargetDuration');
const targetDurationSecondsEl = document.getElementById('targetDurationSeconds');
const targetDurationReadoutEl = document.getElementById('targetDurationReadout');
const scatterLayoutEl = document.getElementById('scatterLayout');
const buildDirectionEl = document.getElementById('buildDirection');
const flightStyleEl = document.getElementById('flightStyle');
const resetViewBtn = document.getElementById('resetView');
const prepareAllBtn = document.getElementById('prepareAll');
const prepareSelectedBtn = document.getElementById('prepareSelected');
const playPauseBtn = document.getElementById('playPauseAssembly');
const restartBtn = document.getElementById('restartAssembly');
const stopBtn = document.getElementById('stopAssembly');
const soundEnabledEl = document.getElementById('soundEnabled');
const soundChoiceEl = document.getElementById('soundChoice');
const completionSoundChoiceEl = document.getElementById('completionSoundChoice');
const soundUploadEl = document.getElementById('soundUpload');
const soundUploadBtn = document.getElementById('soundUploadBtn');
const musicChoiceEl = document.getElementById('musicChoice');
const musicVolumeEl = document.getElementById('musicVolume');
const musicUploadEl = document.getElementById('musicUpload');
const musicUploadBtn = document.getElementById('musicUploadBtn');
const clearSelectionBtn = document.getElementById('clearSelection');
const selectionCountEl = document.getElementById('selectionCount');
const colorSelectEl = document.getElementById('colorSelect');
const colorThemeEl = document.getElementById('colorTheme');
const colorThemeCustomEl = document.getElementById('colorThemeCustom');
const colorThemeCustomRowEl = document.getElementById('colorThemeCustomRow');
const showEdgesEl = document.getElementById('showEdges');
const lockGroundOrbitEl = document.getElementById('lockGroundOrbit');
const materialRoughnessEl = document.getElementById('materialRoughness');
const exposureEl = document.getElementById('exposure');
const premiumRenderEl = document.getElementById('premiumRender');
const backgroundColorPickerEl = document.getElementById('backgroundColorPicker');
const backgroundPatternEl = document.getElementById('backgroundPattern');
const gradientColorsRowEl = document.getElementById('gradientColorsRow');
const backgroundColorRowEl = document.getElementById('backgroundColorRow');
const floorPatternEl = document.getElementById('floorPattern');
const floorColorEl = document.getElementById('floorColor');
const floorColorRowEl = document.getElementById('floorColorRow');
const gradientColorCenterEl = document.getElementById('gradientColorCenter');
const gradientColorEdgeEl = document.getElementById('gradientColorEdge');
const gradientPresetRowEl = document.getElementById('gradientPresetRow');
const watermarkTypeEl = document.getElementById('watermarkType');
const watermarkTextControlsEl = document.getElementById('watermarkTextControls');
const watermarkTextEl = document.getElementById('watermarkText');
const watermarkFontEl = document.getElementById('watermarkFont');
const watermarkBoldEl = document.getElementById('watermarkBold');
const watermarkItalicEl = document.getElementById('watermarkItalic');
const watermarkUnderlineEl = document.getElementById('watermarkUnderline');
const watermarkOutlineEl = document.getElementById('watermarkOutline');
const watermarkColorEl = document.getElementById('watermarkColor');
const watermarkSizeEl = document.getElementById('watermarkSize');
const watermarkPlacementEl = document.getElementById('watermarkPlacement');
const watermarkPlacementHintEl = document.getElementById('watermarkPlacementHint');
const watermarkCustomRowEl = document.getElementById('watermarkCustomRow');
const watermarkCustomXEl = document.getElementById('watermarkCustomX');
const watermarkCustomZEl = document.getElementById('watermarkCustomZ');
const watermarkLogoControlsEl = document.getElementById('watermarkLogoControls');
const watermarkLogoInputEl = document.getElementById('watermarkLogoInput');
const watermarkLogoUploadBtn = document.getElementById('watermarkLogoUpload');
const watermarkLogoNameEl = document.getElementById('watermarkLogoName');
const clearWatermarkBtn = document.getElementById('clearWatermark');
const recordAspectEl = document.getElementById('recordAspect');
const driveModeEl = document.getElementById('driveMode');
const driveForwardEl = document.getElementById('driveForward');
const driveFlyEl = document.getElementById('driveFly');
const exportSizeEl = document.getElementById('exportSize');
const exportTransparentEl = document.getElementById('exportTransparent');
const exportPngBtn = document.getElementById('exportPngBtn');
const autoAssembleOnRecordEl = document.getElementById('autoAssembleOnRecord');
const importAssembledEl = document.getElementById('importAssembled');
const recordToggleBtn = document.getElementById('recordToggle');
const recordIndicatorEl = document.getElementById('recordIndicator');
const recordTimerEl = document.getElementById('recordTimer');
const canvasFrameEl = document.getElementById('canvasFrame');
const modelChooserEl = document.getElementById('modelChooser');
const modelChoicesEl = document.getElementById('modelChoices');
const importPreviewBarEl = document.getElementById('importPreviewBar');
const importPreviewNameEl = document.getElementById('importPreviewName');
const importPreviewMetaEl = document.getElementById('importPreviewMeta');
const confirmImportBtn = document.getElementById('confirmImport');
const cancelImportBtn = document.getElementById('cancelImport');
const panelEl = document.getElementById('panel');
const collapseToggleEl = document.getElementById('collapseToggle');
const panelTransparencyEl = document.getElementById('panelTransparency');
const aiApiKeyInputEl = document.getElementById('aiApiKeyInput');
const aiApiKeyToggleBtn = document.getElementById('aiApiKeyToggle');
const aiTestConnectionBtn = document.getElementById('aiTestConnectionBtn');
const aiConnectionStatusEl = document.getElementById('aiConnectionStatus');
const aiModelSelectEl = document.getElementById('aiModelSelect');
const aiReloadModelsBtn = document.getElementById('aiReloadModelsBtn');
const aiPromptEl = document.getElementById('aiPrompt');
const aiGenerateBtn = document.getElementById('aiGenerateBtn');
const aiGenerateStatusEl = document.getElementById('aiGenerateStatus');
const aiExportBtn = document.getElementById('aiExportBtn');

// A native <input type=color> opens its OS picker anchored to wherever that input
// sits on screen — and every one of these lives in the top-left panel, right over
// the 3D canvas. That put the picker directly on top of the model the user was
// trying to preview a color change on. Moving the real input to a fixed corner
// (bottom-right, out of the way) and showing a lookalike swatch in its place keeps
// the popup off the model without changing how the control looks or is labeled.
function deconflictColorPicker(inputEl) {
  const proxy = document.createElement('span');
  proxy.className = 'colorSwatchProxy';
  proxy.style.background = inputEl.value;
  inputEl.classList.add('colorPickerAnchor');
  inputEl.parentNode.insertBefore(proxy, inputEl);
  proxy.addEventListener('click', (e) => {
    // Without this, the surrounding <label> forwards the same click to inputEl on
    // its own (native label-activates-control behavior), firing the picker twice.
    e.preventDefault();
    inputEl.click();
  });
  inputEl.addEventListener('input', () => { proxy.style.background = inputEl.value; });
  inputEl._colorProxy = proxy;
}
[colorThemeCustomEl, backgroundColorPickerEl, floorColorEl, gradientColorCenterEl, gradientColorEdgeEl, watermarkColorEl]
  .forEach(deconflictColorPicker);

const SKY_RADIUS = 12000;

// --- Scene setup ---
const scene = new THREE.Scene();

// A real lit/tone-mapped sphere instead of a flat scene.background Color: a plain
// Color background bypasses tone mapping entirely, so even with the exact same hex
// value it renders visibly lighter/darker than the tone-mapped, lit ground plane —
// looking like two different "wall vs sky" colors. Routing the backdrop through the
// same MeshBasicMaterial + toneMapped pipeline makes it match the floor seamlessly.
const skyMat = new THREE.MeshBasicMaterial({ color: STUDIO_COLOR, side: THREE.BackSide, toneMapped: true });
// Ground and sky sit at nearly the same depth precisely where they visually meet (the
// horizon), which is exactly the kind of case a finite-precision depth buffer can't
// perfectly resolve — no amount of subdivision/offset tuning fully eliminated the
// resulting hairline/dashed seam some users kept hitting at particular angles.
// Removing the competition entirely (standard skybox technique) instead of trying to
// win it more precisely: the sky never writes depth and always renders first, so
// ground (and everything else) simply paints over it — there is no longer any pixel
// where the two are compared against each other in the depth buffer at all.
skyMat.depthWrite = false;
const skySphere = new THREE.Mesh(new THREE.SphereGeometry(SKY_RADIUS, 32, 16), skyMat);
skySphere.renderOrder = -1000;
scene.add(skySphere);

// far = SKY_RADIUS * 1.2, bukan 5000. Bola langit berjari-jari 12000, jadi dengan far 5000
// ia ada DI LUAR jangkauan kamera dan layar tampak hitam pekat sampai sebuah model dibingkai
// - saat itu barulah frameCameraToBox menaikkan far. Nilai awalnya kini sama dengan nilai
// yang toh dipakai aplikasi ini sepanjang waktu setelah model pertama dimuat.
const camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 0.1, SKY_RADIUS * 1.2);
camera.position.set(150, 150, 250);

// Prioritas GPU yang diminta ke browser (disimpan; berlaku setelah muat ulang). Halaman web tidak bisa memilih satu GPU
// tertentu; yang ada hanya petunjuk powerPreference. 'high' = GPU terkuat (bawaan), 'low' = hemat daya, 'auto' = browser.
const GPU_PREF_KEY = 'viewerGpuPref';
const GPU_PREF_MAP = { high: 'high-performance', low: 'low-power', auto: 'default' };
function readGpuPref() {
  try { const v = localStorage.getItem(GPU_PREF_KEY); return GPU_PREF_MAP[v] ? v : 'high'; } catch { return 'high'; }
}

const renderer = new THREE.WebGLRenderer({
  antialias: true,
  // Needed only by the PNG export's transparent-background option, and free the rest of the
  // time: the sky sphere covers every pixel, so with it visible the output is opaque either
  // way. Hiding it is what lets alpha through.
  alpha: true,
  preserveDrawingBuffer: true, // required for smooth canvas.captureStream() recording — avoids extra internal readback copies
  powerPreference: GPU_PREF_MAP[readGpuPref()],
  // Tried `logarithmicDepthBuffer: true` here to fix a rare hairline seam on the huge
  // ground plane (see the plane subdivision below, which handles that on its own) —
  // reverted because it introduced a WORSE regression: visible flicker at the touching
  // seams between adjacent bricks during assembly. Logarithmic depth buffers are known
  // to reduce near-camera precision for exactly this kind of small, close, coincident
  // geometry, especially with this scene's very large camera.far. Not worth the trade.
});
// Capped, not raw devicePixelRatio — many phones report 3 (or more), which renders
// 9x the actual pixels for a barely-perceptible sharpness gain over 2x, at real cost
// to frame rate on a mobile GPU. 2 stays visually sharp while protecting performance.
const MAX_PIXEL_RATIO = 2;
renderer.setPixelRatio(Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
// VSM filters the moving shadow continuously instead of switching between a small
// set of PCF taps. That avoids the visible crawling/popping produced when a model
// rotates or a brick lands between shadow-map texels.
renderer.shadowMap.type = THREE.VSMShadowMap;
// Shadows depend on the LIGHT and the GEOMETRY, never on where the camera is — so
// re-rendering the whole shadow atlas every frame is pure waste whenever the model
// itself is holding still. Measured cost of one shadow refresh: +105% frame render
// time on a 95-part model (2.0ms -> 4.1ms) and +37% on a 1057-part one (15.5 -> 21.2ms).
// With autoUpdate on, merely orbiting the camera around a stationary model paid that
// every single frame for an identical result, which is what made orbiting feel heavy.
// So: refresh on demand instead. The per-frame request in stepSimulation already
// covers everything that actually moves geometry (assembly playback, the turntable,
// recording steps), and the explicit `needsUpdate = true` calls elsewhere cover the
// one-off changes (import, scatter/prepare, stop, light/frustum rescale) — that logic
// was already in place and correct, just made redundant by autoUpdate always winning
// first. Only the model's own meshes cast shadows (see loader.parse), so nothing else
// moving in the scene — the camera-facing watermark billboard included — can stale it.
renderer.shadowMap.autoUpdate = false;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
canvasFrameEl.appendChild(renderer.domElement);

// Lingkungan pantulan. Bawaan tetap RoomEnvironment (tampilan lama tidak berubah). `?env=studio` memakai studio
// prosedural: ruang netral terang + softbox persegi panjang (atas, kiri-depan sebagai key, kanan sebagai fill, strip
// rim belakang). Softbox itulah yang membuat plastik ABS memantulkan sorotan lembut berbentuk kotak seperti foto produk,
// tanpa berkas HDRI eksternal. Intensitas >1 diizinkan karena target PMREM berformat float.
function buildStudioEnvironmentScene() {
  const s = new THREE.Scene();
  const room = new THREE.Mesh(
    new THREE.BoxGeometry(40, 24, 40),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(0.55, 0.55, 0.6), side: THREE.BackSide }),
  );
  room.position.y = 10;
  s.add(room);
  const panel = (w, h, x, y, z, intensity, tint = [1, 1, 1]) => {
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(w, h),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(tint[0] * intensity, tint[1] * intensity, tint[2] * intensity), side: THREE.DoubleSide }),
    );
    m.position.set(x, y, z);
    m.lookAt(0, 4, 0);
    s.add(m);
  };
  panel(22, 16, 0, 21, 0, 6.0);                   // softbox atas besar
  panel(10, 14, -16, 10, 12, 7.0, [1, 0.95, 0.86]); // key kiri-depan, hangat
  panel(14, 14, 17, 8, 4, 3.0, [0.9, 0.95, 1]);     // fill kanan, dingin
  panel(22, 3, 0, 9, -18, 4.0);                   // strip rim belakang
  panel(30, 30, 0, -1.9, 0, 0.35);                 // lantai terang netral: bagian bawah brick tidak hitam
  return s;
}
const envModeEl = document.getElementById('envMode');
function setEnvironmentMode(mode) {
  const gen = new THREE.PMREMGenerator(renderer);
  const old = scene.environment;
  scene.environment = mode === 'studio'
    ? gen.fromScene(buildStudioEnvironmentScene(), 0.03).texture
    : gen.fromScene(new RoomEnvironment(), 0.04).texture;
  gen.dispose();
  if (old) old.dispose();
  if (envModeEl) envModeEl.value = mode === 'studio' ? 'studio' : 'room';
}
setEnvironmentMode(new URLSearchParams(location.search).get('env'));
if (envModeEl) envModeEl.addEventListener('change', () => { setEnvironmentMode(envModeEl.value); premiumInvalidate(); });

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;

// OrbitControls' native wheel-zoom applies its distance change in a single, un-damped
// update() call — enableDamping only smooths rotate/pan (via sphericalDelta decay),
// not zoom (its internal _scale factor resets right after being applied once), so
// mouse-wheel zoom always felt like an instant step compared to the smooth drag-orbit.
// Replacing it with our own target-distance + per-frame lerp gives zoom the same
// smooth, damped feel as orbiting.
controls.enableZoom = false;
let targetZoomDistance = null; // null until first wheel input; then tracks the desired distance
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

renderer.domElement.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    const currentDistance = camera.position.distanceTo(controls.target);
    if (targetZoomDistance === null) targetZoomDistance = currentDistance;
    // matches OrbitControls' own _getZoomScale formula (negated: deltaY<0 means
    // scroll-up/zoom-in, which should SHRINK distance, i.e. a multiplier below 1)
    const zoomScale = Math.pow(0.95, -e.deltaY * 0.01);
    targetZoomDistance = THREE.MathUtils.clamp(
      targetZoomDistance * zoomScale,
      controls.minDistance,
      controls.maxDistance
    );
    // Zoom roda lewat ini, bukan OrbitControls bawaan (lihat komentar di atas) - 'end' punya
    // OrbitControls tidak pernah tertembak untuk zoom, jadi dijadwalkan sendiri di sini.
    scheduleGroundScaleCheck();
  },
  { passive: false }
);

// Touch pinch-to-zoom — `controls.enableZoom = false` above also silently disabled
// OrbitControls' own built-in two-finger pinch handling (it's the same flag for
// both mouse-wheel and touch-pinch dolly), so mobile lost zoom entirely until this
// was added. Runs independently alongside OrbitControls' own two-finger PAN
// handling (untouched, still enabled) — one watches the pair's average position
// (pan), this one watches the pair's separation distance (zoom), so both can react
// to the same two-finger gesture without conflicting.
let touchPinchLastDistance = null;
function getTouchPinchDistance(touches) {
  return Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
}
renderer.domElement.addEventListener(
  'touchstart',
  (e) => {
    if (e.touches.length === 2) touchPinchLastDistance = getTouchPinchDistance(e.touches);
  },
  { passive: true }
);
renderer.domElement.addEventListener(
  'touchmove',
  (e) => {
    if (e.touches.length !== 2) return;
    e.preventDefault(); // stop the browser's own native page-pinch-zoom from also firing
    const dist = getTouchPinchDistance(e.touches);
    if (touchPinchLastDistance === null) {
      touchPinchLastDistance = dist;
      return;
    }
    const currentDistance = camera.position.distanceTo(controls.target);
    if (targetZoomDistance === null) targetZoomDistance = currentDistance;
    // fingers spreading apart (dist growing) = zoom in = shrink distance
    const zoomScale = touchPinchLastDistance / dist;
    targetZoomDistance = THREE.MathUtils.clamp(
      targetZoomDistance * zoomScale,
      controls.minDistance,
      controls.maxDistance
    );
    touchPinchLastDistance = dist;
    scheduleGroundScaleCheck(); // lihat komentar di zoom roda - pinch juga di luar OrbitControls
  },
  { passive: false }
);
renderer.domElement.addEventListener(
  'touchend',
  (e) => {
    if (e.touches.length < 2) touchPinchLastDistance = null;
  },
  { passive: true }
);

function applySmoothedZoom() {
  if (targetZoomDistance === null) return;
  // don't fight the camera-follow orbit or the post-assembly reveal sweep — both
  // drive camera.position themselves every frame with their own distance logic
  if (revealActive) return;
  if (cameraFollowEl.checked && assemblyPhase === 'playing') return;
  const currentDistance = camera.position.distanceTo(controls.target);
  if (Math.abs(currentDistance - targetZoomDistance) < 1e-4) return;
  const newDistance = THREE.MathUtils.lerp(currentDistance, targetZoomDistance, zoomSmoothingFactor());
  zoomDollyVec.copy(camera.position).sub(controls.target).setLength(newDistance);
  camera.position.copy(controls.target).add(zoomDollyVec);
}

renderer.toneMappingExposure = 0.85;

const LIGHT_DIR = new THREE.Vector3(200, 300, 200).normalize();

const dirLight = new THREE.DirectionalLight(0xffffff, 0.6);
dirLight.position.copy(LIGHT_DIR).multiplyScalar(500);
dirLight.castShadow = true;
// A larger, stable shadow atlas reduces texel popping while the turntable rotates.
dirLight.shadow.mapSize.set(2048, 2048);
dirLight.shadow.bias = -0.00008;
dirLight.shadow.normalBias = 0.02;
// Lebih lebar dari sebelumnya (4/8): bayangan studio produk berbayang lembut, bukan tepi tajam.
dirLight.shadow.radius = 7;
// 10, bukan 16: blur VSM dibayar tiap kali atlas bayangan diperbarui - selama perakitan
// itu setiap frame - dan di atas ~10 sampel perbedaannya tidak lagi terlihat.
dirLight.shadow.blurSamples = 10;
scene.add(dirLight);

// Two more lights, neither casting shadows — so they cost essentially nothing per frame,
// unlike the key light above whose shadow atlas is the expensive part of the scene.
//
// With only one directional light plus the environment's flat ambient, every surface facing
// away from that one direction fell to the same even fill, which is what makes a render read
// as "plastic toy screenshot" rather than a product shot: no side-to-side gradient across a
// brick, and no edge separating the model from the background. A dim fill from the opposite
// side restores the gradient, and a rim from behind picks out the silhouette.
const fillLight = new THREE.DirectionalLight(0xdce8f0, 0.22); // faintly cool, like skylight
fillLight.position.copy(LIGHT_DIR).multiplyScalar(-420).setY(180);
scene.add(fillLight);

const rimLight = new THREE.DirectionalLight(0xfff2e0, 0.3); // faintly warm, opposite the fill
rimLight.position.set(-260, 220, -420);
scene.add(rimLight);

// The shadow camera's frustum/near/far were previously fixed constants tuned for a
// "typical" model scale — for a bigger model the ground plane can end up beyond the
// shadow camera's far plane entirely (no shadow ever renders there), and for a small
// model the fixed ±400 frustum is way oversized, wasting shadow-map resolution. Scale
// all of it to modelMaxDim instead, called whenever that changes (frameModel).
// `scaleOverride` lets a caller size the frustum for something bigger than the
// assembled model itself — namely the SCATTERED layout, which for a many-part model
// (circle layout's radius grows with sqrt(n)) can spread well beyond modelMaxDim.
// Sizing the frustum only for the assembled footprint left scattered parts outside
// (or straddling the edge of) shadow coverage, which showed up as a faint dashed
// line of shadow-map clipping artifacts roughly along the scatter ring.
let currentLightScale = 0; // dibaca oleh controls 'end' di bawah untuk histeresis zoom-out
function updateLightForModelScale(scaleOverride) {
  const scale = scaleOverride || modelMaxDim;
  currentLightScale = scale;
  const lightDist = Math.max(scale * 1.5, 50);
  dirLight.position.copy(LIGHT_DIR).multiplyScalar(lightDist);
  const frustumSize = Math.max(scale * 1.5, 50);
  dirLight.shadow.camera.left = -frustumSize;
  dirLight.shadow.camera.right = frustumSize;
  dirLight.shadow.camera.top = frustumSize;
  dirLight.shadow.camera.bottom = -frustumSize;
  dirLight.shadow.camera.near = Math.max(0.1, lightDist - scale * 3);
  dirLight.shadow.camera.far = lightDist + scale * 3;
  dirLight.shadow.camera.updateProjectionMatrix();

  // Keep the shadow catcher strictly INSIDE the shadow frustum.
  //
  // A receiver that extends past the frustum edge leaves a hairline across the backdrop, and
  // it is a VSM artifact specifically: the blur that makes those shadows smooth reads outside
  // the depth map at the border, where the texture clamps, and turns the boundary into a
  // visible step. Measured on Iron Man, a 13-unit brightness jump one pixel tall. PCF, PCF-soft
  // and basic shadows all render it cleanly, but VSM is here for a reason — it filters the
  // moving shadow continuously instead of switching between a few taps, which is what stops
  // the shadow crawling as the model turns — so the fix belongs on the receiver, not the type.
  //
  // Enlarging the frustum and shrinking the blur each make the line go away too, and both were
  // measured doing so. Neither is kept: they only push the border out of the current shot or
  // soften it, and another camera angle brings it back. Ending the receiver before the border
  // means there is no border to see from anywhere.
  //
  // Only the catcher shrinks. The visible floor stays as wide as it was, so the horizon does
  // not move — and since the catcher is transparent except where something shadows it, ending
  // it early costs nothing except shadows very far from the model, where there are none.
  const catcherSize = shadowCatcher.geometry.parameters.width;
  const catcherScale = (2 * frustumSize * SHADOW_CATCHER_FRUSTUM_FRACTION) / catcherSize;
  shadowCatcher.scale.set(catcherScale, catcherScale, 1);
  shadowCatcher.updateMatrixWorld(true);

  renderer.shadowMap.needsUpdate = true;
}

// Garis lantai yang sama (lihat komentar di atas) tadinya hanya diperbaiki untuk template
// kamera Hero - tapi kamera manual yang di-orbit/zoom juga bisa memperbesar area lantai yang
// sebenarnya terlihat tanpa menyentuh modelMaxDim sama sekali (dilaporkan: garis muncul lagi
// sewaktu orbit biasa). Jarak-ke-kamera saja TIDAK CUKUP untuk menghitung area itu: memutar
// kamera ke sudut rendah/menyerempet (umum untuk bidikan ala foto produk) membuat garis
// pandang hampir sejajar lantai, dan area lantai yang masuk bingkai bisa jauh lebih lebar
// daripada kerucut FOV sederhana pada jarak yang sama. Dihitung geometris yang benar: tembak
// sinar lewat keempat sudut layar, potong dengan bidang lantai, ambil yang terjauh dari
// `controls.target`. Dibatasi (GROUND_SCALE_CAP) karena pada sudut nyaris sejajar lantai
// titik potongnya bisa meledak ke jarak sangat jauh yang tidak berguna diikuti.
const GROUND_SCALE_CAP = 20000;
const _groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
const _groundRay = new THREE.Ray();
const _groundNdc = new THREE.Vector3();
const _groundHit = new THREE.Vector3();
function visibleGroundRadius() {
  _groundPlane.constant = -ground.position.y;
  let maxDist = 0;
  [[-1, -1], [1, -1], [-1, 1], [1, 1]].forEach(([x, y]) => {
    _groundNdc.set(x, y, 0.5).unproject(camera);
    _groundRay.origin.copy(camera.position);
    _groundRay.direction.copy(_groundNdc).sub(camera.position).normalize();
    if (_groundRay.direction.y >= -1e-4) return; // sejajar/menghadap ke atas: tidak kena lantai
    if (_groundRay.intersectPlane(_groundPlane, _groundHit)) {
      maxDist = Math.max(maxDist, Math.hypot(_groundHit.x - controls.target.x, _groundHit.z - controls.target.z));
    }
  });
  return Math.min(maxDist, GROUND_SCALE_CAP);
}
// Didebounce (bukan dihitung tiap frame saat orbit/zoom jalan - menghitung ulang shadow map
// itu sendiri sudah pernah diukur mahal di tempat lain): dijadwalkan ulang tiap gestur, baru
// benar-benar mengecek 350ms setelah yang TERAKHIR berhenti. Histeresis 1.15x dan TIDAK PERNAH
// mengecil lagi saat zoom-in - mengecil lagi berisiko menghidupkan kembali garisnya pada orbit
// berikutnya; frustum yang sedikit lebih besar dari perlu cuma membuat bayangan sedikit kurang
// tajam, bukan salah.
let groundScaleCheckTimer = null;
function scheduleGroundScaleCheck() {
  clearTimeout(groundScaleCheckTimer);
  groundScaleCheckTimer = setTimeout(() => {
    if (!model) return;
    const needed = visibleGroundRadius() * 1.15;
    if (needed > currentLightScale * 1.15) updateLightForModelScale(needed);
  }, 350); // > 3x ZOOM_TAU_SEC supaya animasi zoom roda benar-benar selesai duluan
}
controls.addEventListener('end', scheduleGroundScaleCheck);

// Unlit, same as skyMat above: a MeshStandardMaterial ground picks up ambient/env
// light and reflections, so even the identical hex renders visibly lighter/tinted
// compared to the flat unlit sky — breaking the "one seamless studio color" look.
// Routing the floor through the same unlit MeshBasicMaterial pipeline as the sky
// guarantees an exact match, photo-studio-cove style.
const groundMat = new THREE.MeshBasicMaterial({ color: STUDIO_COLOR, toneMapped: true });
// comfortably larger than SKY_RADIUS so the ground's own edge is never inside the
// camera frustum, ruling out any visible seam between the floor and the sky sphere.
// Subdivided (not a bare 2-triangle quad) so any residual depth-precision noise at
// this scale is spread across many small edges instead of one long, very visible
// diagonal seam running across the whole plane.
const ground = new THREE.Mesh(new THREE.PlaneGeometry(SKY_RADIUS * 3, SKY_RADIUS * 3, 64, 64), groundMat);
ground.rotation.x = -Math.PI / 2;
ground.visible = false;
scene.add(ground);

// groundMat is unlit so it can't darken under a part's shadow on its own — layer a
// paper-thin transparent shadow-only plane just above it (as a child, so it inherits
// ground's position/visibility automatically) to catch shadows without breaking the
// exact color match with the sky. polygonOffset is the actual fix for the z-fighting
// this produces between two near-coincident planes — the tiny position gap alone
// isn't reliable at typical camera distances and flickered as the camera orbited.
const shadowCatcherMat = new THREE.ShadowMaterial({
  opacity: 0.35,
  depthWrite: false,
  polygonOffset: true,
  polygonOffsetFactor: -4,
  polygonOffsetUnits: -4,
});
// How much of the shadow frustum the catcher is allowed to cover. Just inside, so the blur
// kernel at its edge still samples real depth rather than the clamped border.
const SHADOW_CATCHER_FRUSTUM_FRACTION = 0.95;
const shadowCatcher = new THREE.Mesh(new THREE.PlaneGeometry(SKY_RADIUS * 3, SKY_RADIUS * 3, 64, 64), shadowCatcherMat);
shadowCatcher.receiveShadow = true;
ground.add(shadowCatcher);

function makeBackgroundPatternTexture(pattern) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 256;
  const ctx = canvas.getContext('2d');
  const fill = (color) => { ctx.fillStyle = color; ctx.fillRect(0, 0, 256, 256); };
  const line = (color, width, x1, y1, x2, y2) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  };

  if (pattern === 'grass') {
    fill('#5c9b43');
    for (let i = 0; i < 180; i++) {
      const x = Math.random() * 256;
      const y = Math.random() * 256;
      line(Math.random() > 0.5 ? '#76b653' : '#3f7f36', 1, x, y, x + (Math.random() - 0.5) * 5, y - 5);
    }
  } else if (pattern === 'lego') {
    fill('#d83d35');
    const colors = ['#e34b3f', '#f0c532', '#3b83c6', '#51a84b'];
    const cell = 64;
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        ctx.fillStyle = colors[(x + y * 2) % colors.length];
        ctx.fillRect(x * cell, y * cell, cell - 2, cell - 2);
        ctx.fillStyle = 'rgba(255,255,255,.22)';
        ctx.beginPath();
        ctx.arc(x * cell + 32, y * cell + 30, 13, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = 'rgba(0,0,0,.12)';
        ctx.beginPath();
        ctx.arc(x * cell + 32, y * cell + 34, 13, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  } else if (pattern === 'wood') {
    fill('#9a6238');
    for (let y = 0; y < 256; y += 32) {
      line('#6e4228', 2, 0, y, 256, y + (Math.random() - 0.5) * 8);
      for (let i = 0; i < 5; i++) line('rgba(225,166,101,.35)', 2, 0, y + i * 6, 256, y + i * 6 + 4);
    }
  } else if (pattern === 'sand') {
    fill('#d9b878');
    for (let i = 0; i < 800; i++) {
      ctx.fillStyle = Math.random() > 0.5 ? 'rgba(120,82,35,.18)' : 'rgba(255,240,185,.22)';
      ctx.fillRect(Math.random() * 256, Math.random() * 256, 1.5, 1.5);
    }
  } else if (pattern === 'checker') {
    fill('#f2f2ed');
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        if ((x + y) % 2 === 0) {
          ctx.fillStyle = '#b9c7cf';
          ctx.fillRect(x * 32, y * 32, 32, 32);
        }
      }
    }
  } else if (pattern === 'grid') {
    // Lantai studio gelap dengan garis grid tipis (ala referensi foto produk/CAD) - dipakai
    // lewat "Pattern lantai" bersama tembok polos terang untuk tampilan studio kontras.
    fill('#1b212c');
    for (let i = 0; i <= 256; i += 32) {
      line('rgba(255,255,255,.16)', 1, i, 0, i, 256);
      line('rgba(255,255,255,.16)', 1, 0, i, 256, i);
    }
  } else {
    return null;
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(80, 80);
  texture.anisotropy = renderer.capabilities.getMaxAnisotropy();
  return texture;
}

// "Gradasi" is deliberately NOT a UV-mapped texture like the patterns above — a flat
// 2D image mapped independently onto the flat ground plane vs. the curved sky sphere
// would never line up into one seamless gradient at the horizon where they meet.
// Instead this paints actual per-vertex colors from each vertex's real world-space
// horizontal distance `r` from the vertical (Y) axis, using `t = r / (r + falloffK)`
// — NOT a linearly-clamped ratio. Both `ground` and `skySphere` are centered on that
// same axis and geometrically meet at the exact same r = SKY_RADIUS (the ground
// plane's implicit "horizon" radius equals the sphere's own equator radius), so
// evaluating the IDENTICAL formula there on both surfaces gives an identical color —
// guaranteed continuous at the boundary, however the falloff is tuned. A hyperbolic
// falloff (vs. a plain linear clamp) is what makes this simultaneously possible AND
// visible up close: it changes quickly near r=0 (so the glow around the model is
// clearly visible) while still asymptotically approaching the same shared edge value
// by the time r reaches SKY_RADIUS, instead of already sitting fully "maxed out" long
// before then (which is what silently broke the seam in an earlier attempt — the
// ground's OWN transition finished so close to the model that the entire rest of its
// visible area sat at a flat max-edge color, not matching the sky's value at the
// shared boundary).
// Pengali kelembutan gradien latar, dipakai applyGradientBackground di bawah. Dideklarasikan
// DI SINI, bukan di dekat template Hero yang menyetelnya: applyGradientBackground bisa
// terpanggil saat inisialisasi, dan  yang dideklarasikan setelahnya akan melempar
// ReferenceError alih-alih memakai nilai bawaannya.
let gradientFalloffScale = 1;

// ACES filmic (tone mapping renderer) tidak pernah mencapai putih penuh: #ffffff hanya tampil
// sekitar #dddddd (abu-abu putih kotor), dan jalur "premium" (OutputPass) memperlakukan semua
// piksel sama sehingga toneMapped=false per material tidak menolong. Jadi warna latar yang
// nyaris putih diberi gain HDR (>1) sampai hasil setelah tone mapping ~#fefefe. Gain hanya
// naik bertahap untuk warna sangat terang, sehingga abu-abu/warna lain tidak berubah.
function boostNearWhite(c) {
  const m = Math.min(c.r, c.g, c.b);
  const t = THREE.MathUtils.clamp((m - 0.69) / 0.24, 0, 1);
  if (t > 0) c.multiplyScalar(1 + t * (10 / Math.max(renderer.toneMappingExposure, 0.3) - 1));
  return c;
}
function setBackdropColor(mat, hex) {
  mat.userData.backdropHex = hex;
  boostNearWhite(mat.color.set(hex));
}
function refreshBackdropWhite() {
  if (backgroundPatternEl.value === 'gradient') { applyGradientBackground(); return; }
  [[skyMat, backgroundPatternEl.value], [groundMat, floorPatternEl.value === 'same' ? backgroundPatternEl.value : effectiveFloorPattern()]]
    .forEach(([mat, pat]) => { if (pat === 'none' && mat.userData.backdropHex) setBackdropColor(mat, mat.userData.backdropHex); });
}

function applyRadialGradientColors(geometry, axisComponent, falloffK, nearColorHex, farColorHex) {
  const pos = geometry.attributes.position;
  const count = pos.count;
  let colorAttr = geometry.getAttribute('color');
  if (!colorAttr || colorAttr.count !== count) {
    colorAttr = new THREE.BufferAttribute(new Float32Array(count * 3), 3);
    geometry.setAttribute('color', colorAttr);
  }
  const nearColor = new THREE.Color(nearColorHex);
  const farColor = new THREE.Color(farColorHex);
  const mixed = new THREE.Color();
  for (let i = 0; i < count; i++) {
    const x = pos.getX(i);
    const other = axisComponent === 'y' ? pos.getY(i) : pos.getZ(i);
    const r = Math.sqrt(x * x + other * other);
    const t = r / (r + falloffK);
    mixed.copy(nearColor).lerp(farColor, t);
    boostNearWhite(mixed);
    colorAttr.setXYZ(i, mixed.r, mixed.g, mixed.b);
  }
  colorAttr.needsUpdate = true;
}

let skyTopTintHex = null;   // diisi preset Ungu Glossy
function applyGradientBackground() {
  const centerHex = gradientColorCenterEl.value;
  const edgeHex = gradientColorEdgeEl.value;
  // Pengali kelembutan. falloffK diikat ke ukuran MODEL, jadi pada model kecil peredupannya
  // habis jauh sebelum tepi bingkai: langit menggelap tajam di atas dan gradiennya terbaca
  // sebagai pita tegak berbatas keras, bukan cahaya studio. Template Hero menaikkannya
  // supaya peralihannya membentang melewati seluruh bingkai. Bawaannya 1 - tanpa preset,
  // perilakunya persis seperti sebelumnya.
  const falloffK = Math.max(modelMaxDim * 3, 80) * gradientFalloffScale;
  // `ground`'s PlaneGeometry lies natively in local XY (rotated -90° on X onto the
  // world floor as a mesh transform, not baked into the geometry) — local Y is the
  // horizontal "world Z" axis here. `skySphere` sits unrotated at the same origin, so
  // its local Z is directly the world horizontal axis. Same falloffK, same formula,
  // same physical quantity (horizontal distance from the Y axis) on both — that's
  // what guarantees they agree at the shared boundary.
  applyRadialGradientColors(ground.geometry, 'y', falloffK, centerHex, edgeHex);
  applyRadialGradientColors(skySphere.geometry, 'z', falloffK, centerHex, edgeHex);
  if (skyTopTintHex) {
    // Bagian atas langit sedikit terang dan keabuan (seperti cahaya studio di atas kepala), seperti still Blender.
    const g = skySphere.geometry, pos = g.attributes.position, col = g.getAttribute('color');
    let maxY = 1e-6; for (let i = 0; i < pos.count; i++) maxY = Math.max(maxY, pos.getY(i));
    const top = new THREE.Color(skyTopTintHex), c = new THREE.Color();
    for (let i = 0; i < pos.count; i++) {
      const h = Math.max(0, pos.getY(i) / maxY), t = Math.min(1, Math.max(0, (h - 0.08) / 0.7));
      const w = t * t * (3 - 2 * t) * 0.8;
      c.setRGB(col.getX(i), col.getY(i), col.getZ(i)).lerp(top, w);
      col.setXYZ(i, c.r, c.g, c.b);
    }
    col.needsUpdate = true;
  }
}

// Menata satu material (lantai ATAU tembok) ke sebuah pola: 'none' = warna polos dari
// color picker, selain itu = tekstur prosedural (warna dasar diputihkan supaya teksturnya
// tampil apa adanya, tidak ikut dikalikan warna). Melepas tekstur lama kalau diganti.
function applyBackdropPattern(mat, patternValue, colorValue) {
  const oldMap = mat.map;
  mat.vertexColors = false;
  if (patternValue === 'none') {
    mat.map = null;
    setBackdropColor(mat, colorValue);
  } else {
    mat.map = makeBackgroundPatternTexture(patternValue);
    mat.color.set('#ffffff');
  }
  mat.needsUpdate = true;
  if (oldMap && oldMap !== mat.map) oldMap.dispose();
}

function updateBackgroundPattern() {
  const isGradient = backgroundPatternEl.value === 'gradient';
  gradientColorsRowEl.style.display = isGradient ? 'block' : 'none';
  // "Warna tembok" only does anything for the plain studio background — every other pattern
  // paints over it. It used to stay visible and enabled regardless, so for six of the seven
  // patterns it silently did nothing, which reads as the app being broken rather than the
  // control being inapplicable. Hidden on the same principle as the gradient colours above.
  backgroundColorRowEl.style.display = backgroundPatternEl.value === 'none' ? '' : 'none';
  floorColorRowEl.style.display = effectiveFloorPattern() === 'none' && floorPatternEl.value !== 'same' ? '' : 'none';
  if (floorReflectRowEl) floorReflectRowEl.style.display = isGlassFloor() ? '' : 'none';

  if (isGradient) {
    // Gradasi tidak didukung terpisah per permukaan (lihat applyRadialGradientColors):
    // lantai dan tembok WAJIB sama supaya peralihannya menyambung mulus di cakrawala.
    const oldGroundMap = groundMat.map;
    const oldSkyMap = skyMat.map;
    groundMat.map = null;
    skyMat.map = null;
    // vertexColors is a shader-compile-time flag — flip it and mark for recompile
    // rather than trying to fake it through .color/.map alone
    groundMat.vertexColors = true;
    skyMat.vertexColors = true;
    groundMat.color.set('#ffffff');
    skyMat.color.set('#ffffff');
    applyGradientBackground();
    groundMat.needsUpdate = true;
    skyMat.needsUpdate = true;
    if (oldGroundMap) oldGroundMap.dispose();
    if (oldSkyMap && oldSkyMap !== oldGroundMap) oldSkyMap.dispose();
    return;
  }

  applyBackdropPattern(skyMat, backgroundPatternEl.value, backgroundColorPickerEl.value);
  // Lantai mengikuti tembok kecuali pengguna secara eksplisit memilih pola sendiri untuk
  // lantai ("Sama seperti tembok" = bawaan, perilaku lama tetap persis sama).
  if (floorPatternEl.value === 'same') applyBackdropPattern(groundMat, backgroundPatternEl.value, backgroundColorPickerEl.value);
  else applyBackdropPattern(groundMat, effectiveFloorPattern(), floorColorEl.value);
}

// --- Lantai kaca (pantulan tiruan) ---------------------------------------------------------
// Pilihan "Kaca mengilap" pada Pattern lantai: lantai polos berwarna, dengan bayangan cermin
// model di bawahnya yang memudar menjauhi lantai, seperti permukaan kaca/akrilik di foto
// produk. Dibuat dengan SALINAN mesh yang dicerminkan (skala Y = -1) di bawah bidang lantai,
// BUKAN dengan merender adegan dua kali (Reflector): geometri dan warna dipakai bersama
// dengan model asli, jadi biayanya hanya satu kali gambar tambahan per mesh, tanpa render
// target tambahan. Bahan pantulan tidak berlampu (MeshBasicMaterial): pencahayaan dari atas
// akan membuat salinan terbalik tampak gelap, sedangkan pantulan memang cukup berupa warna
// dasar yang diredam. Kekuatannya dikali exp(-kedalaman / jarak-pudar) di shader.
const floorReflectEl = document.getElementById('floorReflect');
const floorReflectRowEl = document.getElementById('floorReflectRow');
function isGlassFloor() { return floorPatternEl.value === 'glass'; }
// Kaca = lantai polos berwarna (warna dari "Warna lantai") + pantulan.
function effectiveFloorPattern() { return floorPatternEl.value === 'glass' ? 'none' : floorPatternEl.value; }

const mirrorUniforms = {
  uMirrorStrength: { value: 0.4 },
  uMirrorGroundY: { value: 0 },
  uMirrorFade: { value: 100 },
  uMirrorGroundColor: { value: new THREE.Color() },
  // Lantai gradasi berwarna per posisi (lihat applyRadialGradientColors), bukan satu warna: kalau
  // pantulan dipudarkan ke warna dasar lantai (putih), hasilnya pucat keputihan di atas latar
  // berwarna. Shader menghitung warna gradasi yang sama di posisi pantulannya.
  uMirrorGradOn: { value: 0 },
  uMirrorNear: { value: new THREE.Color() },
  uMirrorFar: { value: new THREE.Color() },
  uMirrorK: { value: 100 },
};
const mirrorState = { group: new THREE.Group(), source: null, glass: false, pairs: [], dstBySrc: new Map(), mats: new Map() };
mirrorState.group.visible = false;
scene.add(mirrorState.group);

function mirrorMaterialFor(orig) {
  let m = mirrorState.mats.get(orig);
  if (m) return m;
  m = new THREE.MeshBasicMaterial({
    // OPAK dan menulis kedalaman: bagian pantulan yang di depan menutupi yang di belakang.
    // Versi pertama memakai alpha biasa dan hasilnya tembus pandang berlapis seperti hantu,
    // karena semua lapisan model ikut terlihat menembus satu sama lain. Pudarnya dibuat dengan
    // mencampur warna ke warna lantai di shader, bukan dengan transparansi.
    color: 0xffffff, side: orig.side, vertexColors: !!orig.vertexColors,
  });
  // Instance Color yang SAMA dengan bahan asli: mengganti warna keping ikut mengubah pantulannya.
  if (orig.color) m.color = orig.color;
  if (orig.map) m.map = orig.map;
  m.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, mirrorUniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying float vMirrorY;\nvarying vec2 vMirrorXZ;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvec4 mirrorW = modelMatrix * vec4(transformed, 1.0);\nvMirrorY = mirrorW.y;\nvMirrorXZ = mirrorW.xz;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vMirrorY;\nvarying vec2 vMirrorXZ;\nuniform float uMirrorGradOn;\nuniform vec3 uMirrorNear;\nuniform vec3 uMirrorFar;\nuniform float uMirrorK;\nuniform float uMirrorStrength;\nuniform float uMirrorGroundY;\nuniform float uMirrorFade;\nuniform vec3 uMirrorGroundColor;')
      .replace('#include <opaque_fragment>', '#include <opaque_fragment>\nfloat mirrorR = length(vMirrorXZ);\nvec3 mirrorFloor = uMirrorGradOn > 0.5 ? mix(uMirrorNear, uMirrorFar, mirrorR / (mirrorR + uMirrorK)) : uMirrorGroundColor;\ngl_FragColor.rgb = mix(mirrorFloor, gl_FragColor.rgb, uMirrorStrength * exp(-max(0.0, uMirrorGroundY - vMirrorY) / uMirrorFade));\ngl_FragColor.a = 1.0;');
  };
  mirrorState.mats.set(orig, m);
  return m;
}

function rebuildMirror() {
  mirrorState.group.clear();
  mirrorState.mats.forEach((m) => m.dispose());
  mirrorState.mats.clear();
  mirrorState.pairs.length = 0;
  mirrorState.dstBySrc.clear();
  mirrorState.source = model;
  mirrorState.glass = isGlassFloor();
  if (!model || !mirrorState.glass) return;
  model.traverse((o) => {
    if (!o.isMesh) return;   // garis tepi (LineSegments) tidak ikut dipantulkan
    const mat = Array.isArray(o.material) ? o.material.map(mirrorMaterialFor) : mirrorMaterialFor(o.material);
    const d = new THREE.Mesh(o.geometry, mat);
    d.matrixAutoUpdate = false;
    d.castShadow = false;
    d.receiveShadow = false;
    d.visible = false;
    mirrorState.group.add(d);
    mirrorState.pairs.push(d);
    mirrorState.dstBySrc.set(o, d);
  });
}

// Dipanggil di awal setiap render. Juga mengatur urutan gambar: lantai tidak boleh menulis
// kedalaman (kalau tidak, pantulan di bawahnya tertutup), jadi langit digambar paling dulu,
// lalu lantai, lalu model dan pantulannya, terakhir bayangan.
function syncMirror() {
  if (mirrorState.source !== model || mirrorState.glass !== isGlassFloor()) rebuildMirror();
  const on = mirrorState.glass && !!model && ground.visible && skySphere.visible;
  mirrorState.group.visible = on;
  // Rak komponen: lantai juga tidak boleh menulis kedalaman, kalau tidak sel rak di bawah garis lantai terpotong.
  const rackOwnsGround = rack.active && !!rack.groundPrev;
  groundMat.depthWrite = !on && !rackOwnsGround;
  ground.renderOrder = on ? -1 : (rackOwnsGround ? -5 : 0);
  skySphere.renderOrder = on ? -2 : 0;
  shadowCatcher.renderOrder = on ? 2 : 0;
  if (!on) return;
  model.updateMatrixWorld(true);
  const pairs = mirrorState.pairs;
  for (let i = 0; i < pairs.length; i++) pairs[i].visible = false;
  model.traverseVisible((o) => {
    const d = mirrorState.dstBySrc.get(o);
    if (d) { d.visible = true; d.matrix.copy(o.matrixWorld); }
  });
  mirrorState.group.position.set(0, 2 * ground.position.y, 0);
  mirrorState.group.scale.set(1, -1, 1);
  mirrorUniforms.uMirrorStrength.value = floorReflectEl ? parseFloat(floorReflectEl.value) : 0.4;
  mirrorUniforms.uMirrorGroundY.value = ground.position.y;
  mirrorUniforms.uMirrorGroundColor.value.copy(groundMat.color);
  const gradient = backgroundPatternEl.value === 'gradient';
  mirrorUniforms.uMirrorGradOn.value = gradient ? 1 : 0;
  if (gradient) {
    boostNearWhite(mirrorUniforms.uMirrorNear.value.set(gradientColorCenterEl.value));
    boostNearWhite(mirrorUniforms.uMirrorFar.value.set(gradientColorEdgeEl.value));
    mirrorUniforms.uMirrorK.value = Math.max(modelMaxDim * 3, 80) * gradientFalloffScale;
  }
  mirrorUniforms.uMirrorFade.value = Math.max(modelMaxDim * 0.4, 20);
}

const rotationPivot = new THREE.Group();
scene.add(rotationPivot);

// --- State ---
let model = null;
let modelMaxDim = 100;
let assembledModelBox = null;
let explodeParts = [];
let explodeState = null;
let assemblyPhase = 'idle'; // 'idle' | 'ready' | 'playing' | 'paused' | 'done'
let currentAssemblyScope = null; // null = whole model, or an array of Part nodes
// How many pieces the last prepare had to place without any already-placed neighbour to
// attach to (see orderByConnectedGrowth). Should be 0 for a model whose contacts we can
// resolve; surfaced rather than swallowed so a model where it isn't says so.
let lastUnattachedPlacements = 0;
let perPartDuration = parseFloat(pieceSpeedEl.value);
let currentAspectKey = 'window';
let ldrawColorPalette = [];
let audioCtx = null;
const customSounds = new Map(); // optionValue -> decoded AudioBuffer, session-only
let currentRoughness = parseFloat(materialRoughnessEl.value);
let currentModelFileName = 'brick-model'; // used to name recordings after the imported file
let pendingImport = null; // { group, fileLabel } — parsed but not yet confirmed by the user

const selectedParts = new Set();
const raycaster = new THREE.Raycaster();
const pointerNDC = new THREE.Vector2();
let pointerDownPos = null;

let watermarkMesh = null;
let watermarkLogoCanvas = null;

let mediaRecorder = null;
let recordedChunks = [];
let recordTimerInterval = null;
let recordStartTime = 0;

function setStatus(text, state) {
  statusPillEl.textContent = text;
  statusPillEl.classList.remove('state-loading', 'state-ready', 'state-error', 'state-recording');
  if (state) statusPillEl.classList.add(`state-${state}`);
}

// --- Indikator pemuatan di atas kanvas ---
//
// Pil status di dalam panel menulis "Memuat model..." tapi panelnya bisa diciutkan, dan
// pada model besar tidak ada apa pun di layar selama puluhan detik. Overlay ini memakai
// gaya yang sama dengan editor (satu definisi di ui-bricks.css) supaya berpindah antara
// kedua halaman tidak terasa seperti berpindah aplikasi.
const loadingOverlayEl = document.getElementById('loadingOverlay');
const loadingTextEl = document.getElementById('loadingText');
const loadingBarEl = document.getElementById('loadingBar');
let loadingTicker = null;

function showLoading(text) {
  if (!loadingOverlayEl) return;
  loadingTextEl.textContent = text;
  loadingOverlayEl.style.display = 'grid';
  // #loadingOverlay cuma menutupi viewport (#viewer), bukan #panel di sebelahnya - panel
  // itu position:fixed terpisah, jadi setiap tombol di dalamnya tetap bisa diklik selama
  // model masih dimuat. Mengeklik "Mulai rakit"/"Ganti Warna"/dst. di tengah proses parsing
  // menyentuh `model`/`explodeParts` yang belum sepenuhnya siap - itulah salah satu jalan
  // menuju state yang aneh (rakitan tidak maju, atau macet di tengah). Panel diredupkan
  // sekaligus dikunci sampai hideLoading() memanggil balik.
  panelEl.classList.add('is-loading-model');
  panelEl.setAttribute('inert', '');
  // LDrawLoader tidak melaporkan kemajuan per berkas, jadi bilahnya merayap menuju 90%
  // dan baru penuh saat parse selesai. Ini isyarat "masih bekerja", bukan klaim tahu
  // sudah sampai mana - karena itu ia tidak pernah sampai 100% sendiri.
  let pct = 0;
  clearInterval(loadingTicker);
  loadingBarEl.style.width = '0%';
  loadingTicker = setInterval(() => {
    pct += Math.max(0.4, (90 - pct) * 0.04);
    loadingBarEl.style.width = `${Math.min(90, pct)}%`;
  }, 120);
}

function hideLoading() {
  if (!loadingOverlayEl) return;
  clearInterval(loadingTicker);
  loadingTicker = null;
  loadingBarEl.style.width = '100%';
  loadingOverlayEl.style.display = 'none';
  panelEl.classList.remove('is-loading-model');
  panelEl.removeAttribute('inert');
}

// Memperbarui teks dan bilah overlay pemuatan yang sedang tampil (tahap berat yang bisa melaporkan kemajuan nyata).
function setLoadingProgress(frac, text) {
  if (!loadingOverlayEl || loadingOverlayEl.style.display === 'none') return;
  if (text) loadingTextEl.textContent = text;
  clearInterval(loadingTicker);
  loadingTicker = null;
  loadingBarEl.style.width = `${Math.max(2, Math.min(99, frac * 100)).toFixed(1)}%`;
}

// Menyerahkan kendali ke browser SAMPAI layar sempat digambar ulang (bilah kemajuan bergerak, kursor tidak membeku).
// Lamanya satu giliran kerja sebelum layar diberi kesempatan menggambar (lebih kecil = lebih halus tetapi lebih lambat total).
const SLICE_MS = 80;
// Tab tersembunyi: rAF berhenti dan timer dibatasi ~1 dtk oleh browser, jadi pekerjaan berat jangan menunggunya;
// MessageChannel tidak ikut dibatasi. Tab terlihat: tunggu satu frame, tetapi tidak lebih dari 60 ms.
const yieldChannel = typeof MessageChannel !== 'undefined' ? new MessageChannel() : null;
const yieldForPaint = () => new Promise((resolve) => {
  if (document.hidden && yieldChannel) {
    yieldChannel.port1.onmessage = () => resolve();
    yieldChannel.port2.postMessage(0);
    return;
  }
  let done = false;
  const finish = () => { if (!done) { done = true; resolve(); } };
  requestAnimationFrame(() => setTimeout(finish, 0));
  setTimeout(finish, 60);
});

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
  camera.far = Math.max(maxDim * 20, SKY_RADIUS * 1.2);
  camera.updateProjectionMatrix();
  // keep the user from zooming closer than the near plane can safely render —
  // otherwise nearby bricks visibly clip/cut off instead of just filling the view
  controls.minDistance = camera.near * 4;
  controls.target.copy(center);
  controls.update();
  // a stale target from a previous manual zoom shouldn't pull the camera away from
  // this fresh reframe on the very next render — start smoothed zoom clean from here
  targetZoomDistance = null;
}

// Framing to the distance of the furthest CORNER frames the sphere around the box rather than
// what the box covers from this angle, which looks like it must be wasteful — Iron Man's half
// diagonal is 118 against a half height of 102. Projecting the corners onto the camera's own
// axes instead was tried and is very slightly WORSE: the model covered 72% of the frame height
// against the sphere version's 76%. Recorded because the model looking small mid-build, which
// is what prompted this, is not a framing fault at all — the shot is framed to the FINISHED
// model so it does not jump as parts arrive, and halfway through a build there is only half a
// model to see.
function frameCameraToBoxAroundAnchor(box, anchor, dirOverride = null, fill = 1) {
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
  // A `fill` below 1 tightens the frame. The hero template uses it: the neat layout's
  // bounding box is a wide disc, so its bounding-sphere radius is far larger than the
  // height actually occupied, and a portrait shot ends up empty above and below.
  const dist = (maxDist / Math.sin(minHalfFov) * 1.05 + maxDist * 0.1) * fill;

  const dir = (dirOverride || new THREE.Vector3(1, 0.7, 1)).clone().normalize();
  camera.position.copy(anchor).addScaledVector(dir, dist);
  camera.near = Math.max(0.01, dist / 100);
  camera.far = Math.max(dist * 20, SKY_RADIUS * 1.2);
  camera.updateProjectionMatrix();
  controls.target.copy(anchor);
  controls.update();
  targetZoomDistance = null;
}

// Bingkai KETAT untuk video vertikal (Shorts / TikTok / Reels). frameCameraToBoxAroundAnchor
// membingkai bola pembatas, dan di bingkai 9:16 bola itu boros: terukur pada Iron Man, model
// hanya mengisi sekitar 17% tinggi layar dan menggantung di sepertiga atas, bukan di tengah.
//
// Di sini sudut kotak model diproyeksikan ke sumbu kamera dan jaraknya dipecahkan langsung:
// titik pada kedalaman d muncul di |x|/d dari tengah, jadi jarak minimum agar tetap di dalam
// `fill` adalah s + |x| / (tan(setengah FOV) * fill), diambil maksimum atas semua sudut.
// Targetnya digeser ke tengah PROYEKSI kotak (bukan tengah kotak 3D) supaya objek benar-benar
// di tengah layar. Bila meja putar menyala, sudut diputar ke banyak yaw dulu: kotak yang muat
// pada satu sudut pandang bisa keluar bingkai seperempat putaran kemudian.
//
// `fillW`/`fillH` = porsi bingkai yang boleh terisi. Bawah ~20% dan atas ~10% layar tertutup
// UI platform (caption, tombol), maka tinggi sengaja tidak dipenuhi.
const REELS_FILL = { w: 0.84, h: 0.58 };
function fitCameraToBoxTight(box, { dir = null, fillW = REELS_FILL.w, fillH = REELS_FILL.h } = {}) {
  const dirV = (dir || new THREE.Vector3(1, 0.7, 1)).clone().normalize();
  const vFov = THREE.MathUtils.degToRad(camera.fov);
  const tanV = Math.tan(vFov / 2);
  const tanH = tanV * camera.aspect;
  const forward = dirV.clone().negate();               // arah pandang: dari kamera ke target
  const right = new THREE.Vector3().crossVectors(forward, new THREE.Vector3(0, 1, 0)).normalize();
  const up = new THREE.Vector3().crossVectors(right, forward).normalize();

  const center = box.getCenter(new THREE.Vector3());
  const yaws = autoRotateEl.checked ? 16 : 1;
  const pts = [];
  const p = new THREE.Vector3();
  for (let k = 0; k < yaws; k++) {
    const a = (k / yaws) * Math.PI * 2;
    const cos = Math.cos(a), sin = Math.sin(a);
    BOX_CORNER_OFFSETS.forEach(([fx, fy, fz]) => {
      p.set(fx ? box.max.x : box.min.x, fy ? box.max.y : box.min.y, fz ? box.max.z : box.min.z);
      // putar mengelilingi sumbu tegak lewat asal (poros rotationPivot)
      pts.push(new THREE.Vector3(p.x * cos + p.z * sin, p.y, -p.x * sin + p.z * cos));
    });
  }

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  pts.forEach((q) => {
    const rel = q.clone().sub(center);
    const x = rel.dot(right), y = rel.dot(up);
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  });
  const anchor = center.clone()
    .addScaledVector(right, (minX + maxX) / 2)
    .addScaledVector(up, (minY + maxY) / 2);

  let dist = 0.001;
  pts.forEach((q) => {
    const rel = q.clone().sub(anchor);
    const s = -rel.dot(forward);                       // + = lebih dekat ke kamera
    const need = Math.max(
      s + Math.abs(rel.dot(right)) / (tanH * fillW),
      s + Math.abs(rel.dot(up)) / (tanV * fillH)
    );
    if (need > dist) dist = need;
  });

  camera.position.copy(anchor).addScaledVector(dirV, dist);
  camera.near = Math.max(0.01, dist / 100);
  camera.far = Math.max(dist * 20, SKY_RADIUS * 1.2);
  camera.updateProjectionMatrix();
  controls.target.copy(anchor);
  controls.update();
  targetZoomDistance = null;
}

function frameModel(object) {
  const box = new THREE.Box3().setFromObject(object);
  const center = box.getCenter(new THREE.Vector3());

  object.position.sub(center);
  object.updateMatrixWorld(true);
  box.translate(center.clone().negate());

  // Preserve the footprint of the finished model before prepareAssembly scatters
  // its parts. Later camera reframes must not push the watermark toward the much
  // wider temporary scatter layout.
  const hasStoredRestPose = collectParts(object).some((part) => part.userData.restPosition);
  if (!hasStoredRestPose) assembledModelBox = box.clone();

  const size = box.getSize(new THREE.Vector3());
  modelMaxDim = Math.max(size.x, size.y, size.z) || 1;
  updateLightForModelScale();

  frameCameraToBox(box);

  ground.position.y = box.min.y - modelMaxDim * 0.01;
  ground.visible = true;
  // local +Z on `ground` maps to world +Y (up) after its -90° X rotation — nudges the
  // shadow catcher just off the base plane, scaled to model size to dodge z-fighting
  // whether the model is tiny or huge. Kept generous (not a paper-thin epsilon) since
  // `polygonOffset` alone wasn't reliable enough at typical camera distances.
  shadowCatcher.position.z = Math.max(modelMaxDim * 0.01, 0.5);
  // the gradient background's falloff radius is scaled to modelMaxDim — rescale it
  // for the newly-loaded model's size if the gradient pattern is currently active
  if (backgroundPatternEl.value === 'gradient') applyGradientBackground();
}

// A node is one indivisible physical brick if the loader tagged it as a Part OR it
// directly owns mesh geometry of its own. That second case is not a theoretical
// nicety: for a printed part inside an .mpd (`0 FILE 41590 - 88930pz0.dat`),
// LDrawLoader builds a wrapper group holding the printed decal as a DIRECT mesh child
// alongside the plain base brick (which does get tagged 'Part') — the wrapper itself
// never gets tagged. Keying only off the tag left that decal geometry belonging to no
// unit at all: never scattered, never assembled, just left hanging at its assembled
// rest height in the middle of the scatter ring while its base brick flew off without
// it. Measured on 41590 Iron Man: three printed faces (torso, arc reactor, helmet)
// stranded 62-154 units up — the "badan dan helm melayang" report.
function isAssemblyUnit(node) {
  if (node.userData && node.userData.type === 'Part') return true;
  return node.children.some((c) => c.isMesh && !c.userData.isDecal);
}

// Only the OUTERMOST unit is independently scattered/assembled. A unit nested inside
// another unit (a printed decal glued to its base, or a minifig leg welded to its hip)
// is a rigid sub-component, not an independently-movable brick — scattering it
// separately computes its placement relative to its parent's transform at that
// instant, but the parent (also being scattered in the same batch) hasn't been moved
// to its own final scattered pose yet, so the nested child ends up dragged to whatever
// height the parent's LATER move implies, not the one actually validated against the
// floor. Excluding nested units here means they simply keep their existing local
// transform and ride along for free, perfectly rigidly, with their container.
function isNestedPart(part, root) {
  let node = part.parent;
  while (node && node !== root) {
    if (isAssemblyUnit(node)) return true;
    node = node.parent;
  }
  return false;
}

function collectParts(root) {
  const parts = [];
  root.traverse((node) => {
    if (node !== root && isAssemblyUnit(node) && !isNestedPart(node, root)) parts.push(node);
  });
  return parts;
}

// Bounding box of everything a part draws, expressed in the PART's own local space.
//
// Each mesh's box has to be carried up through the transforms between it and the part, not
// unioned raw. For a part whose geometry hangs directly off it that transform is identity
// and it makes no difference — but LDrawLoader gives a referenced sub-part its own child
// Group with a decomposed transform, and a printed part keeps its decal that way. Unioning
// those boxes untransformed folded them in at the WRONG OFFSET, quietly mis-sizing and
// mis-placing the box for exactly those parts (41590 Iron Man's 2431pz2 / 3069bpz0 /
// 88930pz0 among them). That box is the foundation of the rest-pose world AABB, the
// support and contact graphs, approach-axis choice, the scatter floor clamp and every
// clipping measurement, so an error here is an error in all of them.
//
// Accumulating child matrices explicitly (rather than reading matrixWorld) keeps this
// independent of whether world matrices happen to be up to date at call time, and of
// wherever the part currently sits — a part's internal structure never changes, so the
// result is stable and cached.
const localBoxScratch = new THREE.Box3();
function accumulateLocalBox(node, matrix, box) {
  if (node.isMesh && node.geometry) {
    node.geometry.computeBoundingBox();
    if (node.geometry.boundingBox) {
      localBoxScratch.copy(node.geometry.boundingBox).applyMatrix4(matrix);
      box.union(localBoxScratch);
    }
  }
  node.children.forEach((child) => {
    if (child.isLineSegments) return; // edge lines are decoration, not volume
    child.updateMatrix();
    accumulateLocalBox(child, new THREE.Matrix4().multiplyMatrices(matrix, child.matrix), box);
  });
}

function getLocalBoundingBox(part) {
  if (part.userData.localBox) return part.userData.localBox;
  const box = new THREE.Box3();
  // Identity at the part itself: the result is in the part's own space, so the part's own
  // transform is deliberately excluded.
  accumulateLocalBox(part, new THREE.Matrix4(), box);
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

// LEGO's actual ABS plastic isn't just "low roughness" — it has a thin, distinctly
// crisp lacquer-like sheen on top of the base color that stays sharp regardless of how
// matte/doff the underlying plastic looks (a satin-finish part still has a tight little
// specular highlight, it doesn't go fully diffuse). A plain MeshStandardMaterial can't
// represent that second reflective layer at all, which is why bricks read as flat/cheap
// "generic plastic" no matter how the Glossy<->Doff roughness slider is tuned — that
// slider only ever had ONE reflective layer to work with. Upgrading to
// MeshPhysicalMaterial's clearcoat adds the second layer; base roughness (the existing
// slider) still governs the underlying color coat underneath it.
const BRICK_CLEARCOAT = 0.6;
const BRICK_CLEARCOAT_ROUGHNESS = 0.15;

// Setiap brick warna sama, sebelum ini, memakai satu material yang identik bit-per-bit —
// itu yang membuatnya kelihatan "render", bukan foto mainan asli. Batch plastik ABS
// sungguhan punya variasi halus antar-keping (cetakan yang sedikit aus, kondisi
// penyimpanan, dst): kilaunya tidak seragam sempurna dan warnanya tidak identik 100%.
// Jitter kecil dan ACAK PER MESH (bukan per warna) meniru itu — cukup untuk memecah
// kesan "dicat rata", terlalu kecil untuk terlihat sebagai warna yang salah.
const MATERIAL_ROUGHNESS_JITTER = 0.05;
const MATERIAL_LIGHTNESS_JITTER = 0.035;
const _jitterHsl = { h: 0, s: 0, l: 0 };

// Runs once right after a model is loaded/committed, before any selection/recolor pass
// has a chance to lazily snapshot `mesh.material` into userData.originalMaterial/
// baseMaterial (setPartHighlighted/applyColorToPart/applyColorTheme). As long as this
// upgrade happens first, every later `.clone()` of that snapshot naturally stays a
// MeshPhysicalMaterial with clearcoat intact — no other call site needs to change.
function upgradeMaterialsToClearcoat(root) {
  root.traverse((node) => {
    if (!node.isMesh || node.userData.isDecal) return;
    const upgrade = (m) => {
      if (!m || m.isMeshPhysicalMaterial) return m;
      const phys = new THREE.MeshPhysicalMaterial();
      // MeshPhysicalMaterial.copy() assumes ITS OWN clearcoat/sheen/etc. fields also
      // exist on the source (it's designed for copying between two Physical
      // materials), and crashes trying to `.copy()` a Vector2 that's undefined on a
      // plain MeshStandardMaterial source — so copy over just the common fields
      // LDrawLoader's materials actually use, by hand, instead of the built-in copy().
      ['color', 'roughness', 'metalness', 'opacity', 'transparent', 'map', 'side',
        'alphaTest', 'depthWrite', 'depthTest', 'polygonOffset', 'polygonOffsetFactor',
        'polygonOffsetUnits', 'vertexColors', 'flatShading', 'emissive', 'emissiveIntensity',
      ].forEach((key) => {
        if (key in m) phys[key] = m[key] && m[key].isColor ? m[key].clone() : m[key];
      });
      phys.clearcoat = BRICK_CLEARCOAT;
      phys.clearcoatRoughness = BRICK_CLEARCOAT_ROUGHNESS;
      // Krom/metalik dilewati: variasi kilau di situ justru terbaca sebagai cacat, bukan
      // tekstur alami. Disimpan di userData (bukan diserap langsung ke roughness) karena
      // applyMaterialFinish() menimpa roughness tiap kali slider Glossy/Doff digeser —
      // offsetnya harus ikut ditambahkan lagi di sana, bukan hilang begitu slider disentuh.
      if (phys.metalness < 0.3) {
        node.userData.roughnessJitter = (Math.random() - 0.5) * 2 * MATERIAL_ROUGHNESS_JITTER;
        if (phys.color) {
          phys.color.getHSL(_jitterHsl);
          // Jitter mutlak ±0.035 kecil untuk warna tengah (merah, biru, dst) tapi BESAR
          // secara relatif dekat hitam/putih (L mendekati 0 atau 1) - dua keping hitam yang
          // sama bisa jadi terbaca abu-abu vs hitam pekat. Diskalakan ke 0 di kedua ujung
          // (4*L*(1-L), puncak 1 di L=0.5) supaya hitam/putih tetap hitam/putih, variasi
          // tetap penuh untuk warna berwarna.
          const extremeFalloff = 4 * _jitterHsl.l * (1 - _jitterHsl.l);
          _jitterHsl.l = THREE.MathUtils.clamp(
            _jitterHsl.l + (Math.random() - 0.5) * 2 * MATERIAL_LIGHTNESS_JITTER * extremeFalloff, 0, 1
          );
          phys.color.setHSL(_jitterHsl.h, _jitterHsl.s, _jitterHsl.l);
        }
      }
      m.dispose();
      return phys;
    };
    node.material = Array.isArray(node.material) ? node.material.map(upgrade) : upgrade(node.material);
  });
}

// --- Surface finish (glossy <-> doff): mutates roughness on every material a mesh
// currently uses AND on its tracked base/original materials, so recolored or
// highlighted parts keep respecting the chosen finish too ---
function applyMaterialFinish(root, roughness) {
  root.traverse((node) => {
    if (!node.isMesh || node.userData.isDecal) return;
    // Jitter per-mesh (lihat upgradeMaterialsToClearcoat) ditambahkan di atas nilai
    // slider, bukan ditimpa — kalau tidak, tiap geser Glossy/Doff akan menyeragamkan
    // roughness lagi dan variasi antar-keping yang sengaja dibuat langsung hilang.
    const jitter = node.userData.roughnessJitter || 0;
    const finalRoughness = THREE.MathUtils.clamp(roughness + jitter, 0.02, 1);
    const touch = (m) => {
      if (m && 'roughness' in m) m.roughness = finalRoughness;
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
  if (opts.outline) {
    const textColor = new THREE.Color(opts.color);
    const luminance = textColor.r * 0.2126 + textColor.g * 0.7152 + textColor.b * 0.0722;
    ctx.strokeStyle = luminance > 0.55 ? 'rgba(0, 0, 0, 0.8)' : 'rgba(255, 255, 255, 0.9)';
    ctx.lineWidth = fontSize * 0.055;
    ctx.lineJoin = 'round';
    ctx.strokeText(text, canvas.width / 2, canvas.height / 2);
  }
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
  configureWatermarkTexture(texture);
  return { texture, aspect: canvas.width / canvas.height };
}

function configureWatermarkTexture(texture) {
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = renderer.capabilities.getMaxAnisotropy();
  texture.premultiplyAlpha = true;
  texture.needsUpdate = true;
}

function buildLogoTexture() {
  const texture = new THREE.CanvasTexture(watermarkLogoCanvas);
  configureWatermarkTexture(texture);
  return {
    texture,
    aspect: watermarkLogoCanvas.width / watermarkLogoCanvas.height,
  };
}

function disposeWatermarkMesh() {
  if (!watermarkMesh) return;
  scene.remove(watermarkMesh);
  watermarkMesh.material.map?.dispose();
  watermarkMesh.material.dispose();
  watermarkMesh.geometry.dispose();
  watermarkMesh = null;
}

function updateWatermark() {
  disposeWatermarkMesh();

  let watermarkTexture;
  if (watermarkTypeEl.value === 'logo') {
    if (!watermarkLogoCanvas) return;
    watermarkTexture = buildLogoTexture();
  } else {
    const text = watermarkTextEl.value.trim();
    if (!text) return;
    watermarkTexture = buildWatermarkTexture(text, {
      font: watermarkFontEl.value,
      bold: watermarkBoldEl.checked,
      italic: watermarkItalicEl.checked,
      underline: watermarkUnderlineEl.checked,
      outline: watermarkOutlineEl.checked,
      color: watermarkColorEl.value,
    });
  }

  const height = modelMaxDim * 0.22 * parseFloat(watermarkSizeEl.value);
  const width = height * watermarkTexture.aspect;
  const geometry = new THREE.PlaneGeometry(width, height);
  const material = new THREE.MeshBasicMaterial({
    map: watermarkTexture.texture,
    transparent: true,
    depthWrite: false,
    // Preserve object occlusion; polygon offset only prevents floor z-fighting.
    depthTest: true,
    polygonOffset: true,
    polygonOffsetFactor: -8,
    polygonOffsetUnits: -8,
    toneMapped: false,
  });
  watermarkMesh = new THREE.Mesh(geometry, material);
  watermarkMesh.renderOrder = 999;
  // PNG is a physical floor mark, not a floating billboard. Keeping it close to
  // the assembled footprint also makes it remain in the same visual neighborhood
  // when the camera follows a front/rear part.
  const isLogo = watermarkTypeEl.value === 'logo';
  watermarkMesh.userData.placement = isLogo ? 'floor' : watermarkPlacementEl.value;
  if (isLogo || watermarkPlacementEl.value === 'floor') {
    const footprint = assembledModelBox || new THREE.Box3(
      new THREE.Vector3(-modelMaxDim * 0.5, ground.position.y, -modelMaxDim * 0.5),
      new THREE.Vector3(modelMaxDim * 0.5, ground.position.y, modelMaxDim * 0.5)
    );
    const footprintCenter = footprint.getCenter(new THREE.Vector3());
    const edgeGap = Math.max(modelMaxDim * 0.012, 0.25);
    watermarkMesh.rotation.x = -Math.PI / 2;
    // Place it in front from the current camera viewpoint, not always on world +Z.
    const towardCamera = camera.position.clone().sub(footprintCenter);
    towardCamera.y = 0;
    if (towardCamera.lengthSq() < 1e-6) towardCamera.set(0, 0, 1);
    towardCamera.normalize();
    const footprintRadius = Math.max(
      Math.abs(footprint.max.x - footprintCenter.x) * Math.abs(towardCamera.x) +
        Math.abs(footprint.max.z - footprintCenter.z) * Math.abs(towardCamera.z),
      modelMaxDim * 0.3
    );
    watermarkMesh.position.copy(footprintCenter).addScaledVector(
      towardCamera,
      footprintRadius + edgeGap + height * 0.5
    );
    watermarkMesh.position.y = ground.position.y + Math.max(modelMaxDim * 0.002, 0.01);
  } else if (watermarkPlacementEl.value === 'front') {
    // an upright "sign" standing at floor level in front of the model, with enough
    // clearance to read as a separate object rather than crowding the model itself
    watermarkMesh.position.set(0, ground.position.y + height / 2 + modelMaxDim * 0.01, modelMaxDim * 1.0);
  } else if (watermarkPlacementEl.value === 'custom') {
    // Rebah rata di lantai, sama seperti mode "Di lantai" — bedanya cuma posisi X/Z-nya
    // ditentukan manual lewat dua slider, bukan otomatis mengikuti footprint model. Tidak
    // ada kontrol tinggi: watermark ini memang dimaksudkan sebagai tanda di lantai, jadi
    // "melayang" bukan hasil yang diinginkan pada mode ini.
    watermarkMesh.rotation.x = -Math.PI / 2;
    watermarkMesh.position.set(
      parseFloat(watermarkCustomXEl.value) * modelMaxDim,
      ground.position.y + Math.max(modelMaxDim * 0.002, 0.01),
      parseFloat(watermarkCustomZEl.value) * modelMaxDim
    );
  } else {
    watermarkMesh.position.set(0, modelMaxDim * 0.7, 0);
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

// Real, rendered-geometry world AABB of `part` at its assembled REST pose (not live
// position — see getRestWorldPosition's comment above for why: the part is very often
// sitting scattered, not assembled, whenever this runs). Composes the FULL rest
// transform (position + rotation), not just a point, through the same ancestor chain —
// used both to build the physical support graph (who rests on whom) and to precompute
// flight-path collision avoidance. Cached forever: a part's rest pose never changes
// after load.
const restBoxMatrixScratch = new THREE.Matrix4();
const restBoxCornerScratch = new THREE.Vector3();
// The part's full REST transform, composed up the whole ancestor chain. Extracted because
// the connector features have to be placed in world space through the EXACT same transform
// the rest box is built from — otherwise a feature and the box could disagree about where
// the part is, and every mating test downstream would inherit that disagreement.
function getRestWorldMatrix(part) {
  if (part.userData.restWorldMatrix) return part.userData.restWorldMatrix;
  const matrix = new THREE.Matrix4().compose(
    part.userData.restPosition || part.position,
    part.userData.restQuaternion || part.quaternion,
    part.scale
  );
  let node = part.parent;
  while (node) {
    const isPart = node.userData && node.userData.type === 'Part';
    const pos = isPart && node.userData.restPosition ? node.userData.restPosition : node.position;
    const quat = isPart && node.userData.restQuaternion ? node.userData.restQuaternion : node.quaternion;
    restBoxMatrixScratch.compose(pos, quat, node.scale);
    matrix.premultiply(restBoxMatrixScratch);
    node = node.parent;
  }
  part.userData.restWorldMatrix = matrix;
  return matrix;
}

function getRestWorldAABB(part) {
  if (part.userData.restWorldBox) return part.userData.restWorldBox;
  const localBox = getLocalBoundingBox(part);
  const box = new THREE.Box3();
  if (localBox.isEmpty()) {
    part.userData.restWorldBox = box;
    return box;
  }
  const matrix = getRestWorldMatrix(part);
  BOX_CORNER_OFFSETS.forEach(([fx, fy, fz]) => {
    restBoxCornerScratch
      .set(fx ? localBox.max.x : localBox.min.x, fy ? localBox.max.y : localBox.min.y, fz ? localBox.max.z : localBox.min.z)
      .applyMatrix4(matrix);
    box.expandByPoint(restBoxCornerScratch);
  });
  part.userData.restWorldBox = box;
  return box;
}

// --- Connector profiles -------------------------------------------------------------
// Warmed once per model and cached on each part, so everything downstream can read a
// part's real mating features synchronously. prepareAssembly is called from a dozen
// handlers and is relied on to be synchronous, so the network work happens here instead
// and the result is left where prepare can find it.
let lastConnectorLoad = null;
let lastMatingStats = null;
let lastConnectionAxisCount = 0;
// Parts where the known mating axis and the dimensional rod classifier disagree. Empty is the
// expected state; entries mean one of the two is wrong about that part.
let rodAxisDisagreements = [];
// World axis of each join, per ordered pair: the outward direction on the first part's side.
// Consumed by the approach-direction stage.
let connectionAxisByPair = new Map();
// How the known mating direction is turned into an approach direction.
//
// 'cardinal' — the default — does NOT travel along the join exactly. It orders the six fixed
// axes by how well each agrees with the mating direction and takes the best available one, so
// the piece still arrives from the physically correct SIDE while its final slide stays axis
// aligned. 'exact' uses the mating direction as given, including non-cardinal ones.
//
// Exact sounds strictly better and measures worse. Build-through events, exact vs cardinal:
//   scrambler  grid 98 vs 74,  circle 39 vs 45,  neat 116 vs 67,  random 90 vs 90
//   Gorilla    grid 79 vs 73,  circle 115 vs 102, neat 55 vs 49,  random 105 vs 105
// The reason is already written down further up, in the note on the stand-off: a second
// control point placed diagonally makes the final run-in diagonal too, and a shallow diagonal
// approach is the shape that cuts through whatever sits beside the target. An off-axis join is
// real, but travelling to it off-axis costs more than it buys. Snapping keeps the part of the
// mating axis that pays — knowing which side to come from — and drops the part that does not.
const CONNECTION_AXIS_MODES = ['exact', 'cardinal'];
let connectionAxisMode = 'cardinal';

function attachConnectorProfiles(parts) {
  let withFeatures = 0;
  let withSockets = 0;
  let noProfile = 0;
  parts.forEach((part) => {
    const name = partFileName(part);
    const cached = name ? connectorProfileSync(name) : null;
    if (!cached || !cached.ok) {
      // No profile is not an error: this part simply contributes no features and whatever
      // box-based fallback already existed still covers it.
      part.userData.connectorProfile = null;
      noProfile++;
      return;
    }
    // Sockets are derived here rather than in connectors.js because they need the part's
    // own local bounding box, which is the app's cached measurement of the rendered
    // geometry — not something the .dat text knows.
    const sockets = deriveSocketField(getLocalBoundingBox(part), cached.features);
    part.userData.connectorProfile = { features: cached.features, sockets, reason: cached.reason };
    if (cached.features.length) withFeatures++;
    if (sockets) withSockets++;
  });
  return { parts: parts.length, withFeatures, withSockets, noProfile };
}

// getConnectorProfile is async; this reads only what is already resolved, so prepare never
// waits. Anything not yet cached simply reads as absent on this pass and is picked up by
// the re-attach after warmConnectorProfiles resolves.
const resolvedProfiles = new Map();
function connectorProfileSync(fileName) {
  return resolvedProfiles.get(fileName) || null;
}

// Exposed so a measurement run can WAIT for the profiles instead of racing them. Without
// this the audit ran its whole pass on the pre-profile prepare and reported that the mating
// graph changed nothing — which was true of what it measured and false of the code.
let connectorWarmPromise = null;
async function warmConnectorProfiles(parts) {
  const names = primeFromParts(parts);
  const load = await ensureConnectorProfiles(names);
  await Promise.all(names.map(async (name) => {
    resolvedProfiles.set(name, await getConnectorProfile(name));
  }));
  lastConnectorLoad = { ...load, attached: attachConnectorProfiles(parts) };
  return lastConnectorLoad;
}

// --- Scatter layouts ---
// The randomness the scatter layouts draw on, indirected so an audit run can make a
// prepare reproducible. Left as Math.random for normal use — a fresh scatter every time
// is the intended feel — but swapped for a seeded stream by setScatterSeed().
//
// This exists because the layouts' own re-rolling is what made a whole layout
// unmeasurable: repeat runs of the random layout gave 80/86/95 for the same code, so it
// could not separate a real change from its own noise, and every measurement in this file
// had to exclude it. Seeding removes that reason rather than contradicting it, and buys a
// fourth obstacle distribution to test against.
let scatterRandom = Math.random;
function setScatterSeed(seed) {
  if (seed === null || seed === undefined) { scatterRandom = Math.random; return; }
  // Mulberry32: one multiply-xorshift round, uniform enough for placement jitter and
  // reproducible across browsers, which Math.random explicitly is not.
  let a = (seed >>> 0) || 1;
  scatterRandom = function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Every layout keeps a "clearRadius" around `center` empty, so the main model being
// built always has a clean, undisturbed stage — spare parts never sit on top of it.
function computeRandomLayout(parts, center, clearRadius) {
  const worldPos = new THREE.Vector3();
  return parts.map((part) => {
    getRestWorldPosition(part, worldPos);
    const dir = worldPos.clone().sub(center);
    if (dir.lengthSq() < 1e-6) {
      dir.set(scatterRandom() - 0.5, scatterRandom() - 0.5, scatterRandom() - 0.5);
    }
    dir.normalize();
    const pushDistance = Math.max(
      modelMaxDim * 0.25 + worldPos.distanceTo(center) * 1.6,
      clearRadius + modelMaxDim * 0.1
    );
    const pos = center.clone().addScaledVector(dir, pushDistance);
    const quat = new THREE.Quaternion().setFromEuler(
      new THREE.Euler(
        (scatterRandom() - 0.5) * Math.PI,
        (scatterRandom() - 0.5) * Math.PI,
        (scatterRandom() - 0.5) * Math.PI
      )
    );
    return { pos, quat };
  });
}

function computeGridLayout(parts, center, clearRadius) {
  const y = ground.position.y;
  // The per-cell padding is what keeps a piece from grazing its neighbours in the heap on
  // the way out. At 0.05 the grid packed tight enough that flights from the far cells ran
  // through the near ones and on into the build: measured on Iron Man (95/95 parts, per-part
  // geometry ground truth) 5 build contacts and 7 pile contacts. Widening it to 0.14 cut
  // build contacts to 1 and pile to 6, and cost only 3.5% more footprint (3.68x -> 3.81x the
  // model's own size), so the tidier look is kept almost entirely.
  //
  // The same loosening was tried on the neat ring layout and REJECTED: pile contacts fell
  // 10 -> 6 but build contacts rose 1 -> 3, and cutting through the model reads far worse
  // than brushing the heap.
  //
  // Laid out as TWO blocks, one either side of the model, rather than one block off to the
  // right. What makes a heap read as far away is not the gap in front of it — that is set by
  // clearRadius and is small — but how far the far corner ends up: a single square block of
  // 95 pieces put its outermost piece nearly 11 times the model's own half size from the
  // centre. Splitting it in two takes roughly a factor of sqrt(2) off each block's width, and
  // the halves sit on opposite sides so neither has to reach as far. It also looks like how a
  // person actually works, with the parts laid out either side of what they are building.
  const perSide = Math.ceil(parts.length / 2);
  const cols = Math.max(1, Math.ceil(Math.sqrt(perSide)));
  const rows = Math.max(1, Math.ceil(perSide / cols));
  // Sizing the cell to the PARTS rather than to the model was tried here and measured worse.
  // The reasoning was that on a model whose pieces are large relative to the whole, cells come
  // out narrower than the pieces and resolveLayoutOverlaps has to shove them apart, leaving
  // the rows both untidy and spread. That is true, and fixing it makes the heap BIGGER, not
  // smaller: 95 pieces that each need a wide cell need a wide grid, and Iron Man's outermost
  // piece went from 8.8 to 13.6 times the model's half size. The floor on how compact a tidy
  // grid can be is the total area of the pieces, and no arrangement of rows beats that.
  const cellSize = (modelMaxDim * 1.2) / Math.max(cols, rows) + modelMaxDim * 0.14;
  // Only the block's own HALF-WIDTH matters for how far sideways it starts, because it is
  // offset along X alone. Using its diagonal instead — as this did — pushed it out by a
  // further factor of about 1.4, which on a squarish block is a stretch of empty floor as
  // wide as a good part of the block itself.
  //
  // Closing that gap does not risk the build zone: clearRadius is the model's own half
  // footprint plus a 15% margin, and pushScatterClearOfBuildZone runs afterwards and moves any
  // individual piece that still overlaps it. The guarantee lives there, not in this offset.
  const offsetX = clearRadius + (cols * cellSize) / 2;

  return parts.map((part, i) => {
    // Alternating sides rather than first-half/second-half, so the two blocks fill evenly and
    // pieces that are placed close together in the build also sit close together in the heap.
    const side = i % 2 === 0 ? 1 : -1;
    const indexOnSide = Math.floor(i / 2);
    const col = indexOnSide % cols;
    const row = Math.floor(indexOnSide / cols);
    const x = center.x + side * (offsetX + (col - (cols - 1) / 2) * cellSize);
    const z = center.z + (row - (rows - 1) / 2) * cellSize;
    // Keep each part in its own REST orientation (not identity) — an LDraw part's
    // local frame rarely happens to already read as "sitting flat, right side up"
    // when unrotated, so a blanket identity quaternion here scattered parts in
    // arbitrary/upside-down orientations (and, since the ground-clamp below measures
    // "lowest point" for WHATEVER orientation it's given, threw that off too — wrong
    // orientation in, wrong floor clearance out). Using each part's actual rest
    // quaternion means it's shown correctly oriented, and only translates into place
    // during flight instead of also tumbling from a meaningless starting pose.
    return { pos: new THREE.Vector3(x, y, z), quat: (part.userData.restQuaternion || part.quaternion).clone() };
  });
}

function computeCircleLayout(parts, center, clearRadius) {
  const n = parts.length;
  // radius scales with sqrt(n) (circle packing), not n, so it stays close around the
  // model instead of growing into a huge thin ring that pushes parts out of frame
  // Dirapatkan dari 0.55 + sqrt(n)*0.18. Pada model dengan banyak keping suku sqrt itu
  // mendorong cincin jauh keluar bingkai, dan yang terlihat tinggal model kecil di tengah
  // lapangan kosong. clearRadius tetap lantai bawahnya.
  const tight = THREE.MathUtils.clamp((n - 30) / 120, 0, 1);
  const radius = Math.max(
    modelMaxDim * THREE.MathUtils.lerp(0.55, 0.42, tight)
      + Math.sqrt(n) * modelMaxDim * THREE.MathUtils.lerp(0.18, 0.11, tight),
    clearRadius + modelMaxDim * 0.1
  );
  const baseY = ground.position.y;
  return parts.map((part, i) => {
    const angle = (i / n) * Math.PI * 2;
    const x = center.x + Math.cos(angle) * radius;
    const z = center.z + Math.sin(angle) * radius;
    return { pos: new THREE.Vector3(x, baseY, z), quat: (part.userData.restQuaternion || part.quaternion).clone() };
  });
}

// A tidy "parts inventory" look — several concentric rings hugging close around the
// model's own footprint (like an official set's box-contents graphic), instead of
// circle layout's single ring that gets pushed further out the more parts there are.
// Each ring is filled based on its own circumference vs. a target spacing, so a
// big part count adds more/bigger rings rather than stretching one ring thin and
// far away.
function computeNeatRingLayout(parts, center, clearRadius) {
  const n = parts.length;
  const baseY = ground.position.y;
  // Rapat. Nilai sebelumnya (arc 0.22, base +0.30, step 0.16) menaruh cincin terluar jauh
  // di luar bingkai pada model dengan banyak keping, sehingga separuh tumpukan tidak
  // terlihat sampai kamera mundur. clearRadius tetap dihormati - itu batas yang menjaga
  // keping tidak menembus model sendiri saat terbang masuk, dan pernah terbukti perlu.
  // Perapatan mengikuti JUMLAH keping, bukan diberlakukan rata. Terukur: dengan nilai
  // rapat dipakai untuk semua, Iron Man/neat membaik (build -41, penetrasi -37) tapi
  // Turtle memburuk tajam (penetrasi +24, kedalaman +45,9). Turtle hanya 17 keping -
  // cincinnya sudah kecil, dan merapatkannya lagi hanya membuat keping menyerempet
  // tumpukan. Keluhan "tumpukan keluar bingkai" memang milik model berkeping banyak,
  // jadi di bawah 30 keping jaraknya persis seperti sebelumnya dan baru merapat penuh
  // di 150 keping ke atas.
  const tight = THREE.MathUtils.clamp((n - 30) / 120, 0, 1);
  const lerp = (loose, close) => THREE.MathUtils.lerp(loose, close, tight);
  const targetArcSpacing = modelMaxDim * lerp(0.22, 0.16);
  const baseRadius = clearRadius + modelMaxDim * lerp(0.30, 0.18);
  const ringStep = modelMaxDim * lerp(0.16, 0.12);

  // Tiap keping menunggu SEARAH tempat pasangnya, dan sejauh yang sepadan dengan itu.
  //
  // Sebelumnya slot dibagikan menurut urutan keping di dalam berkas, yang tidak ada
  // hubungannya dengan tempat keping itu akan dipasang: keping untuk sisi kiri model bisa
  // menunggu di sisi kanan dan menyeberang melintasi seluruh rakitan. Sekarang cincinnya
  // ditentukan seberapa jauh keping itu dari pusat model, dan sudutnya mengikuti arah
  // tempat pasangnya - jadi cincin dalam berisi isi perut model, cincin luar berisi kulit
  // luarnya, dan tiap keping bergerak nyaris lurus ke tempatnya.
  const worldPos = new THREE.Vector3();
  const meta = parts.map((part, i) => {
    getRestWorldPosition(part, worldPos);
    const dx = worldPos.x - center.x;
    const dz = worldPos.z - center.z;
    return { i, angle: Math.atan2(dz, dx), dist: Math.hypot(dx, dz) };
  });

  // Bentuk cincinnya dulu: berapa slot muat di masing-masing, dari dalam ke luar.
  const rings = [];
  let placed = 0;
  let ringIndex = 0;
  while (placed < n) {
    const radius = baseRadius + ringIndex * ringStep;
    const count = Math.max(1, Math.min(n - placed, Math.floor((2 * Math.PI * radius) / targetArcSpacing)));
    rings.push({ radius, count });
    placed += count;
    ringIndex++;
  }

  // Penataan slot menurut tempat pasang hanya untuk tumpukan besar, ambang yang sama
  // dengan perapatan. Terukur: dipakai untuk semua, Turtle (17 keping) memburuk +18 event
  // penetrasi dengan kedalaman +26 LDU sementara jaraknya sama sekali tidak berubah - pada
  // tumpukan sekecil itu urutan berkas apa adanya justru menghasilkan jalur yang lebih
  // bersih, dan tidak ada yang perlu diperbaiki karena tidak ada yang keluar bingkai.
  const byDist = tight > 0
    ? [...meta].sort((a, b) => a.dist - b.dist)
    : [...meta];
  const out = new Array(n);
  let cursor = 0;
  for (const ring of rings) {
    const group = byDist.slice(cursor, cursor + ring.count);
    cursor += ring.count;
    // Di dalam satu cincin, urut menurut sudut - dua keping bersebelahan di model juga
    // bersebelahan saat menunggu, dan tidak ada yang perlu menyeberangi cincin.
    if (tight > 0) group.sort((a, b) => a.angle - b.angle);
    group.forEach((m, k) => {
      const angle = (tight > 0 ? group[0].angle : 0) + (k / group.length) * Math.PI * 2;
      out[m.i] = new THREE.Vector3(
        center.x + Math.cos(angle) * ring.radius,
        baseY,
        center.z + Math.sin(angle) * ring.radius
      );
    });
  }

  return parts.map((part, i) => ({
    pos: out[i],
    quat: (part.userData.restQuaternion || part.quaternion).clone(),
  }));
}

// Each part drops straight down from directly above its own final resting spot,
// instead of scattering outward — paired with the physical build order
// (see computeConnectionGraphs/orderByConnectedGrowth), so nothing ever falls through
// where a lower part hasn't landed yet. A randomized extra height per part staggers arrival
// slightly, reading more like natural rainfall than a perfectly synchronized drop.
function computeRainLayout(parts, center, clearRadius) {
  const worldPos = new THREE.Vector3();
  return parts.map((part) => {
    getRestWorldPosition(part, worldPos);
    // Cukup tinggi untuk terbaca sebagai jatuh, cukup pendek untuk tetap di dalam bingkai.
    const dropHeight = modelMaxDim * (0.45 + scatterRandom() * 0.25);
    const pos = new THREE.Vector3(worldPos.x, worldPos.y + dropHeight, worldPos.z);
    // Orientasi REST (jatuh tegak seperti hujan), bukan kuaternion identitas: dengan identitas tiap keping berputar dari
    // orientasi acak ke orientasi akhirnya selama jatuh, volume sapuannya jauh lebih besar dari kolomnya, dan kotak tumpukan
    // (yang diturunkan dari kotak rest yang digeser) tidak lagi cocok dengan pose aslinya.
    return { pos, quat: (part.userData.restQuaternion || part.quaternion).clone() };
  });
}

// Urutan jatuh Hujan: dari bawah ke atas secara topologis. Sisi (a) keping penopang jatuh sebelum yang bertumpu padanya;
// (b) kolom jatuh: kalau keping B berada sepenuhnya di atas keping M pada jejak yang sama, M harus jatuh lebih dulu, kalau tidak
// jatuhnya M menembus B yang sudah terpasang. Prioritas keping dengan sasaran terendah; siklus (saling mengunci) dipecah dengan
// mengambil yang terendah. Pada Hujan keping tersembunyi sampai gilirannya, jadi hanya urutan ini yang menentukan bersih tidaknya.
function rainFallOrder(order, supportGraph) {
  const n = order.length;
  const idx = new Map(order.map((p, i) => [p, i]));
  const boxes = order.map((p) => getRestWorldAABB(p));
  const succ = order.map(() => new Set());
  const indeg = new Array(n).fill(0);
  const addEdge = (a, b) => { if (a !== b && !succ[a].has(b)) { succ[a].add(b); indeg[b]++; } };
  order.forEach((p, i) => {
    const sup = supportGraph.get(p);
    if (sup) sup.forEach((s) => { const j = idx.get(s); if (j !== undefined) addEdge(j, i); });
  });
  const EPS = 0.5;
  for (let i = 0; i < n; i++) {
    const bi = boxes[i];
    if (bi.isEmpty()) continue;
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const bj = boxes[j];
      if (bj.isEmpty()) continue;
      if (bj.max.x <= bi.min.x + EPS || bj.min.x >= bi.max.x - EPS || bj.max.z <= bi.min.z + EPS || bj.min.z >= bi.max.z - EPS) continue;
      if (bj.min.y < bi.max.y - EPS) continue;   // tidak sepenuhnya di atas: bersentuhan/berbagi ketinggian, bukan kolom
      addEdge(i, j);   // M (i) jatuh sebelum B (j)
    }
  }
  const lower = (a, b) => (boxes[a].min.y - boxes[b].min.y) || (a - b);
  const done = new Array(n).fill(false);
  const ready = [];
  for (let i = 0; i < n; i++) if (indeg[i] === 0) ready.push(i);
  const out = [];
  while (out.length < n) {
    if (!ready.length) {
      let best = -1;
      for (let i = 0; i < n; i++) if (!done[i] && (best < 0 || lower(i, best) < 0)) best = i;
      ready.push(best);
    }
    let k = 0;
    for (let q = 1; q < ready.length; q++) if (lower(ready[q], ready[k]) < 0) k = q;
    const u = ready.splice(k, 1)[0];
    if (done[u]) continue;
    done[u] = true;
    out.push(order[u]);
    succ[u].forEach((v) => { if (!done[v] && --indeg[v] === 0) ready.push(v); });
  }
  return out;
}

// Every part starts exactly where it finishes. Nothing has to travel, so there is nothing to
// route, and the scattered extent the camera frames to is just the model's own.
function computeInstantLayout(parts) {
  const worldPos = new THREE.Vector3();
  return parts.map((part) => ({
    pos: getRestWorldPosition(part, worldPos).clone(),
    quat: (part.userData.restQuaternion || part.quaternion).clone(),
  }));
}

const LAYOUT_FNS = {
  grid: computeGridLayout,
  circle: computeCircleLayout,
  random: computeRandomLayout,
  rain: computeRainLayout,
  neat: computeNeatRingLayout,
  instant: computeInstantLayout,
  rack: computeInstantLayout,   // titik awal sementara; setupRack() menggantinya dengan posisi sel rak
  queue: computeInstantLayout,  // titik awal sementara; setupQueue() menggantinya dengan baris antrean
};

function resolveLayoutOverlaps(parts, layout, iterations = 30) {
  const radii = parts.map((part) => {
    const box = getLocalBoundingBox(part);
    if (box.isEmpty()) return modelMaxDim * 0.05;
    const size = box.getSize(new THREE.Vector3());
    // full horizontal diagonal, not just the longer side — guarantees the circular
    // separation bound fully contains the part's footprint at any Y rotation
    return Math.hypot(size.x, size.z) / 2;
  });

  for (let iter = 0; iter < iterations; iter++) {
    // A pass that separates nothing means the layout has settled, and every further pass
    // would do the same nothing — 30 fixed passes cost 16.7M pair tests on a 1057-part
    // model regardless of whether any overlap was left to fix.
    let moved = false;
    for (let i = 0; i < layout.length; i++) {
      for (let j = i + 1; j < layout.length; j++) {
        const a = layout[i].pos;
        const b = layout[j].pos;
        // A tight (5%) margin left residual overlaps for small/crowded scatters (e.g.
        // ~15 parts on a compact circle layout): pairwise position solving only
        // partially resolves every pair per pass, and resolving one pair can reintroduce
        // slack against another already-settled one. A bigger margin plus more passes
        // (below) converges to genuinely non-overlapping footprints instead of "close".
        const minDist = (radii[i] + radii[j]) * 1.2;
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
          moved = true;
        }
      }
    }
    if (!moved) break;
  }
}

// Guarantees the build zone is actually EMPTY, instead of trusting each layout's own
// radius arithmetic to have kept it so. Every layout keeps a clearRadius around the build
// centre, but that radius is measured from the average of the parts' rest positions while
// the assembled footprint is not necessarily centred there — so on the side where the
// model reaches further, the ring could still sit inside it. Measured on 41590 Iron Man:
// 5 waiting pieces overlapping the assembled footprint under "Rapi dekat model", 1 under
// the grid. Rather than re-deriving the radius per layout, each scattered piece is simply
// pushed straight out until its own footprint clears the build zone — which holds for
// every layout, including whatever `resolveLayoutOverlaps` did to it just before.
function pushScatterClearOfBuildZone(parts, layout, assembledBox, center, margin) {
  if (assembledBox.isEmpty()) return;
  const restOrigin = new THREE.Vector3();
  const boxCentre = new THREE.Vector3();
  const size = new THREE.Vector3();

  parts.forEach((part, i) => {
    const restBox = getRestWorldAABB(part);
    if (restBox.isEmpty()) return;
    restBox.getCenter(boxCentre);
    restBox.getSize(size);
    getRestWorldPosition(part, restOrigin);
    // Scatter keeps each piece's rest ORIENTATION, so the offset from its origin to its
    // box centre carries over unchanged — the scattered box is the rest box translated.
    const offX = boxCentre.x - restOrigin.x;
    const offZ = boxCentre.z - restOrigin.z;
    const halfX = size.x / 2;
    const halfZ = size.z / 2;

    const pos = layout[i].pos;
    // How far out along its own radial direction the piece must sit for its footprint to
    // stop overlapping the build zone, on whichever axis is the binding one.
    let dirX = pos.x - center.x;
    let dirZ = pos.z - center.z;
    let len = Math.hypot(dirX, dirZ);
    if (len < 1e-4) { dirX = 1; dirZ = 0; len = 1; }
    dirX /= len;
    dirZ /= len;

    for (let guard = 0; guard < 64; guard++) {
      const cx = pos.x + offX;
      const cz = pos.z + offZ;
      const overlapX = Math.min(cx + halfX, assembledBox.max.x + margin) - Math.max(cx - halfX, assembledBox.min.x - margin);
      const overlapZ = Math.min(cz + halfZ, assembledBox.max.z + margin) - Math.max(cz - halfZ, assembledBox.min.z - margin);
      if (overlapX <= 0 || overlapZ <= 0) return; // clear on at least one axis
      // Step out by whichever overlap is cheaper to escape, projected onto the radial
      // direction so the piece keeps its place in the ring/grid rather than drifting.
      const needed = Math.min(overlapX, overlapZ);
      const along = Math.max(Math.abs(dirX), Math.abs(dirZ));
      const step = needed / Math.max(along, 0.2) + 1e-3;
      pos.x += dirX * step;
      pos.z += dirZ * step;
    }
  });
}

// Scaled to a PART-sized reference (typicalPartDim, e.g. medianDim — a single brick's
// rough extent), not modelMaxDim: the whole model's own extent can be enormous for a
// large, spread-out set (meters of LDU for something like a UCS Millennium Falcon),
// which would make the Y-tolerance far too loose, matching unrelated parts across
// completely different heights as "touching" — producing a near-complete/cyclic graph
// whose topological sort then degenerates into its O(n) cycle-fallback on nearly every
// removal, i.e. effectively O(n^2) on top of the O(n^2) graph construction itself.
// A part "rests on" another when its bottom sits within this tolerance of the other's
// top — should only ever need to be a small fraction of ONE part's own size.
const SUPPORT_Y_TOLERANCE_FACTOR = 0.05;
// Overlap area as a fraction of the SMALLER footprint, not either box's own area —
// correctly treats "big panel balanced on one small peg" as real support (the peg is
// fully covered) even though the panel's own footprint is barely touched by it.
const SUPPORT_XZ_MIN_OVERLAP_FRACTION = 0.02;

// How close two rest-pose boxes must be to count as physically joined. Contact is what
// "connected" means here, in ANY direction — a brick clipped onto a side stud, a plate
// held by a bracket, or a tile on the front of a face is genuinely attached even though
// nothing sits underneath it, so a purely vertical notion of support declares those
// unsupported and happily places them first, hanging in mid-air attached to nothing.
// Measured against real surface distance, not boxes. In LDraw a genuine join mates almost
// exactly: real connections measure 0-2 LDU surface-to-surface, while the gaps that must
// NOT count as connections start at 3 LDU. So this tolerance only needs to cover that, and
// at 0.08 of a median part dimension (~4.8 LDU on the Gorilla model) it was wide enough to
// invent connections across a 4.7 LDU gap, letting parts be placed before whatever
// actually holds them.
//
// Swept 0.08 / 0.04 / 0.02 / 0.01. Detached placements, counted by real minimum surface
// distance with the threshold at 2 LDU (see below for why that number):
//   0.08 -> Gorilla 8/94, Iron Man 8/95, Vespa 94/1057, Turtle 0/17
//   0.02 -> Gorilla 4/94, Iron Man 8/95, Vespa 90/1057, Turtle 0/17
// Clipping over the same change: Vespa grid pile 4 -> 0 and build 1 -> 0, Vespa neat pile
// 7 -> 8, Iron Man and Gorilla unchanged; Iron Man smoothness identical figure for figure.
// 0.01 adds nothing beyond 0.02, and 0.04 was worse for Vespa (neat pile 17).
//
// On measuring this at all: four earlier attempts each gave a different wrong answer, and
// the failure mode is worth keeping written down.
//   - tolerance-expanded AABB touch reported 0 detached placements on every model. It is
//     far too permissive: a long arm's box grazes half the torso. Every "0 floating" claim
//     made before this note came from that test, and all of them were wrong.
//   - point-cloud distance at 300 samples was too sparse for its own 4 LDU threshold and
//     reported 85/95 on Iron Man.
//   - a raycast probe failed exactly where surfaces are COINCIDENT, which is what a real
//     join looks like, and called 3022 detached while its neighbour sat at 0.00 LDU.
//   - striding both point clouds independently can skip the coincident pair that proves a
//     join; validated against full vertex sets, 2 of 12 sampled Vespa parts were false
//     positives, both sitting at exactly 1.00 LDU. Hence the 2 LDU threshold: it lands in
//     the empty band between real joins and real gaps instead of on top of one of them.
//
// The counts that remain are NOT a tolerance problem — they stop moving below 0.04. They
// come from eligibility being judged on boxes at all: a part is admitted once it "touches
// something placed", and a box can report that while the real join is with a part still to
// come. Geometry-verified eligibility was attempted and reverted: it perturbed ordering
// globally and took Vespa neat build clipping from 1 to 17.
const CONTACT_TOLERANCE_FACTOR = 0.02;

// One O(n^2) pass over rest-pose world AABBs (getRestWorldAABB) producing BOTH graphs,
// since they need the same pairwise work:
//   supports.get(A) = parts A directly rests ON. Hard precedence: each must be placed
//     before A, or A would land on empty air and later be intersected from below.
//   contacts.get(A) = every part A touches, in any direction. Not precedence but
//     eligibility: A may only be placed once at least one of these is already there, so
//     each piece attaches to the build instead of appearing detached from it.
// Derived from rendered geometry rather than LDraw step numbers or raw height.
// Model besar (lihat GRAPH_YIELD_PART_THRESHOLD): loop ganda di bawah ini membandingkan
// hampir n²/2 pasang keping - untuk 1198 keping itu ~720.000 pasang, cukup untuk mengunci
// thread utama beberapa detik PENUH tanpa jeda sama sekali, persis yang memicu dialog
// "Page Unresponsive" - dan karena fungsi ini dipanggil dari lebih dari 20 tempat (impor,
// tombol Showcase/Hero, ganti gaya rakit, dst. — bukan cuma saat model pertama dibuka),
// SETIAP tombol itu ikut membekukan halaman untuk model sebesar ini, bukan cuma impornya.
//
// Fungsi ini sekarang async dan menjeda sebentar tiap sekian baris luar — TAPI hanya untuk
// model yang benar-benar besar (lihat ambang batasnya). Untuk model kecil/sedang (hampir
// semua pemakaian normal), threshold tidak pernah tercapai dan perilakunya identik dengan
// sebelumnya baris demi baris — jadi 20+ pemanggil yang sudah ada, yang kebanyakan tidak
// menunggu (`await`) hasilnya, tetap aman: JS mengizinkan memanggil fungsi async tanpa
// `await` ("fire-and-forget"), dan untuk model kecil fungsinya toh sudah selesai sebelum
// baris berikutnya sempat berjalan sama sekali, persis seperti versi sinkron sebelumnya.
const GRAPH_YIELD_PART_THRESHOLD = 400;
const GRAPH_YIELD_EVERY_I = 40;

async function computeConnectionGraphs(parts, typicalPartDim) {
  const yTol = Math.max(typicalPartDim * SUPPORT_Y_TOLERANCE_FACTOR, 1e-4);
  const contactTol = Math.max(typicalPartDim * CONTACT_TOLERANCE_FACTOR, 1e-4);
  const boxes = parts.map(getRestWorldAABB);
  const supports = new Map(parts.map((p) => [p, new Set()]));
  const contacts = new Map(parts.map((p) => [p, new Set()]));
  const shouldYield = parts.length >= GRAPH_YIELD_PART_THRESHOLD;

  const restsOn = (boxA, boxB) => {
    if (Math.abs(boxA.min.y - boxB.max.y) > yTol) return false;
    const overlapX = Math.min(boxA.max.x, boxB.max.x) - Math.max(boxA.min.x, boxB.min.x);
    const overlapZ = Math.min(boxA.max.z, boxB.max.z) - Math.max(boxA.min.z, boxB.min.z);
    if (overlapX <= 0 || overlapZ <= 0) return false;
    const areaA = (boxA.max.x - boxA.min.x) * (boxA.max.z - boxA.min.z) || 1e-9;
    const areaB = (boxB.max.x - boxB.min.x) * (boxB.max.z - boxB.min.z) || 1e-9;
    return (overlapX * overlapZ) / Math.min(areaA, areaB) >= SUPPORT_XZ_MIN_OVERLAP_FRACTION;
  };

  for (let i = 0; i < parts.length; i++) {
    if (shouldYield && i > 0 && i % GRAPH_YIELD_EVERY_I === 0) await yieldToMain();
    const boxA = boxes[i];
    if (boxA.isEmpty()) continue;
    for (let j = i + 1; j < parts.length; j++) {
      const boxB = boxes[j];
      if (boxB.isEmpty()) continue;
      // Cheap rejection first: only tolerance-adjacent boxes can be joined at all, and
      // resting on something is itself a special case of touching it.
      if (
        boxA.min.x - contactTol > boxB.max.x || boxA.max.x + contactTol < boxB.min.x ||
        boxA.min.y - contactTol > boxB.max.y || boxA.max.y + contactTol < boxB.min.y ||
        boxA.min.z - contactTol > boxB.max.z || boxA.max.z + contactTol < boxB.min.z
      ) continue;
      contacts.get(parts[i]).add(parts[j]);
      contacts.get(parts[j]).add(parts[i]);
      if (restsOn(boxA, boxB)) supports.get(parts[i]).add(parts[j]);
      if (restsOn(boxB, boxA)) supports.get(parts[j]).add(parts[i]);
    }
  }
  return { supports, contacts };
}

// --- Mating graph, from real connector features -------------------------------------
// What computeConnectionGraphs above can tell us is that two parts' boxes are close. What it
// cannot tell us is whether they are JOINED, and the commit before this work named that as
// the remaining error source in so many words: a box reports contact while the real join is
// with a part still to come. A tile with no studs gets credited with holding up the plate
// above it, because its box is right underneath.
//
// With real features (see connectors.js) the question becomes answerable: two parts are
// joined when a connector on one MATES a compatible connector on the other. That also yields
// the thing the approach-direction stage actually wants and has so far been inferring — the
// axis the join is made along.
//
// The tolerance is not a new guess. It is the same 2 LDU this file already established by
// measurement: real joins sit at 0-2 LDU surface-to-surface and the gaps that must NOT count
// start at 3, so 2 lands in the empty band between them rather than on top of either.
const MATE_TOL_LDU = 2;
// Cell size >= 2x the tolerance, so the 27-cell neighbourhood provably covers the tolerance
// ball and no pair can be missed by falling just outside a cell boundary.
const MATE_CELL_LDU = 4;
// How close to vertical a stud-into-socket join must be to count as gravity precedence
// (~30 degrees). A side-mounted bracket or an upside-down plate is a real join but not a case
// of one part resting on another, and forcing those into the precedence graph would order the
// build by something other than what actually holds each piece up.
const MATE_VERTICAL_DOT = 0.87;
// How parallel two axes must be to count as shared. A pin in a hole is coaxial by
// construction; this slack is for the composed transforms, not for admitting skewed pairs.
const MATE_AXIAL_DOT = 0.95;
// Slack added on top of the two parts' own reaches along the shared axis, for the composed
// transforms and for a shaft that stops just short of its bore.
const MATE_AXIAL_EXTENT_LDU = 8;

// Every part's features and derived socket points, in world space through the SAME rest
// matrix the rest box is built from — so a feature and a box can never disagree about where
// their own part is.
function collectWorldMatingSites(parts) {
  const sites = [];
  parts.forEach((part, index) => {
    const profile = part.userData.connectorProfile;
    if (!profile) return;
    const matrix = getRestWorldMatrix(part);
    const localBox = getLocalBoundingBox(part);
    const halfSize = localBox.isEmpty()
      ? new THREE.Vector3()
      : localBox.getSize(new THREE.Vector3()).multiplyScalar(0.5);
    profile.features.forEach((f) => {
      // How far this part extends along the feature's own axis. An axial join needs it: a
      // shaft's features sit at its ENDS while the bore it passes through can be anywhere
      // along its length, so a fixed allowance rejected exactly the long axles it was meant
      // to catch — an axle 4 spans 80 LDU and a beam 30 LDU along it was ruled out.
      const reach = Math.abs(f.axis.x) * halfSize.x + Math.abs(f.axis.y) * halfSize.y + Math.abs(f.axis.z) * halfSize.z;
      sites.push({
        index,
        part,
        kind: f.kind,
        reach,
        pos: f.pos.clone().applyMatrix4(matrix),
        axis: f.axis.clone().transformDirection(matrix).normalize(),
      });
    });
    if (profile.sockets) {
      const normal = profile.sockets.normal.clone().transformDirection(matrix).normalize();
      profile.sockets.points.forEach((pt) => {
        sites.push({ index, part, kind: KIND.SOCKET, reach: 0, pos: pt.clone().applyMatrix4(matrix), axis: normal.clone() });
      });
    }
  });
  return sites;
}

// Two surface features mate when they sit on top of each other and face INTO each other.
// Every axis points outward from its own part, so a real pair is antiparallel.
function coincidentMate(a, b) {
  if (a.pos.distanceTo(b.pos) > MATE_TOL_LDU) return false;
  return a.axis.dot(b.axis) < -0.9;
}

// A shaft in a bore does NOT put its two features in the same place: a pin's origin and its
// hole's origin are offset along the axis they share, which is precisely why testing axial
// pairs for coincidence finds nothing. What identifies them is the axis LINE — parallel,
// close together, and overlapping along its length.
const axialDeltaScratch = new THREE.Vector3();
function axialMate(a, b) {
  if (Math.abs(a.axis.dot(b.axis)) < MATE_AXIAL_DOT) return false;
  axialDeltaScratch.copy(b.pos).sub(a.pos);
  const along = axialDeltaScratch.dot(a.axis);
  const perpSq = axialDeltaScratch.lengthSq() - along * along;   // distance between the lines
  if (perpSq > MATE_TOL_LDU * MATE_TOL_LDU) return false;
  // Engaged when the two features' own reaches overlap along the axis they share, so a long
  // axle mates a hole anywhere along its length rather than only near its ends.
  const reach = (a.reach || 0) + (b.reach || 0) + MATE_AXIAL_EXTENT_LDU;
  return Math.abs(along) <= reach;
}

// Backstop for a part whose shape defeated the socket lattice (a wheel, a minifig torso, a
// curved windscreen — see deriveSocketField's gate). Its receiving side is unknown, so a stud
// is matched against that part's own bounding-box face instead: an exact plane match PLUS
// containment inside the face. Far stricter than box-vs-box adjacency, which is what let a
// long arm's box graze half a torso and be called a join.
function studMeetsBoxFace(site, box) {
  const comps = ['x', 'y', 'z'];
  let best = 0;
  for (let i = 1; i < 3; i++) {
    if (Math.abs(site.axis[comps[i]]) > Math.abs(site.axis[comps[best]])) best = i;
  }
  const aKey = comps[best];
  // The stud points INTO the other part, so it meets whichever face it points at.
  const face = site.axis[aKey] > 0 ? box.min[aKey] : box.max[aKey];
  if (Math.abs(site.pos[aKey] - face) > MATE_TOL_LDU) return false;
  const uKey = comps[(best + 1) % 3];
  const vKey = comps[(best + 2) % 3];
  return site.pos[uKey] >= box.min[uKey] - MATE_TOL_LDU && site.pos[uKey] <= box.max[uKey] + MATE_TOL_LDU
    && site.pos[vKey] >= box.min[vKey] - MATE_TOL_LDU && site.pos[vKey] <= box.max[vKey] + MATE_TOL_LDU;
}

// Per part, the parts it is genuinely joined to, with the world axis of each join.
//
// The axis convention, which the approach-direction stage depends on: the axis stored for X
// against Y is the SEPARATION direction on X's side of the join — the way X travels to come
// off Y, and therefore the side X has to arrive from. For a brick pressed onto studs below it
// that is world up; for the brick underneath, looking at the very same join, it is world down.
//
// That is the NEGATION of the feature's own axis, and getting it backwards is easy: a feature
// points outward from its part INTO the joint, so moving along it drives the parts together
// rather than apart. Un-negated, every stacked brick reported that it should arrive from
// underneath.
function computeMatingGraph(parts) {
  const t0 = performance.now();
  const sites = collectWorldMatingSites(parts);
  const buckets = new Map();
  sites.forEach((site, i) => {
    const key = `${Math.floor(site.pos.x / MATE_CELL_LDU)},${Math.floor(site.pos.y / MATE_CELL_LDU)},${Math.floor(site.pos.z / MATE_CELL_LDU)}`;
    let list = buckets.get(key);
    if (!list) { list = []; buckets.set(key, list); }
    list.push(i);
  });

  const matings = new Map(parts.map((p) => [p, new Map()]));
  const stats = { sites: sites.length, byKind: {}, pairs: 0, precedence: 0, viaFace: 0 };
  const worldUp = new THREE.Vector3(0, 1, 0);

  const record = (a, b, axisA, precedenceOn) => {
    const forA = matings.get(a.part);
    const forB = matings.get(b.part);
    if (!forA || !forB) return;
    if (!forA.has(b.part)) {
      forA.set(b.part, { axis: axisA.clone(), precedence: false, axial: false, kinds: [] });
      stats.pairs++;
    }
    if (!forB.has(a.part)) forB.set(a.part, { axis: axisA.clone().negate(), precedence: false, axial: false, kinds: [] });
    const edgeA = forA.get(b.part);
    const edgeB = forB.get(a.part);
    // A shaft in a bore is a different kind of join from a stud in a socket, and the
    // difference decides how the piece is allowed to travel: a stud can be brought down onto
    // its socket from a range of directions, a shaft can only go in along the bore.
    if (isAxialKind(a.kind) && isAxialKind(b.kind)) { edgeA.axial = true; edgeB.axial = true; }
    if (edgeA.kinds.length < 6) edgeA.kinds.push(`${a.kind}:${b.kind}`);
    if (edgeB.kinds.length < 6) edgeB.kinds.push(`${b.kind}:${a.kind}`);
    // Precedence is recorded on the side that has to come SECOND.
    if (precedenceOn === a.part && !edgeA.precedence) { edgeA.precedence = true; stats.precedence++; }
    if (precedenceOn === b.part && !edgeB.precedence) { edgeB.precedence = true; stats.precedence++; }
    const key = `${a.kind}+${b.kind}`;
    stats.byKind[key] = (stats.byKind[key] || 0) + 1;
  };

  const cellOffsets = [];
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) cellOffsets.push([dx, dy, dz]);

  sites.forEach((a, i) => {
    const cx = Math.floor(a.pos.x / MATE_CELL_LDU);
    const cy = Math.floor(a.pos.y / MATE_CELL_LDU);
    const cz = Math.floor(a.pos.z / MATE_CELL_LDU);
    for (const [dx, dy, dz] of cellOffsets) {
      const list = buckets.get(`${cx + dx},${cy + dy},${cz + dz}`);
      if (!list) continue;
      for (const j of list) {
        if (j <= i) continue;                 // each unordered pair once
        const b = sites[j];
        if (b.index === a.index) continue;    // a part does not mate with itself
        if (!kindsMate(a.kind, b.kind)) continue;

        const axial = isAxialKind(a.kind) && isAxialKind(b.kind);
        if (axial ? !axialMate(a, b) : !coincidentMate(a, b)) continue;

        // Which side of this join goes down first. ONLY a near-vertical stud-into-socket join
        // is gravity precedence: the socket owner sits on the stud owner and cannot be pressed
        // onto studs that are not there yet. Everything else is eligibility only — a side clip
        // or an inverted plate is genuinely attached without resting on anything, and the
        // height tie-break in buildTierComparator already decides which of those goes first.
        let precedenceOn = null;
        if (!axial) {
          const studSide = a.kind === KIND.STUD ? a : (b.kind === KIND.STUD ? b : null);
          if (studSide && studSide.axis.dot(worldUp) > MATE_VERTICAL_DOT) {
            precedenceOn = (studSide === a ? b : a).part;
          }
        }
        // Separation direction on a's side = away from the joint = against a's own feature.
        record(a, b, a.axis.clone().negate(), precedenceOn);
      }
    }
  });

  // The face backstop, only for parts the lattice could not describe, and only for studs that
  // found no partner. Restricted to those parts so this stays linear in their count rather
  // than quadratic in all parts.
  const unlatticed = parts.filter((p) => {
    const profile = p.userData.connectorProfile;
    return !profile || !profile.sockets;
  });
  if (unlatticed.length) {
    const boxes = new Map(unlatticed.map((p) => [p, getRestWorldAABB(p)]));
    sites.forEach((site) => {
      if (site.kind !== KIND.STUD) return;
      unlatticed.forEach((other) => {
        if (other === site.part) return;
        const edges = matings.get(site.part);
        if (edges && edges.has(other)) return;   // already joined by a real feature pair
        const box = boxes.get(other);
        if (!box || box.isEmpty()) return;
        if (!studMeetsBoxFace(site, box)) return;
        stats.viaFace++;
        const receiver = site.axis.dot(worldUp) > MATE_VERTICAL_DOT ? other : null;
        record(
          site,
          { index: -1, part: other, kind: KIND.SOCKET, reach: 0, pos: site.pos, axis: site.axis.clone().negate() },
          site.axis.clone().negate(),
          receiver
        );
      });
    });
  }

  stats.ms = Math.round(performance.now() - t0);
  return { matings, stats };
}

// Fold the feature-derived joins into the box-derived graphs.
//
// UNION is the default, and that is the safety property which makes this shippable at all:
// feature edges only ADD constraints, so the ordering can become more constrained but never
// less, and no part can lose an attachment it already had. The previous attempt at
// geometry-verified eligibility REPLACED the box test globally in one step, and the record
// above computeConnectionGraphs says what that cost — Vespa neat build clipping went 1 to 17.
// 'features' mode is that same replacement, kept behind a switch so it can be measured rather
// than assumed; 'aabb' is byte-for-byte the previous behaviour and is the A/B control.
// 'aabb'     the previous behaviour, box-derived edges only. The A/B control.
// 'axis'     the mating graph is computed and its CONNECTION AXES are used, but its edges are
//            not merged, so the build order is exactly what it was — detached placements are
//            unchanged on every model, which is the check that confirms it. The default,
//            because it is the part of the connector work that pays for itself: each piece
//            gets the real direction its join is made along, including non-cardinal ones,
//            which the six fixed axes could not express at all (7 of 20 axis-bearing pieces
//            on the Technic scrambler).
//            Measured against the box-only baseline over 20 configurations: within a handful
//            of events on 13, better on 6 (Vespa random -17 build / -25 LDU worst depth,
//            Gorilla random -16, scrambler grid -15.5 LDU worst depth), and worse on one —
//            scrambler/neat, +44 build-through. That one is a real cost, not noise: where
//            several axes tie on obstruction the true axis now wins the tie, and the full
//            path search sometimes then finds it was not the best of them. Kept anyway,
//            because a piece arriving along the axis it is actually joined on is the point of
//            the exercise, and the severity figures move the other way.
// 'union'    edges added on top of the box ones. Measured, and it is a genuine trade rather
//            than a win: on the 1057-part Vespa it removes 7 detached placements and cuts the
//            worst build-through depth by 20-32 LDU, but adds 23-70 build-through events; on
//            the Gorilla it adds 2 detached placements. Available, not default.
// 'features' edges REPLACE the box ones wherever a part has real connectors. Clearly worse and
//            not to be shipped: build-through up by 32-204 and unattached placements up by
//            9-26, because the mating graph does not describe every part (179 of the Vespa's
//            1057 find no mating), and those parts lose the attachment the boxes gave them.
//            This is the same failure the note above computeConnectionGraphs records from the
//            first attempt at geometry-verified eligibility, now with numbers.
const CONNECTOR_GRAPH_MODES = ['aabb', 'axis', 'union', 'features'];
let connectorGraphMode = 'axis';

function mergeMatingIntoGraphs(parts, supports, contacts, matings, mode) {
  const axisByPair = new Map(parts.map((p) => [p, new Map()]));
  if (mode === 'aabb' || !matings) return { axisByPair, added: 0, replaced: 0 };
  let added = 0;
  let replaced = 0;

  // 'axis' takes the axes and leaves the graphs alone, so the build order is untouched.
  if (mode === 'axis') {
    parts.forEach((part) => {
      const edges = matings.get(part);
      if (!edges) return;
      edges.forEach((edge, other) => {
        if (!contacts.has(other)) return;
        axisByPair.get(part).set(other, { axis: edge.axis, axial: edge.axial });
      });
    });
    return { axisByPair, added: 0, replaced: 0 };
  }

  if (mode === 'features') {
    // A part described by real features is described ENTIRELY by them; a part with none keeps
    // the box behaviour, so coverage never goes backwards.
    parts.forEach((part) => {
      const edges = matings.get(part);
      if (!edges || !edges.size) return;
      supports.get(part).clear();
      contacts.get(part).clear();
      replaced++;
    });
  }

  parts.forEach((part) => {
    const edges = matings.get(part);
    if (!edges || !edges.size) return;
    edges.forEach((edge, other) => {
      if (!contacts.has(other)) return;
      if (!contacts.get(part).has(other)) added++;
      contacts.get(part).add(other);
      contacts.get(other).add(part);
      if (edge.precedence) supports.get(part).add(other);
      axisByPair.get(part).set(other, { axis: edge.axis, axial: edge.axial });
    });
  });
  return { axisByPair, added, replaced };
}

// --- Is that contact real? -------------------------------------------------------------
// "Attached" is decided above by box adjacency, and a box is a poor witness. The file's own
// record of this is blunt: a long arm's box grazes half the torso, and every "0 floating"
// claim made from a tolerance-expanded box test was wrong. The audit measures the same
// relationship against real surfaces and finds pieces landing attached to nothing on every
// model — a count that did not move at all through the connector work, because that work added
// edges and never questioned the ones already there.
//
// So this does not replace the box test, it FILTERS it. A pair still has to be box-adjacent to
// be considered at all; it now also has to have surfaces that genuinely come within reach.
// Nothing new is admitted, so no piece can gain a bogus hold, and the only edges removed are
// ones where there is nothing there.
//
// The threshold is the 2 LDU this file already established: real joins measure 0-2 LDU
// surface-to-surface and the gaps that must not count start at 3, so it sits in the empty band
// between them rather than on top of either.
const CONTACT_VERIFY_TOL_LDU = 2;

// World-space vertices of a part at its REST pose, cached. Line geometry is skipped — those
// draw LDraw's edges and carry no surface.
const restVertexCache = new WeakMap();
function getRestWorldVertices(part) {
  const cached = restVertexCache.get(part);
  if (cached) return cached;
  const matrix = getRestWorldMatrix(part);
  const out = [];
  const v = new THREE.Vector3();
  part.traverse((node) => {
    if (!node.isMesh || !node.geometry || node.isLineSegments || node.userData.isDecal) return;
    const pos = node.geometry.getAttribute('position');
    if (!pos) return;
    // The part's own rest matrix already covers the whole chain down to it, so a mesh nested
    // inside it needs only its offset RELATIVE to the part.
    node.updateWorldMatrix(true, false);
    const relative = vertexRelScratch.copy(part.matrixWorld).invert().multiply(node.matrixWorld);
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(relative).applyMatrix4(matrix);
      out.push(v.x, v.y, v.z);
    }
  });
  const packed = new Float32Array(out);
  restVertexCache.set(part, packed);
  return packed;
}
const vertexRelScratch = new THREE.Matrix4();

// Do these two parts have surfaces within `tol` of each other?
//
// Only vertices inside the region where the two boxes meet can decide it, and that region is
// small, so this stays cheap even though it never strides either vertex set — striding is the
// documented way this measurement has gone wrong before, because it can skip the coincident
// pair that proves a join.
const contactRegion = new THREE.Box3();
function surfacesTouch(partA, partB, boxA, boxB, tol) {
  contactRegion.min.set(
    Math.max(boxA.min.x, boxB.min.x) - tol,
    Math.max(boxA.min.y, boxB.min.y) - tol,
    Math.max(boxA.min.z, boxB.min.z) - tol
  );
  contactRegion.max.set(
    Math.min(boxA.max.x, boxB.max.x) + tol,
    Math.min(boxA.max.y, boxB.max.y) + tol,
    Math.min(boxA.max.z, boxB.max.z) + tol
  );

  const va = getRestWorldVertices(partA);
  const vb = getRestWorldVertices(partB);
  if (!va.length || !vb.length) return true;   // no geometry to judge by: leave the edge alone

  // Hash B's vertices in the region, then walk A's. Cell size is the tolerance, so the answer
  // lies within the 27 cells around each query point.
  const cell = Math.max(tol, 1e-3);
  const buckets = new Map();
  let countB = 0;
  for (let i = 0; i < vb.length; i += 3) {
    const x = vb[i], y = vb[i + 1], z = vb[i + 2];
    if (x < contactRegion.min.x || x > contactRegion.max.x
      || y < contactRegion.min.y || y > contactRegion.max.y
      || z < contactRegion.min.z || z > contactRegion.max.z) continue;
    countB++;
    const key = ((Math.floor(x / cell) + 32768) * 65536 + (Math.floor(y / cell) + 32768)) * 65536 + (Math.floor(z / cell) + 32768);
    let list = buckets.get(key);
    if (!list) { list = []; buckets.set(key, list); }
    list.push(i);
  }
  if (!countB) return false;   // nothing of B is anywhere near where the boxes meet

  const tolSq = tol * tol;
  for (let i = 0; i < va.length; i += 3) {
    const ax = va[i], ay = va[i + 1], az = va[i + 2];
    if (ax < contactRegion.min.x || ax > contactRegion.max.x
      || ay < contactRegion.min.y || ay > contactRegion.max.y
      || az < contactRegion.min.z || az > contactRegion.max.z) continue;
    const cx = Math.floor(ax / cell), cy = Math.floor(ay / cell), cz = Math.floor(az / cell);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const list = buckets.get(((cx + dx + 32768) * 65536 + (cy + dy + 32768)) * 65536 + (cz + dz + 32768));
          if (!list) continue;
          for (let k = 0; k < list.length; k++) {
            const j = list[k];
            const ddx = ax - vb[j], ddy = ay - vb[j + 1], ddz = az - vb[j + 2];
            if (ddx * ddx + ddy * ddy + ddz * ddz <= tolSq) return true;
          }
        }
      }
    }
  }
  return false;
}

// Drop the contact edges that no real surface supports. Reports what it removed, so a model
// whose graph falls apart under verification is visible rather than silently fragmented.
async function verifyContactGraph(parts, contacts, supports, { dropLog = null, onProgress = null } = {}) {
  const t0 = performance.now();
  const boxes = new Map(parts.map((part) => [part, getRestWorldAABB(part)]));
  let checked = 0;
  let dropped = 0;
  let sliceStart = performance.now();

  for (let pi = 0; pi < parts.length; pi++) {
    // Dipotong per ~14 ms supaya halaman tidak membeku (pemeriksaan ini bisa memakan beberapa detik di model besar).
    if (performance.now() - sliceStart > SLICE_MS) {
      if (onProgress) onProgress(pi / parts.length);
      await yieldForPaint();
      sliceStart = performance.now();
    }
    const partA = parts[pi];
    const boxA = boxes.get(partA);
    if (boxA.isEmpty()) continue;
    const neighbours = contacts.get(partA);
    if (!neighbours || !neighbours.size) continue;
    [...neighbours].forEach((partB) => {
      // Each unordered pair once; the removal below takes care of both directions.
      if (!contacts.get(partB) || !contacts.get(partB).has(partA)) return;
      const boxB = boxes.get(partB);
      if (!boxB || boxB.isEmpty()) return;
      checked++;
      if (surfacesTouch(partA, partB, boxA, boxB, CONTACT_VERIFY_TOL_LDU)) return;
      contacts.get(partA).delete(partB);
      contacts.get(partB).delete(partA);
      // A support relationship is a contact relationship with a direction, so an unsupported
      // contact cannot be a real support either.
      if (supports.get(partA)) supports.get(partA).delete(partB);
      if (supports.get(partB)) supports.get(partB).delete(partA);
      if (dropLog) dropLog.push([partA, partB]);
      dropped++;
    });
  }

  return { checked, dropped, ms: Math.round(performance.now() - t0) };
}

// Hasil verifyContactGraph tidak berubah selama bagian-bagiannya sama (hanya bergantung pada geometri pose
// rakitan), sedangkan "Ulangi" memanggil prepareAssembly lagi dari awal. Pasangan yang gugur diingat per
// model/lingkup supaya pengulangan tidak membayar 7-8 detik pemeriksaan permukaan yang sama.
let verifyCache = null;   // { sig, drops: [[partA, partB]], checked, dropped }
const partsSignature = (parts) => `${parts.length}:${parts.map((p) => p.uuid).join(',')}`;

// Deterministic tie-break between parts with no ordering constraint relative to each other
// (e.g. independent left/right supports on the same base). Priority: the LDraw file's own
// `0 STEP` author intent (unless this build style prefers raw height, i.e. Rain) -> height
// -> back-to-front (Z) -> left-to-right (X) -> original parse order as a final,
// always-decisive fallback.
//
// An explicit inner-before-outer key was tried here and measured much WORSE, so it is
// deliberately absent. Ranking parts by how deep inside the model's outer surface they sit
// (sides and top) and building the core outward is sound as a description of how a person
// builds, but as an ordering key it fights the connectivity constraint: the deepest
// eligible piece is often nowhere near the last one placed, so the build hops around and
// pieces arrive into already-dense regions from awkward directions. Pass-through excess on
// Iron Man went 67.5k -> 750k, and on the Vespa 4.7M -> 35.6M. The concern it was meant to
// address — a piece threaded in through the shell that covers it — is handled directly and
// per-piece by the approach-axis search (computeApproachDirections), which picks a side
// that is actually clear at the moment the piece flies rather than inferring one from a
// global inside/outside ranking.
// How much closer one candidate has to be to the last-placed piece than another before that
// difference decides it, rather than falling through to sweep direction. A fixed 0.25 LDU
// floor only ever suppresses float-error noise — two DIFFERENT candidates being that close in
// distance-to-last-placed essentially only happens by exact geometric coincidence, so in
// practice continuity decides almost every tie itself, and "Arah rakit" (the direction
// dropdown) is left to matter only for the very first piece placed and the first piece of a
// fresh, disconnected region — see the two comments below this.
//
// Scaling this to a typical part's own size instead (so two candidates a fraction of a
// brick-width apart genuinely tie, and fall through to the user's chosen direction) was tried
// and measured at 0.5x and 1.5x medianDim: both cost +19-22% more build-through events overall,
// nearly all of it already present at 0.5x — scrambler and the dump truck (both Technic, many
// axle/pin joins) alone go +59-84%. What that showed is that most of what look like "near
// ties" in distance-to-last-placed on those models are NOT float noise — they are two
// structurally different candidates that really are similarly far away, and continuity was
// choosing between them for a real reason, not an incidental one. Left at 0 (the exact
// pre-existing tolerance below) rather than shipped at either measured value — see the hint
// under "Arah rakit" in index.html for how that control's actual scope is described to the
// user instead. Still wired to ?continuityEpsFactor= for anyone who wants to experiment
// against the audit harness.
let CONTINUITY_EPS_FACTOR = 0; // x medianDim
// "Dalam dulu, luar kemudian": lihat shellOf di buildTierComparator. Lebar satu cincin dalam
// satuan jarak ternormalisasi (0 = poros, 1 = tepi model): 0.8 = inti lalu cincin luar (diukur pada 2 model; 0.25 lebih banyak cincin tapi tembusnya tidak lebih sedikit).
let innerFirstEnabled = true;
let INNER_FIRST_SHELL_WIDTH = 0.8;
const CONTINUITY_EPS_FLOOR = 0.25;
// Debug/audit-only A/B switch — off reproduces the pre-continuity comparator exactly, for
// isolating this change's effect from everything else the ordering does.
let continuityEnabled = true;

function buildTierComparator(parts, {
  preferBuildStep, heightTolerance = 1, insertFirst = null, sweepAxis = 'z', sweepSign = 1,
  continuityEps = CONTINUITY_EPS_FLOOR, slabCount = 0, slabAxis = 'z', slabSign = 1,
}) {
  const posByPart = new Map(parts.map((p) => [p, getRestWorldPosition(p, new THREE.Vector3())]));
  const indexByPart = new Map(parts.map((p, i) => [p, i]));
  // DALAM DULU, LUAR KEMUDIAN (per lapisan tinggi): di antara keping selapis, yang paling dekat
  // ke poros model dirakit lebih dulu, lalu cincin berikutnya ke luar. Jarak dinormalkan
  // terhadap setengah lebar model di tiap sumbu, jadi cincinnya mengikuti BENTUK model
  // (truk panjang: cincin lonjong), bukan lingkaran yang cuma menilai panjang. Dikelompokkan
  // dalam cincin (bukan jarak mentah) supaya di dalam satu cincin kontinuitas tetap berlaku
  // dan perakitan tidak melompat-lompat. Keping luar dirakit setelah keping dalam yang
  // mengapitnya, sehingga tidak ada yang harus menembus cangkang yang sudah jadi.
  // IRISAN (mode meja putar): model dibagi beberapa irisan sepanjang arah rakit; satu irisan
  // diselesaikan penuh (bawah ke atas) sebelum pindah ke irisan berikutnya, jadi sisi yang
  // dikerjakan berpindah satu arah saja (belakang -> depan) alih-alih bolak-balik tiap
  // lapisan tinggi. Urutan fisik tetap dijaga graf penyangga: keping yang belum punya
  // sandaran tidak memenuhi syarat, apa pun irisannya.
  let slabOf = null;
  if (slabCount > 1 && parts.length > 2) {
    let lo = Infinity; let hi = -Infinity;
    posByPart.forEach((p) => { const c = slabAxis === 'x' ? p.x : p.z; lo = Math.min(lo, c); hi = Math.max(hi, c); });
    const range = Math.max(hi - lo, 1e-3);
    slabOf = (part) => {
      const p = posByPart.get(part);
      const f = ((slabAxis === 'x' ? p.x : p.z) - lo) / range;
      const idx = Math.min(slabCount - 1, Math.max(0, Math.floor(f * slabCount)));
      return slabSign >= 0 ? idx : slabCount - 1 - idx;
    };
  }
  let shellOf = null;
  if (innerFirstEnabled && parts.length > 2) {
    let minX = Infinity; let maxX = -Infinity; let minZ = Infinity; let maxZ = -Infinity;
    posByPart.forEach((p) => {
      minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
      minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z);
    });
    const cx = (minX + maxX) / 2;
    const cz = (minZ + maxZ) / 2;
    const hx = Math.max((maxX - minX) / 2, 1e-3);
    const hz = Math.max((maxZ - minZ) / 2, 1e-3);
    const cache = new Map();
    shellOf = (part) => {
      let s = cache.get(part);
      if (s === undefined) {
        const p = posByPart.get(part);
        const d = Math.hypot((p.x - cx) / hx, (p.z - cz) / hz);
        s = Math.floor(d / INNER_FIRST_SHELL_WIDTH);
        cache.set(part, s);
      }
      return s;
    };
  }
  // Where the piece placed just before this pick landed. Read live inside compare() rather
  // than baked in at construction, since it changes every step — see noteLastPlaced below.
  let lastPos = null;

  const compare = function compare(a, b) {
    if (preferBuildStep) {
      const sa = (a.userData && typeof a.userData.startingBuildingStep === 'number') ? a.userData.startingBuildingStep : 0;
      const sb = (b.userData && typeof b.userData.startingBuildingStep === 'number') ? b.userData.startingBuildingStep : 0;
      if (sa !== sb) return sa - sb;
    }
    // Shafts before everything else they are otherwise tied with.
    //
    // A shaft can only enter along its bore, so unlike a brick it has no choice of direction
    // to fall back on when that line fills up — and it fills up with the very pieces the shaft
    // is holding together. Placed at its natural tier, an axle has to travel in through
    // whatever has already been built along the bore; placed as soon as it is eligible, the
    // line is still open. This is what a person does too: the pin goes in while you can still
    // reach the hole.
    if (insertFirst) {
      const ia = insertFirst.has(a) ? 0 : 1;
      const ib = insertFirst.has(b) ? 0 : 1;
      if (ia !== ib) return ia - ib;
    }
    if (slabOf) {
      const la = slabOf(a);
      const lb = slabOf(b);
      if (la !== lb) return la - lb;
    }
    const pa = posByPart.get(a);
    const pb = posByPart.get(b);
    // Height (ascending = physically lower first) is ALWAYS a tie-break, not just for
    // Rain — a part that ends up higher/covering should generally be built AFTER
    // whatever it would otherwise enclose, even without a detected direct vertical
    // "rests on" relationship (e.g. a side-attached leg vs. a shell that sits above and
    // around it, both at the same rest-tier since neither literally rests on the
    // other). Without this, two parts tying on `0 STEP` (or a model with no step data
    // at all) fell straight through to Z/X, which has no opinion on "should this be
    // covered yet" and could easily place the cover before the thing beside it.
    if (Math.abs(pa.y - pb.y) > heightTolerance) return pa.y - pb.y;
    if (shellOf) {
      const sa = shellOf(a);
      const sb = shellOf(b);
      if (sa !== sb) return sa - sb;
    }
    // CONTINUITY: among pieces tied on height, prefer the one closest to wherever the LAST
    // piece landed, over the raster sweep below.
    //
    // Without this, the raster sweep is the only thing separating same-height candidates, and
    // a raster has no idea which parts of a row are actually reachable yet — connectivity does
    // that filtering, not this comparator. So the frontier at a given step routinely holds
    // pieces from two unrelated regions of the model at the same height (e.g. a completed
    // left-side wall and a just-starting right-side wall), and pure Z/X ordering can pick
    // between them by raster position alone, producing a piece that lands nowhere near
    // whatever was just built. Measured on Iron Man: the piece-to-piece distance between
    // consecutive placements exceeded 40% of the model's own largest dimension 17 times out of
    // 94; on the Gorilla (a wide, sprawling model) the single worst jump was 430 LDU on a
    // model 545 LDU across — very nearly end to end.
    //
    // This is NOT the inner-before-outer depth key that was tried and rejected two paragraphs
    // above this function. That one ranked candidates by depth INSIDE THE MODEL'S OWN SHELL,
    // which fights connectivity because the deepest eligible piece is often nowhere near the
    // last one placed — it makes exactly the jump this is trying to prevent. Continuity ranks
    // by distance to the last piece placed, which is the opposite question and cannot produce
    // that failure by construction: the nearest eligible candidate is never further from the
    // last piece than any other eligible candidate, by definition.
    //
    // It is a real trade, not a pure win, and it is kept on the strength of the total rather
    // than of every individual configuration. Build-through events across all five benchmark
    // models x four layouts, continuity off -> on:
    //   Iron Man    297 -> 310   (+4%,  worse on neat and random, -57% on circle)
    //   Gorilla      85 -> 114   (+34%, small in absolute terms: 29 events)
    //   scrambler   160 ->  87   (-46%)
    //   Turtle        4 ->   4   (unaffected — too small to have ties worth breaking)
    //   dump truck  344 -> 217   (-37%)
    //   TOTAL       890 -> 732   (-18%)
    // Detached placements are identical in every single configuration, on or off — continuity
    // only ever reorders WITHIN a height tier, so it cannot change which piece a support
    // graph considers grounded or attached.
    //
    // What it was measured to fix, and the reason it stays on despite Iron Man's net loss: the
    // piece-to-piece distance between consecutive placements, before this existed, exceeded
    // 40% of the model's own largest dimension 17 times out of 94 on Iron Man and 9 times out
    // of 93 on the Gorilla, whose single worst jump was 430 LDU on a model 545 LDU across —
    // very nearly end to end. That is the "back finishes, then the camera lurches to a
    // half-built front" defect this was reported against, and after: 5 big jumps on Iron Man,
    // 3 on the Gorilla.
    if (continuityEnabled && lastPos) {
      const da = pa.distanceTo(lastPos);
      const db = pb.distanceTo(lastPos);
      if (Math.abs(da - db) > continuityEps) return da - db;
    }
    // Sweep direction/axis, otherwise fixed at "back-to-front (Z), then left-to-right (X)".
    // Continuity governs the moment-to-moment path once the build is under way; this is what
    // is left to decide the FIRST piece (no continuity anchor yet) and which side a fresh,
    // unconnected region starts from — the two places a user's chosen direction is actually
    // visible. See BUILD_DIRECTIONS for the concrete axis/sign each option maps to.
    const primaryA = sweepAxis === 'x' ? pa.x : pa.z;
    const primaryB = sweepAxis === 'x' ? pb.x : pb.z;
    if (primaryA !== primaryB) return sweepSign * (primaryA - primaryB);
    const secondaryA = sweepAxis === 'x' ? pa.z : pa.x;
    const secondaryB = sweepAxis === 'x' ? pb.z : pb.x;
    if (secondaryA !== secondaryB) return secondaryA - secondaryB;
    return indexByPart.get(a) - indexByPart.get(b);
  };
  // Called after each placement so the NEXT pick's continuity check anchors on it. A method
  // on the returned function rather than a second return value, so every existing call site
  // that just wants a comparator keeps working unchanged.
  compare.noteLastPlaced = (part) => {
    const pos = posByPart.get(part);
    lastPos = pos ? pos.clone() : null;
  };
  return compare;
}

// The camera's default framing direction (see frameCameraToBoxAroundAnchor) looks from
// positive X/Y/Z toward the origin, so larger Z sits nearer the camera. Ascending Z therefore
// sweeps back-to-front, which is the axis/sign the ordering already used before this option
// existed — 'auto' and 'back' both reproduce it exactly, byte for byte.
const BUILD_DIRECTIONS = {
  auto: { axis: 'z', sign: 1 },
  back: { axis: 'z', sign: 1 },
  front: { axis: 'z', sign: -1 },
  left: { axis: 'x', sign: 1 },
  right: { axis: 'x', sign: -1 },
};

// Arah sapuan untuk mode meja putar. "Otomatis" memilih sumbu mendatar yang PANJANG (itu arah
// "belakang ke depan" bagi kendaraan, apa pun orientasi berkasnya); pilihan lain memakai
// arah yang dipilih pengguna apa adanya.
const TURNTABLE_SLAB_COUNT = 3;
let turntableOblique = true; // dicerminkan dari #turntableAngle; ?angle=straight untuk audit
const TURNTABLE_OBLIQUE_RAD = Math.PI / 4;
let turntableSlabEnabled = true; // dicerminkan dari kotak centang #turntableSlab; ?slab=0 untuk audit
function resolveTurntableSweep(parts) {
  const choice = buildDirectionEl.value;
  // Kiri/kanan: sumbu X apa adanya. Otomatis/Depan/Belakang: sumbu mendatar yang PANJANG.
  if (choice === 'left' || choice === 'right') return BUILD_DIRECTIONS[choice];
  let minX = Infinity; let maxX = -Infinity; let minZ = Infinity; let maxZ = -Infinity;
  const v = new THREE.Vector3();
  parts.forEach((part) => {
    getRestWorldPosition(part, v);
    minX = Math.min(minX, v.x); maxX = Math.max(maxX, v.x);
    minZ = Math.min(minZ, v.z); maxZ = Math.max(maxZ, v.z);
  });
  const axis = (maxX - minX) > (maxZ - minZ) ? 'x' : 'z';
  // Depan dulu (bawaan di mode ini), lalu tengah, lalu belakang. "Depan" = ujung yang lebih
  // dekat ke kamera bawaan (koordinat lebih besar), sama seperti pilihan "Depan dulu".
  return { axis, sign: choice === 'back' ? 1 : -1 };
}

// --- Can this piece still be got in? --------------------------------------------------
// A person building from an instruction book does not only ask what a piece rests on. They
// also ask whether they can still reach the place it goes — and when something is about to be
// closed in, they put it in first. Nothing in the ordering asked that, so a piece could be
// scheduled long after the only way in had been walled up, and the only thing left for the
// flight planner to do was drive it through the wall.
//
// Two pieces of machinery: a grid holding what is already built, so "is this corridor clear"
// is cheap to ask thousands of times; and a probe that sweeps a piece along a candidate
// approach out to its stand-off and reports which ways in survive.

// Uniform grid over the parts placed SO FAR. Rebuilt never, only added to, because the build
// set only grows — which is also the reason a blocked piece can never become unblocked by
// waiting, and therefore why the answer to a blocked piece is to have placed it earlier.
function createPlacedIndex(cellSize) {
  const cells = new Map();
  const key = (ix, iy, iz) => `${ix},${iy},${iz}`;
  const bounds = (box) => [
    Math.floor(box.min.x / cellSize), Math.floor(box.min.y / cellSize), Math.floor(box.min.z / cellSize),
    Math.floor(box.max.x / cellSize), Math.floor(box.max.y / cellSize), Math.floor(box.max.z / cellSize),
  ];
  return {
    insert(box, item) {
      if (!box || box.isEmpty()) return;
      const [x0, y0, z0, x1, y1, z1] = bounds(box);
      for (let ix = x0; ix <= x1; ix++) {
        for (let iy = y0; iy <= y1; iy++) {
          for (let iz = z0; iz <= z1; iz++) {
            const k = key(ix, iy, iz);
            let list = cells.get(k);
            if (!list) { list = []; cells.set(k, list); }
            list.push({ box, item });
          }
        }
      }
    },
    // Every distinct entry whose box overlaps `box`. `exempt` is the small set of parts this
    // one is allowed to overlap — itself, and whatever it is joined to, since a join means the
    // two volumes meet. `seen` dedups entries that span several cells.
    overlaps(box, exempt, seen) {
      if (!box || box.isEmpty()) return false;
      const [x0, y0, z0, x1, y1, z1] = bounds(box);
      for (let ix = x0; ix <= x1; ix++) {
        for (let iy = y0; iy <= y1; iy++) {
          for (let iz = z0; iz <= z1; iz++) {
            const list = cells.get(key(ix, iy, iz));
            if (!list) continue;
            for (let i = 0; i < list.length; i++) {
              const entry = list[i];
              if (exempt && exempt.has(entry.item)) continue;
              if (seen.has(entry.item)) continue;
              seen.add(entry.item);
              if (box.intersectsBox(entry.box)) return true;
            }
          }
        }
      }
      return false;
    },
  };
}

// How far along a candidate approach the corridor is checked, and in how many steps. This is
// the CHEAP probe used while choosing an order — deliberately much coarser than the flight
// planner's own sampling, which runs later on a fixed order and can afford 24 samples plus
// sub-division. Here it runs for every candidate at every step.
const ACCESS_PROBE_STEPS = 4;
// Which ways in a piece may be brought through. A shaft can only travel along its bore, so
// for one of those the honest answer is two directions, not six — and treating it as six is
// how a piece gets scheduled on the strength of an approach it could never actually use.
function buildAccessAxes(parts, axisByPair) {
  const axesByPart = new Map();
  parts.forEach((part) => {
    const edges = axisByPair.get(part);
    let axialAxis = null;
    if (edges) edges.forEach((edge) => { if (edge && edge.axial && !axialAxis) axialAxis = edge.axis; });
    if (!axialAxis) { axesByPart.set(part, APPROACH_AXES); return; }
    // Snapped to the nearest fixed axis for the same reason the approach stage snaps: a
    // diagonal corridor is a diagonal run-in, and that is the shape that cuts through things.
    let best = APPROACH_AXES[0];
    let bestDot = -Infinity;
    APPROACH_AXES.forEach((axis) => {
      const dot = axis[0] * axialAxis.x + axis[1] * axialAxis.y + axis[2] * axialAxis.z;
      if (dot > bestDot) { bestDot = dot; best = axis; }
    });
    axesByPart.set(part, [best, [-best[0], -best[1], -best[2]]]);
  });
  return axesByPart;
}

// Sweep `box` along each candidate axis out to `standoff` and count the ways in that stay
// clear of what is already built. Zero means the piece is walled in.
const accessSweepBox = new THREE.Box3();
function countClearApproaches(box, axes, standoff, index, exempt, seen) {
  let clear = 0;
  for (let a = 0; a < axes.length; a++) {
    const axis = axes[a];
    let blocked = false;
    for (let step = 1; step <= ACCESS_PROBE_STEPS && !blocked; step++) {
      const d = standoff * (step / ACCESS_PROBE_STEPS);
      accessSweepBox.copy(box).translate(accessOffset.set(axis[0] * d, axis[1] * d, axis[2] * d));
      seen.clear();
      if (index.overlaps(accessSweepBox, exempt, seen)) blocked = true;
    }
    if (!blocked) clear++;
  }
  return clear;
}
const accessOffset = new THREE.Vector3();

// Build order as CONNECTED GROWTH out from the ground, rather than a plain topological
// sort of vertical supports. Two conditions must hold for a piece to be placed next:
//   1. everything it rests on is already placed (hard precedence — otherwise it lands on
//      empty air, and whatever should have been beneath it later arrives through it);
//   2. it touches something already placed, or it sits on the ground.
// Condition 2 is the one a support-only sort was missing, and the measurable cause of
// pieces landing detached: a side-mounted bracket or a face tile rests on nothing, so a
// support-only sort saw an empty dependency set — a root — and was free to place it in
// the very first tier, floating with none of its actual neighbours present. (Measured
// before this change: 12 such placements on 41590 Iron Man, one of them 114 units up;
// 32 on the 10298 Vespa, one as early as the 2nd piece placed.)
//
// Every part in a real model does touch something (verified: zero fully-isolated parts
// across the models checked), so a valid connected order always exists. The fallbacks
// below therefore exist only to guarantee forward progress on imprecise geometry, and
// they still emit every part — dropping one would silently leave the finished model
// incomplete, which is worse than placing it in a less ideal order.
function orderByConnectedGrowth(parts, supportGraph, contactGraph, isGrounded, tierCompare) {
  const remainingDeps = new Map(parts.map((p) => [p, new Set(supportGraph.get(p))]));
  const dependents = new Map(parts.map((p) => [p, []]));
  parts.forEach((p) => supportGraph.get(p).forEach((sup) => {
    if (dependents.has(sup)) dependents.get(sup).push(p);
  }));

  const placed = new Set();
  const attached = new Set(parts.filter(isGrounded)); // grounded pieces need no neighbour
  const result = [];
  let unattachedPlacements = 0;

  const eligible = (p) => !placed.has(p) && remainingDeps.get(p).size === 0 && attached.has(p);

  // Kept as an explicit frontier set so each step scans only pieces adjacent to what is
  // already built, not every remaining piece — this runs on models with thousands of parts.
  const frontier = new Set(parts.filter(eligible));

  const pickFrom = (pool) => {
    let best = null;
    for (const p of pool) {
      if (placed.has(p)) continue;
      if (best === null || tierCompare(p, best) < 0) best = p;
    }
    return best;
  };

  // Choosing by accessibility HERE does not work, in either direction, and both were measured.
  //
  // Vetoing a candidate whose corridor is already blocked makes things markedly worse (dump
  // truck grid 135 -> 331 build-through events). The reason is structural and was foreseeable:
  // the set of placed parts only ever grows, so a piece that is blocked now is blocked for
  // good. Deferring it does not give it a way in, it just moves it further down the order,
  // by which time even more of the model is in the way.
  //
  // Ordering by "most enclosed first" instead — the way a person naturally works — measured
  // worse too (135 -> 225, plus two more pieces landing attached to nothing), because it
  // overrides the height and build-step tie-break wholesale and those carry their own evidence.
  //
  // What does work is leaving this loop alone and repairing its output afterwards, where a
  // piece can be moved EARLIER rather than later. See repairSealedPlacements.
  // Prefer a piece that touches what is already built over one that merely stands on the
  // floor.
  //
  // Being on the ground makes a piece eligible with no neighbour at all, which is right — a
  // build has to start somewhere — but it applies to every grounded piece, not just the first.
  // So the order was free to start a second and third island in other corners of the baseplate
  // and only join them up later, and a piece opening a fresh island lands touching nothing.
  // Measured, that is most of what remains: the Gorilla's second and third pieces both had a
  // partner at 0 LDU that was not placed until much later, and the same on the Turtle.
  //
  // Grounded-only eligibility stays as the fallback, because it is what lets the very first
  // piece go down and what recovers when the contact graph cannot connect the model.
  const pickAttachedFirst = (pool) => {
    let bestTouching = null;
    let bestGrounded = null;
    for (const p of pool) {
      if (placed.has(p)) continue;
      let touches = false;
      for (const c of contactGraph.get(p)) {
        if (placed.has(c)) { touches = true; break; }
      }
      if (touches) {
        if (bestTouching === null || tierCompare(p, bestTouching) < 0) bestTouching = p;
      } else if (bestGrounded === null || tierCompare(p, bestGrounded) < 0) {
        bestGrounded = p;
      }
    }
    return bestTouching || bestGrounded;
  };

  while (result.length < parts.length) {
    let next = pickAttachedFirst(frontier);
    if (next === null) {
      // Nothing is both supported and attached, so SOMETHING has to give — deferring is
      // not an option here, since nothing can become attachable until another piece goes
      // down. Prefer relaxing attachment (place a supported piece) over relaxing support,
      // since landing on air is the more visibly wrong of the two, then fall back to any
      // remaining piece to break a support cycle. Whichever is picked is the lowest by
      // tierCompare, i.e. the most foundation-like choice available.
      //
      // This is the one path that can still place a piece attached to nothing — the very
      // symptom this ordering exists to prevent. It cannot be turned into a refusal:
      // omitting the piece would leave the finished model missing geometry, which is
      // worse. What it can do is stop being silent, so a model whose contacts we cannot
      // resolve is reported rather than quietly animated wrong.
      next = pickFrom(parts.filter((p) => !placed.has(p) && remainingDeps.get(p).size === 0))
        || pickFrom(parts.filter((p) => !placed.has(p)));
      if (next !== null && !attached.has(next)) unattachedPlacements++;
    }
    if (next === null) break; // unreachable while result.length < parts.length, but never loop forever

    result.push(next);
    placed.add(next);
    frontier.delete(next);
    // Anchor the next pick's continuity check on where this one landed.
    if (tierCompare.noteLastPlaced) tierCompare.noteLastPlaced(next);

    // Placing it attaches every neighbour it touches, and clears it as a support.
    contactGraph.get(next).forEach((neighbour) => {
      attached.add(neighbour);
      if (eligible(neighbour)) frontier.add(neighbour);
    });
    dependents.get(next).forEach((dep) => {
      remainingDeps.get(dep).delete(next);
      if (eligible(dep)) frontier.add(dep);
    });
  }
  return { order: result, unattachedPlacements };
}

// Move pieces that would be walled in by the time their turn came.
//
// Measured on the order this produces before repair, counting how many ways in each piece
// still had at the moment it was placed:
//   Turtle      0 of 17 pieces sealed in   -> 0 build-through events
//   dump truck  9 of 48                    -> hundreds
//   Iron Man   17 of 95                    -> hundreds
// A model with nothing sealed in has nothing to clip through, which is about as direct a
// statement of the cause as measurement gets.
//
// The fix has to move a piece EARLIER, because later is what sealed it. So the growth loop is
// left exactly as it was — its height and build-step ordering is well evidenced — and its
// output is repaired: find the pieces with no way in, and slide each one back to the first
// slot where its supports are already down and a way in still exists.
//
// Moving a piece earlier can never break another piece's precedence: its own dependencies are
// satisfied at the slot it moves to, and nobody else's dependency set changes. It can make the
// moved piece an obstacle for something that came after, which is why this re-walks and
// repeats, and why the number of moves is capped.
const REPAIR_MAX_ROUNDS = 3;
const REPAIR_MAX_MOVES_FRACTION = 0.25;
// How far back a piece may be slid, as a fraction of the whole order.
//
// A sealed piece can often be made reachable by sending it right back to the foundations, and
// that is usually the wrong trade: hauling a piece from the two-thirds mark to the third slot
// reorders everything in between, and the order it disturbs is the one carrying the height and
// build-step evidence. Keeping the repair LOCAL fixes the same pieces while leaving the shape
// of the build intact.
//
// Swept, total build-through events over the two Technic models x four layouts, and detached
// placements on the dump truck:
//   no repair    1563   6 detached
//   0.2          1502   5
//   0.35         1583   5
//   0.5          1660   6
//   unlimited    1465   7
// Re-swept after the repair was narrowed to shafts, since the original reason for limiting it
// was the disruption of 361 promotions and that no longer applies. Total over the two Technic
// models, and detached on the dump truck:
//   0.2   1502   5     0.5   1662   6     unlimited   1339   6
// Unlimited wins the total again, on the strength of the scrambler alone (617 -> 353), and
// again loses on the model this was reported against: the dump truck goes 885 -> 986 and picks
// up a detached placement. The pattern is consistent enough to be worth naming — a long
// promotion buys one model a lot and costs another steadily — and until there is a way to tell
// which case is which, the setting that protects the reported model wins.
// Unlimited wins on the total and loses everywhere it matters: it takes the dump truck — the
// model this was reported against — from 135 to 197 on grid and 177 to 234 on random, and puts
// two more pieces in mid-air, all to buy a large improvement on one other model. 0.2 improves
// the total, improves the dump truck on three layouts of four, and is the only setting that
// reduces detached placements.
const REPAIR_MAX_DISTANCE_FRACTION = 0.2;

function repairSealedPlacements(order, { supportGraph, contactGraph, accessAxes, accessStandoff, accessExempt, medianDim, repairable }) {
  let working = order.slice();
  let moved = 0;
  let sealedBefore = null;
  const seen = new Set();
  const maxMoves = Math.max(4, Math.floor(order.length * REPAIR_MAX_MOVES_FRACTION));
  const maxDistance = Math.max(4, Math.floor(order.length * REPAIR_MAX_DISTANCE_FRACTION));

  for (let round = 0; round < REPAIR_MAX_ROUNDS; round++) {
    const slotOf = new Map(working.map((part, i) => [part, i]));
    // The earliest slot each piece could legally occupy: after everything it rests on, and
    // after at least one part it touches, so it never arrives attached to nothing.
    const earliestSlot = new Map();
    working.forEach((part) => {
      let slot = 0;
      supportGraph.get(part).forEach((sup) => {
        const s2 = slotOf.get(sup);
        if (s2 !== undefined) slot = Math.max(slot, s2 + 1);
      });
      let firstContact = Infinity;
      contactGraph.get(part).forEach((c) => {
        const s2 = slotOf.get(c);
        if (s2 !== undefined) firstContact = Math.min(firstContact, s2 + 1);
      });
      if (firstContact !== Infinity) slot = Math.max(slot, firstContact);
      earliestSlot.set(part, slot);
    });

    // Walk the order, building up what is placed, and note who arrives with no way in.
    const index = createPlacedIndex(Math.max(medianDim * 2, 1e-3));
    const sealed = [];
    working.forEach((part) => {
      const box = getRestWorldAABB(part);
      if (!box.isEmpty()) {
        const clear = countClearApproaches(
          box, accessAxes.get(part) || APPROACH_AXES, accessStandoff.get(part) || medianDim,
          index, accessExempt.get(part), seen
        );
        if (clear === 0 && (!repairable || repairable.has(part))) sealed.push(part);
      }
      index.insert(box, part);
    });
    if (sealedBefore === null) sealedBefore = sealed.length;
    if (!sealed.length) break;

    // Re-walk, and for each sealed piece test whether it would have a way in at the earliest
    // slot it is allowed to occupy. Only pieces that would actually be helped are moved.
    const probeIndex = createPlacedIndex(Math.max(medianDim * 2, 1e-3));
    const sealedSet = new Set(sealed);
    const promote = new Map();   // slot -> [parts]
    working.forEach((part, i) => {
      sealed.forEach((cand) => {
        if (promote.has(cand) || earliestSlot.get(cand) !== i) return;
        const box = getRestWorldAABB(cand);
        if (box.isEmpty()) return;
        const clear = countClearApproaches(
          box, accessAxes.get(cand) || APPROACH_AXES, accessStandoff.get(cand) || medianDim,
          probeIndex, accessExempt.get(cand), seen
        );
        if (clear > 0 && (slotOf.get(cand) - i) <= maxDistance) promote.set(cand, i);
      });
      if (!sealedSet.has(part)) probeIndex.insert(getRestWorldAABB(part), part);
    });
    if (!promote.size) break;

    // Rebuild the order with the promoted pieces spliced in at their new slots.
    const promoted = new Set(promote.keys());
    const bySlot = new Map();
    promote.forEach((slot, part) => {
      if (!bySlot.has(slot)) bySlot.set(slot, []);
      bySlot.get(slot).push(part);
      moved++;
      if (moved > maxMoves) promoted.delete(part);
    });
    const build = (allowed) => {
      const out = [];
      working.forEach((part, i) => {
        const arriving = bySlot.get(i);
        if (arriving) arriving.forEach((cand) => { if (allowed.has(cand)) out.push(cand); });
        if (!allowed.has(part)) out.push(part);
      });
      return out;
    };

    // Verify, then keep only the promotions that survive.
    //
    // earliestSlot is worked out for every candidate against the order as it stands at the
    // start of the round, so two promotions can each be individually sound and jointly wrong:
    // one piece moves ahead of the very neighbour the other was counting on being there. Left
    // unchecked that put 30 extra pieces of the Vespa in mid-air, which is a worse defect than
    // the clipping this pass exists to reduce. Rather than serialise the whole round, the
    // result is checked and the offenders dropped.
    let allowed = promoted;
    for (let attempt = 0; attempt < 4 && allowed.size; attempt++) {
      const candidate = build(allowed);
      const slotIn = new Map(candidate.map((part, i) => [part, i]));
      const broken = [];
      allowed.forEach((part) => {
        const own = slotIn.get(part);
        if (own === 0) { broken.push(part); return; }   // nothing can be first but the ground
        let held = false;
        supportGraph.get(part).forEach((sup) => { if (slotIn.get(sup) < own) held = true; });
        if (!held) contactGraph.get(part).forEach((c) => { if (slotIn.get(c) < own) held = true; });
        if (!held) broken.push(part);
      });
      if (!broken.length) break;
      const kept = new Set(allowed);
      broken.forEach((part) => kept.delete(part));
      allowed = kept;
    }
    if (!allowed.size) break;
    moved -= (promoted.size - allowed.size);
    working = build(allowed);
    if (moved > maxMoves) break;
  }

  // Final count, so what is reported is the state actually shipped rather than the intent.
  const index = createPlacedIndex(Math.max(medianDim * 2, 1e-3));
  let sealedAfter = 0;
  working.forEach((part) => {
    const box = getRestWorldAABB(part);
    if (!box.isEmpty()) {
      const clear = countClearApproaches(
        box, accessAxes.get(part) || APPROACH_AXES, accessStandoff.get(part) || medianDim,
        index, accessExempt.get(part), seen
      );
      if (clear === 0 && (!repairable || repairable.has(part))) sealedAfter++;
    }
    index.insert(box, part);
  });

  return { order: working, moved, sealedBefore: sealedBefore || 0, sealedAfter };
}

// Broad-phase: for each part, the short list of OTHER parts close enough to its rest
// position to ever matter for collision-avoidance sampling below. This is still a
// one-time, prepare-time pass (not per-frame), but there's no reason to check every
// part against every other part for models with hundreds/thousands of parts when only
// spatially-close pairs can ever actually collide.
function computeAssemblyNeighbors(entries, partMaxDims, medianDim, arcHeightBase) {
  // Selected by whether a neighbour's box can reach this piece's FLIGHT CORRIDOR, not by how
  // close the two parts end up at rest.
  //
  // The distance filter this replaces compared rest position to rest position — and then
  // pathCost went on to test those same neighbours at their SCATTER boxes, which is somewhere
  // else entirely. On the Vespa the scatter ring sits several times the model's own size from
  // its centre while the neighbour radius was a few median parts, so a piece whose heap
  // position lay squarely across another's corridor was essentially never offered as an
  // obstacle. The pile-contact figures quoted elsewhere in this file were taken over that
  // truncated set.
  //
  // It went unnoticed because the moving part used to be proxied by a sphere of its box's half
  // diagonal, which is far larger than the part; between the two errors the search behaved
  // roughly sensibly. Replacing the sphere with the real box removed the compensation and left
  // the narrow obstacle list exposed — measured, Iron Man neat went from 4 build-through
  // events to 174 — which is what made this worth fixing rather than merely worth noting.
  const corridor = new THREE.Box3();
  const reach = new THREE.Vector3();
  const boxes = entries.map((e, i) => {
    // Everything the piece could occupy under ANY candidate path: it starts in the heap, ends
    // at its rest pose, and may be lifted up to the search's ceiling in between. Padded by the
    // piece's own extent, since the path positions its centre.
    corridor.makeEmpty();
    corridor.expandByPoint(e.restWorldFromPos);
    corridor.expandByPoint(e.restWorldOrigin);
    if (e.restBoxUsable) corridor.union(e.restWorldBox);
    if (e.scatterBoxUsable) corridor.union(e.scatterWorldBox);
    const maxLift = arcHeightBase * (1 + COLLISION_ARC_BUMP_FACTOR * COLLISION_MAX_ITERATIONS);
    // Derived here rather than read off the entry: the approach stage that stores e.standoff
    // runs AFTER this one, so reading it would silently pad the corridor by zero. It is a pure
    // function of values already in hand.
    const standoff = standoffFor(partMaxDims[i], medianDim, arcHeightBase);
    const pad = Math.max(partMaxDims[i], medianDim) + standoff;
    reach.set(pad, pad + maxLift, pad);
    return corridor.clone().expandByVector(reach);
  });

  entries.forEach((e, i) => {
    const mine = boxes[i];
    e.nearby = entries.filter((c, j) => {
      if (j === i) return false;
      if (c.restBoxUsable && mine.intersectsBox(c.restWorldBox)) return true;
      return c.scatterBoxUsable && mine.intersectsBox(c.scatterWorldBox);
    });
  });
}

// --- Insertion / approach direction -------------------------------------------------
// A piece must come in from the side it actually attaches on, not always straight down:
// a brick landing on top of the build descends vertically, one clipped onto the left
// side travels in from the left, and a face detail (an eye, a lamp) comes forward onto
// the face rather than dropping through the head. Two goals turn out to be the same
// test: the direction that looks natural IS the direction that is clear of what's
// already built, because a piece can only travel in along an axis nothing is occupying.
//
// So: score each of the six axes by how much already-placed brick volume a sweep of this
// part along it would run through, and take the clearest. Ties resolve in the listed
// order, so an unobstructed part still defaults to the classic stud-down placement.
const APPROACH_AXES = [
  [0, 1, 0],   // from above — how most bricks genuinely go on
  [0, 0, 1],   // from the front (face details: eyes, lamps, printed tiles)
  [0, 0, -1],  // from the back
  [1, 0, 0],   // from the right
  [-1, 0, 0],  // from the left
  [0, -1, 0],  // from below — last resort, the floor is usually in the way
];
const APPROACH_SWEEP_STEPS = 6;
// A rod is thinner than one stud across in BOTH cross-section axes, and longer than it is
// thick. Absolute LDU rather than a ratio, deliberately — see the classifier note in
// computeApproachDirections for why proportions get a 1x4 brick wrong.
const ROD_MAX_CROSS_SECTION_LDU = 19; // just under the 20 LDU stud pitch
const ROD_ELONGATION_MIN = 1.8;

// The stand-off is how far back along its approach axis a piece starts its final slide
// in. It stays GENEROUS on purpose, and shortening it was measured to be actively
// harmful: with the second control point far out along the axis the curve holds that
// offset until late and then runs in almost straight — for the common top approach, that
// is a crane holding the brick high and lowering it vertically, which is what keeps the
// path clear. Pulling the control point close to the target instead collapses that final
// run, so the curve cuts in diagonally and shallowly and crosses whatever sits between
// (measured: shrinking it to part-scale took the 1057-part Vespa from 2185 pass-through
// events to 13215). What makes a long corridor safe is verifying it — see
// computeApproachDirections, which sweeps the full stand-off distance, so an axis whose
// corridor is occupied loses to one that is clear rather than being taken on faith.
const APPROACH_STANDOFF_MIN_FACTOR = 2;
const APPROACH_STANDOFF_MAX_FACTOR = 1.2;

// A SHORT run-in for axial insertions was tried here and measured slightly worse (scrambler
// grid 237 -> 248, dump truck 135 -> 168), so it is not used. Kept written down because the
// reasoning is sound and only the outcome is not: the general stand-off is long in order to
// make the final approach straight, an axial insertion is already exactly straight, and the
// long corridor costs a shaft three times its own length of travel through whatever the model
// has along that line. That should have paid and did not, which says the corridor length is
// not what those events are about.
//
// UNUSED — kept for the note above.
//
// The general stand-off is deliberately generous, and the note above records why: with the
// arrival control point far out, the curve holds its offset until late and then runs almost
// straight in, which is what keeps a top-down approach clear. Shortening it globally made the
// Vespa far worse.
//
// None of that reasoning applies to a shaft going into a bore. The long corridor buys a
// straight final approach, and an axial insertion is already exactly straight — its direction
// is the bore, not a compromise. What the long corridor costs, though, is real: an axle with
// the general stand-off starts its run three times its own length back and travels that whole
// distance in a straight line through whatever the model has along that line. On the Technic
// models that is most of the build. A hand inserting an axle starts just outside the hole.
const AXIAL_STANDOFF_FACTOR = 1.35;

function axialStandoffForUnused(partMaxDim, medianDim) {
  return Math.max(partMaxDim * AXIAL_STANDOFF_FACTOR, medianDim * 0.75);
}

function standoffFor(partMaxDim, medianDim, arcHeightBase) {
  return THREE.MathUtils.clamp(
    partMaxDim * 3,
    medianDim * APPROACH_STANDOFF_MIN_FACTOR,
    Math.max(arcHeightBase * APPROACH_STANDOFF_MAX_FACTOR, medianDim * APPROACH_STANDOFF_MIN_FACTOR)
  );
}

// Overlap volume of `a` (shifted by off*) against `b`. Returns 0 as soon as any axis
// separates, so the common non-overlapping case costs one or two comparisons.
function shiftedBoxOverlapVolume(a, b, offX, offY, offZ) {
  const ox = Math.min(a.max.x + offX, b.max.x) - Math.max(a.min.x + offX, b.min.x);
  if (ox <= 0) return 0;
  const oy = Math.min(a.max.y + offY, b.max.y) - Math.max(a.min.y + offY, b.min.y);
  if (oy <= 0) return 0;
  const oz = Math.min(a.max.z + offZ, b.max.z) - Math.max(a.min.z + offZ, b.min.z);
  if (oz <= 0) return 0;
  return ox * oy * oz;
}

/** Sumbu putar sebuah roda dari ukuran kotaknya: sumbu yang kedua ukuran tegak lurusnya paling mirip (lihat collectDriveWheels). */
let hingeIds = null;
function isHingePart(part) {
  if (!hingeIds || (!hingeIds.size && PARTS_CATALOG.length)) {     // katalog belum termuat saat dipanggil pertama: jangan simpan set kosong
    hingeIds = new Set();
    PARTS_CATALOG.forEach((en) => { if (en && en.id && /\bhinge\b/i.test(en.desc || '') && !/click/i.test(en.desc)) hingeIds.add(en.id.toLowerCase()); });
  }
  const name = (part.userData && part.userData.fileName) || part.name || '';
  return hingeIds.has(name.toLowerCase());
}

function wheelRoundAxisVector(dims) {
  let best = -1;
  let bestRound = Infinity;
  for (let i = 0; i < 3; i++) {
    const a = dims[(i + 1) % 3];
    const b = dims[(i + 2) % 3];
    const r = Math.abs(a - b) / Math.max(a, b, 1e-6);
    if (r < bestRound) { bestRound = r; best = i; }
  }
  if (best < 0 || bestRound > 0.15) return null;
  return new THREE.Vector3(best === 0 ? 1 : 0, best === 1 ? 1 : 0, best === 2 ? 1 : 0);
}

// Scores all six axes and keeps them RANKED, cheapest-obstruction first, rather than
// only the winner: if the best axis still turns out to collide once the whole flight is
// sampled, collision avoidance needs a real alternative to fall back to (see
// precomputeCollisionAvoidance). Crucially the sweep runs out to the SAME distance the
// piece will actually travel on its final slide — testing a shorter reach than the path
// covers is how a corridor could be declared clear and still pass through something.
function computeApproachDirections(entries, { perPartDuration, groundY, medianDim, partMaxDims, arcHeightBase }) {
  const partDurationOf = (e) => perPartDuration * (e.durationScale || 1);
  const size = new THREE.Vector3();

  // Sumbu roda per keping. Ban jelas sumbunya (kotaknya pipih), tetapi velg kecil bisa berkotak hampir kubus sehingga
  // sumbunya tidak bisa dibaca dari ukuran; velg seperti itu memakai sumbu roda lain yang jelas dan saling bersentuhan
  // dengannya (ban yang membungkusnya).
  const wheelAxisByEntry = new Map();
  const wheelEntries = entries.filter((e) => e.restWorldBox && !e.restWorldBox.isEmpty() && isWheelPart(e.part));
  wheelEntries.forEach((e) => {
    const sz = e.restWorldBox.getSize(new THREE.Vector3());
    const dm = [sz.x, sz.y, sz.z];
    const v = wheelRoundAxisVector(dm);
    if (!v) return;
    const i = v.x ? 0 : (v.y ? 1 : 2);
    const perp = Math.max(dm[(i + 1) % 3], dm[(i + 2) % 3]);
    if (Math.abs(dm[i] - perp) / Math.max(perp, 1e-6) > 0.1) wheelAxisByEntry.set(e, v);
  });
  const knownWheels = [...wheelAxisByEntry.entries()];
  wheelEntries.forEach((e) => {
    if (wheelAxisByEntry.has(e)) return;
    const hit = knownWheels.find(([o]) => o.restWorldBox.intersectsBox(e.restWorldBox));
    if (hit) wheelAxisByEntry.set(e, hit[1]);
  });

  entries.forEach((e, i) => {
    e.approachRanking = APPROACH_AXES.slice();
    e.approachAxis = APPROACH_AXES[0];
    e.standoff = standoffFor(partMaxDims[i], medianDim, arcHeightBase);
    const box = e.restWorldBox;
    if (!box || box.isEmpty()) return;
    box.getSize(size);
    const footprintArea = Math.max(size.x * size.z, 1e-6);

    // Both kinds of solid neighbour count, at the two DIFFERENT places they occupy:
    // one already built sits at its rest pose, one still awaiting its turn is lying in the
    // parts pile. Scoring only the built ones left the stand-off corridor free to point
    // straight into the heap — and it does: with the stand-off reaching up to 1.2x the arc
    // height it can land inside the surrounding pile ring, which is why ground-truth
    // measurement put nearly every pile contact at ~81% of the flight, on the final run-in,
    // rather than at take-off (11 real contacts on Iron Man, 8 on the Vespa).
    const obstacles = [];
    (e.nearby || []).forEach((c) => {
      if (c.delay + partDurationOf(c) <= e.delay) obstacles.push({ c, box: c.restWorldBox });
      else if (c.delay > e.delay) obstacles.push({ c, box: c.scatterWorldBox });
    });

    // A rod goes in END-FIRST, and that is geometry, not preference: an axle enters a hole
    // along the axle. Judging it only by which side looks least obstructed got this badly
    // wrong on Technic, where an axle's target sits inside a beam's bounding box so EVERY
    // direction scores as blocked and the pick is effectively arbitrary — measured on the
    // 3057 scrambler, 13 of 19 rod-like pieces were being brought in at right angles to
    // their own length, one of them a 10:1 axle entering sideways, which cannot happen with
    // real parts.
    //
    // Spotting a rod by PROPORTION does not work, and the near-miss is dangerous rather
    // than merely imprecise. Elongation alone catches a 1x8 plate, which goes on from
    // above. Adding "near-square cross-section" fixes the plate but then catches a 1x4
    // BRICK — 80 x 24 x 20, elongation 3.3, cross-section ratio 1.2 — and forcing that in
    // sideways would be badly wrong. It only escaped notice because the models checked
    // happened not to contain one.
    //
    // What actually separates them is absolute size: an axle or pin is THIN, under a stud
    // across, while the smallest brick is a stud wide and a brick tall. LDraw is a fixed
    // unit system — a stud pitch is always 20 LDU, a brick 24 tall — so a threshold in LDU
    // is meaningful here in a way a ratio is not. Validated across four models: 12 of 43 on
    // the Technic scrambler (its axles and pins, including the 40x17x17 pins that a 2.5
    // elongation cut-off missed), 19 of 1057 on the Vespa (all bars and axles), and 0 of 17
    // and 0 of 95 on the two stud-on-stud models.
    const dims = [size.x, size.y, size.z];
    const sorted = [...dims].sort((a, b) => b - a);
    const isRod = sorted[1] <= ROD_MAX_CROSS_SECTION_LDU
      && sorted[2] <= ROD_MAX_CROSS_SECTION_LDU
      && sorted[0] / Math.max(sorted[1], 1e-6) >= ROD_ELONGATION_MIN;
    const longAxisIndex = dims.indexOf(sorted[0]);

    // Where the join is actually known, it decides. The rod classifier above exists because
    // the direction had to be INFERRED from the part's proportions, and it was validated
    // across four models precisely because inference is all there was; a known mating axis is
    // the thing that inference was approximating, so it supersedes it — and the two are
    // cross-checked below rather than one silently overriding the other.
    //
    // The rod filter must not run in that case: it selects from the six cardinal axes only
    // (APPROACH_AXES.filter on a component), so it would discard a true axis that is not
    // cardinal — a hinge mating at 45 degrees, for instance. applyApproach already accepts an
    // arbitrary direction, so nothing else in the path needs the axis to be cardinal.
    const trueAxis = e.connectionAxis;
    let axesToScore;
    let preferredAxes = null;
    // Ban dan velg (bagian berkategori roda yang bulat) dimasukkan SEARAH POROSNYA, dari samping: ban direnggangkan melewati
    // tepi velg, tidak dijatuhkan dari atas. Ban tidak punya sambungan stud/as sendiri, jadi tanpa ini arahnya hanya
    // ditentukan oleh sisi yang paling lapang, biasanya atas. As yang diketahui dari graf sambungan (velg pada as) tetap
    // dipakai oleh cabang di bawah.
    const wheelDir = wheelAxisByEntry.get(e) || (isWheelPart(e.part) ? wheelRoundAxisVector(dims) : null);
    // Engsel (hinge plate/brick): jari-jari dua sisinya saling mengait dan didorong searah sumbu engsel, bukan dijatuhkan dari
    // atas. Datanya tidak ada di graf sambungan, jadi sumbunya dibaca dari letak pasangannya yang sudah terpasang: sumbu engsel
    // adalah sumbu mendatar yang tegak lurus pada arah dari satu sisi engsel ke sisi lainnya.
    let hingeDir = null;
    let hingePartner = null;
    if (!wheelDir && isHingePart(e.part) && !(trueAxis && e.connectionAxial && axialInsertionLock)) {
      const here = box.getCenter(new THREE.Vector3());
      for (const c of (e.nearby || [])) {
        if (!isHingePart(c.part) || !(c.delay < e.delay) || !c.restWorldBox || c.restWorldBox.isEmpty()) continue;
        if (!c.restWorldBox.clone().expandByScalar(2).intersectsBox(box)) continue;
        const d = c.restWorldBox.getCenter(new THREE.Vector3()).sub(here);
        const horiz = Math.max(Math.abs(d.x), Math.abs(d.z));
        if (horiz < Math.abs(d.y) * 0.5 || horiz < 1e-3) continue;
        hingePartner = c;
        hingeDir = Math.abs(d.x) >= Math.abs(d.z) ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
        break;
      }
    }
    if (hingeDir) {
      // Jari-jari yang mengait memang saling tumpang di posisi akhir: itu sambungan, bukan tembus.
      if (hingePartner) { if (e.mates) e.mates.add(hingePartner.part); if (e.mateEntries) e.mateEntries.add(hingePartner); }
      preferredAxes = [[hingeDir.x, hingeDir.y, hingeDir.z], [-hingeDir.x, -hingeDir.y, -hingeDir.z]];
      axesToScore = [...preferredAxes, ...APPROACH_AXES.filter((a) => !preferredAxes.some((w) => w[0] === a[0] && w[1] === a[1] && w[2] === a[2]))];
    } else if (wheelDir && !(trueAxis && e.connectionAxial && axialInsertionLock)) {
      // Dua arah sepanjang poros didahulukan; arah lain tetap tersedia di belakangnya sebagai cadangan bila sisi samping
      // terhalang (mis. velg di dalam fender), karena memaksakan jalur samping lewat badan lebih buruk daripada datang dari atas.
      preferredAxes = [[wheelDir.x, wheelDir.y, wheelDir.z], [-wheelDir.x, -wheelDir.y, -wheelDir.z]];
      axesToScore = [...preferredAxes, ...APPROACH_AXES.filter((a) => !preferredAxes.some((w) => w[0] === a[0] && w[1] === a[1] && w[2] === a[2]))];
    } else if (trueAxis) {
      // The true axis is offered as an ADDITIONAL candidate, listed first so it wins ties.
      // Every cardinal axis stays available behind it, ordered by how closely it agrees with
      // the true one.
      //
      // Discarding the cardinals that point away from the mating direction was tried, on the
      // reasoning that a piece has to travel in along its join rather than out of it. It is
      // the single most damaging thing measured in this whole effort: build-through events
      // went up by roughly 250 on the Vespa and 70-110 on every other stud model, because
      // removing half the fallbacks removes precisely the ones that are still CLEAR when the
      // mating side is enclosed. Between arriving from a side that reads slightly wrong and
      // being driven through the finished model, the first is plainly the better failure.
      const aligned = APPROACH_AXES
        .map((axis) => ({ axis, dot: axis[0] * trueAxis.x + axis[1] * trueAxis.y + axis[2] * trueAxis.z }))
        .sort((x, y) => y.dot - x.dot)
        .map((c) => c.axis);
      // 'cardinal' snaps the mating direction to the nearest of the six instead of using it
      // as given. Kept switchable because an off-axis run-in is a plausible suspect whenever
      // the exact direction measures worse: a stand-off placed diagonally makes the final
      // slide diagonal too, and this file already records that a shallow diagonal approach is
      // what clips most.
      if (e.connectionAxial && axialInsertionLock) {
        // A shaft goes in along its bore, and that is geometry rather than preference. Every
        // other direction is not a worse way in, it is an impossible one — no amount of clear
        // space to the side lets an axle enter a beam sideways.
        //
        // The dimensional rod classifier below used to enforce this and was switched off for
        // parts with a known mating axis, on the reasoning that a real axis supersedes an
        // inferred one. That was half right: the axis it supplies is better, but dropping the
        // RESTRICTION with it let the six cardinals back into the ranking, where they promptly
        // won — an axle's target sits inside the beam's bounding box, so every direction
        // scores as blocked and the ordering falls through to the listed one. Measured on the
        // 3057 dump truck, 9 of 20 shaft-like pieces were arriving at right angles to their
        // own length, which is the "part passes through instead of inserting" this is meant to
        // prevent.
        const primary = connectionAxisMode === 'cardinal'
          ? aligned[0]
          : [trueAxis.x, trueAxis.y, trueAxis.z];
        // Both ends of the bore: if one is capped or obstructed the other may still be open.
        axesToScore = [primary, [-primary[0], -primary[1], -primary[2]]];
      } else {
        axesToScore = connectionAxisMode === 'cardinal'
          ? aligned
          : [[trueAxis.x, trueAxis.y, trueAxis.z], ...aligned];
      }
    } else if (isRod) {
      axesToScore = APPROACH_AXES.filter((axis) => axis[longAxisIndex] !== 0);
    } else {
      axesToScore = APPROACH_AXES;
    }

    // Free cross-check: where both the mating axis and the rod classifier have an opinion,
    // they should agree, because an axle's connection axis IS its long axis. A disagreement
    // means one of them is wrong about a part, and it costs nothing to notice.
    if (trueAxis && isRod) {
      const longAxis = [0, 0, 0];
      longAxis[longAxisIndex] = 1;
      const agree = Math.abs(longAxis[0] * trueAxis.x + longAxis[1] * trueAxis.y + longAxis[2] * trueAxis.z);
      if (agree < 0.9) {
        rodAxisDisagreements.push({
          part: e.part.name || e.part.uuid,
          connectionAxis: trueAxis.toArray().map((v) => +v.toFixed(3)),
          longAxisIndex,
          agreement: +agree.toFixed(3),
        });
      }
    }

    const scored = axesToScore.map((axis, rank) => {
      let blocked = 0;
      for (let s = 1; s <= APPROACH_SWEEP_STEPS; s++) {
        const d = e.standoff * (s / APPROACH_SWEEP_STEPS);
        const offX = axis[0] * d, offY = axis[1] * d, offZ = axis[2] * d;
        for (const o of obstacles) {
          if (o.box && !o.box.isEmpty()) blocked += shiftedBoxOverlapVolume(box, o.box, offX, offY, offZ);
        }
        // The floor counts as an obstruction too, so "comes up from underneath" is only
        // chosen where there is genuinely room underneath — otherwise a part attached on
        // its underside would try to travel up through the ground plane.
        const sunk = groundY - (box.min.y + offY);
        if (sunk > 0) blocked += footprintArea * sunk;
      }
      return { axis, blocked, rank };
    });

    // Stable by the listed order, so an unobstructed piece still defaults to top-down — and,
    // where a mating axis is known, to that axis, since it is listed first.
    //
    // The known axis is a PRIOR, not an override: it wins ties, and it loses to an axis whose
    // corridor is measurably clearer. Pinning it ahead of the score was tried and is much
    // worse — build-through events roughly doubled on the Vespa (grid 284 -> 556, circle
    // 440 -> 634) and rose on every model except the Turtle. The reason is the one already
    // written at the top of this section: a piece can only travel in along an axis nothing is
    // occupying, so when the true mating side is enclosed by what is already built, insisting
    // on it drives the piece straight through that geometry. Being the correct direction in
    // principle does not make it a passable one at the moment the piece flies.
    //
    // What the prior does buy is the case the six cardinal guesses could not express at all:
    // a non-cardinal join (measured, 7 of 20 axis-bearing pieces on the Technic scrambler)
    // now has its real direction available as a candidate rather than being approximated by
    // whichever axis happened to score best.
    scored.sort((a, b) => (a.blocked - b.blocked) || (a.rank - b.rank));
    if (preferredAxes) {
      const isPref = (sc) => preferredAxes.some((w) => w[0] === sc.axis[0] && w[1] === sc.axis[1] && w[2] === sc.axis[2]);
      scored.sort((a, b) => (isPref(b) ? 1 : 0) - (isPref(a) ? 1 : 0));   // stabil: urutan di dalam tiap kelompok tetap
    }
    // For a rod the ranking holds ONLY the two end-on directions — no sideways fallback.
    // Leaving them on the end as a last resort did not work: collision avoidance tries the
    // top three ranked axes, so it could reach past both end-on options and pick a
    // perpendicular one anyway, which is what kept happening (a 6:1 axle with a perfectly
    // square cross-section still entering from above). Sideways is not a worse way in for a
    // rod, it is an impossible one; if neither end works the search shortens the run-in
    // instead, which is a compromise that at least stays physical.
    e.approachRanking = scored.map((s) => s.axis);
    e.approachAxis = e.approachRanking[0];
  });
}

// Flight path as a cubic Bezier. The point of a cubic (rather than the previous straight
// lerp plus a sine hump) is its second control point: placing that on the approach axis,
// standing off from the final position, makes the curve's arrival tangent EXACTLY the
// approach direction — the piece provably slides in along its connection axis and snaps,
// instead of merely ending up in the right spot from whatever direction. The first
// control point lifts the piece out of the parts pile so it clears what's already built.
//
// Endpoints are untouched (P0 = scatter pose, P3 = rest pose), so start/landing timing
// and the ground-clamped scatter layout carry over unchanged. With lift = 0 and the
// approach axis pointing straight up — which is what Rain gets, since its parts already
// start directly above their target — every control point lies on the line between the
// endpoints, so the curve degenerates to exactly the straight vertical drop it was.
function buildFlightPaths(entries, { arcHeightBase, useArc }) {
  entries.forEach((e) => {
    // A piece that starts exactly where it ends — Instant Snap's whole layout is built this
    // way — has nothing to travel, so it gets no standoff run-in either. Without this, the
    // curve still bulged out to the full standoff distance and back even though start and end
    // coincide: found via the path-fidelity gate, which reported a piece 71 LDU from where the
    // search's own curve said it should be — the runtime was correctly teleporting straight to
    // toPos (Instant Snap never evaluates this curve at all), while the curve computed here
    // detoured out to the approach axis's standoff point for no reason anything ever looked at.
    // Purely geometric rather than checking for the Instant Snap style by name, so it applies
    // correctly to any entry with zero displacement, whatever produced it.
    const noTravel = e.fromPos.distanceToSquared(e.toPos) < 1e-6;
    e.liftHeight = useArc ? arcHeightBase : 0;
    applyApproach(e, e.approachAxis || APPROACH_AXES[0], noTravel ? 0 : e.standoff);
    applyFlightLift(e);
  });
}

// Second control point: the stand-off on the approach axis. Re-runnable, because
// collision avoidance may swap the axis or shorten the stand-off.
function applyApproach(e, axis, standoff) {
  e.approachAxis = axis;
  e.standoff = standoff;
  // Written into vectors the entry already owns. These run once per candidate path per
  // piece, so cloning here meant tens of thousands of throwaway vectors per prepare.
  if (!e.approachWorld) {
    e.approachWorld = new THREE.Vector3();
    e.approachLocal = new THREE.Vector3();
    e.ctrl2 = new THREE.Vector3();
    e.ctrl2World = new THREE.Vector3();
  }
  e.approachWorld.set(axis[0], axis[1], axis[2]);
  e.approachLocal.set(axis[0], axis[1], axis[2]).transformDirection(e.invParent).normalize();
  e.ctrl2.copy(e.toPos).addScaledVector(e.approachLocal, standoff);
  e.ctrl2World.copy(e.restWorldOrigin).addScaledVector(e.approachWorld, standoff);
  // Jalur akhir LURUS murni sepanjang arah bebas hasil pembongkaran terbalik: ruas itu terbukti bebas pada keping yang
  // sudah terpasang, sedangkan kurva Bezier hanya mendekati arahnya. Kurva berakhir di Q, sisanya garis lurus ke tempat.
  const leg = (e.disasmDir && !e.disasmStuck) ? Math.min(e.disasmLeg || 0, standoff * 0.6) : 0;
  const along = leg > 0 && (axis[0] * e.disasmDir.x + axis[1] * e.disasmDir.y + axis[2] * e.disasmDir.z) > 0.999;
  e.legLen = along ? leg : 0;
  if (e.legLen > 0) {
    if (!e.legQ) { e.legQ = new THREE.Vector3(); e.legQWorld = new THREE.Vector3(); }
    e.legQ.copy(e.toPos).addScaledVector(e.approachLocal, e.legLen);
    e.legQWorld.copy(e.restWorldOrigin).addScaledVector(e.approachWorld, e.legLen);
  }
}
const PATH_LEG_SPLIT = 0.85;   // bagian parameter jalur untuk kurva; sisanya ruas lurus terakhir

// First control point: one third along the straight run (the control point that would
// reproduce plain linear motion) plus a vertical lift. Split out because collision
// avoidance re-runs it when it needs a higher clearance.
// How far toward the target the first control point sits. 1/3 is the value that makes the
// cubic reproduce plain linear motion, and it stays because nothing measurably beats it.
//
// Pulling it in so the piece leaves the pile almost straight up was tried twice. The first
// attempt was judged on AABB "pass-through excess" (67.5k -> 95.1k against a claimed pile
// gain of 17 -> 4) — both figures came from the bounding-box metric that was later shown to
// over-report badly, so that verdict was worthless in both directions; the layout it cited
// now measures 0 pile contacts at this very value.
//
// Re-run against per-part geometry ground truth (Iron Man, 95/95 parts examined, build and
// pile counted separately, four scatter layouts):
//   1/3  -> circle 0/0   grid 5/7   neat 1/10
//   0.20 -> circle 0/0   grid 5/5   neat 2/12
//   0.12 -> circle 0/0   grid 5/5   neat 2/9
//   0.06 -> circle 0/0   grid 5/4   neat 2/10
// (the random layout is excluded: it re-rolls positions per prepare, and repeat runs gave
// 80/86/95, so it cannot separate a real change from its own noise)
//
// So a steeper departure trades a little grid pile contact for a little more neat build
// contact, and the smoothness metric does not move (max lift jump 0.42 at every value).
// No candidate dominates, so the neutral value stays — this time on evidence that holds.
const DEPARTURE_LATERAL_FRACTION = 1 / 3;

function applyFlightLift(e) {
  if (!e.ctrl1) {
    e.ctrl1 = new THREE.Vector3();
    e.ctrl1World = new THREE.Vector3();
  }
  e.ctrl1.copy(e.fromPos).lerp(e.toPos, DEPARTURE_LATERAL_FRACTION).addScaledVector(e.localUp, e.liftHeight);
  e.ctrl1World.copy(e.restWorldFromPos).lerp(e.restWorldOrigin, DEPARTURE_LATERAL_FRACTION);
  e.ctrl1World.y += e.liftHeight;
}

// A cubic Bezier is NOT traversed at an even pace when its parameter advances evenly: the
// speed at each end is proportional to how far that end's control point sits, so with a
// far-out arrival control point the piece crawls through the middle of its flight and then
// rushes the last stretch. Measured on Iron Man, peak speed along a path reached 1.87x the
// average (worst 2.71x), which is felt as the motion stuttering even once every piece uses
// a similar clearance height.
//
// Fixing it needs no change to the path itself — only to how the parameter is stepped. A
// small table of cumulative arc length lets progress be mapped to the parameter that has
// covered that fraction of the DISTANCE, so the piece moves at an even pace along exactly
// the same curve. Geometry untouched means the collision results are untouched too; this is
// purely a pacing fix, unlike every other smoothness lever here, which traded against
// clipping.
const ARC_TABLE_SEGMENTS = 24;
const arcSampleA = new THREE.Vector3();
const arcSampleB = new THREE.Vector3();

function buildArcLengthTable(e, presnapScale = 0) {
  if (!e.ctrl1) { e.arcTable = null; e.presnapDistFraction = 0; return; }
  // Reused rather than reallocated: collision avoidance rebuilds this for every candidate
  // path it tries, and a fresh array each time is pure garbage — profiling attributed most
  // of a 28s prepare on the Vespa to GC and native work rather than to any algorithm.
  const table = (e.arcTable && e.arcTable.length === ARC_TABLE_SEGMENTS + 1)
    ? e.arcTable
    : new Float32Array(ARC_TABLE_SEGMENTS + 1);
  table[0] = 0;
  evaluatePath(arcSampleA, e, 0, false);
  let total = 0;
  for (let i = 1; i <= ARC_TABLE_SEGMENTS; i++) {
    evaluatePath(arcSampleB, e, i / ARC_TABLE_SEGMENTS, false);
    total += arcSampleA.distanceTo(arcSampleB);
    table[i] = total;
    arcSampleA.copy(arcSampleB);
  }
  if (total <= 1e-6) { e.arcTable = null; e.presnapDistFraction = 0; return; } // degenerate

  // The press band, in fractions of THIS path's own length. Derived here, with the total arc
  // length that was already being computed and thrown away, because this is the single place
  // both the runtime and the collision search reach it through: the search rebuilds the table
  // for every candidate path it tries, so the pacing parameters are re-derived alongside the
  // shape they belong to and the two cannot drift apart.
  if (presnapScale > 0) {
    const sPre = THREE.MathUtils.clamp(
      (PRESNAP_DISTANCE_LDU * presnapScale) / total,
      PRESNAP_MIN_FRACTION,
      PRESNAP_MAX_FRACTION
    );
    const tPre = PRESNAP_TIME_GAIN * sPre;
    e.presnapDistFraction = sPre;
    e.presnapTimeFraction = tPre;
    e.presnapSlopeA = PRESNAP_HANDOFF_RATIO * (sPre / tPre) * (1 - tPre) / (1 - sPre);
  } else {
    e.presnapDistFraction = 0;
  }
  e.arcLength = total;

  for (let i = 1; i <= ARC_TABLE_SEGMENTS; i++) table[i] /= total;
  e.arcTable = table;
}

// Maps eased progress (a fraction of the DISTANCE to cover) to the curve parameter that
// has covered it. Endpoints map exactly to 0 and 1, so start pose, landing and snap timing
// are all unchanged.
function arcProgressToParam(e, s) {
  const table = e.arcTable;
  if (!table) return s;
  if (s <= 0) return 0;
  if (s >= 1) return 1;
  let lo = 0;
  let hi = ARC_TABLE_SEGMENTS;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (table[mid] <= s) lo = mid; else hi = mid;
  }
  const span = table[hi] - table[lo];
  const frac = span > 1e-9 ? (s - table[lo]) / span : 0;
  return (lo + frac) / ARC_TABLE_SEGMENTS;
}

// The "Melayang" bob, as a signed distance along world up. Shared, for the same reason
// flightProgressOf is: this is laid on top of the path at runtime, and the collision search
// was blind to it — measured up to 39 LDU, about two studs, of displacement the search never
// saw, so for this flight style it was scoring a path the piece does not fly. Returns 0 for
// every other style, so nothing else is affected.
//
// Amplitude is a fraction of the piece's own clearance height, under a sin(pi*s) envelope
// that is exactly zero at both ends, so it never disturbs the scatter pose or the landing.
function flightBobOffset(e, eased, flightStyle, arcHeight) {
  if (flightStyle !== 'float' || eased <= 0 || eased >= 1) return 0;
  // Squared, so the envelope has zero VALUE and zero SLOPE at both ends. A plain sine is zero
  // at eased = 1 but its derivative there is -pi, so the bob still contributed a downward
  // velocity exactly at the click. That was masked while the base motion was fast at the end;
  // with the pre-snap press arriving at zero speed, the leftover bob velocity becomes the
  // dominant motion in the final frames and reads as a twitch.
  const envelope = Math.sin(Math.PI * eased) ** 2;
  const amplitude = (e.liftHeight !== undefined ? e.liftHeight : arcHeight) * 0.18;
  return Math.sin(eased * Math.PI * FLOAT_BOB_CYCLES) * amplitude * envelope;
}

// --- Pre-snap: the last stretch is a press, not a glide ------------------------------
// A part should arrive fast, decelerate, then push the final stud of travel home slowly. The
// whole profile is one time -> distance curve, so the four phases are thresholds on a single
// monotone function rather than four spliced pieces.
//
// ABSOLUTE LDU, not a fraction of the part or the flight, for the same reason
// ROD_MAX_CROSS_SECTION_LDU is absolute: LDraw is a fixed unit system, and "the last stud of
// travel" is a physically meaningful press distance for a 1x1 tile and a 32x32 baseplate
// alike. The stand-off already scales with part size, so making the press scale too would
// count it twice — and a baseplate pressing over 60 LDU reads as sliding, not clicking.
// OFF by default, on measurement, and this is a genuine trade rather than a defect in the
// profile — the curve is exactly as designed (press speed 0.40x average, peak 1.58x against a
// predicted 1.59, C1 at the seam, and prepare and runtime agree to 0.0 LDU).
//
// It costs clipping. Against the same code with it off, build-through events per configuration:
//   Iron Man   -5  -6  -2  -50   (better on all four)
//   Turtle      0   0   0    0
//   Gorilla   +45 +22   0    0
//   Vespa     +31 +28  +20  -65
//   scrambler  +3 +18  +68  +28
// The mechanism is that stretching the last slice of distance over a much longer slice of time
// leaves the fast middle of the flight — exactly where a piece crosses over the build — covered
// by fewer, further-apart samples. Sampling the search uniformly in DISTANCE instead of time
// was tried and recovered part of it on the Gorilla but not on the scrambler, so the shortfall
// is not only a sampling artefact.
//
// The brief for this work put physical correctness above polish in as many words: a simple
// animation that is physically right beats a cinematic one that still passes through geometry.
// So the press waits until the search can pay for it, and the mechanism stays here, verified,
// behind this switch.
let presnapEnabled = false;

const PRESNAP_DISTANCE_LDU = 20;   // one stud pitch
const PRESNAP_MIN_FRACTION = 0.08; // a very long flight still gets a readable press
const PRESNAP_MAX_FRACTION = 0.18; // a very short flight must not become all press
const PRESNAP_TIME_GAIN = 2.5;     // that last slice of DISTANCE takes 2.5x as long
const PRESNAP_HANDOFF_RATIO = 1.6; // speed entering the press, over the press average

// THE time -> distance-fraction mapping. Every consumer goes through here: the runtime that
// poses the part, the collision search that scores candidate paths, and the fidelity probe
// that checks the two agree.
//
// It has one job today — apply the build style's easing — and could just as well be inlined.
// It is a named function because the alternative has already been a bug in this file: the
// note on pathCost records that sampling the curve at the eased value directly, rather than
// through the arc-length mapping the runtime used, walked a different set of points along
// the very same curve, so the search was checking positions the piece never occupies. One
// function that both sides call makes that class of drift impossible rather than unlikely.
function flightProgressOf(e, t, easeFn) {
  const sPre = e.presnapDistFraction;
  if (!(sPre > 0)) return easeFn(t);   // rain, a degenerate path, or not yet prepared

  // Two segments joined with matching slope. The first accelerates from rest and hands over
  // at a known speed; the second decays to rest at the click.
  //
  //   A(x; m) = x^2 ((3-m) + (m-2)x)   A(0)=0 A(1)=1 A'(0)=0 A'(1)=m
  //   B(x; q) = 1 - (1-x)^q            B(0)=0 B(1)=1 B'(0)=q B'(1)=0
  //
  // with m chosen so the two slopes agree at the seam: the left slope is (sA/tA)*m and the
  // right is (sPre/tPre)*q, so m = q*(sPre/tPre)*tA/sA makes them equal. C1 matters — a break
  // in speed reads as a stutter, and it would show up as a spike in the audit's acceleration
  // figure rather than as anything visible in a still.
  //
  // Worth noting A is a strict generalisation of what was here before: at m = 0 it is exactly
  // 3x^2 - 2x^3, the smoothstep this replaced.
  const tPre = e.presnapTimeFraction;
  const tA = 1 - tPre;
  const sA = 1 - sPre;
  if (t <= tA) {
    const x = t / tA;
    const m = e.presnapSlopeA;
    return sA * x * x * ((3 - m) + (m - 2) * x);
  }
  const x = (t - tA) / tPre;
  return sA + sPre * (1 - Math.pow(1 - x, PRESNAP_HANDOFF_RATIO));
}

// Time at which the piece has covered `target` of its flight DISTANCE — the inverse of
// flightProgressOf. Bisection rather than algebra because the forward map is piecewise and
// composes with whichever easing the build style supplies; all of them are monotone, which is
// all bisection needs. 24 halvings resolve it to about 1e-7 of the flight.
//
// This exists so the collision search can space its samples evenly along the PATH instead of
// evenly along the clock. Those were the same thing while pacing was a plain smoothstep. They
// stopped being the same thing once the pre-snap press stretched the last stretch of distance
// over a much longer stretch of time: with samples uniform in time, the fast middle of the
// flight — which is exactly where a piece crosses over the build — got sampled at coarser and
// coarser distance intervals, and the search stopped seeing collisions there. Measured, that
// cost 20-68 extra build-through events per configuration on the larger models.
function flightTimeForProgress(e, target, easeFn) {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (flightProgressOf(e, mid, easeFn) < target) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

// --- Carrying a piece over, rather than cutting the corner ----------------------------
// A single cubic blends "rise out of the heap" and "slide in along the join" into one curve,
// and a curve that has to do both cuts the corner between them. For a piece landing on top
// that is harmless: the corner it cuts is empty air. For a piece joining from the side it is
// not — the curve leans in early and crosses whatever sits beside the target, which is where
// the deep penetrations come from (measured up to 118 LDU on the Vespa, i.e. six studs of
// solid brick).
//
// A person carries the piece up, over, down beside where it goes, and only then moves it in.
// That is three phases and one cubic cannot express it. So when nothing else works, the path
// gets a waypoint directly above its stand-off point and becomes two cubics: up and over to
// the waypoint, then down and in. The second segment still arrives exactly along the approach
// axis, so everything the stand-off buys is preserved.
//
// The tangents are made continuous at the waypoint by reflecting the control points about it,
// so there is no visible corner despite the path being in two pieces.
function applyDetour(e, heightAboveStandoff) {
  if (!e.detourWorld) {
    e.detour = new THREE.Vector3();
    e.detourWorld = new THREE.Vector3();
    e.dA1 = new THREE.Vector3(); e.dA2 = new THREE.Vector3();
    e.dB1 = new THREE.Vector3();
    e.dA1World = new THREE.Vector3(); e.dA2World = new THREE.Vector3();
    e.dB1World = new THREE.Vector3();
  }
  // The waypoint: above the point the final slide starts from.
  e.detour.copy(e.ctrl2).addScaledVector(e.localUp, heightAboveStandoff);
  e.detourWorld.copy(e.ctrl2World);
  e.detourWorld.y += heightAboveStandoff;

  // Segment one, out of the heap and across to the waypoint.
  e.dA1.copy(e.fromPos).lerp(e.detour, DEPARTURE_LATERAL_FRACTION).addScaledVector(e.localUp, e.liftHeight);
  e.dA1World.copy(e.restWorldFromPos).lerp(e.detourWorld, DEPARTURE_LATERAL_FRACTION);
  e.dA1World.y += e.liftHeight;
  // Arrive at the waypoint travelling horizontally, so the turn downward happens there.
  const approachBack = detourScratch.copy(e.approachLocal).multiplyScalar(heightAboveStandoff * 0.5);
  e.dA2.copy(e.detour).add(approachBack);
  e.dA2World.copy(e.detourWorld).addScaledVector(e.approachWorld, heightAboveStandoff * 0.5);
  // Segment two leaves the waypoint along the reflection of that, which is what makes the
  // tangent continuous across the join.
  e.dB1.copy(e.detour).sub(approachBack);
  e.dB1World.copy(e.detourWorld).addScaledVector(e.approachWorld, -heightAboveStandoff * 0.5);

  e.hasDetour = true;
}
const detourScratch = new THREE.Vector3();

function clearDetour(e) { e.hasDetour = false; }

// The one path evaluator. Straight through to the single cubic unless the piece has a
// waypoint, in which case the parameter is split between the two segments.
//
// Everything goes through here — the runtime, the arc-length table, the collision sampler and
// the fidelity probe — for the same reason the pacing has one function: the moment two of them
// disagree about the shape of the path, every collision result taken from it is worthless.
function evaluatePath(out, e, u, world) {
  if (e.crane) return evaluateCrane(out, e, u, world);
  if (!e.hasDetour && e.legLen > 0) {
    if (u >= PATH_LEG_SPLIT) {
      const t = (u - PATH_LEG_SPLIT) / (1 - PATH_LEG_SPLIT);
      return world ? out.copy(e.legQWorld).lerp(e.restWorldOrigin, t) : out.copy(e.legQ).lerp(e.toPos, t);
    }
    const v = u / PATH_LEG_SPLIT;
    return world
      ? evaluateFlightPath(out, e.restWorldFromPos, e.ctrl1World, e.ctrl2World, e.legQWorld, v)
      : evaluateFlightPath(out, e.fromPos, e.ctrl1, e.ctrl2, e.legQ, v);
  }
  if (!e.hasDetour) {
    return world
      ? evaluateFlightPath(out, e.restWorldFromPos, e.ctrl1World, e.ctrl2World, e.restWorldOrigin, u)
      : evaluateFlightPath(out, e.fromPos, e.ctrl1, e.ctrl2, e.toPos, u);
  }
  if (u <= 0.5) {
    const v = u * 2;
    return world
      ? evaluateFlightPath(out, e.restWorldFromPos, e.dA1World, e.dA2World, e.detourWorld, v)
      : evaluateFlightPath(out, e.fromPos, e.dA1, e.dA2, e.detour, v);
  }
  const v = (u - 0.5) * 2;
  return world
    ? evaluateFlightPath(out, e.detourWorld, e.dB1World, e.ctrl2World, e.restWorldOrigin, v)
    : evaluateFlightPath(out, e.detour, e.dB1, e.ctrl2, e.toPos, v);
}

// Jalur "derek" untuk keping yang arah bebasnya menjauhi tempat keping itu menunggu: naik lurus dari tempat menunggu,
// geser mendatar di atas SELURUH kotak rakitan yang sudah terpasang, turun ke titik awal ruas lurus (Q), lalu masuk lurus
// ke tempatnya. Dua ruas pertama berada di luar kotak itu dan ruas terakhir terbukti bebas, jadi tidak ada yang menembus.
// Parameter jalur = pecahan panjang poligon, jadi kecepatan merata.
function applyCrane(e) {
  const P0 = e.restWorldFromPos, T = e.restWorldOrigin, d = e.disasmDir;
  const leg = e.disasmLeg || 6;
  if (!e.craneW) { e.craneW = Array.from({ length: 5 }, () => new THREE.Vector3()); e.craneL = Array.from({ length: 5 }, () => new THREE.Vector3()); e.craneU = new Float32Array(5); }
  const Q = e.craneW[3].copy(T).addScaledVector(d, leg);
  const below = T.y - (e.restBoxUsable ? e.restWorldBox.min.y : T.y);
  const H = Math.max(e.disasmBuilt.max.y + 2 + below + 4, P0.y, Q.y);
  e.craneW[0].copy(P0);
  e.craneW[1].set(P0.x, H, P0.z);
  e.craneW[2].set(Q.x, H, Q.z);
  e.craneW[4].copy(T);
  let total = 0;
  e.craneU[0] = 0;
  for (let k = 1; k < 5; k++) { total += e.craneW[k].distanceTo(e.craneW[k - 1]); e.craneU[k] = total; }
  if (total < 1e-6) total = 1;
  for (let k = 1; k < 5; k++) e.craneU[k] /= total;
  for (let k = 0; k < 5; k++) e.craneL[k].copy(e.craneW[k]).applyMatrix4(e.invParent);
  e.crane = true;
}
function evaluateCrane(out, e, u, world) {
  const pts = world ? e.craneW : e.craneL;
  let k = 1;
  while (k < 4 && u > e.craneU[k]) k++;
  const a = e.craneU[k - 1], b = e.craneU[k];
  const t = b > a ? THREE.MathUtils.clamp((u - a) / (b - a), 0, 1) : 1;
  return out.copy(pts[k - 1]).lerp(pts[k], t);
}

// Cubic Bezier evaluation, allocation-free — called per part per frame.
function evaluateFlightPath(out, p0, c1, c2, p3, u) {
  const iu = 1 - u;
  const w0 = iu * iu * iu;
  const w1 = 3 * iu * iu * u;
  const w2 = 3 * iu * u * u;
  const w3 = u * u * u;
  return out
    .set(0, 0, 0)
    .addScaledVector(p0, w0)
    .addScaledVector(c1, w1)
    .addScaledVector(c2, w2)
    .addScaledVector(p3, w3);
}

// Closest-point-on-AABB-to-sphere-centre test — O(1), no allocation.
function sphereIntersectsBox3(center, radius, box) {
  // Written out rather than calling a clamp helper three times. This is the innermost
  // operation of the whole prepare — millions of calls while the collision search scores
  // candidate paths — and profiling put 3.5s of an 8.7s prepare here on the 1057-part Vespa,
  // plus another 1.1s inside the clamp calls themselves. Accumulating per axis also allows
  // bailing out as soon as the distance already exceeds the radius, which most non-overlapping
  // pairs do on the first or second axis.
  const rr = radius * radius;
  const min = box.min;
  const max = box.max;
  let d = 0;
  let v = center.x;
  if (v < min.x) { const g = min.x - v; d = g * g; }
  else if (v > max.x) { const g = v - max.x; d = g * g; }
  if (d >= rr) return false;
  v = center.y;
  if (v < min.y) { const g = min.y - v; d += g * g; }
  else if (v > max.y) { const g = v - max.y; d += g * g; }
  if (d >= rr) return false;
  v = center.z;
  if (v < min.z) { const g = min.z - v; d += g * g; }
  else if (v > max.z) { const g = v - max.z; d += g * g; }
  return d < rr;
}

// --- The moving part's own volume ----------------------------------------------------
// The piece in flight used to be represented by a SPHERE of its bounding box's half
// diagonal. For anything compact that is roughly fine; for a Technic axle it is about five
// times the axle's own radius, so the search saw a fat ball where a thin rod was and could
// neither fit it through a gap it does fit through, nor tell that it was passing through
// something sideways. It is also unable to represent shape at all, which is the deeper
// problem: no amount of radius tuning makes a sphere a 1x8 plate.
//
// Replaced by the part's real box, oriented as the part is actually oriented at that moment.
// World half-extents of a rotated box come from the absolute-value matrix — hx = |m00|hx0 +
// |m01|hy0 + |m02|hz0 — which is nine multiplies and no corner loop.
const rotatedProxyMatrix = new THREE.Matrix3();
const proxyMatrix4 = new THREE.Matrix4();
const proxyQuat = new THREE.Quaternion();
const proxySpinQuat = new THREE.Quaternion();
const proxyCentreOffset = new THREE.Vector3();
function rotatedBoxExtents(quat, halfSize, outHalf) {
  rotatedProxyMatrix.setFromMatrix4(proxyMatrix4.makeRotationFromQuaternion(quat));
  const m = rotatedProxyMatrix.elements;   // column-major
  outHalf.set(
    Math.abs(m[0]) * halfSize.x + Math.abs(m[3]) * halfSize.y + Math.abs(m[6]) * halfSize.z,
    Math.abs(m[1]) * halfSize.x + Math.abs(m[4]) * halfSize.y + Math.abs(m[7]) * halfSize.z,
    Math.abs(m[2]) * halfSize.x + Math.abs(m[5]) * halfSize.y + Math.abs(m[8]) * halfSize.z
  );
  return outHalf;
}

// Orientation is a function of eased progress ONLY — never of the path's shape — so the
// proxy can be built once per entry and reused across every candidate path the search tries.
// For the common case it is not even a function of progress: the grid, circle and neat
// layouts all scatter parts at their REST orientation, so fromQuat equals toQuat and the
// part simply translates. Only the random layout and the spin flight style rotate.
function buildMovingProxy(e, { spinEnabled }) {
  const localBox = e.localBox;
  if (!localBox || localBox.isEmpty()) { e.proxyHalf = null; return; }
  if (!e.proxyHalf) {
    e.proxyHalf = new THREE.Vector3();
    e.proxyOffset = new THREE.Vector3();
  }
  e.proxyRotates = spinEnabled || !e.fromQuat.equals(e.toQuat);
  // Clearance is added to the LOCAL half-size, before rotation, so it stays a uniform skin
  // around the part rather than growing on whichever axis happens to face the world axes.
  e.proxyHalfSize = localBox.getSize(new THREE.Vector3()).multiplyScalar(0.5)
    .addScalar(collisionClearanceLdu);
  e.proxyLocalCentre = localBox.getCenter(new THREE.Vector3());
  if (!e.proxyRotates) {
    // Constant for the whole flight: compute once and never touch it again.
    proxyQuat.copy(e.parentWorldQuat).multiply(e.toQuat);
    rotatedBoxExtents(proxyQuat, e.proxyHalfSize, e.proxyHalf);
    e.proxyOffset.copy(e.proxyLocalCentre).applyQuaternion(proxyQuat);
  }
}

// Half-extents and centre offset of the moving part at eased progress `eased`. A no-op lookup
// unless the part actually rotates.
function proxyAt(e, eased, outHalf, outOffset) {
  if (!e.proxyRotates) {
    outHalf.copy(e.proxyHalf);
    outOffset.copy(e.proxyOffset);
    return;
  }
  // Same schedule the runtime uses, including the early completion — otherwise the shape the
  // search tests stops matching the shape that flies.
  proxyQuat.copy(e.fromQuat).slerp(e.toQuat, rotationProgress(eased));
  if (e.proxySpinEnabled && eased < ROTATION_COMPLETE_AT) {
    proxySpinQuat.setFromAxisAngle(spinAxisFor(e), spinAngleAt(eased));
    proxyQuat.multiply(proxySpinQuat);
  }
  proxyQuat.premultiply(e.parentWorldQuat);
  rotatedBoxExtents(proxyQuat, e.proxyHalfSize, outHalf);
  outOffset.copy(e.proxyLocalCentre).applyQuaternion(proxyQuat);
}

// Box-vs-box, early-out per axis. Cheaper than the sphere test it replaces: six subtract-and
// compares against that test's three branch pairs, three squares and three accumulates.
// Whichever shape is in force. The box half-extents are computed either way — the floor test
// wants them, and a plane is exactly where a box is the right description — so this only
// chooses how the part is compared against another PART.
function proxyOverlaps(e, centre, half, box) {
  if (collisionProxyShape === 'sphere') {
    return sphereIntersectsBox3(centre, e.restRadius, box);
  }
  return boxOverlapsProxy(centre.x, centre.y, centre.z, half.x, half.y, half.z, box);
}

function boxOverlapsProxy(cx, cy, cz, hx, hy, hz, box) {
  if (cx + hx < box.min.x || cx - hx > box.max.x) return false;
  if (cy + hy < box.min.y || cy - hy > box.max.y) return false;
  if (cz + hz < box.min.z || cz - hz > box.max.z) return false;
  return true;
}

// How far below the ground plane the piece may dip before it counts as going through the
// floor. Reuses the 2 LDU band this file already established between real contact and a real
// gap. Until now pathCost had no ground term at all: the approach-axis sweep penalises floor
// penetration when choosing a side, but nothing checked the flight itself, so "never through
// the floor" was simply unenforced for the path.
const FLOOR_TOLERANCE_LDU = 2;

// One-time prepare-time cost, not per-frame. Deliberately left UNIFORM over the flight:
// packing extra samples into the final approach (where failures cluster) was tried and
// measured worse overall — the candidate search below scores configurations by how many
// samples collide, so over-weighting one segment biases it into picking paths that dodge
// late contacts while accepting more elsewhere (Turtle 2 -> 8 pass-through events, Vespa's
// total excess 4.66M -> 5.21M). Uniform sampling keeps that score representative.
const COLLISION_SAMPLE_COUNT = 24;
// Ignore contact with pieces still lying in the pile for this much of the flight — the
// span during which a piece is simply being lifted out from among them.
const PILE_CLEARANCE_IGNORE_UNTIL = 0.18;
// How high a piece may be lifted above the natural arc to clear something, as a ceiling
// (iterations x factor) over the base height. This is a genuine trade-off dial, measured
// rather than guessed, and the two goals pull opposite ways: the pieces that need extra
// height are what make the SEQUENCE uneven, because a brick swooping well above its
// neighbour is exactly what reads as stuttering. Widening the ceiling buys fewer
// pass-throughs and costs smoothness, monotonically, on Iron Man (95 pieces):
//   ceiling 2.75x -> neighbour-to-neighbour height jump 0.555, pass-through excess 47.8k
//   ceiling 2.00x -> 0.302, 67.5k
//   ceiling 1.60x -> 0.190, 82.3k
// Step size on its own barely matters; the ceiling is the knob. 2.0x is the middle: it
// roughly halves the jerkiness and leaves no piece pinned at the ceiling, for a moderate
// rise in clipping. Move it up for fewer pass-throughs, down for smoother motion.
// A piece is only reported when its best route is BADLY compromised, not merely non-zero.
//
// The search's own cost is a deliberately conservative number: obstacles are axis-aligned
// boxes around whole parts, and the moving piece is a sphere wider than itself, so a cost of
// one or two is the normal condition of a piece threading between its neighbours rather than
// evidence of anything wrong. Reporting every non-zero cost flagged 95 of 95 pieces on Iron
// Man and 94 of 94 on the Gorilla — true to the letter and useless, since a panel note that
// fires on every model tells nobody anything.
//
// A quarter of the sampled path is the line between grazing and ploughing through.
const CONFLICT_MIN_HITS = Math.ceil(COLLISION_SAMPLE_COUNT * 0.25);

// Why a piece could not be given a clear path.
//
// The search already fell back to the least-bad candidate when nothing was clear — that part
// is deliberate and unchanged, because the alternative is leaving the piece out and finishing
// with a model that is missing geometry. What it did NOT do was say so. A model whose pieces
// cannot all be brought in cleanly is a fact worth surfacing rather than one to animate over
// quietly, in the same spirit as the unattached-placement count this sits beside.
const ASSEMBLY_CONFLICT = {
  // The piece's own resting volume already overlaps something that landed before it. No path
  // exists and no reordering produces one, so this is worth separating from the rest: it is
  // the model's geometry, not the search's choice of route.
  ENCLOSED: 'enclosed',
  // A route exists in principle but everything already built is in the way.
  BLOCKED_BY_PLACED: 'blocked-by-placed',
  // Blocked by pieces still lying in the parts pile rather than by the build.
  BLOCKED_BY_PILE: 'blocked-by-pile',
};

let lastAssemblyConflicts = [];
let lastAxialPartCount = 0;
let lastSealedInCount = 0;
let lastSealedBefore = 0;
let lastPromotions = 0;
// Whether the build order checks that a piece can still be got in before choosing it.
let accessOrderingEnabled = true;
let lastContactVerify = { checked: 0, dropped: 0, ms: 0 };
// Whether box-adjacent contacts are checked against real surfaces before being believed.
let contactVerifyEnabled = true;
// Whether the sealed-in repair is limited to shafts. See the note above it.
let repairShaftsOnly = true;

// Past this much of the flight, a piece is no longer travelling TOWARDS its neighbours, it is
// seating into them, and overlapping the ones it is joined to is what a join is.
//
// Obstacles are axis-aligned boxes around whole parts, so a Technic beam's box includes its
// holes. An axle whose home is inside one of those holes therefore ends its flight inside the
// obstacle, and the search counted every one of those samples as a collision. It cannot fix
// them — that is where the part goes — so it burned through the whole candidate ladder and
// kept the least bad option, which is how a piece ends up threaded through a beam rather than
// slid into it.
//
// Only pairs that are genuinely JOINED are exempt, and only over this last stretch: the piece
// still has to reach the hole without cutting through anything on the way, including through
// the part it is about to join.
let SEATING_EXEMPT_FROM = 0.85;
// Whether a known shaft-in-bore join restricts the approach to its own axis.
//
// ON, and this one is a deliberate trade AGAINST the clipping metric rather than for it.
//
// With it off, a shaft is offered the six fixed axes alongside its real one, and it loses:
// an axle's target sits inside the beam's bounding box, so every direction scores as blocked
// and the ranking falls through to the listed order. Measured, 17 of 18 shafts on the 3057
// dump truck and 14 of 20 on the scrambler were arriving ACROSS their own bore — entering the
// beam through its wall instead of sliding into the hole. That is the defect this was reported
// for, and it is not marginal; it is nearly every shaft in a Technic model.
//
// The audit could not see it. Penetration is measured with pairs that overlap at REST excluded,
// because a stud genuinely does sit inside the brick above it — and an axle seated in a bore is
// exactly such a pair. So the one metric that would have caught this is blind to it by
// construction, and the numbers said the broken version was better.
//
// Turning it on costs real en-route clipping: dump truck neat 159 -> 257 build-through events,
// scrambler grid 63 -> 237. Three attempts to recover that all measured worse still — a short
// axial run-in (237 -> 248), and placing shafts as early as they are eligible (135 -> 225, plus
// two more detached placements). The cause is build ORDER: a shaft can only travel along its
// bore, and by the time it flies, that line has been filled in by the very pieces it fastens.
// A person inserts the pin while the hole is still reachable. Fixing it properly needs the
// accessibility-driven reordering that was left out of this pass; until then this is one
// visible defect traded for a less specific one, chosen deliberately.
let axialInsertionLock = true;

// Levels of binary subdivision inside a segment whose swept envelope reached an obstacle.
// 0 disables the between-samples check entirely, which is how its effect was isolated:
// with it off, real clipping was WORSE (Iron Man grid 127 vs 101, neat 174 vs 157), because
// finding the crossings between samples is what makes the search work harder for those paths.
const SWEEP_REFINE_DEPTH = 3;
// Waypoint heights above the stand-off point, as multiples of the natural arc height.
const DETOUR_HEIGHTS = [0.6, 1.2];
let detourEnabled = true;
let lastDetourCount = 0;

// Clearance added to the moving part's box on every side, in LDU.
//
// This exists because of what happened when the half-diagonal SPHERE was replaced by the
// part's real box. The box is unambiguously the more accurate description — a sphere cannot
// represent a 1x8 plate at all — and yet swapping it in made measured clipping much worse:
// Iron Man grid 42 -> 127 build-through events, neat 4 -> 174. The sphere had been acting as
// a large, silent, and highly anisotropic safety margin (for a 2x4 brick its radius exceeds
// the box's own half-extent by 3 LDU along the length and 32 across it), and the search had
// been tuned in its presence. Take the margin away and the search cheerfully accepts paths
// that graze.
//
// So the margin stays, but as a named quantity rather than a side effect of the wrong shape:
// uniform, shape-aware (a thin axle gets a thin box plus clearance, not a fat ball), and a
// single number to sweep. Swept below; see the recorded table.
let collisionClearanceLdu = 8;

// Which shape stands in for the moving part when scoring a candidate path.
//
// 'box' is the accurate one — the part's real bounding box at its real orientation — and it is
// NOT the default, on measurement. Swapping the old half-diagonal sphere for it made clipping
// markedly worse and stayed worse through every attempt to rescue it:
//   Iron Man, build-through events, baseline 42 grid / 20 circle / 4 neat / 146 random
//     box, no clearance          76 /  40 / 107 / 255
//     box + 8 LDU clearance     100 /  91 /  90 / 205
//     box + 16 LDU clearance     79 /  65 /  33 / 158
//     box + 24 LDU clearance     76 / 104 /  46 / 184
//     box + 8 + corridor phase  124 / 114 / 139 / 416
// The explanation is that the sphere's error was not neutral: a radius equal to the box's half
// DIAGONAL exceeds the part on every axis and grossly so across a long one (32 LDU for a 2x4
// brick), and the escalation ladder above was tuned in its presence. That much conservatism
// pushes the search into lifting pieces clear and lowering them almost vertically, which is
// inherently safe. Give it an accurate proxy and it finds cheaper, flatter paths that are clear
// at the sampled instants and clip between them.
//
// Which is to say the accurate proxy is not wrong — the LADDER is what would have to be
// re-tuned around it, and those constants each carry their own measured table. That is a
// separate exercise, so the accurate shape is kept available and switched off.
const COLLISION_PROXY_SHAPES = ['sphere', 'box'];
let collisionProxyShape = 'sphere';
const COLLISION_MAX_ITERATIONS = 5;
// Setelah sekian kandidat tanpa perbaikan dibanding kandidat pertama, pencarian untuk bagian itu berhenti.
const STAGNATION_CANDIDATES = 6;
const FULL_SEARCH_MAX_PARTS = 300;   // model kecil/menengah: tangga kandidat penuh (lebih sedikit tembus)
const COLLISION_ARC_BUMP_FACTOR = 0.12;

// Localized lateral nudge for when arc height alone can't clear an obstruction (usually
// because it's beside the flight path near touchdown, not below it). For each part
// (processed in delay order, so a later part's check already sees earlier parts'
// finalized adjustments as fixed), sample its planned WORLD-space flight path — the same
// cubic Bezier the runtime will follow, evaluated from the world-space copies of its
// control points — and check for overlap against parts that will ALREADY be landed at
// that point in time; never against parts that haven't launched yet (they aren't
// rendered/relevant), and never live, per-frame, against everyone (that's the expensive
// collision-detection approach explicitly not being built here). On collision: raise
// this part's lift, which moves only the FIRST control point, so the arrival tangent
// along the approach axis is preserved no matter how high the clearance has to go.
//
// An earlier version of this also added a sideways nudge as a second-line fallback when
// extra height wasn't enough. Dropped intentionally: even eased in/out smoothly, a part
// visibly juking sideways right before landing reads as fake and disorienting — nothing
// in a real build "sidesteps" before clicking into place — which is worse than the
// residual clipping it was meant to cover, especially once the real fixes (bottom-up
// support ordering, a correctly-sized scatter clear zone, and now approaching along the
// actual connection axis) already eliminated most of what it was compensating for.
// --- Exact verification of the search's own "clean" candidates ------------------------
// The collision search above works entirely in proxy shapes — a box or sphere standing in
// for the part, and boxes standing in for its neighbours — because running real triangle
// tests against every one of dozens of candidate paths, for every piece, would be far too
// slow. That proxy is not the same question the audit asks. Diagnosed on Iron Man and the
// dump truck's `random` layout by cross-referencing which parts the search called clean
// (cost reached 0) against which the audit — real triangles, the same BVH library used
// here — still found in contact: of the pieces genuinely still clipping, more than half
// (9 of 16 on Iron Man, 3 of 8 on the dump truck) were ones the search believed it had
// already solved. The proxy was not conservative there, it was simply wrong.
//
// So a candidate the proxy calls clean gets ONE more check before being trusted: the exact
// same swept path, tested with real geometry, using the identical BVH machinery __debugAudit
// already relies on. This only ever runs on candidates that have ALREADY passed the cheap
// proxy pass, so it costs nothing on the (large majority of) pieces the proxy gets right.
//
// three-mesh-bvh loads from the same CDN, same version, as the audit — kicked off once at
// module load so it is almost always ready by the time anyone presses play, rather than
// blocking the (synchronous) prepare pipeline on a network fetch. A prepare that runs before
// it resolves simply skips exact verification for that one run, unchanged from before this
// existed; the load, once it completes, triggers a single re-prepare through the same
// "warm, then re-prepare if still relevant" path connector profiles already use.
// Off by default: the gap-coverage refinement (exactSegmentCrosses) runs real triangle BVH
// casts recursively per candidate per obstacle, and on a model with many parts close together
// (Technic models especially) that is severe enough to lock up the tab during prepare — this
// was measured live, not assumed. Audit/testing turns it on explicitly via ?exactVerify=1;
// everyday use stays on the proxy-only search until this is cheap enough to default on.
let exactVerifyEnabled = false;
let MeshBVHClass = null;
let meshBVHLoadPromise = null;
function ensureMeshBVHLoaded() {
  if (!meshBVHLoadPromise) {
    meshBVHLoadPromise = import('https://cdn.jsdelivr.net/npm/three-mesh-bvh@0.7.8/build/index.module.js')
      .then((mod) => { MeshBVHClass = mod.MeshBVH; })
      .catch(() => {}); // stays null; every call site already treats "not loaded" as "trust the proxy"
  }
  return meshBVHLoadPromise;
}
ensureMeshBVHLoaded();

// Real (non-line) meshes for one part, cached on the part itself — traversal only runs once
// no matter how many times this part instance is checked.
function collectExactMeshes(part) {
  if (part.userData.__exactMeshes) return part.userData.__exactMeshes;
  const list = [];
  part.traverse((node) => { if (node.isMesh && node.geometry && !node.isLineSegments && !node.userData.isDecal) list.push(node); });
  part.userData.__exactMeshes = list;
  return list;
}

// BVH per GEOMETRY, not per part instance — LDraw models routinely repeat the same part
// (studs, axles, tyres) hundreds of times, and they all share one geometry object from the
// loader, so this is built once per distinct shape in the whole model, not once per piece.
//
// LDrawLoader produces NON-INDEXED geometry, and handing that straight to MeshBVH hangs
// outright — not slowly, not with an error: a 508-triangle part never returns (found by
// __debugAudit's own BVH construction, which carries the same fix). So the BVH is built over
// a wrapper that SHARES the position buffer — no copy, no extra memory for a thousand-part
// model — and owns a trivial sequential index, which MeshBVH is free to reorder because
// nothing else references it. Shares the SAME cache field the audit uses (`__collisionBVH`),
// so a part type built here is already available if the audit runs afterward, and vice versa.
function getExactBVH(mesh) {
  if (mesh.geometry.__collisionBVH) return mesh.geometry.__collisionBVH;
  let source = mesh.geometry;
  if (!source.index) {
    const pos = source.getAttribute('position');
    const wrapper = new THREE.BufferGeometry();
    wrapper.setAttribute('position', pos);
    const n = pos.count;
    const idx = n > 65535 ? new Uint32Array(n) : new Uint16Array(n);
    for (let k = 0; k < n; k++) idx[k] = k;
    wrapper.setIndex(new THREE.BufferAttribute(idx, 1));
    source = wrapper;
  }
  mesh.geometry.__collisionBVH = new MeshBVHClass(source);
  return mesh.geometry.__collisionBVH;
}

// A pair whose rest-pose boxes already overlap is a real join by construction — a stud sits
// inside the tube above it, a clip inside the bar it holds — and exact verification must
// exclude those pairs for exactly the reason __debugAudit does (see its own rest-pair note):
// without this, testing real geometry would reject almost every stacked pair in the model, not
// just the pieces that actually clip on the way in.
function isLegalRestPair(e, c) {
  return e.restBoxUsable && c.restBoxUsable && e.restWorldBox.intersectsBox(c.restWorldBox);
}

// Coarser than the proxy's 24 — this is a refinement pass on a candidate the proxy already
// scored clean, not a search of its own. Gaps BETWEEN these samples are not blind spots: see
// exactSegmentCrosses, which reuses the proxy pass's own envelope + bisection machinery to
// decide where a real check is actually warranted between them.
const EXACT_VERIFY_SAMPLE_COUNT = 10;
const EXACT_VERIFY_TOL_LDU = 2;       // the same real-join-vs-real-gap band this file already
                                       // established (see CONTACT_TOLERANCE_FACTOR's note).
const exactSampleQuat = new THREE.Quaternion();
const exactMatrixScratch = new THREE.Matrix4();
const exactPlaneScratch = new THREE.Plane();

async function precomputeCollisionAvoidance(entries, { arcHeightBase, perPartDuration, easeFn, useArc, flightStyle, groundY, presnapScale, onProgress = null, shouldAbort = null }) {
  if (!useArc) return true;
  const sampleWorldPos = new THREE.Vector3();
  const sampleHalf = new THREE.Vector3();
  const envA = new THREE.Vector3();
  const envB = new THREE.Vector3();
  const envHalfA = new THREE.Vector3();
  const envHalfB = new THREE.Vector3();
  const midPos = new THREE.Vector3();
  const midHalf = new THREE.Vector3();
  lastDetourCount = 0;
  const dryRunOrder = [...entries].sort((a, b) => a.delay - b.delay);

  // Built before the candidate search, once per entry: the orientation schedule depends only
  // on progress, so no candidate path can invalidate it.
  const spinEnabled = flightStyle === 'spin';
  entries.forEach((e) => {
    e.proxySpinEnabled = spinEnabled;
    buildMovingProxy(e, { spinEnabled });
  });
  const partDurationOf = (e) => perPartDuration * (e.durationScale || 1);

  // Cost, not just a yes/no: when no candidate path is completely clear, the search has to
  // be able to tell a near miss from a deep pass-through and keep the least bad one.
  // `abortAtOrAbove` lets the search stop counting a candidate the moment it can no longer
  // beat the best one found so far — the exact count only matters while it is still lower.
  // The chosen candidate is unaffected: a candidate abandoned this way was already not
  // better. Profiling put 5.1s of a 28s prepare in here on the 1057-part Vespa.
  // One sampled position of the moving part: where the centre of its volume is, and how far
  // that volume reaches on each axis. Shared by the per-sample test and by the sub-sampling
  // that closes the gaps between samples, so both look at the same geometry.
  // --- Grid ruang untuk kotak penghalang --------------------------------------------------
  // Dulu setiap sampel jalur menguji SEMUA tetangga (di model padat e.nearby hampir seluruh model: 967 rata-rata
  // dari 1165 bagian) dan tiap tetangga yang lolos masih memanggil segmentEnvelopeReaches (dua evaluasi jalur).
  // Hasilnya 160 detik untuk satu prepare. Kotak penghalang tetap selama pencarian, jadi cukup dimasukkan sekali
  // ke grid; tiap sampel hanya menguji penghalang di sel yang disentuh kotak sampel (atau gabungan dua sampel
  // berturut-turut, untuk pemeriksaan celah di antaranya). Penghalang di luar kotak itu terbukti tidak mungkin kena,
  // jadi hasil pencarian identik, hanya jauh lebih cepat.
  const radiiSorted = entries.map((e) => e.restRadius).filter((r) => Number.isFinite(r) && r > 0).sort((x, y) => x - y);
  const gridCell = Math.max((radiiSorted[Math.floor(radiiSorted.length / 2)] || 1) * 4, 1);
  const cellOf = (v) => Math.max(-4095, Math.min(4095, Math.floor(v / gridCell)));
  const cellKey = (ix, iy, iz) => ((ix + 4096) * 8192 + (iy + 4096)) * 8192 + (iz + 4096);
  const BIG_BOX_CELLS = 1500;
  const bigObstacles = [];
  function buildGrid(boxOf) {
    const grid = new Map();
    entries.forEach((c) => {
      const box = boxOf(c);
      if (!box) return;
      const ix0 = cellOf(box.min.x); const ix1 = cellOf(box.max.x);
      const iy0 = cellOf(box.min.y); const iy1 = cellOf(box.max.y);
      const iz0 = cellOf(box.min.z); const iz1 = cellOf(box.max.z);
      if ((ix1 - ix0 + 1) * (iy1 - iy0 + 1) * (iz1 - iz0 + 1) > BIG_BOX_CELLS) { if (!bigObstacles.includes(c)) bigObstacles.push(c); return; }
      for (let ix = ix0; ix <= ix1; ix++) for (let iy = iy0; iy <= iy1; iy++) for (let iz = iz0; iz <= iz1; iz++) {
        const key = cellKey(ix, iy, iz);
        const list = grid.get(key);
        if (list) list.push(c); else grid.set(key, [c]);
      }
    });
    return grid;
  }
  const restGrid = buildGrid((c) => (c.restBoxUsable ? c.restWorldBox : null));
  const scatterGrid = buildGrid((c) => (c.scatterBoxUsable ? c.scatterWorldBox : null));
  let stampCounter = 0;
  const foundObstacles = [];
  function queryObstacles(x0, y0, z0, x1, y1, z1) {
    foundObstacles.length = 0;
    const stamp = ++stampCounter;
    const ix0 = cellOf(x0); const ix1 = cellOf(x1);
    const iy0 = cellOf(y0); const iy1 = cellOf(y1);
    const iz0 = cellOf(z0); const iz1 = cellOf(z1);
    if ((ix1 - ix0 + 1) * (iy1 - iy0 + 1) * (iz1 - iz0 + 1) > 6000) {
      // Sapuan sangat lebar: lebih murah menguji semua daripada menjelajah ribuan sel.
      for (const c of entries) { c.gridStamp = stamp; foundObstacles.push(c); }
      return foundObstacles;
    }
    for (const c of bigObstacles) { c.gridStamp = stamp; foundObstacles.push(c); }
    for (let ix = ix0; ix <= ix1; ix++) for (let iy = iy0; iy <= iy1; iy++) for (let iz = iz0; iz <= iz1; iz++) {
      const key = cellKey(ix, iy, iz);
      const a = restGrid.get(key);
      if (a) for (let k = 0; k < a.length; k++) { const c = a[k]; if (c.gridStamp !== stamp) { c.gridStamp = stamp; foundObstacles.push(c); } }
      const b = scatterGrid.get(key);
      if (b) for (let k = 0; k < b.length; k++) { const c = b[k]; if (c.gridStamp !== stamp) { c.gridStamp = stamp; foundObstacles.push(c); } }
    }
    return foundObstacles;
  }
  const gateCur = new THREE.Vector3();
  const gatePrev = new THREE.Vector3();
  const centrePrev = new THREE.Vector3();

  function proxySample(e, eased, outCentre, outHalf) {
    evaluatePath(outCentre, e, arcProgressToParam(e, eased), true);
    proxyAt(e, eased, outHalf, proxyCentreOffset);
    outCentre.add(proxyCentreOffset);
    // localUp is world +Y expressed in parent space, so in world space the bob is vertical.
    outCentre.y += flightBobOffset(e, eased, flightStyle, arcHeightBase);
    return eased;
  }


  function pathCost(e, abortAtOrAbove) {
    const duration = partDurationOf(e);
    const limit = abortAtOrAbove === undefined ? Infinity : abortAtOrAbove;
    let hits = 0;
    let firstEasedT = null;
    if (!e.proxyHalf) return { hits: 0, firstEasedT: null };
    const nearSet = e.nearSet || (e.nearSet = new Set(e.nearby));
    let havePrev = false;
    for (let s = 0; s < COLLISION_SAMPLE_COUNT; s++) {
      if (hits >= limit) break;
      // Uniform in DISTANCE, not in time: this is a geometric test, and it should look at
      // evenly spaced points along the path whatever pacing is laid over it.
      const eased = s / (COLLISION_SAMPLE_COUNT - 1);
      const t = flightTimeForProgress(e, eased, easeFn);
      // Through the SAME arc-length mapping the runtime uses (see the note above buildArcLengthTables).
      proxySample(e, eased, sampleWorldPos, sampleHalf);
      const absTime = e.delay + t * duration;

      // The floor. Checked here rather than only when choosing an approach side, because a
      // corridor that clears the ground at the stand-off can still dip through it mid-arc.
      if (sampleWorldPos.y - sampleHalf.y < groundY - FLOOR_TOLERANCE_LDU) {
        hits++;
        if (firstEasedT === null) firstEasedT = eased;
        if (hits >= limit) break;
      }

      // Hanya penghalang yang kotaknya menyentuh sapuan sampel ini (atau segmen dari sampel sebelumnya sampai
      // sekarang, untuk pemeriksaan celah) yang mungkin kena; lihat catatan grid di atas.
      gateHalf(e, sampleHalf, gateCur);
      let qx0 = sampleWorldPos.x - gateCur.x; let qx1 = sampleWorldPos.x + gateCur.x;
      let qy0 = sampleWorldPos.y - gateCur.y; let qy1 = sampleWorldPos.y + gateCur.y;
      let qz0 = sampleWorldPos.z - gateCur.z; let qz1 = sampleWorldPos.z + gateCur.z;
      if (havePrev) {
        qx0 = Math.min(qx0, centrePrev.x - gatePrev.x); qx1 = Math.max(qx1, centrePrev.x + gatePrev.x);
        qy0 = Math.min(qy0, centrePrev.y - gatePrev.y); qy1 = Math.max(qy1, centrePrev.y + gatePrev.y);
        qz0 = Math.min(qz0, centrePrev.z - gatePrev.z); qz1 = Math.max(qz1, centrePrev.z + gatePrev.z);
      }
      const candidates = queryObstacles(qx0, qy0, qz0, qx1, qy1, qz1);
      for (let ci = 0; ci < candidates.length; ci++) {
        const c = candidates[ci];
        if (!nearSet.has(c)) continue;
        // Three states, and two of them are solid obstacles at DIFFERENT places: a
        // neighbour that has already landed occupies its rest box, one that has not
        // launched yet is still lying in the parts pile and occupies its scatter box.
        // Pieces mid-flight are still skipped: both are moving, and two things passing in
        // the air doesn't read as clipping through the build.
        const stillPiled = c.delay > absTime;
        // Brushing past its own pile neighbours in the instant a piece is lifted clear is
        // not the defect being prevented (picking a brick out of a heap).
        if (stillPiled && eased < PILE_CLEARANCE_IGNORE_UNTIL) continue;
        const obstacle = stillPiled
          ? (c.scatterBoxUsable ? c.scatterWorldBox : null)
          : (absTime >= c.landTimeAbs ? (c.restBoxUsable ? c.restWorldBox : null) : null);
        if (!obstacle) continue;
        // Seating into something this piece is actually joined to.
        if (eased >= SEATING_EXEMPT_FROM && e.mateEntries && e.mateEntries.has(c)) continue;
        if (proxyOverlaps(e, sampleWorldPos, sampleHalf, obstacle)) {
          hits++;
          if (firstEasedT === null) firstEasedT = eased;
          continue;
        }
        // Nothing at this sample, but the piece may still have crossed the obstacle BETWEEN
        // this sample and the last. Only entered when the segment's swept envelope reaches it.
        if (s === 0 || SWEEP_REFINE_DEPTH <= 0) continue;
        const prevEased = (s - 1) / (COLLISION_SAMPLE_COUNT - 1);
        if (!segmentEnvelopeReaches(e, prevEased, eased, obstacle)) continue;
        if (segmentCrosses(e, prevEased, eased, obstacle, SWEEP_REFINE_DEPTH)) {
          hits++;
          if (firstEasedT === null) firstEasedT = eased;
        }
      }
      centrePrev.copy(sampleWorldPos);
      gatePrev.copy(gateCur);
      havePrev = true;
    }
    return { hits, firstEasedT };
  }

  // Does the union of the two end boxes of this segment come near the obstacle at all?
  //
  // The envelope has to be built from the SAME extent the per-position test uses, or the gate
  // rejects segments the test would have flagged. That was live for a while: the envelope used
  // the part's box half-extents while the test used a sphere of the box's half DIAGONAL, which
  // is much larger, so the between-samples check was gated out of exactly the cases it exists
  // for. It only became visible once the pre-snap profile widened the mid-flight gaps between
  // samples and the tunnelling it was supposed to catch started happening.
  function gateHalf(e, half, out) {
    if (collisionProxyShape === 'sphere') return out.set(e.restRadius, e.restRadius, e.restRadius);
    return out.copy(half);
  }

  function segmentEnvelopeReaches(e, sA, sB, obstacle) {
    proxySample(e, sA, envA, envHalfA);
    gateHalf(e, envHalfA, envHalfA);
    proxySample(e, sB, envB, envHalfB);
    gateHalf(e, envHalfB, envHalfB);
    const minX = Math.min(envA.x - envHalfA.x, envB.x - envHalfB.x);
    const maxX = Math.max(envA.x + envHalfA.x, envB.x + envHalfB.x);
    if (maxX < obstacle.min.x || minX > obstacle.max.x) return false;
    const minY = Math.min(envA.y - envHalfA.y, envB.y - envHalfB.y);
    const maxY = Math.max(envA.y + envHalfA.y, envB.y + envHalfB.y);
    if (maxY < obstacle.min.y || minY > obstacle.max.y) return false;
    const minZ = Math.min(envA.z - envHalfA.z, envB.z - envHalfB.z);
    const maxZ = Math.max(envA.z + envHalfA.z, envB.z + envHalfB.z);
    return !(maxZ < obstacle.min.z || minZ > obstacle.max.z);
  }

  // Binary subdivision of one segment, testing real positions. Depth 3 gives up to 8
  // sub-positions, i.e. an effective 184 along the flight, but only inside segments whose
  // envelope already reached the obstacle.
  function segmentCrosses(e, sA, sB, obstacle, depth) {
    if (depth <= 0) return false;
    const mid = (sA + sB) / 2;
    proxySample(e, mid, midPos, midHalf);
    if (proxyOverlaps(e, midPos, midHalf, obstacle)) return true;
    return segmentCrosses(e, sA, mid, obstacle, depth - 1)
      || segmentCrosses(e, mid, sB, obstacle, depth - 1);
  }

  // --- Exact verification, as a closure so it can reuse the proxy machinery above --------
  //
  // Ten discrete poses, confirmed with real geometry, is not the same claim as "no real
  // contact along the whole path" — a piece can graze an obstacle for a moment that falls
  // between two of them, exactly the gap segmentCrosses above exists to close for the proxy
  // pass. Found by cross-referencing __debugAudit against this: a fallback piece (already
  // proven motionless — hidden, then jumped straight to its rest pose, never interpolated)
  // still showed up in the audit's own numbers, meaning something ELSE — a still-flying,
  // proxy-and-exact-"clean" piece — swept through it in a window this pass never sampled.
  //
  // So the SAME envelope-then-bisect coverage the proxy pass already relies on is reused here
  // verbatim for deciding WHERE to look — segmentEnvelopeReaches costs one box test and is
  // already tuned — and only the CONFIRMATION at a candidate midpoint is upgraded from a
  // proxy box test to a real triangle test.
  function poseExactAt(e, eased) {
    evaluatePath(e.part.position, e, arcProgressToParam(e, eased), false);
    if (flightStyle === 'float' && eased < 1) {
      e.part.position.addScaledVector(e.localUp, flightBobOffset(e, eased, flightStyle, arcHeightBase));
    }
    exactSampleQuat.copy(e.fromQuat).slerp(e.toQuat, rotationProgress(eased));
    e.part.quaternion.copy(exactSampleQuat);
    e.part.updateMatrixWorld(true);
  }

  function exactSegmentCrosses(e, sA, sB, bvhA, bvhC, depth) {
    if (depth <= 0) return false;
    const mid = (sA + sB) / 2;
    poseExactAt(e, mid);
    const hit = auditTrianglePenetration(bvhA, bvhC, exactMatrixScratch, exactPlaneScratch);
    if (hit.pairs > 0 && hit.depth > EXACT_VERIFY_TOL_LDU) return true;
    return exactSegmentCrosses(e, sA, mid, bvhA, bvhC, depth - 1)
      || exactSegmentCrosses(e, mid, sB, bvhA, bvhC, depth - 1);
  }

  // Does the candidate path currently applied to `e` (ctrl1/ctrl2/arc table already built by
  // the caller) hold up under real geometry against its nearby obstacles? Temporarily poses
  // both the moving part and whichever obstacles it is checked against, restoring every pose
  // it touches before returning — this runs mid-prepare, before parts are reset to their
  // scatter pose, so nothing here may leave a part somewhere the rest of prepare does not
  // expect.
  function exactVerifyCandidate(e, obstacles) {
    if (!MeshBVHClass) return true; // not loaded this run — behave exactly as before this existed
    const meshesA = collectExactMeshes(e.part);
    if (!meshesA.length) return true; // nothing to test against (e.g. a pure decal wrapper)
    const bvhA = meshesA.map((mesh) => ({ mesh, bvh: getExactBVH(mesh) }));
    const duration = perPartDuration * (e.durationScale || 1);

    const savedPoses = new Map();
    const savedSelf = { pos: e.part.position.clone(), quat: e.part.quaternion.clone() };
    const posePart = (part, pos, quat) => {
      if (!savedPoses.has(part)) savedPoses.set(part, { pos: part.position.clone(), quat: part.quaternion.clone() });
      part.position.copy(pos);
      part.quaternion.copy(quat);
      part.updateMatrixWorld(true);
    };

    let clean = true;
    try {
      outer:
      for (let s = 0; s < EXACT_VERIFY_SAMPLE_COUNT && clean; s++) {
        const eased = s / (EXACT_VERIFY_SAMPLE_COUNT - 1);
        poseExactAt(e, eased);
        const t = flightTimeForProgress(e, eased, easeFn);
        const absTime = e.delay + t * duration;

        for (const c of obstacles) {
          if (isLegalRestPair(e, c)) continue;
          const stillPiled = c.delay > absTime;
          if (stillPiled && eased < PILE_CLEARANCE_IGNORE_UNTIL) continue;
          const usable = stillPiled ? c.scatterBoxUsable : (absTime >= c.landTimeAbs && c.restBoxUsable);
          if (!usable) continue;
          if (eased >= SEATING_EXEMPT_FROM && e.mateEntries && e.mateEntries.has(c)) continue;
          const meshesC = collectExactMeshes(c.part);
          if (!meshesC.length) continue;
          const bvhC = meshesC.map((mesh) => ({ mesh, bvh: getExactBVH(mesh) }));
          const obstacleBox = stillPiled ? c.scatterWorldBox : c.restWorldBox;

          if (stillPiled) posePart(c.part, c.fromPos, c.fromQuat);
          else posePart(c.part, c.toPos, c.toQuat);

          const depth = auditTrianglePenetration(bvhA, bvhC, exactMatrixScratch, exactPlaneScratch);
          if (depth.pairs > 0 && depth.depth > EXACT_VERIFY_TOL_LDU) { clean = false; break outer; }

          // Gap coverage between this sample and the last, confirmed with real geometry — see
          // the note above this function for why the ten discrete points alone are not enough.
          if (s > 0) {
            const prevEased = (s - 1) / (EXACT_VERIFY_SAMPLE_COUNT - 1);
            if (segmentEnvelopeReaches(e, prevEased, eased, obstacleBox)
              && exactSegmentCrosses(e, prevEased, eased, bvhA, bvhC, SWEEP_REFINE_DEPTH)) {
              clean = false; break outer;
            }
            // exactSegmentCrosses left the moving part posed at whatever midpoint it last
            // tried; the next obstacle in this same discrete sample needs it back at `eased`.
            poseExactAt(e, eased);
          }
        }
      }
    } finally {
      savedPoses.forEach((saved, part) => {
        part.position.copy(saved.pos);
        part.quaternion.copy(saved.quat);
        part.updateMatrixWorld(true);
      });
      e.part.position.copy(savedSelf.pos);
      e.part.quaternion.copy(savedSelf.quat);
      e.part.updateMatrixWorld(true);
    }
    return clean;
  }

  // Raising the lift is the strongest lever but it moves only the FIRST control point, so
  // it cannot do much about a collision right at touchdown. Those need the SECOND control
  // point changed instead — a different approach side, or a shorter final slide. Candidates
  // are tried in order of how much each costs the look (extra height is invisible; another
  // approach side is still a legitimate direction; a shorter slide comes last because it
  // makes the direction read less clearly) and the search stops at the first clear one.
  //
  // If nothing is clear, the BEST-scoring candidate is restored rather than whichever was
  // tried last. Leaving the last one in place was a real defect: the final candidate is
  // the zero-length slide, which is precisely the shallow diagonal approach that clips
  // most — so unsolvable pieces were being parked in the worst available configuration.
  const baseStandoffOf = new Map(entries.map((e) => [e, e.standoff]));
  // Clearance chosen by the piece placed just before this one, so the sequence can be
  // kept continuous (see the candidate sort). Starts at the natural arc height.
  let prevLift = arcHeightBase;

  // Kurva sebelum ruas lurus terakhir tidak boleh memotong kotak gabungan keping yang sudah terpasang (ruas lurus berakhir
  // di luar kotak itu, jadi sisanya terbukti bebas). Kotak keping dipakai pada orientasi akhirnya.
  const bodyBox = new THREE.Box3();
  const bodyPos = new THREE.Vector3();
  const bodyHitsBuilt = (e) => {
    if (!e.disasmBuilt || e.disasmBuilt.isEmpty() || !e.restBoxUsable) return false;
    const last = e.legLen > 0 ? PATH_LEG_SPLIT : 0.9;
    for (let k = 0; k <= 24; k++) {
      evaluatePath(bodyPos, e, (k / 24) * last, true);
      bodyBox.copy(e.restWorldBox).translate(bodyPos.sub(e.restWorldOrigin));
      if (bodyBox.intersectsBox(e.disasmBuilt)) return true;
    }
    return false;
  };
  const processEntry = (e) => {
    if (!e.nearby || !e.nearby.length) return;

    const baseStandoff = baseStandoffOf.get(e);
    const baseLift = e.liftHeight;
    const ranking = e.approachRanking || [e.approachAxis];

    const candidates = [];
    // Arah bebas dari pembongkaran terbalik sudah terbukti dengan geometri sungguhan; sumbu lain yang proksinya "bersih" justru
    // pernah menembus tanpa terdeteksi (proxy-blind), jadi untuk keping ini hanya arah itu yang dicoba (tinggi angkat tetap naik).
    const planned = !!(e.disasmDir && !e.disasmStuck);
    const axesToTry = planned ? ranking.slice(0, 1) : ranking.slice(0, 3);
    for (let iter = 0; iter <= COLLISION_MAX_ITERATIONS; iter++) {
      const lift = baseLift + arcHeightBase * COLLISION_ARC_BUMP_FACTOR * iter;
      axesToTry.forEach((axis, axisRank) => candidates.push({ lift, axis, standoff: baseStandoff, axisRank }));
    }
    const maxLift = baseLift + arcHeightBase * COLLISION_ARC_BUMP_FACTOR * COLLISION_MAX_ITERATIONS;
    (planned ? [] : [0.55, 0.3, 0.12, 0]).forEach((factor) =>   // standoff dipendekkan memotong ruas lurus yang terbukti bebas
      candidates.push({ lift: maxLift, axis: ranking[0], standoff: baseStandoff * factor, axisRank: 0 })
    );
    if (planned && e.disasmBuilt && !e.disasmBuilt.isEmpty()) candidates.push({ lift: maxLift, axis: ranking[0], standoff: baseStandoff, axisRank: 0, crane: true });
    // Last: carry it over and lower it in. Offered only after every single-curve option has
    // failed, because a two-segment path is a bigger departure from the plain arc than any
    // amount of extra height, and most pieces never need it.
    if (detourEnabled && !planned) {   // detour memutus ruas lurus terakhir yang terbukti bebas
      axesToTry.forEach((axis, axisRank) => {
        DETOUR_HEIGHTS.forEach((factor) => candidates.push({
          lift: maxLift, axis, standoff: baseStandoff, axisRank,
          detour: arcHeightBase * factor,
        }));
      });
    }

    // Lowest clearance first, and for each height every plausible approach side before
    // adding more height — so a piece that just needed to come in from another side is not
    // handed extra height it does not need.
    //
    // Preferring the PREVIOUS piece's height instead was tried, to keep the sequence
    // continuous, and it backfired: it ratchets. Once any one piece needs the ceiling
    // value every later piece prefers that same value and never comes back down (94 of 95
    // pieces at maximum, vs 23 before). Perfectly smooth, but every brick swooping as high
    // as the worst case. Keeping the preference for the natural height and instead
    // narrowing the escalation range (see COLLISION_ARC_BUMP_FACTOR) is what makes the
    // sequence even without exaggerating every arc.
    candidates.sort((x, y) =>
      ((x.detour ? 1 : 0) - (y.detour ? 1 : 0)) ||
      (x.lift - y.lift) ||
      (x.axisRank - y.axisRank) ||
      (y.standoff - x.standoff) ||
      ((x.detour || 0) - (y.detour || 0))
    );

    const apply = (cfg) => {
      e.crane = false;
      e.liftHeight = cfg.lift;
      applyApproach(e, cfg.axis, cfg.standoff);
      applyFlightLift(e);
      if (cfg.detour) applyDetour(e, cfg.detour); else clearDetour(e);
      if (cfg.crane) applyCrane(e);
      // Rebuilt per candidate: the mapping depends on the curve's shape, and each
      // candidate reshapes it. Without this the search would score every candidate through
      // whichever shape happened to be measured last.
      buildArcLengthTable(e, presnapScale);
    };

    // Exact verification is skipped under the "spin" flight style: it poses the part with
    // only the base slerp, and spin multiplies in an extra tumble at runtime this does not
    // replicate. A pass that cannot see the real pose cannot answer for it — better to fall
    // back to proxy-only behaviour (unchanged from before this existed) than hand out a
    // verdict about a pose nobody will actually show.
    const canVerifyExact = exactVerifyEnabled && flightStyle !== 'spin';

    let best = null;
    let candidatesTried = 0;
    e.firstCandidateCost = Infinity;
    for (const cfg of candidates) {
      apply(cfg);
      // Unabridged for the first candidate: it is the baseline the "did escalating help at
      // all" test compares against, and an aborted count is not comparable.
      let cost = pathCost(e, best === null ? undefined : best.cost).hits;
      if (planned) { const bs = (window.__bodyStats = window.__bodyStats || { cand: 0, bodyHit: 0, noBuilt: 0 }); bs.cand++; if (!e.disasmBuilt) bs.noBuilt++; if (!e.crane && bodyHitsBuilt(e)) { bs.bodyHit++; cost += 1000; } }   // kurva menembus kotak rakitan sebelum ruas lurus terakhir
      if (e.firstCandidateCost === Infinity) e.firstCandidateCost = cost;
      if (cost === 0) {
        // The proxy calls this clean. Necessary, not sufficient — on the models this was
        // measured against, more than half of the pieces still genuinely clipping (9 of 16 on
        // Iron Man, 3 of 8 on the dump truck, both on their `random` layout) were ones the
        // proxy had already called clean.
        const exactClean = !canVerifyExact || exactVerifyCandidate(e, e.nearby);
        if (exactClean) {
          e.conflict = null;
          e.instantFallback = false;
          prevLift = cfg.lift;
          if (cfg.detour) lastDetourCount++;
          return;   // clear — keep it
        }
        // Proxy-blind: scored clean, was not. Still a legitimate candidate for the best-effort
        // fallback below — its proxy cost really is 0 — it just cannot be ACCEPTED outright.
      }
      if (best === null || cost < best.cost) best = { cfg, cost };
      // Tangga kandidat yang tidak memperbaiki apa pun dari kandidat pertama berarti bagian ini terkurung di tempat
      // tujuannya (lihat describeConflict: "enclosed"); sisa tangga hanya membuang waktu. Di model padat itu SEMUA
      // bagian dan satu prepare memakan lebih dari dua menit.
      candidatesTried++;
      if (candidatesTried >= STAGNATION_CANDIDATES && !(entries.length <= FULL_SEARCH_MAX_PARTS && avoidClipOn()) && best.cost >= e.firstCandidateCost) break;
    }
    apply(best.cfg);
    prevLift = best.cfg.lift;
    if (best.cfg.detour) lastDetourCount++;

    // The proxy never called anything definitively clean across the whole ladder. One more
    // check before giving up: the proxy is not only ever wrong by being blind (see above) —
    // a chunky bounding shape can also report a touch that the real, thinner geometry never
    // makes, so the best-SCORING candidate by proxy cost may still be genuinely clean. This is
    // what lets a piece the proxy search itself gave up on still fly, when reality is kinder
    // to it than the proxy was.
    const finalClean = canVerifyExact && exactVerifyCandidate(e, e.nearby);
    if (finalClean) {
      e.conflict = null;
      e.instantFallback = false;
      return;
    }

    // Nothing survives real geometry, in either direction, and verification actually ran
    // (the library was loaded and this flight style supports it). Forcing a flight through
    // the best-scoring candidate anyway would be a guess dressed up as a decision — the
    // search already knows every route it tried still makes contact. Reveal the piece in
    // place instead, the same zero-penetration mechanism Instant Snap already uses, rather
    // than animate a piece the search itself could not clear.
    //
    // Without verification (spin style, or the library still loading), behaviour is
    // unchanged from before this existed: the least-bad candidate is kept and flown anyway.
    e.instantFallback = canVerifyExact;

    // Nothing was clear. Keep the least-bad route, as before, but record what beat it —
    // and only when what remains is substantial.
    e.conflict = best.cost >= CONFLICT_MIN_HITS ? describeConflict(e, best) : null;
  };

  // Dijalankan berpotong-potong (~80 ms per giliran) supaya halaman tetap bisa digambar dan bilah kemajuan bergerak.
  let sliceStart = performance.now();
  for (let k = 0; k < dryRunOrder.length; k++) {
    processEntry(dryRunOrder[k]);
    if (performance.now() - sliceStart > SLICE_MS) {
      if (onProgress) onProgress((k + 1) / dryRunOrder.length);
      await yieldForPaint();
      if (shouldAbort && shouldAbort()) return false;
      sliceStart = performance.now();
    }
  }

  lastAssemblyConflicts = entries
    .filter((e) => e.conflict)
    .map((e) => ({ part: e.part.name || e.part.uuid, ...e.conflict }));

  // Which already-solid neighbours the chosen route still runs through, and whether any route
  // could have helped.
  function describeConflict(e, best) {
    // "Enclosed" is judged by whether the SEARCH could move the number, not by comparing rest
    // boxes. Box overlap looked like the obvious test and is worthless here: a brick pressed
    // onto the studs below it overlaps them by the full 4 LDU height of a stud, so on that
    // test essentially every stacked piece in every model is enclosed. Whereas if lifting the
    // piece higher and bringing it in from three different sides all score the same, the
    // obstruction is at the destination rather than on the way to it, and no reordering or
    // rerouting is going to help.
    const enclosed = best.cost >= e.firstCandidateCost;

    const blockers = [];
    let piledBlockers = 0;
    for (const c of e.nearby) {
      if (c.delay > e.delay) { piledBlockers++; continue; }
      if (blockers.length < 6) blockers.push(c.part.name || c.part.uuid);
    }
    return {
      reason: enclosed
        ? ASSEMBLY_CONFLICT.ENCLOSED
        : (blockers.length ? ASSEMBLY_CONFLICT.BLOCKED_BY_PLACED : ASSEMBLY_CONFLICT.BLOCKED_BY_PILE),
      residualHits: best.cost,
      sampleCount: COLLISION_SAMPLE_COUNT,
      axis: best.cfg.axis,
      liftHeight: +best.cfg.lift.toFixed(1),
      standoff: +best.cfg.standoff.toFixed(1),
      blockers,
      piledBlockers,
    };
  }
  return true;
}


// --- Jaminan tanpa tembus ---------------------------------------------------------------------
// Pencarian jalur memakai proksi (kotak/bola) dan tidak bisa menjamin apa-apa: pada keping yang terkurung ia
// memilih rute "paling sedikit buruk" lalu menerbangkannya menembus keping lain. Di sini dipakai ukuran yang
// sama dengan audit (segitiga sungguhan, pasangan yang memang bersentuhan saat jadi dikecualikan) pada jalur
// yang SUDAH final, lalu keping yang tetap menembus ditampilkan langsung di tempatnya (instantFallback, mekanisme
// yang sama dengan Instant Snap): tidak ada gerak, jadi tidak mungkin menembus.
const NOCLIP_MAX_PARTS = 500;
const NOCLIP_EXTRA_ROUNDS_BUDGET_MS = 25000;
const NOCLIP_SAMPLE_DENSITY = 1;   // kisi waktu lebih rapat dari audit: tembus sempit bisa jatuh di antara dua sampel
let noClipRunning = false;
// Cache kecil (entri terlama dibuang): ganti mode kamera / gaya rakit bolak-balik tidak boleh menghitung ulang yang sama.
const disasmCache = new Map();
const noClipCache = new Map();
function cacheRemember(map, key, value, max = 8) {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}
let lastDisasm = { used: false, stuck: 0, moved: 0, ms: 0, skipped: '' };
window.__disasmStats = () => lastDisasm;
let lastNoClipStats = { checked: false, fallback: 0, ms: 0, skipped: '' };
async function guaranteeNoClip(entries, opts = {}) {
  noClipRunning = true;
  try { return await guaranteeNoClipCore(entries, opts); } finally { noClipRunning = false; }
}
async function guaranteeNoClipCore(entries, { onProgress, shouldAbort } = {}) {
  lastNoClipStats = { checked: false, fallback: 0, ms: 0, skipped: 'start' };
  if (!noClipEl || !noClipEl.checked || !entries.length) { lastNoClipStats.skipped = 'nonaktif'; return; }
  if (entries.length > NOCLIP_MAX_PARTS) { lastNoClipStats.skipped = 'model ' + entries.length + ' keping > ' + NOCLIP_MAX_PARTS; return; }
  if (scatterLayoutEl.value === 'instant') { lastNoClipStats.skipped = 'layout instan'; return; }
  const t0 = performance.now();
  let MeshBVH;
  try { ({ MeshBVH } = await import('https://cdn.jsdelivr.net/npm/three-mesh-bvh@0.7.8/build/index.module.js')); } catch (err) { lastNoClipStats.skipped = 'pustaka BVH gagal dimuat'; return; }
  const durationOf = (e) => perPartDuration * (e.durationScale || 1);
  entries.forEach((e) => { e.landTimeAbs = e.delay + durationOf(e); });
  const bvhOf = entries.map((e) => auditCollectMeshes(e.part).map((mesh) => {
    if (!mesh.geometry.__collisionBVH) {
      let source = mesh.geometry;
      if (!source.index) {
        const pos = source.getAttribute('position');
        const wrapper = new THREE.BufferGeometry();
        wrapper.setAttribute('position', pos);
        const n = pos.count;
        const idx = n > 65535 ? new Uint32Array(n) : new Uint16Array(n);
        for (let k = 0; k < n; k++) idx[k] = k;
        wrapper.setIndex(new THREE.BufferAttribute(idx, 1));
        source = wrapper;
      }
      mesh.geometry.__collisionBVH = new MeshBVH(source);
    }
    return { mesh, bvh: mesh.geometry.__collisionBVH };
  }));
  const pairKey = (i, j) => (i < j ? i + ':' + j : j + ':' + i);
  const restPairs = new Set();
  entries.forEach((e, i) => {
    if (!e.restBoxUsable) return;
    for (let j = i + 1; j < entries.length; j++) {
      const c = entries[j];
      if (c.restBoxUsable && e.restWorldBox.intersectsBox(c.restWorldBox)) restPairs.add(pairKey(i, j));
    }
  });
  // Pasangan yang memang tersambung (as di velg, ban di velg) dikecualikan dari audit karena saat jadi memang saling
  // masuk. Tapi itu juga menyembunyikan ban yang menembus velg dari samping. Jadi kedalaman tiap pasangan diukur
  // sekali saat keping mendarat; sebuah penerbangan dianggap menembus kalau melewati kedalaman akhir itu.
  const restDepth = new Map();
  const restDepthOf = (i, j) => {
    const k = pairKey(i, j);
    return restDepth.has(k) ? restDepth.get(k) : null;
  };
  const times = new Set();
  entries.forEach((e) => {
    if (e.instantFallback) return;
    const dur = durationOf(e);
    const nU = AUDIT_UNIFORM_SAMPLES * NOCLIP_SAMPLE_DENSITY, nP = AUDIT_PRESNAP_SAMPLES * NOCLIP_SAMPLE_DENSITY;
    for (let s = 0; s < nU; s++) times.add(e.delay + dur * (s / (nU - 1)) * 0.9999);
    for (let s = 0; s < nP; s++) {
      const frac = 1 - AUDIT_PRESNAP_BAND + AUDIT_PRESNAP_BAND * (s / (nP - 1));
      times.add(e.delay + dur * frac * 0.9999);
    }
  });
  const sampleTimes = [...times].sort((a, b) => a - b);
  const clipping = new Set();
  {
    const mb = new THREE.Box3();
    const ob = new THREE.Box3();
    const ps = new THREE.Plane();
    const bm = new THREE.Matrix4();
    // Satu pose per bagian: tepat sebelum bagian itu mendarat (sisanya yang sudah mendarat berada di posisi jadi).
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.instantFallback || !e.restBoxUsable) continue;
      let any = false;
      for (let j = 0; j < entries.length; j++) if (j !== i && restPairs.has(pairKey(i, j))) { any = true; break; }
      if (!any) continue;
      const tl = e.delay + durationOf(e) * 0.9999;
      if (!window.__debugPoseAt(tl)) continue;
      mb.setFromObject(e.part);
      for (let j = 0; j < entries.length; j++) {
        if (j === i || !restPairs.has(pairKey(i, j))) continue;
        const c = entries[j];
        if (!(tl >= c.landTimeAbs) || !c.restBoxUsable) continue;
        ob.copy(c.restWorldBox);
        if (!mb.intersectsBox(ob)) continue;
        const d = auditTrianglePenetration(bvhOf[i], bvhOf[j], bm, ps);
        restDepth.set(pairKey(i, j) + '#' + i, d.pairs > 0 ? d.depth : 0);
      }
    }
  }
  const movingBox = new THREE.Box3();
  const obstacleBox = new THREE.Box3();
  const planeScratch = new THREE.Plane();
  const bvhMatrix = new THREE.Matrix4();
  const prevPhase = assemblyPhase;
  // Pose cepat: awalnya semua keping di tempat jadi; tiap titik waktu hanya keping yang sedang terbang yang di-pose lewat
  // stepSimulation (stepOnly), dan penghalang hanya diubah posenya saat statusnya berpindah (menunggu <-> mendarat).
  resetTurntable();
  const poseState = new Array(entries.length).fill('rest');
  const toRest = (j) => {
    if (poseState[j] === 'rest') return;
    const e = entries[j];
    e.part.position.copy(e.toPos); e.part.quaternion.copy(e.toQuat); e.part.scale.copy(e.restScale);
    e.part.updateMatrixWorld(true);
    poseState[j] = 'rest';
  };
  const toPile = (j) => {
    if (poseState[j] === 'pile') return;
    const e = entries[j];
    e.part.position.copy(e.fromPos); e.part.quaternion.copy(e.fromQuat); e.part.scale.copy(e.restScale);
    e.part.updateMatrixWorld(true);
    poseState[j] = 'pile';
  };
  entries.forEach((e) => { e.part.position.copy(e.toPos); e.part.quaternion.copy(e.toQuat); e.part.scale.copy(e.restScale); });
  model.updateMatrixWorld(true);
  const flying = new Set();
  const poseMoversAt = (time, moverIdx) => {
    // yang tadi terbang dan sekarang tidak: kembalikan ke tempat jadi
    flying.forEach((i) => { if (!moverIdx.has(i)) { poseState[i] = 'fly'; toRest(i); flying.delete(i); } });
    if (!moverIdx.size) return;
    const movers = [...moverIdx].map((i) => entries[i]);
    movers.forEach((e) => { e.landed = false; });
    assemblyPhase = 'playing';
    if (!explodeState) { assemblyPhase = prevPhase; return; }
    explodeState.elapsed = time;
    stepOnly = new Set(movers);
    try { stepSimulation(0, false); } finally { stepOnly = null; assemblyPhase = prevPhase; }
    moverIdx.forEach((i) => { entries[i].part.updateMatrixWorld(true); poseState[i] = 'fly'; flying.add(i); });
  };
  // Diulang sampai stabil: keping yang baru ditandai berubah dari terbang jadi muncul di tempat, dan itu bisa mengubah
  // keping lain yang diukur setelahnya, jadi hasil akhirnya diukur ulang pada keadaan yang sama dengan yang akan diputar.
  // Putaran lanjutan hanya menguji terhadap keping yang BARU ditandai (pose-nya sebagai penghalang berubah), bukan
  // seluruh pasangan lagi; progres satu bilah menerus (dulu kembali ke 0% tiap putaran).
  let newlyFlagged = null;
  // Berhenti saat stabil (tidak ada tanda baru). Reaksi berantai bisa panjang: di truk 130 keping, 3 putaran tidak cukup dan
  // 13 keping tembus tersisa. Putaran lanjutan murah karena hanya menguji terhadap keping yang baru ditandai.
  for (let pass = 0; pass < 2; pass++) {   // sisanya ditangani putaran luar (dengan reset), yang terbukti lebih ampuh
    const before = clipping.size;
    let sliceStart = performance.now();
    for (let s = 0; s < sampleTimes.length; s++) {
      const time = sampleTimes[s];
      const moverIdx = new Set();
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        if (e.instantFallback || clipping.has(i)) continue;
        const t = (time - e.delay) / durationOf(e);
        if (t > 0 && t < 1) moverIdx.add(i);
      }
      poseMoversAt(time, moverIdx);
      for (const i of moverIdx) {
        const e = entries[i];
        const t = (time - e.delay) / durationOf(e);
        movingBox.setFromObject(e.part);
        if (movingBox.isEmpty()) continue;
        for (let j = 0; j < entries.length; j++) {
          if (j === i) continue;
          if (newlyFlagged && !newlyFlagged.has(j)) continue;
          const joined = restPairs.has(pairKey(i, j));
          const c = entries[j];
          const stillPiled = c.delay > time;
          if (joined && (stillPiled || !(time >= c.landTimeAbs))) continue;   // pasangan yang belum ada tidak bisa ditembus
          if (stillPiled) {
            if (!c.scatterBoxUsable || t < PILE_CLEARANCE_IGNORE_UNTIL) continue;
            obstacleBox.copy(c.scatterWorldBox);
          } else if (time >= c.landTimeAbs && c.restBoxUsable) {
            obstacleBox.copy(c.restWorldBox);
          } else continue;
          if (!movingBox.intersectsBox(obstacleBox)) continue;
          if (stillPiled) toPile(j); else toRest(j);
          const depth = auditTrianglePenetration(bvhOf[i], bvhOf[j], bvhMatrix, planeScratch);
          const limit = joined ? (restDepth.get(pairKey(i, j) + '#' + i) || 0) + AUDIT_PENETRATION_THRESHOLD_LDU * 2 : AUDIT_PENETRATION_THRESHOLD_LDU;
          if (depth.pairs > 0 && depth.depth > limit) { clipping.add(i); e.noClipWhy = { j, name: c.part.name, time: +time.toFixed(3), t: +t.toFixed(3), depth: +depth.depth.toFixed(1), limit: +limit.toFixed(1), joined, stillPiled, jFall: !!c.instantFallback, pass, restricted: !!newlyFlagged }; break; }
        }
      }
      if (performance.now() - sliceStart > 80) {
        if (onProgress) onProgress(pass === 0 ? ((s + 1) / sampleTimes.length) * 0.8 : Math.min(0.99, 0.8 + 0.19 * ((pass - 1 + (s + 1) / sampleTimes.length) / 4)));
        await yieldForPaint();
        if (shouldAbort && shouldAbort()) { assemblyPhase = prevPhase; lastNoClipStats.skipped = 'dibatalkan'; return; }
        sliceStart = performance.now();
      }
    }

    const fresh = new Set();
    clipping.forEach((i) => { if (!entries[i].instantFallback) { entries[i].instantFallback = true; fresh.add(i); } });
    // Putaran berikutnya terbatas pada keping yang baru ditandai; bila itu tidak menemukan apa pun, satu putaran PENUH
    // memverifikasi (putaran terbatas terbukti melewatkan kasus di truk 130 keping). Berhenti saat putaran penuh bersih.
    if (fresh.size > 0) newlyFlagged = fresh;
    else if (newlyFlagged) newlyFlagged = null;
    else break;
  }
  assemblyPhase = prevPhase;
  lastNoClipStats = { checked: true, fallback: clipping.size, ms: Math.round(performance.now() - t0), skipped: '' };
}
window.__noClipStats = () => lastNoClipStats;
window.__turntableInfo = () => ({ follow: cameraFollowEl.checked, mode: cameraFollowModeEl.value, oblique: turntableOblique, camAz: turntableCamAz, moves: turntableMoves.map((m) => ({ ...m })), dir: buildDirectionEl.value });   // uji
window.__runNoClip = async () => { await guaranteeNoClip(explodeParts, {}); return lastNoClipStats; };   // uji: ulangi pemeriksaan pada keadaan sekarang

// --- Perencana pembongkaran terbalik (prototipe, baru probe pengukur) ---------------------------
// Bongkar model dari keping terakhir ke pertama. Untuk tiap keping, cari arah geser LURUS yang bebas sampai keluar
// dari keping-keping yang masih terpasang (geometri segitiga sungguhan, bukan kotak). Keping tanpa arah bebas berarti
// urutan salah: penghalangnya (yang terpasang lebih dulu) seharusnya dipasang SESUDAH keping ini.
const DISASM_DIRS = (() => {
  const dirs = [];
  const add = (x, y, z) => dirs.push(new THREE.Vector3(x, y, z).normalize());
  add(0, 1, 0); add(1, 0, 0); add(-1, 0, 0); add(0, 0, 1); add(0, 0, -1);
  [[1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1], [1, 0, 1], [1, 0, -1], [-1, 0, 1], [-1, 0, -1]].forEach((d) => add(...d));
  [[1, 1, 1], [1, 1, -1], [-1, 1, 1], [-1, 1, -1]].forEach((d) => add(...d));
  return dirs;   // tanpa arah ke bawah: lantai/rakitan di bawahnya menghalangi
})();
const DISASM_STEP_LDU = 1;
const DISASM_SWEEP_STEP = 4;
const ATTACH_ORDER_MAX_PARTS = 600;   // urutan ringan (aturan pegangan saja): murah, aktif untuk model sampai sebesar ini
let DISASM_MAX_PARTS = 200;   // biaya perencana naik cepat dengan jumlah keping; di atas ini dilewati (jalur lama)
// BVH per keping (dipakai bersama oleh probe dan perencana).
async function buildPartBVHs(entries) {
  const { MeshBVH } = await import('https://cdn.jsdelivr.net/npm/three-mesh-bvh@0.7.8/build/index.module.js');
  return entries.map((e) => auditCollectMeshes(e.part).map((mesh) => {
    if (!mesh.geometry.__collisionBVH) {
      let source = mesh.geometry;
      if (!source.index) {
        const pos = source.getAttribute('position');
        const wrapper = new THREE.BufferGeometry();
        wrapper.setAttribute('position', pos);
        const n = pos.count;
        const idx = n > 65535 ? new Uint32Array(n) : new Uint16Array(n);
        for (let k = 0; k < n; k++) idx[k] = k;
        wrapper.setIndex(new THREE.BufferAttribute(idx, 1));
        source = wrapper;
      }
      mesh.geometry.__collisionBVH = new MeshBVH(source);
    }
    return { mesh, bvh: mesh.geometry.__collisionBVH };
  }));
}
async function disassemblyProbe(entries, { orderEntries = null } = {}) {
  const t0 = performance.now();
  const bvhOf = await buildPartBVHs(entries);
  // Semua keping di pose jadi.
  entries.forEach((e) => {
    e.part.position.copy(e.toPos); e.part.quaternion.copy(e.toQuat); e.part.scale.copy(e.restScale); e.part.visible = true;
  });
  model.updateMatrixWorld(true);
  const boxOf = entries.map((e) => new THREE.Box3().setFromObject(e.part));
  const mb = new THREE.Box3(), swept = new THREE.Box3(), tmpBox = new THREE.Box3();
  const bm = new THREE.Matrix4(), ps = new THREE.Plane();
  const o3 = new THREE.Vector3(), t3 = new THREE.Vector3();
  const slotOf = new Map(order.map((e, k) => [e, k]));
  const exitDist = modelMaxDim * 0.7;
  const result = { total: order.length, free: 0, blocked: [], dirHist: {}, ms: 0 };
  const stat = (name) => { result.dirHist[name] = (result.dirHist[name] || 0) + 1; };
  const baseDepth = new Map();   // kedalaman tumpang tindih awal (sambungan yang memang menyatu)

  for (let k = order.length - 1; k >= 0; k--) {
    const e = order[k]; const i = idxOf.get(e);
    const remaining = [];   // keping yang masih terpasang saat e dilepas
    for (let m = 0; m < k; m++) remaining.push(idxOf.get(order[m]));
    // Kedalaman awal dengan tiap keping yang kotaknya beririsan.
    const near0 = [];
    remaining.forEach((j) => {
      if (!boxOf[i].intersectsBox(boxOf[j])) return;
      const d = auditTrianglePenetration(bvhOf[i], bvhOf[j], bm, ps);
      baseDepth.set(i + ':' + j, d.pairs > 0 ? d.depth : 0);
    });
    // Satuan geser dalam ruang induk.
    o3.set(0, 0, 0).applyMatrix4(e.invParent);
    let bestDir = -1; let bestBlockers = null;
    for (let di = 0; di < DISASM_DIRS.length; di++) {
      const dir = DISASM_DIRS[di];
      t3.copy(dir).applyMatrix4(e.invParent).sub(o3);   // geser lokal per 1 satuan dunia
      swept.copy(boxOf[i]);
      tmpBox.copy(boxOf[i]).translate(o3.set(dir.x * exitDist, dir.y * exitDist, dir.z * exitDist));
      swept.union(tmpBox);
      o3.set(0, 0, 0).applyMatrix4(e.invParent);
      const cands = remaining.filter((j) => swept.intersectsBox(boxOf[j]));
      const blockers = new Set();
      for (const j of cands) {
        // Selang jarak di mana kotak e (digeser) beririsan dengan kotak j.
        let lo = 0, hi = exitDist;
        const a = boxOf[i], b = boxOf[j];
        for (const ax of ['x', 'y', 'z']) {
          const v = dir[ax];
          if (Math.abs(v) < 1e-9) { if (a.max[ax] < b.min[ax] || a.min[ax] > b.max[ax]) { lo = 1; hi = 0; } continue; }
          const s1 = (b.min[ax] - a.max[ax]) / v, s2 = (b.max[ax] - a.min[ax]) / v;
          lo = Math.max(lo, Math.min(s1, s2)); hi = Math.min(hi, Math.max(s1, s2));
        }
        if (lo > hi) continue;
        const allow = (baseDepth.get(i + ':' + j) || 0) + AUDIT_PENETRATION_THRESHOLD_LDU;
        const from = Math.max(0, Math.floor(lo / DISASM_STEP_LDU) * DISASM_STEP_LDU);
        let hit = false;
        for (let s = from; s <= hi + DISASM_STEP_LDU; s += DISASM_STEP_LDU) {
          e.part.position.copy(e.toPos).addScaledVector(t3, s);
          e.part.updateMatrixWorld(true);
          const d = auditTrianglePenetration(bvhOf[i], bvhOf[j], bm, ps);
          if (d.pairs > 0 && d.depth > allow) { hit = true; break; }
        }
        if (hit) { blockers.add(j); }
      }
      e.part.position.copy(e.toPos); e.part.updateMatrixWorld(true);
      if (!blockers.size) { bestDir = di; bestBlockers = null; break; }
      if (!bestBlockers || blockers.size < bestBlockers.size) { bestBlockers = blockers; }
    }
    if (bestDir >= 0) { result.free++; stat(bestDir); }
    else result.blocked.push({ slot: k, part: e.part.name, blockers: [...bestBlockers].map((j) => entries[j].part.name + '@' + slotOf.get(entries[j])) });
  }
  result.ms = Math.round(performance.now() - t0);
  entries.forEach((e) => { e.part.position.copy(e.fromPos); e.part.quaternion.copy(e.fromQuat); });
  model.updateMatrixWorld(true);
  return result;
}
window.__disasmProbe = () => disassemblyProbe(explodeParts);
window.__lab = { get auditWorldVertices() { return auditWorldVertices; }, get auditVertexBuckets() { return auditVertexBuckets; }, get auditMinVertexDistance() { return auditMinVertexDistance; }, get computeRackFit() { return computeRackFit; }, get rack() { return rack; }, buildPartBVHs, auditTrianglePenetration, THREE, perPartDuration: () => perPartDuration, explodeParts: () => explodeParts };   // alat bantu uji

/**
 * Urutan rakit dari pembongkaran terbalik, greedy. Dari model utuh, berulang: lepas keping yang BISA keluar lurus tanpa
 * menyentuh keping yang tersisa (segitiga sungguhan) dan tidak membuat keping tersisa melayang. Pilih yang paling akhir
 * dalam urutan lama supaya urutan lama bergeser seminimal mungkin. Urutan rakit = kebalikan urutan lepas. Jika tak ada
 * keping yang bisa dilepas (saling mengunci), keping dengan slot terakhir dilepas paksa dan dicatat di `stuck`.
 * Mengembalikan juga arah bebas dan jarak keluarnya untuk tiap keping (dunia), dipakai sebagai lintasan akhir.
 */
// sweeps = false: hanya aturan pegangan (tiap keping dipasang sesudah keping yang menyentuhnya, lampu/klip sesudah penopangnya),
// tanpa uji sapuan lintasan. Cepat (tanpa BVH) dan memperbaiki keping yang terpasang melayang; tidak menjamin bebas tembus.
async function planDisassemblyOrder(entries, order, { supportGraph, contactGraph, isGrounded, shouldAbort = null, onProgress = null, sweeps = true } = {}) {
  const t0 = performance.now();
  const n = order.length;
  const bvhOf = sweeps ? await buildPartBVHs(entries) : null;
  const idxOf = new Map(entries.map((e, i) => [e.part, i]));
  const saved = entries.map((e) => [e.part.position.clone(), e.part.quaternion.clone(), e.part.scale.clone(), e.part.visible]);
  entries.forEach((e) => {
    e.part.position.copy(e.toPos); e.part.quaternion.copy(e.toQuat); e.part.scale.copy(e.restScale); e.part.visible = true;
  });
  model.updateMatrixWorld(true);
  const boxOf = entries.map((e) => new THREE.Box3().setFromObject(e.part));
  const bm = new THREE.Matrix4(), ps = new THREE.Plane();
  const swept = new THREE.Box3(), tmpBox = new THREE.Box3();
  const o3 = new THREE.Vector3(), t3 = new THREE.Vector3();
  const exitDist = modelMaxDim * 0.7;
  const STEP = DISASM_SWEEP_STEP;   // 2 aman terhadap dua dinding tipis (1,6 + 1,6); lebih besar lebih cepat, sisanya ditangkap pemeriksaan eksak
  const baseDepth = new Map();
  const baseOf = (i, j) => {
    const k = i * 100000 + j;
    let v = baseDepth.get(k);
    if (v === undefined) {
      const tb = performance.now();
      const d = auditTrianglePenetration(bvhOf[i], bvhOf[j], bm, ps);
      v = d.pairs > 0 ? d.depth : 0;
      baseDepth.set(k, v);
      prof.bases++; prof.baseMs += performance.now() - tb;
    }
    return v;
  };
  const prof = { sweeps: 0, steps: 0, skips: 0, bases: 0, baseMs: 0, stepMs: 0 };
  window.__disasmProf = prof;
  const alive = new Set(entries.map((_e, i) => i));
  const slotOld = new Map(order.map((part, k) => [idxOf.get(part), k]));
  const byOldDesc = order.map((part) => idxOf.get(part)).reverse();
  // Satu arah: bebas (kembalikan jarak keluar) atau terhalang oleh keping pertama yang ditemui.
  const trySweep = (i, dir) => {
    prof.sweeps++;
    const e = entries[i];
    o3.set(0, 0, 0).applyMatrix4(e.invParent);
    t3.copy(dir).applyMatrix4(e.invParent).sub(o3);
    tmpBox.copy(boxOf[i]).translate(new THREE.Vector3(dir.x * exitDist, dir.y * exitDist, dir.z * exitDist));
    swept.copy(boxOf[i]).union(tmpBox);
    const cands = [];
    alive.forEach((j) => {
      if (j === i || !swept.intersectsBox(boxOf[j])) return;
      let lo = 0, hi = exitDist;
      const a = boxOf[i], b = boxOf[j];
      for (const ax of ['x', 'y', 'z']) {
        const v = dir[ax];
        if (Math.abs(v) < 1e-9) { if (a.max[ax] < b.min[ax] || a.min[ax] > b.max[ax]) { lo = 1; hi = 0; } continue; }
        const s1 = (b.min[ax] - a.max[ax]) / v, s2 = (b.max[ax] - a.min[ax]) / v;
        lo = Math.max(lo, Math.min(s1, s2)); hi = Math.min(hi, Math.max(s1, s2));
      }
      if (lo <= hi) cands.push([j, lo, hi, baseOf(i, j) + AUDIT_PENETRATION_THRESHOLD_LDU]);   // ambang diukur di pose awal
    });
    cands.sort((p, q) => p[1] - q[1]);
    let clear = 0;
    let blocker = -1;
    for (const [j, lo, hi, allow] of cands) {
      for (let s = Math.max(0, Math.floor(lo / STEP) * STEP); s <= hi + STEP; s += STEP) {
        const ts = performance.now();
        e.part.position.copy(e.toPos).addScaledVector(t3, s);
        e.part.updateMatrixWorld(true);
        const d = auditTrianglePenetration(bvhOf[i], bvhOf[j], bm, ps);
        prof.steps++; prof.stepMs += performance.now() - ts;
        if (d.pairs > 0 && d.depth > allow) { blocker = j; break; }
      }
      if (blocker >= 0) break;
      clear = Math.max(clear, hi);
    }
    e.part.position.copy(e.toPos); e.part.updateMatrixWorld(true);
    if (blocker < 0) {
      // Lurus sampai keping keluar dari SELURUH kotak rakitan yang sudah terpasang, bukan hanya dari keping yang bersinggungan:
      // kurva yang datang sesudah titik itu tidak lagi bisa masuk dari sisi yang menembus model.
      if (!aliveUnionBox.isEmpty()) {
        let lo = -Infinity, hi = Infinity;
        for (const ax of ['x', 'y', 'z']) {
          const v = dir[ax];
          if (Math.abs(v) < 1e-9) { if (boxOf[i].max[ax] < aliveUnionBox.min[ax] || boxOf[i].min[ax] > aliveUnionBox.max[ax]) { lo = 1; hi = 0; } continue; }
          const s1 = (aliveUnionBox.min[ax] - boxOf[i].max[ax]) / v, s2 = (aliveUnionBox.max[ax] - boxOf[i].min[ax]) / v;
          lo = Math.max(lo, Math.min(s1, s2)); hi = Math.min(hi, Math.max(s1, s2));
        }
        if (lo <= hi && hi > 0) clear = Math.max(clear, Math.min(hi + 2, modelMaxDim * 1.2));
      }
      return { clear };
    }
    return { blocker };
  };
  const blockedBy = new Map();   // i -> Set(j): sampai salah satunya lepas, hasil uji i tidak berubah
  const dirBlocker = entries.map(() => new Array(DISASM_DIRS.length).fill(-1));   // penghalang per arah (geometri statis)
  const freeDirOf = new Map();
  const aliveUnionBox = new THREE.Box3();
  const findFree = (i) => {
    if (!sweeps) return true;   // mode ringan: tidak ada uji lintasan
    aliveUnionBox.makeEmpty();
    alive.forEach((j) => { if (j !== i) aliveUnionBox.union(boxOf[j]); });
    const waits = new Set();
    for (let di = 0; di < DISASM_DIRS.length; di++) {
      const known = dirBlocker[i][di];
      if (known >= 0 && alive.has(known)) { waits.add(known); continue; }   // masih terhalang oleh keping yang sama
      const r = trySweep(i, DISASM_DIRS[di]);
      if (r.blocker === undefined) { dirBlocker[i][di] = -1; freeDirOf.set(i, { dir: DISASM_DIRS[di], clear: r.clear, built: aliveUnionBox.clone() }); blockedBy.delete(i); return true; }
      dirBlocker[i][di] = r.blocker;
      waits.add(r.blocker);
    }
    blockedBy.set(i, waits);
    return false;
  };
  // Sentuhan permukaan sebenarnya (jarak <= 2 LDU), sama dengan ukuran metrik "detached": keping yang dipasang belakangan
  // dibandingkan dengan keping yang sudah terpasang. Graf kontak berbasis kotak terlalu longgar untuk ini.
  const vertsOf = new Map(), bucketsOf = new Map();
  const vertsFor = (i) => { if (!vertsOf.has(i)) vertsOf.set(i, auditWorldVertices(entries[i].part, [])); return vertsOf.get(i); };
  // Kunci angka (bukan teks) dan hanya titik di dalam kotak keping lawan yang diperiksa: kunci teks untuk ratusan ribu titik
  // dan 27 pencarian per titik adalah biaya terbesar urutan ringan (dulu ±4 detik untuk 112 keping).
  const CELL = Math.max(AUDIT_PENETRATION_THRESHOLD_LDU, 1e-3);
  const cellKey = (cx, cy, cz) => ((cx * 73856093) ^ (cy * 19349663) ^ (cz * 83492791));
  const bucketsFor = (i) => {
    let m = bucketsOf.get(i);
    if (m) return m;
    m = new Map();
    const v = vertsFor(i);
    for (let k = 0; k < v.length; k += 3) {
      const key = cellKey(Math.floor(v[k] / CELL), Math.floor(v[k + 1] / CELL), Math.floor(v[k + 2] / CELL));
      const list = m.get(key);
      if (list) list.push(k); else m.set(key, [k]);
    }
    bucketsOf.set(i, m);
    return m;
  };
  const expBoxOf = boxOf.map((b) => b.clone().expandByScalar(CELL));
  const limSq = AUDIT_PENETRATION_THRESHOLD_LDU * AUDIT_PENETRATION_THRESHOLD_LDU;
  const oneWayTouch = (a, b) => {
    const va = vertsFor(a), vb = vertsFor(b), bk = bucketsFor(b), eb = expBoxOf[b];
    for (let k = 0; k < va.length; k += 3) {
      const x = va[k], y = va[k + 1], z = va[k + 2];
      if (x < eb.min.x || x > eb.max.x || y < eb.min.y || y > eb.max.y || z < eb.min.z || z > eb.max.z) continue;
      const cx = Math.floor(x / CELL), cy = Math.floor(y / CELL), cz = Math.floor(z / CELL);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const list = bk.get(cellKey(cx + dx, cy + dy, cz + dz));
        if (!list) continue;
        for (let q = 0; q < list.length; q++) {
          const w = list[q];
          const ex = vb[w] - x, ey = vb[w + 1] - y, ez = vb[w + 2] - z;
          if (ex * ex + ey * ey + ez * ez <= limSq) return true;
        }
      }
    }
    return false;
  };
  const nbOf = entries.map((_e, i) => {
    const list = [];
    const bx = boxOf[i].clone().expandByScalar(AUDIT_PENETRATION_THRESHOLD_LDU);
    for (let j = 0; j < entries.length; j++) if (j !== i && bx.intersectsBox(boxOf[j])) list.push(j);
    return list;
  });
  const touchCache = new Map();
  const touches = (i, j) => {   // simetris: i dan j bersentuhan dalam 2 LDU
    const lo = i < j ? i : j, hi = i < j ? j : i;
    const k = lo * 100000 + hi;
    let v = touchCache.get(k);
    if (v === undefined) { v = oneWayTouch(lo, hi) || oneWayTouch(hi, lo); touchCache.set(k, v); }
    return v;
  };
  // Keping yang dari awal tidak menyentuh apa pun dalam 2 LDU (lampu, klip, aksesori) tetap harus dipasang SESUDAH keping
  // terdekat yang menyentuh sesuatu, kalau tidak ia tampak melayang di udara (lampu atap sebelum kabinnya). Penopang = keping
  // bersentuhan terdekat (jarak kotak <= 24 LDU); penopang tidak boleh dilepas lebih dulu daripada keping yang bergantung padanya.
  const _tA = performance.now();
  const touchAnyArr = entries.map((_e, i) => nbOf[i].some((j) => touches(i, j)));
  const _tB = performance.now();
  const anchorOf = new Array(entries.length).fill(-1);
  const dependents = entries.map(() => []);
  const boxGap = (a, b) => Math.hypot(
    Math.max(0, a.min.x - b.max.x, b.min.x - a.max.x),
    Math.max(0, a.min.y - b.max.y, b.min.y - a.max.y),
    Math.max(0, a.min.z - b.max.z, b.min.z - a.max.z));
  entries.forEach((_e, i) => {
    if (touchAnyArr[i]) return;
    let best = -1, bestD = Infinity;
    for (let j = 0; j < entries.length; j++) {
      if (j === i || !touchAnyArr[j]) continue;
      const d = boxGap(boxOf[i], boxOf[j]);
      if (d < bestD) { bestD = d; best = j; }
    }
    if (best >= 0 && bestD <= 24) { anchorOf[i] = best; dependents[best].push(i); }
  });
  window.__disasmAnchors = anchorOf.filter((a) => a >= 0).length;
  window.__disasmAnchorOf = anchorOf;
  // Keterhubungan ke tanah: graf sentuhan + ikatan penopang. B0 = keping yang pada model jadi tersambung ke keping bertanah.
  // Di tiap tahap, semua keping B0 yang sudah terpasang harus tetap tersambung ke keping bertanah lewat rantai sentuhan;
  // kalau tidak, ia (atau kelompoknya) terpasang melayang walau menyentuh keping lain.
  const adjG = entries.map(() => []);
  entries.forEach((_e, i) => nbOf[i].forEach((j) => { if (touches(i, j) || touches(j, i)) adjG[i].push(j); }));
  anchorOf.forEach((a, i) => { if (a >= 0) { adjG[i].push(a); adjG[a].push(i); } });
  const _tC = performance.now();
  const groundedArr = entries.map((e) => !!isGrounded(e.part));
  const inB0 = new Uint8Array(entries.length);
  {
    const st = [];
    groundedArr.forEach((g, i) => { if (g) { inB0[i] = 1; st.push(i); } });
    while (st.length) { const x = st.pop(); for (const y of adjG[x]) if (!inB0[y]) { inB0[y] = 1; st.push(y); } }
  }
  // Titik putus: keping yang bila dilepas memutus keping B0 lain dari tanah. Satu penelusuran (Tarjan) untuk SEMUA keping di tiap
  // langkah lepas, bukan satu penelusuran per kandidat (dulu ±7 detik untuk 112 keping). Tanah = simpul akar maya.
  const artPoint = new Uint8Array(entries.length);
  let artDirty = true;
  const recomputeArticulation = () => {
    const N = entries.length;
    const ROOT = N;   // simpul akar maya = tanah; terhubung ke semua keping B0 bertanah yang masih ada
    artPoint.fill(0);
    const disc = new Int32Array(N + 1).fill(-1), low = new Int32Array(N + 1);
    let timer = 1;
    const groundedAlive = [];
    alive.forEach((g) => { if (inB0[g] && groundedArr[g]) groundedAlive.push(g); });
    const visit = (u, parent) => {
      disc[u] = low[u] = timer++;
      const nbrs = u === ROOT ? groundedAlive : adjG[u];
      const consider = (v) => {
        if (v === parent) return;
        if (disc[v] === -1) {
          visit(v, u);
          low[u] = Math.min(low[u], low[v]);
          if (u !== ROOT && low[v] >= disc[u]) artPoint[u] = 1;   // subpohon v hanya tersambung ke tanah lewat u
        } else {
          low[u] = Math.min(low[u], disc[v]);
        }
      };
      for (const v of nbrs) { if (alive.has(v) && inB0[v]) consider(v); }
      if (u !== ROOT && groundedArr[u]) consider(ROOT);   // keping bertanah juga terhubung ke akar
    };
    visit(ROOT, -1);
    artDirty = false;
  };
  const staysConnected = (p) => {
    if (artDirty) recomputeArticulation();
    return !artPoint[p];
  };
  // Boleh dilepas (dipasang paling akhir dari yang tersisa) tanpa membuat keping lain melayang?
  const detachable = (p) => {
    const part = entries[p].part;
    if (anchorOf[p] >= 0 && !alive.has(anchorOf[p])) return false;   // harus dipasang sesudah penopangnya
    for (const q of dependents[p]) if (alive.has(q)) return false;   // masih ada keping tanpa sentuhan yang bergantung padanya
    // p sendiri harus menyentuh sesuatu yang tersisa, kecuali ia keping pertama.
    // Keping yang dari awal tidak menyentuh apa pun (klip, aksesori) dikecualikan: tidak ada urutan yang bisa memperbaikinya.
    if (alive.size > 1 && nbOf[p].some((j) => touches(p, j)) && !nbOf[p].some((j) => alive.has(j) && touches(p, j))) return false;
    for (const q of nbOf[p]) {
      if (!alive.has(q)) continue;
      const sup = supportGraph.get(entries[q].part);
      if (sup && sup.has(part)) return false;   // q bertumpu pada p
      if (alive.size > 2 && touches(q, p) && !nbOf[q].some((j) => j !== p && alive.has(j) && touches(q, j))) return false;   // p satu-satunya pegangan q
    }
    if (alive.size > 2 && inB0[p] && !staysConnected(p)) return false;   // melepas p memutus keping lain dari tanah
    return true;
  };
  window.__planPhases = { setupMs: Math.round(_tA - t0), touchAnyMs: Math.round(_tB - _tA), adjMs: Math.round(_tC - _tB), touchPairs: touchCache.size };
  const removal = [];   // urutan lepas
  const stuck = [];
  let tick = 0;
  let sliceT = performance.now();
  while (alive.size) {
    let pick = -1;
    for (const i of byOldDesc) {
      if (!alive.has(i)) continue;
      const waits = blockedBy.get(i);
      if (waits) { let changed = false; waits.forEach((j) => { if (!alive.has(j)) changed = true; }); if (!changed) continue; }
      if (!detachable(i)) continue;
      if (findFree(i)) { pick = i; break; }
    }
    if (pick < 0) {
      // Saling mengunci: lepas paksa yang paling akhir dalam urutan lama yang masih boleh dilepas (kalau tak ada, yang paling akhir).
      for (const i of byOldDesc) { if (alive.has(i) && detachable(i)) { pick = i; break; } }
      if (pick < 0) for (const i of byOldDesc) { if (alive.has(i)) { pick = i; break; } }
      if (!stuck.length) {
        let nd = 0, bl = 0; const names = [];
        alive.forEach((i) => { if (!detachable(i)) nd++; else { bl++; if (names.length < 12) names.push(entries[i].part.name + '@' + slotOld.get(i)); } });
        const top = [];
        for (const i of byOldDesc) {
          if (!alive.has(i) || top.length >= 14) continue;
          const w = blockedBy.get(i);
          top.push(entries[i].part.name + '@' + slotOld.get(i) + ' det=' + detachable(i) + ' blk=' + (w ? [...w].map((j) => entries[j].part.name + '@' + slotOld.get(j)).join('|') : '-'));
        }
        window.__disasmFirstStuck = { removed: removal.length, alive: alive.size, notDetachable: nd, detachableButBlocked: bl, top };
      }
      stuck.push(pick);
    }
    alive.delete(pick);
    artDirty = true;
    removal.push(pick);
    ++tick;
    // Beri halaman kesempatan menggambar, tetapi per potongan waktu (bukan per 4 keping): tiap jeda menunggu satu frame penuh.
    if (shouldAbort && performance.now() - sliceT > 80) { await yieldForPaint(); sliceT = performance.now(); if (shouldAbort()) break; }
    if (onProgress && tick % 8 === 0) onProgress(removal.length / n);
  }
  if (window.__planPhases) window.__planPhases.loopMs = Math.round(performance.now() - t0 - window.__planPhases.setupMs - window.__planPhases.touchAnyMs - window.__planPhases.adjMs);
  entries.forEach((e, i) => { e.part.position.copy(saved[i][0]); e.part.quaternion.copy(saved[i][1]); e.part.scale.copy(saved[i][2]); e.part.visible = saved[i][3]; });
  model.updateMatrixWorld(true);
  const newOrder = removal.slice().reverse().map((i) => entries[i].part);
  let moved = 0;
  newOrder.forEach((part, k) => { if (slotOld.get(idxOf.get(part)) !== k) moved++; });
  return { order: newOrder, stuck: stuck.map((i) => entries[i].part), freeDir: freeDirOf, moved, ms: Math.round(performance.now() - t0) };
}
window.__disasmPlan = async () => {
  const entries = explodeParts;
  const order = entries.map((e, i) => [e, i]).sort((a, b) => (a[0].delay - b[0].delay) || (a[1] - b[1])).map((x) => x[0].part);
  const r = await planDisassemblyOrder(entries, order, window.__disasmGraphs || {});
  window.__disasmLast = r;
  return { n: order.length, stuck: r.stuck.length, first: window.__disasmFirstStuck, moved: r.moved, ms: r.ms, prof: window.__disasmProf };
};


// Even out the pace along each finished path. Deliberately a separate pass AFTER the
// search: the search reshapes the curve many times per piece, and the table only needs to
// describe the shape that was actually kept.
function buildArcLengthTables(entries, presnapScale) {
  // NOT entries.forEach(buildArcLengthTable): forEach passes the array INDEX as the second
  // argument, which would silently become the pre-snap scale.
  entries.forEach((e) => buildArcLengthTable(e, presnapScale));
}

// Prepare yang berat tidak boleh membekukan halaman diam-diam: overlay pemuatan (sama seperti saat impor) tampil
// selama menyiapkan rakitan, dengan bilah kemajuan nyata. Dipanggil dari "Ulangi", ganti gaya/arah/tata letak, dst.
// Kalau ada prepare lain mulai sementara yang ini masih berjalan, yang lama berhenti begitu sadar (prepareGeneration).
// Beberapa keping sekaligus: urutan rakit tetap sama, tetapi keping berurutan dikelompokkan dan satu kelompok terbang
// bersamaan. Di dalam kelompok ada selisih kecil antar keping (gelombang, bukan serempak kaku), dan keping yang
// datang kemudian dalam urutan tetap mendarat sedikit lebih lambat, jadi keping yang bertumpu pada yang lain di
// kelompok yang sama tidak mendahuluinya.
const BATCH_STAGGER_RATIO = 0.05;   // x durasi terbang per keping
const AUTO_BATCH_PARTS_PER_STEP = 120;
const AUTO_BATCH_MAX = 16;
const RACK_MAX_BATCH = 8;   // rak punya sel terbatas: satu kelompok tidak boleh memuat lebih banyak jenis daripada sel
let lastBatchGroups = 0;
/**
 * Kelompokkan keping yang terbang bersamaan hanya bila saling bebas, supaya tidak ada keping yang tembus keping lain di
 * tujuan atau di tengah jalan. Syarat satu keping boleh masuk kelompok: semua tetangganya (sentuh/tumpu/sambungan) yang
 * lebih dulu dalam urutan sudah terpasang di kelompok sebelumnya, tidak ada tetangga di kelompok yang sama, dan kotak
 * tujuannya (diperlebar) tidak beririsan dengan anggota kelompok. Urutan tetap valid; hanya sedikit digeser maju.
 */
function groupIndependentBatches(order, batchSize, { supportGraph, contactGraph, connectionAxisByPair, medianDim }) {
  const margin = Math.max(medianDim, 1) * 0.25;   // terukur di mobil 201 keping: 77 -> 52 langkah dengan tembus yang sama
  const pos = new Map(order.map((p, i) => [p, i]));
  const boxes = new Map(order.map((p) => [p, getRestWorldAABB(p).clone().expandByScalar(margin * 0.5)]));
  const neighboursOf = (p) => {
    const set = new Set();
    const c = contactGraph.get(p); if (c) c.forEach((x) => set.add(x));
    const sp = supportGraph.get(p); if (sp) sp.forEach((x) => set.add(x));
    const ax = connectionAxisByPair.get(p); if (ax) ax.forEach((_e, o) => set.add(o));
    return set;
  };
  const nb = new Map(order.map((p) => [p, neighboursOf(p)]));
  const remaining = order.slice();
  const placed = new Set();
  const out = [];
  const groupSizes = [];
  const WINDOW = Math.max(batchSize * 6, 24);
  while (remaining.length) {
    const batch = [];
    const taken = [];
    for (let i = 0; i < remaining.length && i < WINDOW && batch.length < batchSize; i++) {
      const part = remaining[i];
      const myPos = pos.get(part);
      let ok = true;
      for (const o of nb.get(part)) {
        if (batch.includes(o)) { ok = false; break; }
        if (!placed.has(o) && pos.get(o) < myPos) { ok = false; break; }
      }
      if (ok) {
        const box = boxes.get(part);
        for (const m of batch) { if (boxes.get(m).intersectsBox(box)) { ok = false; break; } }
      }
      if (ok) { batch.push(part); taken.push(i); }
      else if (i === 0) { batch.push(part); taken.push(i); }   // keping pertama selalu boleh (menjamin kemajuan)
    }
    for (let k = taken.length - 1; k >= 0; k--) remaining.splice(taken[k], 1);
    batch.forEach((p) => { placed.add(p); out.push(p); });
    groupSizes.push(batch.length);
  }
  const startOf = [];
  groupSizes.forEach((n, g) => { for (let k = 0; k < n; k++) startOf.push([g, k]); });
  return {
    order: out,
    groups: groupSizes.length,
    slotDelay: (i) => startOf[i][0] * (perPartDuration - sequentialOverlap) + startOf[i][1] * perPartDuration * BATCH_STAGGER_RATIO,
  };
}
function resolveBatchSize(partCount) {
  const v = batchSizeEl ? batchSizeEl.value : '1';
  let n;
  if (v === 'auto') n = THREE.MathUtils.clamp(Math.round(partCount / AUTO_BATCH_PARTS_PER_STEP), 1, AUTO_BATCH_MAX);
  else n = Math.max(1, parseInt(v, 10) || 1);
  return isRackStyle() ? Math.min(n, RACK_MAX_BATCH) : n;
}
/** Waktu mulai keping ke-i (0, 1, 2, ...) dalam urutan rakit; `base` = waktu mulai kelompok pertama. */
function batchedDelay(i, batch, base = 0) {
  return base + Math.floor(i / batch) * (perPartDuration - sequentialOverlap) + (i % batch) * perPartDuration * BATCH_STAGGER_RATIO;
}

// ================================================================ Gaya "Rak komponen"
// Rak berisi sel-sel (kisi) di sisi kiri layar, tiap sel satu JENIS keping (nomor part + warna) dengan penanda jumlah.
// Keping yang dipasang ditarik keluar dari selnya (membesar ke ukuran aslinya), terhubung ke sel lewat kabel lengkung, lalu
// terbang ke tempatnya. Rak berisi jendela bergulir: hanya jenis yang paling dekat dipakai; sel yang habis dikosongkan lalu diisi
// jenis berikutnya di tempat yang sama. Rak digambar DI DALAM adegan 3D (anak kamera) supaya ikut terekam dari kanvas.
const rackCableEl = document.getElementById('rackCable');
const rackSpinEl = document.getElementById('rackSpin');
const isRackStyle = () => !!(BUILD_STYLE_PRESETS[buildStyleEl.value] || {}).rack;
const RACK_FADE_IN = 0.28;
const RACK_LOAD_LEAD = 0.45;        // detik: jenis baru dimuat ke sel sebelum keping pertamanya ditarik
const RACK_REFILL_DELAY = 0.3;      // detik: jeda sel kosong sebelum diisi ulang
const RACK_CABLE_FADE_START = 0.4;  // bagian terbang (0..1) tempat kabel mulai memudar
const RACK_CABLE_POINTS = 22;
const RACK_START_SCALE_DONE = 0.4;  // bagian terbang saat keping sudah berukuran asli
const rack = {
  active: false, group: null, cells: [], plan: null, thumbs: new Map(), lines: [], badgeTex: null, panelTex: null,
  locked: false, prevEnabled: true, camSig: '', D: 1, reps: new Map(), groundPrev: null, box: null,
};
const _rackV = new THREE.Vector3();
const _rackV2 = new THREE.Vector3();
const _rackQ = new THREE.Quaternion();
const RACK_FLIP = new THREE.Quaternion(1, 0, 0, 0);                      // putaran 180 derajat di X: sumbu Y-bawah LDraw
const RACK_ISO = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.5, -0.6, 0, 'XYZ'));   // miring seperti katalog

function rackKeyOf(part) {
  if (part.userData.rackKey) return part.userData.rackKey;
  let col = '';
  part.traverse((n) => {
    if (col || !n.isMesh || !n.material) return;
    const m = Array.isArray(n.material) ? n.material[0] : n.material;
    if (m && m.color) col = m.color.getHexString();
  });
  const key = `${String((part.userData && part.userData.fileName) || part.name).toLowerCase()}|${col}`;
  part.userData.rackKey = key;
  return key;
}

function rackLayoutFor(aspect, uniqueCount) {
  let frac; let cols; let maxRows;
  if (aspect < 0.8) { frac = 0.37; cols = 3; maxRows = 7; }
  else if (aspect < 1.35) { frac = 0.33; cols = 3; maxRows = 5; }
  else { frac = 0.25; cols = 2; maxRows = 6; }
  const n = Math.min(uniqueCount, cols * maxRows);
  return { frac, cols, maxRows, n, rows: Math.max(1, Math.ceil(n / cols)) };
}

// Jadwal isi rak: urutan keping (build order) + waktu mulai tiap keping -> untuk tiap sel daftar peristiwa {t, key|null}.
// Sel yang habis dikosongkan lalu diisi jenis berikutnya yang belum ada di rak; bila jenis yang dibutuhkan tidak ada di rak
// sementara semua sel penuh, jenis yang paling lama baru dipakai lagi digeser keluar (Belady).
function planRack(order, delays, cellCount) {
  const seq = order.map(rackKeyOf);
  const uses = new Map();
  seq.forEach((k, i) => { if (!uses.has(k)) uses.set(k, []); uses.get(k).push(i); });
  const total = new Map([...uses].map(([k, a]) => [k, a.length]));
  const remaining = new Map(total);
  const ptr = new Map([...uses.keys()].map((k) => [k, 0]));
  const nextUse = (k, i) => {
    const a = uses.get(k);
    let p = ptr.get(k);
    while (p < a.length && a[p] <= i) p++;
    ptr.set(k, p);
    return p < a.length ? a[p] : Infinity;
  };
  const cells = Array.from({ length: cellCount }, () => ({ events: [{ t: -Infinity, key: null }], key: null, lastPull: -Infinity }));
  const inCell = new Map();
  const place = (cellIdx, key, t) => {
    cells[cellIdx].events.push({ t, key });
    cells[cellIdx].key = key;
    inCell.set(key, cellIdx);
  };
  // isi awal: jenis pertama-dipakai paling awal
  let filled = 0;
  for (let i = 0; i < seq.length && filled < cellCount; i++) {
    if (!inCell.has(seq[i])) { place(filled, seq[i], -Infinity); filled++; }
  }
  const pulls = new Map([...uses.keys()].map((k) => [k, []]));
  const cellOfIndex = new Array(order.length);
  for (let i = 0; i < seq.length; i++) {
    const key = seq[i];
    const delay = delays[i];
    if (!inCell.has(key)) {
      // sel kosong lebih dulu, kalau tidak ada: jenis yang paling jauh dipakai lagi
      let victim = cells.findIndex((c) => c.key === null);
      if (victim < 0) {
        let far = -1;
        cells.forEach((c, idx) => {
          const nu = nextUse(c.key, i);
          if (nu > far) { far = nu; victim = idx; }
        });
        inCell.delete(cells[victim].key);
      }
      place(victim, key, Math.max(delay - RACK_LOAD_LEAD, cells[victim].lastPull + 0.04));
    }
    const c = inCell.get(key);
    cellOfIndex[i] = c;
    pulls.get(key).push(delay);
    cells[c].lastPull = Math.max(cells[c].lastPull, delay);
    remaining.set(key, remaining.get(key) - 1);
    if (remaining.get(key) === 0) {
      // keping terakhir jenis ini: selnya kosong seketika, lalu diisi jenis berikutnya yang belum ada di rak
      cells[c].events.push({ t: delay + 0.02, key: null });
      cells[c].key = null;
      inCell.delete(key);
      for (let j = i + 1; j < seq.length; j++) {
        if (inCell.has(seq[j]) || remaining.get(seq[j]) === 0) continue;
        const tLoad = Math.max(delay + 0.02, Math.min(delay + RACK_REFILL_DELAY, delays[j] - RACK_LOAD_LEAD * 0.55));
        place(c, seq[j], tLoad);
        break;
      }
    }
  }
  return { cells, pulls, total, cellOfIndex, seq };
}

function rackDisposeThumbs() {
  rack.thumbs.forEach((t) => {
    t.group.traverse((n) => {
      if (n.material) (Array.isArray(n.material) ? n.material : [n.material]).forEach((m) => m.dispose());
    });
  });
  rack.thumbs.clear();
}

function clearRack() {
  rackCenter = null;
  rackSpin = null;
  if (rack.group && rack.group.parent) rack.group.parent.remove(rack.group);
  rack.cells.forEach((c) => {
    if (c.panel) { c.panel.geometry.dispose(); c.panel.material.dispose(); }
    if (c.badge) c.badge.material.dispose();
  });
  rackDisposeThumbs();
  if (rack.groundPrev) {
    groundMat.depthWrite = rack.groundPrev.depthWrite;
    ground.renderOrder = rack.groundPrev.order;
    rack.groundPrev = null;
  }
  rack.lines.forEach((l) => { if (l.parent) l.parent.remove(l); l.geometry.dispose(); l.material.dispose(); });
  rack.lines = [];
  rack.cells.forEach((c) => { if (c.badgeTex) c.badgeTex.dispose(); });
  rack.cells = [];
  rack.group = null;
  rack.plan = null;
  rack.active = false;
  syncRackCameraLock();
}

function makePanelTexture() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  const r = 14;
  g.beginPath();
  g.roundRect ? g.roundRect(5, 5, 118, 118, r) : g.rect(5, 5, 118, 118);
  g.fillStyle = 'rgba(255,255,255,0.58)';
  g.fill();
  g.lineWidth = 3;
  g.strokeStyle = 'rgba(40,46,60,0.22)';
  g.stroke();
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function drawBadge(cell, count) {
  if (cell.badgeCount === count) return;
  cell.badgeCount = count;
  const cv = cell.badgeCanvas;
  const g = cv.getContext('2d');
  g.clearRect(0, 0, cv.width, cv.height);
  if (count < 2) { cell.badgeTex.needsUpdate = true; cell.badge.visible = false; return; }
  g.fillStyle = 'rgba(30,36,50,0.88)';
  g.beginPath();
  g.roundRect ? g.roundRect(4, 4, cv.width - 8, cv.height - 8, 20) : g.rect(4, 4, cv.width - 8, cv.height - 8);
  g.fill();
  g.fillStyle = '#fff';
  g.font = 'bold 44px system-ui, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(`\u00d7${count}`, cv.width / 2, cv.height / 2 + 2);
  cell.badgeTex.needsUpdate = true;
  cell.badge.visible = true;
}

function rackThumb(key, rep, scale) {
  let t = rack.thumbs.get(key);
  if (t) return t;
  const group = new THREE.Group();
  const clone = rep.clone(true);
  clone.position.set(0, 0, 0);
  clone.quaternion.identity();
  clone.scale.set(1, 1, 1);
  clone.visible = true;
  clone.traverse((n) => {
    n.visible = n.visible !== false;
    n.castShadow = false;
    n.receiveShadow = false;
    n.frustumCulled = false;
    if (n.material) {
      const cl = (m) => { const c = m.clone(); c.polygonOffset = true; c.polygonOffsetFactor = 3; c.polygonOffsetUnits = 3; return c; };
      n.material = Array.isArray(n.material) ? n.material.map(cl) : cl(n.material);
    }
  });
  const lb = getLocalBoundingBox(rep);
  const centre = lb.isEmpty() ? new THREE.Vector3() : lb.getCenter(new THREE.Vector3());
  clone.position.copy(centre).negate();
  group.add(clone);
  group.quaternion.copy(RACK_ISO).multiply(RACK_FLIP);
  group.scale.setScalar(scale);
  t = { group, scale };
  rack.thumbs.set(key, t);
  return t;
}

// Pose kamera (tanpa menerapkannya) yang membingkai `box` di sisa ruang kanan rak; frac = 0 berarti model di tengah penuh.
function computeRackFit(box, frac, corners = null) {
  // Seperti fitCameraToBoxTight tetapi tanpa putaran meja putar, dan model dibingkai di sisa ruang di kanan rak.
  const dirV = new THREE.Vector3(1, 0.7, 1).normalize();
  const tanV = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
  const tanH = tanV * camera.aspect;
  const forward = dirV.clone().negate();
  const right = new THREE.Vector3().crossVectors(forward, new THREE.Vector3(0, 1, 0)).normalize();
  const up = new THREE.Vector3().crossVectors(right, forward).normalize();
  const fillW = Math.max(0.3, (1 - frac) * 0.97);
  const fillH = 0.88;
  // Sudut kotak tiap keping (bukan kotak seluruh model): pada model yang menyerong terhadap kamera, kotak sumbu-dunia
  // seluruh model jauh lebih besar daripada bentuk sebenarnya, jadi objek tampak kecil di bingkai.
  const pts = (corners && corners.length)
    ? corners
    : BOX_CORNER_OFFSETS.map(([fx, fy, fz]) => new THREE.Vector3(fx ? box.max.x : box.min.x, fy ? box.max.y : box.min.y, fz ? box.max.z : box.min.z));
  const center = box.getCenter(new THREE.Vector3());
  let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity;
  pts.forEach((q) => {
    const rel = q.clone().sub(center);
    const x = rel.dot(right); const y = rel.dot(up);
    minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  });
  const anchor = center.clone().addScaledVector(right, (minX + maxX) / 2).addScaledVector(up, (minY + maxY) / 2);
  let dist = 0.001;
  pts.forEach((q) => {
    const rel = q.clone().sub(anchor);
    const sd = -rel.dot(forward);
    dist = Math.max(dist, sd + Math.abs(rel.dot(right)) / (tanH * fillW), sd + Math.abs(rel.dot(up)) / (tanV * fillH));
  });
  // geser: model tampil di tengah sisa ruang kanan (frac*hw ke kanan dari tengah layar)
  const hw = dist * tanH;
  const shift = right.clone().multiplyScalar(-frac * hw);
  return { camPos: anchor.clone().addScaledVector(dirV, dist).add(shift), target: anchor.clone().add(shift), dist };
}

function fitRackCamera(box, frac, corners = null) {
  const f = computeRackFit(box, frac, corners);
  camera.position.copy(f.camPos);
  controls.target.copy(f.target);
  camera.near = Math.max(0.01, f.dist / 100);
  camera.far = Math.max(f.dist * 20, SKY_RADIUS * 1.2);
  camera.updateProjectionMatrix();
  controls.update();
  camera.updateMatrixWorld(true);
  targetZoomDistance = null;
  return f.dist;
}

// Setelah rakitan selesai, model bergeser dari sisa ruang di kanan rak ke TENGAH layar dan sedikit mendekat (kamera meluncur
// halus), supaya hasil akhirnya jadi pusat perhatian. Reveal (kalau menyala) dimulai setelah ini selesai.
// Lalu kamera mengitari model SATU putaran penuh (sudut belakang ikut terlihat); mulai dan berhenti perlahan, tengahnya lebih cepat.
const RACK_SPIN_DURATION = 9;
let rackSpin = null;     // { t, center, offset, onDone }
function startRackSpin(onDone) {
  if (!rack.active) { if (onDone) onDone(); return; }
  const center = controls.target.clone();
  rackSpin = { t: 0, center, offset: camera.position.clone().sub(center), onDone };
}
const _rackSpinV = new THREE.Vector3();
function stepRackSpin(dt) {
  if (!rackSpin) return;
  const a = rackSpin;
  a.t += dt;
  const u = THREE.MathUtils.clamp(a.t / RACK_SPIN_DURATION, 0, 1);
  const e = -(Math.cos(Math.PI * u) - 1) / 2;                 // easeInOutSine: halus di awal dan akhir
  _rackSpinV.copy(a.offset).applyAxisAngle(new THREE.Vector3(0, 1, 0), e * Math.PI * 2);
  camera.position.copy(a.center).add(_rackSpinV);
  controls.target.copy(a.center);
  controls.update();
  if (u >= 1) {
    rackSpin = null;
    camera.position.copy(a.center).add(a.offset);              // tepat kembali ke pose awal
    controls.update();
    if (a.onDone) a.onDone();
  }
}

const RACK_CENTER_DURATION = 1.5;
let rackCenter = null;   // { t, from:{pos,target}, to:{camPos,target,dist}, onDone }
function startRackCenter(onDone) {
  if (!rack.active || !rack.box) { if (onDone) onDone(); return; }
  rackCenter = {
    t: 0, onDone,
    from: { pos: camera.position.clone(), target: controls.target.clone() },
    to: computeRackFit(rack.box, 0, rack.corners),
  };
}
function stepRackCenter(dt) {
  if (!rackCenter) return;
  const a = rackCenter;
  a.t += dt;
  const u = THREE.MathUtils.clamp(a.t / RACK_CENTER_DURATION, 0, 1);
  const e = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;   // easeInOutCubic
  camera.position.lerpVectors(a.from.pos, a.to.camPos, e);
  controls.target.lerpVectors(a.from.target, a.to.target, e);
  camera.near = Math.max(0.01, Math.min(camera.near, a.to.dist / 100));
  camera.updateProjectionMatrix();
  controls.update();
  if (u >= 1) {
    rackCenter = null;
    camera.far = Math.max(a.to.dist * 20, SKY_RADIUS * 1.2);
    camera.updateProjectionMatrix();
    targetZoomDistance = null;
    if (a.onDone) a.onDone();
  }
}


// --- Antrean rapi dekat rakitan ---------------------------------------------------------------
// Susunan awal "antrean": keping TIDAK ditebar. Hanya beberapa keping berikutnya yang terlihat, berbaris rapi di satu
// baris pendek di depan model (searah kamera), lalu masing-masing terbang dari barisnya ke tempat pasangnya. Keping
// baru muncul (membesar sebentar) menjelang gilirannya, mengisi slot yang baru ditinggalkan. Hasilnya: bingkai
// closeup hanya berisi rakitan dan satu baris pendek, bukan awan keping di seluruh layar.
const QUEUE_SLOTS = 6;
let queueLayoutActive = false;
const queueFrameBox = new THREE.Box3();
function setupQueue(entries, buildOrder, entryByPart, modelBox, minAllowedY, batchSize) {
  queueFrameBox.makeEmpty();
  const n = buildOrder.length;
  if (!n) return;
  const slots = Math.max(QUEUE_SLOTS, Math.min(24, batchSize * 2));
  const lead = slots - 1;                       // banyaknya keping yang sudah menunggu di depan keping yang sedang terbang
  // Jarak antar slot: ukuran keping yang "lazim" (persentil 75), bukan yang terbesar, supaya baris tetap pendek.
  const dims = buildOrder.map((part) => {
    const lb = getLocalBoundingBox(part);
    if (lb.isEmpty()) return modelMaxDim * 0.05;
    const s = lb.getSize(new THREE.Vector3());
    return Math.max(s.x, s.y, s.z);
  });
  const sorted = [...dims].sort((x, y) => x - y);
  const pitch = THREE.MathUtils.clamp(sorted[Math.floor(sorted.length * 0.75)] * 1.2, modelMaxDim * 0.05, modelMaxDim * 0.3);
  // Sumbu baris: mendatar di layar. Posisi baris: di depan model, searah kamera sekarang.
  const center = modelBox.getCenter(new THREE.Vector3());
  const toCam = new THREE.Vector3().copy(camera.position).sub(controls.target);
  toCam.y = 0;
  if (toCam.lengthSq() < 1e-6) toCam.set(1, 0, 1);
  toCam.normalize();
  const rowAxis = new THREE.Vector3(-toCam.z, 0, toCam.x);
  const size = modelBox.getSize(new THREE.Vector3());
  const halfDepth = Math.abs(toCam.x) * size.x / 2 + Math.abs(toCam.z) * size.z / 2;
  const rowCenter = center.clone().addScaledVector(toCam, halfDepth + pitch * 0.9);
  const empty = () => new THREE.Box3();
  buildOrder.forEach((part, i) => {
    const e = entryByPart.get(part);
    const slot = i % slots;
    const slotWorld = rowCenter.clone().addScaledVector(rowAxis, (slot - (slots - 1) / 2) * pitch);
    const lb = getLocalBoundingBox(part);
    const centre = lb.isEmpty() ? new THREE.Vector3() : lb.getCenter(new THREE.Vector3());
    const s0 = Math.min(1, (pitch * 0.9) / Math.max(dims[i], 1e-3));
    const wq = e.parentWorldQuat.clone().multiply(e.toQuat);
    const centreW = centre.clone().multiplyScalar(s0).applyQuaternion(wq);
    const origin = new THREE.Vector3(slotWorld.x - centreW.x, 0, slotWorld.z - centreW.z);
    origin.y = minAllowedY - getLowestPointOffset(part, wq) * s0;
    e.fromQuat = e.parentWorldQuat.clone().invert().multiply(wq);
    e.restWorldFromPos = origin.clone();
    e.fromPos = origin.clone().applyMatrix4(e.invParent);
    e.scatterWorldBox = empty();   // keping yang menunggu bukan penghalang (sama seperti rak)
    e.rackScale0 = s0 < 0.999 ? s0 : 0;
    e.queueAppearAt = i < slots ? -1 : entryByPart.get(buildOrder[i - lead]).delay - 0.15;
    queueFrameBox.expandByPoint(slotWorld);
  });
  queueFrameBox.expandByScalar(pitch * 0.6);
}

/** Dipanggil dari prepareAssemblyCore setelah urutan rakit dan delay diketahui: membuat rak, jadwalnya, dan titik awal keping. */
function setupRack(entries, buildOrder, entryByPart) {
  clearRack();
  if (!camera.parent) scene.add(camera);
  // Sel rak bagian bawah bisa berada di bawah bidang lantai (kamera menunduk). Lantai tidak menulis kedalaman dan digambar lebih
  // dulu supaya keping dan gambar rak di bawah garis lantai tetap terlihat, bukan tertutup lantai.
  rack.groundPrev = { depthWrite: groundMat.depthWrite, order: ground.renderOrder };
  groundMat.depthWrite = false;
  ground.renderOrder = -5;
  const delays = buildOrder.map((part) => entryByPart.get(part).delay);
  const uniqueKeys = new Set(buildOrder.map(rackKeyOf));
  const lay = rackLayoutFor(camera.aspect, uniqueKeys.size);

  // kotak dunia seluruh model (pose rakitan) -> kamera tetap
  const box = new THREE.Box3();
  entries.forEach((e) => { if (e.restBoxUsable !== false && e.restWorldBox && !e.restWorldBox.isEmpty()) box.union(e.restWorldBox); });
  if (box.isEmpty()) box.setFromObject(model);
  const fitCorners = [];
  entries.forEach((e) => {
    if (e.restBoxUsable === false || !e.restWorldBox || e.restWorldBox.isEmpty()) return;
    const b = e.restWorldBox;
    BOX_CORNER_OFFSETS.forEach(([fx, fy, fz]) => fitCorners.push(new THREE.Vector3(fx ? b.max.x : b.min.x, fy ? b.max.y : b.min.y, fz ? b.max.z : b.min.z)));
  });
  fitRackCamera(box, lay.frac, fitCorners);
  const D = camera.position.distanceTo(controls.target);
  rack.D = D;
  rack.box = box.clone();
  rack.corners = fitCorners;
  const hh = D * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
  const hw = hh * camera.aspect;
  const margin = 0.02 * 2 * hw;
  const cell = Math.min((2 * hw * lay.frac - margin) / lay.cols, (2 * hh * 0.92) / lay.rows, (2 * hh) / 5.5);
  const left = -hw + margin;
  const topY = (lay.rows * cell) / 2 - cell / 2;
  const slots = Array.from({ length: lay.n }, (_, i) => ({
    x: left + cell * ((i % lay.cols) + 0.5),
    y: topY - cell * Math.floor(i / lay.cols),
  }));

  const plan = planRack(buildOrder, delays, lay.n);
  rack.plan = plan;

  // --- adegan rak (anak kamera) ---
  rack.group = new THREE.Group();
  rack.group.renderOrder = 900;
  rack.panelTex = rack.panelTex || makePanelTexture();
  rack.cells = slots.map((slot, i) => {
    const holder = new THREE.Group();
    holder.position.set(slot.x, slot.y, -D);
    rack.group.add(holder);
    const panel = new THREE.Mesh(new THREE.PlaneGeometry(cell * 0.96, cell * 0.96), new THREE.MeshBasicMaterial({
      map: rack.panelTex, transparent: true, depthWrite: false, toneMapped: false,
    }));
    panel.position.z = -D * 0.02;
    panel.renderOrder = 900;
    holder.add(panel);
    const badgeCanvas = document.createElement('canvas');
    badgeCanvas.width = 112; badgeCanvas.height = 64;
    const badgeTex = new THREE.CanvasTexture(badgeCanvas);
    badgeTex.colorSpace = THREE.SRGBColorSpace;
    const badge = new THREE.Sprite(new THREE.SpriteMaterial({ map: badgeTex, transparent: true, depthTest: false, depthWrite: false, toneMapped: false }));
    badge.scale.set(cell * 0.36, cell * 0.36 * (64 / 112), 1);
    badge.position.set(cell * 0.3, -cell * 0.34, D * 0.02);
    badge.renderOrder = 920;
    badge.visible = false;
    holder.add(badge);
    const content = new THREE.Group();   // skala masuk/keluar jenis di sel
    holder.add(content);
    return { slot, holder, content, badge, panel, badgeCanvas, badgeTex, badgeCount: -1, shown: null, evIdx: 0 };
  });
  camera.add(rack.group);

  // kabel: kolam garis (dunia)
  const poolSize = Math.max(24, lay.n * 2);
  for (let i = 0; i < poolSize; i++) {
    const geo = new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(RACK_CABLE_POINTS * 3), 3));
    const line = new THREE.Line(geo, new THREE.LineBasicMaterial({ color: 0x5f6778, transparent: true, depthTest: false, depthWrite: false }));
    line.frustumCulled = false;
    line.renderOrder = 905;
    line.visible = false;
    scene.add(line);
    rack.lines.push(line);
  }

  // --- titik awal tiap keping = pusat selnya, dengan arah dan ukuran gambar rak ---
  const camQ = camera.getWorldQuaternion(new THREE.Quaternion());
  const wq = camQ.clone().multiply(RACK_ISO).multiply(RACK_FLIP);   // arah dunia yang diinginkan
  buildOrder.forEach((part, i) => {
    const e = entryByPart.get(part);
    const cellIdx = plan.cellOfIndex[i];
    const slot = slots[cellIdx];
    const lb = getLocalBoundingBox(part);
    const size = lb.isEmpty() ? new THREE.Vector3(1, 1, 1) : lb.getSize(new THREE.Vector3());
    const centre = lb.isEmpty() ? new THREE.Vector3() : lb.getCenter(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z, 1e-3);
    const s0 = THREE.MathUtils.clamp((0.62 * cell) / maxDim, 0.05, 14);
    const cellWorld = new THREE.Vector3(slot.x, slot.y, -D).applyMatrix4(camera.matrixWorld);
    // asal bagian = pusat kotaknya dikurangi offset (diputar ke arah dunia dan diskalakan)
    const origin = cellWorld.clone().sub(centre.clone().multiplyScalar(s0).applyQuaternion(wq));
    const parentQ = e.parentWorldQuat;
    e.fromQuat = parentQ.clone().invert().multiply(wq);
    e.restWorldFromPos = origin.clone();
    e.fromPos = origin.clone().applyMatrix4(e.invParent);
    e.scatterWorldBox = new THREE.Box3();   // kosong: keping yang menunggu tersembunyi, bukan penghalang
    e.rackCell = cellIdx;
    e.rackCellWorld = cellWorld;
    e.rackScale0 = s0;
    e.rackLocalCenter = centre;
    // gambar di rak (dibuat saat dibutuhkan)
    e.rackThumbScale = s0;
  });
  // wakil tiap jenis untuk gambar rak
  rack.reps = new Map();
  buildOrder.forEach((part, i) => { if (!rack.reps.has(plan.seq[i])) rack.reps.set(plan.seq[i], { part, scale: entryByPart.get(part).rackScale0 }); });
  rack.active = true;
  rack.camSig = rackCameraSig();
  updateRack(0);
}

const rackCameraSig = () => `${camera.position.toArray().map((v) => v.toFixed(3))}|${controls.target.toArray().map((v) => v.toFixed(3))}|${camera.aspect.toFixed(4)}`;
const rackCameraMoved = () => rack.active && rack.camSig !== rackCameraSig();

function easeOutBack(x) {
  const c1 = 1.5; const c3 = c1 + 1;
  return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
}

function updateRack(elapsed) {
  if (!rack.active || !rack.group) return;
  rack.group.visible = assemblyPhase !== 'done' && !preparingNow;
  const plan = rack.plan;
  const pullsDone = (key) => {
    const a = plan.pulls.get(key);
    let lo = 0; let hi = a.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (a[mid] <= elapsed) lo = mid + 1; else hi = mid; }
    return lo;
  };
  rack.cells.forEach((cell, i) => {
    const evs = plan.cells[i].events;
    let idx = cell.evIdx;
    while (idx + 1 < evs.length && evs[idx + 1].t <= elapsed) idx++;
    while (idx > 0 && evs[idx].t > elapsed) idx--;
    cell.evIdx = idx;
    const ev = evs[idx];
    const key = ev.key;
    if (cell.shown !== key) {
      while (cell.content.children.length) cell.content.remove(cell.content.children[0]);
      cell.shown = key;
      if (key) {
        const rep = rack.reps.get(key);
        if (rep) cell.content.add(rackThumb(key, rep.part, rep.scale).group);
      }
    }
    if (!key) { cell.content.visible = false; drawBadge(cell, 0); return; }
    const age = elapsed - ev.t;
    const sc = ev.t === -Infinity ? 1 : easeOutBack(THREE.MathUtils.clamp(age / RACK_FADE_IN, 0, 1));
    cell.content.visible = true;
    cell.content.scale.setScalar(Math.max(0.001, sc));
    drawBadge(cell, plan.total.get(key) - pullsDone(key));
  });
}

function updateRackCables(elapsed, duration) {
  if (!rack.active) return;
  if (rackCableEl && !rackCableEl.checked) { rack.lines.forEach((l) => { l.visible = false; }); return; }   // opsi: tanpa benang
  let used = 0;
  explodeParts.forEach((e) => {
    if (!e.rackCellWorld) return;
    const t = (elapsed - e.delay) / (perPartDuration * (e.durationScale || 1));
    if (t <= 0 || t >= 0.92 || used >= rack.lines.length) return;
    const line = rack.lines[used++];
    e.part.updateWorldMatrix(true, false);
    _rackV.copy(e.rackLocalCenter).applyMatrix4(e.part.matrixWorld);          // pusat keping sekarang (dunia)
    const a = e.rackCellWorld;
    const L = a.distanceTo(_rackV);
    _rackV2.copy(a).lerp(_rackV, 0.5);
    _rackV2.y -= L * 0.2;                                                    // kabel menjuntai
    const pos = line.geometry.attributes.position.array;
    for (let k = 0; k < RACK_CABLE_POINTS; k++) {
      const u = k / (RACK_CABLE_POINTS - 1);
      const w0 = (1 - u) * (1 - u); const w1 = 2 * (1 - u) * u; const w2 = u * u;
      pos[k * 3] = w0 * a.x + w1 * _rackV2.x + w2 * _rackV.x;
      pos[k * 3 + 1] = w0 * a.y + w1 * _rackV2.y + w2 * _rackV.y;
      pos[k * 3 + 2] = w0 * a.z + w1 * _rackV2.z + w2 * _rackV.z;
    }
    line.geometry.attributes.position.needsUpdate = true;
    line.material.opacity = 1 - THREE.MathUtils.smoothstep(t, RACK_CABLE_FADE_START, 0.92);
    line.visible = true;
  });
  for (let k = used; k < rack.lines.length; k++) rack.lines[k].visible = false;
}

// Kamera dikunci selama merakit (dan jeda): posisi awal keping dan rak sama-sama terikat pada pose kamera saat disiapkan.
function syncRackCameraLock() {
  if (rack.group) rack.group.visible = assemblyPhase !== 'done' && !preparingNow;   // setelah selesai, rak (yang sudah kosong) disembunyikan; selama persiapan rak belum berisi
  const want = rack.active && (assemblyPhase === 'playing' || assemblyPhase === 'paused' || !!rackCenter || !!rackSpin);
  if (want && !rack.locked) { rack.locked = true; rack.prevEnabled = controls.enabled; controls.enabled = false; }
  else if (!want && rack.locked) { rack.locked = false; controls.enabled = rack.prevEnabled; }
}

const PREPARE_OVERLAY_MIN_PARTS = 120;
let prepareGeneration = 0;
let preparingNow = 0;      // >0 selama prepareAssembly masih berjalan: Mulai rakit ditunda, rak belum siap dan keping lama masih tersisa
let prepareOverlayOwned = false;   // overlay ini dinyalakan oleh prepareAssembly (bukan oleh impor), jadi prepare terakhir yang mematikannya
async function prepareAssembly(root, parts = null, options = {}) {
  const gen = ++prepareGeneration;
  preparingNow += 1;
  setPlayLocked(true);
  const count = parts ? parts.length : collectParts(root).length;
  if (count >= PREPARE_OVERLAY_MIN_PARTS && loadingOverlayEl && loadingOverlayEl.style.display !== 'grid') {
    prepareOverlayOwned = true;
    showLoading(`Menyiapkan rakitan (${count} keping)...`);
    await yieldForPaint();
  }
  try {
    return await prepareAssemblyCore(root, parts, options, gen);
  } finally {
    preparingNow -= 1;
    if (preparingNow <= 0) { preparingNow = 0; setPlayLocked(false); if (rack.active) syncRackCameraLock(); }
    // Hanya prepare TERBARU yang mematikan overlay: yang lebih lama berhenti sendiri (stale) dan tidak boleh
    // meninggalkannya menyala, sebaliknya prepare baru yang menumpang pada overlay itu juga tidak memilikinya.
    if (gen === prepareGeneration && prepareOverlayOwned) {
      prepareOverlayOwned = false;
      hideLoading();
    }
  }
}

async function prepareAssemblyCore(root, parts = null, { reframeCamera = true } = {}, gen = prepareGeneration) {
  const stale = () => gen !== prepareGeneration;
  const rackStyleNow = isRackStyle();
  // Rak lama (dan kabelnya) hilang begitu persiapan baru dimulai; kalau tidak, keping lama yang masih terbang menggambar kabel di rak baru.
  clearRack();
  revealActive = false; // a fresh scatter/prepare should take over the camera, not the reveal sweep
  revealFinished = false;
  resetTurntable(); // scatter dan urutan dihitung pada pose dasar, bukan pose sisa meja putar
  stopMusic(); // a fresh prepare is a fresh take — don't let a previous run's track keep playing under it
  root.updateMatrixWorld(true);
  const targetParts = parts || collectParts(root);
  currentAssemblyScope = parts;

  if (!targetParts.length) {
    explodeParts = [];
    assemblyPhase = 'idle';
    return;
  }
  // Simulasi yang masih berjalan tidak boleh menyentuh keping selama dipersiapkan ulang.
  assemblyPhase = 'idle';
  updatePlayPauseButton();

  // Auto target duration: rescale pacing to fit a requested total runtime instead of
  // the fixed per-piece slider — essential for big official sets, where even the
  // fastest manual pieceSpeed produces a multi-minute video, impractical for
  // short-form content. Bypasses the slider element entirely (its own min/max would
  // silently clamp a computed value meant for hundreds of parts) and instead mutates
  // the same perPartDuration/sequentialOverlap the slider itself would otherwise
  // drive, preserving whichever overlap RATIO is currently active so the chosen
  // build style's "feel" carries through, just rescaled to hit the target duration.
  // Rasio tumpang tindih diambil SEKALI sebelum durasi diubah, supaya hitungan ulang setelah pengelompokan (di bawah) memakai
  // rasio yang sama dan bukan rasio hasil hitungan pertama.
  const autoOverlapRatio = perPartDuration > 0 ? THREE.MathUtils.clamp(sequentialOverlap / perPartDuration, 0, 0.9) : 0.2;
  // Panjang total = ((langkah - 1) x (1 - tumpang tindih) + 1 + selisih dalam kelompok) x durasi per keping.
  // `steps` = jumlah langkah SEBENARNYA. Perkiraan awal n / batch hanya benar tanpa "Hindari tembus": pengelompokan
  // keping yang saling bebas membuat langkah jauh lebih banyak, dan durasi harus dihitung ulang dari angka itu.
  const fitTargetDuration = (steps, n, batch) => {
    const targetSeconds = Math.max(1, parseFloat(targetDurationSecondsEl.value) || 30);
    const denom = (steps - 1) * (1 - autoOverlapRatio) + 1 + (Math.min(batch, n) - 1) * BATCH_STAGGER_RATIO;
    perPartDuration = Math.max(0.03, targetSeconds / Math.max(denom, 1));
    sequentialOverlap = perPartDuration * autoOverlapRatio;
    targetDurationReadoutEl.textContent = `≈${perPartDuration.toFixed(3)} detik/keping untuk ${n} bagian dalam ${targetSeconds} detik (${steps} langkah)`;
  };
  if (autoTargetDurationEl.checked) {
    const n = targetParts.length;
    const batch = resolveBatchSize(n);
    fitTargetDuration(Math.ceil(n / batch), n, batch);
  }

  const center = new THREE.Vector3();
  const worldPos = new THREE.Vector3();
  const combinedBox = new THREE.Box3();
  targetParts.forEach((part) => {
    getRestWorldPosition(part, worldPos);
    center.add(worldPos);
    // Union the part's actual rest-pose AABB (not just its origin point) — a part whose
    // origin sits at one edge (e.g. a large flat plate) would otherwise make the
    // model's footprint look much smaller than it really is, letting scatter layouts
    // place their "clear zone" boundary right through the model's own geometry.
    combinedBox.union(getRestWorldAABB(part));
  });
  center.divideScalar(targetParts.length);

  const footprintSize = combinedBox.getSize(new THREE.Vector3());
  const clearRadius = Math.max(footprintSize.x, footprintSize.z) / 2 + modelMaxDim * 0.15;

  // the "rain" build style forces its own drop layout regardless of whatever the
  // scatterLayout dropdown currently shows — it's not a normal user-facing scatter
  // choice, just an internal override, so switching build styles away from Rain
  // doesn't need to remember/restore the dropdown's previous value
  const activePreset = BUILD_STYLE_PRESETS[buildStyleEl.value];
  const layoutKey = (activePreset && activePreset.scatterLayout) || scatterLayoutEl.value;
  const layoutFn = LAYOUT_FNS[layoutKey] || computeCircleLayout;
  const layout = layoutFn(targetParts, center, clearRadius);
  // rain drops already start directly above their own landing spot — horizontally
  // resolving "overlaps" here would shove stacked parts (same X/Z, different Y, very
  // common in real models) sideways off their intended drop column
  // Instant snap joins rain in skipping both: its parts are already at their final poses, and
  // separating them from each other or pushing them clear of the build would move them off the
  // very spots they are supposed to appear at.
  if (layoutKey !== 'rain' && layoutKey !== 'instant' && layoutKey !== 'rack') {
    resolveLayoutOverlaps(targetParts, layout);
    // After spacing the pile out, make sure none of it ended up standing in the build
    // zone. Runs last on purpose: resolveLayoutOverlaps only separates pieces from each
    // other and can push one inward, back over the model.
    pushScatterClearOfBuildZone(targetParts, layout, combinedBox, center, modelMaxDim * 0.04);
  }

  // Rain already drops each part straight down onto its own exact landing column
  // (bottom-up ordered, so nothing already placed sits above it) — that path never
  // slices through the model to begin with, so it skips the arc. Every other style
  // scatters parts around the model and flies them in on what would otherwise be a
  // straight line, which almost always cuts through the model's own geometry on the
  // way — instead, those styles rise above the model first, then descend onto their
  // spot (see the arc hump added in stepSimulation), clearing it in world "up",
  // whatever local axis that maps to under this model's own root rotation.
  const useArc = layoutKey !== 'rain' && layoutKey !== 'instant';
  const queueNow = layoutKey === 'queue';
  queueLayoutActive = queueNow;
  const hideUntilTurnLayout = queueNow || !!(BUILD_STYLE_PRESETS[buildStyleEl.value] || {}).hideUntilTurn;
  const instantSnap = layoutKey === 'instant';
  const hideUntilTurn = !!(BUILD_STYLE_PRESETS[buildStyleEl.value] || {}).hideUntilTurn;   // antrean punya aturan tampil sendiri (queueAppearAt)
  // Rain is a straight vertical drop, and the whole point of it (see EASING_FNS) is that a
  // falling object does NOT decelerate into place. Zero routes it back through the build
  // style's own easing, byte-identical to before.
  const presnapScale = (presnapEnabled && useArc) ? 1 : 0;
  const arcHeight = Math.max(footprintSize.y * 0.7, modelMaxDim * 0.2);

  const minAllowedY = ground.position.y + modelMaxDim * 0.01;

  const parentWorldPos = new THREE.Vector3();
  const parentWorldQuat = new THREE.Quaternion();
  const parentWorldScale = new THREE.Vector3();

  // "Weight": bigger parts take a bit longer to fly in than small ones instead of
  // every part — a huge baseplate and a single 1x1 stud alike — covering the exact
  // same distance-independent duration, which reads as physically inconsistent.
  // Relative to the group's own MEDIAN part size (not modelMaxDim) so this scales
  // sensibly whether the whole model is tiny or huge.
  const partMaxDims = targetParts.map((part) => {
    const box = getLocalBoundingBox(part);
    if (box.isEmpty()) return modelMaxDim * 0.05;
    const s = box.getSize(new THREE.Vector3());
    return Math.max(s.x, s.y, s.z);
  });
  const sortedDims = [...partMaxDims].sort((a, b) => a - b);
  const medianDim = sortedDims[Math.floor(sortedDims.length / 2)] || modelMaxDim * 0.05;

  explodeParts = targetParts.map((part, i) => {
    const { pos: scatteredWorldPos, quat: fromQuat } = layout[i];

    part.parent.updateWorldMatrix(true, false);

    // getLowestPointOffset needs the part's FULL WORLD orientation, not just its new
    // local `fromQuat` — every part's ancestor chain carries its own rotation too (at
    // minimum the whole-model LDraw Y-down flip, often more for nested submodels like
    // minifigs), so checking "lowest point" against local rotation alone silently
    // ignores however that ancestor rotation reorients the part, letting the true
    // low point sink well below the floor without the clamp ever noticing.
    part.parent.matrixWorld.decompose(parentWorldPos, parentWorldQuat, parentWorldScale);
    const worldQuat = parentWorldQuat.clone().multiply(fromQuat);

    const lowestPointY = scatteredWorldPos.y + getLowestPointOffset(part, worldQuat);
    if (lowestPointY < minAllowedY) {
      scatteredWorldPos.y += minAllowedY - lowestPointY;
    }
    if (!hideUntilTurnLayout) combinedBox.expandByPoint(scatteredWorldPos);

    const invParent = new THREE.Matrix4().copy(part.parent.matrixWorld).invert();
    const scatteredLocalPos = scatteredWorldPos.clone().applyMatrix4(invParent);
    // Direction (0,1,0) in WORLD space, expressed in this part's own local/parent
    // space — the LDraw Y-down flip (and any nested submodel rotation) means "local
    // up" isn't always local +Y, so the arc hump has to lift along this instead of
    // blindly along the Y axis, or it could push sideways or even downward.
    const localUp = new THREE.Vector3(0, 1, 0).transformDirection(invParent).normalize();

    // clamped so an extreme outlier (e.g. a giant single baseplate) can't dominate
    // the choreography or make the timing feel erratic rather than just "weighted"
    const sizeRatio = partMaxDims[i] / medianDim;
    const durationScale = THREE.MathUtils.clamp(Math.pow(sizeRatio, 0.35), 0.75, 1.6);

    // Real rest-pose world AABB (reused for both the support-dependency graph and the
    // flight-path collision-avoidance precompute below) — center/radius derived from it
    // once here so neither pass needs to redo the corner-transform work.
    const restWorldBox = getRestWorldAABB(part);
    // Center + radius of the part's REST bounding box in world space — used as the
    // moving/reference point for collision sampling below. (Measured empirically to
    // track actual rendered clipping better than the part's raw origin/pivot point,
    // which for many LDraw parts sits off-center — e.g. bottom-of-studs — and is a less
    // representative anchor for "where does this part's volume actually sit".)
    const restWorldPos = restWorldBox.isEmpty()
      ? (part.userData.restPosition || part.position).clone()
      : restWorldBox.getCenter(new THREE.Vector3());
    const restRadius = restWorldBox.isEmpty()
      ? partMaxDims[i] * 0.5
      : restWorldBox.getSize(new THREE.Vector3()).length() * 0.5;

    return {
      part,
      fromPos: scatteredLocalPos,
      toPos: (part.userData.restPosition || part.position).clone(),
      localUp,
      // Needed after this map returns, to express the chosen world-space approach
      // direction in this part's own parent space (see computeApproachDirections).
      invParent: invParent.clone(),
      fromQuat: fromQuat.clone(),
      toQuat: (part.userData.restQuaternion || part.quaternion).clone(),
      // Instant snap pops the scale briefly on appearance; this is what it returns to.
      // Skala dasar dicatat SEKALI per keping. Antrean mengecilkan keping yang menunggu (part.scale dikali rackScale0) dan
      // membiarkannya begitu setelah prepare; tanpa ini prepare berikutnya membaca skala kecil itu sebagai skala akhirnya.
      restScale: (part.userData.baseScale || (part.userData.baseScale = part.scale.clone())).clone(),
      // Set true only when the exact-geometry search below exhausts every candidate without
      // finding one truly free of real contact. Such a piece is revealed in place instead of
      // flown — see the note above exactVerifyCandidate for why forcing a flight through it
      // would only ever be a guess.
      instantFallback: false,
      delay: 0,
      landed: false,
      durationScale,
      restWorldBox,
      restWorldPos,
      // The part's rest-pose ORIGIN in world space, as distinct from restWorldPos above,
      // which is the centre of its box. Both are needed and conflating them was a real
      // defect: the world-space flight path was being built from restWorldFromPos (an
      // ORIGIN, since the scatter layout positions origins) but aimed at restWorldPos (a
      // CENTRE). For any part whose origin sits off-centre — and LDraw parts routinely
      // pivot at bottom-of-studs, as the comment above says — the curve the collision
      // search sampled was the true curve plus a fraction of that offset, ramping from 0 to
      // full across the flight. It sampled the origin's path early and the centre's path
      // late, so it was scoring positions the piece never occupies while missing ones it
      // does. Endpoints must both be origins; restWorldPos stays the anchor for the
      // neighbour query, which only needs a representative point.
      restWorldOrigin: getRestWorldPosition(part, new THREE.Vector3()),
      // The part's own box in its own frame, plus the parent rotation needed to put it into
      // world space. Together these let the collision search test the part's real volume at
      // whatever orientation it holds, instead of a sphere around it.
      localBox: getLocalBoundingBox(part).clone(),
      parentWorldQuat: parentWorldQuat.clone(),
      // Constant offset from the part's origin to the centre of its volume, at rest
      // orientation. The PATH is the origin's, because that is what the scatter layout and
      // the rest pose both position; the collision PROXY belongs at the centre, because
      // that is where the volume is. Keeping them as a path plus a fixed offset is what
      // lets both be true at once, instead of the old blend that was neither.
      boxOffsetWorld: restWorldBox.isEmpty()
        ? new THREE.Vector3()
        : restWorldBox.getCenter(new THREE.Vector3()).sub(getRestWorldPosition(part, new THREE.Vector3())),
      restRadius,
      // Scattered starting position in WORLD space, already adjusted for the
      // minAllowedY floor clamp above — the world-space counterpart of fromPos, needed
      // because collision-avoidance sampling has to compare different parts' paths in a
      // shared space, unlike the arc hump which stays purely local per-part.
      restWorldFromPos: scatteredWorldPos.clone(),
      // Where this piece's volume sits WHILE IT WAITS in the pile. A piece that hasn't
      // launched yet is not at its rest box and is not nowhere — it is lying in the
      // scatter layout, solid and visible, so flight paths have to avoid it there too.
      // Scatter keeps the rest orientation, so this is just the rest box translated by
      // how far the origin moved.
      scatterWorldBox: restWorldBox.isEmpty()
        ? restWorldBox.clone()
        : restWorldBox.clone().translate(
            scatteredWorldPos.clone().sub(getRestWorldPosition(part, new THREE.Vector3()))
          ),
    };
  });

  // Re-cover the shadow frustum for the SCATTERED extent, not just the assembled
  // model — a many-part circular/grid scatter can spread well beyond modelMaxDim,
  // and parts outside the frustum built for the assembled footprint alone showed up
  // as a faint dashed line of shadow-clipping artifacts roughly along the scatter ring.
  const scatterFootprint = combinedBox.getSize(new THREE.Vector3());
  updateLightForModelScale(Math.max(scatterFootprint.x, scatterFootprint.z, modelMaxDim));
  renderer.shadowMap.needsUpdate = true;

  const entryByPart = new Map(explodeParts.map((e) => [e.part, e]));
  // Physical build order grown outward from the ground through real connections, both
  // derived from rendered geometry rather than the LDraw file's own `0 STEP` numbers or
  // raw height — see computeConnectionGraphs / orderByConnectedGrowth. Applies to every
  // build style, including Rain (see buildTierComparator for why height alone isn't
  // quite enough even there).
  const preferHeight = !!(activePreset && activePreset.orderBy === 'height');
  setLoadingProgress(0.08, 'Menganalisis sambungan antar keping...');
  console.time('prepare:computeConnectionGraphs');
  const { supports: supportGraph, contacts: contactGraph } = await computeConnectionGraphs(targetParts, medianDim);
  console.timeEnd('prepare:computeConnectionGraphs');
  if (stale()) return;
  console.time('prepare:verifyContactGraph');
  if (!contactVerifyEnabled) {
    lastContactVerify = { checked: 0, dropped: 0, ms: 0 };
  } else {
    const sig = partsSignature(targetParts);
    if (verifyCache && verifyCache.sig === sig) {
      // Sama persis dengan prepare sebelumnya: terapkan lagi pasangan yang gugur tanpa mengukur ulang.
      verifyCache.drops.forEach(([a, b]) => {
        if (contactGraph.get(a)) contactGraph.get(a).delete(b);
        if (contactGraph.get(b)) contactGraph.get(b).delete(a);
        if (supportGraph.get(a)) supportGraph.get(a).delete(b);
        if (supportGraph.get(b)) supportGraph.get(b).delete(a);
      });
      lastContactVerify = { checked: verifyCache.checked, dropped: verifyCache.dropped, ms: 0, cached: true };
    } else {
      const dropLog = [];
      lastContactVerify = await verifyContactGraph(targetParts, contactGraph, supportGraph, {
        dropLog,
        onProgress: (f) => setLoadingProgress(0.1 + f * 0.1, 'Memeriksa permukaan yang bersentuhan...'),
      });
      verifyCache = { sig, drops: dropLog, checked: lastContactVerify.checked, dropped: lastContactVerify.dropped };
    }
  }
  console.timeEnd('prepare:verifyContactGraph');
  if (stale()) return;
  setLoadingProgress(0.22, 'Menyusun urutan rakit...');
  // Real joins, folded in on top of the box-derived graphs. Union by default, so this can
  // only add constraints — see mergeMatingIntoGraphs for why that matters here.
  console.time('prepare:computeMatingGraph');
  const { matings, stats: matingStats } = connectorGraphMode === 'aabb'
    ? { matings: null, stats: null }
    : computeMatingGraph(targetParts);
  console.timeEnd('prepare:computeMatingGraph');
  // Note the graph is computed for every mode except 'aabb' — 'axis' needs it too, for the
  // axes alone.
  const merge = mergeMatingIntoGraphs(targetParts, supportGraph, contactGraph, matings, connectorGraphMode);
  lastMatingStats = matingStats ? { ...matingStats, mode: connectorGraphMode, added: merge.added, replaced: merge.replaced } : null;
  connectionAxisByPair = merge.axisByPair;
  // "On the ground" has to be a tolerance, not equality: the scatter floor clamp and the
  // model's own base sit a fraction of a part above the ground plane by design.
  const groundContactTol = Math.max(medianDim * 0.5, modelMaxDim * 0.01);
  const isGrounded = (part) => {
    const box = getRestWorldAABB(part);
    return !box.isEmpty() && (box.min.y - ground.position.y) <= groundContactTol;
  };
  // Parts joined to something by a shaft-in-bore, which is the join that cannot choose its
  // approach direction and therefore cannot wait.
  const axialParts = new Set();
  connectionAxisByPair.forEach((edges, part) => {
    edges.forEach((edge) => { if (edge && edge.axial) axialParts.add(part); });
  });
  lastAxialPartCount = axialParts.size;

  // Placing shafts as early as they are eligible was tried and measured worse on every
  // configuration (dump truck grid 135 -> 225 build-through, and it cost two more detached
  // placements), so insertFirst stays unused. The reasoning still looks right — a shaft cannot
  // choose its direction, so it cannot afford to wait while its bore fills up — which suggests
  // what is missing is not a better tie-break but the accessibility check that would tell the
  // order WHICH shafts are actually about to be sealed in.
  const slabMode = isTurntableMode() && turntableSlabEnabled;
  const chosenDirection = slabMode ? resolveTurntableSweep(targetParts) : (BUILD_DIRECTIONS[buildDirectionEl.value] || BUILD_DIRECTIONS.auto);
  const tierCompare = buildTierComparator(targetParts, {
    slabCount: slabMode ? TURNTABLE_SLAB_COUNT : 0,
    slabAxis: chosenDirection.axis,
    slabSign: chosenDirection.sign,
    preferBuildStep: !preferHeight,
    heightTolerance: Math.max(medianDim * 0.15, 1),
    sweepAxis: chosenDirection.axis,
    sweepSign: chosenDirection.sign,
    continuityEps: Math.max(medianDim * CONTINUITY_EPS_FACTOR, CONTINUITY_EPS_FLOOR),
  });
  // The accessibility view of the model: what is built so far, which ways each piece may come
  // in, and how far it has to travel to get there.
  const accessAxes = buildAccessAxes(targetParts, connectionAxisByPair);
  const accessStandoff = new Map(targetParts.map((part, i) => [
    part, standoffFor(partMaxDims[i], medianDim, arcHeight),
  ]));
  // What each piece is allowed to overlap on its way in: itself, and the parts it is joined
  // to. A join IS the two volumes meeting — a stud sits inside the brick above it and an axle
  // sits inside its bore — so counting those as obstructions would report every piece in the
  // model as walled in.
  const accessExempt = new Map(targetParts.map((part) => {
    const set = new Set([part]);
    const edges = connectionAxisByPair.get(part);
    if (edges) edges.forEach((_edge, other) => set.add(other));
    return [part, set];
  }));

  let { order: buildOrder, unattachedPlacements } = orderByConnectedGrowth(
    targetParts, supportGraph, contactGraph, isGrounded, tierCompare
  );

  if (accessOrderingEnabled) {
    // Only SHAFTS are repaired.
    //
    // The repair was first written for every sealed piece and that is far too broad. On the
    // Vespa it promoted 361 of 1057 pieces — a third of the model reordered — and cost 30
    // extra detached placements, because the contact graph it validates against is box
    // adjacency while the audit measures real surface distance, so "still attached" and
    // "actually touching" part company as soon as the order moves much.
    //
    // The problem it exists for is narrower than that anyway. A brick has six ways in and is
    // rarely sealed in any real sense; a shaft has exactly one, along its bore, and is sealed
    // the moment anything lands in that line. Restricting the repair to the pieces that
    // genuinely cannot choose another way keeps it to a handful per model.
    const repairable = repairShaftsOnly ? new Set() : null;
    if (repairable) {
      connectionAxisByPair.forEach((edges, part) => {
        edges.forEach((edge) => { if (edge && edge.axial) repairable.add(part); });
      });
    }

    const repaired = repairSealedPlacements(buildOrder, {
      supportGraph, contactGraph, accessAxes, accessStandoff, accessExempt, medianDim,
      repairable,
    });
    buildOrder = repaired.order;
    lastSealedInCount = repaired.sealedAfter;
    lastSealedBefore = repaired.sealedBefore;
    lastPromotions = repaired.moved;
  } else {
    lastSealedInCount = 0;
    lastSealedBefore = 0;
    lastPromotions = 0;
  }
  lastUnattachedPlacements = unattachedPlacements;
  window.__disasmGraphs = { supportGraph, contactGraph, isGrounded };
  // Urutan dari pembongkaran terbalik: tiap keping punya lintasan lurus yang terbukti bebas pada keping yang sudah terpasang.
  lastDisasm = { used: false, stuck: 0, moved: 0, ms: 0, skipped: '' };
  explodeParts.forEach((e) => { e.disasmDir = null; e.disasmClear = 0; e.disasmStuck = false; e.crane = false; });
  // Dua tingkat: penuh (uji sapuan, opsi "Urutan bebas tembus", lambat) atau ringan (hanya aturan pegangan, selalu aktif).
  const sweepsOn = !!(disasmEl && disasmEl.checked && scatterLayoutEl.value !== 'instant' && explodeParts.length <= DISASM_MAX_PARTS);
  const attachOn = !sweepsOn && !window.__noAttach && explodeParts.length <= ATTACH_ORDER_MAX_PARTS;   // __noAttach: hanya untuk uji banding
  if (disasmEl && disasmEl.checked && scatterLayoutEl.value !== 'instant' && explodeParts.length > DISASM_MAX_PARTS) {
    lastDisasm.skipped = 'model ' + explodeParts.length + ' keping > ' + DISASM_MAX_PARTS;
  }
  if (sweepsOn || attachOn) {
    {
      if (sweepsOn && loadingOverlayEl && loadingOverlayEl.style.display !== 'grid') { prepareOverlayOwned = true; showLoading('Merencanakan urutan bebas tembus...'); await yieldForPaint(); }
      try {
        window.__plannerInput = buildOrder.map((p) => p.name + '#' + explodeParts.findIndex((e) => e.part === p));
        // Hasil perencana hanya bergantung pada geometri model, urutan masukan, dan graf kontak: pakai ulang bila sama.
        const planKey = (sweepsOn ? 'S' : 'A') + partsSignature(targetParts) + '|' + window.__plannerInput.join(',');
        (window.__planKeys = window.__planKeys || []).push({ n: planKey.length, hit: disasmCache.has(planKey) });
        let plan = disasmCache.get(planKey) || null;
        if (plan) plan = { ...plan, ms: 0, cached: true };
        else plan = await planDisassemblyOrder(explodeParts, buildOrder, {
          supportGraph, contactGraph, isGrounded, shouldAbort: stale, sweeps: sweepsOn,
          onProgress: (f) => { if (sweepsOn) setLoadingProgress(0.22 + f * 0.06, 'Merencanakan urutan bebas tembus ' + Math.round(f * 100) + '%'); },
        });
        if (stale()) return;
        if (!plan.cached) cacheRemember(disasmCache, planKey, plan);
        if (!plan.cached) console.log('prepare:orderPlanner(' + (sweepsOn ? 'sweeps' : 'attach') + ') ' + plan.ms + ' ms, ' + explodeParts.length + ' parts');
        buildOrder = plan.order;
        window.__plannedOrder = plan.order;
        if (sweepsOn) {
          plan.freeDir.forEach((v, i) => { explodeParts[i].disasmDir = v.dir; explodeParts[i].disasmClear = v.clear; explodeParts[i].disasmBuilt = v.built; });
          plan.stuck.forEach((part) => { entryByPart.get(part).disasmStuck = true; });
        }
        lastDisasm = { used: true, stuck: plan.stuck.length, moved: plan.moved, ms: plan.ms, cached: !!plan.cached, skipped: '' };
      } catch (err) { lastDisasm.skipped = 'gagal: ' + (err && err.message); }
    }
  }
  if (layoutKey === 'rain') buildOrder = rainFallOrder(buildOrder, supportGraph);
  lastAssemblyConflicts = [];
  if (!rackStyleNow) clearRack();
  const batchSize = resolveBatchSize(buildOrder.length);
  if (batchHintEl) batchHintEl.textContent = batchSize > 1
    ? `${batchSize} keping terpasang sekaligus: ±${Math.ceil(buildOrder.length / batchSize)} langkah untuk ${buildOrder.length} keping (satu per satu: ${buildOrder.length}).`
    : 'Satu per satu: tiap keping menunggu giliran. Pilih lebih banyak supaya beberapa keping terpasang bersamaan, atau Otomatis untuk model besar (1000+ keping).';
  if (batchSize > 1 && avoidClipOn()) {
    const grouped = groupIndependentBatches(buildOrder, batchSize, { supportGraph, contactGraph, connectionAxisByPair, medianDim });
    buildOrder = grouped.order;
    if (autoTargetDurationEl.checked) fitTargetDuration(grouped.groups, buildOrder.length, batchSize);
    buildOrder.forEach((part, i) => {
      entryByPart.get(part).delay = grouped.slotDelay(i);
    });
    lastBatchGroups = grouped.groups;
    if (batchHintEl) batchHintEl.textContent = `Hingga ${batchSize} keping sekaligus, hanya yang saling bebas (tidak bersentuhan) supaya tidak tembus: ${grouped.groups} langkah untuk ${buildOrder.length} keping.`;
  } else {
    lastBatchGroups = 0;
    buildOrder.forEach((part, i) => {
      entryByPart.get(part).delay = batchedDelay(i, batchSize);
    });
  }
  // Rak komponen: titik awal keping = sel rak; harus ditetapkan sebelum tetangga/arah pendekatan/jalur dihitung.
  if (rackStyleNow) setupRack(explodeParts, buildOrder, entryByPart);
  if (queueNow) {
    setupQueue(explodeParts, buildOrder, entryByPart, combinedBox.clone(), minAllowedY, batchSize);
    combinedBox.union(queueFrameBox);
  }

  // The axis this piece is actually joined along, taken from its mating with whichever
  // neighbour is placed EARLIEST. That is the join it has to be seated onto: by the time this
  // piece flies, that neighbour is already there, so its axis is the direction the piece must
  // come in from. A later-placed neighbour's axis would describe a join that does not exist
  // yet at this moment in the build.
  const slotOf = new Map(buildOrder.map((part, i) => [part, i]));
  let axisFromMating = 0;
  explodeParts.forEach((e) => {
    e.connectionAxis = null;
    e.connectionAxial = false;
    // Every part this one is genuinely joined to. Its final resting volume is SUPPOSED to
    // overlap these, so the collision search must not read seating into them as clipping.
    e.mates = new Set();
    const edges = connectionAxisByPair.get(e.part);
    if (!edges || !edges.size) return;
    const own = slotOf.get(e.part);
    let bestSlot = Infinity;
    let best = null;
    edges.forEach((edge, other) => {
      e.mates.add(other);
      const slot = slotOf.get(other);
      if (slot === undefined || slot >= own) return;   // not yet placed when this piece flies
      if (slot < bestSlot) { bestSlot = slot; best = edge; }
    });
    if (best) { e.connectionAxis = best.axis; e.connectionAxial = !!best.axial; axisFromMating++; }
  });
  lastConnectionAxisCount = axisFromMating;

  // Collision-aware movement: precomputed once here (not reactively per frame) so any
  // correction is a value already fixed and eased in continuously — see
  // precomputeCollisionAvoidance's comment for why that's what keeps this from ever
  // visibly "popping". Order matters: neighbours feed the approach-direction choice,
  // which fixes each part's arrival axis, which the flight paths are then built around,
  // and only then is any extra clearance layered on without disturbing that axis.
  // Resolved once here so the collision search's inner loop never re-derives them: box
  // emptiness never changes, and a piece's landing time follows straight from its delay.
  // Keping yang tersembunyi sampai gilirannya (Hujan) tidak bisa ditembus secara visual selagi menunggu, jadi bukan penghalang.
  // Antrean sudah melakukan hal yang sama lewat setupQueue.
  if (hideUntilTurn && !queueNow) explodeParts.forEach((e) => { e.scatterWorldBox = new THREE.Box3(); });
  explodeParts.forEach((e) => {
    e.restBoxUsable = !!(e.restWorldBox && !e.restWorldBox.isEmpty());
    e.scatterBoxUsable = !!(e.scatterWorldBox && !e.scatterWorldBox.isEmpty());
    e.landTimeAbs = e.delay + perPartDuration * (e.durationScale || 1);
  });

  rodAxisDisagreements = [];
  computeAssemblyNeighbors(explodeParts, partMaxDims, medianDim, arcHeight);
  // Resolved once, after neighbours are known: the collision inner loop runs millions of
  // times and must not be doing Set lookups on Object3D references.
  explodeParts.forEach((e) => {
    e.mateEntries = new Set();
    if (!e.mates) return;
    (e.nearby || []).forEach((c) => { if (e.mates.has(c.part)) e.mateEntries.add(c); });
  });
  computeApproachDirections(explodeParts, {
    perPartDuration,
    groundY: ground.position.y,
    medianDim,
    partMaxDims,
    arcHeightBase: arcHeight,
  });
  explodeParts.forEach((e) => {
    if (!e.disasmDir || e.disasmStuck) return;
    // Arah bebas hasil pembongkaran jadi pilihan pertama; peringkat lama tetap di belakangnya sebagai cadangan.
    const d = [e.disasmDir.x, e.disasmDir.y, e.disasmDir.z];
    e.approachRanking = [d, ...(e.approachRanking || []).filter((a) => Math.abs(a[0] * d[0] + a[1] * d[1] + a[2] * d[2]) < 0.999)];
    e.approachAxis = d;
    e.disasmLeg = Math.max(6, e.disasmClear + 3);
    e.standoff = Math.max(e.standoff || 0, e.disasmLeg / 0.6 + 2);   // ruas lurus dibatasi 0,6 x standoff (applyApproach)
  });
  if (layoutKey === 'rain') {
    // Hujan jatuh lurus dari atas: sumbu pendekatan dunia [0,1,0]. Tanpa ini sumbu dipilih dari ruang terlapang di sekitar tujuan
    // dan jalur Bezier tertarik menyamping ke tetangga (Hujan melewati pencarian jalur, jadi tidak ada yang meluruskannya).
    explodeParts.forEach((e) => { e.approachRanking = [[0, 1, 0]]; e.approachAxis = [0, 1, 0]; });
  }
  buildFlightPaths(explodeParts, { arcHeightBase: arcHeight, useArc });
  setLoadingProgress(0.3, 'Merencanakan jalur terbang...');
  const collisionDone = await precomputeCollisionAvoidance(explodeParts, {
    onProgress: (f) => setLoadingProgress(0.3 + f * 0.65, `Merencanakan jalur terbang ${Math.round(f * 100)}%`),
    shouldAbort: stale,
    arcHeightBase: arcHeight,
    perPartDuration,
    easeFn: EASING_FNS[(activePreset && activePreset.easing) || 'smoothstep'] || easeAssembly,
    useArc,
    // Known at prepare time — flightStyleEl re-prepares on change — so the search can
    // account for the in-flight offset this style adds rather than ignoring it.
    flightStyle: flightStyleEl.value,
    groundY: ground.position.y,
    presnapScale,
  });
  if (!collisionDone || stale()) return;   // prepare yang lebih baru sudah mengambil alih
  explodeParts.forEach((e) => { if (e.disasmStuck) e.instantFallback = true; });   // saling mengunci: muncul di tempat, tidak diterbangkan
  buildArcLengthTables(explodeParts, presnapScale);

  explodeParts.forEach((e) => {
    e.part.position.copy(e.fromPos);
    e.part.quaternion.copy(e.fromQuat);
    updatePartShadow(e);
    // Visibility and scale are touched by instant snap AND by any individual piece the
    // exact-geometry search fell back on (see exactVerifyCandidate) — both are reset for
    // every style: switching away from instant snap, or re-preparing after a fix that
    // resolves a fallback, must not leave a part hidden or mid-pop.
    e.part.visible = !(instantSnap || (hideUntilTurn && !(e.queueAppearAt <= 0)) || e.instantFallback);
    e.part.scale.copy(e.restScale);
    if (e.queueAppearAt !== undefined && e.rackScale0) e.part.scale.multiplyScalar(e.rackScale0);
    // Selama persiapan (berjalan bertahap) simulasi lama bisa sempat memproses keping baru dan menandainya mendarat;
    // tanpa ini keping itu tetap "sudah jadi" saat rakitan diulang.
    e.landed = false;
  });

  explodeState = { elapsed: 0, useArc, arcHeight };
  assemblyPhase = 'ready';
  // Rak baru mulai dari keadaan awal: tidak ada kabel tersisa dari keping lama yang sempat bergerak selama persiapan.
  if (rack.active) { rack.cells.forEach((c) => { c.evIdx = 0; }); updateRack(0); updateRackCables(-1e9); }
  updatePlayPauseButton();
  if (reframeCamera && !rackStyleNow) {
    // Antrean rapi: keping menunggu jauh di sisi, jadi membingkai kotak gabungan (model + antrean) membuat model jadi kecil di tengah.
    // Bingkai model JADI saja, rapat dan di tengah (seperti Reels); antrean masuk dari tepi layar.
    const restBox = new THREE.Box3();
    if (scatterLayoutEl && scatterLayoutEl.value === 'queue') explodeParts.forEach((e) => { if (e.restWorldBox) restBox.union(e.restWorldBox); });
    if (!restBox.isEmpty()) fitCameraToBoxTight(restBox);
    else frameCameraToBoxAroundAnchor(combinedBox, center);
  }
  // Request an immediate refresh after the batch transform so the next frame cannot
  // briefly display the previous assembled/scattered pose's shadow.
  renderer.shadowMap.needsUpdate = true;

  if (cameraFollowEl.checked) {
    refreshFollowParams();
  }
  // Setelah refreshFollowParams: jeda pindah shot menggeser delay keping, jadi pengukuran harus memakai jadwal final.
  // landTimeAbs dihitung sebelum jeda disisipkan; setelah delay bergeser nilainya basi dan keping dianggap sudah mendarat padahal masih terbang.
  explodeParts.forEach((e) => { e.landTimeAbs = e.delay + perPartDuration * (e.durationScale || 1); });
  if (noClipEl && noClipEl.checked) {
    // Pemeriksaan diulang SESUDAH keping dikembalikan ke keadaan awal (seperti saat Play): pemanggilan yang berjalan pada
    // keadaan itu terbukti menemukan tembus yang dilewatkan pemanggilan di tengah prepare (truk 130 keping: 83 tembus -> 0).
    const resetForPlay = () => {
      explodeParts.forEach((e) => {
        e.part.position.copy(e.fromPos);
        e.part.quaternion.copy(e.fromQuat);
        e.part.visible = !(instantSnap || (hideUntilTurn && !(e.queueAppearAt <= 0)) || e.instantFallback);
        e.part.scale.copy(e.restScale);
        if (e.queueAppearAt !== undefined && e.rackScale0) e.part.scale.multiplyScalar(e.rackScale0);
        e.landed = false;
        updatePartShadow(e);
      });
      explodeState = { elapsed: 0, useArc, arcHeight };
      assemblyPhase = 'ready';
    };
    // Kunci cache = jalur terbang dan urutan, BUKAN waktu mutlak: mode kamera hanya menggeser waktu mulai (jeda shot), tidak
    // jalur, jadi ganti mode kamera / gaya rakit yang tidak mengubah jalur tidak perlu memeriksa ulang.
    const ncKey = (() => {
      const r = (v) => Math.round(v * 10);
      const order = explodeParts.map((e, i) => [e, i]).sort((x, y) => (x[0].delay - y[0].delay) || (x[1] - y[1]));
      let prev = null;
      const bits = order.map(([e, i]) => {
        const dd = prev === null ? 0 : Math.min(e.delay - prev, perPartDuration * 2);
        prev = e.delay;
        const ax = e.approachAxis || [0, 0, 0];
        return [i, r(dd), r(e.fromPos.x), r(e.fromPos.y), r(e.fromPos.z), r(ax[0] * 100), r(ax[1] * 100), r(ax[2] * 100),
          r(e.standoff || 0), r(e.liftHeight || 0), e.crane ? 1 : 0, e.hasDetour ? 1 : 0, r(e.legLen || 0), e.instantFallback ? 1 : 0,
          r((e.durationScale || 1) * 100)].join(':');
      });
      return partsSignature(targetParts) + '|' + scatterLayoutEl.value + '|' + flightStyleEl.value + '|' + perPartDuration.toFixed(3) + '|' + bits.join(',');
    })();
    const cached = noClipCache.get(ncKey);
    if (cached) {
      explodeParts.forEach((e, i) => { if (cached.flags.has(i)) e.instantFallback = true; });
      resetForPlay();
      lastNoClipStats = { checked: true, fallback: cached.fallback, ms: 0, cached: true, skipped: '' };
      renderer.shadowMap.needsUpdate = true;
      return;
    }
    if (loadingOverlayEl && loadingOverlayEl.style.display !== 'grid') {
      prepareOverlayOwned = true;
      showLoading('Memeriksa keping yang menembus...');
      await yieldForPaint();
    }
    setLoadingProgress(0.95, 'Memeriksa keping yang menembus...');
    let flaggedTotal = 0, msTotal = 0;
    const roundsStart = performance.now();
    for (let round = 0; round < 4; round++) {
      // Putaran tambahan dibatasi waktunya supaya loading tetap wajar; model kecil biasanya selesai jauh sebelum batas ini.
      if (round > 0 && performance.now() - roundsStart > NOCLIP_EXTRA_ROUNDS_BUDGET_MS) break;
      await guaranteeNoClip(explodeParts, { onProgress: (f) => setLoadingProgress(0.95 + f * 0.05, 'Memeriksa tembus ' + Math.round(f * 100) + '%'), shouldAbort: stale });
      if (stale()) return;
      resetForPlay();
      flaggedTotal += lastNoClipStats.fallback || 0;
      msTotal += lastNoClipStats.ms || 0;
      if (!lastNoClipStats.checked || !lastNoClipStats.fallback) break;
    }
    if (lastNoClipStats.checked) {
      lastNoClipStats = { ...lastNoClipStats, fallback: flaggedTotal, ms: msTotal };
      const flags = new Set();
      explodeParts.forEach((e, i) => { if (e.instantFallback) flags.add(i); });
      cacheRemember(noClipCache, ncKey, { flags, fallback: flaggedTotal });
    }
    renderer.shadowMap.needsUpdate = true;
  }
}

// A stable "typical part size" for this run, so the follow-cam's zoom/near-plane hold
// steady instead of re-tightening every time a different-sized part becomes active.
// Recomputed fresh right before actually playing (not just at prepare-time), so the
// zoom slider still takes effect even when a model auto-scattered on load before the
// user ever touched the follow checkbox/slider — otherwise the very first play would
// keep whatever stale value (or hardcoded fallback) was baked in back at prepare-time.
// Also recomputes the assembly center, used to preserve the camera's current viewing
// direction while its target and position translate toward each active part.
function refreshFollowParams() {
  if (!explodeParts.length) return;
  // Semua ukuran di bawah (pusat, AABB, jadwal) dihitung pada pose dasar model; kalau
  // meja putar sedang memutarnya, kembalikan dulu.
  resetTurntable();
  captureTurntableBase();
  const partDims = [];
  const worldPos = new THREE.Vector3();
  followCenterWorld.set(0, 0, 0);
  explodeParts.forEach((e) => {
    getRestWorldPosition(e.part, worldPos);
    followCenterWorld.add(worldPos);
    const box = getLocalBoundingBox(e.part);
    if (!box.isEmpty()) {
      const s = box.getSize(new THREE.Vector3());
      partDims.push(Math.max(s.x, s.y, s.z));
    }
  });
  followCenterWorld.divideScalar(explodeParts.length);
  // Waypoints need followCenterWorld (their view direction is defined relative to it) already
  // settled, so this has to come after the loop above, not before it.
  if (isTurntableMode()) frameTurntableCamera();
  turntableCamAz = azimuthOf(worldPos.copy(camera.position).sub(followCenterWorld));
  buildCameraWaypoints();
  // 25th-percentile, not the true smallest — a single tiny outlier part (a 1x1 clip,
  // say) shouldn't drag the whole follow-cam's distance/near-plane calibration down
  // with it. Deliberately NOT the median: for a model mixing small clips/plates with
  // large panels (e.g. a spread-out multi-sub-build set), the median can run 2x+
  // higher than the smallest, which inflates this term enough to cancel out — or
  // even reverse — the separate fix that reduced modelMaxDim's weight below, making
  // the "tighter framing" fix net WIDER instead for exactly the models it targeted.
  partDims.sort((a, b) => a - b);
  const typicalDimIndex = Math.floor(partDims.length * 0.25);
  const medianPartDim = partDims.length ? partDims[typicalDimIndex] : NaN;
  // Preserve the current camera side for the complete follow sequence.
  followViewDir.copy(camera.position).sub(followCenterWorld);
  if (followViewDir.lengthSq() < 1e-6) followViewDir.set(1, 0.7, 1);
  // A follow run must retain an elevated viewing direction. A nearly horizontal
  // direction makes low bricks pull both the camera and its aim down to the floor.
  if (lockGroundOrbitEl.checked) {
    followViewDir.y = Math.max(followViewDir.y, followViewDir.length() * 0.28);
  }
  followViewDir.normalize();

  const typicalPartDim = Number.isFinite(medianPartDim) ? medianPartDim : modelMaxDim * 0.05;
  followNear = Math.max(0.01, typicalPartDim * 0.05);
  // Was `Math.max(modelMaxDim * 0.6, typicalPartDim * 12)` — for a model with
  // sub-builds spread far apart (e.g. separate vehicle + stand + minifigs), the
  // whole-model span dominated and forced a wide shot even while just one small
  // local cluster was being worked on. Switched to `clamp` with an explicit CEILING
  // (not just a lower floor) so the part-size term can never blow past a fraction of
  // modelMaxDim either — a floor-only fix still let a heterogeneous part-size
  // distribution (e.g. a model mixing tiny clips with large panels) inflate the
  // part-based term past what the OLD formula produced, making it accidentally
  // WIDER instead of tighter for exactly the spread-out models this targets.
  //
  // Range widened from [0.15, 0.35] — confirmed by direct screenshot comparison that
  // the old ceiling produced an uncomfortably tight shot (a couple of studs filling
  // the whole frame, no sense of the rest of the build) even at the default zoom
  // slider value, nowhere near as pleasant as the initial wide establishing shot
  // (frameCameraToBox, which lands around ~1.3-1.5x modelMaxDim for a compact model).
  // This keeps the cinematic dolly-in feel but no longer reads as an extreme macro.
  followCloseDistance = THREE.MathUtils.clamp(
    typicalPartDim * 12,
    modelMaxDim * 0.55,
    modelMaxDim * 0.9
  ) * parseFloat(followZoomEl.value);
  followSmoothedInit = false;
  frameDist = null;
}

// --- Playback transport (play / pause / restart / stop) ---
async function playAssembly() {
  if (!model || !explodeParts.length) return;
  // Rak komponen terikat pada pose kamera saat disiapkan; kamera yang sudah digeser = siapkan ulang dulu.
  if (assemblyPhase === 'ready' && rackCameraMoved()) await prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
  if (assemblyPhase === 'done' || assemblyPhase === 'idle') {
    // DITUNGGU, bukan fire-and-forget: prepareAssembly() sekarang async (lihat alasannya di
    // komentar GRAPH_YIELD_PART_THRESHOLD) - tanpa await ini, baris-baris SETELAH blok if ini
    // (termasuk mulai animasi) berjalan sebelum keping sungguhan dipindah ke posisi sebarnya
    // dan delay rakitnya dihitung, bukan cuma "terasa lambat" tapi rakitan bisa mulai dari
    // posisi lama/salah. Berlaku juga untuk pemanggil playAssembly() yang TIDAK menunggunya -
    // mereka tetap benar karena ditunggu DI SINI, bukan tanggung jawab mereka lagi.
    await prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
  }
  // Clear any residual OrbitControls damping before scripted camera motion takes
  // ownership. Otherwise the tail of the user's last orbit is added to the first
  // follow frames and reads as a sudden camera drop.
  const dampingEnabled = controls.enableDamping;
  controls.enableDamping = false;
  controls.update();
  controls.enableDamping = dampingEnabled;
  if (cameraFollowEl.checked) {
    refreshFollowParams();
  }
  // only start a fresh track if one isn't already going — resuming from pause should
  // pick the music back up mid-stream, not restart it from the beginning
  if (!musicSourceNode) startMusic();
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
  resetTurntable();
  const preset = BUILD_STYLE_PRESETS[buildStyleEl.value] || {};
  const hideForInstant = !!(preset.instantSnap || preset.hideUntilTurn);
  explodeParts.forEach((e) => {
    e.part.position.copy(e.fromPos);
    e.part.quaternion.copy(e.fromQuat);
    updatePartShadow(e);
    e.part.visible = !(hideForInstant || e.instantFallback);
    e.part.scale.copy(e.restScale);
    e.landed = false;
  });
  renderer.shadowMap.needsUpdate = true; // parts snapped back — refresh, same reason as above
  stopMusic();
  assemblyPhase = 'ready';
  rackCenter = null;
  rackSpin = null;
  if (rack.active) { rack.cells.forEach((c) => { c.evIdx = 0; }); updateRack(0); updateRackCables(-1e9); }
  updatePlayPauseButton();
  setStatus('Dihentikan. Tekan "Mulai rakit" untuk merakit lagi.', 'ready');
}

// Put every part at its finished pose without playing the build.
//
// The mirror of stopAssembly, which snaps everything back to the scatter. Used when a model
// should arrive already built: prepareAssembly still runs, so the scatter, the order and the
// flight paths are all there and pressing play still works — the parts are simply placed at
// the end of them instead of the start.
function settleAssembled() {
  if (!explodeParts.length) return;
  explodeState.elapsed = 0;
  explodeParts.forEach((e) => {
    e.part.position.copy(e.toPos);
    e.part.quaternion.copy(e.toQuat);
    // Finished means visible and full size, whatever style was mid-flight when this ran.
    e.part.visible = true;
    e.part.scale.copy(e.restScale);
    e.landed = true;
  });
  if (model) model.updateMatrixWorld(true);
  renderer.shadowMap.needsUpdate = true;
  assemblyPhase = 'done';
  updatePlayPauseButton();
}

const playPauseIconEl = playPauseBtn.querySelector('.playPauseIcon');
// Selama persiapan tombol mulai tidak bisa ditekan (keping dan rak lama belum diganti yang baru).
function setPlayLocked(on) {
  playPauseBtn.disabled = !!on;
  playPauseBtn.style.opacity = on ? '0.55' : '';
}

function updatePlayPauseButton() {
  const playing = assemblyPhase === 'playing';
  const label = playing ? 'Jeda' : 'Mulai rakit';
  // Kalau HTML yang ter-cache di browser lebih lama dari app.js ini (server lama tanpa
  // header no-cache, atau reload yang setengah-setengah), .playPauseIcon bisa saja belum
  // ada di markup. Sebelum ada penjagaan ini, .textContent pada null MELEMPAR ERROR di sini
  // dan menghentikan sisa fungsi klik lebih awal — play/jeda jadi terlihat "tidak terjadi
  // apa-apa" padahal assemblyPhase-nya sendiri sudah berubah benar di baris sebelumnya.
  // Fallback ke teks polos supaya tombolnya tetap jujur soal statusnya apa pun keadaan HTML-nya.
  if (playPauseIconEl) {
    // Karakter jeda ditulis dua kali (bukan satu glyph "pause" resmi Unicode) karena
    // dukungan font untuk glyph itu tidak semenyeluruh dua batang biasa — konsisten dengan
    // simbol lain di baris ikon (■ untuk Stop, dst.) yang juga dipilih karena tersedia di
    // hampir semua font, bukan yang paling "resmi" secara Unicode.
    playPauseIconEl.textContent = playing ? '❚❚' : '▶';
  } else {
    playPauseBtn.textContent = label;
  }
  playPauseBtn.classList.toggle('is-playing', playing);
  playPauseBtn.title = label;
  playPauseBtn.setAttribute('aria-label', label);
}

// --- Procedurally synthesized sound effects (Web Audio API, no external audio file) ---
// Use separate outputs for live monitoring and the MediaRecorder audio track. This
// lets recording compensate for canvas/encoder latency without making the sound the
// user hears from the speakers feel late.
let audioDestination = null;
let monitorGain = null;
let recordingGain = null;
// Background music is a continuous ambient bed, not a discrete event tied to a
// specific landed frame — unlike snap/completion sounds it doesn't need the
// recording-latency-compensating delay queue, so it connects straight to both
// outputs like the simpler pre-latency-fix sound routing used to.
let musicGain = null;
let musicSourceNode = null;
// Events found while stepping a recording frame are held until AFTER that frame is
// rendered and submitted. This stops Web Audio entering the muxer before the pose.
const recordingAudioQueue = [];
// Chromium's canvas/video pipeline commonly trails Web Audio. Keep recorded audio
// behind the visual event by a small, explicit amount. This applies only to the
// recording track; the sound heard while previewing remains immediate.
//
// Dulu tetap 0,35 detik (Agustus 2026), disetel waktu rekaman masih WebM dan audio dilepas sebelum frame-nya dikirim.
// Sejak audio dilepas SETELAH frame dikirim (flushRecordingAudioQueue) dan format beralih ke MP4/AAC, angka itu jadi
// kompensasi ganda dan suara di file terdengar terlambat. Sekarang bawaannya kecil dan bisa disetel pengguna
// (slider "Sinkron suara rekam"), karena selisih sebenarnya berbeda per komputer.
const RECORDING_AUDIO_OFFSET_KEY = 'viewerRecAudioOffset';
const RECORDING_AUDIO_OFFSET_DEFAULT = 0.08;
let recordingAudioDelaySeconds = (() => {
  try {
    const v = parseFloat(localStorage.getItem(RECORDING_AUDIO_OFFSET_KEY));
    return Number.isFinite(v) ? Math.min(0.6, Math.max(0, v)) : RECORDING_AUDIO_OFFSET_DEFAULT;
  } catch { return RECORDING_AUDIO_OFFSET_DEFAULT; }
})();
let musicRecordingDelay = null;   // DelayNode: musik di file rekaman ikut ditunda sebesar yang sama dengan suara klik

function getAudioContext() {
  if (!audioCtx) {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    audioDestination = audioCtx.createMediaStreamDestination();
    monitorGain = audioCtx.createGain();
    monitorGain.connect(audioCtx.destination);
    recordingGain = audioCtx.createGain();
    recordingGain.connect(audioDestination);
    musicGain = audioCtx.createGain();
    musicGain.gain.value = parseFloat(musicVolumeEl.value);
    musicGain.connect(audioCtx.destination);
    // Jalur rekaman musik lewat penundaan yang sama dengan suara klik, supaya keduanya tetap sejajar di file.
    musicRecordingDelay = audioCtx.createDelay(1);
    musicRecordingDelay.delayTime.value = recordingAudioDelaySeconds;
    musicGain.connect(musicRecordingDelay);
    musicRecordingDelay.connect(audioDestination);
  }
  return audioCtx;
}

const recordAudioOffsetEl = document.getElementById('recordAudioOffset');
const recordAudioOffsetLabelEl = document.getElementById('recordAudioOffsetLabel');
if (recordAudioOffsetEl) {
  recordAudioOffsetEl.value = String(recordingAudioDelaySeconds);
  const showOffset = () => { recordAudioOffsetLabelEl.textContent = `${Math.round(recordingAudioDelaySeconds * 1000)} ms`; };
  showOffset();
  recordAudioOffsetEl.addEventListener('input', () => {
    recordingAudioDelaySeconds = Math.min(0.6, Math.max(0, parseFloat(recordAudioOffsetEl.value) || 0));
    if (musicRecordingDelay) musicRecordingDelay.delayTime.value = recordingAudioDelaySeconds;
    showOffset();
    try { localStorage.setItem(RECORDING_AUDIO_OFFSET_KEY, String(recordingAudioDelaySeconds)); } catch { /* penyimpanan tidak tersedia */ }
  });
}

function ensureAudioUnlocked() {
  const ctx = getAudioContext();
  if (ctx.state === 'suspended') ctx.resume();
}

// --- Background music: optional, off by default ("Tidak ada musik"). No bundled
// tracks ship yet (unlike the pop/completion sound effects) — add entries to
// BUILTIN_SOUNDS-style fetches here once royalty-cleared tracks are available; for
// now the only way in is the upload button, same session-only pattern as custom SFX.
function stopMusic() {
  if (musicSourceNode) {
    try {
      musicSourceNode.stop();
    } catch {
      // already stopped — AudioBufferSourceNode throws if stop() is called twice
    }
    musicSourceNode.disconnect();
    musicSourceNode = null;
  }
}

function startMusic() {
  stopMusic();
  if (musicChoiceEl.value === 'none') return;
  const buffer = customSounds.get(musicChoiceEl.value);
  if (!buffer) return;
  const ctx = getAudioContext();
  if (ctx.state === 'suspended') return; // not unlocked by a user gesture yet
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.loop = true; // keeps playing under builds longer than the track itself
  source.connect(musicGain);
  source.start(ctx.currentTime);
  musicSourceNode = source;
}

// Bundled sound files shipped with the app (audio/) — decoded once at startup into
// `customSounds` (the same map playCustomSound() already reads from for uploads), so
// they're available immediately with no upload step and no re-upload after a refresh.
const BUILTIN_SOUNDS = {
  pop1: 'audio/pop1.mp3',
  pop2: 'audio/pop2.mp3',
  pop3: 'audio/pop3.mp3',
  // pop4-pop9: disintesis sendiri (noise tersaring + nada rendah melengkung turun, dengan
  // ekor lebih lembut dan sedikit kehangatan lewat soft-clip), bukan rekaman - supaya tidak
  // ada pertanyaan lisensi, dan supaya karakternya bisa ditala langsung ke arah "lebih ASMR"
  // (bulat, memuaskan) yang diminta, bukan sekadar klik tajam. Lihat scripts/gen-pop-sounds.py.
  pop4: 'audio/pop4.mp3',
  pop5: 'audio/pop5.mp3',
  pop6: 'audio/pop6.mp3',
  pop7: 'audio/pop7.mp3',
  pop8: 'audio/pop8.mp3',
  pop9: 'audio/pop9.mp3',
  fairydust: 'audio/Fairy Dust.mp3',
  wow: 'audio/Wow.mp3',
  // Rekaman klik keping asli (bukan sintetis) - diminta untuk terdengar lebih "nyata"
  // dibanding pop1-9.
  clip: 'audio/clip.mp3',
  bricksHit: 'audio/lego-bricks-hitting-each-other.mp3',
  plasticClick: 'audio/surge-protector-switch-plastic-click.mp3',
  slotIn: 'audio/slot-in.mp3',
  ctakCtak: 'audio/ctak ctak.mp3',
};
// Pilihan "variasi" di dropdown: satu suara acak dari pool tiap keping terpasang, bukan
// sama persis tiap kali - sama ide dengan pop-mix, sekarang digeneralisasi supaya pool baru
// tidak perlu baris if terpisah di playCustomSound().
const MIX_POOLS = {
  'pop-mix': ['pop1', 'pop2', 'pop3', 'pop4', 'pop5', 'pop6', 'pop7', 'pop8', 'pop9'],
  'brick-mix': ['clip', 'bricksHit', 'plasticClick', 'slotIn', 'ctakCtak'],
};
// Ditunda lewat requestIdleCallback, BUKAN diambil langsung saat skrip ini jalan: 11 berkas
// kecil yang semuanya fetch() di saat bersamaan dengan modul three.js, partsCatalog.json,
// dan font Google ikut berebut jatah koneksi paralel Chrome (biasanya ~6 per host) - tiap
// berkas jadi ANTRE, bukan benar-benar lambat diunduh. Terukur: tiap mp3 kecil (~2KB) makan
// 700-840ms bukan karena ukurannya, tapi karena menunggu giliran di belakang berkas yang
// jauh lebih penting untuk tampilan pertama. Suara baru dipakai setelah model dimuat dan
// mulai dirakit, jadi menunggu sampai browser benar-benar luang tidak terasa sama sekali,
// sementara waktu sampai halaman pertama kali bisa dipakai jadi lebih cepat.
const loadBuiltinSounds = () => {
  Object.entries(BUILTIN_SOUNDS).forEach(([key, url]) => {
    fetch(encodeURI(url))
      .then((res) => res.arrayBuffer())
      .then((data) => getAudioContext().decodeAudioData(data))
      .then((buffer) => customSounds.set(key, buffer))
      .catch((err) => console.warn(`Gagal memuat suara bawaan "${key}":`, err));
  });
};
if (typeof requestIdleCallback === 'function') requestIdleCallback(loadBuiltinSounds, { timeout: 4000 });
else setTimeout(loadBuiltinSounds, 1500); // Safari dkk. tidak punya requestIdleCallback

function playCustomSound(ctx, choiceValue, startTime = ctx.currentTime, output = monitorGain) {
  // "variasi" per-piece option: a different bundled sound each hit, like real bricks
  // clicking together, instead of one identical sound repeated for every part
  let key = choiceValue;
  if (MIX_POOLS[key]) {
    const pool = MIX_POOLS[key].filter((k) => customSounds.has(k));
    if (!pool.length) return false;
    key = pool[Math.floor(Math.random() * pool.length)];
  }
  const buffer = customSounds.get(key);
  if (!buffer) return false;
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(output);
  source.start(startTime);
  return true;
}

function emitSnapSound(ctx, choiceValue, now, output = monitorGain) {
  if (choiceValue !== 'synth' && playCustomSound(ctx, choiceValue, now, output)) return;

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

  noise.connect(bandpass).connect(noiseGain).connect(output);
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
  osc.connect(oscGain).connect(output);
  osc.start(now);
  osc.stop(now + 0.05);
}

function playSnapSound() {
  if (noClipRunning) return;   // pemeriksaan tembus memainkan ulang jadwal di latar; jangan berbunyi
  if (!soundEnabledEl.checked) return;
  const ctx = getAudioContext();
  if (ctx.state === 'suspended') return;
  if (mediaRecorder && mediaRecorder.state === 'recording') {
    emitSnapSound(ctx, soundChoiceEl.value, ctx.currentTime, monitorGain);
    recordingAudioQueue.push({ type: 'snap', choice: soundChoiceEl.value });
    return;
  }
  emitSnapSound(ctx, soundChoiceEl.value, ctx.currentTime, monitorGain);
}

function emitCompletionSound(ctx, choiceValue, now, output = monitorGain) {
  if (choiceValue !== 'synth' && playCustomSound(ctx, choiceValue, now, output)) return;

  [523.25, 659.25, 783.99].forEach((freq, i) => {
    const t0 = now + i * 0.09;
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, t0);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, t0);
    gain.gain.linearRampToValueAtTime(0.35, t0 + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.5);
    osc.connect(gain).connect(output);
    osc.start(t0);
    osc.stop(t0 + 0.5);
  });
}

function playCompletionSound() {
  if (noClipRunning) return;
  if (!soundEnabledEl.checked) return;
  if (completionSoundChoiceEl.value === 'none') return;
  const ctx = getAudioContext();
  if (ctx.state === 'suspended') return;
  if (mediaRecorder && mediaRecorder.state === 'recording') {
    emitCompletionSound(ctx, completionSoundChoiceEl.value, ctx.currentTime, monitorGain);
    recordingAudioQueue.push({ type: 'completion', choice: completionSoundChoiceEl.value });
    return;
  }
  emitCompletionSound(ctx, completionSoundChoiceEl.value, ctx.currentTime, monitorGain);
}

function flushRecordingAudioQueue() {
  if (!recordingAudioQueue.length || !audioCtx || audioCtx.state === 'suspended') return;
  const startTime = audioCtx.currentTime + recordingAudioDelaySeconds;
  recordingAudioQueue.splice(0).forEach((event) => {
    if (event.type === 'snap') emitSnapSound(audioCtx, event.choice, startTime, recordingGain);
    else emitCompletionSound(audioCtx, event.choice, startTime, recordingGain);
  });
}

// Three attempts to make the follow camera read better under Instant Snap, all measured, none
// kept — recorded because the numbers say something useful about where the problem is not.
//
// Aiming at the CENTROID OF RECENT PIECES rather than the latest one, on the reasoning that a
// camera cannot be in five places a second: slightly worse on every measure (aim speed 5.7 ->
// 6.7, camera speed 20 -> 24).
// LEADING the schedule by one part, since the whole timeline is known in advance and a damped
// camera that starts moving on arrival is late by construction: no effect worth having, 48.4 ->
// 48.3 LDU. What this measurement actually pinned down is that leading by one part only ever
// buys one part's worth of extra time (0.6s by default) — nowhere near enough for the
// turn-rate/pan-speed caps below to cover a large jump regardless of when the camera set off.
// The real fix needed the WHOLE gap until the next piece to work with, not one part's head
// start — see buildCameraWaypoints/buildWaypointSchedule, which plans the move across however
// much time is actually available rather than reacting to whichever part started most recently.
// FULL follow instead of soft, since soft deliberately tracks only 42% of the way to the part:
// closer, 48.4 -> 43.2 LDU, and it triples the jerk, 16 -> 47.
//
// What the measurements actually show is that the camera behaves the SAME in both styles —
// aim distance at the moment a piece appears 48.4 LDU against Smooth Build's 47.5, angle off
// centre 10.1 degrees against 10.0, jerk lower if anything. The camera was never the
// difference. A flying piece announces itself by moving across frame for half a second; an
// instant piece has one frame and a 4% size settle to do it with, which at ten degrees off
// centre is nothing at all. So the fix belongs in the appearance, not the camera.

// --- Selection & highlight ---
function getSelectableMeshes(partNode) {
  return partNode.children.filter((c) => c.isMesh && !c.userData.isDecal);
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
  // Resolve to the OUTERMOST assembly unit (see isAssemblyUnit/collectParts) — a
  // nested sub-part (decal, welded sub-assembly) always moves rigidly with its
  // container, so selection should target that container, matching exactly what gets
  // scattered and assembled as one independently-movable brick. Keying off the same
  // predicate rather than the raw 'Part' tag also means clicking an untagged printed
  // decal selects its whole printed part instead of selecting nothing at all.
  let outer = null;
  let node = meshHit.object;
  while (node && node !== model) {
    if (isAssemblyUnit(node)) outer = node;
    node = node.parent;
  }
  return outer;
}

// --- Recolor ---
// perceptive luminance, not a straight RGB average — picks readable black/white
// option text against each color swatch's actual background
function contrastTextColor(hex) {
  const c = new THREE.Color(hex);
  const luminance = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
  return luminance > 0.55 ? '#000' : '#fff';
}

function populateColorSelect(list) {
  colorSelectEl.innerHTML = '';
  const defaultOpt = document.createElement('option');
  defaultOpt.value = 'default';
  defaultOpt.textContent = 'Warna asli';
  defaultOpt.selected = true;
  colorSelectEl.appendChild(defaultOpt);
  list.forEach(({ code, name, hex }) => {
    const opt = document.createElement('option');
    opt.value = code;
    opt.textContent = name;
    // shows the actual color directly in the list instead of just its name
    opt.style.backgroundColor = hex;
    opt.style.color = contrastTextColor(hex);
    colorSelectEl.appendChild(opt);
  });
  colorSelectEl.disabled = false;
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

function resetPartColorToOriginal(partNode) {
  getSelectableMeshes(partNode).forEach((mesh) => {
    if (mesh.userData.originalMaterial) {
      mesh.userData.baseMaterial = mesh.userData.originalMaterial;
      mesh.userData.materialIsPersonal = false;
    }
  });
  setPartHighlighted(partNode, selectedParts.has(partNode));
}

// --- Color themes: recompute from each part's ORIGINAL color via HSL, so switching
// themes is a non-destructive "mode switch" rather than stacking edits ---
const COLOR_THEMES = {
  vibrant: (hsl) => ({ h: hsl.h, s: THREE.MathUtils.clamp(hsl.s * 1.3 + 0.15, 0, 1), l: THREE.MathUtils.clamp(hsl.l, 0.35, 0.65) }),
  // keeps each part's original hue but stretches light/dark parts further apart —
  // punchier separation between parts instead of flattening them toward one look
  contrast: (hsl) => ({
    h: hsl.h,
    s: THREE.MathUtils.clamp(hsl.s * 1.5 + 0.2, 0, 1),
    l: THREE.MathUtils.clamp((hsl.l - 0.5) * 1.45 + 0.5, 0.1, 0.9),
  }),
  // keeps original hue, deepens + saturates toward a jewel-tone "premium showroom" look
  rich: (hsl) => ({
    h: hsl.h,
    s: THREE.MathUtils.clamp(hsl.s * 1.15 + 0.3, 0, 1),
    l: THREE.MathUtils.clamp(hsl.l * 0.7 + 0.1, 0.12, 0.55),
  }),
  // recolors toward a single chosen hue while keeping each part's ORIGINAL lightness —
  // so the model still reads as a "combination" (light/dark contrast intact), just
  // shifted to a new color family, instead of flattening everything to one flat shade
  custom: (hsl, customHsl) => ({
    h: customHsl.h,
    s: THREE.MathUtils.clamp(customHsl.s * 0.8 + hsl.s * 0.2, 0.15, 1),
    l: hsl.l,
  }),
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

  const customHsl = { h: 0, s: 0, l: 0 };
  if (themeKey === 'custom') {
    new THREE.Color(colorThemeCustomEl.value).getHSL(customHsl);
  }

  const hsl = { h: 0, s: 0, l: 0 };
  collectParts(root).forEach((part) => {
    getSelectableMeshes(part).forEach((mesh) => {
      if (!mesh.userData.originalMaterial) mesh.userData.originalMaterial = mesh.material;
      const origMats = Array.isArray(mesh.userData.originalMaterial)
        ? mesh.userData.originalMaterial
        : [mesh.userData.originalMaterial];

      const newMats = origMats.map((m) => {
        m.color.getHSL(hsl);
        const themed = transform(hsl, customHsl);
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
// Part yang tidak dikenal pustaka mana pun yang bisa dijangkau browser (salinan lokal atau
// katalog cermin CDN) diganti ke part DASAR-nya bila ada: tile cetak khusus Studio seperti
// 4150pb021 menjadi 4150 polos. Tanpa ini LDrawLoader gagal di satu keping dan seluruh model
// batal dimuat. Varian cetak dikenali dari penamaan LDraw (dasar + p.../c..).
// Hanya mengganti bila dasarnya DIKENAL; yang lain dibiarkan untuk dicoba diunduh seperti biasa.
function partIsKnown(id) {
  if (resolveLocalLdrawPath(`parts/${id}`)) return true;
  return PARTS_CATALOG.some((p) => p.id.toLowerCase() === id);
}
function substituteUnknownParts(text) {
  if (!PARTS_CATALOG.length) return { text, replaced: [] };
  const subfiles = new Set();
  text.split(/\r?\n/).forEach((l) => {
    const m = /^0\s+FILE\s+(.+?)\s*$/i.exec(l);
    if (m) subfiles.add(m[1].toLowerCase());
  });
  const verdict = new Map();
  const replaced = [];
  const out = text.replace(/^(\s*1(?:\s+\S+){13}\s+)(.+?)(\s*)$/gm, (line, head, name, tail) => {
    const id = name.trim().toLowerCase().replace(/\\/g, '/');
    if (subfiles.has(id) || id.includes('/')) return line;
    if (!verdict.has(id)) {
      let sub = null;
      if (!partIsKnown(id)) {
        const m = /^(\d+[a-z]?)(?:p[a-z0-9]+|c\d+[a-z0-9]*)\.dat$/.exec(id);
        const candidates = m ? [`${m[1]}.dat`, `${m[1].replace(/[a-z]$/, '')}.dat`] : [];
        sub = candidates.find(partIsKnown) || null;
        if (sub) replaced.push(`${id} → ${sub}`);
      }
      verdict.set(id, sub);
    }
    const sub = verdict.get(id);
    return sub ? `${head}${sub}${tail}` : line;
  });
  return { text: out, replaced };
}

// --- Label teks (decal) ---
// Label disimpan di teks MPD sebagai `0 !EIL_DECAL {json}` setelah baris part-nya (lihat
// mpd.js dan decals.js). LDrawLoader mengabaikannya, jadi di sini baris-baris itu dipetakan ke
// node hasil parse: anak sebuah model dibuat satu per baris tipe-1 dengan urutan yang sama
// dan `userData.fileName` yang sama, lalu label dipasang sebagai anak node part-nya sehingga
// ikut bergerak, beranimasi, dan terekam bersama part.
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
      if (k < 0) return; // loader tidak membuat node untuk baris ini: lewati, jangan salah tempel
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

function loadLDrawText(text, fileLabel, recordingBaseName, opts = {}) {
  const substituted = substituteUnknownParts(text);
  text = substituted.text;
  if (substituted.replaced.length) {
    console.warn('Part tidak tersedia, diganti part dasarnya:', substituted.replaced);
  }
  setStatus('Memuat model...', 'loading');
  showLoading(`Memuat ${fileLabel || 'model'}`);

  registerMpdSubfiles(text);
  const loader = new LDrawLoader(ldrawLoadingManager);
  // smoothNormals bikin permukaan lengkung (roda, slope, dll.) kelihatan mulus, bukan
  // berfaset - tapi di dalam LDrawLoader itu sendiri ternyata jauh lebih mahal daripada
  // kelihatannya: terukur pada mobil rally 1198 keping, loader.parse() 12,0 DETIK dengan
  // smoothNormals menyala, turun ke 3,1 detik begitu dimatikan - beda 4x lipat, dan 12 detik
  // mengunci thread utama cukup lama untuk memicu dialog "Page Unresponsive" dari browser.
  // Model kecil/sedang parsingnya sudah cepat dengan atau tanpa ini, jadi dimatikan HANYA
  // untuk model besar (pakai panjang teks LDraw sebagai penduga murah jumlah keping - jumlah
  // part sungguhan baru diketahui SETELAH parse selesai, giliran yang terlambat untuk
  // menentukan opsi SEBELUM parse dimulai).
  const SMOOTH_NORMALS_TEXT_LIMIT = 70000;
  loader.smoothNormals = text.length <= SMOOTH_NORMALS_TEXT_LIMIT;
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

      console.time('import:loader.parse');
      loader.parse(
        text,
        (group) => {
          console.timeEnd('import:loader.parse');
          hideLoading();
          group.rotation.x = Math.PI; // LDraw uses Y-down; flip for a natural upright view
          applyDecalsFromText(group, text);
          group.traverse((node) => {
            if (node.isMesh && !node.userData.isDecal) node.castShadow = true;
          });
          presentImportPreview(group, fileLabel || 'Model', recordingBaseName || fileLabel || 'brick-model', text);
          // restoring the last session's model after a refresh is not a "new import"
          // the user needs to re-confirm — they already confirmed it once before
          if (opts.skipPreview) commitPendingImport();
        },
        (err) => {
          hideLoading();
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

// Shows the freshly-parsed, fully-assembled model live in the main viewport (so the
// user can actually orbit/inspect it — not just a static thumbnail) before it
// replaces whatever's currently loaded, gated behind a non-blocking confirm bar
// rather than the modelChooser's full darkening overlay (which would hide the preview).
function presentImportPreview(group, fileLabel, recordingBaseName, text) {
  if (pendingImport) {
    rotationPivot.remove(pendingImport.group);
    disposeObjectResources(pendingImport.group);
  }
  pendingImport = { group, fileLabel, recordingBaseName, text };

  if (model) rotationPivot.remove(model);
  rotationPivot.add(group);

  const box = new THREE.Box3().setFromObject(group);
  frameCameraToBox(box);
  renderer.shadowMap.needsUpdate = true;

  const partCount = collectParts(group).length;
  importPreviewNameEl.textContent = fileLabel;
  importPreviewMetaEl.textContent = `${partCount} bagian`;
  importPreviewBarEl.style.display = 'flex';
  setStatus('Pratinjau model. Konfirmasi untuk mengimpor.', 'loading');
}

function disposeObjectResources(root) {
  root.traverse((node) => {
    if (node.isMesh || node.isLineSegments) {
      node.geometry?.dispose();
      const mats = Array.isArray(node.material) ? node.material : [node.material];
      mats.forEach((m) => { m?.map?.dispose?.(); m?.dispose(); });
    }
  });
}

// Shows which model is loaded, in the panel header so it is readable from any tab. The
// name was previously only visible on the import confirmation bar, which disappears the
// moment the model is accepted — so while actually working on a model there was nothing
// saying which one it was. Full name in the tooltip, since the panel is narrow and set
// names are long.
function setLoadedModelLabel(name) {
  const label = (name || '').trim();
  loadedModelNameEl.textContent = label || 'Belum ada model dimuat';
  loadedModelNameEl.title = label;
}

// Model besar (ribuan keping, mis. mobil rally 1198 bagian): commitPendingImport() dulu
// mengerjakan setup material, frameModel, DAN prepareAssembly (yang menghitung graf
// sambungan antar-keping - bagian paling berat) semuanya dalam SATU tugas sinkron tanpa
// jeda sedikit pun. Thread utama terkunci cukup lama untuk memicu dialog "Page Unresponsive"
// dari browser sendiri - bukan macet sungguhan, tapi terasa persis seperti itu karena tidak
// ada kesempatan bagi browser menggambar ulang (termasuk overlay loading yang sudah dikunci
// lewat showLoading()) di tengah-tengahnya. Dipecah jadi beberapa tugas lewat yieldToMain()
// di titik-titik wajar supaya browser sempat bernapas di antaranya.
const yieldToMain = () => (typeof scheduler !== 'undefined' && scheduler.yield
  ? scheduler.yield()
  : new Promise((r) => setTimeout(r, 0)));

async function commitPendingImport() {
  if (!pendingImport) return;
  const { group, fileLabel, recordingBaseName, text } = pendingImport;
  pendingImport = null;
  importPreviewBarEl.style.display = 'none';

  // KEBOCORAN MEMORI YANG DIPERBAIKI: model lama sudah dilepas dari scene di
  // presentImportPreview() (rotationPivot.remove(model)), tapi geometry/material GPU-nya
  // tidak pernah di-dispose() - Three.js tidak membebaskannya otomatis hanya karena
  // referensi JS-nya hilang. Efeknya baru terasa setelah beberapa kali ganti model dalam
  // satu tab (persis yang terjadi sepanjang sesi ini): tiap model lama menumpuk di memori
  // GPU tanpa pernah dibersihkan, sampai akhirnya model KECIL sekalipun terasa berat.
  if (model) disposeObjectResources(model);

  currentModelFileName = recordingBaseName;
  setLoadedModelLabel(fileLabel);
  selectedParts.clear();
  updateSelectionCount();
  // A scope from "Siapkan pilihan" on the PREVIOUS model would otherwise survive the
  // import: it holds direct Part-node references into that model's (about to be replaced)
  // Object3D tree, and triggerConfiguredAssembly() would hand those stale nodes straight
  // to prepareAssembly() for the newly-imported model - assembling almost nothing instead
  // of the whole thing. A fresh import always means "the whole new model", not a leftover
  // scope from whatever was loaded before it.
  currentAssemblyScope = null;
  model = group;

  console.time('import:preparse-to-materials');
  setEdgesVisible(group, showEdgesEl.checked);
  upgradeMaterialsToClearcoat(group);
  applyPremiumTransparency(group);
  if (glossyLookActive) applyCgiLook(group, { lightEdges: true, catcher: false, edgeOpacity: 0.12 });   // kaca bening untuk model baru
  resetPremiumMotionBudget(group);
  applyMaterialFinish(group, parseFloat(materialRoughnessEl.value));
  if (colorThemeEl.value !== 'default') applyColorTheme(group, colorThemeEl.value);
  frameModel(group);
  // Orbit pertama kali setelah model dimuat terasa berat: WebGL baru benar-benar
  // mengompilasi program shader (material baru model ini, plus lintasan AO/composer kalau
  // Render premium menyala) saat draw call PERTAMA, dan draw call pertama itu biasanya jatuh
  // tepat saat pengguna mulai menggeser mouse. Dipaksa terjadi di sini (masih di balik layar
  // "memuat") supaya biayanya dibayar sebelum mouse disentuh, bukan saat itu juga.
  renderer.compile(scene, camera);
  try { renderScene(true); } catch { /* lintasan premium opsional, jangan gagalkan impor */ }
  updateWatermark(); // rescale/reposition a persisted watermark to this model's actual size
  collectParts(group).forEach((part) => {
    part.userData.restPosition = part.position.clone();
    part.userData.restQuaternion = part.quaternion.clone();
  });
  renderer.shadowMap.needsUpdate = true;
  // reframeCamera left off (every other prepareAssembly call site already does this): frameModel
  // just framed tightly on the ASSEMBLED model, which is also the box updateWatermark sized and
  // placed the watermark against. Letting this reframe to the wider scattered+assembled box —
  // whose width relative to the assembled model varies a lot from one model to the next,
  // depending on how spread out that model's scatter layout happens to be — pulled the camera
  // back by a different, unpredictable amount on every import, so a watermark set up to look
  // right on one model would look small and distant on the next, with no change on the
  // watermark's own end to explain it.
  console.timeEnd('import:preparse-to-materials');
  // Jeda di sini: biarkan browser menggambar ulang overlay loading dulu (juga mencegah
  // dialog "Page Unresponsive" kalau fase berikutnya - prepareAssembly, bagian paling
  // berat - sendirian sudah makan waktu lama untuk model ribuan keping).
  await yieldToMain();
  setStatus('Menyiapkan urutan rakit...', 'loading');
  await yieldToMain();
  console.time('import:prepareAssembly');
  // DITUNGGU: tanpa await ini, settleAssembled() di bawah berjalan SEBELUM explodeParts
  // sungguhan terisi - baris "Muat dalam keadaan jadi" lalu diam-diam tidak melakukan apa
  // pun (settleAssembled punya penjaga `if (!explodeParts.length) return`), persis seperti
  // yang dilaporkan: dicentang tapi model tetap muncul tersebar, bukan sudah terpasang.
  await prepareAssembly(group, null, { reframeCamera: false });
  console.timeEnd('import:prepareAssembly');
  // Landing on a heap of parts is the right default — the point of the app is watching it go
  // together — but it is not what you want when you only came to look at the model, drive it,
  // photograph it or record it. prepareAssembly still runs either way, so nothing is skipped;
  // the parts are just put at the end of their paths instead of the start, and pressing
  // "Mulai rakit" scatters and builds exactly as before.
  const startAssembled = importAssembledEl.checked;
  if (startAssembled) {
    settleAssembled();
    setStatus('Model dimuat dalam keadaan jadi. Tekan "Mulai rakit" kalau ingin melihatnya dirakit.', 'ready');
  } else {
    setStatus('Model dimuat. Tekan "Mulai rakit" untuk merakit.', 'ready');
  }

  // Connector profiles are disk/network work, so the model has to be usable before they
  // arrive: the prepare above is the existing box-based behaviour, and nothing regresses if
  // this never resolves at all. When it does, re-prepare so the ordering upgrades in place.
  // Re-preparing is already a well-exercised, idempotent path — the layout dropdown does it
  // on every change.
  connectorWarmPromise = warmConnectorProfiles(collectParts(group))
    .then((load) => {
      // Bail if the user has moved on, and never yank the timeline out from under a run in
      // progress.
      if (model !== group || assemblyPhase === 'playing') return load;
      // Re-preparing rescatters, which would pull an already-built model apart some seconds
      // after it appeared. Only put it back if it is still exactly as this function left it —
      // if the user has since stopped or replayed, their state wins.
      const wasAssembled = startAssembled && assemblyPhase === 'done';
      // DITUNGGU: tanpa await ini settleAssembled() di bawah berjalan sebelum prepareAssembly
      // mengisi ulang explodeParts, jadi diam-diam tidak melakukan apa pun (penjaga
      // `if (!explodeParts.length) return`) - model yang tadinya tampil jadi lewat "Muat
      // dalam keadaan jadi" diam-diam kembali tersebar begitu profil konektor ini selesai
      // dimuat beberapa saat kemudian. Bug yang sama persis dengan commitPendingImport
      // sendiri, cuma di titik re-prepare yang lebih baru ini belum ikut diperbaiki.
      return prepareAssembly(group, currentAssemblyScope, { reframeCamera: false }).then(() => {
        if (wasAssembled) settleAssembled();
        return load;
      });
    })
    .catch(() => null);

  // Same reasoning, for exact collision verification (see ensureMeshBVHLoaded): the library
  // load is kicked off once at module load, so this almost always resolves before anyone
  // presses play, but a model imported in the first instant after the page loads could still
  // prepare before it lands. Re-prepare once it does, so the pieces the proxy-only pass had
  // to guess about upgrade to a verified route (or a guaranteed-clean fallback reveal) in
  // place, exactly the same idempotent path the connector warm-up above already uses. Gated
  // on the flag itself — with it off there is nothing to upgrade to, and this would otherwise
  // cost every model load a second full prepare for no effect.
  if (exactVerifyEnabled) {
    ensureMeshBVHLoaded().then(async () => {
      if (model !== group || assemblyPhase === 'playing') return;
      const wasAssembled = startAssembled && assemblyPhase === 'done';
      // DITUNGGU: sama seperti di atas - lihat komentar pada connectorWarmPromise.
      await prepareAssembly(group, currentAssemblyScope, { reframeCamera: false });
      if (wasAssembled) settleAssembled();
    }).catch(() => {});
  }

  if (text) persistLastModel(text, fileLabel, recordingBaseName);
}

// A hard refresh used to drop the user right back to an empty workspace, forcing them
// to re-pick the same file — persist the raw LDraw text so it can auto-reload on the
// next visit (skipping the confirm-preview step, since they already confirmed it once)
const LAST_MODEL_KEY = 'brickViewerLastModel_v1';

// Sama ambang batasnya dengan SMOOTH_NORMALS_TEXT_LIMIT (konstanta terpisah dengan
// sengaja — keduanya kebetulan sama sekarang, tapi alasannya beda dan boleh berubah
// sendiri-sendiri nanti): model besar (~500+ keping) BUKAN cuma lambat disimpan/di atas
// kuota localStorage yang cuma 5-10MB - kalau tersimpan, ia akan otomatis dimuat ulang
// (lihat restoreLastModel) di SETIAP refresh berikutnya, termasuk parsing + perhitungan
// sambungan antar-keping yang berat itu, persis tanpa diminta. Untuk model sebesar itu,
// hard refresh/buka ulang jadi terasa "tidak pernah kosong" — padahal yang terjadi adalah
// ia memuat ulang dirinya sendiri setiap kali, bukan menyimpan sisa beban dari load
// sebelumnya. Dilewati sama sekali di atas ambang ini, supaya model besar harus dipilih
// ulang secara sengaja, tidak diam-diam terulang di latar setiap kali halaman dibuka.
const AUTO_RESTORE_TEXT_LIMIT = 70000;

function persistLastModel(text, fileLabel, recordingBaseName) {
  if (text.length > AUTO_RESTORE_TEXT_LIMIT) {
    // Hapus simpanan LAMA juga — kalau tidak, model besar yang ini tidak tersimpan, tapi
    // model (lebih kecil) dari sesi SEBELUM ini masih akan muncul lagi, membingungkan:
    // "kok yang di-refresh beda dari yang baru saja dibuka?"
    try { localStorage.removeItem(LAST_MODEL_KEY); } catch { /* abaikan */ }
    return;
  }
  try {
    localStorage.setItem(LAST_MODEL_KEY, JSON.stringify({ text, fileLabel, recordingBaseName }));
  } catch (err) {
    // localStorage has a small (~5-10MB) quota — a big official set can exceed it;
    // fail silently and just fall back to the normal empty-workspace-on-refresh
    // behavior rather than breaking the import that just succeeded
    console.warn('Model terlalu besar untuk disimpan otomatis:', err);
  }
}

function restoreLastModel() {
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem(LAST_MODEL_KEY) || 'null');
  } catch {
    saved = null;
  }
  if (!saved || !saved.text) return;
  loadLDrawText(saved.text, saved.fileLabel, saved.recordingBaseName, { skipPreview: true });
}

function cancelPendingImport() {
  if (!pendingImport) return;
  const { group } = pendingImport;
  pendingImport = null;
  importPreviewBarEl.style.display = 'none';

  rotationPivot.remove(group);
  disposeObjectResources(group);

  if (model) {
    rotationPivot.add(model);
    frameModel(model);
    renderer.shadowMap.needsUpdate = true;
    setStatus('Impor dibatalkan. Model sebelumnya tetap dipakai.', 'ready');
  } else {
    ground.visible = false;
    setStatus('Impor dibatalkan.', 'ready');
  }
}

confirmImportBtn.addEventListener('click', commitPendingImport);
cancelImportBtn.addEventListener('click', cancelPendingImport);

// --- AI model generation (Gemini) ---
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

function classifyAIFetchError(err, status) {
  if (status === 400 || status === 403) return { kind: 'invalid_key', message: 'API key tidak valid.' };
  if (status === 429) return { kind: 'quota', message: 'Kuota API habis, coba lagi nanti.' };
  if (status) return { kind: 'unknown', message: `Permintaan ke API gagal (status ${status}).` };
  return { kind: 'network', message: 'Gagal terhubung — cek koneksi internet.' };
}

async function fetchAIModelList(apiKey) {
  let res;
  try {
    res = await fetch(`${GEMINI_API_BASE}/models?key=${encodeURIComponent(apiKey)}`);
  } catch (err) {
    throw classifyAIFetchError(err);
  }
  if (!res.ok) throw classifyAIFetchError(null, res.status);
  const data = await res.json();
  return (data.models || [])
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
    .map((m) => ({ id: (m.name || '').replace(/^models\//, ''), displayName: m.displayName || m.name }));
}

async function testAIConnection() {
  const apiKey = aiApiKeyInputEl.value.trim();
  if (!apiKey) {
    aiConnectionStatusEl.textContent = 'Isi API key dulu.';
    return;
  }
  aiConnectionStatusEl.textContent = 'Menguji koneksi...';
  try {
    const models = await fetchAIModelList(apiKey);
    aiConnectionStatusEl.textContent = models.length
      ? `Terhubung — ${models.length} model tersedia.`
      : 'Terhubung, tapi tidak ada model yang mendukung generateContent.';
  } catch (err) {
    aiConnectionStatusEl.textContent = err.message || 'Gagal menguji koneksi.';
  }
}

async function loadAIModels() {
  const apiKey = aiApiKeyInputEl.value.trim();
  if (!apiKey) {
    aiConnectionStatusEl.textContent = 'Isi API key dulu.';
    return;
  }
  const previousValue = aiModelSelectEl.value;
  aiConnectionStatusEl.textContent = 'Memuat daftar model...';
  try {
    const models = await fetchAIModelList(apiKey);
    if (models.length) {
      aiModelSelectEl.innerHTML = '';
      models.forEach((m) => {
        const opt = document.createElement('option');
        opt.value = m.id;
        opt.textContent = m.displayName || m.id;
        aiModelSelectEl.appendChild(opt);
      });
      const stillPresent = models.some((m) => m.id === previousValue);
      aiModelSelectEl.value = stillPresent ? previousValue : models[0].id;
    }
    aiConnectionStatusEl.textContent = models.length
      ? `Daftar model dimuat ulang (${models.length} model).`
      : 'Tidak ada model yang mendukung generateContent.';
  } catch (err) {
    aiConnectionStatusEl.textContent = err.message || 'Gagal memuat daftar model.';
  }
}

function buildAIPartTable(candidateParts) {
  return candidateParts
    .map((p) => `${p.id} = ${p.name} [${p.category}] (lebar ${p.studsX * 20} LDU x panjang ${p.studsZ * 20} LDU, tinggi ${p.heightLDU} LDU${p.dimsConfident ? '' : ', DIMENSI PERKIRAAN'})`)
    .join('\n');
}

function buildStage1SystemInstruction(candidateParts, colorIntent) {
  const partTable = buildAIPartTable(candidateParts);
  return [
    'Kamu adalah asisten desain LEGO. Tugasmu SEKARANG hanya BERPIKIR dalam teks biasa (BUKAN JSON) tentang bagaimana permintaan pengguna sebaiknya diwujudkan sebagai susunan brick LDraw. Jangan keluarkan JSON di tahap ini.',
    'Jelaskan secara singkat dan konkret:',
    '1) Sub-komponen fisik apa saja yang dibutuhkan objek ini (contoh: meja = permukaan datar + 4 kaki).',
    '2) Ukuran wajar dalam stud untuk tiap sub-komponen.',
    '3) partId SPESIFIK dari daftar candidate part di bawah untuk tiap sub-komponen — HANYA dari daftar ini, jangan mengarang partId lain.',
    `4) Warna: ${describeColorDirective(colorIntent)}`,
    '5) Perkiraan jumlah part total (biasanya 10-60).',
    `Daftar candidate part yang boleh dipakai:\n${partTable}`,
  ].join('\n');
}

function buildStage1UserMessage(promptText) {
  return `Permintaan pengguna: "${promptText}". Jelaskan rencana strukturmu sesuai instruksi di atas.`;
}

function buildStage2SystemInstruction(candidateParts, colorIntent) {
  const partTable = buildAIPartTable(candidateParts);
  const rotationList = Object.keys(ROTATION_MATRICES).join(', ');
  return [
    'Kamu adalah generator model LEGO untuk aplikasi Brick Viewer. Tugasmu: mengubah rencana yang sudah dibuat (giliran "model" sebelumnya) menjadi susunan brick LDraw dalam format JSON terstruktur, dengan setiap part benar-benar bersentuhan/mengunci rapi tanpa celah dan tanpa tembus satu sama lain.',
    'Aturan satuan (LDraw Units / LDU):',
    '- 1 jarak antar stud (horizontal, sumbu X/Z) = 20 LDU.',
    '- Posisi (x, y, z) setiap part adalah titik acuan tepat di tengah ALAS part tersebut (bottom-center), sebelum rotasi diterapkan. Part memanjang ke arah -Y (ke atas) sejauh nilai "tinggi" pada tabel part di bawah.',
    '- Sumbu Y terbalik: nilai Y semakin KECIL (negatif) berarti semakin ke ATAS. Lantai berada di y = 0.',
    '- WAJIB hitung Y secara kumulatif per tumpukan: jika part A (tinggi hA) diletakkan pada y = yA, dan part B ditumpuk TEPAT DI ATAS part A pada footprint X/Z yang sama, maka yB = yA - hA. Jangan menebak Y — hitung selangkah demi selangkah dari lantai (y=0) ke atas untuk setiap tumpukan.',
    '- X dan Z adalah bidang horizontal. Gunakan tabel lebar/panjang (dalam LDU) di bawah untuk memastikan bounding box antar part BERSEBELAHAN atau BERTUMPUK PERSIS, tidak tumpang tindih dan tidak ada celah/melayang.',
    'Contoh perhitungan (ikuti pola ini): meletakkan Plate 4x4 (3031.dat, tinggi 8) di lantai pada posisi {x:0,y:0,z:0}, rotasi IDENTITY. Menumpuk Brick 2x4 (3001.dat, tinggi 24) tepat di atasnya pada footprint yang sama: y = 0 - 8 = -8, jadi posisi {x:0,y:-8,z:0}. Menumpuk Plate 1x2 (3023.dat, tinggi 8) di atas brick tadi: y = -8 - 24 = -32, posisi {x:0,y:-32,z:0}. Untuk part di sebelahnya (bukan di atas) pada Z yang sama, geser X sejauh lebar part tersebut, misal +20 atau +40 LDU sesuai lebarnya, agar bertumpuk/bersebelahan tanpa celah maupun tembus.',
    'Sebuah rencana (giliran "model" sebelumnya) sudah menjelaskan sub-komponen, ukuran, partId, dan warna yang harus dipakai. JANGAN mengubah pilihan part atau warna dari rencana tersebut — tugasmu HANYA menghitung posisi (x,y,z) dan rotasi presisi untuk setiap part sesuai aturan LDU/stacking di atas, lalu mengeluarkannya sebagai JSON sesuai schema.',
    describeColorDirective(colorIntent),
    `Tabel part yang boleh dipakai (partId = nama, lebar x panjang, tinggi), JANGAN gunakan partId di luar daftar ini:\n${partTable}`,
    `Hanya gunakan kode warna berikut: ${AI_COLOR_TABLE.map((c) => `${c.code}=${c.name}`).join(', ')}.`,
    `Hanya gunakan salah satu preset rotasi berikut: ${rotationList}.`,
    'Jaga jumlah part tetap wajar, sekitar 10-60 part, kecuali permintaan pengguna secara eksplisit meminta model yang lebih besar.',
    'Urutan array parts akan dipakai sebagai urutan perakitan — taruh bagian struktural/fondasi (alas, kaki, rangka) di awal, bagian dekoratif/atas di akhir.',
  ].join('\n');
}

async function callGeminiUnconstrained(modelId, apiKey, systemInstructionText, contents, generationConfig = {}) {
  let res;
  try {
    res = await fetch(`${GEMINI_API_BASE}/models/${encodeURIComponent(modelId)}:generateContent?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemInstructionText }] },
        contents,
        generationConfig: { temperature: 0.5, maxOutputTokens: 700, ...generationConfig },
      }),
    });
  } catch (err) {
    throw classifyAIFetchError(err);
  }
  if (!res.ok) throw classifyAIFetchError(null, res.status);
  const data = await res.json();
  const candidate = data.candidates && data.candidates[0];
  const finishReason = candidate && candidate.finishReason;
  // Free-form reasoning tolerates MAX_TOKENS — partial prose is still usable context.
  if (!candidate || (finishReason !== 'STOP' && finishReason !== 'MAX_TOKENS')) {
    throw { message: `AI tidak menyelesaikan tahap perencanaan (${finishReason || 'tidak diketahui'}).` };
  }
  const text = (candidate.content && candidate.content.parts && candidate.content.parts[0] && candidate.content.parts[0].text) || '';
  return text;
}

async function callGeminiStructured(modelId, apiKey, systemInstructionText, contents, schema, generationConfig = {}) {
  let res;
  try {
    res = await fetch(`${GEMINI_API_BASE}/models/${encodeURIComponent(modelId)}:generateContent?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemInstructionText }] },
        contents,
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 4000,
          responseMimeType: 'application/json',
          responseSchema: schema,
          ...generationConfig,
        },
      }),
    });
  } catch (err) {
    throw classifyAIFetchError(err);
  }
  if (!res.ok) throw classifyAIFetchError(null, res.status);
  const data = await res.json();
  const candidate = data.candidates && data.candidates[0];
  const finishReason = candidate && candidate.finishReason;
  // Structured JSON output must be complete — MAX_TOKENS here means truncated/broken JSON.
  if (!candidate || finishReason !== 'STOP') {
    const msg = finishReason === 'MAX_TOKENS'
      ? 'AI kehabisan token saat menyusun struktur, coba permintaan yang lebih sederhana.'
      : `AI tidak menyelesaikan tahap struktur (${finishReason || 'tidak diketahui'}).`;
    throw { message: msg };
  }
  const rawText = candidate.content && candidate.content.parts && candidate.content.parts[0] && candidate.content.parts[0].text;
  try {
    return JSON.parse(rawText);
  } catch (err) {
    throw { message: 'Respons AI tidak valid, coba generate ulang.' };
  }
}

async function runStage1Reasoning(modelId, apiKey, promptText, candidateParts, colorIntent, example) {
  const contents = [];
  if (example) {
    contents.push({ role: 'user', parts: [{ text: example.userPrompt }] });
    contents.push({ role: 'model', parts: [{ text: example.stage1Reasoning }] });
  }
  contents.push({ role: 'user', parts: [{ text: buildStage1UserMessage(promptText) }] });
  return callGeminiUnconstrained(modelId, apiKey, buildStage1SystemInstruction(candidateParts, colorIntent), contents);
}

async function runStage2Structuring(modelId, apiKey, promptText, stage1ReasoningText, candidateParts, colorIntent, example) {
  const contents = [];
  if (example) {
    contents.push({ role: 'user', parts: [{ text: example.userPrompt }] });
    contents.push({ role: 'model', parts: [{ text: JSON.stringify(example.stage2Plan) }] });
  }
  contents.push({ role: 'user', parts: [{ text: promptText }] });
  contents.push({ role: 'model', parts: [{ text: stage1ReasoningText }] });
  contents.push({ role: 'user', parts: [{ text: 'Sekarang ubah rencana di atas menjadi JSON sesuai schema, HANYA gunakan partId dari daftar candidate part yang diizinkan.' }] });
  return callGeminiStructured(modelId, apiKey, buildStage2SystemInstruction(candidateParts, colorIntent), contents, buildAIPlanSchema(candidateParts));
}

function validateAIPlan(plan, candidateIdSet) {
  if (!plan || !Array.isArray(plan.parts) || plan.parts.length === 0) {
    return { ok: false, error: 'AI tidak mengembalikan bagian (parts) apa pun.' };
  }
  for (let i = 0; i < plan.parts.length; i++) {
    const p = plan.parts[i];
    if (!p || !candidateIdSet.has(p.partId)) {
      return { ok: false, error: `AI memilih part tidak dikenal: ${p && p.partId}` };
    }
    if (!AI_COLOR_CODE_SET.has(String(p.color))) {
      return { ok: false, error: `AI memilih warna tidak dikenal: ${p && p.color}` };
    }
    if (!ROTATION_MATRICES[p.rotation]) {
      return { ok: false, error: `AI memilih rotasi tidak dikenal: ${p && p.rotation}` };
    }
    const pos = p.position || {};
    if (![pos.x, pos.y, pos.z].every((n) => typeof n === 'number' && Number.isFinite(n))) {
      return { ok: false, error: `Posisi part tidak valid pada bagian ke-${i + 1}.` };
    }
  }
  return { ok: true };
}

// --- Geometric validation + auto-repair ---
function computePlanBoxes(plan, catalogById) {
  return plan.parts.map((p) => {
    const meta = catalogById.get(p.partId);
    const matrix = ROTATION_MATRICES[p.rotation];
    return computeAABB(p.position, matrix, meta.studsX, meta.studsZ, meta.heightLDU);
  });
}

function isLowConfidencePart(partId, catalogById) {
  const meta = catalogById.get(partId);
  return !meta || meta.dimsConfident === false || meta.heightConfident === false;
}

// Kisi LDraw, diukur bukan ditebak.
//
// Dihitung dari 2.401 baris tipe-1 di tiga model nyata: X dan Z jatuh pada kelipatan 10 LDU
// sebanyak 88% (hanya 51% pada 20), dan Y pada kelipatan 8 sebanyak 75%. Sepuluh, bukan dua
// puluh, karena part berlebar GENAP berpusat di antara dua stud - memaksa 20 justru
// menggeser separuh katalog setengah stud dari tempatnya.
const AI_GRID_XZ_LDU = 10;
const AI_GRID_Y_LDU = 8;

/**
 * Menempelkan posisi rencana AI ke kisi.
 *
 * Model bahasa tidak punya alasan menaruh bata di x=17, tapi juga tidak punya yang
 * mencegahnya - dan keping yang meleset beberapa LDU tidak akan pernah terkunci stud ke
 * stud. Ini murni deterministik, jadi ia memperbaiki seluruh kelas kesalahan itu tanpa satu
 * pun panggilan API tambahan.
 */
function snapPlanToGrid(plan) {
  let moved = 0;
  let worst = 0;
  plan.parts.forEach((p) => {
    const before = { x: p.position.x, y: p.position.y, z: p.position.z };
    p.position.x = Math.round(before.x / AI_GRID_XZ_LDU) * AI_GRID_XZ_LDU;
    p.position.z = Math.round(before.z / AI_GRID_XZ_LDU) * AI_GRID_XZ_LDU;
    p.position.y = Math.round(before.y / AI_GRID_Y_LDU) * AI_GRID_Y_LDU;
    const d = Math.max(Math.abs(p.position.x - before.x), Math.abs(p.position.y - before.y),
      Math.abs(p.position.z - before.z));
    if (d > 0.001) { moved += 1; worst = Math.max(worst, d); }
  });
  return { moved, worst };
}

function autoRepairPass(plan, catalogById) {
  let boxes = computePlanBoxes(plan, catalogById);
  const floatingIdx = detectFloating(boxes, 0, 4);
  let changed = false;
  floatingIdx.forEach((i) => {
    const targetY = findRestingSurfaceY(i, boxes, 0);
    const delta = targetY - boxes[i].maxY;
    if (Math.abs(delta) > 0.01) {
      plan.parts[i].position.y += delta;
      changed = true;
    }
  });
  if (changed) boxes = computePlanBoxes(plan, catalogById);

  const overlapPairs = detectOverlaps(boxes, 2);
  const unresolvedOverlaps = overlapPairs.filter(({ i, j }) => {
    const partIdA = plan.parts[i].partId;
    const partIdB = plan.parts[j].partId;
    // Low-confidence parts (approximate dims, e.g. slopes) get 3x wider tolerance and never
    // escalate to a paid corrective round — likely catalog imprecision, not an AI mistake.
    if (isLowConfidencePart(partIdA, catalogById) || isLowConfidencePart(partIdB, catalogById)) return false;
    return xzOverlapFraction(boxes[i], boxes[j]) >= 0.5;
  });

  return {
    changed,
    unresolvedOverlaps: unresolvedOverlaps.map(({ i, j }) => ({ i, j, partIdA: plan.parts[i].partId, partIdB: plan.parts[j].partId })),
  };
}

async function runCorrectiveRound(modelId, apiKey, promptText, plan, violations, candidateParts, colorIntent) {
  const violationText = violations
    .map((v) => `Part index ${v.i} (${v.partIdA}) tumpang tindih dengan part index ${v.j} (${v.partIdB}) pada X/Z.`)
    .join('\n');
  const contents = [
    { role: 'user', parts: [{ text: promptText }] },
    { role: 'model', parts: [{ text: JSON.stringify(plan) }] },
    { role: 'user', parts: [{ text: `Rencana di atas punya masalah:\n${violationText}\nKembalikan array parts LENGKAP yang sama, tapi HANYA perbaiki posisi part-part yang disebutkan agar tidak tumpang tindih. Jangan ubah part lain.` }] },
  ];
  return callGeminiStructured(modelId, apiKey, buildStage2SystemInstruction(candidateParts, colorIntent), contents, buildAIPlanSchema(candidateParts));
}

let lastAIExport = null; // { text, filename } for the most recently generated model, or null

const AI_MAX_DETERMINISTIC_REPAIR_PASSES = 2;
const AI_MAX_CORRECTIVE_API_ROUNDS = 1;

async function validateAndRepairPlan(modelId, apiKey, promptText, plan, catalogById, candidateParts, colorIntent) {
  // Dikunci ke kisi DULU: perbaikan melayang/tumpang tindih di bawah menghitung dari kotak
  // pembatas, dan menghitungnya dari posisi yang meleset setengah stud hanya menghasilkan
  // perbaikan yang ikut meleset.
  const snapped = snapPlanToGrid(plan);
  if (snapped.moved) {
    console.info(`AI: ${snapped.moved} part dikunci ke kisi (pergeseran terbesar ${snapped.worst.toFixed(1)} LDU).`);
  }
  let correctiveRoundsUsed = 0;
  for (let pass = 0; pass < AI_MAX_DETERMINISTIC_REPAIR_PASSES; pass++) {
    const { changed, unresolvedOverlaps } = autoRepairPass(plan, catalogById);
    if (!changed && unresolvedOverlaps.length === 0) return plan;
    if (unresolvedOverlaps.length && correctiveRoundsUsed < AI_MAX_CORRECTIVE_API_ROUNDS) {
      aiGenerateStatusEl.textContent = 'Meminta AI memperbaiki bagian yang bentrok...';
      plan = await runCorrectiveRound(modelId, apiKey, promptText, plan, unresolvedOverlaps, candidateParts, colorIntent);
      correctiveRoundsUsed++;
    } else if (!unresolvedOverlaps.length) {
      return plan; // only floating parts left, already auto-repaired above
    } else {
      break; // overlaps remain but corrective-round budget is spent
    }
  }
  const finalCheck = autoRepairPass(plan, catalogById);
  plan.__hadUnresolvedViolations = finalCheck.unresolvedOverlaps.length > 0;
  return plan;
}

function assembleLDrawFromPlan(plan) {
  const clamp = (n) => Math.max(-AI_POSITION_LIMIT, Math.min(AI_POSITION_LIMIT, n));
  const lines = [];
  lines.push(`0 Name: ${(plan.modelName || 'Model AI').replace(/[\r\n]+/g, ' ')}`);
  lines.push('0 Author: AI Generated (Gemini)');
  lines.push('');
  plan.parts.forEach((p, i) => {
    const m = ROTATION_MATRICES[p.rotation];
    const x = clamp(p.position.x);
    const y = clamp(p.position.y);
    const z = clamp(p.position.z);
    lines.push(`1 ${p.color} ${x} ${y} ${z} ${m.join(' ')} ${p.partId}`);
    if ((i + 1) % 5 === 0) lines.push('0 STEP');
  });
  return lines.join('\n');
}

async function generateModelFromPrompt(promptText) {
  const apiKey = aiApiKeyInputEl.value.trim();
  if (!apiKey) {
    aiGenerateStatusEl.textContent = 'Isi API key dulu.';
    return;
  }
  if (!promptText) {
    aiGenerateStatusEl.textContent = 'Tulis dulu apa yang ingin dibuat.';
    return;
  }
  const modelId = aiModelSelectEl.value || 'gemini-flash-latest';
  aiGenerateBtn.disabled = true;
  aiExportBtn.style.display = 'none';
  try {
    aiGenerateStatusEl.textContent = 'Mencari part yang relevan...';
    await partsCatalogReady;
    // Daftar berkas lokal menentukan part mana yang didahulukan, jadi ia harus siap dulu -
    // kalau belum, resolveLocalLdrawPath menjawab "tidak ada" untuk semuanya dan pemisahan
    // lokal/CDN di selectCandidateParts jadi tidak berarti.
    await localLdrawManifestReady;
    const candidateParts = selectCandidateParts(promptText);
    if (!candidateParts.length) {
      aiGenerateStatusEl.textContent = 'Tidak menemukan part yang cocok untuk permintaan ini.';
      return;
    }
    const catalogById = new Map(candidateParts.map((p) => [p.id, p]));
    const candidateIdSet = new Set(candidateParts.map((p) => p.id));
    const colorIntent = parseColorIntent(promptText);
    const example = selectFewShotExample(promptText);

    let stage1Text;
    try {
      aiGenerateStatusEl.textContent = 'Menyusun rencana model...';
      stage1Text = await runStage1Reasoning(modelId, apiKey, promptText, candidateParts, colorIntent, example);
    } catch (err) {
      throw { message: `Tahap 1: ${(err && err.message) || 'gagal menyusun rencana.'}` };
    }

    let plan;
    try {
      aiGenerateStatusEl.textContent = 'Menyusun struktur JSON...';
      plan = await runStage2Structuring(modelId, apiKey, promptText, stage1Text, candidateParts, colorIntent, example);
    } catch (err) {
      throw { message: `Tahap 2: ${(err && err.message) || 'gagal menyusun struktur.'}` };
    }

    const validation = validateAIPlan(plan, candidateIdSet);
    if (!validation.ok) {
      throw { message: `Tahap 2: ${validation.error}` };
    }

    aiGenerateStatusEl.textContent = 'Memeriksa geometri...';
    plan = await validateAndRepairPlan(modelId, apiKey, promptText, plan, catalogById, candidateParts, colorIntent);

    const ldrawText = assembleLDrawFromPlan(plan);
    const slug = promptText.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'ai-model';
    aiGenerateStatusEl.textContent = plan.__hadUnresolvedViolations
      ? 'Model dibuat, tapi beberapa bagian mungkin kurang presisi — periksa pratinjau.'
      : 'Model dibuat — periksa pratinjau di viewport.';
    lastAIExport = { text: ldrawText, filename: `${slug}.ldr` };
    aiExportBtn.style.display = '';
    loadLDrawText(ldrawText, plan.modelName || 'Model AI', slug);
  } catch (err) {
    aiGenerateStatusEl.textContent = (err && err.message) || 'Gagal membuat model.';
  } finally {
    aiGenerateBtn.disabled = false;
  }
}

aiApiKeyToggleBtn.addEventListener('click', () => {
  const showing = aiApiKeyInputEl.type === 'text';
  aiApiKeyInputEl.type = showing ? 'password' : 'text';
  aiApiKeyToggleBtn.textContent = showing ? '👁' : '🙈';
});
aiTestConnectionBtn.addEventListener('click', testAIConnection);
aiReloadModelsBtn.addEventListener('click', loadAIModels);
aiExportBtn.addEventListener('click', () => {
  if (!lastAIExport) return;
  downloadBlob(new Blob([lastAIExport.text], { type: 'text/plain' }), lastAIExport.filename);
});
aiGenerateBtn.addEventListener('click', () => generateModelFromPrompt(aiPromptEl.value.trim()));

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
  return name.replace(/\.(ldr|mpd|dat|l3b|io)$/i, '').replace(/[_-]+/g, ' ').trim() || name;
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
  // the raw uploaded file's own name (not the prettified display label, and not a
  // sub-model name in a multi-model file) is what recordings get named after
  const recordingBaseName = file.name.replace(/\.(ldr|mpd|dat|l3b|io)$/i, '') || 'brick-model';
  readModelText(file).then((text) => {
    const analysis = analyzeMultiModel(text);
    if (analysis.rootNames.length > 1) {
      setStatus(`Ditemukan ${analysis.rootNames.length} model dalam file ini.`, 'loading');
      showModelChooser(analysis, (chosenName) => {
        loadLDrawText(buildReorderedText(analysis, chosenName), displayModelName(chosenName), recordingBaseName);
      });
    } else {
      loadLDrawText(text, displayModelName(file.name), recordingBaseName);
    }
  }).catch((err) => setStatus(`Gagal membaca file: ${err?.message || err}`, 'error'));
}

// --- Built-in model library (bundled .mpd/.ldr files under models/, fetched from
// gkjohnson/ldraw-parts-library's own "models" folder — real, complete LEGO sets,
// distinct from that repo's much larger part-shape library used for rendering).
// A plain <select> only jumps to the first option starting with the last-typed
// letter, not a real filter-as-you-type search — used a text input + <datalist>
// instead, which gives native substring search in every modern browser. The
// datalist's own `value` is the human-readable display name (what's actually typed/
// matched), so this map recovers the real filename to fetch once one is chosen.
// 103 entries is trivially small for either approach — no pagination needed at
// this or even a much larger scale.
const builtinModelNameToFile = new Map();
function populateBuiltinModelSelect() {
  fetch('models/manifest.json')
    .then((res) => (res.ok ? res.json() : []))   // tanpa folder models/ (mis. deployment tanpa model bawaan): daftar kosong, bukan galat
    .then((files) => {
      (Array.isArray(files) ? files : []).forEach((filename) => {
        const label = displayModelName(filename);
        builtinModelNameToFile.set(label, filename);
        const opt = document.createElement('option');
        opt.value = label;
        builtinModelDatalistEl.appendChild(opt);
      });
    })
    .catch(() => {});
}
// Daftar model bawaan dimuat malas: baru saat kotak pencarian pertama kali disentuh, bukan saat boot. Deployment tanpa folder
// models/ tidak lagi menghasilkan 404 di setiap pembukaan halaman.
let builtinModelsRequested = false;
function ensureBuiltinModelsLoaded() {
  if (builtinModelsRequested) return;
  builtinModelsRequested = true;
  populateBuiltinModelSelect();
}
builtinModelSelectEl.addEventListener('focus', ensureBuiltinModelsLoaded);
builtinModelSelectEl.addEventListener('pointerdown', ensureBuiltinModelsLoaded);

function loadBuiltinModel(filename) {
  if (!filename) return;
  setStatus(`Memuat ${filename}...`, 'loading');
  const recordingBaseName = filename.replace(/\.(ldr|mpd|dat|l3b)$/i, '') || 'brick-model';
  fetch(`models/${encodeURIComponent(filename)}`)
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.text();
    })
    .then((text) => {
      const analysis = analyzeMultiModel(text);
      if (analysis.rootNames.length > 1) {
        setStatus(`Ditemukan ${analysis.rootNames.length} model dalam file ini.`, 'loading');
        showModelChooser(analysis, (chosenName) => {
          loadLDrawText(buildReorderedText(analysis, chosenName), displayModelName(chosenName), recordingBaseName);
        });
      } else {
        loadLDrawText(text, displayModelName(filename), recordingBaseName);
      }
    })
    .catch((err) => {
      console.error(err);
      setStatus('Gagal memuat model bawaan ini.', 'error');
    });
}

// `input` (not `change`) — fires immediately and consistently across browsers the
// instant a datalist suggestion is clicked, whereas `change`'s exact firing
// conditions for <input list> are inconsistent enough that picking a SECOND
// suggestion after an already-matching value sometimes silently failed to fire it
// at all. Checked on every keystroke, but only acts on an exact match, so normal
// typing is a harmless no-op until it lands on a real entry. Clearing the field
// right after a pick guarantees the next interaction always starts from a known,
// empty, definitely-not-stuck state.
builtinModelSelectEl.addEventListener('input', () => {
  const filename = builtinModelNameToFile.get(builtinModelSelectEl.value);
  if (!filename) return;
  loadBuiltinModel(filename);
  builtinModelSelectEl.value = '';
  builtinModelSelectEl.blur();
});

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
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO));
    renderer.setSize(window.innerWidth, window.innerHeight);
    camera.aspect = window.innerWidth / window.innerHeight;
  } else {
    const { w, h } = ASPECT_PRESETS[key];
    renderer.setPixelRatio(1);
    renderer.setSize(w, h, false);
    // "window" mode's setSize call (updateStyle defaults to true there) can leave a
    // stale absolute-pixel inline style on the canvas from before — being inline, it
    // overrides the "100%" stylesheet rule below and stretches/squashes the image to
    // whatever size that leftover style still says, instead of filling #canvasFrame
    renderer.domElement.style.width = '';
    renderer.domElement.style.height = '';
    camera.aspect = w / h;
  }
  camera.updateProjectionMatrix();
  if (model) {
    if (assembledModelBox) {
      // Re-fit the camera only — NOT frameModel, which re-centres the whole model group on
      // whatever box it is CURRENTLY in. Once the model has been scattered that box is the
      // (often asymmetric) ring of parts, so calling frameModel again silently drags the
      // group to wherever centers ITS box, drifting it away from where assembledModelBox
      // was originally measured; the next call would then anchor the camera on a box that
      // no longer matches the model's actual position. An aspect-ratio change has no reason
      // to move the model at all, only the camera. And framed on the ring, the finished
      // figure renders as a thumbnail in the middle of a wide shot of loose bricks —
      // applyShowcaseSettings hit exactly this and settled on framing to the ASSEMBLED
      // model's own box instead, which is what this reuses, so the subject stays centred
      // and readably sized at every aspect ratio.
      // Rasio sosial (bukan "Ikuti jendela") memakai bingkai ketat: objek di tengah dan
      // memenuhi bingkai, bukan mengecil di dalam bola pembatas (lihat fitCameraToBoxTight).
      if (key === 'window') {
        frameCameraToBoxAroundAnchor(assembledModelBox, assembledModelBox.getCenter(new THREE.Vector3()));
      } else {
        fitCameraToBoxTight(assembledModelBox, key === '16:9' ? { fillW: 0.7, fillH: 0.8 } : undefined);
      }
    } else {
      frameModel(model);
    }
  }
  layoutCanvasFrame();
  // Rak komponen bergantung pada rasio layar (jumlah kolom dan lebar rak): siapkan ulang bila rasio berubah.
  if (model && isRackStyle() && assemblyPhase !== 'playing') prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
}

// --- Recording ---
function pickSupportedMimeType() {
  // Codec audio AAC (mp4a.40.2) wajib disebut eksplisit: tanpa itu Chrome memilih Opus di dalam
  // MP4 dan TikTok menolaknya ("audio_codec_unsupported").
  const candidates = [
    'video/mp4;codecs=avc1.4d002a,mp4a.40.2',
    'video/mp4;codecs=avc1,mp4a.40.2',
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

async function triggerConfiguredAssembly() {
  if (!model) return;
  ensureAudioUnlocked();
  // Scope by currentAssemblyScope (set only by an explicit "Siapkan semua/pilihan" click),
  // NOT by selectedParts directly. selectedParts also tracks plain click-to-inspect
  // highlighting (see the renderer pointerup handler) with no relation to assembly scope -
  // reading it here meant that merely clicking a part to look at it, after the model had
  // already finished assembling, silently limited the next "Mulai rekam" auto-rebuild to
  // just that one leftover-highlighted part while the rest of the model sat there unbuilt,
  // which read as the model "crashing" apart instead of doing a normal full rebuild.
  await prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
  playAssembly();
}

function finalizeRecording(mimeType) {
  const blob = new Blob(recordedChunks, { type: mimeType || 'video/webm' });
  const ext = mimeType && mimeType.startsWith('video/mp4') ? 'mp4' : 'webm';
  const name = `${currentModelFileName}-${Date.now()}.${ext}`;
  const url = URL.createObjectURL(blob);
  const download = () => {
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };
  // HP: unduhan otomatis tidak sampai ke galeri (iOS malah membuka tab kosong), dan
  // navigator.share hanya boleh dipanggil dari ketukan - bukan dari onstop ini. Jadi tampilkan
  // tombol; lembar bagikan OS memberi "Simpan video" dan langsung ke TikTok/Instagram.
  const file = new File([blob], name, { type: blob.type });
  const canShare = navigator.canShare && navigator.canShare({ files: [file] })
    && window.matchMedia('(pointer: coarse)').matches;
  const bar = document.getElementById('shareBar');
  if (canShare && bar) {
    bar.hidden = false;
    const close = () => { bar.hidden = true; setTimeout(() => URL.revokeObjectURL(url), 1000); };
    document.getElementById('shareVideoBtn').onclick = () => {
      navigator.share({ files: [file], title: name }).then(close).catch(() => {});
    };
    document.getElementById('shareVideoDownload').onclick = () => { download(); close(); };
    document.getElementById('shareVideoClose').onclick = close;
    setStatus(`Rekaman selesai (${ext.toUpperCase()}). Ketuk "Bagikan / Simpan".`, 'ready');
    return;
  }
  download();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setStatus(`Rekaman selesai (${ext.toUpperCase()}). File terunduh.`, 'ready');
}

// 20fps was chosen back when the render loop and encoder were fighting over the same
// CPU/GPU time (shadow pass every frame + an unconstrained bitrate). Both of those are
// now fixed (shadow throttling, capped bitrate, and recording no longer competes with
// a full-rate live render loop at all — see animate()), so there's headroom for a
// visibly smoother 30fps without reintroducing the original stutter.
const CAPTURE_FPS = 30;
let captureFrameInterval = null;
let captureLastTime = 0;
// Ring of real intervals between captured frames, for __debugCaptureCadence().
const CAPTURE_TICK_SAMPLE_CAP = 4000;
const captureTickIntervals = [];

// Rekaman TIDAK boleh dimulai sebelum rakitan siap: dulu MediaRecorder jalan dulu, lalu persiapan (analisis sambungan,
// jalur terbang; bisa belasan detik di model besar) terjadi DI DALAM rekaman, jadi video diawali kanvas yang diam saat
// layar menampilkan "memuat". Sekarang persiapan selesai dulu, baru merekam dan langsung merakit.
let recordStarting = false;
async function startRecording({ prepared = false } = {}) {
  if (recordStarting) return;
  // Audio harus dibuka SEKARANG, selagi masih di dalam klik pengguna: setelah await yang panjang izin gestur sudah habis.
  ensureAudioUnlocked();
  // Persiapan rakitan bisa masih berjalan (misalnya baru memuat model besar, atau pengaturan baru
  // saja diubah). Tombol play sudah menunggu, tapi rekam dulu tidak: MediaRecorder jalan sementara
  // layar masih "Merencanakan jalur terbang", dan keping yang tampil masih sisa rakitan lama.
  if (preparingNow) {
    recordStarting = true;
    recordToggleBtn.disabled = true;
    recordToggleBtn.textContent = 'Menyiapkan...';
    setStatus('Menunggu rakitan selesai disiapkan sebelum merekam...', 'loading');
    try {
      while (preparingNow) await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      recordStarting = false;
      recordToggleBtn.disabled = false;
      recordToggleBtn.textContent = 'Mulai rekam';
    }
    // Persiapan yang baru selesai itu sudah siap dimainkan; menyiapkan lagi hanya membuang waktu.
    if (assemblyPhase === 'ready') prepared = true;
  }
  const phase = assemblyPhase;
  const willRebuild = !prepared && ((phase === 'done' && autoAssembleOnRecordEl.checked) || (phase !== 'playing' && phase !== 'paused' && phase !== 'done'));
  if (willRebuild) {
    recordStarting = true;
    recordToggleBtn.disabled = true;
    recordToggleBtn.textContent = 'Menyiapkan...';
    setStatus('Menyiapkan rakitan sebelum merekam...', 'loading');
    try {
      await prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
    } finally {
      recordStarting = false;
      recordToggleBtn.disabled = false;
      recordToggleBtn.textContent = 'Mulai rekam';
    }
  }
  startRecordingNow({ rebuilt: willRebuild || prepared });
}

function startRecordingNow({ rebuilt = false } = {}) {
  // captureStream(fps) only *hints* at a target rate — the browser can still deliver
  // frames at uneven real-world intervals even when the average comes out fine, and
  // that unevenness is what actually reads as "patah-patah" once encoded and played
  // back (especially after a platform re-encodes it to constant frame rate on upload).
  // captureStream(0) puts the track in manual mode; we then request frames ourselves
  // on a fixed timer for a genuinely even, constant-frame-rate capture cadence.
  recordingAudioQueue.length = 0;
  const canvasStream = renderer.domElement.captureStream(0);
  const captureTrack = canvasStream.getVideoTracks()[0];
  const mimeType = pickSupportedMimeType();

  // canvas.captureStream() only ever produces a VIDEO track — the sound effects play
  // through the Web Audio API entirely separately, so without explicitly merging in
  // the audio destination's track here, a recorded video would always be silent
  // regardless of how audible the sounds are locally
  ensureAudioUnlocked();
  const audioTracks = audioDestination ? audioDestination.stream.getAudioTracks() : [];
  const combinedStream = new MediaStream([captureTrack, ...audioTracks]);

  try {
    // an explicit, moderate bitrate keeps the encoder's workload predictable — the
    // browser's unconstrained default can push for a much higher bitrate than a
    // casual social-video clip needs, competing harder with the render loop for the
    // same CPU and making playback choppier than it needs to be
    mediaRecorder = new MediaRecorder(combinedStream, {
      ...(mimeType ? { mimeType } : {}),
      videoBitsPerSecond: 5_000_000,
    });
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

  // Keep the animation timeline on the same wall clock as MediaRecorder/Web Audio.
  // A fixed virtual step makes the picture fall behind real-time audio whenever a
  // callback is late, so advance by actual elapsed time instead.
  captureLastTime = performance.now();
  captureTickIntervals.length = 0;
  captureFrameInterval = setInterval(() => {
    const now = performance.now();
    const dt = Math.max((now - captureLastTime) / 1000, 0);
    captureLastTime = now;
    // Record the real spacing between captured frames. The timeline stays correct
    // regardless (dt is real elapsed time), but if the work below overruns the
    // interval the *captured* frames get spaced unevenly, and that unevenness is
    // what reads as "patah-patah" in the encoded file. Without measuring it there
    // is no way to tell an even capture from one that merely averages out to 30fps.
    if (captureTickIntervals.length < CAPTURE_TICK_SAMPLE_CAP) captureTickIntervals.push(dt * 1000);
    stepSimulation(dt, true);
    renderFrame();
    captureTrack.requestFrame();
    // Release audio only after its corresponding landed frame is in the video track.
    flushRecordingAudioQueue();
  }, 1000 / CAPTURE_FPS);

  recordStartTime = performance.now();
  recordIndicatorEl.style.display = 'flex';
  recordTimerInterval = setInterval(updateRecordTimer, 250);
  recordToggleBtn.textContent = 'Berhenti rekam';
  setStatus('Merekam...', 'recording');

  // Recording should never sit on a static frame while the user has to separately click
  // "Mulai rakit" — that gap is exactly what showed up as dead/idle time at the start of a
  // recorded video. So a take that begins with the model still in pieces starts building.
  //
  // A model that is ALREADY BUILT is the exception, and it was being treated as the same
  // case: hitting record tore the finished model apart and rebuilt it from scratch, which is
  // a long wait for someone who only wanted to record the thing they were already looking at
  // — orbiting it, driving it, or letting the reveal sweep run. There is nothing static about
  // that frame, so the reasoning above does not apply to it.
  //
  // The checkbox decides. Ticked, the two are linked in both directions: pressing play starts
  // a recording, and starting a recording rebuilds. Unticked, recording an assembled model
  // records it as it stands.
  if (assemblyPhase === 'paused') {
    playAssembly(); // resume in place, don't discard progress with a fresh rescatter
  } else if (assemblyPhase === 'done') {
    if (autoAssembleOnRecordEl.checked) {
      if (rebuilt) playAssembly(); else triggerConfiguredAssembly();
    }
  } else if (assemblyPhase !== 'playing') {
    if (rebuilt) playAssembly(); else triggerConfiguredAssembly();
  }
}

function stopRecording() {
  if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop();
  clearInterval(captureFrameInterval);
  captureFrameInterval = null;
  captureLastTime = 0;
  recordingAudioQueue.length = 0;
  clearInterval(recordTimerInterval);
  recordIndicatorEl.style.display = 'none';
  recordToggleBtn.textContent = 'Mulai rekam';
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

// Says so when the build order could not attach every piece to something already placed
// (see orderByConnectedGrowth) — those are the pieces that will look like they land in
// mid-air, and staying quiet about it is how that reads as an animation bug rather than
// as geometry we could not resolve.
// The unattached count is surfaced here and the residual-collision count deliberately is NOT.
//
// The two look like the same kind of fact and are not. "This piece landed touching nothing"
// is decided against real geometry and comes out in single digits, so a reader can act on it.
// "This piece has no clear path" is decided by the collision search, whose cost is a
// deliberately conservative proxy — obstacles are boxes around whole parts, the moving piece
// is a sphere wider than itself — and a substantial residual is simply the normal condition of
// a piece threading between its neighbours. Measured, it flags 74 of 95 pieces on Iron Man and
// 55 of 94 on the Gorilla, against roughly 50 real triangle-level events across the whole
// build. A note that fires on most of the model on every model is noise wearing the costume of
// a diagnostic, so it stays in __debugConflicts where its caveats can travel with it.
function prepareReadyStatus() {
  if (lastUnattachedPlacements > 0) {
    return `Siap dirakit — catatan: ${lastUnattachedPlacements} bagian tidak ditemukan koneksinya, jadi akan terlihat melayang saat dipasang.`;
  }
  return 'Siap dirakit. Tekan "Mulai rakit".';
}

prepareAllBtn.addEventListener('click', async () => {
  if (!model) return;
  // Ditunggu: prepareReadyStatus() di bawah membaca lastUnattachedPlacements, yang baru
  // diisi prepareAssembly() di tahap AKHIRNYA (setelah graf sambungan) - tanpa await ini,
  // pesan statusnya memakai nilai BASI dari pemanggilan sebelumnya, bukan hasil yang baru
  // saja diminta. Ini juga "Sebar" yang dilaporkan terasa macet: pesannya salah/basi, bukan
  // berarti perhitungannya sendiri membeku (itu sudah dibenahi di GRAPH_YIELD_PART_THRESHOLD).
  await prepareAssembly(model, null, { reframeCamera: false });
  setStatus(prepareReadyStatus(), 'ready');
});

prepareSelectedBtn.addEventListener('click', () => {
  if (!model) return;
  if (!selectedParts.size) {
    setStatus('Pilih minimal satu part dulu.', 'error');
    return;
  }
  prepareAssembly(model, Array.from(selectedParts), { reframeCamera: false });
  setStatus(`Siap merakit ${selectedParts.size} bagian terpilih.`, 'ready');
});

playPauseBtn.addEventListener('click', async () => {
  if (!model) {
    setStatus('Muat model dulu.', 'error');
    return;
  }
  if (preparingNow) { setStatus('Rakitan masih disiapkan, tunggu sebentar...', 'ready'); return; }
  ensureAudioUnlocked();
  if (assemblyPhase === 'playing') {
    pauseAssembly();
    setStatus('Dijeda.', 'ready');
  } else if (autoAssembleOnRecordEl.checked && (!mediaRecorder || mediaRecorder.state === 'inactive')) {
    // opt-in only: pressing play while this is checked also starts a recording.
    // The reverse (recording auto-starting assembly) is unconditional now, in
    // startRecording() — always ensuring there's no dead time at the start of a
    // take, not just when this box happens to be checked.
    startRecording();
  } else {
    if (assemblyPhase === 'idle') await prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
    playAssembly();
    setStatus('Merakit...', 'loading');
  }
});

// One button for "make this watchable".
//
// The settings that matter are spread across four dropdowns and three checkboxes, and the one
// that matters most is counter-intuitive: the cinematic follow camera makes a build video
// WORSE, not better. Rendered side by side on the same model, following the active part gives
// a cropped close-up of dark bricks with no context — you cannot tell what is being built —
// while a fixed wide shot shows the figure taking shape and lets a viewer guess. Suspense in a
// build video comes from watching a silhouette resolve, and a camera pressed up against one
// brick has thrown the silhouette away.
//
// So: no follow. A slow turntable instead, which gives the shot life and shows the model from
// several sides without ever losing the whole. The tidy ring for the parts, measured the most
// compact of the layouts, so pieces come from just beside the build rather than flying in from
// off screen. A steady, unhurried pace. And the reveal sweep at the end, which is the payoff.
function applyShowcaseSettings() {
  // Smooth Build rather than Step by Step, for two reasons that only showed up on screen.
  // Step by Step's preset forces the follow camera back ON, which is the one thing this is
  // most trying to avoid; and at 1.2s a piece with no overlap it runs 114 seconds on a
  // 95-piece model, which is far past where a viewer is still guessing.
  buildStyleEl.value = 'smooth';
  scatterLayoutEl.value = 'neat';
  flightStyleEl.value = 'normal';
  pieceSpeedEl.value = '0.55';
  // The follow camera is switched off deliberately, and marked as a user choice so the build
  // style presets do not helpfully switch it back on again.
  cameraFollowEl.checked = false;
  cameraFollowTouchedByUser = true;
  autoRotateEl.checked = true;
  speedEl.value = '0.25';
  revealEnabledEl.checked = true;
  importAssembledEl.checked = false;

  [buildStyleEl, scatterLayoutEl, flightStyleEl, pieceSpeedEl, cameraFollowEl,
    autoRotateEl, speedEl, revealEnabledEl].forEach((el) => {
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });

  if (model) {
    // Framed on the MODEL, not on the model plus the ring of parts around it.
    //
    // prepareAssembly frames everything including the scatter, so that nothing flies in from
    // off screen — sensible in general and wrong here: rendered out, it left the figure a
    // thumbnail in the middle of a wide shot of loose bricks. For a video the subject is the
    // model, and pieces arriving from beyond the edge of frame is better than a subject too
    // small to read.
    prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
    const showcaseBox = new THREE.Box3();
    collectParts(model).forEach((part) => showcaseBox.union(getRestWorldAABB(part)));
    if (!showcaseBox.isEmpty()) {
      if (currentAspectKey === 'window') {
        frameCameraToBoxAroundAnchor(showcaseBox, showcaseBox.getCenter(new THREE.Vector3()));
      } else {
        fitCameraToBoxTight(showcaseBox, currentAspectKey === '16:9' ? { fillW: 0.7, fillH: 0.8 } : undefined);
      }
    }
    setStatus('Setelan showcase dipakai. Tekan "Mulai rakit".', 'ready');
  } else {
    setStatus('Setelan showcase dipakai. Muat model lalu tekan "Mulai rakit".', 'ready');
  }
}

showcaseBtn.addEventListener('click', applyShowcaseSettings);

// --- Template kamera "Hero" ---
//
// Satu tombol untuk tampilan produk: potret 9:16, latar studio ungu jenuh, dan kamera
// diam pada sudut tiga-perempat yang sedikit di atas garis mata. Bedanya dengan "Setelan
// showcase" adalah tujuannya: showcase menata ANIMASI (gaya rakit, kecepatan, reveal),
// sedangkan ini menata BIDIKAN — rasio, latar, dan sudut kamera.
//
// Sudutnya lebih rendah dan lebih menghadap depan daripada bidikan default (1, 0.7, 1):
// pada sudut default sebuah kendaraan terbaca dari atas, dan wajah depannya — bagian yang
// membuatnya dikenali — hampir hilang.
const HERO_CAMERA_DIR = new THREE.Vector3(0.85, 0.48, 1).normalize();
// Pusat jauh lebih terang daripada pinggirnya, bukan dua ungu yang sama gelap. Versi
// pertama memakai #7b4dfa -> #4520a8: keduanya berdekatan dalam kecerahan, jadi gradiennya
// terbaca rata dan balok gelap tenggelam di dalamnya. Cahaya lembut di tengah memberi
// subjek tempat berdiri dan itulah yang membuat bidikan rujukan terlihat elegan.
const HERO_GRADIENT = { center: '#a894f7', edge: '#3a1794', softness: 1.6 };

async function applyHeroPreset() {
  recordAspectEl.value = '9:16';
  applyAspectPreset('9:16');

  gradientFalloffScale = HERO_GRADIENT.softness;
  gradientColorCenterEl.value = HERO_GRADIENT.center;
  gradientColorEdgeEl.value = HERO_GRADIENT.edge;
  backgroundPatternEl.value = 'gradient';
  updateBackgroundPattern();
  syncGradientPresetActive();

  // Susunan rapi (melingkar), bukan grid. Terukur pada bidikan percobaan: grid melebar
  // mendatar, dan supaya seluruhnya masuk bingkai POTRET kamera harus mundur jauh sampai
  // subjeknya tinggal sepersekian tinggi layar. Cincin lebih padat di denah, jadi pada
  // rasio tinggi ia mengisi bingkai jauh lebih baik.
  scatterLayoutEl.value = 'neat';
  // Kamera diam. Bidikan hero kehilangan maksudnya kalau kameranya ikut mengejar part.
  cameraFollowEl.checked = false;
  cameraFollowTouchedByUser = true;
  autoRotateEl.checked = false;

  [scatterLayoutEl, cameraFollowEl, autoRotateEl].forEach((el) => {
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });

  if (model) {
    // Ditunggu: heroBox di bawah SENGAJA membaca posisi LIVE (lihat komentarnya) - kalau
    // prepareAssembly belum selesai memindah part ke sebarannya yang baru, kotak ini
    // terhitung dari sebaran LAMA, dan bidikan kamera jadi salah (part terpotong atau
    // kameranya terlalu jauh/dekat), bukan sesuai yang baru saja diminta.
    await prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
    // Dibingkai ke SELURUH isi layar termasuk part yang tersebar, bukan ke kotak model
    // jadi seperti "Setelan showcase". Alasannya berbeda: showcase menyiapkan video, dan
    // di sana part yang masuk dari luar bingkai justru diinginkan. Template ini menyiapkan
    // BIDIKAN diam - terukur pada bidikan pertama, membingkai ke model jadi membuat part
    // yang tersebar terpotong separuh di semua sisi.
    const heroBox = new THREE.Box3().setFromObject(model);
    if (!heroBox.isEmpty()) {
      frameCameraToBoxAroundAnchor(heroBox, heroBox.getCenter(new THREE.Vector3()), HERO_CAMERA_DIR, 0.72);
      // Bidikan Hero sengaja menjauh (dibingkai ke 72% tinggi layar, kadang ke sebaran yang
      // lebih lebar dari model jadi) - tapi shadow frustum/"shadow catcher" lantai masih
      // disetel ke modelMaxDim oleh frameModel() sebelumnya, lebih kecil dari area lantai yang
      // sekarang sungguh terlihat. Tepi catcher yang ditarik masuk ke dalam frustum (lihat
      // updateLightForModelScale) jadi kelihatan sebagai garis di tengah lantai gradasi yang
      // luas. Disetel ulang di sini seluas kotak Hero yang sebenarnya terlihat kamera.
      const heroSize = heroBox.getSize(new THREE.Vector3());
      updateLightForModelScale(Math.max(heroSize.x, heroSize.z, modelMaxDim) / 0.72);
    }
    setStatus('Template kamera Hero dipakai: potret 9:16, studio ungu, kamera diam.', 'ready');
  } else {
    setStatus('Template kamera Hero dipakai. Muat model untuk melihat bidikannya.', 'ready');
  }
}
heroPresetBtn.addEventListener('click', applyHeroPreset);

// --- Satu tombol untuk konten vertikal ---
//
// Panel ini punya puluhan kontrol, dan membuat satu Reels berarti menyentuh rasio, kamera,
// rekam, lalu rakit, berurutan. Tombol ini melakukan semuanya: potret 9:16 (Shorts / TikTok /
// Reels), objek dibingkai ketat di tengah, kamera diam (kamera yang mengejar part memotong
// objeknya dari tengah), lalu rekam dan rakit bersamaan. Gaya rakit, susunan awal, dan
// warna tetap yang sudah dipilih pengguna. Menekannya lagi saat merekam = berhenti.
async function startReelsRecording() {
  if (!model) {
    setStatus('Muat model dulu sebelum merekam.', 'error');
    return;
  }
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    stopRecording();
    return;
  }
  recordAspectEl.value = '9:16';
  applyAspectPreset('9:16');
  cameraFollowEl.checked = false;
  cameraFollowTouchedByUser = true;
  autoAssembleOnRecordEl.checked = true;
  [cameraFollowEl].forEach((el) => {
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  // Dirakit ulang dari awal supaya rekaman mulai dari keping berserakan, lalu dibingkai
  // ke model JADI (bukan ke keping yang tersebar) - itu yang membuat objek di tengah.
  // DITUNGGU: prepareAssembly() async sekarang (lihat GRAPH_YIELD_PART_THRESHOLD) - tanpa
  // await ini, startRecording() di bawah mulai merekam SEBELUM keping sungguhan pindah ke
  // posisi sebarnya, jadi video dimulai dari pose lama/salah, bukan cuma "terasa lambat".
  await prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
  if (assembledModelBox && !isRackStyle()) fitCameraToBoxTight(assembledModelBox);   // Rak komponen membingkai kameranya sendiri
  startRecording({ prepared: true });
}
reelsBtn.addEventListener('click', startReelsRecording);

// "Lainnya" - hanya berarti di HP (lihat CSS @media 700px): baris ikon (Ulangi/Stop/Kamera/
// Showcase/Hero/Sebar) disembunyikan sampai tombol ini ditekan, supaya layar utama HP cuma
// menampilkan play/pause + rekam. Di desktop tombolnya sendiri disembunyikan lewat CSS,
// jadi listener ini aman dipasang tanpa pengecekan lebar layar di sisi JS.
const moreActionsToggleEl = document.getElementById('moreActionsToggle');
if (moreActionsToggleEl) {
  moreActionsToggleEl.addEventListener('click', () => {
    const open = panelEl.classList.toggle('show-more');
    moreActionsToggleEl.setAttribute('aria-expanded', open ? 'true' : 'false');
  });
}


restartBtn.addEventListener('click', async () => {
  if (!model) return;
  setStatus('Menyiapkan ulang rakitan...', 'ready');
  await prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
  if (!preparingNow) setStatus('Disiapkan ulang. Tekan "Mulai rakit".', 'ready');
});

batchSizeEl.addEventListener('change', () => {
  if (!model) return;
  prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
  setStatus('Jumlah keping sekaligus diperbarui. Tekan "Mulai rakit".', 'ready');
});

if (disasmEl) disasmEl.addEventListener('change', () => {
  if (!model || assemblyPhase === 'playing') return;
  prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
});
if (noClipEl) noClipEl.addEventListener('change', () => {
  if (!model || assemblyPhase === 'playing') return;
  prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
});
if (batchAvoidClipEl) batchAvoidClipEl.addEventListener('change', () => {
  if (!model) return;
  prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
  setStatus('Opsi hindari tembus diperbarui. Tekan "Mulai rakit".', 'ready');
});

scatterLayoutEl.addEventListener('change', () => {
  if (!model) return;
  prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
  setStatus('Susunan diperbarui. Tekan "Mulai rakit".', 'ready');
});

buildDirectionEl.addEventListener('change', () => {
  if (!model) return;
  prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
  setStatus('Arah rakit diperbarui. Tekan "Mulai rakit".', 'ready');
});

flightStyleEl.addEventListener('change', () => {
  if (!model) return;
  prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
  setStatus('Gaya terbang diperbarui. Tekan "Mulai rakit".', 'ready');
});

stopBtn.addEventListener('click', () => {
  stopAssembly();
});

clearSelectionBtn.addEventListener('click', () => {
  selectedParts.forEach((p) => setPartHighlighted(p, false));
  selectedParts.clear();
  updateSelectionCount();
});

colorSelectEl.addEventListener('change', () => {
  if (!model) {
    setStatus('Muat model dulu sebelum ganti warna.', 'error');
    return;
  }
  const scope = selectedParts.size > 0 ? Array.from(selectedParts) : collectParts(model);
  const scopeLabel = selectedParts.size > 0 ? `${selectedParts.size} bagian terpilih` : 'seluruh model';

  // Recoloring finishes the selection's job — leaving parts selected kept them
  // tinted orange afterward (masking the actual chosen color) and silently
  // scoped the next assemble/record action down to just these leftover parts.
  selectedParts.clear();
  updateSelectionCount();

  if (colorSelectEl.value === 'default') {
    scope.forEach((part) => resetPartColorToOriginal(part));
    setStatus(`Warna ${scopeLabel} dikembalikan ke asli.`, 'ready');
    return;
  }

  const chosen = ldrawColorPalette.find((c) => c.code === colorSelectEl.value);
  if (!chosen) return;
  scope.forEach((part) => applyColorToPart(part, chosen.hex));
  setStatus(`Warna diterapkan ke ${scopeLabel}.`, 'ready');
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
  refreshBackdropWhite();
});

soundUploadBtn.addEventListener('click', () => soundUploadEl.click());
soundUploadEl.addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  setStatus(`Memuat suara ${file.name}...`, 'loading');
  const reader = new FileReader();
  reader.onload = () => {
    getAudioContext()
      .decodeAudioData(reader.result)
      .then((buffer) => {
        const optionValue = `custom-${Date.now()}`;
        customSounds.set(optionValue, buffer);
        const label = file.name.replace(/\.[^.]+$/, '');
        // available to both dropdowns — the upload only auto-selects itself for the
        // per-part sound, since that's the button the user pressed from
        [soundChoiceEl, completionSoundChoiceEl].forEach((selectEl) => {
          const opt = document.createElement('option');
          opt.value = optionValue;
          opt.textContent = label;
          selectEl.appendChild(opt);
        });
        soundChoiceEl.value = optionValue;
        setStatus(`Suara "${file.name}" siap dipakai.`, 'ready');
      })
      .catch((err) => {
        console.error(err);
        setStatus('Gagal memuat file suara ini.', 'error');
      });
  };
  reader.onerror = () => setStatus('Gagal membaca file suara.', 'error');
  reader.readAsArrayBuffer(file);
});

musicVolumeEl.addEventListener('input', () => {
  if (musicGain) musicGain.gain.value = parseFloat(musicVolumeEl.value);
});

musicChoiceEl.addEventListener('change', () => {
  // switch tracks live instead of waiting for the next play — picking a different
  // song mid-build shouldn't require stopping and restarting the whole assembly
  if (assemblyPhase === 'playing') startMusic();
});

musicUploadBtn.addEventListener('click', () => musicUploadEl.click());
musicUploadEl.addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  setStatus(`Memuat musik ${file.name}...`, 'loading');
  const reader = new FileReader();
  reader.onload = () => {
    getAudioContext()
      .decodeAudioData(reader.result)
      .then((buffer) => {
        const optionValue = `custom-${Date.now()}`;
        customSounds.set(optionValue, buffer);
        const label = file.name.replace(/\.[^.]+$/, '');
        const opt = document.createElement('option');
        opt.value = optionValue;
        opt.textContent = label;
        musicChoiceEl.appendChild(opt);
        musicChoiceEl.value = optionValue;
        musicChoiceEl.dispatchEvent(new Event('change', { bubbles: true }));
        setStatus(`Musik "${file.name}" siap dipakai.`, 'ready');
      })
      .catch((err) => {
        console.error(err);
        setStatus('Gagal memuat file musik ini.', 'error');
      });
  };
  reader.onerror = () => setStatus('Gagal membaca file musik.', 'error');
  reader.readAsArrayBuffer(file);
});

document.querySelectorAll('.tabBtn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tabBtn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tabPanel[data-tabpanel]').forEach((p) => { p.hidden = true; });
    btn.classList.add('active');
    document.querySelector(`.tabPanel[data-tabpanel="${btn.dataset.tab}"]`).hidden = false;
  });
});

function syncWatermarkTypeControls() {
  const isLogo = watermarkTypeEl.value === 'logo';
  watermarkTextControlsEl.hidden = isLogo;
  watermarkLogoControlsEl.hidden = !isLogo;
  // A logo PNG has one final, predictable placement: on the floor beside the
  // assembly. Disable the other placement choices rather than allowing a logo
  // to become an accidental floating sign.
  watermarkPlacementEl.disabled = isLogo;
  watermarkPlacementHintEl.hidden = !isLogo;
  watermarkCustomRowEl.style.display = !isLogo && watermarkPlacementEl.value === 'custom' ? 'block' : 'none';
  updateWatermark();
}

watermarkTypeEl.addEventListener('change', syncWatermarkTypeControls);
watermarkLogoUploadBtn.addEventListener('click', () => watermarkLogoInputEl.click());
watermarkLogoInputEl.addEventListener('change', async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  if (file.type !== 'image/png' && !file.name.toLowerCase().endsWith('.png')) {
    setStatus('Logo watermark harus berupa file PNG.', 'error');
    event.target.value = '';
    return;
  }

  setStatus(`Memuat logo ${file.name}...`, 'loading');
  try {
    const bitmap = await createImageBitmap(file);
    const maxTextureSize = Math.min(renderer.capabilities.maxTextureSize, 2048);
    const scale = Math.min(1, maxTextureSize / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d', { alpha: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();

    watermarkLogoCanvas = canvas;
    watermarkLogoNameEl.textContent = file.name;
    watermarkTypeEl.value = 'logo';
    syncWatermarkTypeControls();
    saveSettings();
    setStatus(`Logo watermark "${file.name}" siap dipakai.`, 'ready');
  } catch (err) {
    console.error(err);
    setStatus('Gagal membaca logo PNG ini.', 'error');
    event.target.value = '';
  }
});

[
  watermarkTextEl,
  watermarkFontEl,
  watermarkColorEl,
  watermarkSizeEl,
  watermarkPlacementEl,
  watermarkCustomXEl,
  watermarkCustomZEl,
].forEach((el) => {
  el.addEventListener('input', updateWatermark);
  el.addEventListener('change', updateWatermark);
});
[watermarkBoldEl, watermarkItalicEl, watermarkUnderlineEl, watermarkOutlineEl].forEach((el) => {
  el.addEventListener('change', updateWatermark);
});
watermarkPlacementEl.addEventListener('change', () => {
  watermarkCustomRowEl.style.display = watermarkPlacementEl.value === 'custom' ? 'block' : 'none';
});
clearWatermarkBtn.addEventListener('click', () => {
  watermarkTextEl.value = '';
  watermarkLogoCanvas = null;
  watermarkLogoInputEl.value = '';
  watermarkLogoNameEl.textContent = 'Belum ada logo dipilih';
  // Back to text mode as well, not just emptied. Left on "logo" with no logo, the type
  // dropdown still said "Logo PNG" and updateWatermark had nothing to draw, so typing a
  // caption did nothing until the user worked out they had to switch the dropdown back
  // themselves — a dead end reached by pressing the button meant to reset things.
  if (watermarkTypeEl.value !== 'text') {
    watermarkTypeEl.value = 'text';
    watermarkTypeEl.dispatchEvent(new Event('change', { bubbles: true }));
  }
  updateWatermark();
});

colorThemeEl.addEventListener('change', () => {
  colorThemeCustomRowEl.style.display = colorThemeEl.value === 'custom' ? 'flex' : 'none';
  if (!model) return;
  applyColorTheme(model, colorThemeEl.value);
  setStatus(colorThemeEl.value === 'default' ? 'Warna dikembalikan ke default.' : 'Tema warna diterapkan.', 'ready');
});

colorThemeCustomEl.addEventListener('input', () => {
  if (!model || colorThemeEl.value !== 'custom') return;
  applyColorTheme(model, 'custom');
});

// Orbiting BELOW the model is never allowed, checkbox or not. It was previously opt-out
// (unchecking this opened the polar range to a full PI, i.e. all the way under the
// build), and looking up at a model from underneath the floor it is standing on is not a
// viewing angle worth offering: the assembly becomes hard to follow, and the ground plane
// itself ends up between the camera and the model. The checkbox stays meaningful — it
// governs how strongly the follow camera prefers a raised angle (see its other uses) —
// but the horizon is now a hard floor for manual orbiting.
// Set once, not on a listener: the limit no longer depends on the checkbox, so a `change`
// handler here could never alter anything.
controls.maxPolarAngle = Math.PI / 2 - 0.02;

backgroundColorPickerEl.addEventListener('input', () => {
  if (backgroundPatternEl.value !== 'none') return;
  setBackdropColor(skyMat, backgroundColorPickerEl.value);
  if (floorPatternEl.value === 'same') setBackdropColor(groundMat, backgroundColorPickerEl.value);
});
floorColorEl.addEventListener('input', () => {
  if (effectiveFloorPattern() !== 'none') return;
  setBackdropColor(groundMat, floorColorEl.value);
});
backgroundPatternEl.addEventListener('change', updateBackgroundPattern);
floorPatternEl.addEventListener('change', updateBackgroundPattern);
// Highlights whichever preset swatch (if any) matches the two color pickers exactly, so
// picking a preset and then nudging a picker by hand is visibly "off preset" again rather
// than leaving a stale ring around a swatch that no longer matches.
function syncGradientPresetActive() {
  const center = gradientColorCenterEl.value;
  const edge = gradientColorEdgeEl.value;
  gradientPresetRowEl.querySelectorAll('.gradientPresetBtn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.center === center && btn.dataset.edge === edge);
  });
  // Presets set .value directly (no 'input' event), so the swatch proxies need an
  // explicit nudge here too, not just from deconflictColorPicker's 'input' listener.
  if (gradientColorCenterEl._colorProxy) gradientColorCenterEl._colorProxy.style.background = center;
  if (gradientColorEdgeEl._colorProxy) gradientColorEdgeEl._colorProxy.style.background = edge;
}
gradientPresetRowEl.querySelectorAll('.gradientPresetBtn').forEach((btn) => {
  btn.addEventListener('click', () => {
    gradientFalloffScale = 1; // memilih swatch sendiri = latar biasa, bukan studio Hero
    gradientColorCenterEl.value = btn.dataset.center;
    gradientColorEdgeEl.value = btn.dataset.edge;
    syncGradientPresetActive();
    if (backgroundPatternEl.value !== 'gradient') {
      backgroundPatternEl.value = 'gradient';
      updateBackgroundPattern();
    } else {
      applyGradientBackground();
    }
  });
});
[gradientColorCenterEl, gradientColorEdgeEl].forEach((el) => {
  el.addEventListener('input', () => {
    syncGradientPresetActive();
    if (backgroundPatternEl.value === 'gradient') updateBackgroundPattern();
  });
});
syncGradientPresetActive();
updateBackgroundPattern();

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
        e.delay = batchedDelay(i, resolveBatchSize(explodeParts.length), elapsed + (perPartDuration - sequentialOverlap));
      });
  }
});

followZoomEl.addEventListener('input', () => {
  // previously only took effect at the START of the next play session — dragging it
  // mid-assembly visibly did nothing, since followCloseDistance was never re-read
  // from the slider while already playing
  if (cameraFollowEl.checked) refreshFollowParams();
});

const TARGET_DURATION_DEFAULT_HINT = targetDurationReadoutEl.textContent;
autoTargetDurationEl.addEventListener('change', () => {
  // the slider no longer reflects actual pacing while auto mode computes its own —
  // disabling it (rather than leaving it silently ignored) avoids the confusing
  // "I moved it but nothing changed" experience
  pieceSpeedEl.disabled = autoTargetDurationEl.checked;
  if (!autoTargetDurationEl.checked) {
    targetDurationReadoutEl.textContent = TARGET_DURATION_DEFAULT_HINT;
  } else if (model) {
    prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
  }
});

// Urutan per sisi (depan -> tengah -> belakang) hanya mengubah URUTAN rakit, jadi harus
// disiapkan ulang; hanya kalau model sudah dimuat dan rakitan tidak sedang berjalan.
const turntableSlabEl = document.getElementById('turntableSlab');
if (turntableSlabEl) {
  turntableSlabEl.addEventListener('change', () => {
    turntableSlabEnabled = turntableSlabEl.checked;
    if (model && assemblyPhase !== 'playing') prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
  });
  turntableSlabEnabled = turntableSlabEl.checked;
}
// Teks kotak centang mengikuti "Arah rakit" supaya sesuai urutan yang benar-benar dipakai.
function syncTurntableSlabLabel() {
  const el = document.getElementById('turntableSlabLabel');
  if (!el) return;
  const names = {
    back: 'belakang → tengah → depan',
    left: 'kiri → tengah → kanan',
    right: 'kanan → tengah → kiri'
  };
  el.textContent = 'Urutan per sisi: ' + (names[buildDirectionEl.value] || 'depan → tengah → belakang');
}
buildDirectionEl.addEventListener('change', syncTurntableSlabLabel);
syncTurntableSlabLabel();
const turntableAngleEl = document.getElementById('turntableAngle');
if (turntableAngleEl) {
  turntableAngleEl.addEventListener('change', () => {
    turntableOblique = turntableAngleEl.value === 'oblique';
    if (model && assemblyPhase !== 'playing') prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
  });
  turntableOblique = turntableAngleEl.value === 'oblique';
}
cameraFollowModeEl.addEventListener('change', (e) => {
  // Urutan irisan bergantung pada mode meja putar, jadi ganti mode = susun ulang urutan.
  if (e.isTrusted && model && assemblyPhase !== 'playing') prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
  if (cameraFollowEl.checked) refreshFollowParams();
});

buildStyleEl.addEventListener('change', async () => {
  const preset = BUILD_STYLE_PRESETS[buildStyleEl.value];
  if (!preset) return;
  sequentialOverlap = preset.overlap;
  pieceSpeedEl.value = preset.pieceSpeed;
  pieceSpeedEl.dispatchEvent(new Event('input', { bubbles: true }));
  // The camera-follow suggestion is a DEFAULT, applied only until the user expresses a
  // preference of their own. Reaching over and re-ticking a checkbox someone had
  // deliberately set is the kind of thing that makes an app feel like it is fighting you —
  // and it was silent, so there was nothing to explain why the setting kept changing.
  if (preset.cameraFollow !== undefined && !cameraFollowTouchedByUser) {
    cameraFollowEl.checked = preset.cameraFollow;
    cameraFollowEl.dispatchEvent(new Event('change', { bubbles: true }));
  }
  syncScatterLayoutAvailability();
  syncInstantSnapFlipAvailability();
  if (model) {
    // Only resume if it was already running. Picking from a dropdown should not start an
    // animation on its own — no other control in this tab does, and being thrown into
    // playback by choosing a style is startling when you were only browsing the options.
    const wasPlaying = assemblyPhase === 'playing';
    if (wasPlaying) ensureAudioUnlocked();
    await prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
    if (wasPlaying) playAssembly();
    const label = buildStyleEl.selectedOptions[0].textContent;
    setStatus(
      wasPlaying ? `Gaya rakit diterapkan: ${label}.` : `Gaya rakit: ${label}. Tekan "Mulai rakit".`,
      wasPlaying ? 'loading' : 'ready'
    );
  }
});

// Greys out the turntable controls exactly while they cannot take effect, so "nothing is
// happening" reads as "not applicable right now" instead of "this control is broken".
// Called every frame but only writes to the DOM on an actual transition — those happen when
// playback or the reveal sweep starts or ends, not per frame.
let autoRotateSuppressedApplied = null;
function syncAutoRotateAvailability(suppressed) {
  if (suppressed === autoRotateSuppressedApplied) return;
  autoRotateSuppressedApplied = suppressed;
  autoRotateRowEl.style.opacity = suppressed ? '0.45' : '';
  rotateSpeedRowEl.style.opacity = suppressed ? '0.45' : '';
  autoRotateRowEl.title = suppressed
    ? 'Berhenti sementara: kamera sedang mengikuti part atau reveal sedang berjalan.'
    : '';
}

// Set once the user changes the follow checkbox themselves, after which build styles stop
// suggesting a value for it. `isTrusted` distinguishes a real click from the synthetic
// events the presets and the settings restore dispatch.
let cameraFollowTouchedByUser = false;
cameraFollowEl.addEventListener('change', (e) => {
  if (e.isTrusted) cameraFollowTouchedByUser = true;
  // Tanpa kamera follow tidak ada yang perlu ditunggu: buang jeda per-shot supaya rakitan
  // tidak punya celah kosong.
  if (!cameraFollowEl.checked && explodeParts && explodeParts.length) { clearCameraGaps(); resetTurntable(); }
});

// The Rain style supplies its own drop layout and ignores this dropdown entirely, so
// leaving it enabled meant it displayed a choice that was not in effect — it claimed, say,
// "Melingkar" while the parts were plainly falling from above. Disabled and explained
// instead of quietly lying.
function syncScatterLayoutAvailability() {
  const preset = BUILD_STYLE_PRESETS[buildStyleEl.value];
  const overridden = !!(preset && preset.scatterLayout);
  scatterLayoutEl.disabled = overridden;
  // Named from the dropdown rather than hardcoded: more than one style forces a layout now,
  // and a tooltip that says "Hujan" while Instant Snap is selected is just wrong.
  const styleLabel = buildStyleEl.selectedOptions[0] ? buildStyleEl.selectedOptions[0].textContent.trim() : '';
  scatterLayoutEl.title = overridden
    ? `Gaya "${styleLabel}" memakai susunannya sendiri, jadi pilihan ini tidak berlaku.`
    : '';
}

// Only Instant Snap reads this checkbox at all (see stepSimulation) — hidden the rest of the
// time so it does not sit there looking like it applies to Cinematic Build or Step by Step.
function syncInstantSnapFlipAvailability() {
  const rackHintEl = document.getElementById('rackHint');
  if (rackHintEl) rackHintEl.style.display = isRackStyle() ? '' : 'none';
  const rackCableRowEl = document.getElementById('rackCableRow');
  if (rackCableRowEl) rackCableRowEl.style.display = isRackStyle() ? '' : 'none';
  const rackSpinRowEl = document.getElementById('rackSpinRow');
  if (rackSpinRowEl) rackSpinRowEl.style.display = isRackStyle() ? '' : 'none';
  const isInstant = !!(BUILD_STYLE_PRESETS[buildStyleEl.value] || {}).instantSnap;
  instantSnapFlipRowEl.style.display = isInstant ? '' : 'none';
  instantSnapFlipHintEl.style.display = isInstant ? '' : 'none';
}

recordAspectEl.addEventListener('change', () => applyAspectPreset(recordAspectEl.value));

driveModeEl.addEventListener('change', () => setDriveMode(driveModeEl.checked));
driveForwardEl.addEventListener('change', () => {
  // Re-enter the mode so the new front is picked up, including which wheels steer. Cheap, and
  // it puts the model back at its starting spot, which is what you want while working out
  // which direction is which.
  if (!driveActive) return;
  setDriveMode(false);
  driveModeEl.checked = true;
  setDriveMode(true);
});

exportPngBtn.addEventListener('click', exportPNG);

recordToggleBtn.addEventListener('click', () => {
  if (!model) {
    setStatus('Muat model dulu sebelum merekam.', 'error');
    return;
  }
  if (!mediaRecorder || mediaRecorder.state === 'inactive') {
    startRecording();
  } else {
    stopRecording();
  }
});

collapseToggleEl.addEventListener('click', () => {
  panelEl.classList.toggle('collapsed');
  collapseToggleEl.textContent = panelEl.classList.contains('collapsed') ? '+' : '−';
});

// Lets the panel go much more see-through than the fixed 0.72 default — mainly for
// mobile, where the panel takes up a much bigger share of a small screen, so a
// setting change shouldn't fully block the view of the model behind it.
panelTransparencyEl.addEventListener('input', () => {
  panelEl.style.setProperty('--panel-bg-alpha', panelTransparencyEl.value);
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

// --- Persist panel settings across reloads (localStorage, current browser/device
// only — the loaded model FILE itself is not saved, only these preferences) ---
const SETTINGS_KEY = 'brickViewerSettings_v1';

function getPersistableControls() {
  // `textarea` included alongside input/select: the AI prompt is the one field in the panel
  // that is a textarea, so it was the only one silently not persisted — retyping a long
  // prompt after every reload, while every other field in the same tab came back.
  return Array.from(document.querySelectorAll('#panel input, #panel select, #panel textarea')).filter(
    (el) => el.type !== 'file'
  );
}

function saveSettings() {
  const data = { __followModeV2: true };
  getPersistableControls().forEach((el) => {
    if (!el.id) return;
    data[el.id] = el.type === 'checkbox' ? el.checked : el.value;
  });
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(data));
  } catch (err) {
    console.warn('Gagal menyimpan pengaturan:', err);
  }
}

function loadSettings() {
  let data;
  try {
    data = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
  } catch {
    data = null;
  }
  if (!data) return;

  getPersistableControls().forEach((el) => {
    if (!(el.id in data)) return;
    // The uploaded PNG bitmap is intentionally session-only. Restoring "logo" after
    // a reload would select an empty watermark source, so keep the HTML default text
    // mode until the user uploads a new logo for this session.
    if (el.id === 'watermarkType' && data[el.id] === 'logo') return;
    // an action/lookup field, not a real preference — restoring old search text here
    // has no benefit (the actual last-loaded model already restores separately via
    // restoreLastModel), and could race the still-loading manifest fetch on a fast
    // reload, wrongly reporting "model tidak ditemukan" for a value that's simply
    // not in builtinModelNameToFile yet
    if (el.id === 'builtinModelSelect') return;
    // Mode kamera follow baru (meja putar) jadi default. Pengaturan lama yang tersimpan berisi
    // "Lembut"/"Ikuti penuh" dari sebelum mode ini ada; memulihkannya membuat default baru
    // tidak pernah terlihat dan kamera tetap berpindah-pindah. Hanya sekali: begitu disimpan
    // ulang, pilihan pengguna dihormati lagi.
    if (el.id === 'cameraFollowMode' && !data.__followModeV2) return;
    // Both of these are populated only after something else happens — the colour list
    // after a model loads, the AI model list after the provider is queried — so at restore
    // time they are still empty and the saved value cannot be represented. Assigning it
    // anyway leaves them blank, and the `change` dispatched below then fires their
    // handlers on that blank value: colorSelect stamps "Muat model dulu sebelum ganti
    // warna." over the status pill on every ordinary page reload, and aiModelSelect
    // resolves to '' so the previously chosen model has to be re-fetched by hand each
    // session. They restore themselves once their lists exist.
    if (el.id === 'colorSelect' || el.id === 'aiModelSelect') return;
    // a previously-uploaded custom sound doesn't survive a reload (no audio data is
    // persisted, unlike the bundled built-in sounds which are refetched every load) —
    // skip restoring a selection that would now point at nothing. Upload option values
    // are always the `custom-<timestamp>` pattern set in the upload handler below.
    if (
      (el.id === 'soundChoice' || el.id === 'completionSoundChoice' || el.id === 'musicChoice') &&
      typeof data[el.id] === 'string' &&
      data[el.id].startsWith('custom-')
    ) {
      return;
    }
    if (el.type === 'checkbox') {
      el.checked = data[el.id];
    } else {
      el.value = data[el.id];
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

loadSettings();
// Also on load, since a restored build style can be one that overrides the scatter layout.
// A synthetic `change` fired during the restore does not count as the user touching the
// follow checkbox, so presets keep suggesting a value until a real click.
cameraFollowTouchedByUser = false;
syncScatterLayoutAvailability();
syncInstantSnapFlipAvailability();
getPersistableControls().forEach((el) => {
  el.addEventListener('input', saveSettings);
  el.addEventListener('change', saveSettings);
});

layoutCanvasFrame();

// --- Audit autopilot -----------------------------------------------------------------
// `?audit=1&path=...&layout=grid&style=smooth&flight=straight&seed=1` loads one model,
// prepares it, runs __debugAudit and parks the result on window for an external driver.
// It takes an explicit `path` rather than a model name because loadBuiltinModel only
// resolves names under models/, while the benchmark models live in samples/, which has no
// manifest.
async function runAuditMode(params) {
  const path = params.get('path');
  if (!path) { window.__auditError = 'missing path'; document.title = 'AUDIT-FAILED'; return; }
  try {
    const seed = params.get('seed');
    if (seed !== null) { window.__auditSeed = Number(seed); setScatterSeed(Number(seed)); }
    // Assigning a value a <select> has no option for silently leaves it as the empty
    // string, and every reader then falls through to its default — so a typo in the query
    // string produced a run that looked fine and measured something else.
    const setSelect = (el, value, label) => {
      if (!value) return;
      const known = [...el.options].some((o) => o.value === value);
      if (!known) throw new Error(`unknown ${label} "${value}"; options: ${[...el.options].map((o) => o.value).join(',')}`);
      el.value = value;
    };
    // Graph mode is not a UI control, so it is validated the same way rather than assigned
    // blindly: a typo here would silently measure the default mode under another name.
    if (params.get('disasm') && disasmEl) disasmEl.checked = params.get('disasm') === '1';
    if (params.get('disasmMax')) DISASM_MAX_PARTS = Number(params.get('disasmMax'));
    // Dipakai scripts/export-blender.mjs: berapa keping terbang paralel dan kecepatan per keping (menentukan durasi total).
    if (params.get('batch') && batchSizeEl) batchSizeEl.value = params.get('batch');
    if (params.get('speed') && pieceSpeedEl) { pieceSpeedEl.value = params.get('speed'); perPartDuration = parseFloat(pieceSpeedEl.value); }
    if (params.get('noClip') && noClipEl) noClipEl.checked = params.get('noClip') === '1';
    if (params.get('avoidClip') && batchAvoidClipEl) batchAvoidClipEl.checked = params.get('avoidClip') === '1';
    if (params.get('presnap')) presnapEnabled = params.get('presnap') === '1';
    if (params.get('seat')) SEATING_EXEMPT_FROM = Number(params.get('seat'));
    if (params.get('axialLock')) axialInsertionLock = params.get('axialLock') === '1';
    if (params.get('access')) accessOrderingEnabled = params.get('access') === '1';
    if (params.get('verify')) contactVerifyEnabled = params.get('verify') === '1';
    if (params.get('shaftsOnly')) repairShaftsOnly = params.get('shaftsOnly') === '1';
    if (params.get('detour')) detourEnabled = params.get('detour') === '1';
    if (params.get('continuity')) continuityEnabled = params.get('continuity') === '1';
    if (params.get('continuityEpsFactor')) CONTINUITY_EPS_FACTOR = Number(params.get('continuityEpsFactor'));
    if (params.get('camPosCluster')) CAMERA_POSITION_CLUSTER_FACTOR = Number(params.get('camPosCluster'));
    if (params.get('camPosMaxHold')) CAMERA_POSITION_MAX_HOLD_SECONDS = Number(params.get('camPosMaxHold'));
    if (params.get('camOrbitCluster')) CAMERA_ORBIT_CLUSTER_FACTOR = Number(params.get('camOrbitCluster'));
    if (params.get('camOrbitMaxHold')) CAMERA_ORBIT_MAX_HOLD_SECONDS = Number(params.get('camOrbitMaxHold'));
    if (params.get('slab')) turntableSlabEnabled = params.get('slab') === '1';
    if (params.get('angle')) turntableOblique = params.get('angle') === 'oblique';
    if (params.get('innerFirst')) innerFirstEnabled = params.get('innerFirst') === '1';
    if (params.get('innerShell')) INNER_FIRST_SHELL_WIDTH = Number(params.get('innerShell'));
    if (params.get('exactVerify')) exactVerifyEnabled = params.get('exactVerify') === '1';
    const axisMode = params.get('axisMode');
    if (axisMode) {
      if (CONNECTION_AXIS_MODES.indexOf(axisMode) === -1) throw new Error(`unknown axisMode "${axisMode}"`);
      connectionAxisMode = axisMode;
    }
    const proxy = params.get('proxy');
    if (proxy) {
      if (COLLISION_PROXY_SHAPES.indexOf(proxy) === -1) throw new Error(`unknown proxy "${proxy}"`);
      collisionProxyShape = proxy;
    }
    const clearance = params.get('clearance');
    if (clearance !== null) {
      const value = Number(clearance);
      if (!Number.isFinite(value) || value < 0) throw new Error(`bad clearance "${clearance}"`);
      collisionClearanceLdu = value;
    }
    const graph = params.get('graph');
    if (graph) {
      if (CONNECTOR_GRAPH_MODES.indexOf(graph) === -1) {
        throw new Error(`unknown graph mode "${graph}"; expected ${CONNECTOR_GRAPH_MODES.join(',')}`);
      }
      connectorGraphMode = graph;
    }
    setSelect(scatterLayoutEl, params.get('layout'), 'layout');
    setSelect(buildStyleEl, params.get('style'), 'style');
    setSelect(flightStyleEl, params.get('flight'), 'flight');
    setSelect(buildDirectionEl, params.get('direction'), 'direction');
    [buildStyleEl, scatterLayoutEl, flightStyleEl].forEach((el) => el.dispatchEvent(new Event('change', { bubbles: true })));

    const res = await fetch(path);
    if (!res.ok) throw new Error(`fetch ${path}: ${res.status}`);
    // Studio .io adalah arsip zip: dibaca lewat pembaca yang sama dengan unggahan manual, bukan res.text().
    const text = /\.io$/i.test(path)
      ? await readModelText(new File([await res.blob()], path.split('/').pop()))
      : await res.text();
    loadLDrawText(text, path.split('/').pop(), path.split('/').pop(), { skipPreview: true });

    // loadLDrawText finishes inside the loader's callback, which then prepares the
    // assembly; poll for that rather than threading a promise through every caller.
    const deadline = performance.now() + 180000;
    while (performance.now() < deadline) {
      if (explodeParts.length && !preparingNow && (assemblyPhase === 'ready' || assemblyPhase === 'done')) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!explodeParts.length) throw new Error('model never prepared');

    // Wait for the connector profiles and the re-prepare they trigger. Auditing before they
    // land measures the box-only ordering no matter which graph mode was asked for.
    if (connectorWarmPromise) await connectorWarmPromise;
    if (!explodeParts.length) throw new Error('model lost during connector warm-up');
    // Same reasoning for exact verification: the library load races the first prepare, so an
    // audit that does not wait for it would measure proxy-only behaviour regardless of
    // exactVerify=1 being requested. Re-prepare once more explicitly, since the library may
    // have finished loading only just now, after the connector re-prepare above already ran.
    if (exactVerifyEnabled) {
      await ensureMeshBVHLoaded();
      if (model && assemblyPhase !== 'playing') {
        prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
      }
      if (!explodeParts.length) throw new Error('model lost during exact-verify warm-up');
    }
    // Escape hatch for debugging the harness itself: stop after the model is prepared so
    // __debugAudit can be driven by hand, one phase at a time.
    if (params.get('prepareOnly')) { document.title = 'AUDIT-PREPARED'; return; }

    // Prepare ulang (profil konektor, dsb.) bisa mulai setelah penantian di atas; ukur hanya setelah benar-benar tenang.
    for (let k = 0; k < 600 && (preparingNow || !explodeState || !explodeParts.length); k++) await new Promise((r) => setTimeout(r, 100));
    window.__auditResult = await window.__debugAudit({
      partLimit: params.get('partLimit') ? Number(params.get('partLimit')) : 120,
      label: `${path}|${scatterLayoutEl.value}|${buildStyleEl.value}|${flightStyleEl.value}`,
    });
    document.title = 'AUDIT-DONE';
  } catch (err) {
    window.__auditError = String((err && err.stack) || err);
    document.title = 'AUDIT-FAILED';
  }
}

const auditParams = new URLSearchParams(location.search);
if (auditParams.get('audit')) {
  runAuditMode(auditParams);
} else {
  restoreLastModel();
}

// --- TEMP TEST HOOK (read-only introspection for automated verification; no behavior change) ---
// Untuk pengujian: keadaan rak (jenis tiap sel, penanda jumlah yang tampil) dan hitungan independen dari daftar keping.
window.__rackInfo = () => {
  if (!rack.active) return null;
  const elapsed = explodeState ? explodeState.elapsed : 0;
  const expected = new Map();   // jenis -> keping yang belum mulai ditarik
  explodeParts.forEach((e) => { const k = rackKeyOf(e.part); if (e.delay > elapsed) expected.set(k, (expected.get(k) || 0) + 1); });
  return {
    elapsed,
    parts: explodeParts.length,
    types: rack.plan.total.size,
    sumTotals: [...rack.plan.total.values()].reduce((a, b) => a + b, 0),
    cells: rack.cells.map((c) => ({ key: c.shown, badge: c.badgeCount, expected: c.shown ? (expected.get(c.shown) || 0) : 0 })),
  };
};

window.__debug = {
  get preparing() { return preparingNow; },
  get batchGroups() { return lastBatchGroups; },
  isHingePart, isWheelPart, get catalogSize() { return PARTS_CATALOG.length; },
  scene, camera, controls, renderer, THREE, ground, groundMat,
  get model() { return model; },
  get assemblyPhase() { return assemblyPhase; },
  get explodeParts() { return explodeParts; },
  get driveWheels() { return driveWheels; },
  prepare() { if (model) prepareAssembly(model, currentAssemblyScope); },
  get dirLight() { return dirLight; },
  get ground() { return ground; },
  get connectionAxisByPair() { return connectionAxisByPair; },
  get driveKeys() { return [...driveKeys]; },
  get driveState() { return { ...driveState }; },

  get explodeState() { return explodeState; },
  get modelMaxDim() { return modelMaxDim; },
  selectCandidateParts: (prompt) => selectCandidateParts(prompt),
  snapPlanToGrid: (plan) => snapPlanToGrid(plan),
  get aiColorTable() { return AI_COLOR_TABLE; },
  get scheduledViewDir() { return scheduledViewDir.clone(); },
  get followViewDir() { return followViewDir.clone(); },
  get perPartDuration() { return perPartDuration; },
  get sequentialOverlap() { return sequentialOverlap; },
  get musicSourceNode() { return musicSourceNode; },
  get musicGain() { return musicGain; },
  get pendingImport() { return pendingImport; },
};

// --- Render loop ---
// The assembly timeline is deterministic: given `explodeState.elapsed`, every part's
// position/quaternion is fully determined by its (fromPos, toPos, fromQuat, toQuat,
// delay, duration) — there is no hidden state. Live preview advances that elapsed time
// by real wall-clock delta (via requestAnimationFrame) so it feels responsive to watch.
// Recording drives that same timeline from its own fixed-interval capture timer rather
// than from rAF, and the preview shown *during* recording is pixel- and timing-identical
// to what ends up in the file, because it's the very same render call.
//
// It does NOT, however, isolate the recording from browser hiccups. This comment used to
// claim a FIXED virtual step per captured frame, which would have done exactly that — but
// a fixed step makes the picture fall behind real-time audio whenever a callback is late,
// so startRecording now advances by real elapsed time instead (see the note there). The
// consequence is the honest one: a late capture tick advances the animation further, so
// wall-clock jitter does reach the recorded motion. __debugCaptureCadence() reports how
// even the capture actually was; this has not been measured on GPU-backed hardware, only
// under headless software rendering, where the numbers describe the encoder, not the app.
const clock = new THREE.Clock();
const followWorldPos = new THREE.Vector3();
const followFocusTarget = new THREE.Vector3();
const followStep = new THREE.Vector3();
const followViewDir = new THREE.Vector3(1, 0.7, 1).normalize();
const viewDirTarget = new THREE.Vector3();
const scheduledViewDir = new THREE.Vector3();
// Radians per second the follow camera may swing around the model, before the camera
// responsiveness slider scales it. Slow enough that it reads as walking around the build
// rather than cutting to a new angle: about a quarter turn every four seconds at 1.0.
const FOLLOW_TURN_RATE = 0.4;
// Minimum share of the view direction that must point upward, so the camera keeps looking
// slightly down at the build instead of drifting to a flat, hard-to-read side-on angle.
const FOLLOW_MIN_ELEVATION = 0.35;
// The angle nothing is allowed below, checkbox or not. Well under the 0.35 the checkbox asks
// for, so ticking it off still visibly lowers the camera — it just stops short of the ground.
const FOLLOW_MIN_ELEVATION_HARD = 0.12;
const followCenterWorld = new THREE.Vector3();
const followSmoothed = new THREE.Vector3();
let followSmoothedInit = false;
const frameBuiltBox = new THREE.Box3();
const _frameSize = new THREE.Vector3();
let frameDist = null;   // jarak kamera mode closeup rakitan (dihaluskan)
let followNear = 0.1;
let followCloseDistance = 50;

// --- Camera schedule: WHERE the follow camera looks next is planned ahead of time, the same
// way each part's own flight path is planned ahead of time, rather than decided live frame by
// frame. The reactive version (aim at whichever part has already started moving) was tried
// with a "look at the next part instead of the current one" tweak and barely changed anything
// measured (48.4 -> 48.3 LDU average aim distance) — because the real limit was never WHEN the
// camera started moving, it was the turn-rate/pan-speed cap it moved at relative to how little
// real time a single part's flight (0.6s by default) gives it to get there. Leading the target
// by one part bought at most one part's worth of extra time, which is not enough for a large
// move regardless. This instead paces the move across the ENTIRE gap until the piece that needs
// it, however long that turns out to be, and finishes it with room to spare rather than at the
// last possible instant — closer to a camera operator who has rehearsed the shot than one
// chasing the model live.
//
// Consecutive install points are grouped into "stops" first (*_CLUSTER_FACTOR): without this,
// a long run of neighbouring bricks (laying down a row of plates, say) would make the schedule
// treat every single one as a destination to travel to. A stop's own position is the centroid
// of every part folded into it, so the camera settles somewhere that reads as "this area", not
// literally on top of whichever brick happened to start the group.
//
// TWO separate schedules are built from the same part list, not one — position and orbit
// direction turned out to want opposite answers to "how tightly should this cluster?". Tight
// clustering (small radius, short max hold) makes the camera visibly track the SPECIFIC part
// just placed, which is what "the camera follows the part" actually means; but it also means
// the look-AT-direction recalculates for every part, and real build orders routinely zig-zag
// between two sides of a model for a few parts at a time (four symmetric limbs built in
// something other than strict left-right-left-right order, say) — each zig and zag is a real,
// non-noise swing, not a bug, and chasing every one of them with the camera's ORBIT is what
// read as nauseating back-and-forth. Measured swapping a 94-part model between the two extremes
// (tight: 0.08x modelMaxDim / 1.2s vs. loose: 0.35x / 4.5s): total orbit swing over one build
// dropped from 454 degrees to 396 by loosening, while loosening the POSITION side the same way
// left the camera visibly sitting still through several consecutive part placements — the
// specific complaint this whole schedule exists to fix. Splitting the two, position stays
// tight so it still visibly moves to each new piece, orbit stays loose so it does not swing
// with it.
let CAMERA_POSITION_CLUSTER_FACTOR = 0.06; // x modelMaxDim
let CAMERA_POSITION_MAX_HOLD_SECONDS = 1.0;
// Found on a 57-part model where the first orbit stop ran from the very first part to 13 of
// the build's 25 seconds before the camera so much as turned — a model with one large,
// physically compact region (a wagon's whole chassis, wheels and all, built before anything
// taller goes on top) folds a huge share of the build into one stop otherwise. An absolute
// duration rather than a part count for both: it is a shot-pacing judgement (how long a static
// shot, or a fixed side, can hold before it needs to breathe), which should not change just
// because the piece-speed slider does.
let CAMERA_ORBIT_CLUSTER_FACTOR = 0.35; // x modelMaxDim
let CAMERA_ORBIT_MAX_HOLD_SECONDS = 4.5;
// A move finishes at this fraction of the way through the time it has available, then holds —
// so the camera is already framed and still for a beat before the next piece actually starts
// arriving there, instead of sliding into place at the exact instant the piece appears.
const CAMERA_WAYPOINT_SETTLE_FRACTION = 0.85;
// Used only when a part never went through approach-axis computation (e.g. Rain, which drops
// parts straight down without a search) and so has no e.approachWorld to read a real answer
// from — biased toward "mostly vertical", matching what every stop looked like before this
// existed.
const CAMERA_WAYPOINT_DEFAULT_VERTICALNESS = 0.7;
let cameraPositionWaypoints = [];
let cameraOrbitWaypoints = [];
let cameraPositionCursor = 0;
let cameraOrbitCursor = 0;
// Runtime counterpart to each waypoint's own build-time sweepProgress (see buildWaypointSchedule)
// — that clamp guarantees every STOP's own direction is a valid ratchet step, but slerping
// between two such stops does not itself guarantee the interpolated PATH between them stays
// non-regressing too: a rotation arc between two "good" endpoints can still dip back through an
// earlier side for a moment mid-transition. This tracks the same ratchet against whatever
// evaluateOrbitSchedule actually hands back, every frame, so what the camera ends up using can
// never regress even mid-transition, not only at the stops themselves.
let orbitSweepProgressMax = -Infinity;
const cameraWaypointDirScratch = new THREE.Vector3();

// Builds one schedule (an array of stops with .time/.focus/.viewDir) at the given clustering
// tightness. Called twice per prepare, once per schedule above — see the comment there for why
// there are two instead of one.
function buildWaypointSchedule(clusterFactor, maxHoldSeconds, sweepMonotonic) {
  if (!explodeParts.length) return [];
  const sorted = [...explodeParts].sort((a, b) => a.delay - b.delay);
  const clusterRadius = Math.max(modelMaxDim * clusterFactor, 1e-3);
  const waypoints = [];
  let group = null;
  sorted.forEach((e) => {
    const focus = getRestWorldAABB(e.part).getCenter(new THREE.Vector3());
    const fits = group
      && focus.distanceTo(group.anchor) <= clusterRadius
      && (e.delay - group.time) <= maxHoldSeconds;
    // 0 = comes in level from the side, 1 = drops straight down from above — read from the
    // same world-space approach axis the collision search already settled on for this part,
    // not re-derived here.
    const vertical = e.approachWorld ? Math.abs(e.approachWorld.y) : CAMERA_WAYPOINT_DEFAULT_VERTICALNESS;
    if (fits) {
      group.sum.add(focus);
      group.count++;
      group.verticalSum += vertical;
    } else {
      if (group) waypoints.push(group);
      group = { time: e.delay, anchor: focus, sum: focus.clone(), count: 1, verticalSum: vertical };
    }
  });
  if (group) waypoints.push(group);

  // A view direction per stop, fixed once from that stop's OWN centroid — not recomputed every
  // frame from a moving, interpolated position. Recomputing it live is what previously let the
  // camera's orbit angle swing past its target and back: a build that happens to pass close to
  // the assembly's own centre partway through makes "focus point minus centre" nearly zero
  // right there, so its DIRECTION is dominated by noise for a moment, and a live recompute
  // chased that noise before the next stop pulled it back. Deriving it once per stop from that
  // stop's already-averaged centroid, and only ever interpolating BETWEEN two fixed,
  // already-sane directions afterwards (evaluateWaypointSchedule), cannot reproduce that
  // failure: there is no live vector for build geometry to make momentarily unstable.
  //
  // Azimuth (which SIDE the camera is on) and elevation (how far down it looks) are unstable
  // for different reasons and are stabilised separately. A stop can sit almost directly above
  // or below the centre — nowhere near the centre in 3D, tall parts sit well clear of it — and
  // still have almost no HORIZONTAL offset, which is all azimuth is actually computed from
  // (atan2 of the horizontal components): guarding only the full 3D distance missed exactly
  // this, and a real build that spent a few stops going nearly straight up still swung wildly
  // from side to side while doing it.
  // Seeded from the camera's own current side (already normalised) rather than an arbitrary
  // fixed axis, so a first stop that happens to be horizontally unstable inherits whichever
  // side the camera actually starts on instead of snapping to some unrelated default.
  const startHorizLen = Math.hypot(followViewDir.x, followViewDir.z);
  let prevAzimuthX = startHorizLen > 1e-6 ? followViewDir.x / startHorizLen : 1;
  let prevAzimuthZ = startHorizLen > 1e-6 ? followViewDir.z / startHorizLen : 0;
  // "Arah rakit" turned out to only ever steer the physical build order at two moments (the
  // very first piece, and the first piece of a fresh disconnected region — continuity governs
  // everything else, see CONTINUITY_EPS_FACTOR above), so a build order that nominally sweeps
  // front-to-back can still legitimately dip back toward the front for a few pieces at a time.
  // The camera's ORBIT is not required to reproduce every one of those dips: it only has to
  // show the correct spot (the position schedule still does that precisely), not swing its own
  // vantage back past a side it has already swept through. So the sweep-axis component of the
  // orbit direction is a ratchet — allowed to keep advancing in the chosen direction, never
  // allowed to regress — while the perpendicular axis and elevation are untouched and still
  // follow each stop's real position.
  const sweepDirection = sweepMonotonic ? (BUILD_DIRECTIONS[buildDirectionEl.value] || BUILD_DIRECTIONS.auto) : null;
  let sweepProgressMax = -Infinity;
  waypoints.forEach((g) => {
    g.focus = g.sum.divideScalar(g.count);
    const verticalness = g.verticalSum / g.count;
    cameraWaypointDirScratch.copy(g.focus).sub(followCenterWorld);
    if (sweepDirection) {
      const isX = sweepDirection.axis === 'x';
      const sweepComp = isX ? cameraWaypointDirScratch.x : cameraWaypointDirScratch.z;
      const progress = sweepDirection.sign * sweepComp;
      if (progress > sweepProgressMax) {
        sweepProgressMax = progress;
      } else {
        const clamped = sweepProgressMax * sweepDirection.sign;
        if (isX) cameraWaypointDirScratch.x = clamped; else cameraWaypointDirScratch.z = clamped;
      }
    }
    const fullLen = cameraWaypointDirScratch.length();
    const horizLen = Math.hypot(cameraWaypointDirScratch.x, cameraWaypointDirScratch.z);
    // Below this, horizontal position is close enough to the vertical axis through the
    // centre that its direction is noise, not signal — scaled to the model so it means the
    // same thing on a tiny model as a huge one.
    const horizStable = horizLen > Math.max(modelMaxDim * 0.05, 1e-3);
    let azX;
    let azZ;
    if (horizStable) {
      azX = cameraWaypointDirScratch.x / horizLen;
      azZ = cameraWaypointDirScratch.z / horizLen;
    } else {
      azX = prevAzimuthX;
      azZ = prevAzimuthZ;
    }
    prevAzimuthX = azX;
    prevAzimuthZ = azZ;
    // Debug-only: the sweep ratchet's value after this stop, so a probe can confirm it never
    // decreases without having to reverse-engineer it out of the final normalised viewDir.
    if (sweepDirection) g.sweepProgress = sweepProgressMax;

    // How far down a stop is allowed to look is part of the plan too, not a constant applied
    // everywhere: a stop whose parts mostly arrive from ABOVE (stacking) still wants the
    // elevated angle that lets you watch them land, but one whose parts arrive mostly from the
    // SIDE reads better near eye level — forcing the same floor on both is what made a part
    // going in sideways still get watched from overhead.
    let floor = FOLLOW_MIN_ELEVATION_HARD;
    if (lockGroundOrbitEl.checked) floor = Math.max(floor, FOLLOW_MIN_ELEVATION * verticalness);
    const rawElevation = fullLen > 1e-6 ? cameraWaypointDirScratch.y / fullLen : floor;
    const elevation = Math.min(Math.max(rawElevation, floor), 0.999);
    const horizScale = Math.sqrt(Math.max(0, 1 - elevation * elevation));
    g.viewDir = new THREE.Vector3(azX * horizScale, elevation, azZ * horizScale).normalize();
  });
  return waypoints;
}

// --- Jeda per "shot": rakitan BERHENTI saat kamera pindah ke bagian lain model.
//
// Sebelumnya kamera menggeser pandangannya perlahan sepanjang seluruh bagian sebelumnya sambil
// keping terus berdatangan, jadi bagian yang dirakit sering sudah berganti sebelum kamera
// sampai: terlihat "goyang tanpa arah". Sekarang urutannya tegas, seperti operator kamera:
//   1. keping terakhir di shot lama mendarat (kamera diam),
//   2. kamera pindah ke shot baru (tidak ada keping bergerak),
//   3. kamera diam steady sebentar,
//   4. baru keping pertama di shot baru mulai terbang.
// Jeda disisipkan sebagai celah pada delay keping (bukan dengan membekukan jam), sehingga
// rekaman, preview, dan __debugPoseAt tetap deterministik dan sama persis.
const CAMERA_SHOT_TURN_RAD = 0.35;          // ~20 derajat: di bawah ini bukan pindah shot
const CAMERA_SHOT_MOVE_DIST_FACTOR = 0.3;   // x modelMaxDim
const CAMERA_TURNTABLE_TURN_RAD = 1.0;      // ~57 derajat: putaran meja putar yang lebih kecil dari ini diabaikan
const CAMERA_SHOT_BEAT_BEFORE = 0.15;       // detik diam setelah keping terakhir mendarat
const CAMERA_SHOT_BEAT_AFTER = 0.45;        // detik kamera steady sebelum keping pertama terbang
let cameraGateWindows = [];

// --- Mode meja putar (stop motion): KAMERA TIDAK PERNAH BERGERAK; modelnya yang diputar pada
// sumbu tegak lewat titik tengahnya supaya sisi yang sedang dirakit menghadap kamera. Seperti
// stop motion dengan satu kamera dan piringan putar: penonton tahu sisi mana yang akan
// dikerjakan dari piringan yang berputar, dan rakitan berhenti selama piringan berputar
// (jendela jeda yang sama dengan mode kamera). Sudut putar murni fungsi dari waktu rakit, jadi
// rekaman dan preview tetap identik dan loncat waktu (stop / ulang) tidak menyisakan keadaan.
let turntableCamAz = 0;        // azimut kamera terhadap titik tengah, diambil saat play
let turntableMoves = [];       // [{moveStart, moveEnd, az}] urut waktu
const TURNTABLE_MIN_HOLD_SECONDS = 8;   // detik rakit di satu sisi sebelum boleh pindah lagi
let turntableStartAz = null;   // sisi yang menghadap kamera sejak detik 0 (shot pertama), tanpa putaran awal
let turntableBase = null;      // transformasi model sebelum diputar: { pos, quat }
const turntableQuat = new THREE.Quaternion();
const TURNTABLE_UP = new THREE.Vector3(0, 1, 0);

function isFrameMode() { return cameraFollowEl.checked && cameraFollowModeEl.value === 'frame'; }
function isTurntableMode() { return cameraFollowEl.checked && cameraFollowModeEl.value === 'turntable'; }
function wrapPi(a) {
  a = (a + Math.PI) % (2 * Math.PI);
  if (a < 0) a += 2 * Math.PI;
  return a - Math.PI;
}
function azimuthOf(v) { return Math.atan2(v.x, v.z); }

// Kamera dipasang SEKALI, di jarak yang cukup untuk seluruh lingkaran putar model: model
// diputar pada sumbu tegak lewat titik tengahnya, jadi bagian terpanjangnya menyapu lingkaran
// berjari-jari R. Kalau kamera lebih dekat dari itu, ujung model mendekati/menembus kamera
// setiap kali berputar - kesan "terlalu dekat". Arah pandang (sisi dan elevasi) dipertahankan
// dari kamera sekarang; "Jarak zoom follow" (1.2 = pas) menambah/mengurangi jaraknya.
function frameTurntableCamera() {
  const box = new THREE.Box3();
  explodeParts.forEach((e) => { box.union(getRestWorldAABB(e.part)); });
  if (box.isEmpty()) return;
  let radiusH = 0;
  for (let i = 0; i < 8; i++) {
    const cx = (i & 1) ? box.max.x : box.min.x;
    const cz = (i & 4) ? box.max.z : box.min.z;
    radiusH = Math.max(radiusH, Math.hypot(cx - followCenterWorld.x, cz - followCenterWorld.z));
  }
  const halfH = (box.max.y - box.min.y) / 2;
  const radius = Math.hypot(radiusH, halfH);
  const vHalf = THREE.MathUtils.degToRad(camera.fov) / 2;
  const hHalf = Math.atan(Math.tan(vHalf) * camera.aspect);
  const fit = radius / Math.sin(Math.min(vHalf, hHalf)) * 1.08;
  const distance = fit * (parseFloat(followZoomEl.value) / 1.2);
  const dir = camera.position.clone().sub(controls.target);
  if (dir.lengthSq() < 1e-6) dir.set(1, 0.7, 1);
  dir.normalize();
  // Sumbu putar harus tepat di tengah layar; tinggi target di tengah tinggi model.
  controls.target.set(followCenterWorld.x, (box.max.y + box.min.y) / 2, followCenterWorld.z);
  camera.position.copy(controls.target).addScaledVector(dir, distance);
  camera.near = Math.max(0.01, distance * 0.005);
  camera.updateProjectionMatrix();
  controls.update();
}

function resetTurntable() {
  // Hanya untuk model yang sama: model baru yang dimuat tidak boleh kena pose model lama.
  if (!turntableBase || !model || turntableBase.obj !== model) return;
  model.position.copy(turntableBase.pos);
  model.quaternion.copy(turntableBase.quat);
  model.updateMatrixWorld(true);
}
function captureTurntableBase() {
  turntableBase = model ? { obj: model, pos: model.position.clone(), quat: model.quaternion.clone() } : null;
}
// Sisi (azimut) yang harus menghadap kamera pada waktu `elapsed`.
function evaluateTurntableAz(elapsed) {
  // Putar SELALU ke satu arah: model diputar sehingga tampak kamera bergerak dari kanan ke kiri (searah jarum jam bila dilihat
  // dari atas). Dulu tiap perpindahan memilih jalan terpendek ke sisi tujuan, jadi arahnya bolak-balik mengikuti sisi yang
  // sedang dirakit (135, 180, 135, 180, 225 derajat...). Besar tiap putaran tetap sudut terpendeknya; hanya arahnya yang dikunci.
  // `logical` = sisi yang dituju terakhir (untuk menghitung besar putaran), `shown` = sudut tampil kumulatif.
  let logical = turntableStartAz !== null ? turntableStartAz : turntableCamAz;
  let shown = logical;
  for (let i = 0; i < turntableMoves.length; i++) {
    const m = turntableMoves[i];
    if (elapsed <= m.moveStart) return shown;
    const target = shown - Math.abs(wrapPi(m.az - logical));
    if (elapsed < m.moveEnd) {
      const f = (elapsed - m.moveStart) / (m.moveEnd - m.moveStart);
      return shown + (target - shown) * (f * f * (3 - 2 * f));
    }
    shown = target;
    logical = m.az;
  }
  return shown;
}
window.__turntableAz = (t) => evaluateTurntableAz(t);   // uji
function applyTurntable(az) {
  if (!model || !turntableBase) return;
  // Sisi dengan azimut `az` diputar ke azimut kamera. Putaran +Y sebesar d menambah azimut
  // (atan2(x, z)) sebesar d, jadi d = azimut kamera - az.
  turntableQuat.setFromAxisAngle(TURNTABLE_UP, turntableCamAz - az);
  model.quaternion.copy(turntableQuat).multiply(turntableBase.quat);
  model.position.copy(turntableBase.pos).sub(followCenterWorld).applyQuaternion(turntableQuat).add(followCenterWorld);
  model.updateMatrixWorld(true);
}

function partDurationOf(e) { return perPartDuration * (e.durationScale || 1); }

// Mengembalikan delay ke nilai sebelum celah disisipkan. Aman dipanggil berulang: hanya
// menyentuh keping yang delay-nya memang masih hasil celah (bukan yang sudah dihitung ulang
// oleh pengatur kecepatan / durasi target).
function clearCameraGaps() {
  explodeParts.forEach((e) => {
    if (e.gateApplied !== undefined && e.delay === e.gateApplied) e.delay -= e.gateShift;
    e.gateApplied = undefined;
    e.gateShift = 0;
  });
  cameraGateWindows = [];
}

function isCameraGateActive(elapsed) {
  for (let i = 0; i < cameraGateWindows.length; i++) {
    const w = cameraGateWindows[i];
    if (elapsed >= w.start && elapsed <= w.end) return true;
  }
  return false;
}

function buildCameraWaypoints() {
  clearCameraGaps();
  // 1. Shot = kelompok longgar (orbit). Pindah shot besar -> perlu jeda.
  const shots = buildWaypointSchedule(CAMERA_ORBIT_CLUSTER_FACTOR, CAMERA_ORBIT_MAX_HOLD_SECONDS, false);
  const boundaries = [];
  const turntable = isTurntableMode();
  // Meja putar: yang dibandingkan hanya SISI (azimut) tempat rakitan berada, dan dibandingkan
  // dengan sisi terakhir yang benar-benar ditampilkan, bukan dengan shot sebelumnya - kalau
  // tidak, banyak pergeseran kecil menumpuk jadi putaran besar tanpa pernah melewati ambang.
  // Mulai dari sisi yang sedang menghadap kamera, jadi shot pertama pun berputar lewat jeda
  // (tidak ada lompatan mendadak saat Mulai).
  let shownAz = turntable ? turntableCamAz : 0;
  turntableStartAz = turntable ? turntableCamAz : null;
  // Sisi yang ditampilkan hanya ditentukan oleh posisi sepanjang ARAH RAKIT (belakang atau
  // depan), bukan oleh azimut keping: dengan azimut, keping kiri dan kanan di irisan yang sama
  // memutar model 180 derajat bolak-balik. Di dekat tengah model (belum jelas belakang atau
  // depan) sisi sebelumnya dipertahankan.
  let sweep = null;
  if (turntable) {
    sweep = resolveTurntableSweep(explodeParts.map((e) => e.part));
    let lo = Infinity; let hi = -Infinity;
    const v = new THREE.Vector3();
    explodeParts.forEach((e) => {
      getRestWorldPosition(e.part, v);
      const c = sweep.axis === 'x' ? v.x : v.z;
      lo = Math.min(lo, c); hi = Math.max(hi, c);
    });
    sweep.mid = (lo + hi) / 2;
    sweep.half = Math.max((hi - lo) / 2, 1e-3);
  }
  const turntableShotAz = (focus) => {
    const c = (sweep.axis === 'x' ? focus.x : focus.z) - sweep.mid;
    const sgn = c > 0 ? 1 : -1;
    const aPos = sweep.axis === 'x' ? Math.atan2(1, 0) : Math.atan2(0, 1);
    if (turntableOblique) {
      // Serong: ujung dilihat 45 derajat dari samping, bagian tengah dari samping penuh, dan
      // semuanya di SISI YANG SAMA (depan-kiri, kiri, belakang-kiri), jadi total putaran
      // hanya 90 derajat dan satu sisi model tampil jelas sepanjang rakitan.
      if (Math.abs(c) < sweep.half * 0.34) return aPos + Math.PI / 2;
      return sgn > 0 ? aPos + TURNTABLE_OBLIQUE_RAD : aPos + Math.PI - TURNTABLE_OBLIQUE_RAD;
    }
    if (Math.abs(c) < sweep.half * 0.2) return shownAz;
    return sgn > 0 ? aPos : aPos + Math.PI;
  };
  let lastTurntableTime = 0;
  const turnThreshold = turntableOblique ? CAMERA_TURNTABLE_TURN_RAD * 0.5 : CAMERA_TURNTABLE_TURN_RAD;
  for (let k = turntable ? 0 : 1; k < (isFrameMode() ? 0 : shots.length); k++) {
    const cur = shots[k];
    let angle;
    let dist = 0;
    if (turntable && k === 0) {
      // Shot pertama TIDAK diputar lewat jeda: model langsung menghadap sisi pertama sejak Play dan keping pertama mulai di detik 0.
      // Dulu putaran awal ini membuat tampilan berputar ±2 detik dulu sebelum perakitan dimulai.
      turntableStartAz = turntableShotAz(cur.focus);
      shownAz = turntableStartAz;
      continue;
    }
    if (turntable) {
      // Bertahan di satu sisi minimal TURNTABLE_MIN_HOLD detik rakit: sisi shot berayun cepat di awal (bagian bawah tersebar di
      // kedua ujung), dan tiap ayunan jadi putaran + jeda yang terasa seperti efek berputar yang tidak diminta.
      if (cur.time - lastTurntableTime < TURNTABLE_MIN_HOLD_SECONDS) continue;
      angle = Math.abs(wrapPi(turntableShotAz(cur.focus) - shownAz));
      if (angle < turnThreshold) continue;
    } else {
      const prev = shots[k - 1];
      angle = prev.viewDir.angleTo(cur.viewDir);
      dist = prev.focus.distanceTo(cur.focus);
      if (angle < CAMERA_SHOT_TURN_RAD && dist < modelMaxDim * CAMERA_SHOT_MOVE_DIST_FACTOR) continue;
    }
    let landEnd = k === 0 ? 0 : -Infinity;
    explodeParts.forEach((e) => {
      if (e.delay < cur.time - 1e-9) landEnd = Math.max(landEnd, e.delay + partDurationOf(e));
    });
    const travel = turntable
      ? THREE.MathUtils.clamp(0.8 + angle * 0.7, 0.8, 3.0)
      : THREE.MathUtils.clamp(0.9 + angle * 0.8 + (dist / Math.max(modelMaxDim, 1e-3)) * 1.2, 1.0, 3.2);
    const need = CAMERA_SHOT_BEAT_BEFORE + travel + CAMERA_SHOT_BEAT_AFTER;
    const gap = Math.max(0, need - (cur.time - landEnd));
    const az = turntable ? turntableShotAz(cur.focus) : 0;
    if (turntable) { shownAz = az; lastTurntableTime = cur.time; }
    boundaries.push({ time: cur.time, gap, travel, az });
  }
  turntableMoves = [];
  // 2. Sisipkan celah: semua keping dari batas shot ke belakang digeser.
  if (boundaries.length) {
    explodeParts.forEach((e) => {
      let shift = 0;
      for (let i = 0; i < boundaries.length; i++) if (boundaries[i].time <= e.delay + 1e-9) shift += boundaries[i].gap;
      e.gateShift = shift;
      e.delay += shift;
      e.gateApplied = e.delay;
    });
    let cumulative = 0;
    boundaries.forEach((b) => { cumulative += b.gap; b.shifted = b.time + cumulative; });
  }
  // 3. Jadwal akhir dari delay yang sudah bergeser. Orbit tanpa ratchet "arah rakit": saat
  // bagian depan dirakit kamera memang harus pindah ke depan, bukan menahan diri di belakang.
  cameraPositionWaypoints = buildWaypointSchedule(CAMERA_POSITION_CLUSTER_FACTOR, CAMERA_POSITION_MAX_HOLD_SECONDS, false);
  cameraOrbitWaypoints = buildWaypointSchedule(CAMERA_ORBIT_CLUSTER_FACTOR, CAMERA_ORBIT_MAX_HOLD_SECONDS, false);
  // 4. Tandai perpindahan: tahan di shot lama sampai keping terakhir mendarat, pindah, lalu diam.
  boundaries.forEach((b) => {
    let landEnd = -Infinity;
    explodeParts.forEach((e) => {
      if (e.delay < b.shifted - 1e-9) landEnd = Math.max(landEnd, e.delay + partDurationOf(e));
    });
    const moveEnd = b.shifted - CAMERA_SHOT_BEAT_AFTER;
    const moveStart = Math.max(landEnd + CAMERA_SHOT_BEAT_BEFORE, moveEnd - b.travel);
    if (!(moveStart < moveEnd)) return;
    if (turntable) turntableMoves.push({ moveStart, moveEnd, az: b.az });
    [cameraPositionWaypoints, cameraOrbitWaypoints].forEach((list) => {
      for (let i = 1; i < list.length; i++) {
        if (list[i].time >= b.shifted - 1e-6) {
          if (list[i].time - b.shifted < 1.0) { list[i].moveStart = moveStart; list[i].moveEnd = moveEnd; }
          break;
        }
      }
    });
    cameraGateWindows.push({ start: moveStart, end: b.shifted });
  });
  cameraPositionCursor = 0;
  cameraOrbitCursor = 0;
  orbitSweepProgressMax = -Infinity;
}

// Spherical interpolation between two unit view directions — a straight lerp would cut the
// corner through the sphere's interior, which both shortens the swing (reads as a sudden
// speed-up right in the middle of the pan) and, for two directions on opposite sides of the
// assembly, can dip toward looking through the model itself. `t` is assumed already eased.
function slerpDirections(out, a, b, t) {
  const cosTheta = THREE.MathUtils.clamp(a.dot(b), -1, 1);
  const theta = Math.acos(cosTheta);
  if (theta < 1e-4) return out.copy(a).lerp(b, t).normalize();
  const sinTheta = Math.sin(theta);
  const wa = Math.sin((1 - t) * theta) / sinTheta;
  const wb = Math.sin(t * theta) / sinTheta;
  return out.set(a.x * wa + b.x * wb, a.y * wa + b.y * wb, a.z * wa + b.z * wb).normalize();
}

// Where a schedule says the camera should be at `elapsed`, easing smoothly from one stop to
// the next rather than sliding at a constant rate. Returns the cursor to store back into the
// caller's own cursor variable (the index of the most recent stop reached), or null if the
// schedule is empty. Cursor only advances forward: playback only moves elapsed time forward,
// and the one caller that can jump it backward (__debugPoseAt, for the audit) is rare enough
// that re-scanning from the front on those calls only is the right trade. Both `outFocus` and
// `outViewDir` are optional, so the same function serves the position schedule (focus only)
// and the orbit schedule (direction only) without computing the half neither one wants.
function evaluateWaypointSchedule(waypoints, cursor, elapsed, outFocus, outViewDir) {
  if (!waypoints.length) return null;
  if (elapsed < waypoints[cursor].time) cursor = 0;
  while (cursor < waypoints.length - 1 && waypoints[cursor + 1].time <= elapsed) cursor++;
  const cur = waypoints[cursor];
  const next = waypoints[cursor + 1];
  const writeAt = (wp) => {
    if (outFocus) outFocus.copy(wp.focus);
    if (outViewDir) outViewDir.copy(wp.viewDir);
  };
  if (!next || elapsed <= cur.time) { writeAt(cur); return cursor; }
  if (next.moveStart !== undefined) {
    // Perpindahan shot: diam di shot lama, pindah dalam jendela tetap, lalu diam lagi.
    if (elapsed <= next.moveStart) { writeAt(cur); return cursor; }
    if (elapsed >= next.moveEnd) { writeAt(next); return cursor; }
    const f = (elapsed - next.moveStart) / (next.moveEnd - next.moveStart);
    const e2 = f * f * (3 - 2 * f);
    if (outFocus) outFocus.copy(cur.focus).lerp(next.focus, e2);
    if (outViewDir) slerpDirections(outViewDir, cur.viewDir, next.viewDir, e2);
    return cursor;
  }
  const span = Math.max(next.time - cur.time, 1e-6);
  const settleEnd = cur.time + span * CAMERA_WAYPOINT_SETTLE_FRACTION;
  if (elapsed >= settleEnd) { writeAt(next); return cursor; }
  const frac = (elapsed - cur.time) / (settleEnd - cur.time);
  const eased = frac * frac * (3 - 2 * frac);
  if (outFocus) outFocus.copy(cur.focus).lerp(next.focus, eased);
  if (outViewDir) slerpDirections(outViewDir, cur.viewDir, next.viewDir, eased);
  return cursor;
}

function evaluatePositionSchedule(elapsed, outFocus) {
  const cursor = evaluateWaypointSchedule(cameraPositionWaypoints, cameraPositionCursor, elapsed, outFocus, null);
  if (cursor === null) return false;
  cameraPositionCursor = cursor;
  return true;
}

function evaluateOrbitSchedule(elapsed, outViewDir) {
  const cursor = evaluateWaypointSchedule(cameraOrbitWaypoints, cameraOrbitCursor, elapsed, null, outViewDir);
  if (cursor === null) return false;
  cameraOrbitCursor = cursor;
  // Ratchet "arah rakit" tidak dipakai lagi di sini: ia melarang kamera kembali ke sisi yang
  // sudah dilewati, padahal kini kamera memang harus pindah ke sisi tempat keping dirakit.
  return true;
}

// Mutates orbitSweepProgressMax — stateful by design (it has to compare this frame against
// every previous one), so it belongs only on the real per-frame call above. The debug schedule
// probe deliberately does NOT go through this: it needs to answer "what does this elapsed time
// map to" as a pure query, including being called with times out of order, without disturbing
// whatever real playback might currently be partway through ratcheting.
//
// Two earlier versions of this got the geometry wrong in ways that only showed up as small,
// intermittent regressions rather than an outright break, which is why each took a dedicated
// measurement to catch:
//   1. Clamped the sweep-axis component and called .normalize() on the whole vector — which
//      does not hold the ratcheted value steady, because normalizing after changing one
//      component rescales ALL of them, so the same "clamped" numerator lands on a different
//      final z once elevation or the other horizontal axis has moved on since. Measured
//      regressing 23 times over one build even with the per-waypoint clamp already in place.
//   2. Held elevation fixed and solved for the horizontal pair directly instead — closer, but
//      still regressed 21 times, because elevation and the sweep axis are NOT independent
//      degrees of freedom on a unit vector: a near-vertical look (elevation near its max) has
//      almost no horizontal budget left at all, so a ratchet value set while looking mostly
//      level literally cannot be reproduced once some later stop looks nearly straight down —
//      something has to give, and forcing elevation to hold meant the sweep axis silently ate
//      the deficit instead, which is invisible in the numbers were fixed but not in the ratio.
// What actually removes the coupling: track progress as a FRACTION of whatever horizontal
// budget is currently available (sweep component divided by the horizontal length, range
// [-1, 1]) rather than the sweep component's raw value. That fraction means the same thing —
// "how far around toward the target side, of what elevation currently leaves to work with" —
// regardless of how much horizontal budget elevation happens to leave at any given moment, so
// reconstructing from it against THIS frame's own horizontal budget never conflicts with
// whatever elevation this stop or interpolated moment actually wants.
function applyOrbitSweepRatchet(outViewDir) {
  const sweepDirection = BUILD_DIRECTIONS[buildDirectionEl.value] || BUILD_DIRECTIONS.auto;
  const isX = sweepDirection.axis === 'x';
  const sweepComp = isX ? outViewDir.x : outViewDir.z;
  const perpComp = isX ? outViewDir.z : outViewDir.x;
  const horizScale = Math.hypot(sweepComp, perpComp);
  if (horizScale < 1e-6) return; // looking straight up/down: azimuth is undefined, nothing to ratchet
  const normalizedProgress = sweepDirection.sign * (sweepComp / horizScale);
  if (normalizedProgress > orbitSweepProgressMax) {
    orbitSweepProgressMax = normalizedProgress;
    return;
  }
  const targetSweep = orbitSweepProgressMax * sweepDirection.sign * horizScale;
  const targetPerpMag = Math.sqrt(Math.max(0, horizScale * horizScale - targetSweep * targetSweep));
  const targetPerp = Math.sign(perpComp || 1) * targetPerpMag;
  if (isX) { outViewDir.x = targetSweep; outViewDir.z = targetPerp; } else { outViewDir.z = targetSweep; outViewDir.x = targetPerp; }
}

// --- "Makeover" reveal: a scripted multi-angle sweep around the FINISHED model,
// triggered automatically the instant assembly completes. It runs through
// stepSimulation() like everything else, so it plays identically live and while
// recording (and since recording no longer auto-stops on completion, this reveal
// gets captured automatically too, for free).
// Tetap, TIDAK tergantung kecepatan rakit (pieceSpeed): reveal adalah sapuan showcase di akhir, bukan bagian dari animasi
// perakitan. Dulu berhenti di 4 sudut tetap (1,4 detik per sudut, mulai-berhenti tiap sudut) dan terasa patah-patah. Sekarang
// satu putaran penuh yang mulus seperti mode rak: kamera mengitari model 360 derajat, mulai dan berhenti perlahan, tengahnya
// lebih cepat, lalu kembali tepat ke pose awal.
const REVEAL_SPIN_DURATION = 9;   // detik, satu putaran penuh
const REVEAL_ZOOM_DURATION = 1.4;   // detik: zoom halus ke model jadi SEBELUM berputar
const REVEAL_ZOOM_FACTOR = 0.84;    // jarak kamera dikali ini (zoom ±19%)
let revealActive = false;
let revealFinished = false;
let revealElapsed = 0;
const revealCenter = new THREE.Vector3();
const revealStartTarget = new THREE.Vector3();
const revealDir = new THREE.Vector3();
const revealOffset = new THREE.Vector3();
const revealPos = new THREE.Vector3();
const REVEAL_UP = new THREE.Vector3(0, 1, 0);
let revealDist0 = 1;
window.__isRevealFinished = () => revealFinished;

function startRevealSequence() {
  if (!revealEnabledEl.checked || !model) return;
  revealActive = true;
  revealFinished = false;
  revealElapsed = 0;
  // Tahap 1: zoom halus sambil menggeser fokus ke tengah model jadi. Tahap 2: berputar 360 derajat pada jarak yang sudah
  // di-zoom, lalu berhenti di sana. Arah dan jarak awal dipertahankan dari saat merakit, jadi tidak ada lompatan.
  new THREE.Box3().setFromObject(model).getCenter(revealCenter);
  revealStartTarget.copy(controls.target);
  revealDir.copy(camera.position).sub(controls.target);
  revealDist0 = Math.max(revealDir.length(), modelMaxDim * 0.15);
  revealDir.normalize();
}

function stepReveal(dt) {
  if (!revealActive) return;
  revealElapsed += dt;
  if (revealElapsed < REVEAL_ZOOM_DURATION) {
    const u = revealElapsed / REVEAL_ZOOM_DURATION;
    const e = -(Math.cos(Math.PI * u) - 1) / 2;
    revealPos.lerpVectors(revealStartTarget, revealCenter, e);   // fokus bergeser ke tengah model
    controls.target.copy(revealPos);
    camera.position.copy(revealPos).addScaledVector(revealDir, revealDist0 * THREE.MathUtils.lerp(1, REVEAL_ZOOM_FACTOR, e));
    return;
  }
  const u = THREE.MathUtils.clamp((revealElapsed - REVEAL_ZOOM_DURATION) / REVEAL_SPIN_DURATION, 0, 1);
  const e = -(Math.cos(Math.PI * u) - 1) / 2;   // easeInOutSine: halus di awal dan akhir
  revealOffset.copy(revealDir).multiplyScalar(revealDist0 * REVEAL_ZOOM_FACTOR).applyAxisAngle(REVEAL_UP, e * Math.PI * 2);
  camera.position.copy(revealCenter).add(revealOffset);
  controls.target.copy(revealCenter);
  if (u >= 1) {
    revealActive = false;
    revealFinished = true;
    camera.position.copy(revealCenter).addScaledVector(revealDir, revealDist0 * REVEAL_ZOOM_FACTOR);   // berhenti di pose yang sudah di-zoom
    controls.update();
  }
}

// "Smooth Build" only: an extra tumble layered on top of the base fromQuat->toQuat
// slerp while a part is in flight, decaying to exactly zero as it lands (so it never
// overshoots its correct final orientation) — reads as a nice floaty spin instead of
// a flat straight-line glide, without needing every scatter layout to itself assign
// a random starting rotation just to get some motion.
const SPIN_TRANSIT_TURNS = 1.0;
// "Melayang" flight style: how many up/down bob cycles a part completes over its own
// flight — enough to read as a gentle hover/drift, not so many it looks jittery.
const FLOAT_BOB_CYCLES = 2.5;
// Fraction of the flight (in eased-progress terms) over which the spin decays to zero —
// finishing well before t=1 so the part is already correctly oriented for its final
// approach near neighboring parts, not still visibly tumbling through them.
// Orientation is complete by this fraction of the DISTANCE, so the entire final run-in — and
// all of the pre-snap press — happens at the part's exact final orientation. A part must never
// be turning while it is already among its neighbours. This generalises what SPIN_TRANSIT_END
// was already doing for the tumble overlay to the base slerp, which that comment assumed was
// safe and which was in fact rotating right through the landing.
//
// Driven by DISTANCE rather than time, deliberately: "do not rotate near the target" is a
// claim about where the part is, and 0.55 of the way along the path is a definite place while
// 0.55 of the way through the clock is not. It also composes with the pre-snap profile for
// free — both maps are C1, so the angular rate stays C1 in time and nothing stutters.
const ROTATION_COMPLETE_AT = 0.55;
function rotationProgress(s) {
  if (s >= ROTATION_COMPLETE_AT) return 1;
  const x = s / ROTATION_COMPLETE_AT;
  return x * x * (3 - 2 * x);
}
const spinTransitQuat = new THREE.Quaternion();

// The tumble rolls about the part's OWN APPROACH AXIS, not a random direction.
//
// It used to be a random axis rolled lazily on the first frame that needed it, which broke
// determinism — and determinism is what any measurement of this animation rests on, since two
// runs of identical code would tumble differently and so clip differently. A random tumble
// also contradicts the whole point of the rest of this work: a part is supposed to arrive
// already aligned with the connector it is going onto.
//
// Rolling about the mating axis instead is deterministic, re-derived correctly whenever the
// collision search swaps that axis, physically legible (a bolt turning down its thread), and
// kinematically the cheapest tumble available: it does not change the cross-section the part
// presents to the corridor it is travelling down.
const spinAxisFallback = new THREE.Vector3(0, 1, 0);
function spinAxisFor(e) {
  return e.approachLocal || spinAxisFallback;
}
function spinAngleAt(eased) {
  const factor = Math.pow(Math.max(0, 1 - eased / ROTATION_COMPLETE_AT), 2);
  return factor * Math.PI * 2 * SPIN_TRANSIT_TURNS;
}

// A single half-cycle of compression into the joint and back, not an oscillation. 1.2 full
// cycles of sine read as a jiggle, and after a press that arrives at ZERO speed it reads as a
// discontinuity rather than as a click. Kept rather than removed: it is the only visual
// punctuation the landing has, and a slow press ending in nothing has none at all.
const BOUNCE_DURATION = 0.10;
const BOUNCE_AMPLITUDE_FACTOR = 0.02;
const BOUNCE_MAX_LDU = 1.2;   // absolute: a sub-stud settle whatever the model's scale

// Instant snap's click: the part appears very slightly UNDERSIZE and grows to fit.
//
// The obvious way round is an overshoot — appear a little large and settle down — and it is
// wrong here. A part at 104% is genuinely bigger than the hole it lives in, so it interpenetrates
// whatever sits beside it, and the audit says so plainly: 604 events on Iron Man, 1109 on the
// Gorilla and 917 on the dump truck, on a style where nothing moves at all. The brief that asked
// for this style also asked for no penetration, and an overshoot cannot give both.
//
// Undersize costs nothing. A part that is 96% of itself fits inside the space the full-size part
// occupies, so it can never touch anything the finished model does not already touch, and it
// still reads as being pressed home rather than blinking into existence.
// Deep enough to be seen from off centre. 4% was invisible: the follow camera sits about ten
// degrees off the piece when it appears — the same ten degrees it sits off a flying piece,
// measured — and a flying piece gets away with that because it crosses the frame for half a
// second, while an instant piece has one frame. On a 20 LDU part, 4% is 0.8 LDU of growth,
// which is under a pixel at normal framing; 18% is 3.6 LDU, which reads peripherally.
//
// It costs nothing in correctness because it grows INTO place. However deep it goes, the part
// is never larger than it finally is, so it cannot reach anything the finished model does not
// already touch.
const INSTANT_SNAP_UNDERSIZE = 0.18;
const INSTANT_SNAP_SETTLE = 0.18;   // seconds
// Optional cinematic variant: the part appears flipped 180 degrees off its final orientation
// and rotates back over the same settle window, instead of appearing already right-side up.
// Reuses spinAxisFor's connection-axis choice (see SPIN_TRANSIT_TURNS above) rather than a
// random axis, so the flip reads as the part turning on the same axis it would have arrived
// along, not tumbling arbitrarily.
const INSTANT_SNAP_FLIP_ANGLE = Math.PI;
const instantFlipQuat = new THREE.Quaternion();

function applyLandingBounce(e) {
  if (e.bounceDir === undefined) {
    // Along the axis the part actually arrived on. This used to be the straight line from
    // scatter to rest, which has been stale since pieces started coming in along their
    // connection axis: the settle was pushing along the wrong direction for every part that
    // does not simply drop from above.
    const dir = e.approachLocal
      ? e.approachLocal.clone()
      : e.toPos.clone().sub(e.fromPos);
    e.bounceDir = dir.lengthSq() > 1e-6 ? dir.normalize() : new THREE.Vector3(0, 1, 0);
    const box = getLocalBoundingBox(e.part);
    // using the box DIAGONAL blew up for large/flat parts (e.g. a big baseplate),
    // producing a bounce large enough to look like the part visibly jumping/glitching
    // instead of a subtle settle. Use the SMALLEST dimension instead (closer to how
    // far a real part can realistically "give" when it clicks into place), and cap it
    // relative to the whole model's scale so no single part's wobble ever reads as a
    // separate, distracting motion in the shot.
    const dims = box.isEmpty() ? null : box.getSize(new THREE.Vector3());
    const typicalDim = dims ? Math.min(dims.x, dims.y, dims.z) || Math.max(dims.x, dims.y, dims.z) : modelMaxDim * 0.05;
    e.bounceAmplitude = Math.min(typicalDim * BOUNCE_AMPLITUDE_FACTOR * 3, BOUNCE_MAX_LDU);
  }
  const bounceElapsed = explodeState.elapsed - e.landTime;
  // A bounce cannot precede the landing that causes it. The live timeline only ever moves
  // forward so this never fired in normal playback, but it made __debugPoseAt unusable as a
  // random-access probe: pose a landed part at an earlier moment and bounceElapsed goes
  // negative, at which point the (1 - bp) decay term GROWS instead of decaying — measured
  // 127 LDU of phantom displacement on a part whose whole bounce amplitude is ~2 LDU, with
  // the sign alternating from the sine. Anything sampling out of order silently measured
  // that instead of the flight path.
  if (bounceElapsed < 0 || bounceElapsed >= BOUNCE_DURATION) return;
  const bp = bounceElapsed / BOUNCE_DURATION;
  // a quick decaying oscillation layered on top of the already-landed position — the
  // main lerp/slerp already put the part exactly at rest; this is pure polish on top
  // One half cycle INTO the joint and back out: a compression, not a wobble.
  const wobble = -Math.sin(bp * Math.PI) * (1 - bp) * e.bounceAmplitude;
  e.part.position.addScaledVector(e.bounceDir, wobble);
}

// Debug-only aid: real rendered world-space bounding box per animating part, using
// three.js's own Box3.setFromObject (walks actual mesh geometry, not an approximation)
// — lets external tooling check for genuine 3D overlap during the assembly animation
// instead of relying on how a static screenshot's 2D silhouette happens to look from
// one camera angle, which can visually suggest overlap that isn't really there (or hide
// overlap that is).
window.__debugAssemblyBoxes = function () {
  return explodeParts.map((e) => {
    const box = new THREE.Box3().setFromObject(e.part);
    return {
      name: e.part.name || e.part.uuid,
      min: box.min.toArray(),
      max: box.max.toArray(),
      landed: !!e.landed,
      t: THREE.MathUtils.clamp((explodeState.elapsed - e.delay) / (perPartDuration * (e.durationScale || 1)), 0, 1),
    };
  });
};
// Debug-only: connector coverage, plus the one assertion that validates the whole
// extraction against real models.
//
// Everything the connector work rests on is the assumption that a part Object3D's LOCAL
// space IS the coordinate system of its .dat file. If that were false — a wrapper group
// with its own transform, a nested submodel, a decal container — every feature position
// would be silently displaced and every mating test downstream would inherit the error
// without anything failing loudly.
//
// It is checkable without any ground truth: a stud sits ON the surface of the part, so
// transformed to world it must land on the rest-pose bounding box face its own axis points
// through, and inside that face laterally.
//
// Distance to the bounding-box FACE turned out to be the wrong test, and the way it failed
// is worth keeping written down. First, a stud's ORIGIN is its base while the box is drawn
// around its TIP, so every correctly-placed stud sits ~4 LDU inside the face and a 1 LDU
// tolerance rejected 100% of studs in every model. Loosening it to one stud height still
// failed 51% of the Vespa — because a box face is a PLANE and a great many parts do not put
// their studs on one: the studs along 2445's curved panel step 5.2, 5.5, 5.9, 6.2, 6.6 LDU
// from the flat face, an inverted slope's sit 8 LDU in, and a side-stud bracket's 32. Those
// are correct geometry, not displacement, and no threshold separates them from it.
//
// What DOES separate them: a stud belongs to its part, so it must lie inside the part's own
// rest bounding box. A part whose frame were misread — displaced by a body height, or read
// with rows and columns transposed — would throw studs clean outside the box. That is the
// gate. The off-face distance is still reported, as a distribution rather than a pass/fail,
// because it describes the part's shape rather than the correctness of the transform.
// A stud may sit anywhere inside its own part, so this only has to absorb the rounding in
// composing the rest transform, not any real geometry.
const STUD_INSIDE_TOLERANCE_LDU = 1;
// Debug-only: does the flight path the collision search SAMPLES match the one the runtime
// actually flies?
//
// Nothing measured about clipping means anything unless it does. The search scores candidate
// paths by sampling a world-space curve at prepare time; the runtime then poses the part
// from local-space control points. If those two curves differ, the search is rejecting and
// accepting positions the piece never occupies — and the error is invisible, because both
// halves look self-consistent.
//
// This drives the app's own posing through __debugPoseAt and compares the part's real world
// origin against the prepare-time prediction, in LDU.
//
// Reported per flight style, and EVERY style has to come out near zero. `float` adds a bob
// and `spin` a tumble, but both are closed-form functions of progress that are known at
// prepare time, so "the search cannot see them" was a defect rather than a fact about them:
// the bob is now shared between the runtime and the search (flightBobOffset), and a spin
// rotates the part about its own origin, which leaves that origin's path untouched.
// Every piece whose best route still carries a substantial residual cost, with what stood in
// the way.
//
// Read this as a RELATIVE measure, not an absolute one. The cost behind it is the collision
// search's own, which is conservative by construction, so the count is high on every model
// (74 of 95 on Iron Man) and always will be. It is useful for comparing one configuration
// against another and for finding which neighbours a specific piece is fighting; it is not a
// count of pieces that visibly clip. For that, run the audit harness, which measures real
// triangles — see scripts/audit.mjs.
// Exposes the cached rest-pose vertex set, so a probe can measure real surface distances
// without reimplementing how a part's geometry is gathered.
window.__debugRestVerts = function (part) { return getRestWorldVertices(part); };

// Debug-only: advance drive mode by a fixed number of fixed-length steps, instead of by
// whatever the frame rate happens to be. Drive mode is otherwise untestable in a headless
// browser, where frames arrive around once a second and a jump that lasts 0.6 simulated
// seconds would need a quarter of a minute of wall clock to come back down.
window.__debugDriveStep = function (dt, steps = 1, keys = null) {
  if (!driveActive) return { error: 'drive mode is off' };
  if (keys) { driveKeys.clear(); keys.forEach((k) => driveKeys.add(k)); }
  for (let i = 0; i < steps; i++) stepDrive(dt);
  return {
    pos: model.position.toArray(),
    headingDeg: THREE.MathUtils.radToDeg(driveState.heading),
    speed: driveState.speed,
    y: driveState.y,
    airborne: driveState.airborne,
    steerDeg: THREE.MathUtils.radToDeg(driveState.steer),
    wheelSpinDeg: driveWheels.map((w) => THREE.MathUtils.radToDeg(w.spin)),
  };
};

// Debug-only: force the assembly phase, so a test can set up the state a behaviour depends on
// without waiting for a real build to run.
// Debug-only: load a model from text the way a drag-and-drop would, without a file dialog.
window.__debugLoad = function (text, label, base) { loadLDrawText(text, label, base, { skipPreview: true }); };

// Debug-only: initialise the follow camera the way playAssembly does, so a probe stepping the
// timeline by hand exercises the same code a real run would.
// Debug-only: run the real timeline forward in fixed steps, sampling whatever the caller asks
// for each frame. __debugPoseAt cannot be used to study the CAMERA: it steps with dt = 0, so
// every frame-rate-independent damping term collapses to zero and the camera never moves.
window.__debugRunSim = function (dt, steps, sample) {
  const prev = assemblyPhase;
  assemblyPhase = 'playing';
  const out = [];
  for (let i = 0; i < steps; i++) {
    stepSimulation(dt, false);
    if (sample) out.push(sample(explodeState.elapsed));
  }
  assemblyPhase = prev;
  return out;
};

// Debug-only: 0 restores the old behaviour of aiming at the single latest piece, which is what
// the window replaced — so the two can be compared rather than asserted.

window.__debugArmFollow = function () { cameraFollowEl.checked = true; refreshFollowParams(); };

window.__setPhase = function (phase) { assemblyPhase = phase; updatePlayPauseButton(); };

window.__debugConflicts = function () {
  return {
    total: lastAssemblyConflicts.length,
    byReason: lastAssemblyConflicts.reduce((acc, c) => {
      acc[c.reason] = (acc[c.reason] || 0) + 1;
      return acc;
    }, {}),
    conflicts: lastAssemblyConflicts,
  };
};

// Every piece the exact-geometry search could not clear by any route and revealed in place
// instead (see exactVerifyCandidate), plus whether the search even had the library loaded to
// check with. meshBVHLoaded false on a model that still shows conflicts above means those
// numbers are the OLD proxy-only ones — verification has not actually run yet.
window.__debugExactVerify = function () {
  const fallback = explodeParts.filter((e) => e.instantFallback);
  return {
    meshBVHLoaded: !!MeshBVHClass,
    total: explodeParts.length,
    fallbackCount: fallback.length,
    fallbackParts: fallback.map((e) => e.part.name || e.part.uuid),
  };
};

function describeWaypoints(waypoints) {
  return waypoints.map((w) => ({
    time: +w.time.toFixed(3),
    focus: w.focus.toArray().map((v) => +v.toFixed(1)),
    viewDir: w.viewDir.toArray().map((v) => +v.toFixed(3)),
    sweepProgress: w.sweepProgress !== undefined ? +w.sweepProgress.toFixed(2) : undefined,
  }));
}
window.__debugCameraSchedule = function () {
  return {
    positionWaypointCount: cameraPositionWaypoints.length,
    orbitWaypointCount: cameraOrbitWaypoints.length,
    positionWaypoints: describeWaypoints(cameraPositionWaypoints),
    orbitWaypoints: describeWaypoints(cameraOrbitWaypoints),
    // A pure query — uses its OWN local cursors and skips applyOrbitSweepRatchet rather than
    // going through evaluatePositionSchedule/evaluateOrbitSchedule, both of which mutate module
    // state (the cursor, and for orbit, the sweep ratchet's high-water mark) that real playback
    // may be partway through. Calling this mid-playback, or with times out of order, must not
    // disturb whatever the real camera is currently doing.
    evaluate(elapsed) {
      const focus = new THREE.Vector3();
      const dir = new THREE.Vector3();
      const okA = evaluateWaypointSchedule(cameraPositionWaypoints, 0, elapsed, focus, null) !== null;
      const okB = evaluateWaypointSchedule(cameraOrbitWaypoints, 0, elapsed, null, dir) !== null;
      if (!okA && !okB) return null;
      return {
        focus: okA ? focus.toArray().map((v) => +v.toFixed(2)) : null,
        viewDir: okB ? dir.toArray().map((v) => +v.toFixed(3)) : null,
      };
    },
  };
};

// Interactive-only tuning hook (the query-param overrides above only apply under ?audit=1) —
// rebuilds both schedules immediately against whatever is already prepared, for comparing
// clustering settings live without a page reload.
window.__debugSetCameraTuning = function ({
  positionClusterFactor, positionMaxHold, orbitClusterFactor, orbitMaxHold,
} = {}) {
  if (positionClusterFactor !== undefined) CAMERA_POSITION_CLUSTER_FACTOR = positionClusterFactor;
  if (positionMaxHold !== undefined) CAMERA_POSITION_MAX_HOLD_SECONDS = positionMaxHold;
  if (orbitClusterFactor !== undefined) CAMERA_ORBIT_CLUSTER_FACTOR = orbitClusterFactor;
  if (orbitMaxHold !== undefined) CAMERA_ORBIT_MAX_HOLD_SECONDS = orbitMaxHold;
  if (explodeParts.length) refreshFollowParams();
  return {
    CAMERA_POSITION_CLUSTER_FACTOR, CAMERA_POSITION_MAX_HOLD_SECONDS,
    CAMERA_ORBIT_CLUSTER_FACTOR, CAMERA_ORBIT_MAX_HOLD_SECONDS,
  };
};

window.__debugPathFidelity = function (samples = 24) {
  if (!explodeParts.length) return { error: 'no prepared assembly' };
  const easeFn = EASING_FNS[(BUILD_STYLE_PRESETS[buildStyleEl.value] || {}).easing || 'smoothstep'] || easeAssembly;
  const predicted = new THREE.Vector3();
  const actual = new THREE.Vector3();
  const errors = [];
  const worst = [];
  const prevPhase = assemblyPhase;

  // In delay order, so posing walks forward in time the way playback does.
  [...explodeParts].sort((a, b) => a.delay - b.delay).forEach((e) => {
    if (!e.ctrl1World) return;
    // A piece the exact-geometry search revealed in place (see exactVerifyCandidate) does
    // not follow this curve at runtime at all — it is hidden, then jumps straight to toPos,
    // exactly like Instant Snap's own per-style appearance. Comparing its rendered pose
    // against the curve it was never going to fly is the same category of error this file
    // already fixed once for the style-level flag: not a fidelity bug, a question that does
    // not apply to this entry.
    if (e.instantFallback) return;
    const index = explodeParts.indexOf(e);
    const duration = perPartDuration * (e.durationScale || 1);
    for (let k = 1; k < samples - 1; k++) {
      const t = k / (samples - 1);
      if (!window.__debugPoseAt(e.delay + t * duration)) continue;
      const eased = flightProgressOf(e, t, easeFn);
      evaluatePath(predicted, e, arcProgressToParam(e, eased), true);
      predicted.y += flightBobOffset(e, eased, flightStyleEl.value, explodeState.arcHeight);
      e.part.getWorldPosition(actual);
      const err = actual.distanceTo(predicted);
      errors.push(err);
      if (worst.length < 10 || err > worst[worst.length - 1].errLDU) {
        worst.push({
          // A model routinely contains several instances of the same part, so the name
          // alone cannot identify which one this is.
          part: `${e.part.name || e.part.uuid}#${index}`, t: +t.toFixed(3), errLDU: +err.toFixed(3),
          actual: actual.toArray().map((v) => +v.toFixed(1)),
          predicted: predicted.toArray().map((v) => +v.toFixed(1)),
          restWorldOrigin: e.restWorldOrigin.toArray().map((v) => +v.toFixed(1)),
          parentName: (e.part.parent && (e.part.parent.name || e.part.parent.type)) || null,
          parentIsPart: !!(e.part.parent && e.part.parent.userData && e.part.parent.userData.type === 'Part'),
        });
        worst.sort((a, b) => b.errLDU - a.errLDU);
        worst.length = Math.min(worst.length, 10);
      }
    }
  });
  assemblyPhase = prevPhase;
  explodeParts.forEach((e) => { e.part.position.copy(e.fromPos); e.part.quaternion.copy(e.fromQuat);  updatePartShadow(e); });
  if (model) model.updateMatrixWorld(true);

  if (!errors.length) return { samples: 0 };
  const sorted = errors.slice().sort((a, b) => a - b);
  return {
    flightStyle: flightStyleEl.value,
    layout: scatterLayoutEl.value,
    samples: errors.length,
    meanLDU: +(errors.reduce((a, b) => a + b, 0) / errors.length).toFixed(3),
    p95LDU: +sorted[Math.floor(sorted.length * 0.95)].toFixed(3),
    maxLDU: +sorted[sorted.length - 1].toFixed(3),
    worst,
  };
};

window.__debugConnectorStats = function () {
  const parts = model ? collectParts(model) : [];
  const byReason = {};
  const kinds = {};
  let studsChecked = 0;
  let studViolations = 0;      // studs falling outside their own part's box: a real defect
  const offFaceSamples = [];   // shape descriptor, not a gate
  let latticeChecked = 0;
  let latticeMismatch = 0;
  const violations = [];
  const worldPos = new THREE.Vector3();

  parts.forEach((part) => {
    const profile = part.userData.connectorProfile;
    const reason = profile ? profile.reason : 'none';
    byReason[reason] = (byReason[reason] || 0) + 1;
    if (!profile) return;
    profile.features.forEach((f) => { kinds[f.kind] = (kinds[f.kind] || 0) + 1; });

    const box = getRestWorldAABB(part);
    if (box.isEmpty()) return;
    const matrix = getRestWorldMatrix(part);
    profile.features.forEach((f) => {
      if (f.kind !== KIND.STUD) return;
      studsChecked++;
      worldPos.copy(f.pos).applyMatrix4(matrix);
      // Which box face this stud's axis points through, in WORLD space. The model root
      // carries the LDraw Y-down flip, so the axis has to be transformed too rather than
      // compared against the part-local direction.
      const axisWorld = f.axis.clone().transformDirection(matrix).normalize();
      const comps = ['x', 'y', 'z'];
      let bestAxis = 0;
      for (let i = 1; i < 3; i++) {
        if (Math.abs(axisWorld[comps[i]]) > Math.abs(axisWorld[comps[bestAxis]])) bestAxis = i;
      }
      const aKey = comps[bestAxis];
      const face = axisWorld[aKey] > 0 ? box.max[aKey] : box.min[aKey];
      const offFace = Math.abs(worldPos[aKey] - face);
      const uKey = comps[(bestAxis + 1) % 3];
      const vKey = comps[(bestAxis + 2) % 3];
      const inside = worldPos[uKey] >= box.min[uKey] - 1 && worldPos[uKey] <= box.max[uKey] + 1
        && worldPos[vKey] >= box.min[vKey] - 1 && worldPos[vKey] <= box.max[vKey] + 1;
      offFaceSamples.push(offFace);
      // The gate: is the stud inside the part it belongs to?
      const withinBox = worldPos.x >= box.min.x - STUD_INSIDE_TOLERANCE_LDU && worldPos.x <= box.max.x + STUD_INSIDE_TOLERANCE_LDU
        && worldPos.y >= box.min.y - STUD_INSIDE_TOLERANCE_LDU && worldPos.y <= box.max.y + STUD_INSIDE_TOLERANCE_LDU
        && worldPos.z >= box.min.z - STUD_INSIDE_TOLERANCE_LDU && worldPos.z <= box.max.z + STUD_INSIDE_TOLERANCE_LDU;
      if (!withinBox) {
        studViolations++;
        if (violations.length < 20) {
          violations.push({
            part: part.name || part.uuid, src: f.src,
            offFaceLDU: +offFace.toFixed(2), insideFace: inside, withinBox,
            pos: worldPos.toArray().map((v) => +v.toFixed(1)),
            box: [box.min.toArray().map((v) => +v.toFixed(1)), box.max.toArray().map((v) => +v.toFixed(1))],
          });
        }
      }
    });

    // Free self-check on the socket derivation: for a part that HAS explicit studs, the
    // derived lattice should reproduce their in-plane positions. A rise here is the
    // earliest signal that the derivation has broken.
    if (profile.sockets && profile.features.some((f) => f.kind === KIND.STUD)) {
      const { points, axisIndex } = profile.sockets;
      const comps = ['x', 'y', 'z'];
      const uKey = comps[(axisIndex + 1) % 3];
      const vKey = comps[(axisIndex + 2) % 3];
      profile.features.filter((f) => f.kind === KIND.STUD).forEach((f) => {
        latticeChecked++;
        const hit = points.some((pt) => Math.abs(pt[uKey] - f.pos[uKey]) <= 1 && Math.abs(pt[vKey] - f.pos[vKey]) <= 1);
        if (!hit) latticeMismatch++;
      });
    }
  });

  return {
    load: lastConnectorLoad,
    parts: parts.length,
    byReason,
    kinds,
    coveragePct: parts.length ? +(100 * (parts.length - (byReason.none || 0)) / parts.length).toFixed(1) : 0,
    studsChecked,
    studViolations,
    studViolationPct: studsChecked ? +(100 * studViolations / studsChecked).toFixed(2) : 0,
    // Expected to cluster tightly at one stud height (4 LDU). A different centre means the
    // features are systematically displaced even if the pass rate looks fine.
    offFace: offFaceSamples.length ? {
      mean: +(offFaceSamples.reduce((a, b) => a + b, 0) / offFaceSamples.length).toFixed(2),
      median: +offFaceSamples.slice().sort((a, b) => a - b)[Math.floor(offFaceSamples.length / 2)].toFixed(2),
      max: +Math.max(...offFaceSamples).toFixed(2),
      histogram: offFaceSamples.reduce((acc, v) => {
        const bucket = v < 1 ? '0-1' : v < 3 ? '1-3' : v < 5 ? '3-5' : v < 10 ? '5-10' : v < 25 ? '10-25' : '25+';
        acc[bucket] = (acc[bucket] || 0) + 1;
        return acc;
      }, {}),
    } : null,
    latticeChecked,
    latticeMismatch,
    latticeMismatchPct: latticeChecked ? +(100 * latticeMismatch / latticeChecked).toFixed(2) : 0,
    violations,
    fetch: connectorStats(),
  };
};

// Debug-only: what the mating graph found, and the one check that says whether it is
// discovering real joins or inventing them.
//
// A feature-derived edge between two parts whose BOXES are nowhere near each other is a bug,
// not a discovery — a real join needs the parts to touch, so a feature pair that claims one
// across a gap means the feature positions are wrong. That distance is therefore reported as
// a distribution: every feature edge should sit at essentially zero box separation.
window.__debugConnectionGraph = function () {
  if (!model || !explodeParts.length) return { error: 'no prepared assembly' };
  const parts = explodeParts.map((e) => e.part);
  const { matings, stats } = computeMatingGraph(parts);
  const boxes = new Map(parts.map((p) => [p, getRestWorldAABB(p)]));
  const separations = [];
  const suspect = [];
  let edges = 0;
  let precedenceEdges = 0;

  parts.forEach((part) => {
    const map = matings.get(part);
    if (!map) return;
    map.forEach((edge, other) => {
      edges++;
      if (edge.precedence) precedenceEdges++;
      const a = boxes.get(part);
      const b = boxes.get(other);
      if (!a || !b || a.isEmpty() || b.isEmpty()) return;
      // Gap between the two boxes: zero when they touch or overlap.
      const gap = Math.max(0,
        Math.max(a.min.x - b.max.x, b.min.x - a.max.x),
        Math.max(a.min.y - b.max.y, b.min.y - a.max.y),
        Math.max(a.min.z - b.max.z, b.min.z - a.max.z));
      separations.push(gap);
      if (gap > MATE_TOL_LDU && suspect.length < 20) {
        suspect.push({ a: part.name, b: other.name, boxGapLDU: +gap.toFixed(2), kinds: edge.kinds });
      }
    });
  });

  const sorted = separations.slice().sort((x, y) => x - y);
  const unjoined = parts.filter((p) => { const m = matings.get(p); return !m || !m.size; });
  return {
    mode: connectorGraphMode,
    stats,
    parts: parts.length,
    // Each join is stored from both sides, so this counts directed edges.
    directedEdges: edges,
    precedenceEdges,
    partsWithNoMating: unjoined.length,
    partsWithNoMatingNames: unjoined.slice(0, 20).map((p) => p.name),
    boxGap: sorted.length ? {
      mean: +(sorted.reduce((x, y) => x + y, 0) / sorted.length).toFixed(3),
      p95: +sorted[Math.floor(sorted.length * 0.95)].toFixed(3),
      max: +sorted[sorted.length - 1].toFixed(3),
      overToleranceCount: separations.filter((g) => g > MATE_TOL_LDU).length,
    } : null,
    suspect,
    merge: lastMatingStats,
  };
};

// A/B switch. Re-prepares, so the caller sees the ordering that mode produces.
window.__debugConnectorMode = function (mode) {
  if (CONNECTOR_GRAPH_MODES.indexOf(mode) === -1) {
    return { error: `mode must be one of ${CONNECTOR_GRAPH_MODES.join(', ')}` };
  }
  connectorGraphMode = mode;
  if (model) prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
  return { mode: connectorGraphMode, merge: lastMatingStats };
};

window.__debugConnectorProfile = function (partName) {
  const parts = model ? collectParts(model) : [];
  const part = parts.find((p) => (p.name || '') === partName) || parts[0];
  if (!part) return null;
  const profile = part.userData.connectorProfile;
  return {
    part: part.name,
    reason: profile ? profile.reason : 'none',
    features: profile ? profile.features.map((f) => ({
      kind: f.kind, src: f.src, pos: f.pos.toArray(), axis: f.axis.toArray(),
    })) : [],
    socketPoints: profile && profile.sockets ? profile.sockets.points.map((p) => p.toArray()) : null,
    socketNormal: profile && profile.sockets ? profile.sockets.normal.toArray() : null,
  };
};

window.__debugCaptureCadence = function () {
  const v = captureTickIntervals.slice(1); // first entry spans start-up, not a real gap
  if (!v.length) return { frames: 0 };
  const sorted = v.slice().sort((a, b) => a - b);
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  const q = (f) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * f))];
  const target = 1000 / CAPTURE_FPS;
  return {
    frames: v.length, targetMs: +target.toFixed(2), meanMs: +mean.toFixed(2),
    medianMs: +q(0.5).toFixed(2), p95Ms: +q(0.95).toFixed(2), maxMs: +sorted[sorted.length - 1].toFixed(2),
    overrunFrames: v.filter((x) => x > target * 1.5).length,
    effectiveFps: +(1000 / mean).toFixed(2),
  };
};


// Debug-only aid: internal path/collision state per entry (not just the rendered box
// like __debugAssemblyBoxes above) — for diagnosing WHY a specific pair still clips, or
// why a part comes in from an unexpected side (neighbor list too narrow, approach axis
// mis-detected, clearance never raised, sample resolution missing the collision window).
window.__debugCollisionState = function () {
  return explodeParts.map((e) => ({
    name: e.part.name || e.part.uuid,
    delay: e.delay,
    duration: perPartDuration * (e.durationScale || 1),
    restRadius: e.restRadius,
    nearby: (e.nearby || []).map((c) => c.part.name || c.part.uuid),
    approachAxis: e.approachAxis,
    standoff: e.standoff,
    liftHeight: e.liftHeight,
  }));
};

// Debug-only (hanya baca): skala/induk tiap keping sekarang, untuk melacak keping yang tampak menciut atau hilang.
window.__debugPartScales = function () {
  return explodeParts.map((e, i) => ({
    i, s: e.part.scale.toArray().map((v) => +v.toFixed(3)), rs: e.restScale.toArray().map((v) => +v.toFixed(3)),
    base: e.part.userData.baseScale ? e.part.userData.baseScale.toArray().map((v) => +v.toFixed(3)) : null,
    vis: e.part.visible, landed: !!e.landed, par: e.part.parent ? (e.part.parent.name || e.part.parent.type) : null,
  }));
};

// Debug-only: pose every part exactly as it would be at time `t`, WITHOUT waiting for an
// animation frame. Needed because measuring clipping honestly means examining each piece
// during its own flight — and a harness that instead samples moments in wall-clock time
// covers a long model very unevenly (on the 1057-part Vespa, 120 time samples caught
// barely a tenth of the pieces and so reported a clean zero that was really just a gap in
// coverage). Driving the app's OWN posing code, rather than a probe reimplementing the
// curve maths, is the whole point: a probe that duplicates it has already been wrong here.
window.__debugPoseAt = function (t) {
  if (!explodeParts.length || !explodeState) return false;   // prepare baru bisa mengosongkan explodeState di tengah pengukuran
  // Only strictly before the end: stepSimulation flips the phase to 'done' when
  // everything has landed, which also fires the completion sound and re-frames the camera.
  let lastEnd = 0;
  explodeParts.forEach((e) => {
    const end = e.delay + perPartDuration * (e.durationScale || 1);
    if (end > lastEnd) lastEnd = end;
  });
  if (!(t >= 0) || t >= lastEnd) return false;

  const prevPhase = assemblyPhase;
  assemblyPhase = 'playing';
  explodeState.elapsed = t;
  // `landed` is latched during normal playback, which is correct for a timeline that only
  // moves forward but wrong for a probe that jumps around: a part landed by an earlier call
  // stayed landed when posed at an earlier moment. Derive it from the requested time instead,
  // so posing at time t gives the same result regardless of what was posed before it.
  explodeParts.forEach((e) => {
    const end = e.delay + perPartDuration * (e.durationScale || 1);
    e.landed = t >= end;
    e.landTime = end;
  });
  stepSimulation(0, false);
  assemblyPhase = prevPhase;
  // Mode turntable memutar MODEL menurut waktu. Kotak dunia keping (restWorldBox, scatterWorldBox) dihitung pada pose dasar,
  // jadi tanpa ini kotak keping yang bergerak (bingkai berputar) dibandingkan dengan kotak penghalang (bingkai dasar) dan
  // pemeriksaan awal (broadphase) meleset: audit dan jaminan tanpa tembus melaporkan terlalu sedikit.
  resetTurntable();
  model.updateMatrixWorld(true);
  return true;
};

// --- Ekspor ke Blender ----------------------------------------------------------------------------
// Jalur render "foto" (Cycles/Eevee): aplikasi tetap menjadi otak rakitan (urutan, jalur terbang, waktu, semua yang
// sudah teruji planner), Blender hanya merender. Dua keluaran:
//  1) glb: satu klon tiap keping dengan transformasi IDENTITAS (geometri di ruang-keping), bernama P0..Pn, tanpa garis tepi.
//  2) frames: matriks dunia tiap keping + visible untuk tiap frame, diambil dari pose aplikasi sendiri (__debugPoseAt),
//     jadi persis sama dengan yang dilihat di viewer. Blender memasang matriks itu ke objek P<i> (lihat scripts/blender/).
// Dipanggil dari scripts/export-blender.mjs setelah model dimuat dan disiapkan (mode audit &prepareOnly=1).
window.__exportBlender = async function ({ fps = 30, tail = 1.0 } = {}) {
  if (!model || !explodeParts.length || !explodeState) throw new Error('model belum disiapkan');
  const { GLTFExporter } = await import('three/addons/exporters/GLTFExporter.js');
  let lastEnd = 0;
  explodeParts.forEach((e) => { lastEnd = Math.max(lastEnd, e.delay + perPartDuration * (e.durationScale || 1)); });
  const flat = new THREE.Scene();
  explodeParts.forEach((e, i) => {
    const c = e.part.clone(true);
    const drop = [];
    c.traverse((n) => { if (n.isLineSegments || n.isLine || n.userData.isDecal) drop.push(n); });
    drop.forEach((n) => n.parent && n.parent.remove(n));
    c.name = 'P' + i;
    c.position.set(0, 0, 0); c.quaternion.identity(); c.scale.set(1, 1, 1); c.visible = true;
    flat.add(c);
  });
  flat.updateMatrixWorld(true);
  const glb = await new Promise((res, rej) => new GLTFExporter().parse(flat, res, rej, { binary: true, onlyVisible: false }));
  let bin = '';
  const bytes = new Uint8Array(glb);
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  const total = lastEnd + tail;
  const n = Math.ceil(total * fps);
  const frames = [];
  for (let f = 0; f < n; f++) {
    const t = Math.min(f / fps, lastEnd - 1e-4);
    window.__debugPoseAt(t);
    model.updateMatrixWorld(true);
    frames.push({
      t: +t.toFixed(4),
      m: explodeParts.map((e) => Array.from(e.part.matrixWorld.elements, (v) => +v.toFixed(5))),
      v: explodeParts.map((e) => (e.part.visible ? 1 : 0)),
    });
  }
  // Pose akhir (semua mendarat) untuk membingkai kamera di Blender.
  window.__debugPoseAt(Math.max(0, lastEnd - 1e-3));
  return { fps, duration: total, parts: explodeParts.length, glbBase64: btoa(bin), frames };
};

// --- Audit harness -------------------------------------------------------------------
// Every tuning decision recorded in this file rests on a measurement, and several of the
// comments above are records of a measurement that turned out to be wrong. The four
// failures documented at computeConnectionGraphs are worth restating, because this harness
// exists to not repeat them: tolerance-expanded AABB touch reported zero everywhere; a
// 300-sample point cloud was too sparse for its own threshold; a raycast probe failed
// exactly where surfaces are COINCIDENT, which is what a real join looks like; and striding
// two point clouds independently can skip the coincident pair that proves a join.
//
// So: penetration is measured on real triangles, never on boxes; joins that exist at the
// REST pose are subtracted rather than counted; and nothing is strided except the choice of
// which moments to look at.
//
// Note this samples non-uniformly (extra samples in the final approach) while
// COLLISION_SAMPLE_COUNT above deliberately does not. That is not a contradiction: the
// sampler up there SCORES candidate paths, and over-weighting one segment biases which path
// gets picked. This one only measures. Different job, opposite requirement.
const AUDIT_REQUIRE_REAL_INTERSECTION = !(new URLSearchParams(location.search).get('rawTriPairs'));   // ?rawTriPairs=1: metrik lama, untuk uji banding
const AUDIT_PENETRATION_THRESHOLD_LDU = 2;   // the empty band between real joins and real
                                             // gaps — same number, same reason, as the
                                             // detached-placement threshold below
const AUDIT_UNIFORM_SAMPLES = 24;
const AUDIT_PRESNAP_SAMPLES = 16;            // concentrated in the final approach, where
                                             // ground-truth measurement put ~81% of contacts
const AUDIT_PRESNAP_BAND = 0.25;             // the tail of t those extra samples cover

// Meshes of one part with their geometry, skipping the line segments that draw LDraw's
// edges — those carry no surface and would pollute both metrics.
function auditCollectMeshes(part) {
  const meshes = [];
  part.traverse((node) => {
    if (node.isMesh && node.geometry && !node.isLineSegments && !node.userData.isDecal) meshes.push(node);
  });
  return meshes;
}

// World-space vertex positions of a part at its CURRENT pose. Full vertex set, never
// strided: striding is what produced false positives at exactly 1.00 LDU when this was
// last attempted, because it can skip the coincident pair that proves a join.
const auditVertexScratch = new THREE.Vector3();
function auditWorldVertices(part, out) {
  out.length = 0;
  auditCollectMeshes(part).forEach((mesh) => {
    const pos = mesh.geometry.getAttribute('position');
    if (!pos) return;
    mesh.updateWorldMatrix(true, false);
    const m = mesh.matrixWorld;
    for (let i = 0; i < pos.count; i++) {
      auditVertexScratch.fromBufferAttribute(pos, i).applyMatrix4(m);
      out.push(auditVertexScratch.x, auditVertexScratch.y, auditVertexScratch.z);
    }
  });
  return out;
}

// Minimum surface distance between two parts, approximated vertex-to-vertex over the FULL
// vertex sets via a cell hash. Only ever asked "is this within `limit`", which is what the
// 2 LDU threshold needs — a real join sits at 0-2 LDU and a real gap starts at 3, so the
// answer lands in the empty band rather than on top of either.
// The cell hash over one part's vertices, built once and reused for every pair that part
// takes part in. Rebuilding it per pair is what turns this pass quadratic in vertex count
// on a thousand-part model rather than in part count.
function auditVertexBuckets(verts, cell) {
  const buckets = new Map();
  for (let i = 0; i < verts.length; i += 3) {
    const key = `${Math.floor(verts[i] / cell)},${Math.floor(verts[i + 1] / cell)},${Math.floor(verts[i + 2] / cell)}`;
    let list = buckets.get(key);
    if (!list) { list = []; buckets.set(key, list); }
    list.push(i);
  }
  return buckets;
}

function auditMinVertexDistance(vertsA, vertsB, buckets, limit) {
  if (!vertsA.length || !vertsB.length) return Infinity;
  const cell = Math.max(limit, 1e-3);
  let best = Infinity;
  const limitSq = limit * limit;
  for (let i = 0; i < vertsA.length; i += 3) {
    const ax = vertsA[i], ay = vertsA[i + 1], az = vertsA[i + 2];
    const cx = Math.floor(ax / cell), cy = Math.floor(ay / cell), cz = Math.floor(az / cell);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      const list = buckets.get(`${cx + dx},${cy + dy},${cz + dz}`);
      if (!list) continue;
      for (let k = 0; k < list.length; k++) {
        const j = list[k];
        const ddx = ax - vertsB[j], ddy = ay - vertsB[j + 1], ddz = az - vertsB[j + 2];
        const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
        if (d2 < best) { best = d2; if (best <= 1e-12) return 0; }
      }
    }
    if (best <= limitSq && best <= 1e-12) break;
  }
  return best === Infinity ? Infinity : Math.sqrt(best);
}

window.__debugAudit = async function (opts = {}) {
  if (!explodeParts.length) return { error: 'no prepared assembly' };
  const t0 = performance.now();
  const partLimit = opts.partLimit || 0;
  const threshold = opts.threshold || AUDIT_PENETRATION_THRESHOLD_LDU;

  // Phase timings, because "the audit is slow" is not actionable and this harness is
  // supposed to be run routinely across five models and four layouts.
  const phases = [];
  let phaseMark = performance.now();
  const phase = (name) => {
    const ms = Math.round(performance.now() - phaseMark);
    phases.push({ name, ms });
    if (opts.verbose) console.log(`[audit] ${name}: ${ms}ms`);
    phaseMark = performance.now();
  };

  const { MeshBVH } = await import('https://cdn.jsdelivr.net/npm/three-mesh-bvh@0.7.8/build/index.module.js');
  phase('import');

  const durationOf = (e) => perPartDuration * (e.durationScale || 1);
  const entries = explodeParts;
  const indexOf = new Map(entries.map((e, i) => [e, i]));
  entries.forEach((e) => { e.landTimeAbs = e.delay + durationOf(e); });   // jadwal final (jeda kamera sudah menggeser delay)

  // ---- BVHs, built once per part from its rest geometry ----
  // LDrawLoader produces NON-INDEXED geometry, and handing that straight to MeshBVH hangs
  // outright — not slowly, not with an error: a 508-triangle part never returns. So the BVH
  // is built over a wrapper that SHARES the position buffer (no copy, no extra memory for a
  // thousand-part model) and owns a trivial sequential index, which MeshBVH is free to
  // reorder because nothing else references it. With the index supplied, the same part
  // builds in 6ms.
  const bvhOf = entries.map((e) => auditCollectMeshes(e.part).map((mesh) => {
    if (!mesh.geometry.__collisionBVH) {
      let source = mesh.geometry;
      if (!source.index) {
        const pos = source.getAttribute('position');
        const wrapper = new THREE.BufferGeometry();
        wrapper.setAttribute('position', pos);
        const n = pos.count;
        const idx = n > 65535 ? new Uint32Array(n) : new Uint16Array(n);
        for (let k = 0; k < n; k++) idx[k] = k;
        wrapper.setIndex(new THREE.BufferAttribute(idx, 1));
        source = wrapper;
      }
      mesh.geometry.__collisionBVH = new MeshBVH(source);
    }
    return { mesh, bvh: mesh.geometry.__collisionBVH };
  }));
  phase('bvh');

  // ---- Rest-pose baseline: pairs that already interpenetrate when the model is finished.
  // LDraw parts are open shells and a stud tube genuinely passes into the brick above it,
  // so without this every landed joint reads as a penetration event and the metric is
  // noise. A pair excluded here is a legal join by definition.
  const restPairs = new Set();
  const pairKey = (i, j) => (i < j ? `${i}:${j}` : `${j}:${i}`);
  entries.forEach((e, i) => {
    if (!e.restBoxUsable) return;
    entries.forEach((c, j) => {
      if (j <= i || !c.restBoxUsable) return;
      if (!e.restWorldBox.intersectsBox(c.restWorldBox)) return;
      restPairs.add(pairKey(i, j));
    });
  });
  phase('restPairs');

  // ---- Which moments to look at. Sampling in WALL-CLOCK time covers a long model very
  // unevenly (120 samples caught barely a tenth of the Vespa and reported a clean zero that
  // was really a coverage gap), so times are drawn from each part's OWN flight window. A
  // stride keeps the count sane on large models; every part in flight at a sampled moment
  // is still measured, so coverage is far wider than the stride alone suggests.
  const stride = partLimit > 0 && entries.length > partLimit ? Math.ceil(entries.length / partLimit) : 1;
  const times = new Set();
  entries.forEach((e, i) => {
    if (i % stride !== 0) return;
    const dur = durationOf(e);
    for (let s = 0; s < AUDIT_UNIFORM_SAMPLES; s++) {
      times.add(e.delay + dur * (s / (AUDIT_UNIFORM_SAMPLES - 1)) * 0.9999);
    }
    for (let s = 0; s < AUDIT_PRESNAP_SAMPLES; s++) {
      const frac = 1 - AUDIT_PRESNAP_BAND + AUDIT_PRESNAP_BAND * (s / (AUDIT_PRESNAP_SAMPLES - 1));
      times.add(e.delay + dur * frac * 0.9999);
    }
  });
  const sampleTimes = [...times].sort((a, b) => a - b);
  phase('sampleTimes');

  // ---- Penetration + trajectory sampling ----
  const perPart = entries.map((e) => ({
    name: e.part.name || e.part.uuid,
    penetrationEvents: 0,
    // Split the way this file's own comments talk about it — "build contacts" against what
    // is already assembled, "pile contacts" against pieces still waiting their turn. They
    // are not equally bad and the search does not treat them equally: brushing the heap
    // while being lifted out of it is explicitly tolerated (PILE_CLEARANCE_IGNORE_UNTIL),
    // so counting it alongside a piece driven through the finished model would measure
    // something different from what the search optimises.
    buildEvents: 0,
    pileEvents: 0,
    pileEventsTolerated: 0,   // inside the lift-out window the search ignores by design
    maxDepthLDU: 0,
    maxBuildDepthLDU: 0,
    trianglePairs: 0,
    blockers: new Set(),
    samples: [],
  }));

  const auditPairLog = [];
  window.__auditPairLog = auditPairLog;
  const movingBox = new THREE.Box3();
  const obstacleBox = new THREE.Box3();
  const worldPos = new THREE.Vector3();
  const planeScratch = new THREE.Plane();
  const bvhMatrix = new THREE.Matrix4();

  const prevPhase = assemblyPhase;
  for (const time of sampleTimes) {
    if (!window.__debugPoseAt(time)) continue;

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const dur = durationOf(e);
      const t = (time - e.delay) / dur;
      if (t <= 0 || t >= 1) continue;   // only while this part is actually in flight
      if (e.instantFallback) continue;   // tidak diterbangkan: tersembunyi sampai mendarat

      e.part.getWorldPosition(worldPos);
      perPart[i].samples.push({ t, x: worldPos.x, y: worldPos.y, z: worldPos.z });

      movingBox.setFromObject(e.part);
      if (movingBox.isEmpty()) continue;

      for (let j = 0; j < entries.length; j++) {
        if (j === i) continue;
        if (restPairs.has(pairKey(i, j))) continue;   // legal join, not a collision
        const c = entries[j];
        // Same three-state rule the collision search uses: a neighbour that has landed
        // occupies its rest box, one that has not launched is still lying in the pile, and
        // one mid-flight is skipped because two things passing in the air is not clipping.
        const stillPiled = c.delay > time;
        if (stillPiled) {
          if (!c.scatterBoxUsable) continue;
          obstacleBox.copy(c.scatterWorldBox);
        } else if (time >= c.landTimeAbs && c.restBoxUsable) {
          obstacleBox.copy(c.restWorldBox);
        } else {
          continue;
        }
        // Box overlap is NECESSARY for triangles to intersect, so this prefilter is exact
        // — it never hides a real event, and it is what makes a triangle-level metric
        // affordable on a thousand-part model.
        if (!movingBox.intersectsBox(obstacleBox)) continue;

        // Both parts are already posed by __debugPoseAt — the mover mid-flight, the
        // obstacle either at rest or still lying in the pile — so the triangle test just
        // reads their current world matrices.
        const depth = auditTrianglePenetration(bvhOf[i], bvhOf[j], bvhMatrix, planeScratch);
        if (depth.pairs > 0) {
          perPart[i].trianglePairs += depth.pairs;
          if (depth.depth > perPart[i].maxDepthLDU) perPart[i].maxDepthLDU = depth.depth;
          if (depth.depth > threshold) {
            if (auditPairLog.length < 400) auditPairLog.push({ i, j, t: +t.toFixed(3), depth: +depth.depth.toFixed(1), piled: stillPiled, fi: !!e.instantFallback, fj: !!c.instantFallback, vis: e.part.visible });
            perPart[i].penetrationEvents++;
            perPart[i].blockers.add(c.part.name || c.part.uuid);
            if (stillPiled) {
              perPart[i].pileEvents++;
              if (t < PILE_CLEARANCE_IGNORE_UNTIL) perPart[i].pileEventsTolerated++;
            } else {
              perPart[i].buildEvents++;
              if (depth.depth > perPart[i].maxBuildDepthLDU) perPart[i].maxBuildDepthLDU = depth.depth;
            }
          }
        }
      }
    }
  }
  assemblyPhase = prevPhase;
  phase('penetration');

  // ---- Detached placements: at the moment a part lands, is anything it truly touches
  // already there? Measured by real minimum surface distance at 2 LDU, identical to the
  // method the recorded per-model counts came from, so those stay directly comparable.
  const restOrder = entries.map((e, i) => i).sort((a, b) => entries[a].delay - entries[b].delay);
  let detachedGeometric = 0;
  const detachedNames = [];
  const vertsA = [];
  const vertsB = [];
  // Pose everything at rest so vertices are read at the assembled pose.
  entries.forEach((e) => { e.part.position.copy(e.toPos); e.part.quaternion.copy(e.toQuat); e.part.scale.copy(e.restScale); });   // skala juga: antrean mengecilkan keping yang menunggu
  model.updateMatrixWorld(true);
  const restVerts = new Map();
  const restBuckets = new Map();
  const vertsFor = (i) => {
    if (!restVerts.has(i)) restVerts.set(i, auditWorldVertices(entries[i].part, []));
    return restVerts.get(i);
  };
  const bucketsFor = (i) => {
    if (!restBuckets.has(i)) {
      restBuckets.set(i, auditVertexBuckets(vertsFor(i), Math.max(AUDIT_PENETRATION_THRESHOLD_LDU, 1e-3)));
    }
    return restBuckets.get(i);
  };
  for (let k = 0; k < restOrder.length; k++) {
    const i = restOrder[k];
    const e = entries[i];
    if (!e.restBoxUsable) continue;
    let attached = false;
    for (let m = 0; m < k && !attached; m++) {
      const j = restOrder[m];
      const c = entries[j];
      if (!c.restBoxUsable) continue;
      obstacleBox.copy(c.restWorldBox).expandByScalar(AUDIT_PENETRATION_THRESHOLD_LDU);
      if (!obstacleBox.intersectsBox(e.restWorldBox)) continue;
      const d = auditMinVertexDistance(vertsFor(i), vertsFor(j), bucketsFor(j), AUDIT_PENETRATION_THRESHOLD_LDU);
      if (d <= AUDIT_PENETRATION_THRESHOLD_LDU) attached = true;
    }
    if (!attached && k > 0) {
      detachedGeometric++;
      if (detachedNames.length < 40) detachedNames.push(e.part.name || e.part.uuid);
    }
  }

  phase('detached');

  // ---- Trajectory metrics, derived from the sampled positions rather than re-deriving
  // the curve: a probe that duplicates the curve maths has already been wrong here.
  const straightness = [];   // one worst-swing figure per part
  const peakOverMean = [];
  // Sample times are the UNION of every part's own schedule, so an individual part sees
  // them at irregular spacing — sometimes two moments a hair apart. A segment spanning
  // almost no time gives a meaningless speed, and one spanning almost no distance gives a
  // meaningless direction, so both metrics have to be built on adequately-spaced samples
  // rather than on whatever the union happened to contain.
  const MIN_SAMPLE_DT = 1 / (AUDIT_UNIFORM_SAMPLES * 2);
  perPart.forEach((p) => {
    const all = p.samples.sort((a, b) => a.t - b.t);
    if (all.length < 4) return;
    // Greedy decimation to a floor on spacing, always keeping the last sample so the
    // arrival direction is still measured at the very end of the flight.
    const s = [all[0]];
    for (let k = 1; k < all.length; k++) {
      if (all[k].t - s[s.length - 1].t >= MIN_SAMPLE_DT) s.push(all[k]);
    }
    if (s[s.length - 1] !== all[all.length - 1]) s.push(all[all.length - 1]);
    if (s.length < 4) return;

    const segs = [];
    for (let k = 1; k < s.length; k++) {
      const dx = s[k].x - s[k - 1].x, dy = s[k].y - s[k - 1].y, dz = s[k].z - s[k - 1].z;
      const len = Math.hypot(dx, dy, dz);
      const dt = s[k].t - s[k - 1].t;
      segs.push({ len, dt, dir: len > 0 ? [dx / len, dy / len, dz / len] : null });
    }
    const total = segs.reduce((a, b) => a + b.len, 0);
    if (total <= 1e-6) return;
    // A direction is only trusted from a segment that actually covers ground. Without this
    // floor a sub-LDU segment's rounding noise reads as a 70 degree swing.
    const minDirLen = total * 0.005;

    // Run-in straightness: over the final 12% of DISTANCE, how far does the direction of
    // travel swing from the direction it finally arrives on? The generous stand-off is
    // justified above by the claim that this run-in is nearly straight along the connection
    // axis; this is the first number that actually checks it.
    // The arrival direction: the last segment long enough to define one.
    let finalDir = null;
    for (let k = segs.length - 1; k >= 0 && finalDir === null; k--) {
      if (segs[k].dir && segs[k].len >= minDirLen) finalDir = segs[k].dir;
    }
    if (finalDir) {
      let acc = 0;
      let worst = 0;
      for (let k = segs.length - 1; k >= 0 && acc < total * 0.12; k--) {
        acc += segs[k].len;
        const d = segs[k].dir;
        if (!d || segs[k].len < minDirLen) continue;
        const dot = THREE.MathUtils.clamp(d[0] * finalDir[0] + d[1] * finalDir[1] + d[2] * finalDir[2], -1, 1);
        const deg = THREE.MathUtils.radToDeg(Math.acos(dot));
        if (deg > worst) worst = deg;
      }
      straightness.push(worst);
      p.runInSwingDeg = +worst.toFixed(2);
    }

    const speeds = segs.filter((x) => x.dt > 1e-9).map((x) => x.len / x.dt);
    if (speeds.length) {
      const mean = speeds.reduce((a, b) => a + b, 0) / speeds.length;
      if (mean > 1e-9) peakOverMean.push(Math.max(...speeds) / mean);
    }
  });

  // ---- Smoothness of the sequence: how far each piece's clearance jumps from the piece
  // placed before it. Defined exactly as the recorded 0.555 / 0.302 / 0.190 figures were,
  // so those stay comparable.
  const byDelay = [...entries].sort((a, b) => a.delay - b.delay);
  const arcBase = explodeState.arcHeight || 1;
  const jumps = [];
  for (let k = 1; k < byDelay.length; k++) {
    jumps.push(Math.abs((byDelay[k].liftHeight || 0) - (byDelay[k - 1].liftHeight || 0)) / arcBase);
  }

  // p95 alongside max, because one pathological piece should not be able to hide what the
  // typical piece is doing — the mistake a single max-only figure invites.
  const stat = (arr) => {
    if (!arr.length) return { mean: 0, p95: 0, max: 0, min: 0 };
    const sorted = [...arr].sort((a, b) => a - b);
    const at = (f) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * f))];
    return {
      mean: +(arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(4),
      p95: +at(0.95).toFixed(4),
      max: +sorted[sorted.length - 1].toFixed(4),
      min: +sorted[0].toFixed(4),
    };
  };

  const totalEvents = perPart.reduce((a, p) => a + p.penetrationEvents, 0);
  const worst = perPart.filter((p) => p.penetrationEvents > 0)
    .sort((a, b) => b.maxBuildDepthLDU - a.maxBuildDepthLDU || b.maxDepthLDU - a.maxDepthLDU).slice(0, 20)
    .map((p) => ({
      name: p.name, events: p.penetrationEvents, build: p.buildEvents, pile: p.pileEvents,
      maxDepthLDU: +p.maxDepthLDU.toFixed(2), maxBuildDepthLDU: +p.maxBuildDepthLDU.toFixed(2),
      blockers: [...p.blockers].slice(0, 5),
    }));
  const worstSwing = perPart.filter((p) => p.runInSwingDeg !== undefined)
    .sort((a, b) => b.runInSwingDeg - a.runInSwingDeg).slice(0, 10)
    .map((p) => ({ name: p.name, swingDeg: p.runInSwingDeg }));

  // restore the scattered/prepared pose the audit disturbed
  entries.forEach((e) => { e.part.position.copy(e.fromPos); e.part.quaternion.copy(e.fromQuat);  updatePartShadow(e); });
  model.updateMatrixWorld(true);

  return {
    label: opts.label || '',
    parts: entries.length,
    partsSampled: perPart.filter((p) => p.samples.length).length,
    sampleTimes: sampleTimes.length,
    stride,
    thresholdLDU: threshold,
    graphMode: connectorGraphMode,
    proxyShape: collisionProxyShape,
    presnap: presnapEnabled,
    axisMode: connectionAxisMode,
    clearanceLdu: collisionClearanceLdu,
    mating: lastMatingStats,
    // How many pieces fly in along a known mating axis rather than a guessed cardinal one.
    connectionAxisParts: lastConnectionAxisCount,
    rodAxisDisagreements: rodAxisDisagreements.length,
    phases,
    // Depth here is a local-plane distance, not a true Minkowski penetration depth: for a
    // near-tangential pair it can be off by roughly half the larger triangle's edge, i.e.
    // +/-2-4 LDU on typical LDraw primitives, and tessellated curves add ~0.5 LDU of
    // sagitta. Trustworthy as a comparative count of events above the threshold. NOT
    // trustworthy as an absolute "zero clipping" claim. Compare only at equal sample density.
    penetrationEvents: totalEvents,
    penetrationParts: perPart.filter((p) => p.penetrationEvents > 0).length,
    // The number that matters most: a piece driven through the model that is already built.
    buildEvents: perPart.reduce((a, p) => a + p.buildEvents, 0),
    buildParts: perPart.filter((p) => p.buildEvents > 0).length,
    maxBuildDepthLDU: +Math.max(0, ...perPart.map((p) => p.maxBuildDepthLDU)).toFixed(2),
    pileEvents: perPart.reduce((a, p) => a + p.pileEvents, 0),
    // Reported separately rather than dropped, so the exemption stays visible instead of
    // being quietly baked into the total.
    pileEventsTolerated: perPart.reduce((a, p) => a + p.pileEventsTolerated, 0),
    maxDepthLDU: +Math.max(0, ...perPart.map((p) => p.maxDepthLDU)).toFixed(2),
    // Reported alongside the depth so a change in EXTENT stays visible separately from a
    // change in how deep any one contact goes.
    intersectingTrianglePairs: perPart.reduce((a, p) => a + p.trianglePairs, 0),
    detachedGeometric,
    detachedNames,
    // How many pieces the exact-geometry search revealed in place rather than flew, because
    // no candidate route survived real-triangle verification. See exactVerifyCandidate.
    exactVerifyLoaded: !!MeshBVHClass,
    instantFallbackCount: entries.filter((e) => e.instantFallback).length,
    // How far the direction of travel swings over the final 12% of DISTANCE. The generous
    // stand-off is justified above by the claim that this run-in is nearly straight along
    // the connection axis; this is the first number that checks it, and on the baseline it
    // does not hold for every piece — the shortened-stand-off candidates the search falls
    // back to are exactly the shallow diagonal the comment there warns about.
    runInSwingDeg: stat(straightness),
    peakOverMeanSpeed: stat(peakOverMean),
    liftJump: stat(jumps),
    unattachedPlacements: lastUnattachedPlacements,
    axialParts: lastAxialPartCount,
    detours: lastDetourCount,
    contactsChecked: lastContactVerify.checked,
    contactsDropped: lastContactVerify.dropped,
    contactVerifyMs: lastContactVerify.ms,
    sealedInBefore: lastSealedBefore,
    sealedIn: lastSealedInCount,
    promotions: lastPromotions,
    assemblyConflicts: lastAssemblyConflicts.length,
    assemblyConflictsByReason: lastAssemblyConflicts.reduce((acc, c) => {
      acc[c.reason] = (acc[c.reason] || 0) + 1;
      return acc;
    }, {}),
    ms: Math.round(performance.now() - t0),
    worst,
    worstSwing,
  };
};

// Triangle-level test between two parts at their CURRENT world poses. Returns the number of
// intersecting triangle pairs and the deepest penetration among them. Depth per pair is the
// smaller of the two one-sided plane depths, which is the cheaper direction to separate.
function auditTrianglePenetration(meshesA, meshesB, matrixScratch, planeScratch) {
  let pairs = 0;
  let deepest = 0;
  for (const a of meshesA) {
    a.mesh.updateWorldMatrix(true, false);
    for (const b of meshesB) {
      b.mesh.updateWorldMatrix(true, false);
      // b's local frame expressed in a's, which is what bvhcast wants.
      matrixScratch.copy(a.mesh.matrixWorld).invert().multiply(b.mesh.matrixWorld);
      a.bvh.bvhcast(b.bvh, matrixScratch, {
        intersectsTriangles(tri1, tri2) {
          // bvhcast memanggil ini untuk SETIAP pasangan segitiga di daun yang kotaknya beririsan, bukan hanya yang benar-benar
          // berpotongan. Tanpa filter ini, pasangan yang saling menyilang bidang tapi tidak bersentuhan dihitung "menembus" dengan
          // kedalaman bidang tak hingga (razor-edge: bersentuhan saja terbaca 40 LDU, dan satu kejadian terbaca 999.640 LDU).
          if (AUDIT_REQUIRE_REAL_INTERSECTION && !tri1.intersectsTriangle(tri2, undefined, true)) return false;
          pairs++;
          // How far each triangle's vertices lie behind the other's plane.
          let d1 = 0;
          tri2.getPlane(planeScratch);
          [tri1.a, tri1.b, tri1.c].forEach((v) => {
            const d = -planeScratch.distanceToPoint(v);
            if (d > d1) d1 = d;
          });
          let d2 = 0;
          tri1.getPlane(planeScratch);
          [tri2.a, tri2.b, tri2.c].forEach((v) => {
            const d = -planeScratch.distanceToPoint(v);
            if (d > d2) d2 = d;
          });
          const d = Math.min(d1, d2);
          if (d > deepest) deepest = d;
          return false; // keep counting; we want the extent, not just the first hit
        },
      });
    }
  }
  return { pairs, depth: deepest };
}

// --- Bayangan hanya untuk keping yang sudah dekat tempatnya ---
//
// Pada gaya rakit "hujan" setiap keping menunggu jauh di atas titik pasangnya, dan
// arah cahaya miring (LIGHT_DIR sekitar 200/300/200), jadi bayangannya jatuh ke
// lantai TERGESER jauh dari tempat kepingnya akan mendarat. Hasilnya lantai penuh
// bercak gelap yang tidak berhubungan dengan apa pun yang terlihat - dan bercak itu
// sudah ada sejak sebelum animasinya dimulai, bukan hanya selama terbang.
//
// Keping berhenti menyumbang bayangan selama masih tinggi, dan mulai menyumbang lagi
// begitu turun mendekati tempatnya - jadi bayangan muncul tepat saat ia bermakna,
// yaitu ketika keping benar-benar sedang dipasang.
//
// Ambangnya relatif terhadap ukuran model, bukan LDU tetap: pada model kecil 0,35 x
// ukuran model masih beberapa keping tingginya, pada model besar ia ikut membesar.
// Tata letak selain hujan meletakkan keping DI LANTAI, lebih rendah dari posisi
// akhirnya, jadi selisih tingginya negatif dan bayangannya menyala seperti biasa -
// tidak ada yang berubah untuk mereka.
const AIRBORNE_SHADOW_HEIGHT_FACTOR = 0.35;
// Pada hujan ambang itu terlalu longgar: keping yang sudah turun ke bawah 0,35 x ukuran model
// masih melayang beberapa keping tingginya, dan bayangannya (tergeser jauh oleh cahaya miring)
// tampak di lantai tanpa keping pemiliknya - terukur pada Iron Man, bercak abu-abu di lantai
// selama jatuh. Untuk hujan bayangan baru menyala pada jarak satu-dua keping dari tempatnya,
// sehingga jatuhnya terlihat bersih dan bayangan muncul saat keping benar-benar mendarat.
const RAIN_SHADOW_HEIGHT_FACTOR = 0.06;

function setPartCastShadow(e, on) {
  // Hanya ditulis saat BERUBAH. Menelusuri mesh tiap keping tiap frame pada model
  // seribu keping adalah kerja sia-sia yang besar, dan tiap penulisan menandai peta
  // bayangan perlu dihitung ulang.
  if (e.shadowOn === on) return;
  e.shadowOn = on;
  e.part.traverse((n) => { if (n.isMesh) n.castShadow = on; });
}

function updatePartShadow(e) {
  // Tingginya diukur di RUANG DUNIA. Versi sebelumnya membandingkan sumbu y lokal
  // (toPos.y - position.y, tandanya terbalik karena grup model diputar 180 derajat pada X),
  // dan itu hanya benar untuk keping yang induknya tidak diputar. Keping di dalam sub-model
  // yang diputar melayang di sepanjang sumbu LAIN (terukur pada Iron Man: position.x = -248
  // dengan y = 0), sehingga dianggap sudah di tempatnya dan bayangannya menyala walau
  // kepingnya jauh di atas layar - bercak abu-abu di lantai tanpa keping pemiliknya.
  // Selisih posisi diubah lewat bagian linear matrixWorld induk; translasinya saling
  // meniadakan, dan komponen y hasilnya adalah tinggi di atas titik pasang dalam dunia.
  const parent = e.part.parent;
  let above;
  if (parent) {
    const m = parent.matrixWorld.elements;
    const dx = e.part.position.x - e.toPos.x;
    const dy = e.part.position.y - e.toPos.y;
    const dz = e.part.position.z - e.toPos.z;
    above = m[1] * dx + m[5] * dy + m[9] * dz;
  } else {
    above = e.part.position.y - e.toPos.y;
  }
  const factor = buildStyleEl.value === 'rain' ? RAIN_SHADOW_HEIGHT_FACTOR : AIRBORNE_SHADOW_HEIGHT_FACTOR;
  setPartCastShadow(e, above <= modelMaxDim * factor);
}

const BIG_MODEL_PART_COUNT = 300;
let shadowFrameCounter = 0;
// Uji tembus: bila diisi, hanya keping-keping ini yang di-pose (sisanya dibiarkan apa adanya) dan langkah berhenti sebelum
// kamera/turntable. Memose seluruh model tiap titik waktu adalah biaya terbesar pemeriksaan tembus.
let stepOnly = null;
function stepSimulation(dt, isRecordingStep) {
  const isFollowing = cameraFollowEl.checked && assemblyPhase === 'playing';
  const activeBuildPreset = BUILD_STYLE_PRESETS[buildStyleEl.value];
  // "Gaya terbang" is its own independent choice from the build style (pacing/camera)
  // and scatter layout (starting positions) dropdowns — any of the 5 build styles can
  // be paired with any of these 3 in-flight motions.
  const flightStyle = flightStyleEl.value;
  const instantSnap = !!(activeBuildPreset && activeBuildPreset.instantSnap);
  const spinInTransit = flightStyle === 'spin';
  const easeFn = EASING_FNS[(activeBuildPreset && activeBuildPreset.easing) || 'smoothstep'] || easeAssembly;

  if (assemblyPhase === 'playing') {
    explodeState.elapsed += dt;
    let allDone = true;
    explodeParts.forEach((e) => {
      if (stepOnly && !stepOnly.has(e)) return;
      const partDuration = perPartDuration * (e.durationScale || 1);
      const t = THREE.MathUtils.clamp((explodeState.elapsed - e.delay) / partDuration, 0, 1);
      if (t < 1) allDone = false;
      if (t >= 1 && !e.landed) {
        e.landed = true;
        e.landTime = explodeState.elapsed;
        playSnapSound();
      }
      // Sudah mendarat berarti sudah di tempatnya: selalu menyumbang bayangan, tanpa
      // dinilai ulang. Penilaian di bawah memakai posisi frame SEBELUMNYA, jadi keping yang
      // melewati ambang tepat di frame terakhir tidak pernah dinilai ulang - loop berhenti
      // jalan setelahnya, dan kepingnya selesai tanpa bayangan. Terukur: 1 dari 48. Percobaan
      // pertama menambahkan penyalaan paksa di dalam blok pendaratan di atas dan justru
      // membuatnya 2 dari 48, karena baris ini menimpanya kembali pada frame yang sama.
      if (e.landed) setPartCastShadow(e, true);
      else updatePartShadow(e);
      // Instant snap: absent, then present and finished. No interpolation of any kind, so the
      // position and orientation are exactly the assembled ones from the first frame the part
      // is visible — nothing to overlap, nothing to pass through, nothing to reorient.
      if (instantSnap || e.instantFallback) {
        // Keping fallback (tidak diterbangkan) baru muncul saat mendarat, bukan di awal jendela waktunya: di awal, keping yang
        // menjadi penyangganya (satu kelompok "keping sekaligus") masih terbang, jadi ia tampak melayang tanpa tumpuan.
        // Pengukuran juga memperlakukannya sebagai penghalang baru sesudah mendarat.
        if (t <= 0 || (e.instantFallback && !instantSnap && t < 1)) { e.part.visible = false; return; }
        e.part.visible = true;
        if (!e.landed) {
          e.landed = true;
          e.landTime = explodeState.elapsed;
          playSnapSound();
        }
        e.part.position.copy(e.toPos);
        // The click, as a brief growth in SCALE rather than position. Scale is the one channel
        // that cannot move the part off its spot or out of its orientation, so the piece reads
        // as being pressed home while staying exactly where it belongs — and it grows INTO
        // full size rather than past it, so it never occupies space the finished model does
        // not. Squared falloff so it arrives softly instead of stopping dead.
        const settle = THREE.MathUtils.clamp(
          (explodeState.elapsed - e.landTime) / INSTANT_SNAP_SETTLE, 0, 1
        );
        const remaining = 1 - settle;
        e.part.quaternion.copy(e.toQuat);
        if (instantSnapFlipEl.checked && remaining > 0) {
          // Linear in `remaining`, not squared like the scale — the flip is meant to read as a
          // fast spin that arrives, not a soft settle, so it should still be turning quickly
          // right up to the moment it snaps flush with toQuat.
          instantFlipQuat.setFromAxisAngle(spinAxisFor(e), INSTANT_SNAP_FLIP_ANGLE * remaining);
          e.part.quaternion.multiply(instantFlipQuat);
        }
        e.part.scale.copy(e.restScale).multiplyScalar(1 - INSTANT_SNAP_UNDERSIZE * remaining * remaining);
        return;
      }

      // Hujan: tidak terlihat sampai gilirannya (lihat BUILD_STYLE_PRESETS.rain).
      if (activeBuildPreset && activeBuildPreset.hideUntilTurn) {
        if (t <= 0) { e.part.visible = false; return; }
        e.part.visible = true;
      }
      // Antrean: keping muncul di slotnya menjelang giliran (queueAppearAt), bukan sejak awal.
      if (e.queueAppearAt !== undefined && t <= 0) {
        if (explodeState.elapsed < e.queueAppearAt) { e.part.visible = false; return; }
        e.part.visible = true;
      }
      const eased = flightProgressOf(e, t, easeFn);
      // Cubic Bezier through the part's own precomputed control points: lifted out of the
      // pile by the first, brought in along its actual connection axis by the second (see
      // buildFlightPaths / computeApproachDirections). Endpoints are the untouched scatter
      // and rest poses, so landing/snap timing is exactly as before.
      if (e.ctrl1) {
        // Eased progress is a fraction of the DISTANCE, mapped to the curve parameter that
        // has covered it, so the piece keeps an even pace along the curve instead of
        // crawling through the middle and rushing the end (see buildArcLengthTable).
        evaluatePath(e.part.position, e, arcProgressToParam(e, eased), false);
      } else {
        e.part.position.lerpVectors(e.fromPos, e.toPos, eased);
      }
      if (flightStyle === 'float' && t < 1) {
        // Shared with the collision search (see flightBobOffset) so the path it scores is
        // the path this poses.
        e.part.position.addScaledVector(e.localUp, flightBobOffset(e, eased, flightStyle, explodeState.arcHeight));
      }
      e.part.quaternion.slerpQuaternions(e.fromQuat, e.toQuat, rotationProgress(eased));
      // Skala dikembalikan ke ukuran dasar tiap langkah. Tanpa ini efek "muncul membesar" di bawah (multiplyScalar pada skala
      // yang sedang ada) menumpuk tiap frame dan menciutkan keping antrean sampai nyaris nol dan tidak pernah pulih.
      if (!e.rackScale0) e.part.scale.copy(e.restScale);
      if (e.rackScale0) {
        // Rak komponen: keping keluar dari sel dengan ukuran gambar rak lalu mencapai ukuran aslinya.
        const u = THREE.MathUtils.smoothstep(t, 0, RACK_START_SCALE_DONE);
        e.part.scale.copy(e.restScale).multiplyScalar(THREE.MathUtils.lerp(e.rackScale0, 1, u));
      }
      if (e.queueAppearAt !== undefined && t <= 0 && e.queueAppearAt >= 0) {
        // muncul dengan membesar sebentar
        const pop = easeOutBack(THREE.MathUtils.clamp((explodeState.elapsed - e.queueAppearAt) / 0.35, 0, 1));
        e.part.scale.multiplyScalar(Math.max(0.001, pop));
      }
      if (spinInTransit && t < 1) {
        // Tapers to zero by ROTATION_COMPLETE_AT rather than riding to t=1: the plain
        // (1-eased) falloff left ~80-90 degrees of extra tumble at eased 0.8, right as the
        // part closes on its landing spot beside already-placed neighbours. The base slerp
        // now finishes at that same point, so the entire final run-in happens at the part's
        // exact final orientation.
        spinTransitQuat.setFromAxisAngle(spinAxisFor(e), spinAngleAt(eased));
        e.part.quaternion.multiply(spinTransitQuat);
      }
      if (e.landed) applyLandingBounce(e);
    });
    if (stepOnly) return;

    if (rack.active) { updateRack(explodeState.elapsed); updateRackCables(explodeState.elapsed); }

    if (isTurntableMode()) {
      // Kamera tidak disentuh sama sekali; hanya piringan (model) yang berputar.
      applyTurntable(evaluateTurntableAz(explodeState.elapsed));
    } else if (cameraFollowEl.checked) {
      // Where the pre-planned POSITION schedule says to look right now — already easing toward
      // whichever stop is next well before the piece that needs it actually arrives, see
      // buildCameraWaypoints above. The bounding-box CENTER of the parts folded into that stop,
      // not any one part's raw origin/pivot point (getRestWorldPosition) — an LDraw part's
      // pivot is often at a corner or edge, not its visual middle, so aiming at the pivot could
      // point the camera almost edge-on into its own surface at close range for a large flat
      // part (a baseplate, say) — the "camera is basically touching a wall of studs" shot users
      // actually saw, not a comfortable framing bug from distance alone.
      //
      // The ORBIT schedule is evaluated separately (deliberately not tied to whether this call
      // succeeds) because it clusters far more loosely than position does — see the two
      // schedules' comment above — so scheduledViewDir keeps updating even across a stretch
      // where the position schedule is sitting still on one stop.
      const cameraGated = isCameraGateActive(explodeState.elapsed);
      evaluateOrbitSchedule(explodeState.elapsed, scheduledViewDir);
      if (evaluatePositionSchedule(explodeState.elapsed, followWorldPos)) {
        // This control is intentionally treated as camera responsiveness. A low value
        // means a slower operator-like pan; it never multiplies jump distance into an
        // uncapped whip-pan.
        const responsiveness = parseFloat(followSmoothnessEl.value);

        const isSoftFollow = cameraFollowModeEl.value === 'soft';
        // Soft mode keeps some visual context around the assembly center. Tracking
        // only 42% of the part offset makes front-to-back switches readable without
        // forcing the entire shot to chase every brick across the model.
        const isFrameShot = cameraFollowModeEl.value === 'frame';
        if (isFrameShot) {
          // Closeup rakitan: bingkai kotak bagian yang sudah mulai terpasang (tujuan akhirnya, bukan
          // posisi terbangnya), supaya kamera tidak ikut tersentak oleh keping yang melintas.
          frameBuiltBox.makeEmpty();
          explodeParts.forEach((e) => {
            if (e.delay <= explodeState.elapsed && e.restBoxUsable !== false && e.restWorldBox && !e.restWorldBox.isEmpty()) frameBuiltBox.union(e.restWorldBox);
          });
          if (frameBuiltBox.isEmpty()) frameBuiltBox.setFromCenterAndSize(followWorldPos, new THREE.Vector3(1, 1, 1));
          if (queueLayoutActive && !queueFrameBox.isEmpty()) frameBuiltBox.union(queueFrameBox);
          frameBuiltBox.getCenter(followFocusTarget);
          followFocusTarget.lerp(followWorldPos, 0.25);
          const r = frameBuiltBox.getSize(_frameSize).length() / 2;
          const tanV = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
          const tanMin = Math.min(tanV, tanV * camera.aspect);
          const wantDist = THREE.MathUtils.clamp((r * 1.12) / (tanMin * 0.9), modelMaxDim * 0.12, modelMaxDim * 2.5) * (parseFloat(followZoomEl.value) / 1.2);
          frameDist = frameDist === null ? wantDist : THREE.MathUtils.lerp(frameDist, wantDist, 1 - Math.exp(-dt * 1.6));
        } else {
        followFocusTarget.copy(followCenterWorld);
        followFocusTarget.lerp(followWorldPos, isSoftFollow ? 0.42 : 1);
        }
        followFocusTarget.y = Math.max(followFocusTarget.y, ground.position.y);
        if (lockGroundOrbitEl.checked) {
          followFocusTarget.y = Math.max(
            followFocusTarget.y,
            ground.position.y + modelMaxDim * 0.12
          );
        }

        let justInitializedFollow = false;
        if (!followSmoothedInit) {
          // Start already framed on the first active part instead of the stale
          // pre-play `controls.target` (often the wide auto-fit establishing shot) —
          // otherwise several parts install and land before the multi-second lerp
          // below actually catches up, and they go by essentially unseen up close.
          followSmoothed.copy(followFocusTarget);
          followSmoothedInit = true;
          justInitializedFollow = true;
        } else {
          // Cap travel in world units per second. Exponential lerp alone moves faster
          // for a larger jump, which is exactly why distant part switches felt tricky.
          // Selama jendela pindah shot, jadwal sendiri sudah menghaluskan gerakan dalam waktu
          // tetap (rakitan berhenti, jadi tidak ada yang ditonton) - batas kecepatan di sini
          // justru membuat kamera tidak pernah sampai sebelum keping berikutnya terbang.
          if (cameraGated) {
            followSmoothed.copy(followFocusTarget);
          } else {
            const maxPanSpeed = modelMaxDim * (isFrameShot ? 1.2 : (isSoftFollow ? 0.16 : 0.32)) * responsiveness;
            followStep.copy(followFocusTarget).sub(followSmoothed);
            followStep.clampLength(0, maxPanSpeed * dt);
            followSmoothed.add(followStep);
          }
        }

        // Orbit round to the side the work is actually on, instead of holding one fixed
        // side for the whole build. Holding it fixed was a deliberate earlier choice — it
        // avoided a camera that snapped direction on every brick — but it left the shot
        // only ever sliding left and right across the model, so a piece going on at the
        // back was watched through everything in front of it.
        //
        // What makes that watchable rather than dizzying is not refusing to turn, it is
        // limiting how FAST the turn happens: the direction is eased toward the active
        // piece's side, and the step is capped in radians per second, so the camera drifts
        // around the model like an operator walking round it. Individual bricks come and go
        // far quicker than the cap allows, so it never snaps to each one — it follows the
        // general migration of the work.
        // The schedule already carries a stable, per-stop view direction (see
        // buildCameraWaypoints) — elevation floor included, adapted to whether that stop's
        // parts actually arrive from above or from the side. Only a defensive re-clamp here,
        // in case two stops' directions were far enough apart in azimuth for the slerp between
        // them to dip under the hard floor partway through — the schedule itself never places
        // a stop below it, so this should rarely if ever actually bind.
        viewDirTarget.copy(scheduledViewDir);
        if (viewDirTarget.lengthSq() > 1e-6) {
          viewDirTarget.normalize();
          viewDirTarget.y = Math.max(viewDirTarget.y, isFrameShot ? 0.7 : FOLLOW_MIN_ELEVATION_HARD);
          viewDirTarget.normalize();
          const maxTurn = FOLLOW_TURN_RATE * responsiveness * dt;
          const angle = followViewDir.angleTo(viewDirTarget);
          if (cameraGated) {
            followViewDir.copy(viewDirTarget);
          } else if (angle > 1e-4) {
            // Rotating by a capped angle rather than lerping the vector keeps the turn
            // rate honest — a plain lerp swings fastest exactly when the jump is largest,
            // which is the disorienting case.
            const t = Math.min(1, maxTurn / angle);
            followViewDir.lerp(viewDirTarget, t).normalize();
          }
        }

        const desiredCamPos = followSmoothed.clone().addScaledVector(followViewDir, isFrameShot && frameDist !== null ? frameDist : followCloseDistance);
        // The floor is a hard limit, not a preference.
        //
        // This clamp used to sit behind the "kunci orbit di atas lantai" checkbox along with
        // the elevation floor below, so turning that off let the follow camera sink to a
        // MEDIAN elevation of -1.2 degrees and a 5th percentile of -19 — under its own subject,
        // looking up through the ground. There is no shot down there: the floor is a
        // single-sided plane, so from beneath it the model is standing on nothing.
        //
        // The checkbox keeps its job of holding an elevated, broadcast-like angle. It no longer
        // gets to authorise going underground.
        desiredCamPos.y = Math.max(desiredCamPos.y, ground.position.y + modelMaxDim * 0.05);
        if (lockGroundOrbitEl.checked) {
          desiredCamPos.y = Math.max(desiredCamPos.y, ground.position.y + modelMaxDim * 0.25);
        }
        // Faster than the target-point easing above (which is what gives the smooth
        // "broadcast camera" panning between bricks). If the camera's distance from
        // that point converged this slowly too, it would rarely catch up to
        // `followCloseDistance` before the next brick becomes active (each stays
        // "active" for well under a second) — making the zoom slider look like it does
        // nothing, since the camera was always still mid-transition, never settled.
        // Frame-rate-independent damping keeps recordings and live preview equally
        // smooth. The target leads gently; the camera then settles behind it.
        if (justInitializedFollow) {
          controls.target.copy(followSmoothed);
          camera.position.copy(desiredCamPos);
        } else {
          // Saat rakitan berhenti untuk pindah shot, kamera mengejar jadwal rapat supaya sudah
          // benar-benar diam di posisi baru sebelum keping pertama di sana terbang.
          const followLerp = cameraGated
            ? 1 - Math.exp(-dt * 6)
            : 1 - Math.exp(-dt * (isFrameShot ? 4.5 : (isSoftFollow ? 2.2 : 3.2)) * responsiveness);
          controls.target.lerp(followSmoothed, followLerp);
          camera.position.lerp(desiredCamPos, followLerp);
        }

        camera.near = followNear;
        camera.updateProjectionMatrix();
      }
    }

    if (allDone) {
      assemblyPhase = 'done';
      // One last shadow refresh for the finished pose. The per-frame request further
      // down is gated on assemblyPhase === 'playing', and the phase flips to 'done'
      // right here — BEFORE that check runs — so without this the final frame's
      // shadow would be left showing the previous pose, freezing a slightly stale
      // shadow under the completed model (only noticeable now that autoUpdate is off).
      renderer.shadowMap.needsUpdate = true;
      updatePlayPauseButton();
      playCompletionSound();
      if (cameraFollowEl.checked && !revealEnabledEl.checked) {
        // only snap to a wide auto-fit view here when there's no reveal sweep about
        // to take over right after — otherwise this fires an instant zoom-out the
        // moment assembly finishes, then the reveal sweep captures THAT (already
        // changed) distance, defeating the point of preserving the follow-cam's zoom
        frameCameraToBox(new THREE.Box3().setFromObject(model));
      }
      // else: no camera adjustment needed — prepareAssembly() already anchored
      // controls.target correctly (whole model or selected subset) at the start of
      // this run, and it hasn't moved since; forcing it back to world origin here
      // used to cause a jarring snap, especially for a partial ("Rakit yang dipilih")
      // assembly whose true center isn't at the origin.
      if (mediaRecorder && mediaRecorder.state !== 'inactive') {
        // recording keeps going on purpose — the user may want a few extra seconds of
        // the finished model (e.g. a slow rotate) before manually pressing "Berhenti
        // rekam" themselves, instead of the take getting cut the instant the last
        // brick lands
        setStatus('Rakitan selesai. Rekaman masih berjalan — tekan "Berhenti rekam" kalau sudah cukup.', 'recording');
      } else {
        setStatus('Model dimuat. Siap direkam.', 'ready');
      }

      // Rak komponen: kamera dulu meluncur ke tengah, baru reveal (kalau menyala) mulai dari pose yang sudah di tengah.
      if (rack.active) startRackCenter(() => { if (rackSpinEl && rackSpinEl.checked) startRackSpin(startRevealSequence); else startRevealSequence(); });
      else startRevealSequence(); // "makeover" showcase — sweeps around the finished model
    }
  }

  stepRackCenter(dt);
  stepRackSpin(dt);
  stepReveal(dt);

  // The turntable deliberately yields to the two camera motions that would compound with
  // it. That is the right behaviour — but it used to be invisible: with the defaults having
  // both Cinematic Camera and the reveal sweep on, ticking "Putar otomatis" did nothing for
  // almost the whole recordable window and looked simply broken. So the state is now shown
  // rather than only enforced (see syncAutoRotateAvailability).
  const rotationSuppressed = isFollowing || revealActive || (rack.active && (assemblyPhase === 'playing' || assemblyPhase === 'paused'));
  if (autoRotateEl.checked && !rotationSuppressed) {
    rotationPivot.rotation.y += dt * parseFloat(speedEl.value);
  }
  syncAutoRotateAvailability(rotationSuppressed);

  // autoUpdate is deliberately OFF (see the renderer setup for the measured reason), so
  // this is now the sole per-frame driver of shadow refreshes: exactly the cases where
  // geometry genuinely moved this frame. Camera-only motion (orbiting, the reveal sweep,
  // the follow cam) intentionally falls through and reuses the existing shadow atlas,
  // which is what keeps those interactions cheap.
  // Model besar: selang satu frame. Satu pembaruan atlas untuk 1000+ keping adalah salah satu
  // dari dua biaya terbesar per frame, dan keping bergerak sedikit sekali antar-frame, jadi
  // bayangan yang tertinggal satu frame tidak terlihat. Rekaman tetap diperbarui tiap langkah.
  if (assemblyPhase === 'playing' || isRecordingStep || autoRotateEl.checked) {
    shadowFrameCounter += 1;
    const bigModel = explodeParts.length > BIG_MODEL_PART_COUNT;
    if (!bigModel || isRecordingStep || shadowFrameCounter % 2 === 0) renderer.shadowMap.needsUpdate = true;
  }

  // frozen during the reveal sweep on purpose: the camera swings through several
  // very different angles there, and a billboard chasing it every frame would make
  // the watermark spin/reorient distractingly along with the showcase instead of
  // just sitting still like a normal part of the scene
  //
  // "custom" lies flat on the ground exactly like "floor" (see updateWatermark) - it must be
  // excluded here too, or this billboard step overwrites that flat rotation every single
  // frame with one that faces the camera instead, undoing it right after it's set.
  if (watermarkMesh && watermarkMesh.userData.placement !== 'floor' && watermarkMesh.userData.placement !== 'custom' && !revealActive) {
    watermarkMesh.quaternion.copy(camera.quaternion);
  }
}

// --- PNG export -----------------------------------------------------------------------
// Sharp output without a heavy file, which are usually opposing goals for PNG: it is
// lossless, so its size is driven by how much fine detail there is to encode, and the
// obvious way to get a sharp image — render at the output size with antialiasing — leaves
// exactly the kind of high-frequency edge noise that compresses worst.
//
// So the image is rendered LARGER than it is saved and then shrunk. Downsampling averages
// several rendered pixels into each saved one, which both resolves edges better than
// multisampling at the output size and leaves fewer distinct colours along them, so the
// result is simultaneously cleaner and smaller.
//
// Measured on Iron Man: 76 KB at 1920x1080 and 618 KB at 3840x2160. Resolution is the only
// real lever on the size — a transparent background was expected to be the big saving and is
// not, coming out slightly LARGER at HD (230 KB), because the backdrop is a flat colour that
// already compresses to almost nothing while the alpha channel is a whole extra plane of data.
const EXPORT_SUPERSAMPLE = 2;
// Beyond this the intermediate buffer starts failing on modest GPUs (and mobile in
// particular), so the supersample factor is reduced rather than the export refused.
const EXPORT_MAX_BUFFER_PX = 8192;

const EXPORT_SIZES = {
  view: null,                    // whatever the canvas is showing
  hd: { w: 1920, h: 1080 },
  qhd: { w: 2560, h: 1440 },
  uhd: { w: 3840, h: 2160 },
  square: { w: 2048, h: 2048 },
  portrait: { w: 1440, h: 1800 },
  story: { w: 1080, h: 1920 },
};

function exportSizeFor(key) {
  const preset = EXPORT_SIZES[key];
  if (preset) return { ...preset };
  const rect = renderer.domElement.getBoundingClientRect();
  return {
    w: Math.max(1, Math.round(rect.width || window.innerWidth)),
    h: Math.max(1, Math.round(rect.height || window.innerHeight)),
  };
}

// Renders one frame at `scale` times the requested size and returns it shrunk back down.
function renderToCanvas(width, height, { transparent }) {
  // Everything touched here is restored in the finally below — an export must not leave the
  // live view resized, re-aspected, or with the sky switched off.
  const prevSize = renderer.getSize(new THREE.Vector2());
  const prevPixelRatio = renderer.getPixelRatio();
  const prevAspect = camera.aspect;
  const prevSkyVisible = skySphere.visible;
  const prevGroundVisible = ground.visible;
  const prevClearAlpha = renderer.getClearAlpha();

  let scale = EXPORT_SUPERSAMPLE;
  while (scale > 1 && (width * scale > EXPORT_MAX_BUFFER_PX || height * scale > EXPORT_MAX_BUFFER_PX)) {
    scale -= 1;
  }

  try {
    if (transparent) {
      // The backdrop is a lit sphere rather than a scene.background colour, so making the
      // image transparent means hiding it — and the ground with it, since a floor with no
      // wall behind it reads as a grey slab floating in nothing.
      skySphere.visible = false;
      ground.visible = false;
      renderer.setClearAlpha(0);
    }
    renderer.setPixelRatio(1);
    renderer.setSize(width * scale, height * scale, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    // The shadow atlas is refreshed only when geometry actually moves (autoUpdate is off, see
    // the renderer setup), so without this the export bakes in whatever shadows were last
    // drawn — at a different resolution and, if anything moved since, in the wrong places.
    renderer.shadowMap.needsUpdate = true;
    renderScene(true);

    const out = document.createElement('canvas');
    out.width = width;
    out.height = height;
    const ctx = out.getContext('2d');
    // The browser's own filtered downscale, which is what turns the oversized render into a
    // clean image rather than a naively sampled one.
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(renderer.domElement, 0, 0, width * scale, height * scale, 0, 0, width, height);
    return out;
  } finally {
    skySphere.visible = prevSkyVisible;
    ground.visible = prevGroundVisible;
    renderer.setClearAlpha(prevClearAlpha);
    renderer.setPixelRatio(prevPixelRatio);
    renderer.setSize(prevSize.x, prevSize.y, false);
    renderer.shadowMap.needsUpdate = true;   // the atlas now holds the export's resolution
    camera.aspect = prevAspect;
    camera.updateProjectionMatrix();
    // Re-apply the aspect preset so the canvas' own styling comes back exactly as it was;
    // setSize above only restores the drawing buffer.
    applyAspectPreset(currentAspectKey);
    renderFrame();
  }
}

function exportPNG() {
  if (!model) {
    setStatus('Muat model dulu sebelum mengekspor gambar.', 'error');
    return;
  }
  const { w, h } = exportSizeFor(exportSizeEl.value);
  const transparent = exportTransparentEl.checked;
  let canvas;
  try {
    canvas = renderToCanvas(w, h, { transparent });
  } catch (err) {
    setStatus(`Gagal membuat gambar: ${err.message}`, 'error');
    return;
  }

  setStatus('Menyiapkan PNG...', 'busy');
  canvas.toBlob((blob) => {
    if (!blob) {
      setStatus('Gagal membuat PNG.', 'error');
      return;
    }
    const base = (currentModelFileName || 'brick-model').replace(/\.[^.]+$/, '');
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    downloadBlob(blob, `${base}-${w}x${h}-${stamp}.png`);
    const kb = blob.size / 1024;
    setStatus(
      `Gambar tersimpan: ${w}x${h}, ${kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${Math.round(kb)} KB`}.`,
      'ready'
    );
  }, 'image/png');
}

// Shared by the PNG export and the AI model export, which were doing this inline.
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// --- Preset Studio & Render foto -------------------------------------------------------
// Preset: satu tombol yang menyetel kontrol yang sudah ada ke tampilan foto produk. Lewat
// event `change`/`input` yang sama dengan jika pengguna menyetelnya sendiri, jadi tidak ada
// jalur terpisah yang bisa menyimpang dari kontrolnya.
function setControl(el, value) {
  if (!el) return;
  if (el.type === 'checkbox') el.checked = !!value; else el.value = value;
  el.dispatchEvent(new Event(el.type === 'range' ? 'input' : 'change', { bubbles: true }));
}
const studioPresetBtn = document.getElementById('studioPresetBtn');
if (studioPresetBtn) {
  studioPresetBtn.addEventListener('click', () => {
    setControl(showEdgesEl, false);
    setControl(premiumRenderEl, true);
    // Warna latar lama (abu-abu medium #96989b) tidak pernah disentuh preset ini, jadi
    // hasilnya selalu lebih gelap dari foto produk referensi (backdrop nyaris putih).
    // Diset dulu, baru backgroundPattern dipicu 'none' - itu yang membaca warna ini.
    if (backgroundColorPickerEl) backgroundColorPickerEl.value = '#ffffff';
    setControl(backgroundPatternEl, 'none');
    setControl(materialRoughnessEl, 0.22);
    setControl(exposureEl, 0.9);
    setStatus('Preset Studio dipakai: latar nyaris putih, tanpa garis tepi, AO nyala, plastik mengilap.', 'ready');
  });
}

// Preset CGI putih. Tiga hal yang membuat render CGI referensi terbaca "plastik asli", dan bisa ditiru real-time:
// 1) sorotan tipis di tepi brick (bevel pada brick asli) - ditiru dengan garis tepi LDraw berwarna LEBIH TERANG dari
//    warna brick, bukan garis gelap; 2) brick bening berupa kaca bias (transmission), bukan semi-transparan datar;
// 3) bayangan kontak lantai yang jelas dan lembut. Semua bisa dikembalikan lewat restoreCgiLook().
function eachBrickMaterial(root, fn) {
  root.traverse((node) => {
    if (!node.isMesh || node.userData.isDecal) return;
    const seen = new Set();
    [node.material, node.userData.originalMaterial, node.userData.baseMaterial].forEach((m) => {
      (Array.isArray(m) ? m : [m]).forEach((mm) => { if (mm && !seen.has(mm)) { seen.add(mm); fn(mm, node); } });
    });
  });
}
function applyCgiLook(root, { lightEdges = true, catcher = true, edgeOpacity = 0.55 } = {}) {
  if (!root) return;
  const tmp = new THREE.Color();
  if (lightEdges) root.traverse((node) => {
    if (!node.isLineSegments) return;
    const mats = Array.isArray(node.material) ? node.material : [node.material];
    mats.forEach((lm) => {
      if (!lm || !lm.color || cgiLook.edges.has(lm)) return;
      cgiLook.edges.set(lm, { color: lm.color.clone(), opacity: lm.opacity, transparent: lm.transparent });
      lm.color.copy(lm.color).lerp(tmp.set(0xffffff), 0.0);
    });
  });
  // Warna garis tepi diturunkan dari warna brick pemiliknya: terangkan dari mesh tetangga dalam grup yang sama.
  if (lightEdges) root.traverse((node) => {
    if (!node.isLineSegments || !node.parent) return;
    const sib = node.parent.children.find((c) => c.isMesh && c.material && c.material.color);
    const base = sib ? (Array.isArray(sib.material) ? sib.material[0] : sib.material).color : null;
    const mats = Array.isArray(node.material) ? node.material : [node.material];
    mats.forEach((lm) => {
      if (!lm || !lm.color) return;
      lm.color.copy(base || lm.color).lerp(tmp.set(0xffffff), 0.55);
      lm.transparent = true; lm.opacity = edgeOpacity; lm.needsUpdate = true;
    });
  });
  eachBrickMaterial(root, (m) => {
    if (!m.isMeshPhysicalMaterial || !m.transparent || cgiLook.clear.has(m)) return;
    cgiLook.clear.set(m, { transparent: m.transparent, opacity: m.opacity, transmission: m.transmission, thickness: m.thickness, ior: m.ior, depthWrite: m.depthWrite,
      roughness: m.roughness, emissive: m.emissive.clone(), emissiveIntensity: m.emissiveIntensity, clearcoat: m.clearcoat, clearcoatRoughness: m.clearcoatRoughness, specularIntensity: m.specularIntensity, envMapIntensity: m.envMapIntensity });
    m.transmission = 1; m.thickness = 3; m.ior = 1.5; m.transparent = false; m.opacity = 1; m.depthWrite = true;
    m.roughness = Math.min(m.roughness, 0.08);
    // Brick transparan BERWARNA (lampu oranye/merah, kaca biru): transmission penuh hanya membiaskan latar gelap di belakangnya
    // sehingga tampak kusam. Beri pendar warnanya sendiri + lapisan kilap supaya berkilau seperti plastik bening aslinya.
    // Brick bening (hampir putih) tetap kaca murni.
    const hsl = { h: 0, s: 0, l: 0 }; m.color.getHSL(hsl);
    if (hsl.s > 0.35) {
      m.transmission = 0.9; m.thickness = 1.2;
      m.emissive.copy(m.color); m.emissiveIntensity = 0.18;   // pendar tipis saja: terlalu kuat membuatnya cakram warna datar
      m.clearcoat = 1; m.clearcoatRoughness = 0.02;
      m.specularIntensity = 1; m.envMapIntensity = Math.max(m.envMapIntensity || 1, 1.8);   // sorot softbox terlihat jelas di permukaannya
    }
    m.needsUpdate = true;
  });
  if (catcher) cgiLook.catcherOpacity = 0.85;
  applyPremiumTransparency(root);
}
function restoreCgiLook(root) {
  cgiLook.edges.forEach((v, lm) => { lm.color.copy(v.color); lm.opacity = v.opacity; lm.transparent = v.transparent; lm.needsUpdate = true; });
  cgiLook.edges.clear();
  cgiLook.clear.forEach((v, m) => { Object.assign(m, v); m.needsUpdate = true; });
  cgiLook.clear.clear();
  cgiLook.catcherOpacity = null;
  if (root) applyPremiumTransparency(root);
}
const cgiPresetBtn = document.getElementById('cgiPresetBtn');
if (studioPresetBtn) studioPresetBtn.addEventListener('click', () => restoreCgiLook(model), true);
if (cgiPresetBtn) {
  cgiPresetBtn.addEventListener('click', () => {
    if (studioPresetBtn) studioPresetBtn.click();
    setControl(envModeEl, 'studio');
    // Bayangan lebih lebar dan lembut dari preset Studio (radius 7): bayangan kontak produk CGI hampir tanpa tepi.
    dirLight.shadow.radius = 14;
    dirLight.shadow.needsUpdate = true;
    renderer.shadowMap.needsUpdate = true;
    setControl(showEdgesEl, true);
    applyCgiLook(model);
    premiumInvalidate();
    setStatus('Preset CGI putih dipakai: latar putih, softbox, sorotan tepi, kaca bening, bayangan lembut.', 'ready');
  });
}

// Preset "Ungu Glossy": tampilan seperti still Blender yang disetujui (latar gradasi ungu studio, lantai kaca glossy yang
// memantulkan model, softbox studio, plastik mengilap, kaca bening, bayangan lembut) + model dimuat dalam keadaan jadi.
// Dipakai otomatis SEKALI pada kunjungan pertama setelah fitur ini ada (setelah itu pilihan pengguna yang berlaku, tersimpan
// seperti biasa), dan bisa dipanggil lagi lewat tombolnya. Tombol Preset Studio / Preset CGI membatalkannya.
let glossyLookActive = false;
function applyPurpleGlossyPreset() {
  if (studioPresetBtn) studioPresetBtn.click();   // dasar: tanpa garis tepi, AO nyala, plastik mengilap
  setControl(importAssembledEl, true);
  setControl(showEdgesEl, true);   // sorotan tepi lembut = pengganti bevel Blender
  if (backgroundColorPickerEl) setControl(backgroundPatternEl, 'gradient');
  skyTopTintHex = '#8a82b4';
  setControl(document.getElementById('gradientColorCenter'), '#5a3bc4');
  setControl(document.getElementById('gradientColorEdge'), '#4a3d8e');
  setControl(floorPatternEl, 'glass');
  setControl(floorReflectEl, 0.58);
  setControl(materialRoughnessEl, 0.22);
  setControl(exposureEl, 0.9);
  setControl(envModeEl, 'studio');
  dirLight.shadow.radius = 14;
  dirLight.shadow.needsUpdate = true;
  renderer.shadowMap.needsUpdate = true;
  glossyLookActive = true;
  if (model) applyCgiLook(model, { lightEdges: true, catcher: false, edgeOpacity: 0.12 });
  premiumInvalidate();
  setStatus('Preset Ungu Glossy dipakai: latar ungu studio, lantai kaca memantulkan model, softbox, plastik mengilap. Unggah model lalu tekan Ulangi/Rekam.', 'ready');
}
const glossyPresetBtn = document.getElementById('glossyPresetBtn');
if (glossyPresetBtn) glossyPresetBtn.addEventListener('click', applyPurpleGlossyPreset);
// Preset lain membatalkan tampilan glossy (restoreCgiLook sudah dipanggil oleh klik Preset Studio).
if (studioPresetBtn) studioPresetBtn.addEventListener('click', () => { glossyLookActive = false; }, true);
if (cgiPresetBtn) cgiPresetBtn.addEventListener('click', () => { glossyLookActive = false; }, true);
const LOOK_DEFAULT_KEY = 'brickLookDefault_v1';
// Ditunda sampai seluruh modul selesai dievaluasi: preset memakai state yang dideklarasikan lebih bawah di berkas ini.
setTimeout(() => {
  try {
    if (!localStorage.getItem(LOOK_DEFAULT_KEY) && !new URLSearchParams(location.search).get('audit')) {
      localStorage.setItem(LOOK_DEFAULT_KEY, '1');
      applyPurpleGlossyPreset();
    }
  } catch { /* penyimpanan tidak tersedia: lewati preset otomatis */ }
}, 0);

// Render foto: path tracing di kanvas terpisah (lihat photo.js). Ukuran, latar transparan,
// dan kamera mengikuti ekspor PNG supaya hasilnya persis bingkai yang sedang terlihat.
const photoRenderBtn = document.getElementById('photoRenderBtn');
const photoOverlayEl = document.getElementById('photoOverlay');
const photoStatusEl = document.getElementById('photoStatus');
const photoBarFillEl = document.getElementById('photoBarFill');
const photoHostEl = document.getElementById('photoCanvasHost');
const photoCancelBtn = document.getElementById('photoCancelBtn');
const photoSaveBtn = document.getElementById('photoSaveBtn');
const photoCloseBtn = document.getElementById('photoCloseBtn');
let photoJob = null;

// Kanvas hasil dipaskan ke layar dengan menyetel ukuran CSS-nya langsung: max-width dan
// max-height pada elemen kanvas bekerja sendiri-sendiri dan merusak rasio gambar.
function fitPhotoCanvas() {
  const c = photoHostEl.firstElementChild;
  if (!c || !c.width) return;
  const k = Math.min((window.innerWidth - 32) / c.width, (window.innerHeight - 120) / c.height, 1);
  c.style.width = `${Math.floor(c.width * k)}px`;
  c.style.height = `${Math.floor(c.height * k)}px`;
}
window.addEventListener('resize', fitPhotoCanvas);

function closePhotoOverlay() {
  if (photoJob) { photoJob.dispose(); photoJob = null; }
  photoHostEl.replaceChildren();
  photoOverlayEl.hidden = true;
}

async function runPhotoRender() {
  if (!model) { setStatus('Muat model dulu sebelum render foto.', 'error'); return; }
  if (photoJob) return;
  const { w, h } = exportSizeFor(exportSizeEl.value);
  const total = parseInt(document.getElementById('photoSamples').value, 10) || 256;
  photoOverlayEl.hidden = false;
  photoSaveBtn.disabled = true;
  photoCancelBtn.disabled = false;
  photoBarFillEl.style.width = '0%';
  photoStatusEl.textContent = 'Menyiapkan...';
  // GPU baru mengompilasi shader path tracer (uber-shader besar: BVH, MIS, bevel) saat sampel
  // PERTAMA sungguhan diminta - itu bisa makan beberapa detik sampai puluhan detik tergantung
  // GPU, dan selama itu `samples` diam di 0 sehingga layar terlihat seperti macet di
  // "Merender..." tanpa progres. Dibedakan di sini supaya jelas itu normal, bukan hang.
  let renderPhaseStart = 0;
  const onProgress = ({ samples, total: t, phase }) => {
    photoBarFillEl.style.width = `${Math.min(100, (samples / t) * 100)}%`;
    if (phase === 'Merender...' && samples === 0) {
      renderPhaseStart ||= performance.now();
      const waitedS = Math.round((performance.now() - renderPhaseStart) / 1000);
      photoStatusEl.textContent = waitedS >= 2
        ? `Mengompilasi shader GPU (sekali saja per sesi, bisa 5-30 dtk tergantung GPU)... ${waitedS} dtk`
        : phase;
    } else {
      photoStatusEl.textContent = samples > 0 ? `${phase} ${samples}/${t} sampel (${w}x${h})` : phase;
    }
    if (samples > 0) photoSaveBtn.disabled = false;
  };
  let job;
  try {
    job = await startPhotoRender({
      model, camera, groundY: ground.position.y, modelMaxDim, keyDir: LIGHT_DIR,
      background: skyMat.color, transparent: exportTransparentEl.checked,
      width: w, height: h, samples: total, exposure: renderer.toneMappingExposure,
      bevel: document.getElementById('photoBevel').checked, watermarkMesh, onProgress,
    });
  } catch (err) {
    photoStatusEl.textContent = `Gagal: ${err.message}`;
    return;
  }
  photoJob = job;
  photoHostEl.replaceChildren(job.canvas);
  fitPhotoCanvas();
  try {
    const finished = await job.done;
    if (photoJob !== job) return; // ditutup selagi berjalan
    photoStatusEl.textContent = finished
      ? `Selesai: ${total} sampel, ${w}x${h}.`
      : `Dihentikan di ${Math.floor(job.samples)} sampel; masih bisa disimpan.`;
    photoSaveBtn.disabled = job.samples < 1;
    photoCancelBtn.disabled = true;
  } catch (err) {
    photoStatusEl.textContent = `Gagal merender: ${err.message}`;
    photoCancelBtn.disabled = true;
  }
}

if (photoRenderBtn) {
  photoRenderBtn.addEventListener('click', runPhotoRender);
  photoCancelBtn.addEventListener('click', () => { if (photoJob) photoJob.cancel(); });
  photoCloseBtn.addEventListener('click', closePhotoOverlay);
  photoSaveBtn.addEventListener('click', async () => {
    if (!photoJob) return;
    const blob = await photoJob.toBlob();
    if (!blob) { photoStatusEl.textContent = 'Gagal membuat PNG.'; return; }
    const base = (currentModelFileName || 'brick-model').replace(/\.[^.]+$/, '');
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    downloadBlob(blob, `${base}-foto-${Math.floor(photoJob.samples)}spp-${stamp}.png`);
  });
}

// --- Drive mode -----------------------------------------------------------------------
// Moves the finished model around with WASD, jumps with space, and turns its wheels as it
// goes. Deliberately not a physics simulation: the floor is flat and the model is one rigid
// body, so the only real questions are which parts are wheels and which way each one spins.
//
// Both of those are already answered by work done for the assembly animation, which is why
// this is small. Wheels are identified from the parts catalogue rather than from their shape
// — shape does not survive contact with reality, since a 1x1 tile is 20x20x8 and reads as
// perfectly round — and the axis a wheel turns about is the axis of the shaft it is mated to,
// which the connector graph already knows.
// Acceleration and friction together set the cruising speed, which is ACCEL/FRICTION rather
// than MAX_SPEED — the cap only catches the edge cases. At 1200 and 2.4 that is 500 LDU/s, or
// 25 studs a second, which crosses a desk-sized model in about a second. The first pass had
// ACCEL at 260 and cruised at 108, and a truck taking two seconds to cover its own length
// reads as broken rather than heavy.
const DRIVE_ACCEL = 1200;         // LDU/s^2
const DRIVE_MAX_SPEED = 900;      // LDU/s, hard cap
const DRIVE_FRICTION = 2.4;       // per second; cruising speed is ACCEL/FRICTION
const DRIVE_TURN_RATE = 1.9;      // radians/s at full speed
const DRIVE_STEER_ANGLE = 0.5;    // how far the front wheels visibly turn, radians
const DRIVE_STEER_RETURN = 6;     // per second, how fast the steering centres itself
const DRIVE_GRAVITY = 2600;       // LDU/s^2
const DRIVE_JUMP_SPEED = 780;     // LDU/s
const DRIVE_MAX_STEP = 1 / 30;    // seconds; longest frame integrated as one step
// Hold-to-fly. Lift has to beat gravity for the model to climb at all, and the margin between
// them is what sets how briskly it rises; the fall cap keeps a release from height readable
// rather than instant.
const DRIVE_LIFT = 4200;          // LDU/s^2 while space is held
const DRIVE_MAX_CLIMB = 700;      // LDU/s
const DRIVE_MAX_FALL = 1400;      // LDU/s

let driveActive = false;
let driveWheels = [];
let driveBase = null;
let driveForwardLocal = new THREE.Vector3(0, 0, 1);
let driveMaxAltitude = 400;
const driveKeys = new Set();
const driveState = { x: 0, z: 0, heading: 0, speed: 0, y: 0, vy: 0, steer: 0, airborne: false };

// A wheel, by part number. The catalogue's own category, which is derived from the official
// part description, so "Wheel Rim 10 x 14" and "Tyre 10/32 x 14" are both caught while a
// square tile is not.
let driveWheelIds = null;
function isWheelPart(part) {
  if (!driveWheelIds || (!driveWheelIds.size && PARTS_CATALOG.length)) {
    driveWheelIds = new Set();
    PARTS_CATALOG.forEach((entry) => {
      if (entry && entry.category === 'wheel' && entry.id) driveWheelIds.add(entry.id.toLowerCase());
    });
  }
  const name = (part.userData && part.userData.fileName) || part.name || '';
  return driveWheelIds.has(name.toLowerCase());
}

// Everything needed to turn one wheel: the axis in its own parent's space, and whether it is
// near the front, which is what decides if it also steers.
// `forwardChoice` is 'auto' or one of the four horizontal directions. Which end counts as the
// front decides both the way W drives and which wheels steer, and auto-detection can only ever
// guess it — a vehicle's long axis is obvious, but which end of it is the nose is not, so the
// guess is right about half the time. Hence the override.
const DRIVE_FORWARD_VECTORS = {
  '+x': [1, 0, 0], '-x': [-1, 0, 0], '+z': [0, 0, 1], '-z': [0, 0, -1],
};

function collectDriveWheels(parts, forwardChoice) {
  const wheels = [];
  if (!parts.length) return { wheels, forwardWorld: new THREE.Vector3(0, 0, 1) };

  const modelBox = new THREE.Box3();
  parts.forEach((part) => modelBox.union(getRestWorldAABB(part)));
  const centre = modelBox.getCenter(new THREE.Vector3());
  const size = modelBox.getSize(new THREE.Vector3());
  // The model drives along whichever horizontal axis it is longer on — a car is longer than
  // it is wide, and that holds for essentially anything with wheels — unless told otherwise.
  const chosen = DRIVE_FORWARD_VECTORS[forwardChoice];
  // Arah depan sementara (kardinal); disempurnakan di bawah dari poros roda bila ada.
  let forwardWorld = chosen
    ? new THREE.Vector3(chosen[0], chosen[1], chosen[2])
    : new THREE.Vector3(size.x >= size.z ? 1 : 0, 0, size.x >= size.z ? 0 : 1);

  parts.forEach((part) => {
    if (!isWheelPart(part)) return;
    const box = getRestWorldAABB(part);
    if (box.isEmpty()) return;
    const pos = box.getCenter(new THREE.Vector3());

    // Poros roda dibaca dari bentuk LOKAL roda (bulat terhadap sumbu mana), lalu diputar ke dunia lewat matriks pose akhir.
    // Kotak sumbu-dunia tidak bisa dipakai di sini: roda pada model yang diputar (yaw bukan kelipatan 90 derajat) punya kotak
    // yang hampir persegi pada dua sumbu, sehingga porosnya selalu terbaca kardinal dan arah jalan ikut salah.
    const localBox = getLocalBoundingBox(part);
    let dims, bestAxis = 0, bestRoundness = Infinity, axisWorld = null;
    if (!localBox.isEmpty()) {
      const ls = localBox.getSize(new THREE.Vector3());
      dims = [ls.x, ls.y, ls.z];
      for (let i = 0; i < 3; i++) {
        const a = dims[(i + 1) % 3];
        const b = dims[(i + 2) % 3];
        const roundness = Math.abs(a - b) / Math.max(a, b, 1e-6);
        if (roundness < bestRoundness) { bestRoundness = roundness; bestAxis = i; }
      }
      if (bestRoundness <= 0.15) {
        const unit = new THREE.Vector3(bestAxis === 0 ? 1 : 0, bestAxis === 1 ? 1 : 0, bestAxis === 2 ? 1 : 0);
        axisWorld = unit.transformDirection(getRestWorldMatrix(part)).normalize();
      }
    }
    if (!axisWorld) {
      // Cadangan: kotak dunia dan graf sambungan, seperti sebelumnya.
      const s2 = box.getSize(new THREE.Vector3());
      dims = [s2.x, s2.y, s2.z];
      bestAxis = 0; bestRoundness = Infinity;
      for (let i = 0; i < 3; i++) {
        const a = dims[(i + 1) % 3];
        const b = dims[(i + 2) % 3];
        const roundness = Math.abs(a - b) / Math.max(a, b, 1e-6);
        if (roundness < bestRoundness) { bestRoundness = roundness; bestAxis = i; }
      }
      if (bestRoundness > 0.15) return;
      const edges = connectionAxisByPair.get(part);
      if (edges) edges.forEach((edge) => { if (!axisWorld && edge && edge.axial) axisWorld = edge.axis.clone(); });
      if (!axisWorld) axisWorld = new THREE.Vector3(bestAxis === 0 ? 1 : 0, bestAxis === 1 ? 1 : 0, bestAxis === 2 ? 1 : 0);
    }

    part.parent.updateWorldMatrix(true, false);
    const invParent = new THREE.Matrix4().copy(part.parent.matrixWorld).invert();
    const axisLocal = axisWorld.clone().transformDirection(invParent).normalize();

    // Rolling radius is the wheel's extent ACROSS its axle, halved — the axle direction is the
    // hub width and says nothing about how far one turn carries it.
    const across = dims.filter((_v, i) => i !== bestAxis);
    const radius = Math.max(...across, 1) / 2;

    // A wheel turns about the axle running through its HUB, and a part's origin is not
    // generally on that line — LDraw pivots sit wherever the part author put them. Rotating the
    // quaternion alone therefore swings the whole wheel around its origin instead of spinning
    // it in place, which is what made even the wheels with a correct axis sweep twice their own
    // volume. Keeping the hub centre fixed means moving the position to match the rotation.
    const centreWorld = box.getCenter(new THREE.Vector3());
    const centreLocal = centreWorld.clone().applyMatrix4(invParent);
    const restPos = (part.userData.restPosition || part.position).clone();

    // Measured along the chosen forward, so the wheels that steer are the ones at the nose
    // whichever end that turns out to be.
    wheels.push({
      part,
      axisLocal,
      axisWorld: axisWorld.clone(),
      posWorld: pos.clone(),
      radius,
      steers: false,
      restQuat: (part.userData.restQuaternion || part.quaternion).clone(),
      rate: 0,
      restPos,
      centreLocal,
      centreWorld,
      roundness: bestRoundness,
      spin: 0,
    });
  });

  groupConcentricWheels(wheels);

  // Poros roda menentukan arah jalan: kendaraan bergerak tegak lurus poros rodanya, pada yaw berapa pun. Opsi +X/-X/+Z/-Z
  // dulu dipakai apa adanya, padahal model yang dirotasi (mis. submodel diputar 30 derajat) tidak sejajar sumbu dunia:
  // W menggerakkan kendaraan menyerong dan roda "depan" dipilih dari setengah ruang yang salah. Sekarang opsi itu hanya
  // memilih UJUNG mana yang depan (yang paling searah dengannya); garis geraknya sendiri mengikuti poros.
  let cs = 0, sn = 0, weight = 0;
  wheels.forEach((w) => {
    const hx = w.axisWorld.x, hz = w.axisWorld.z;
    const h2 = hx * hx + hz * hz;
    if (h2 < 0.25) return;   // poros hampir tegak: bukan roda yang berguling di tanah
    const th = Math.atan2(hz, hx);
    cs += Math.cos(2 * th) * h2; sn += Math.sin(2 * th) * h2; weight += h2;
  });
  if (weight > 0 && Math.hypot(cs, sn) > weight * 0.5) {
    const th = Math.atan2(sn, cs) / 2;
    const perp = new THREE.Vector3(Math.sin(th), 0, -Math.cos(th));
    if (perp.dot(forwardWorld) < 0 || (Math.abs(perp.dot(forwardWorld)) < 1e-6 && perp.x + perp.z < 0)) perp.negate();
    forwardWorld = perp;
  }
  // Panjang kotak model searah depan, untuk menentukan roda yang berada di hidung.
  let lo = Infinity, hi = -Infinity;
  [modelBox.min.x, modelBox.max.x].forEach((x) => [modelBox.min.z, modelBox.max.z].forEach((z) => {
    const pr = x * forwardWorld.x + z * forwardWorld.z;
    lo = Math.min(lo, pr); hi = Math.max(hi, pr);
  }));
  const span = Math.max(hi - lo, 1e-6);
  const cProj = centre.x * forwardWorld.x + centre.z * forwardWorld.z;
  wheels.forEach((w) => {
    const along = w.posWorld.x * forwardWorld.x + w.posWorld.z * forwardWorld.z - cProj;
    w.steers = along > span * 0.1;
  });

  return { wheels, forwardWorld };
}

// A rim inside a tyre is one wheel, not two.
//
// Left as separate parts they disagree in both ways that show. The axis: a rim's bounding box
// can be a perfect cube — 30027a measures 20 x 20 x 20 — so all three axes tie for roundest
// and the choice falls out arbitrarily, which put two of the Moon Buggy's four rims at right
// angles to the tyres around them. And the rate: spin each by its own radius and the rim, being
// smaller, turns nearly twice as fast as the tyre it is glued inside.
//
// Both go away by treating everything sharing a hub as one assembly, taking the axis and the
// rolling radius from its outermost member — which is the part actually touching the ground,
// and the one whose shape says most clearly which way the axle runs.
const WHEEL_CONCENTRIC_TOL = 4;   // LDU between hub centres
function groupConcentricWheels(wheels) {
  wheels.forEach((w) => {
    let leader = w;
    wheels.forEach((other) => {
      if (other === w) return;
      if (other.centreWorld.distanceTo(w.centreWorld) > WHEEL_CONCENTRIC_TOL) return;
      // Bigger wins; on a tie the less ambiguous shape does.
      if (other.radius > leader.radius + 1e-6
        || (Math.abs(other.radius - leader.radius) <= 1e-6 && other.roundness < leader.roundness)) {
        leader = other;
      }
    });
    if (leader === w) return;
    w.axisLocal = leader.axisLocal.clone();
    w.axisWorld = leader.axisWorld.clone();
    w.radius = leader.radius;
  });
}

function setDriveMode(on) {
  if (on === driveActive) return;
  if (on) {
    if (!model) { setStatus('Muat model dulu sebelum mode gerak.', 'error'); driveModeEl.checked = false; return; }
    // Drive the finished model, not a half-built one.
    stopAssembly();
    explodeParts.forEach((e) => {
      e.part.position.copy(e.toPos);
      e.part.quaternion.copy(e.toQuat);
      e.part.visible = true;
      e.part.scale.copy(e.restScale);
    });
    model.updateMatrixWorld(true);

    const collected = collectDriveWheels(explodeParts.map((e) => e.part), driveForwardEl.value);
    driveWheels = collected.wheels;
    // Held in the MODEL's own space and put back through its matrix each frame, rather than
    // rebuilt from sin/cos of the heading. The model root carries LDraw's Y-down flip, so a
    // heading applied as rotation.y does not turn about world up in the direction the raw
    // angle suggests; reading the direction out of the matrix that is actually in force cannot
    // get that wrong, whatever rotations sit above it.
    driveForwardLocal = collected.forwardWorld.clone()
      .transformDirection(new THREE.Matrix4().copy(model.matrixWorld).invert())
      .normalize();
    driveBase = { pos: model.position.clone(), quat: model.quaternion.clone() };
    // Room to fly well clear of the build without reaching the backdrop sphere, which from the
    // inside would look like hitting a wall made of sky.
    driveMaxAltitude = Math.max(modelMaxDim * 6, 400);
    Object.assign(driveState, { x: 0, z: 0, heading: 0, speed: 0, y: 0, vy: 0, steer: 0, airborne: false });
    driveActive = true;
    // The checkbox keeps focus after being clicked, and a focused control swallows the space
    // bar as "toggle me" before it can ever mean "jump".
    if (driveModeEl && driveModeEl.blur) driveModeEl.blur();
    const facing = collected.forwardWorld;
    const facingName = Math.abs(facing.x) > Math.abs(facing.z)
      ? (facing.x >= 0 ? '+X' : '-X')
      : (facing.z >= 0 ? '+Z' : '-Z');
    const steering = driveWheels.filter((w) => w.steers).length;
    setStatus(
      `Mode gerak aktif — WASD jalan, Space lompat. Depan ${facingName}${(Math.abs(facing.x) > 0.05 && Math.abs(facing.z) > 0.05) ? ' (menyerong, mengikuti poros roda)' : ''}`
      + (driveForwardEl.value === 'auto' ? ' (otomatis)' : ' (diatur)')
      + `, ${driveWheels.length} roda, ${steering} membelok.`
      + (driveWheels.length ? '' : ' Tidak ada roda terdeteksi, model bergeser tanpa roda berputar.'),
      'ready');
  } else {
    driveActive = false;
    driveKeys.clear();
    if (model && driveBase) {
      model.position.copy(driveBase.pos);
      model.quaternion.copy(driveBase.quat);
    }
    // Put every wheel back exactly where the assembly left it.
    driveWheels.forEach((w) => {
      w.part.quaternion.copy(w.restQuat);
      w.part.position.copy(w.restPos);
    });
    driveWheels = [];
    driveBase = null;
    if (model) model.updateMatrixWorld(true);
    setStatus('Mode gerak dimatikan.', 'ready');
  }
  renderer.shadowMap.needsUpdate = true;
}

const driveSpinQuat = new THREE.Quaternion();
const driveSteerQuat = new THREE.Quaternion();
const driveTurnQuat = new THREE.Quaternion();
const driveOffset = new THREE.Vector3();
const driveHeadingDir = new THREE.Vector3();
const driveHeadingQuat = new THREE.Quaternion();
const driveUpAxis = new THREE.Vector3(0, 1, 0);

function stepDrive(rawDt) {
  if (!driveActive || !model || rawDt <= 0) return;
  // A long frame must not be integrated as one big step: a tab that was backgrounded, or a
  // hitch while something else loads, would otherwise teleport the model a screen's width and
  // launch a jump into orbit. Capping it costs a little travel on a bad frame and nothing on a
  // good one.
  const dt = Math.min(rawDt, DRIVE_MAX_STEP);

  const forward = (driveKeys.has('w') ? 1 : 0) - (driveKeys.has('s') ? 1 : 0);
  const turn = (driveKeys.has('a') ? 1 : 0) - (driveKeys.has('d') ? 1 : 0);

  driveState.speed += forward * DRIVE_ACCEL * dt;
  // Exponential decay rather than subtracting a fraction per frame.
  //
  // `speed -= speed * (FRICTION * dt)` looks equivalent and is stable only while the frames are
  // short. At dt = 0.42s the factor reaches 1 and friction removes ALL the speed every frame,
  // so the model simply never moves — which is exactly what happened, and it took a frame-time
  // readout to see, because at 60fps the same expression is perfectly well behaved. Decaying
  // by exp(-k*dt) gives the same feel at a normal frame rate and cannot invert at any dt.
  driveState.speed *= Math.exp(-DRIVE_FRICTION * dt);
  driveState.speed = THREE.MathUtils.clamp(driveState.speed, -DRIVE_MAX_SPEED * 0.5, DRIVE_MAX_SPEED);

  // Steering only bites while moving, as on a real vehicle — a parked car does not rotate
  // about its own centre when you turn the wheel.
  const speedFraction = driveState.speed / DRIVE_MAX_SPEED;
  driveState.heading += turn * DRIVE_TURN_RATE * speedFraction * dt;
  // The visible steering angle eases toward where the input is and returns to centre on its
  // own, so the front wheels do not snap.
  const steerTarget = turn * DRIVE_STEER_ANGLE;
  driveState.steer += (steerTarget - driveState.steer) * (1 - Math.exp(-DRIVE_STEER_RETURN * dt));

  const travel = driveState.speed * dt;
  // Turn first, so the direction read below is the one the model is facing THIS frame.
  //
  // Applied as a rotation about the PARENT's up axis rather than by setting rotation.y. The
  // model root carries LDraw's Y-down flip, so its local +Y points at world down and a
  // rotation.y of +58 degrees turned the vehicle 30 degrees the other way — steering left sent
  // it right. Pre-multiplying a rotation about the axis that is actually up cannot invert,
  // whatever rotations the model itself carries.
  driveHeadingQuat.setFromAxisAngle(driveUpAxis, driveState.heading);
  model.quaternion.copy(driveBase.quat).premultiply(driveHeadingQuat);
  model.updateMatrix();
  // The vehicle's own forward, expressed in the space its position lives in. This is the fix
  // for driving sideways: the long axis was worked out but only ever used to pick which wheels
  // steer, while the movement itself always ran along world +Z regardless of which way the
  // model was actually pointing.
  driveHeadingDir.copy(driveForwardLocal).transformDirection(model.matrix);
  driveHeadingDir.y = 0;
  if (driveHeadingDir.lengthSq() < 1e-9) driveHeadingDir.set(0, 0, 1); else driveHeadingDir.normalize();
  driveState.x += driveHeadingDir.x * travel;
  driveState.z += driveHeadingDir.z * travel;

  const holdingSpace = driveKeys.has(' ');
  if (driveFlyEl.checked) {
    // Held space is thrust, not a jump: lift beats gravity while it is down and the model
    // climbs, and it falls again the moment it is released. Capped so it cannot be flown out
    // through the backdrop sphere, and so releasing at height is a fall rather than a plummet.
    if (holdingSpace) driveState.vy += DRIVE_LIFT * dt;
    driveState.vy -= DRIVE_GRAVITY * dt;
    driveState.vy = THREE.MathUtils.clamp(driveState.vy, -DRIVE_MAX_FALL, DRIVE_MAX_CLIMB);
    driveState.y = Math.min(driveState.y + driveState.vy * dt, driveMaxAltitude);
    if (driveState.y <= 0) {
      driveState.y = 0;
      driveState.vy = Math.max(driveState.vy, 0);
      driveState.airborne = false;
    } else {
      driveState.airborne = true;
    }
  } else {
    if (holdingSpace && !driveState.airborne) {
      driveState.vy = DRIVE_JUMP_SPEED;
      driveState.airborne = true;
    }
    if (driveState.airborne) {
      driveState.vy -= DRIVE_GRAVITY * dt;
      driveState.y += driveState.vy * dt;
      if (driveState.y <= 0) { driveState.y = 0; driveState.vy = 0; driveState.airborne = false; }
    }
  }

  model.position.set(
    driveBase.pos.x + driveState.x,
    driveBase.pos.y + driveState.y,
    driveBase.pos.z + driveState.z
  );

  // Wheels turn by the distance covered rather than by a fixed rate, so they stay in step with
  // the ground however fast the model is going — the thing that reads as wrong the instant it
  // is not true.
  //
  // Off the ground there is nothing to be in step WITH, so they coast: a wheel in the air keeps
  // the angular rate it left with instead of being driven by horizontal travel it is no longer
  // gripping. Without that, a model held up on thrust has its wheels racing against thin air.
  driveWheels.forEach((w) => {
    if (driveState.airborne) {
      w.spin += w.rate * dt;
    } else {
      const delta = travel / w.radius;
      w.spin += delta;
      w.rate = dt > 0 ? delta / dt : 0;
    }
    // PRE-multiplied, not post-. The axle direction is worked out in the wheel's PARENT frame
    // (that is what transformDirection(invParent) gives), and post-multiplying would apply it
    // in the wheel's OWN frame instead — a different axis entirely, and for a part whose rest
    // orientation is anything but identity, an arbitrary one. That is what made the wheels
    // tumble rather than roll.
    driveSpinQuat.setFromAxisAngle(w.axisLocal, w.spin);
    driveTurnQuat.copy(driveSpinQuat);
    if (w.steers) {
      // Steering last, so it turns the already-rolling wheel — the axle it rolls on is what
      // swings, which is the right way round.
      driveSteerQuat.setFromAxisAngle(driveUpAxis, driveState.steer);
      driveTurnQuat.premultiply(driveSteerQuat);
    }
    w.part.quaternion.copy(w.restQuat).premultiply(driveTurnQuat);
    // Spin about the hub, not about the part's origin: rotate the offset from centre to origin
    // by the same amount and put the origin back where that leaves it.
    driveOffset.copy(w.restPos).sub(w.centreLocal).applyQuaternion(driveTurnQuat);
    w.part.position.copy(w.centreLocal).add(driveOffset);
  });

  renderer.shadowMap.needsUpdate = true;
}

const DRIVE_KEYS = new Set(['w', 'a', 's', 'd', ' ']);
// Input types that hold no text, so driving over them steals nothing.
const NON_TYPING_INPUTS = new Set(['checkbox', 'radio', 'range', 'button', 'submit', 'file', 'color']);
function driveKeyHandler(event, down) {
  if (!driveActive) return;
  // Never steal typing from a field someone is typing into — but only those. Skipping every
  // INPUT was too broad and broke the feature outright: clicking the mode's own checkbox
  // leaves the focus on it, so the very act of turning drive mode on stopped every key from
  // reaching it until the user happened to click somewhere else.
  const target = event.target;
  if (target) {
    if (target.isContentEditable) return;
    const tag = target.tagName;
    if (tag === 'TEXTAREA') return;
    if (tag === 'INPUT' && !NON_TYPING_INPUTS.has((target.type || 'text').toLowerCase())) return;
  }
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (!DRIVE_KEYS.has(key)) return;
  event.preventDefault();   // space scrolls the page otherwise
  if (down) driveKeys.add(key); else driveKeys.delete(key);
}
window.addEventListener('keydown', (e) => driveKeyHandler(e, true));
window.addEventListener('keyup', (e) => driveKeyHandler(e, false));
// A model that keeps driving because the key was held while the tab lost focus is a small
// nightmare to stop.
window.addEventListener('blur', () => driveKeys.clear());


// --- Render premium: ambient occlusion (GTAO) ---
//
// Yang paling membedakan render produk (BrickLink Studio, Blender) dari tampilan viewport
// adalah AO: sela di antara brick, lubang di bawah stud, dan titik roda menyentuh lantai
// menggelap, sehingga tiap keping terbaca sebagai benda terpisah dan bentuknya berdimensi.
// Lantai studio ikut menerimanya, jadi AO juga menjadi bayangan kontak di bawah roda dan
// bodi - yang tidak bisa diberikan bayangan cahaya kunci, karena itu lembut dan jatuh jauh.
//
// Lewat EffectComposer; ukuran target mengikuti drawing buffer renderer tiap frame, jadi semua
// jalur yang mengubah ukuran (preset rasio, rekaman, ekspor PNG, resize) tidak perlu diubah.
// Ekspor PNG berlatar transparan melewatinya: OutputPass menulis alfa penuh.
const AO_RESOLUTION_SCALE = 0.5;
const AO_STILL_INTERVAL = 3;
let aoFrameCounter = 0;
let aoHasResult = false;
const aoLastCameraMatrix = new THREE.Matrix4();
const aoLastProjection = new THREE.Matrix4();
let composer = null;
let gtaoPass = null;
const composerSize = new THREE.Vector2();
const drawingBufferSize = new THREE.Vector2();
let gtaoScale = 0;
function ensureComposer() {
  if (composer) return;
  // MSAA di target composer: tanpa ini jalur premium kehilangan antialias bawaan kanvas dan
  // tepi gelap (ban, part hitam) bergerigi dengan pinggiran terang.
  renderer.getDrawingBufferSize(drawingBufferSize);
  composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(drawingBufferSize.x, drawingBufferSize.y, {
    type: THREE.HalfFloatType, samples: 4,
  }));
  composer.setPixelRatio(1);
  composer.addPass(new RenderPass(scene, camera));
  renderer.getDrawingBufferSize(drawingBufferSize);
  gtaoPass = new GTAOPass(scene, camera, drawingBufferSize.x, drawingBufferSize.y);
  gtaoPass.output = GTAOPass.OUTPUT.Default;
  // AO di SETENGAH resolusi: bayangannya lembut dan berfrekuensi rendah, jadi dihitung di
  // seperempat piksel lalu di-upsample hampir tidak terlihat bedanya - sementara biayanya,
  // yang dominan di jalur premium, turun sekitar 4x. Kanvas & MSAA tetap resolusi penuh.
  const fullSetSize = gtaoPass.setSize.bind(gtaoPass);
  gtaoPass.setSize = (w, h) => fullSetSize(Math.max(1, Math.round(w * AO_RESOLUTION_SCALE)), Math.max(1, Math.round(h * AO_RESOLUTION_SCALE)));
  gtaoPass.setSize(drawingBufferSize.x, drawingBufferSize.y);
  // AO dipakai ulang selama kamera DIAM: yang mahal adalah menggambar ulang seluruh model ke
  // G-buffer, dan saat hanya keping yang bergerak (perakitan dengan kamera tetap) AO frame
  // sebelumnya nyaris sama. Dihitung ulang tiap AO_STILL_INTERVAL frame; begitu kamera
  // bergerak, atau saat merekam, tiap frame - supaya tidak ada bayangan AO yang "tertinggal".
  const fullRender = gtaoPass.render.bind(gtaoPass);
  gtaoPass.render = (r, writeBuffer, readBuffer, dt, mask) => {
    camera.updateMatrixWorld();
    const moved = !aoLastCameraMatrix.equals(camera.matrixWorld) || !aoLastProjection.equals(camera.projectionMatrix);
    aoLastCameraMatrix.copy(camera.matrixWorld);
    aoLastProjection.copy(camera.projectionMatrix);
    aoFrameCounter += 1;
    const recording = !!(mediaRecorder && mediaRecorder.state === 'recording');
    if (moved || recording || aoFrameCounter % AO_STILL_INTERVAL === 0 || !aoHasResult) {
      aoHasResult = true;
      fullRender(r, writeBuffer, readBuffer, dt, mask);
      return;
    }
    const target = gtaoPass.renderToScreen ? null : writeBuffer;
    gtaoPass.copyMaterial.uniforms.tDiffuse.value = readBuffer.texture;
    gtaoPass.copyMaterial.blending = THREE.NoBlending;
    gtaoPass.renderPass(r, gtaoPass.copyMaterial, target);
    gtaoPass.blendMaterial.uniforms.intensity.value = gtaoPass.blendIntensity;
    gtaoPass.blendMaterial.uniforms.tDiffuse.value = gtaoPass.pdRenderTarget.texture;
    gtaoPass.renderPass(r, gtaoPass.blendMaterial, target);
  };
  // 1.35 (percobaan awal) membuat AO dominan sampai terbaca sebagai kotor/menyebar, bukan
  // bayangan kontak halus ala foto produk - diturunkan supaya efeknya terasa tapi tidak
  // menutupi warna plastik asli.
  gtaoPass.blendIntensity = 0.85;
  // ?ao=1 di URL menampilkan buffer AO saja - untuk menala jari-jari dan kekuatannya.
  if (new URLSearchParams(location.search).get('ao') === '1') gtaoPass.output = GTAOPass.OUTPUT.Denoise;
  composer.addPass(gtaoPass);
  // Keping transparan (kaca, lampu) di-blend ke target dengan alfa < 1. Warna hasilnya sudah
  // benar, tetapi alfa itu ikut ke kanvas (alpha:true) dan dikomposit dengan halaman - kaca
  // tampil putih pekat. Latar studio selalu menutup seluruh bingkai, jadi alfa dipaksa 1.
  composer.addPass(new ShaderPass({
    uniforms: { tDiffuse: { value: null } },
    vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: 'uniform sampler2D tDiffuse; varying vec2 vUv; void main() { gl_FragColor = vec4(texture2D(tDiffuse, vUv).rgb, 1.0); }',
  }));
  composer.addPass(new OutputPass());
  // Vignette + kurva kontras PINDAH ke overlay CSS di atas kanvas (lihat #vignetteOverlay),
  // bukan pass WebGL lagi. Alasannya bukan soal tampilan - dua alasan performa/konsistensi:
  // 1) CSS itu berlaku SAMA baik lewat jalur composer penuh maupun renderer.render() mentah,
  //    jadi tampilannya tidak lagi berganti-ganti saat renderScene() melompat antar-jalur -
  //    itu yang sebelumnya terlihat sebagai flicker warna saat orbit tersendat.
  // 2) Karena tampilannya sudah konsisten tanpa bantuan WebGL, jalur berat (motion yang
  //    dianggap terlalu lambat untuk premium) bisa melompat PENUH ke renderer.render() lagi
  //    (bukan cuma melewati AO tapi tetap lewat composer) - jauh lebih ringan saat orbit,
  //    sesuai keluhan "berat sekali ketika perpindahan orbit kamera".
}
// Di composer, keping transparan di-blend dalam ruang LINEAR lalu baru di-tonemap; digambar
// langsung, blending terjadi setelah konversi sRGB. Opasitas yang sama (LDraw: 50% untuk
// Trans-Clear) jadi terlihat jauh lebih pekat - kaca dan lampu tampil putih susu. Opasitas
// diturunkan selama render premium aktif supaya plastik bening tetap bening; nilai aslinya
// disimpan per material dan dikembalikan saat premium dimatikan.
// Plastik bening yang terang (Trans-Clear) diturunkan lebih jauh dari yang berwarna: yang
// putih menumpuk jadi susu paling cepat, yang merah/biru justru hilang warnanya kalau
// diturunkan sebanyak itu.
const PREMIUM_OPACITY_FACTOR_CLEAR = 0.3;
const PREMIUM_OPACITY_FACTOR_TINTED = 0.55;
// LDraw Black (#1B2A34) terbaca abu kebiruan di bawah cahaya studio; render produk (Studio,
// foto LEGO) memperlihatkannya hampir hitam pekat. Hanya selama render premium.
const LDRAW_BLACK_HEX = '1b2a34';
const PREMIUM_BLACK = new THREE.Color('#0b1116');
// Keadaan Preset CGI putih (null/kosong = perilaku bawaan). Lihat applyCgiLook().
const cgiLook = { catcherOpacity: null, edges: new Map(), clear: new Map() };
const _lum = new THREE.Color();
function applyPremiumTransparency(root) {
  if (!root) return;
  const on = !!(premiumRenderEl && premiumRenderEl.checked);
  if (shadowCatcherMat) shadowCatcherMat.opacity = cgiLook.catcherOpacity ?? (on ? 0.5 : 0.35);
  const fix = (m) => {
    if (!m || !m.color) return;
    if (m.userData.baseColor === undefined && m.color.getHexString() === LDRAW_BLACK_HEX) {
      m.userData.baseColor = m.color.clone();
    }
    if (m.userData.baseColor) m.color.copy(on ? PREMIUM_BLACK : m.userData.baseColor);
    if (!m.transparent) return;
    if (m.userData.baseOpacity === undefined) m.userData.baseOpacity = m.opacity;
    _lum.copy(m.color);
    const bright = (_lum.r + _lum.g + _lum.b) / 3 > 0.6;
    const factor = bright ? PREMIUM_OPACITY_FACTOR_CLEAR : PREMIUM_OPACITY_FACTOR_TINTED;
    m.opacity = on ? m.userData.baseOpacity * factor : m.userData.baseOpacity;
  };
  root.traverse((node) => {
    if (!node.isMesh || node.userData.isDecal) return;
    [node.material, node.userData.originalMaterial, node.userData.baseMaterial].forEach((m) => {
      (Array.isArray(m) ? m : [m]).forEach(fix);
    });
  });
}
if (premiumRenderEl) premiumRenderEl.addEventListener('change', () => applyPremiumTransparency(model));

// Vignette produk-shot: overlay CSS (lihat #vignetteOverlay), bukan pass WebGL - lihat
// penjelasan di dekat ensureComposer() soal kenapa. Nyala/mati ikut checkbox premium saja,
// tidak ikut moving/still, supaya tidak pernah berkedip saat renderScene() berganti jalur.
const viewerEl = document.getElementById('viewer');
function syncPremiumLook() {
  if (viewerEl) viewerEl.classList.toggle('premium-look', !!(premiumRenderEl && premiumRenderEl.checked));
}
if (premiumRenderEl) premiumRenderEl.addEventListener('change', syncPremiumLook);
syncPremiumLook();

// --- Performa & GPU ---------------------------------------------------------------------------------------------
// Menampilkan GPU yang benar-benar dipakai WebGL, daftar GPU yang dilaporkan browser (lewat WebGPU, bila ada), dan
// peringatan bila yang dipakai render perangkat lunak (itu yang membuat semuanya lag). Browser tidak mengizinkan halaman
// memilih GPU tertentu; yang bisa dilakukan hanya meminta prioritas (powerPreference) dan menurunkan beban otomatis.
const gpuStatusEl = document.getElementById('gpuStatus');
const gpuAvailEl = document.getElementById('gpuAvail');
const gpuPrefEl = document.getElementById('gpuPref');
const gpuApplyEl = document.getElementById('gpuApply');
const gpuRecheckEl = document.getElementById('gpuRecheck');
const gpuAutoLightEl = document.getElementById('gpuAutoLight');
const gpuHintEl = document.getElementById('gpuHint');
const GPU_AUTOLIGHT_KEY = 'viewerGpuAutoLight';

function cleanGpuName(raw) {
  return String(raw || '').replace(/^ANGLE \((.*)\)$/, '$1').replace(/\(0x[0-9a-f]+\)/gi, '').replace(/Direct3D11.*$/i, '')
    .replace(/vs_\d_\d.*$/i, '').replace(/,\s*$/, '').replace(/\s{2,}/g, ' ').trim();
}
function activeGpuName() {
  try {
    const gl = renderer.getContext();
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    return cleanGpuName(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) || 'tidak diketahui';
  } catch { return 'tidak diketahui'; }
}
const gpuKind = (name) => {
  if (/swiftshader|basic render|llvmpipe|software|microsoft basic/i.test(name)) return 'software';
  if (/intel\(r\)|uhd|iris|radeon\(tm\) graphics|vega \d+ graphics/i.test(name) && !/arc|nvidia|geforce|rtx|gtx|radeon rx/i.test(name)) return 'integrated';
  return 'dedicated';
};

async function listWebGpuAdapters() {
  if (!navigator.gpu || !navigator.gpu.requestAdapter) return null;
  const found = new Map();
  for (const pref of ['high-performance', 'low-power']) {
    try {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: pref });
      if (!adapter) continue;
      const info = adapter.info || (adapter.requestAdapterInfo ? await adapter.requestAdapterInfo() : {});
      const name = cleanGpuName(info.description || [info.vendor, info.architecture, info.device].filter(Boolean).join(' ')) || 'GPU tanpa nama';
      const entry = found.get(name) || { name, prefs: [] };
      entry.prefs.push(pref === 'high-performance' ? 'performa tinggi' : 'hemat daya');
      found.set(name, entry);
    } catch { /* adapter tidak tersedia untuk preferensi ini */ }
  }
  return [...found.values()];
}

let gpuLightApplied = false;
async function refreshGpuPanel() {
  const name = activeGpuName();
  const kind = gpuKind(name);
  const pref = readGpuPref();
  gpuPrefEl.value = pref;
  gpuApplyEl.style.display = 'none';
  const label = { software: 'render perangkat lunak (TANPA GPU)', integrated: 'GPU terintegrasi', dedicated: 'GPU khusus' }[kind];
  gpuStatusEl.textContent = `${name} — ${label}`;
  gpuStatusEl.style.color = kind === 'software' ? '#e5484d' : (kind === 'integrated' ? '#d99100' : '');
  if (kind === 'software') {
    gpuHintEl.textContent = 'Browser tidak memakai GPU, jadi semua digambar oleh CPU dan akan lag. Nyalakan "Gunakan akselerasi perangkat keras" di pengaturan browser (chrome://settings/system), perbarui driver GPU, lalu muat ulang.';
  } else if (kind === 'integrated') {
    gpuHintEl.textContent = 'Yang dipakai GPU terintegrasi. Kalau laptop punya GPU lain (mis. NVIDIA), pilih "Performa tinggi" lalu terapkan; bila masih sama, atur di Windows: Pengaturan > Sistem > Layar > Grafik > pilih browser > Performa tinggi.';
  } else {
    gpuHintEl.textContent = 'GPU khusus aktif. Tidak perlu pengaturan lain.';
  }
  gpuAvailEl.textContent = 'Mencari GPU yang tersedia...';
  const adapters = await listWebGpuAdapters();
  if (adapters === null) {
    gpuAvailEl.textContent = 'Daftar GPU tidak bisa ditampilkan: browser ini hanya mengungkap GPU yang sedang aktif (WebGPU tidak tersedia).';
  } else if (!adapters.length) {
    gpuAvailEl.textContent = 'Browser tidak melaporkan GPU lain yang tersedia.';
  } else {
    gpuAvailEl.textContent = `GPU yang dilaporkan browser: ${adapters.map((a) => `${a.name} (${a.prefs.join(', ')})`).join('; ')}.`;
  }
  // Mode ringan: tanpa GPU, premium dimatikan dan resolusi diturunkan sekali saja supaya tidak lag.
  if (kind === 'software' && gpuAutoLightEl.checked && !gpuLightApplied) {
    gpuLightApplied = true;
    if (premiumRenderEl && premiumRenderEl.checked) { premiumRenderEl.checked = false; premiumRenderEl.dispatchEvent(new Event('change', { bubbles: true })); }
    renderer.setPixelRatio(1);
    setStatus('Tanpa GPU terdeteksi: mode ringan dinyalakan (render premium dimatikan).', 'ready');
  }
}
gpuPrefEl.addEventListener('change', () => {
  try { localStorage.setItem(GPU_PREF_KEY, gpuPrefEl.value); } catch { /* penyimpanan tidak tersedia */ }
  gpuApplyEl.style.display = gpuPrefEl.value === (renderer.__gpuPrefAtStart || readGpuPref()) ? 'none' : '';
});
renderer.__gpuPrefAtStart = readGpuPref();
gpuApplyEl.addEventListener('click', () => location.reload());
gpuRecheckEl.addEventListener('click', () => { gpuLightApplied = false; refreshGpuPanel(); });
try { gpuAutoLightEl.checked = localStorage.getItem(GPU_AUTOLIGHT_KEY) !== '0'; } catch { /* default nyala */ }
gpuAutoLightEl.addEventListener('change', () => { try { localStorage.setItem(GPU_AUTOLIGHT_KEY, gpuAutoLightEl.checked ? '1' : '0'); } catch { /* abaikan */ } });
refreshGpuPanel();

// --- Premium ala viewport Blender: berat hanya saat diam ---
//
// Terukur (mobil 1198 keping, laptop ini): render biasa 26 fps saat merakit, premium 19 fps;
// motor 48 keping diam: 47 vs 21 fps. Beban premium adalah beberapa pass layar penuh + AO,
// dibayar setiap frame walau tidak ada yang berubah.
// Jadi seperti viewport Blender: selama ada yang BERGERAK (merakit, kamera diputar, meja
// putar, reveal, mode gerak, merekam) dipakai render biasa yang cepat; begitu diam beberapa
// frame, satu frame premium digambar lalu DIBIARKAN di kanvas (preserveDrawingBuffer) tanpa
// digambar ulang. Ringan saat bergerak, bagus saat berhenti, hampir gratis saat diam.
// Warna hitam pekat & kaca bening adalah pengaturan material, jadi tetap berlaku saat bergerak.
// "Premium juga saat bergerak" memakai premium di setiap frame, untuk GPU yang kuat.
const PREMIUM_SETTLE_FRAMES = 4;
const PREMIUM_REFRESH_MS = 1000; // jaring pengaman: perubahan yang tidak lewat event (tekstur selesai dimuat, dsb.)
const premiumMotionEl = document.getElementById('premiumMotion');
let premiumStillFrames = 0;
let premiumFrameShown = false;
let premiumLastFull = 0;
const motionCamMatrix = new THREE.Matrix4();
const motionProjMatrix = new THREE.Matrix4();
function premiumInvalidate() { premiumFrameShown = false; premiumStillFrames = 0; premiumStillSince = 0; }

// Premium saat bergerak, OTOMATIS menurut kemampuan perangkat. Terukur di laptop ini: motor
// 48 keping merakit 38 fps dengan AO (115 tanpa) - masih mulus - sedangkan mobil 1198 keping
// tidak. Jadi tiap model dicoba dulu: selama bergerak dipakai premium sambil mengukur jarak
// antar-frame; kalau rata-ratanya lebih lambat dari ~30 fps, model itu turun ke render cepat
// sampai model berikutnya dimuat. Selama tetap cepat, pemantauannya terus berjalan.
const PREMIUM_MOTION_MAX_FRAME_MS = 34;
const PREMIUM_MOTION_WINDOW = 40;
let premiumMotionState = 'probe'; // 'probe' | 'on' | 'off'
let premiumMotionLastTime = 0;
const premiumMotionSamples = [];
// Model "berat" = banyak objek yang harus digambar per pass (keping + garis tepi). Premium menggambar ulang seluruh
// model beberapa kali per frame (RenderPass + G-buffer AO + MSAA), jadi pada model seperti mecha (1165 keping, ±3450
// objek) satu frame premium bisa ratusan milidetik. Untuk model berat: tidak perlu "mencoba" premium saat bergerak
// (itu yang membuat 4-5 detik pertama merakit tersendat), frame premium diam baru digambar setelah benar-benar diam
// sejenak, dan penyegaran berkala diperjarang.
const PREMIUM_HEAVY_OBJECTS = 1800;
let premiumHeavy = false;
const PREMIUM_HEAVY_SETTLE_MS = 450;
const PREMIUM_HEAVY_REFRESH_MS = 8000;
let premiumStillSince = 0;
function countRenderObjects(root) {
  let n = 0;
  root.traverse((o) => { if (o.isMesh || o.isLineSegments) n += 1; });
  return n;
}
function resetPremiumMotionBudget(root = null) {
  premiumHeavy = !!root && countRenderObjects(root) > PREMIUM_HEAVY_OBJECTS;
  premiumStillSince = 0;
  premiumMotionState = premiumHeavy ? 'off' : 'probe';
  premiumMotionSamples.length = 0;
  premiumMotionLastTime = 0;
}
function notePremiumMotionFrame() {
  const now = performance.now();
  // Jeda panjang (tab tidak aktif, baru mulai bergerak) bukan ukuran kecepatan render.
  if (premiumMotionLastTime && now - premiumMotionLastTime < 250) {
    premiumMotionSamples.push(now - premiumMotionLastTime);
    if (premiumMotionSamples.length > PREMIUM_MOTION_WINDOW) premiumMotionSamples.shift();
    // Jelas berat: jangan menunggu 40 frame lagi untuk menyerah (8 frame pertama rata-rata > 2x batas).
    if (premiumMotionState === 'probe' && premiumMotionSamples.length >= 8) {
      const head = premiumMotionSamples.slice(0, 8).reduce((a, b) => a + b, 0) / 8;
      if (head > PREMIUM_MOTION_MAX_FRAME_MS * 2) premiumMotionState = 'off';
    }
    if (premiumMotionSamples.length === PREMIUM_MOTION_WINDOW) {
      const avg = premiumMotionSamples.reduce((a, b) => a + b, 0) / premiumMotionSamples.length;
      premiumMotionState = avg > PREMIUM_MOTION_MAX_FRAME_MS ? 'off' : 'on';
    }
  }
  premiumMotionLastTime = now;
}
// 'input'/'change' tetap di seluruh dokumen: itu menandakan SETELAN berubah (roughness,
// exposure, warna latar, dst.), yang memang mengubah tampilannya - itu layak membatalkan
// frame premium yang tersimpan. 'pointerdown'/'pointerup'/'wheel'/'keydown'/'keyup' SEBELUM
// ini juga dipasang di seluruh dokumen, termasuk klik di PANEL kiri (tombol, dropdown, slider)
// yang sama sekali tidak menggerakkan kamera atau mengubah scene - akibatnya AO menyala-mati
// setiap kali mouse berpindah dari panel kembali ke model, terlihat seperti warna bayangan
// "berpindah". Dibatasi ke kanvas saja, tempat orbit/zoom/mode-gerak sungguhan terjadi.
['input', 'change'].forEach((t) => document.addEventListener(t, premiumInvalidate, true));
['pointerdown', 'pointerup', 'keydown', 'keyup', 'wheel'].forEach((t) => renderer.domElement.addEventListener(t, premiumInvalidate, true));
window.addEventListener('resize', premiumInvalidate);
function sceneIsMoving() {
  camera.updateMatrixWorld();
  const camMoved = !motionCamMatrix.equals(camera.matrixWorld) || !motionProjMatrix.equals(camera.projectionMatrix);
  motionCamMatrix.copy(camera.matrixWorld);
  motionProjMatrix.copy(camera.projectionMatrix);
  return camMoved
    || assemblyPhase === 'playing'
    || revealActive
    || autoRotateEl.checked
    || (driveModeEl.checked && driveKeys.size > 0)
    || !!(mediaRecorder && mediaRecorder.state === 'recording');
}

// Dibaca oleh gtaoPass.render() yang di-override di ensureComposer() - lihat penjelasan
// di situ soal KENAPA ini harus tetap lewat composer, bukan melompat ke renderer.render()
// mentah: dua pipeline itu tampilannya beda (vignette + kurva kontras cuma ada di composer),
// dan berganti-ganti di antara keduanya persis saat orbit sedikit tersendat (wajar - tangan
// manusia jarang menggeser mouse tanpa jeda sama sekali) terlihat sebagai warna yang
// berkedip/flicker.
//
// Percobaan pertama membuat composer SELALU jalan (hanya AO yang dilewati saat berat) - itu
// memang menghapus flicker-nya, tapi composer sendiri (target MSAA + beberapa render pass
// tambahan) jauh lebih berat daripada renderer.render() langsung, jadi orbit di model/
// perangkat yang tadinya lari ke jalur cepat sekarang malah terasa berat setiap saat, bukan
// cuma sesaat. Perbaikan yang benar: pindahkan tampilan yang harus SELALU sama (vignette,
// kontras - lihat #vignetteOverlay) ke CSS di atas kanvas, supaya konsisten tanpa peduli
// jalur render mana yang dipakai per frame - baru SETELAH itu jalur berat boleh melompat
// penuh ke renderer.render(), seringan sebelumnya, karena flicker-nya sudah tidak ada lagi
// alasan untuk muncul (CSS-nya tidak pernah mati-nyala).
function renderScene(force = false) {
  syncMirror();
  // Latar disembunyikan hanya oleh ekspor PNG transparan; clear alpha tidak bisa dipakai
  // sebagai tanda karena renderer dibuat dengan alpha:true (nilainya 0 sepanjang waktu).
  if (!premiumRenderEl || !premiumRenderEl.checked || !skySphere.visible) {
    renderer.render(scene, camera);
    return;
  }
  if (!force) {
    const moving = sceneIsMoving();
    if (moving) {
      const forced = !!(premiumMotionEl && premiumMotionEl.checked);
      if (!forced && premiumMotionState === 'off') {
        premiumInvalidate();
        renderer.render(scene, camera);
        return;
      }
      if (!forced) notePremiumMotionFrame();
    } else {
      premiumMotionLastTime = 0;
    }
    if (!moving) {
      premiumStillFrames += 1;
      const now = performance.now();
      if (!premiumStillSince) premiumStillSince = now;
      if (premiumFrameShown && now - premiumLastFull < (premiumHeavy ? PREMIUM_HEAVY_REFRESH_MS : PREMIUM_REFRESH_MS)) return;
      if (!premiumFrameShown && (premiumStillFrames < PREMIUM_SETTLE_FRAMES || (premiumHeavy && now - premiumStillSince < PREMIUM_HEAVY_SETTLE_MS))) {
        renderer.render(scene, camera);
        return;
      }
    } else {
      premiumStillSince = 0;
    }
  }
  ensureComposer();
  renderer.getDrawingBufferSize(drawingBufferSize);
  if (!drawingBufferSize.equals(composerSize)) {
    composerSize.copy(drawingBufferSize);
    composer.setSize(composerSize.x, composerSize.y);
  }
  // Jari-jari AO relatif terhadap ukuran model: tetap "selebar sela brick" untuk motor 48
  // keping maupun set 3000 keping.
  //
  // Radius 0.12x dan depthPhi/normalPhi rendah (2/3) membuat AO "menyebar" ke permukaan
  // lengkung (tangki motor, fender) seperti awan abu-abu, bukan menempel di celah antar-keping
  // saja - sama persis masalah yang sudah ditala di scene/look.js untuk AO kota (lihat radius
  // kecil + depthPhi/normalPhi tinggi di sana). Radius dikecilkan jadi seukuran satu stud, dan
  // denoiser dibuat menghormati tepi kedalaman/normal jauh lebih ketat supaya AO berhenti di
  // tepi lengkungan alih-alih membaur ke seberangnya.
  if (gtaoScale !== modelMaxDim) {
    gtaoScale = modelMaxDim;
    gtaoPass.updateGtaoMaterial({ radius: Math.max(modelMaxDim * 0.04, 3), distanceExponent: 1.0, thickness: Math.max(modelMaxDim * 0.025, 1.5), scale: 2.2, samples: 8 });
    gtaoPass.updatePdMaterial({ lumaPhi: 10, depthPhi: 40, normalPhi: 6, radius: 6, rings: 2, samples: 12 });
  }
  composer.render();
  premiumFrameShown = true;
  premiumLastFull = performance.now();
}

function renderFrame() {
  syncRackCameraLock();
  applySmoothedZoom();
  controls.update();
  renderScene();
}

function animate() {
  requestAnimationFrame(animate);
  const delta = clock.getDelta();

  // while a recording is active, the fixed-interval capture loop (see startRecording)
  // is the one advancing the timeline and rendering, in exact even virtual steps —
  // skipping it here avoids double-stepping/double-rendering, and means the on-screen
  // preview during recording is drawn from literally the same calls the video captures
  const isRecording = mediaRecorder && mediaRecorder.state === 'recording';
  if (!isRecording && !noClipRunning) {
    stepSimulation(delta, false);
    stepDrive(delta);
    renderFrame();
  }
}
animate();
