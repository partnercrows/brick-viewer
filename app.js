import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { LDrawLoader } from 'three/addons/loaders/LDrawLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { parseColorIntent, describeColorDirective } from './ai-color-intent.js';
import { selectFewShotExample } from './ai-fewshot.js';
import { computeAABB, detectOverlaps, detectFloating, findRestingSurfaceY, xzOverlapFraction } from './ai-geometry.js';

const PARTS_LIBRARY_PATH = 'https://raw.githubusercontent.com/gkjohnson/ldraw-parts-library/master/complete/ldraw/';
const STUDIO_COLOR = 0xc1d4d7;
let sequentialOverlap = 0.15; // mutable — build-style presets tune this

// Locally bundled part geometry (see scripts/bundle-common-parts.py) — every part our
// own built-in model library (models/*.mpd) and the AI generator's core whitelist
// actually use, fetched once so the app doesn't depend on the live CDN mirror's uptime
// or rate limits for the common case. Anything not bundled (rare/uncommon parts) still
// falls back to the CDN below, so coverage is never reduced, just made more resilient.
let LOCAL_LDRAW_FILES = new Set();
function loadLocalLdrawManifest() {
  return fetch('ldraw-library/manifest.json')
    .then((res) => res.json())
    .then((data) => { LOCAL_LDRAW_FILES = new Set(data.files || []); })
    .catch(() => { LOCAL_LDRAW_FILES = new Set(); });
}
const localLdrawManifestReady = loadLocalLdrawManifest();

// LDrawLoader tries several speculative paths for a single subfile reference before
// landing on the right one — a bare primitive name like "stud4.dat" gets guessed as
// "parts/stud4.dat" first (wrong folder), and a subfolder-prefixed primitive reference
// like "48\4-4edge.dat" can surface as "parts/48/...", "parts/p/48/...", or "p/p/48/..."
// depending on which fallback stage the loader is in — all of which are really just
// "p/48/4-4edge.dat" with redundant/misplaced "parts/"+"p/" segments stacked on front.
// Rather than pattern-match each specific malformed guess, collapse ANY leading run of
// "parts/"/"p/" segments down to the meaningful trailing path, then re-derive where the
// file actually lives from that — robust to whichever guess the loader happens to make.
function resolveLocalLdrawPath(relPath) {
  if (LOCAL_LDRAW_FILES.has(relPath)) return relPath;
  const core = relPath.replace(/^(?:parts\/|p\/)+/i, '');
  const subpartMatch = core.match(/^s\/(.+)$/i);
  if (subpartMatch) {
    const candidate = `parts/s/${subpartMatch[1]}`;
    return LOCAL_LDRAW_FILES.has(candidate) ? candidate : null;
  }
  const subfolderMatch = core.match(/^(48|8)\/(.+)$/i);
  if (subfolderMatch) {
    const candidate = `p/${subfolderMatch[1]}/${subfolderMatch[2]}`;
    return LOCAL_LDRAW_FILES.has(candidate) ? candidate : null;
  }
  if (LOCAL_LDRAW_FILES.has(`parts/${core}`)) return `parts/${core}`;
  if (LOCAL_LDRAW_FILES.has(`p/${core}`)) return `p/${core}`;
  return null;
}

// The current gkjohnson library keeps LDraw subparts in `parts/s/`, while the
// Three.js LDrawLoader first probes `parts/<name>.dat` for a reference such as
// `6015s01.dat`. Redirect only that subpart naming pattern; ordinary parts must
// continue resolving from `parts/` and primitives from `p/`.
const ldrawLoadingManager = new THREE.LoadingManager();
ldrawLoadingManager.setURLModifier((url) => {
  const match = url.match(/(\/complete\/ldraw\/parts\/)([^/]*s\d+\.dat)(?=\?|$)/i);
  const cdnUrl = (!match || match[1].endsWith('/parts/s/')) ? url : url.replace(match[1], `${match[1]}s/`);

  const relMatch = cdnUrl.match(/\/complete\/ldraw\/(.+?)(?:\?|$)/i);
  const relPath = relMatch && relMatch[1];
  if (!relPath) return cdnUrl;

  const localHit = resolveLocalLdrawPath(relPath);
  if (localHit) return `ldraw-library/${localHit}`;
  return cdnUrl;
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
  scored.sort((a, b) => b.score - a.score);
  let candidates = scored.slice(0, limit).map((s) => s.p);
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
  rain: { pieceSpeed: 0.5, overlap: 0.1, cameraFollow: false, scatterLayout: 'rain', orderBy: 'height', easing: 'gravity' },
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
const buildStyleEl = document.getElementById('buildStyle');
const pieceSpeedEl = document.getElementById('pieceSpeed');
const autoTargetDurationEl = document.getElementById('autoTargetDuration');
const targetDurationSecondsEl = document.getElementById('targetDurationSeconds');
const targetDurationReadoutEl = document.getElementById('targetDurationReadout');
const scatterLayoutEl = document.getElementById('scatterLayout');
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
const backgroundColorPickerEl = document.getElementById('backgroundColorPicker');
const backgroundPatternEl = document.getElementById('backgroundPattern');
const gradientColorsRowEl = document.getElementById('gradientColorsRow');
const backgroundColorRowEl = document.getElementById('backgroundColorRow');
const gradientColorCenterEl = document.getElementById('gradientColorCenter');
const gradientColorEdgeEl = document.getElementById('gradientColorEdge');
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
const watermarkCustomYEl = document.getElementById('watermarkCustomY');
const watermarkCustomZEl = document.getElementById('watermarkCustomZ');
const watermarkLogoControlsEl = document.getElementById('watermarkLogoControls');
const watermarkLogoInputEl = document.getElementById('watermarkLogoInput');
const watermarkLogoUploadBtn = document.getElementById('watermarkLogoUpload');
const watermarkLogoNameEl = document.getElementById('watermarkLogoName');
const clearWatermarkBtn = document.getElementById('clearWatermark');
const recordAspectEl = document.getElementById('recordAspect');
const autoAssembleOnRecordEl = document.getElementById('autoAssembleOnRecord');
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

const camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 0.1, 5000);
camera.position.set(150, 150, 250);

const renderer = new THREE.WebGLRenderer({
  antialias: true,
  preserveDrawingBuffer: true, // required for smooth canvas.captureStream() recording — avoids extra internal readback copies
  powerPreference: 'high-performance',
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

const pmremGenerator = new THREE.PMREMGenerator(renderer);
scene.environment = pmremGenerator.fromScene(new RoomEnvironment(), 0.04).texture;
pmremGenerator.dispose();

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
const ZOOM_LERP = 0.18;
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
  const newDistance = THREE.MathUtils.lerp(currentDistance, targetZoomDistance, ZOOM_LERP);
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
dirLight.shadow.radius = 4;
dirLight.shadow.blurSamples = 8;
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
function updateLightForModelScale(scaleOverride) {
  const scale = scaleOverride || modelMaxDim;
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
  renderer.shadowMap.needsUpdate = true;
}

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
    colorAttr.setXYZ(i, mixed.r, mixed.g, mixed.b);
  }
  colorAttr.needsUpdate = true;
}

function applyGradientBackground() {
  const centerHex = gradientColorCenterEl.value;
  const edgeHex = gradientColorEdgeEl.value;
  const falloffK = Math.max(modelMaxDim * 3, 80);
  // `ground`'s PlaneGeometry lies natively in local XY (rotated -90° on X onto the
  // world floor as a mesh transform, not baked into the geometry) — local Y is the
  // horizontal "world Z" axis here. `skySphere` sits unrotated at the same origin, so
  // its local Z is directly the world horizontal axis. Same falloffK, same formula,
  // same physical quantity (horizontal distance from the Y axis) on both — that's
  // what guarantees they agree at the shared boundary.
  applyRadialGradientColors(ground.geometry, 'y', falloffK, centerHex, edgeHex);
  applyRadialGradientColors(skySphere.geometry, 'z', falloffK, centerHex, edgeHex);
}

function updateBackgroundPattern() {
  const isGradient = backgroundPatternEl.value === 'gradient';
  gradientColorsRowEl.style.display = isGradient ? 'block' : 'none';
  // "Warna latar" only does anything for the plain studio background — every other pattern
  // paints over it. It used to stay visible and enabled regardless, so for six of the seven
  // patterns it silently did nothing, which reads as the app being broken rather than the
  // control being inapplicable. Hidden on the same principle as the gradient colours above.
  backgroundColorRowEl.style.display = backgroundPatternEl.value === 'none' ? '' : 'none';
  const oldMap = groundMat.map;

  if (isGradient) {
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
    if (oldMap) oldMap.dispose();
    return;
  }

  groundMat.vertexColors = false;
  skyMat.vertexColors = false;
  const patternMap = makeBackgroundPatternTexture(backgroundPatternEl.value);
  // Keep the floor and the curved studio wall as one continuous backdrop. A
  // pattern selected for the floor should not leave the wall in the old color.
  groundMat.map = patternMap;
  skyMat.map = patternMap;
  const backdropColor = backgroundPatternEl.value === 'none' ? backgroundColorPickerEl.value : '#ffffff';
  groundMat.color.set(backdropColor);
  skyMat.color.set(backdropColor);
  groundMat.needsUpdate = true;
  skyMat.needsUpdate = true;
  if (oldMap && oldMap !== patternMap) oldMap.dispose();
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
  return node.children.some((c) => c.isMesh);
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

// Runs once right after a model is loaded/committed, before any selection/recolor pass
// has a chance to lazily snapshot `mesh.material` into userData.originalMaterial/
// baseMaterial (setPartHighlighted/applyColorToPart/applyColorTheme). As long as this
// upgrade happens first, every later `.clone()` of that snapshot naturally stays a
// MeshPhysicalMaterial with clearcoat intact — no other call site needs to change.
function upgradeMaterialsToClearcoat(root) {
  root.traverse((node) => {
    if (!node.isMesh) return;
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
    watermarkMesh.position.set(
      parseFloat(watermarkCustomXEl.value) * modelMaxDim,
      ground.position.y + parseFloat(watermarkCustomYEl.value) * modelMaxDim,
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
function getRestWorldAABB(part) {
  if (part.userData.restWorldBox) return part.userData.restWorldBox;
  const localBox = getLocalBoundingBox(part);
  const box = new THREE.Box3();
  if (localBox.isEmpty()) {
    part.userData.restWorldBox = box;
    return box;
  }
  let matrix = new THREE.Matrix4().compose(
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
  BOX_CORNER_OFFSETS.forEach(([fx, fy, fz]) => {
    restBoxCornerScratch
      .set(fx ? localBox.max.x : localBox.min.x, fy ? localBox.max.y : localBox.min.y, fz ? localBox.max.z : localBox.min.z)
      .applyMatrix4(matrix);
    box.expandByPoint(restBoxCornerScratch);
  });
  part.userData.restWorldBox = box;
  return box;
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
  const cellSize = (modelMaxDim * 1.2) / Math.max(cols, rows) + modelMaxDim * 0.14;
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
  const radius = Math.max(modelMaxDim * 0.55 + Math.sqrt(n) * modelMaxDim * 0.18, clearRadius + modelMaxDim * 0.1);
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
  const targetArcSpacing = modelMaxDim * 0.22;
  // Wider margin than the other layouts' — this ring hugs closer to the model by
  // design, so its innermost ring needs a bigger buffer past clearRadius to actually
  // clear the model's footprint instead of grazing it (was 0.1, too tight: parts
  // flying in from here could still clip the model itself before ever reaching
  // another part).
  const baseRadius = clearRadius + modelMaxDim * 0.3;
  const ringStep = modelMaxDim * 0.16;

  const positions = [];
  let ringIndex = 0;
  while (positions.length < n) {
    const radius = baseRadius + ringIndex * ringStep;
    const circumference = 2 * Math.PI * radius;
    const countThisRing = Math.max(1, Math.min(n - positions.length, Math.floor(circumference / targetArcSpacing)));
    for (let i = 0; i < countThisRing; i++) {
      const angle = (i / countThisRing) * Math.PI * 2;
      positions.push(new THREE.Vector3(center.x + Math.cos(angle) * radius, baseY, center.z + Math.sin(angle) * radius));
    }
    ringIndex++;
  }

  return parts.map((part, i) => ({
    pos: positions[i],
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
    const dropHeight = modelMaxDim * (1.2 + Math.random() * 0.6);
    const pos = new THREE.Vector3(worldPos.x, worldPos.y + dropHeight, worldPos.z);
    return { pos, quat: new THREE.Quaternion() };
  });
}

const LAYOUT_FNS = {
  grid: computeGridLayout,
  circle: computeCircleLayout,
  random: computeRandomLayout,
  rain: computeRainLayout,
  neat: computeNeatRingLayout,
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
function computeConnectionGraphs(parts, typicalPartDim) {
  const yTol = Math.max(typicalPartDim * SUPPORT_Y_TOLERANCE_FACTOR, 1e-4);
  const contactTol = Math.max(typicalPartDim * CONTACT_TOLERANCE_FACTOR, 1e-4);
  const boxes = parts.map(getRestWorldAABB);
  const supports = new Map(parts.map((p) => [p, new Set()]));
  const contacts = new Map(parts.map((p) => [p, new Set()]));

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
function buildTierComparator(parts, { preferBuildStep, heightTolerance = 1 }) {
  const posByPart = new Map(parts.map((p) => [p, getRestWorldPosition(p, new THREE.Vector3())]));
  const indexByPart = new Map(parts.map((p, i) => [p, i]));

  return function compare(a, b) {
    if (preferBuildStep) {
      const sa = (a.userData && typeof a.userData.startingBuildingStep === 'number') ? a.userData.startingBuildingStep : 0;
      const sb = (b.userData && typeof b.userData.startingBuildingStep === 'number') ? b.userData.startingBuildingStep : 0;
      if (sa !== sb) return sa - sb;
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
    if (pa.z !== pb.z) return pa.z - pb.z;
    if (pa.x !== pb.x) return pa.x - pb.x;
    return indexByPart.get(a) - indexByPart.get(b);
  };
}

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

  while (result.length < parts.length) {
    let next = pickFrom(frontier);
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

// Broad-phase: for each part, the short list of OTHER parts close enough to its rest
// position to ever matter for collision-avoidance sampling below. This is still a
// one-time, prepare-time pass (not per-frame), but there's no reason to check every
// part against every other part for models with hundreds/thousands of parts when only
// spatially-close pairs can ever actually collide.
function computeAssemblyNeighbors(entries, partMaxDims, medianDim) {
  const RADIUS_FACTOR = 3.5;
  entries.forEach((e, i) => {
    const r = Math.max(partMaxDims[i], medianDim) * RADIUS_FACTOR;
    e.nearby = entries.filter((c, j) => j !== i && e.restWorldPos.distanceTo(c.restWorldPos) < r + c.restRadius);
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

// Scores all six axes and keeps them RANKED, cheapest-obstruction first, rather than
// only the winner: if the best axis still turns out to collide once the whole flight is
// sampled, collision avoidance needs a real alternative to fall back to (see
// precomputeCollisionAvoidance). Crucially the sweep runs out to the SAME distance the
// piece will actually travel on its final slide — testing a shorter reach than the path
// covers is how a corridor could be declared clear and still pass through something.
function computeApproachDirections(entries, { perPartDuration, groundY, medianDim, partMaxDims, arcHeightBase }) {
  const partDurationOf = (e) => perPartDuration * (e.durationScale || 1);
  const size = new THREE.Vector3();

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
    const axesToScore = isRod
      ? APPROACH_AXES.filter((axis) => axis[longAxisIndex] !== 0)
      : APPROACH_AXES;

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

    // Stable by the listed order, so an unobstructed piece still defaults to top-down.
    scored.sort((a, b) => (a.blocked - b.blocked) || (a.rank - b.rank));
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
    e.liftHeight = useArc ? arcHeightBase : 0;
    applyApproach(e, e.approachAxis || APPROACH_AXES[0], e.standoff);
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
  e.ctrl2World.copy(e.restWorldPos).addScaledVector(e.approachWorld, standoff);
}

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
  e.ctrl1World.copy(e.restWorldFromPos).lerp(e.restWorldPos, DEPARTURE_LATERAL_FRACTION);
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

function buildArcLengthTable(e) {
  if (!e.ctrl1) { e.arcTable = null; return; }
  // Reused rather than reallocated: collision avoidance rebuilds this for every candidate
  // path it tries, and a fresh array each time is pure garbage — profiling attributed most
  // of a 28s prepare on the Vespa to GC and native work rather than to any algorithm.
  const table = (e.arcTable && e.arcTable.length === ARC_TABLE_SEGMENTS + 1)
    ? e.arcTable
    : new Float32Array(ARC_TABLE_SEGMENTS + 1);
  table[0] = 0;
  evaluateFlightPath(arcSampleA, e.fromPos, e.ctrl1, e.ctrl2, e.toPos, 0);
  let total = 0;
  for (let i = 1; i <= ARC_TABLE_SEGMENTS; i++) {
    evaluateFlightPath(arcSampleB, e.fromPos, e.ctrl1, e.ctrl2, e.toPos, i / ARC_TABLE_SEGMENTS);
    total += arcSampleA.distanceTo(arcSampleB);
    table[i] = total;
    arcSampleA.copy(arcSampleB);
  }
  if (total <= 1e-6) { e.arcTable = null; return; } // degenerate path: nothing to even out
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

// Closest-point-on-AABB-to-sphere-center test — O(1), no allocation.
function sphereIntersectsBox3(center, radius, box) {
  // Same squared-distance-to-box test, written out rather than calling a clamp helper three
  // times. This is the innermost operation of the whole prepare — millions of calls while
  // the collision search scores candidate paths — and profiling put 3.5s of an 8.7s prepare
  // here on the 1057-part Vespa, plus another 1.1s inside the clamp calls themselves.
  // Accumulating per axis also allows bailing out as soon as the distance already exceeds
  // the radius, which most non-overlapping pairs do on the first or second axis.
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
const COLLISION_MAX_ITERATIONS = 5;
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
function precomputeCollisionAvoidance(entries, { arcHeightBase, perPartDuration, easeFn, useArc }) {
  if (!useArc) return;
  const sampleWorldPos = new THREE.Vector3();
  const dryRunOrder = [...entries].sort((a, b) => a.delay - b.delay);
  const partDurationOf = (e) => perPartDuration * (e.durationScale || 1);

  // Cost, not just a yes/no: when no candidate path is completely clear, the search has to
  // be able to tell a near miss from a deep pass-through and keep the least bad one.
  // `abortAtOrAbove` lets the search stop counting a candidate the moment it can no longer
  // beat the best one found so far — the exact count only matters while it is still lower.
  // The chosen candidate is unaffected: a candidate abandoned this way was already not
  // better. Profiling put 5.1s of a 28s prepare in here on the 1057-part Vespa.
  function pathCost(e, abortAtOrAbove) {
    const duration = partDurationOf(e);
    const limit = abortAtOrAbove === undefined ? Infinity : abortAtOrAbove;
    let hits = 0;
    let firstEasedT = null;
    for (let s = 0; s < COLLISION_SAMPLE_COUNT; s++) {
      if (hits >= limit) break;
      const t = s / (COLLISION_SAMPLE_COUNT - 1);
      const eased = easeFn(t);
      // Through the SAME arc-length mapping the runtime uses. Sampling the curve at the
      // eased value directly — as this did before pacing was evened out — walks a
      // different set of points along the very same curve, so the search was checking
      // positions the piece never actually occupies while missing ones it does. Any
      // collision result from a path the runtime does not follow is worthless.
      evaluateFlightPath(
        sampleWorldPos, e.restWorldFromPos, e.ctrl1World, e.ctrl2World, e.restWorldPos,
        arcProgressToParam(e, eased)
      );
      const absTime = e.delay + t * duration;
      for (const c of e.nearby) {
        // Three states, and two of them are solid obstacles at DIFFERENT places: a
        // neighbour that has already landed occupies its rest box, one that has not
        // launched yet is still lying in the parts pile and occupies its scatter box.
        // Only checking the landed case meant paths flew straight through pieces waiting
        // their turn — visible, solid pieces (measured: 12-25 such crossings per model).
        // Pieces mid-flight are still skipped: both are moving, and two things passing in
        // the air doesn't read as clipping through the build.
        const stillPiled = c.delay > absTime;
        // Brushing past its own pile neighbours in the instant a piece is lifted clear is
        // not the defect being prevented — that is just picking a brick out of a heap, and
        // it happens with real bricks too. Worse, no amount of extra clearance can fix a
        // contact that occurs while the piece is still sitting in the heap, so counting it
        // sent the search through every candidate and left the piece at MAXIMUM lift:
        // measured 35 of 95 pieces pinned to the ceiling value, with consecutive pieces
        // differing by up to 1.75 arc-heights, which is what made the sequence look jerky.
        if (stillPiled && eased < PILE_CLEARANCE_IGNORE_UNTIL) continue;
        // Emptiness is a fixed property of each box, so it is resolved once when the entry
        // is built rather than re-tested here — Box3.isEmpty is trivial but was being
        // called once per sample per neighbour, which profiled at 3.4s of a 28s prepare.
        const obstacle = stillPiled
          ? (c.scatterBoxUsable ? c.scatterWorldBox : null)
          : (absTime >= c.landTimeAbs ? (c.restBoxUsable ? c.restWorldBox : null) : null);
        if (!obstacle) continue;
        if (sphereIntersectsBox3(sampleWorldPos, e.restRadius, obstacle)) {
          hits++;
          if (firstEasedT === null) firstEasedT = eased;
        }
      }
    }
    return { hits, firstEasedT };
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

  dryRunOrder.forEach((e) => {
    if (!e.nearby || !e.nearby.length) return;

    const baseStandoff = baseStandoffOf.get(e);
    const baseLift = e.liftHeight;
    const ranking = e.approachRanking || [e.approachAxis];

    const candidates = [];
    const axesToTry = ranking.slice(0, 3);
    for (let iter = 0; iter <= COLLISION_MAX_ITERATIONS; iter++) {
      const lift = baseLift + arcHeightBase * COLLISION_ARC_BUMP_FACTOR * iter;
      axesToTry.forEach((axis, axisRank) => candidates.push({ lift, axis, standoff: baseStandoff, axisRank }));
    }
    const maxLift = baseLift + arcHeightBase * COLLISION_ARC_BUMP_FACTOR * COLLISION_MAX_ITERATIONS;
    [0.55, 0.3, 0.12, 0].forEach((factor) =>
      candidates.push({ lift: maxLift, axis: ranking[0], standoff: baseStandoff * factor, axisRank: 0 })
    );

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
      (x.lift - y.lift) ||
      (x.axisRank - y.axisRank) ||
      (y.standoff - x.standoff)
    );

    const apply = (cfg) => {
      e.liftHeight = cfg.lift;
      applyApproach(e, cfg.axis, cfg.standoff);
      applyFlightLift(e);
      // Rebuilt per candidate: the mapping depends on the curve's shape, and each
      // candidate reshapes it. Without this the search would score every candidate through
      // whichever shape happened to be measured last.
      buildArcLengthTable(e);
    };

    let best = null;
    for (const cfg of candidates) {
      apply(cfg);
      const cost = pathCost(e, best === null ? undefined : best.cost).hits;
      if (cost === 0) { prevLift = cfg.lift; return; } // clear — keep it and stop
      if (best === null || cost < best.cost) best = { cfg, cost };
    }
    apply(best.cfg);
    prevLift = best.cfg.lift;
  });
}

// Even out the pace along each finished path. Deliberately a separate pass AFTER the
// search: the search reshapes the curve many times per piece, and the table only needs to
// describe the shape that was actually kept.
function buildArcLengthTables(entries) {
  entries.forEach(buildArcLengthTable);
}

function prepareAssembly(root, parts = null, { reframeCamera = true } = {}) {
  revealActive = false; // a fresh scatter/prepare should take over the camera, not the reveal sweep
  stopMusic(); // a fresh prepare is a fresh take — don't let a previous run's track keep playing under it
  root.updateMatrixWorld(true);
  const targetParts = parts || collectParts(root);
  currentAssemblyScope = parts;

  if (!targetParts.length) {
    explodeParts = [];
    assemblyPhase = 'idle';
    return;
  }

  // Auto target duration: rescale pacing to fit a requested total runtime instead of
  // the fixed per-piece slider — essential for big official sets, where even the
  // fastest manual pieceSpeed produces a multi-minute video, impractical for
  // short-form content. Bypasses the slider element entirely (its own min/max would
  // silently clamp a computed value meant for hundreds of parts) and instead mutates
  // the same perPartDuration/sequentialOverlap the slider itself would otherwise
  // drive, preserving whichever overlap RATIO is currently active so the chosen
  // build style's "feel" carries through, just rescaled to hit the target duration.
  if (autoTargetDurationEl.checked) {
    const targetSeconds = Math.max(1, parseFloat(targetDurationSecondsEl.value) || 30);
    const overlapRatio = perPartDuration > 0 ? THREE.MathUtils.clamp(sequentialOverlap / perPartDuration, 0, 0.9) : 0.2;
    const n = targetParts.length;
    const denom = n - (n - 1) * overlapRatio;
    perPartDuration = Math.max(0.03, targetSeconds / Math.max(denom, 1));
    sequentialOverlap = perPartDuration * overlapRatio;
    targetDurationReadoutEl.textContent = `≈${perPartDuration.toFixed(3)} detik/keping untuk ${n} bagian dalam ${targetSeconds} detik`;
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
  if (layoutKey !== 'rain') {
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
  const useArc = layoutKey !== 'rain';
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
    combinedBox.expandByPoint(scatteredWorldPos);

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
      delay: 0,
      landed: false,
      durationScale,
      restWorldBox,
      restWorldPos,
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
  const { supports: supportGraph, contacts: contactGraph } = computeConnectionGraphs(targetParts, medianDim);
  // "On the ground" has to be a tolerance, not equality: the scatter floor clamp and the
  // model's own base sit a fraction of a part above the ground plane by design.
  const groundContactTol = Math.max(medianDim * 0.5, modelMaxDim * 0.01);
  const isGrounded = (part) => {
    const box = getRestWorldAABB(part);
    return !box.isEmpty() && (box.min.y - ground.position.y) <= groundContactTol;
  };
  const tierCompare = buildTierComparator(targetParts, {
    preferBuildStep: !preferHeight,
    heightTolerance: Math.max(medianDim * 0.15, 1),
  });
  const { order: buildOrder, unattachedPlacements } = orderByConnectedGrowth(
    targetParts, supportGraph, contactGraph, isGrounded, tierCompare
  );
  lastUnattachedPlacements = unattachedPlacements;
  buildOrder.forEach((part, i) => {
    entryByPart.get(part).delay = i * (perPartDuration - sequentialOverlap);
  });

  // Collision-aware movement: precomputed once here (not reactively per frame) so any
  // correction is a value already fixed and eased in continuously — see
  // precomputeCollisionAvoidance's comment for why that's what keeps this from ever
  // visibly "popping". Order matters: neighbours feed the approach-direction choice,
  // which fixes each part's arrival axis, which the flight paths are then built around,
  // and only then is any extra clearance layered on without disturbing that axis.
  // Resolved once here so the collision search's inner loop never re-derives them: box
  // emptiness never changes, and a piece's landing time follows straight from its delay.
  explodeParts.forEach((e) => {
    e.restBoxUsable = !!(e.restWorldBox && !e.restWorldBox.isEmpty());
    e.scatterBoxUsable = !!(e.scatterWorldBox && !e.scatterWorldBox.isEmpty());
    e.landTimeAbs = e.delay + perPartDuration * (e.durationScale || 1);
  });

  computeAssemblyNeighbors(explodeParts, partMaxDims, medianDim);
  computeApproachDirections(explodeParts, {
    perPartDuration,
    groundY: ground.position.y,
    medianDim,
    partMaxDims,
    arcHeightBase: arcHeight,
  });
  buildFlightPaths(explodeParts, { arcHeightBase: arcHeight, useArc });
  precomputeCollisionAvoidance(explodeParts, {
    arcHeightBase: arcHeight,
    perPartDuration,
    easeFn: EASING_FNS[(activePreset && activePreset.easing) || 'smoothstep'] || easeAssembly,
    useArc,
  });
  buildArcLengthTables(explodeParts);

  explodeParts.forEach((e) => {
    e.part.position.copy(e.fromPos);
    e.part.quaternion.copy(e.fromQuat);
  });

  explodeState = { elapsed: 0, useArc, arcHeight };
  assemblyPhase = 'ready';
  updatePlayPauseButton();
  if (reframeCamera) {
    frameCameraToBoxAroundAnchor(combinedBox, center);
  }
  // Request an immediate refresh after the batch transform so the next frame cannot
  // briefly display the previous assembled/scattered pose's shadow.
  renderer.shadowMap.needsUpdate = true;

  if (cameraFollowEl.checked) {
    refreshFollowParams();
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
}

// --- Playback transport (play / pause / restart / stop) ---
function playAssembly() {
  if (!model || !explodeParts.length) return;
  if (assemblyPhase === 'done' || assemblyPhase === 'idle') {
    prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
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
  explodeParts.forEach((e) => {
    e.part.position.copy(e.fromPos);
    e.part.quaternion.copy(e.fromQuat);
    e.landed = false;
  });
  renderer.shadowMap.needsUpdate = true; // parts snapped back — refresh, same reason as above
  stopMusic();
  assemblyPhase = 'ready';
  updatePlayPauseButton();
  setStatus('Dihentikan. Tekan "Mulai rakit" untuk merakit lagi.', 'ready');
}

function updatePlayPauseButton() {
  playPauseBtn.textContent = assemblyPhase === 'playing' ? 'Jeda' : 'Mulai rakit';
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
const RECORDING_AUDIO_DELAY_SECONDS = 0.35;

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
    musicGain.connect(audioDestination);
  }
  return audioCtx;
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
  fairydust: 'audio/Fairy Dust.mp3',
  wow: 'audio/Wow.mp3',
};
Object.entries(BUILTIN_SOUNDS).forEach(([key, url]) => {
  fetch(encodeURI(url))
    .then((res) => res.arrayBuffer())
    .then((data) => getAudioContext().decodeAudioData(data))
    .then((buffer) => customSounds.set(key, buffer))
    .catch((err) => console.warn(`Gagal memuat suara bawaan "${key}":`, err));
});

function playCustomSound(ctx, choiceValue, startTime = ctx.currentTime, output = monitorGain) {
  // "variasi" per-piece option: a different bundled pop each hit, like real bricks
  // clicking together, instead of one identical sound repeated for every part
  let key = choiceValue;
  if (key === 'pop-mix') {
    const pool = ['pop1', 'pop2', 'pop3'].filter((k) => customSounds.has(k));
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
  const startTime = audioCtx.currentTime + RECORDING_AUDIO_DELAY_SECONDS;
  recordingAudioQueue.splice(0).forEach((event) => {
    if (event.type === 'snap') emitSnapSound(audioCtx, event.choice, startTime, recordingGain);
    else emitCompletionSound(audioCtx, event.choice, startTime, recordingGain);
  });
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
function loadLDrawText(text, fileLabel, recordingBaseName, opts = {}) {
  setStatus('Memuat model...', 'loading');

  const loader = new LDrawLoader(ldrawLoadingManager);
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
          group.rotation.x = Math.PI; // LDraw uses Y-down; flip for a natural upright view
          group.traverse((node) => {
            if (node.isMesh) node.castShadow = true;
          });
          presentImportPreview(group, fileLabel || 'Model', recordingBaseName || fileLabel || 'brick-model', text);
          // restoring the last session's model after a refresh is not a "new import"
          // the user needs to re-confirm — they already confirmed it once before
          if (opts.skipPreview) commitPendingImport();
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
      mats.forEach((m) => m?.dispose());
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

function commitPendingImport() {
  if (!pendingImport) return;
  const { group, fileLabel, recordingBaseName, text } = pendingImport;
  pendingImport = null;
  importPreviewBarEl.style.display = 'none';

  currentModelFileName = recordingBaseName;
  setLoadedModelLabel(fileLabel);
  selectedParts.clear();
  updateSelectionCount();
  model = group;

  setEdgesVisible(group, showEdgesEl.checked);
  upgradeMaterialsToClearcoat(group);
  applyMaterialFinish(group, parseFloat(materialRoughnessEl.value));
  if (colorThemeEl.value !== 'default') applyColorTheme(group, colorThemeEl.value);
  frameModel(group);
  updateWatermark(); // rescale/reposition a persisted watermark to this model's actual size
  collectParts(group).forEach((part) => {
    part.userData.restPosition = part.position.clone();
    part.userData.restQuaternion = part.quaternion.clone();
  });
  renderer.shadowMap.needsUpdate = true;
  prepareAssembly(group);
  setStatus('Model dimuat. Tekan "Mulai rakit" untuk merakit.', 'ready');
  if (text) persistLastModel(text, fileLabel, recordingBaseName);
}

// A hard refresh used to drop the user right back to an empty workspace, forcing them
// to re-pick the same file — persist the raw LDraw text so it can auto-reload on the
// next visit (skipping the confirm-preview step, since they already confirmed it once)
const LAST_MODEL_KEY = 'brickViewerLastModel_v1';

function persistLastModel(text, fileLabel, recordingBaseName) {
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
  const blob = new Blob([lastAIExport.text], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = lastAIExport.filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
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
  return name.replace(/\.(ldr|mpd|dat|l3b)$/i, '').replace(/[_-]+/g, ' ').trim() || name;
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
  const recordingBaseName = file.name.replace(/\.(ldr|mpd|dat|l3b)$/i, '') || 'brick-model';
  const reader = new FileReader();
  reader.onload = () => {
    const text = reader.result;
    const analysis = analyzeMultiModel(text);
    if (analysis.rootNames.length > 1) {
      setStatus(`Ditemukan ${analysis.rootNames.length} model dalam file ini.`, 'loading');
      showModelChooser(analysis, (chosenName) => {
        loadLDrawText(buildReorderedText(analysis, chosenName), displayModelName(chosenName), recordingBaseName);
      });
    } else {
      loadLDrawText(text, displayModelName(file.name), recordingBaseName);
    }
  };
  reader.onerror = () => setStatus('Gagal membaca file.', 'error');
  reader.readAsText(file);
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
    .then((res) => res.json())
    .then((files) => {
      files.forEach((filename) => {
        const label = displayModelName(filename);
        builtinModelNameToFile.set(label, filename);
        const opt = document.createElement('option');
        opt.value = label;
        builtinModelDatalistEl.appendChild(opt);
      });
    })
    .catch((err) => console.warn('Gagal memuat daftar model bawaan:', err));
}
populateBuiltinModelSelect();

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
  prepareAssembly(model, selectedParts.size > 0 ? Array.from(selectedParts) : null, { reframeCamera: false });
  playAssembly();
}

function finalizeRecording(mimeType) {
  const blob = new Blob(recordedChunks, { type: mimeType || 'video/webm' });
  const ext = mimeType && mimeType.startsWith('video/mp4') ? 'mp4' : 'webm';
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${currentModelFileName}-${Date.now()}.${ext}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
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

function startRecording() {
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

  // Recording should never sit on a static frame while the user has to separately
  // click "Mulai rakit" — that gap is exactly what showed up as dead/idle time at
  // the start of a recorded video. Unconditional (not gated by
  // autoAssembleOnRecordEl, which now only controls the OTHER direction: whether
  // pressing play also starts a recording) — there's no case where leaving the
  // model motionless at the start of a take is actually wanted.
  if (assemblyPhase === 'paused') {
    playAssembly(); // resume in place, don't discard progress with a fresh rescatter
  } else if (assemblyPhase !== 'playing') {
    triggerConfiguredAssembly();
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
function prepareReadyStatus() {
  if (lastUnattachedPlacements > 0) {
    return `Siap dirakit — catatan: ${lastUnattachedPlacements} bagian tidak ditemukan koneksinya, jadi akan terlihat melayang saat dipasang.`;
  }
  return 'Siap dirakit. Tekan "Mulai rakit".';
}

prepareAllBtn.addEventListener('click', () => {
  if (!model) return;
  prepareAssembly(model, null, { reframeCamera: false });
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

playPauseBtn.addEventListener('click', () => {
  if (!model) {
    setStatus('Muat model dulu.', 'error');
    return;
  }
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
    if (assemblyPhase === 'idle') prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
    playAssembly();
    setStatus('Merakit...', 'loading');
  }
});

restartBtn.addEventListener('click', () => {
  if (!model) return;
  prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
  setStatus('Disiapkan ulang. Tekan "Mulai rakit".', 'ready');
});

scatterLayoutEl.addEventListener('change', () => {
  if (!model) return;
  prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
  setStatus('Susunan diperbarui. Tekan "Mulai rakit".', 'ready');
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
  watermarkCustomYEl,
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
  const hex = backgroundColorPickerEl.value;
  skyMat.color.set(hex);
  groundMat.color.set(hex);
});
backgroundPatternEl.addEventListener('change', updateBackgroundPattern);
[gradientColorCenterEl, gradientColorEdgeEl].forEach((el) => {
  el.addEventListener('input', () => {
    if (backgroundPatternEl.value === 'gradient') updateBackgroundPattern();
  });
});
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
        e.delay = elapsed + (i + 1) * (perPartDuration - sequentialOverlap);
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

cameraFollowModeEl.addEventListener('change', () => {
  if (cameraFollowEl.checked) refreshFollowParams();
});

buildStyleEl.addEventListener('change', () => {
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
  if (model) {
    // Only resume if it was already running. Picking from a dropdown should not start an
    // animation on its own — no other control in this tab does, and being thrown into
    // playback by choosing a style is startling when you were only browsing the options.
    const wasPlaying = assemblyPhase === 'playing';
    if (wasPlaying) ensureAudioUnlocked();
    prepareAssembly(model, currentAssemblyScope, { reframeCamera: false });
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
});

// The Rain style supplies its own drop layout and ignores this dropdown entirely, so
// leaving it enabled meant it displayed a choice that was not in effect — it claimed, say,
// "Melingkar" while the parts were plainly falling from above. Disabled and explained
// instead of quietly lying.
function syncScatterLayoutAvailability() {
  const preset = BUILD_STYLE_PRESETS[buildStyleEl.value];
  const overridden = !!(preset && preset.scatterLayout);
  scatterLayoutEl.disabled = overridden;
  scatterLayoutEl.title = overridden
    ? 'Gaya "Hujan" memakai susunan jatuh dari atas, jadi pilihan ini tidak berlaku.'
    : '';
}

recordAspectEl.addEventListener('change', () => applyAspectPreset(recordAspectEl.value));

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
  const data = {};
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
getPersistableControls().forEach((el) => {
  el.addEventListener('input', saveSettings);
  el.addEventListener('change', saveSettings);
});

layoutCanvasFrame();
restoreLastModel();

// --- TEMP TEST HOOK (read-only introspection for automated verification; no behavior change) ---
window.__debug = {
  scene, camera, controls, renderer, THREE, ground, groundMat,
  get model() { return model; },
  get assemblyPhase() { return assemblyPhase; },
  get explodeParts() { return explodeParts; },
  get explodeState() { return explodeState; },
  get modelMaxDim() { return modelMaxDim; },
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
// Radians per second the follow camera may swing around the model, before the camera
// responsiveness slider scales it. Slow enough that it reads as walking around the build
// rather than cutting to a new angle: about a quarter turn every four seconds at 1.0.
const FOLLOW_TURN_RATE = 0.4;
// Minimum share of the view direction that must point upward, so the camera keeps looking
// slightly down at the build instead of drifting to a flat, hard-to-read side-on angle.
const FOLLOW_MIN_ELEVATION = 0.35;
const followCenterWorld = new THREE.Vector3();
const followSmoothed = new THREE.Vector3();
let followSmoothedInit = false;
let followNear = 0.1;
let followCloseDistance = 50;

// --- "Makeover" reveal: a scripted multi-angle sweep around the FINISHED model,
// triggered automatically the instant assembly completes. It runs through
// stepSimulation() like everything else, so it plays identically live and while
// recording (and since recording no longer auto-stops on completion, this reveal
// gets captured automatically too, for free).
let revealStopDuration = 1.1; // seconds per angle; paced from pieceSpeed
const REVEAL_ANGLES = [
  new THREE.Vector3(1, 0.6, 1),
  new THREE.Vector3(-1, 0.5, 1),
  new THREE.Vector3(-1, 0.8, -1),
  new THREE.Vector3(1, 0.5, -1),
  new THREE.Vector3(1, 0.6, 1), // loop back to the start for a clean finish
].map((v) => v.normalize());
let revealActive = false;
let revealElapsed = 0;
let revealDistance = 50;

function startRevealSequence() {
  if (!revealEnabledEl.checked || !model) return;
  revealActive = true;
  revealElapsed = 0;
  // pieceSpeed is duration per piece: slower assembly produces a slower reveal too.
  revealStopDuration = THREE.MathUtils.clamp(perPartDuration * 1.8, 0.75, 2.4);
  // keep whatever camera distance/zoom the follow-cam (or the user's own manual
  // framing) left us at during assembly, instead of resetting to a fixed wide
  // "auto-fit" distance — a close cinematic follow shouldn't suddenly zoom out just
  // because the reveal sweep started
  const center = new THREE.Box3().setFromObject(model).getCenter(new THREE.Vector3());
  revealDistance = Math.max(camera.position.distanceTo(center), modelMaxDim * 0.15);
}

const revealDir = new THREE.Vector3();
function stepReveal(dt) {
  if (!revealActive) return;
  revealElapsed += dt;
  const totalDuration = revealStopDuration * (REVEAL_ANGLES.length - 1);
  const center = new THREE.Box3().setFromObject(model).getCenter(new THREE.Vector3());

  if (revealElapsed >= totalDuration) {
    revealActive = false;
    // settle at the SAME distance the sweep used — calling the generic auto-fit
    // framing here would undo the whole point by zooming right at the very end
    camera.position.copy(center).addScaledVector(REVEAL_ANGLES[0], revealDistance);
    controls.target.copy(center);
    controls.update();
    return;
  }

  const segment = revealElapsed / revealStopDuration;
  const idx = Math.min(Math.floor(segment), REVEAL_ANGLES.length - 2);
  const localT = THREE.MathUtils.clamp(segment - idx, 0, 1);
  const eased = easeAssembly(localT);
  revealDir.lerpVectors(REVEAL_ANGLES[idx], REVEAL_ANGLES[idx + 1], eased).normalize();

  camera.position.copy(center).addScaledVector(revealDir, revealDistance);
  controls.target.copy(center);
}

// "Smooth Build" only: an extra tumble layered on top of the base fromQuat->toQuat
// slerp while a part is in flight, decaying to exactly zero as it lands (so it never
// overshoots its correct final orientation) — reads as a nice floaty spin instead of
// a flat straight-line glide, without needing every scatter layout to itself assign
// a random starting rotation just to get some motion.
const SPIN_TRANSIT_TURNS = 1.5;
// "Melayang" flight style: how many up/down bob cycles a part completes over its own
// flight — enough to read as a gentle hover/drift, not so many it looks jittery.
const FLOAT_BOB_CYCLES = 2.5;
// Fraction of the flight (in eased-progress terms) over which the spin decays to zero —
// finishing well before t=1 so the part is already correctly oriented for its final
// approach near neighboring parts, not still visibly tumbling through them.
const SPIN_TRANSIT_END = 0.6;
const spinTransitQuat = new THREE.Quaternion();

const BOUNCE_DURATION = 0.18; // seconds; kept short + low-amplitude so it reads as a
const BOUNCE_AMPLITUDE_FACTOR = 0.02; // subtle "settle", not a cartoonish jiggle

function applyLandingBounce(e) {
  if (e.bounceDir === undefined) {
    const dir = e.toPos.clone().sub(e.fromPos);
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
    e.bounceAmplitude = Math.min(typicalDim * BOUNCE_AMPLITUDE_FACTOR * 3, modelMaxDim * 0.006);
  }
  const bounceElapsed = explodeState.elapsed - e.landTime;
  if (bounceElapsed >= BOUNCE_DURATION) return;
  const bp = bounceElapsed / BOUNCE_DURATION;
  // a quick decaying oscillation layered on top of the already-landed position — the
  // main lerp/slerp already put the part exactly at rest; this is pure polish on top
  const wobble = Math.sin(bp * Math.PI * 2.4) * (1 - bp) * e.bounceAmplitude;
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

// Debug-only: pose every part exactly as it would be at time `t`, WITHOUT waiting for an
// animation frame. Needed because measuring clipping honestly means examining each piece
// during its own flight — and a harness that instead samples moments in wall-clock time
// covers a long model very unevenly (on the 1057-part Vespa, 120 time samples caught
// barely a tenth of the pieces and so reported a clean zero that was really just a gap in
// coverage). Driving the app's OWN posing code, rather than a probe reimplementing the
// curve maths, is the whole point: a probe that duplicates it has already been wrong here.
window.__debugPoseAt = function (t) {
  if (!explodeParts.length) return false;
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
  stepSimulation(0, false);
  assemblyPhase = prevPhase;
  model.updateMatrixWorld(true);
  return true;
};

function stepSimulation(dt, isRecordingStep) {
  const isFollowing = cameraFollowEl.checked && assemblyPhase === 'playing';
  const activeBuildPreset = BUILD_STYLE_PRESETS[buildStyleEl.value];
  // "Gaya terbang" is its own independent choice from the build style (pacing/camera)
  // and scatter layout (starting positions) dropdowns — any of the 5 build styles can
  // be paired with any of these 3 in-flight motions.
  const flightStyle = flightStyleEl.value;
  const spinInTransit = flightStyle === 'spin';
  const easeFn = EASING_FNS[(activeBuildPreset && activeBuildPreset.easing) || 'smoothstep'] || easeAssembly;

  if (assemblyPhase === 'playing') {
    explodeState.elapsed += dt;
    let allDone = true;
    explodeParts.forEach((e) => {
      const partDuration = perPartDuration * (e.durationScale || 1);
      const t = THREE.MathUtils.clamp((explodeState.elapsed - e.delay) / partDuration, 0, 1);
      if (t < 1) allDone = false;
      if (t >= 1 && !e.landed) {
        e.landed = true;
        e.landTime = explodeState.elapsed;
        playSnapSound();
      }
      const eased = easeFn(t);
      // Cubic Bezier through the part's own precomputed control points: lifted out of the
      // pile by the first, brought in along its actual connection axis by the second (see
      // buildFlightPaths / computeApproachDirections). Endpoints are the untouched scatter
      // and rest poses, so landing/snap timing is exactly as before.
      if (e.ctrl1) {
        // Eased progress is a fraction of the DISTANCE, mapped to the curve parameter that
        // has covered it, so the piece keeps an even pace along the curve instead of
        // crawling through the middle and rushing the end (see buildArcLengthTable).
        evaluateFlightPath(e.part.position, e.fromPos, e.ctrl1, e.ctrl2, e.toPos, arcProgressToParam(e, eased));
      } else {
        e.part.position.lerpVectors(e.fromPos, e.toPos, eased);
      }
      if (flightStyle === 'float' && t < 1) {
        // "Melayang": a gentle extra bob layered on top of the base path — a few soft
        // up/down cycles under a sin(pi*eased) envelope that is exactly zero at both t=0
        // and t=1, so it never disturbs the scatter pose, the landing, or the approach
        // axis the path arrives on; it just reads as a light hovering drift on the way.
        const envelope = Math.sin(Math.PI * eased);
        const bobAmplitude = (e.liftHeight !== undefined ? e.liftHeight : explodeState.arcHeight) * 0.18;
        const bob = Math.sin(eased * Math.PI * FLOAT_BOB_CYCLES) * bobAmplitude * envelope;
        e.part.position.addScaledVector(e.localUp, bob);
      }
      e.part.quaternion.slerpQuaternions(e.fromQuat, e.toQuat, eased);
      if (spinInTransit && t < 1) {
        if (e.spinAxis === undefined) {
          e.spinAxis = new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).normalize();
        }
        // Tapers to fully zero by SPIN_TRANSIT_END instead of riding all the way to
        // t=1: measured against real models, the plain (1-eased) falloff still left a
        // sizeable ~80-90° of extra tumble at eased≈0.8 — right as the part is closing
        // in on its landing spot next to already-placed neighbors, sweeping its bounding
        // volume through them. Ending the spin earlier means it's already settled into
        // the correct orientation well before the final approach, while still keeping
        // the tumble during the earlier, safely-elevated part of the flight.
        const spinFactor = Math.pow(Math.max(0, 1 - eased / SPIN_TRANSIT_END), 2);
        const spinAngle = spinFactor * Math.PI * 2 * SPIN_TRANSIT_TURNS;
        spinTransitQuat.setFromAxisAngle(e.spinAxis, spinAngle);
        e.part.quaternion.multiply(spinTransitQuat);
      }
      if (e.landed) applyLandingBounce(e);
    });

    if (cameraFollowEl.checked) {
      const activePart = getActiveAssemblyPart(explodeState.elapsed);
      if (activePart) {
        // Aim at the installation point, not the brick's scattered flight position.
        // Following a part from the floor/pile made the shot dive down and sweep back
        // up on every new brick, like a camera operator falling toward the ground.
        // Use the part's rest-pose bounding-box CENTER, not its raw origin/pivot point
        // (getRestWorldPosition) — an LDraw part's pivot is often at a corner or edge,
        // not its visual middle, so for a large flat part (a baseplate, say) aiming at
        // the pivot could point the camera almost edge-on into its own surface at close
        // range — the "camera is basically touching a wall of studs" shot users
        // actually saw, not a comfortable framing bug from distance alone.
        getRestWorldAABB(activePart).getCenter(followWorldPos);

        // This control is intentionally treated as camera responsiveness. A low value
        // means a slower operator-like pan; it never multiplies jump distance into an
        // uncapped whip-pan.
        const responsiveness = parseFloat(followSmoothnessEl.value);

        const isSoftFollow = cameraFollowModeEl.value === 'soft';
        // Soft mode keeps some visual context around the assembly center. Tracking
        // only 42% of the part offset makes front-to-back switches readable without
        // forcing the entire shot to chase every brick across the model.
        followFocusTarget.copy(followCenterWorld);
        followFocusTarget.lerp(followWorldPos, isSoftFollow ? 0.42 : 1);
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
          const maxPanSpeed = modelMaxDim * (isSoftFollow ? 0.16 : 0.32) * responsiveness;
          followStep.copy(followFocusTarget).sub(followSmoothed);
          followStep.clampLength(0, maxPanSpeed * dt);
          followSmoothed.add(followStep);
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
        viewDirTarget.copy(followWorldPos).sub(followCenterWorld);
        if (viewDirTarget.lengthSq() > 1e-6) {
          viewDirTarget.normalize();
          // Keep the operator's eye level: an elevated angle reads the build far better
          // than a flat one, and this is the same floor the initial direction was given.
          if (lockGroundOrbitEl.checked) {
            viewDirTarget.y = Math.max(viewDirTarget.y, FOLLOW_MIN_ELEVATION);
            viewDirTarget.normalize();
          }
          const maxTurn = FOLLOW_TURN_RATE * responsiveness * dt;
          const angle = followViewDir.angleTo(viewDirTarget);
          if (angle > 1e-4) {
            // Rotating by a capped angle rather than lerping the vector keeps the turn
            // rate honest — a plain lerp swings fastest exactly when the jump is largest,
            // which is the disorienting case.
            const t = Math.min(1, maxTurn / angle);
            followViewDir.lerp(viewDirTarget, t).normalize();
          }
        }

        const desiredCamPos = followSmoothed.clone().addScaledVector(followViewDir, followCloseDistance);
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
          const followLerp = 1 - Math.exp(-dt * (isSoftFollow ? 2.2 : 3.2) * responsiveness);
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

      startRevealSequence(); // "makeover" showcase — sweeps around the finished model
    }
  }

  stepReveal(dt);

  // The turntable deliberately yields to the two camera motions that would compound with
  // it. That is the right behaviour — but it used to be invisible: with the defaults having
  // both Cinematic Camera and the reveal sweep on, ticking "Putar otomatis" did nothing for
  // almost the whole recordable window and looked simply broken. So the state is now shown
  // rather than only enforced (see syncAutoRotateAvailability).
  const rotationSuppressed = isFollowing || revealActive;
  if (autoRotateEl.checked && !rotationSuppressed) {
    rotationPivot.rotation.y += dt * parseFloat(speedEl.value);
  }
  syncAutoRotateAvailability(rotationSuppressed);

  // autoUpdate is deliberately OFF (see the renderer setup for the measured reason), so
  // this is now the sole per-frame driver of shadow refreshes: exactly the cases where
  // geometry genuinely moved this frame. Camera-only motion (orbiting, the reveal sweep,
  // the follow cam) intentionally falls through and reuses the existing shadow atlas,
  // which is what keeps those interactions cheap.
  if (assemblyPhase === 'playing' || isRecordingStep || autoRotateEl.checked) {
    renderer.shadowMap.needsUpdate = true;
  }

  // frozen during the reveal sweep on purpose: the camera swings through several
  // very different angles there, and a billboard chasing it every frame would make
  // the watermark spin/reorient distractingly along with the showcase instead of
  // just sitting still like a normal part of the scene
  if (watermarkMesh && watermarkMesh.userData.placement !== 'floor' && !revealActive) {
    watermarkMesh.quaternion.copy(camera.quaternion);
  }
}

function renderFrame() {
  applySmoothedZoom();
  controls.update();
  renderer.render(scene, camera);
}

function animate() {
  requestAnimationFrame(animate);
  const delta = clock.getDelta();

  // while a recording is active, the fixed-interval capture loop (see startRecording)
  // is the one advancing the timeline and rendering, in exact even virtual steps —
  // skipping it here avoids double-stepping/double-rendering, and means the on-screen
  // preview during recording is drawn from literally the same calls the video captures
  const isRecording = mediaRecorder && mediaRecorder.state === 'recording';
  if (!isRecording) {
    stepSimulation(delta, false);
    renderFrame();
  }
}
animate();
