// Real LDraw connector extraction.
//
// The assembly animation used to infer "these two parts are joined" from how close their
// bounding boxes sit, which is the error source the commit before this work named outright:
// a box can report contact while the real join is with a part still to come, and a tile
// with no studs at all can be credited with holding up the plate above it.
//
// The information to do better has been sitting in the repo unread. `ldraw-library/p/`
// carries every connector primitive LDraw defines — stud.dat, stud4.dat, peghole.dat,
// axlehole.dat, connect.dat, clh*.dat — and LDrawLoader already records each part's own
// filename. Expanding a part's .dat recursively and noting where those primitives land
// gives the actual mating features, with a position and an axis, instead of a box.
//
// Nothing here throws for a part it cannot resolve. A part with no profile contributes no
// features, the caller falls back to the box behaviour for it, and a model where every
// lookup fails animates exactly as it did before.

import * as THREE from 'three';

const LIBRARY_ROOT = 'ldraw-library/';
const CDN_ROOT = 'https://raw.githubusercontent.com/gkjohnson/ldraw-parts-library/master/complete/ldraw/';

// --- Local library resolution --------------------------------------------------------
// The canonical home for this. app.js imports it back for the loader's URL modifier, so
// there is one resolver rather than two that can drift apart.
let LOCAL_LDRAW_FILES = new Set();
export const localLdrawManifestReady = fetch(`${LIBRARY_ROOT}manifest.json`)
  .then((res) => res.json())
  .then((data) => { LOCAL_LDRAW_FILES = new Set(data.files || []); })
  .catch(() => { LOCAL_LDRAW_FILES = new Set(); });

// LDrawLoader tries several speculative paths for a single subfile reference before
// landing on the right one — a bare primitive name like "stud4.dat" gets guessed as
// "parts/stud4.dat" first (wrong folder), and a subfolder-prefixed primitive reference
// like "48\4-4edge.dat" can surface as "parts/48/...", "parts/p/48/...", or "p/p/48/..."
// depending on which fallback stage the loader is in — all of which are really just
// "p/48/4-4edge.dat" with redundant/misplaced "parts/"+"p/" segments stacked on front.
// Rather than pattern-match each specific malformed guess, collapse ANY leading run of
// "parts/"/"p/" segments down to the meaningful trailing path, then re-derive where the
// file actually lives from that — robust to whichever guess the loader happens to make.
export function resolveLocalLdrawPath(relPath) {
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
  // A numbered subpart reference ("87079s01.dat") that reached here bare, its "s\" directory
  // hint already stripped by a caller that only wants the basename (connectors.js's expand()
  // does this for every child reference, to key leafKindCache/profileCache by basename).
  // These files live in parts/s/, never parts/ or p/ directly — without this, EVERY part that
  // uses this extremely common convention (most real parts do) misses the local bundle and
  // falls through to 3-4 sequential CDN round-trips, one per part, serialized behind an 8-way
  // concurrency cap: measured at 80s+ of near-frozen UI on a 164-part model whose every part
  // this pattern applies to, for a file ensureConnectorProfiles had on disk the whole time.
  if (/[^/]s\d+\.dat$/i.test(core)) {
    const subpartCandidate = `parts/s/${core}`;
    if (LOCAL_LDRAW_FILES.has(subpartCandidate)) return subpartCandidate;
  }
  return null;
}

// --- Feature kinds -------------------------------------------------------------------
// Male features protrude; female features receive. Which is which matters only for the
// compatibility table — the geometry is handled identically.
export const KIND = {
  STUD: 'stud',             // male, on top of a brick
  TUBE: 'tube',             // female, the underside anti-stud tube
  SOCKET: 'socket',         // female, DERIVED (see deriveSocketField), not from a primitive
  PIN: 'pin',               // male, Technic pin
  PINHOLE: 'pinhole',       // female, Technic peg/connector/beam hole
  AXLE: 'axle',             // male, Technic axle
  AXLEHOLE: 'axlehole',     // female
  CLIP: 'clip',             // grips a bar
  CLIPHOLDER: 'clipholder', // click-lock hinge finger
  BAR: 'bar',               // male, a bar/handle a clip grips
  BALL: 'ball',
  SOCKETBALL: 'socketball',
};

// What may mate with what. A stud never mates a stud; a pin never mates a clip.
const COMPATIBLE = {
  [KIND.STUD]: [KIND.TUBE, KIND.SOCKET],
  [KIND.TUBE]: [KIND.STUD],
  [KIND.SOCKET]: [KIND.STUD],
  [KIND.PIN]: [KIND.PINHOLE],
  [KIND.PINHOLE]: [KIND.PIN, KIND.AXLE],
  [KIND.AXLE]: [KIND.AXLEHOLE, KIND.PINHOLE],
  [KIND.AXLEHOLE]: [KIND.AXLE],
  [KIND.BAR]: [KIND.CLIP, KIND.CLIPHOLDER],
  [KIND.CLIP]: [KIND.BAR],
  [KIND.CLIPHOLDER]: [KIND.BAR, KIND.CLIPHOLDER],
  [KIND.BALL]: [KIND.SOCKETBALL],
  [KIND.SOCKETBALL]: [KIND.BALL],
};
export function kindsMate(a, b) {
  const list = COMPATIBLE[a];
  return !!list && list.indexOf(b) !== -1;
}

// Whether a mating is AXIAL — a shaft inside a bore, so the two features' origins sit apart
// along the shared axis and testing them for coincidence would find nothing — or coincident,
// two surfaces meeting face to face.
export function isAxialKind(kind) {
  return kind === KIND.PIN || kind === KIND.PINHOLE || kind === KIND.AXLE
    || kind === KIND.AXLEHOLE || kind === KIND.BAR || kind === KIND.CLIP
    || kind === KIND.CLIPHOLDER;
}

// --- Classification ------------------------------------------------------------------
// Driven by each primitive's own `0 <Description>` header rather than by a filename prefix
// table. That is not a stylistic choice: the names do not partition cleanly. stud2.dat is
// "Stud Open" (a male stud) while stud2s.dat is "Stud Tube Open Sliced" (an underside
// tube), so a `stud2*` prefix rule silently turns anti-studs into studs — and it would only
// be noticed on a model that happens to use the sliced variant. The descriptions state
// exactly which one each file is, they are one line into a file already on disk, and the
// answer is cached per basename for the life of the page.
const DESCRIPTION_RULES = [
  // Order matters. The specific hole phrasings are tested before the bare "pin"/"axle"
  // words, so "Technic Pin Collar Half with Rectangular Hole" still reads as part of a pin.
  [/stud\s+tube|stud\s+underside/i, KIND.TUBE],
  [/stud/i, KIND.STUD],
  [/axle\s*hole/i, KIND.AXLEHOLE],
  [/peg\s*hole|connector\s+hole|beam\s+hole|wheel\s+hole/i, KIND.PINHOLE],
  [/joint-?8\s*ball|ball\s+joint/i, KIND.BALL],
  [/joint-?8\s*socket|socket/i, KIND.SOCKETBALL],
  [/click\s+lock\s+hinge/i, KIND.CLIPHOLDER],
  [/\bclip\b/i, KIND.CLIP],
  [/\bpin\b/i, KIND.PIN],
  [/\bbush\b/i, KIND.AXLEHOLE],   // a bush slides ONTO an axle, so it receives one
  [/\baxle\b/i, KIND.AXLE],
  [/hinge\s+arm|handle|\bbar\b/i, KIND.BAR],
];

// Only files whose NAME carries one of these tokens are worth opening to read a
// description. Everything else under p/ is pure surface geometry.
const CONNECTOR_NAME_TOKENS = /stud|peg|axl|connect|conn|clip|clh|bush|pin|hole|handle|joint|fric|arm\d/i;

// Pure-geometry primitives, rejected without a fetch. Guarded by the token test above, so
// the `^\d+-\d+` rule cannot swallow 1-4stud4.dat or 2-4stud4t45.dat, which ARE real
// anti-stud tubes and would otherwise vanish silently.
const GEOMETRY_NAME = /^(?:\d+-\d+|box|rect|ring|tri|fillet|ridge|logo|empty|bump|cyl|sphe|sphc|tang|ndis|disc|edge|chrd|con\d|t\d\d[oiq]|r\d\d[oq]|h[12]\.dat|tooth|typestu|knob|steerend|ribt)/i;

function classifyByDescription(description) {
  for (const [re, kind] of DESCRIPTION_RULES) {
    if (re.test(description)) return kind;
  }
  return null;
}

// --- Fetch + caches ------------------------------------------------------------------
// A .dat never changes, so nothing here is ever cleared between models.
const textCache = new Map();      // relPath -> Promise<string|null>
const leafKindCache = new Map();  // basename -> kind | null
const profileCache = new Map();   // fileName -> Promise<ConnectorProfile>
const stats = { fetched: 0, fromLibrary: 0, fromCdn: 0, failed: 0, ms: 0 };

function normalizeRef(name) {
  return String(name).trim().replace(/\\/g, '/').toLowerCase();
}
function basenameOf(ref) {
  const slash = ref.lastIndexOf('/');
  return slash >= 0 ? ref.slice(slash + 1) : ref;
}

// Nama sub-berkas milik dokumen MPD yang sedang dibuka. Diisi oleh pemanggil sebelum
// profil diminta; kosong berarti perilaku lama persis.
//
// Tanpa ini nama submodel MPD tidak bisa dibedakan dari nama part, jadi setiap satu di
// antaranya menghabiskan empat permintaan CDN yang pasti 404. Terukur pada Vespa 10298: itu
// sebagian besar dari 134 kegagalan yang tersisa setelah loader-nya sendiri diperbaiki.
// Jawabannya bukan menebak dari bentuk namanya - dokumen tahu persis apa isinya.
let documentSubfileNames = new Set();
export function setDocumentSubfileNames(names) {
  documentSubfileNames = new Set([...(names || [])].map(normalizeRef));
}

async function fetchDat(ref) {
  const key = normalizeRef(ref);
  // Definisi ada di dalam dokumen, bukan di library: tidak ada yang bisa diambil, dan
  // part itu memang tidak menyumbang konektor (reason: inline-submodel).
  if (documentSubfileNames.has(key)) return null;
  if (textCache.has(key)) return textCache.get(key);
  const promise = (async () => {
    await localLdrawManifestReady;
    // Local bundle first — the resolver already knows how to turn any of LDraw's ambiguous
    // reference spellings into the right folder.
    const local = resolveLocalLdrawPath(key);
    if (local) {
      try {
        const res = await fetch(`${LIBRARY_ROOT}${local}`);
        if (res.ok) { stats.fetched++; stats.fromLibrary++; return res.text(); }
      } catch { /* fall through to the CDN */ }
    }
    // Not bundled: try the same candidate folders on the mirror. Negatives are cached
    // alongside hits, so a part that is simply missing costs one round of requests per
    // page rather than one per part instance. A numbered subpart ("87079s01.dat") almost
    // never lives anywhere but parts/s/ — tried first for that shape so the common case
    // costs one round trip instead of three wasted ones ahead of the right folder.
    const folders = /[^/]s\d+\.dat$/i.test(key)
      ? [`parts/s/${key}`, `parts/${key}`, `p/${key}`, key]
      : [`parts/${key}`, `p/${key}`, `parts/s/${key}`, key];
    for (const candidate of folders) {
      try {
        const res = await fetch(`${CDN_ROOT}${candidate}`);
        if (res.ok) { stats.fetched++; stats.fromCdn++; return res.text(); }
      } catch { /* try the next folder */ }
    }
    stats.failed++;
    return null;
  })();
  textCache.set(key, promise);
  return promise;
}

// The kind of a leaf reference, or null if it carries no connector.
async function leafKind(ref) {
  const base = basenameOf(normalizeRef(ref));
  if (leafKindCache.has(base)) return leafKindCache.get(base);
  let kind = null;
  if (CONNECTOR_NAME_TOKENS.test(base)) {
    const text = await fetchDat(base);
    if (text) {
      const newline = text.indexOf('\n');
      const firstLine = newline === -1 ? text : text.slice(0, newline);
      kind = classifyByDescription(firstLine.replace(/^\s*0\s*/, ''));
    }
  }
  leafKindCache.set(base, kind);
  return kind;
}

// --- Expansion -----------------------------------------------------------------------
const MAX_DEPTH = 12;
const MAX_FEATURES_PER_PART = 512;
const MAX_NODES_PER_PART = 20000;

// `1 <colour> x y z a b c d e f g h i <file>`
const TYPE1 = /^\s*1\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.+?)\s*$/;

// Every LDraw connector primitive is authored along its own local Y, so ONE canonical axis
// covers all of them: for a male feature it is the direction the feature protrudes, for a
// female one the outward normal of its opening. Both come out as local -Y, which is why
// mating is always "axes antiparallel" and never needs a per-kind sign table.
//
// It has to be TRANSFORMED by the accumulated matrix, not assumed. A 2x4 plate places its
// underside tubes with a Y-flip, so the very same stud4.dat yields (0,+1,0) there and
// (0,-1,0) where it is used the other way up. Getting rows and columns backwards here is
// the easiest mistake in this file, which is what the per-stud assertion in the debug hook
// exists to catch.
const CANONICAL_AXIS = new THREE.Vector3(0, -1, 0);

function parseMatrix(m, x, y, z, a, b, c, d, e, f, g, h, i) {
  // Matrix4.set is row-major, so this is a direct transcription of LDraw's row layout.
  return m.set(a, b, c, x, d, e, f, y, g, h, i, z, 0, 0, 0, 1);
}

async function expand(ref, accumulated, depth, out, budget) {
  if (depth > MAX_DEPTH) { budget.depthCapped = true; return; }
  if (out.length >= MAX_FEATURES_PER_PART || budget.nodes >= MAX_NODES_PER_PART) return;

  const text = await fetchDat(ref);
  if (!text) return;

  for (const line of text.split('\n')) {
    const m = TYPE1.exec(line);
    if (!m) continue;
    budget.nodes++;
    if (budget.nodes >= MAX_NODES_PER_PART) return;

    const base = basenameOf(normalizeRef(m[14]));
    const local = parseMatrix(
      new THREE.Matrix4(),
      +m[2], +m[3], +m[4],
      +m[5], +m[6], +m[7],
      +m[8], +m[9], +m[10],
      +m[11], +m[12], +m[13]
    );
    const childMatrix = accumulated.clone().multiply(local);

    const kind = await leafKind(base);
    if (kind) {
      // A recognized connector is a LEAF: its own internals are cylinders and discs, and
      // descending into them would only rediscover the same feature.
      out.push({
        kind,
        pos: new THREE.Vector3(0, 0, 0).applyMatrix4(childMatrix),
        axis: CANONICAL_AXIS.clone().transformDirection(childMatrix).normalize(),
        src: base,
      });
      if (out.length >= MAX_FEATURES_PER_PART) return;
      continue;
    }
    if (GEOMETRY_NAME.test(base)) continue;   // pure surface, nothing inside to find

    // Anything else — a subpart, a stud-group array, or one part referencing another — has
    // to be opened. `parts/3001.dat` is nothing but a reference to `s/3001s01.dat`, so
    // without this the most common brick in LEGO yields no features at all.
    await expand(base, childMatrix, depth + 1, out, budget);
  }
}

// LDraw reuses the cruciform axle-HOLE primitives to draw the outline of an AXLE itself —
// the shaft's cross-section and the bore that receives it are the same curve, so
// `axlehol2.dat` appears both in a part that has an axle hole and in the axle. Read
// naively, every Technic axle therefore reports itself as a socket, and an axle would be
// declared able to mate with another axle.
//
// The parts distinguish themselves structurally, which is more reliable than reading names:
// an axle carries its own END CAPS (`axleend*`), while a part that genuinely receives an
// axle does not. Compare 3705 "Technic Axle 4" (axleend2 + axlehol8) against 6538a
// "Technic Axle Joiner" (axlehol2 + axlehole + bush2, no end cap). So: a part with an axle
// end cap is a shaft, and its hole-profile features describe its own surface.
function reinterpretShaftProfiles(features) {
  const isShaft = features.some((f) => /^axleend/.test(f.src));
  if (!isShaft) return;
  features.forEach((f) => {
    if (f.kind === KIND.AXLEHOLE) f.kind = KIND.AXLE;
  });
}

// Collapse features that describe the same feature twice — an end cap and the profile
// through it land at overlapping positions along the same axis. Kept to 1 LDU, well inside
// the 2 LDU mating tolerance, so this can never merge two genuinely distinct connectors
// (the closest real ones sit a 20 LDU stud pitch apart).
const FEATURE_DEDUPE_LDU = 1;
function dedupeFeatures(features) {
  const kept = [];
  for (const f of features) {
    const duplicate = kept.some((k) => k.kind === f.kind
      && Math.abs(k.pos.x - f.pos.x) <= FEATURE_DEDUPE_LDU
      && Math.abs(k.pos.y - f.pos.y) <= FEATURE_DEDUPE_LDU
      && Math.abs(k.pos.z - f.pos.z) <= FEATURE_DEDUPE_LDU
      && Math.abs(k.axis.dot(f.axis)) > 0.99);
    if (!duplicate) kept.push(f);
  }
  if (kept.length !== features.length) features.splice(0, features.length, ...kept);
}

// --- Implicit sockets ----------------------------------------------------------------
// Most parts do not state their underside at all. `parts/s/3005s01.dat` (brick 1x1) and
// `parts/s/3024s01.dat` (plate 1x1) are a stud plus raw boxes — the recess that receives a
// stud is not a primitive. And where tubes DO exist they are not where a stud lands:
// 3001's three stud4 tubes sit at interstitial x = 0, +/-20 and at the tube's top rather
// than its opening, so testing "is a stud within 2 LDU of a tube" fails on a plain 2x4
// brick, the most common part there is.
//
// So the receiving side is derived instead: the part's own 20 LDU stud lattice, projected
// onto the face opposite its studs, which is where a stud actually seats.
const STUD_PITCH = 20;
const LATTICE_TOLERANCE = 1;

export function deriveSocketField(localBox, features) {
  if (!localBox || localBox.isEmpty()) return null;

  // Which face receives. Opposite the dominant stud direction, so a SNOT part (a headlight
  // brick, a bracket) gets the face it actually presents rather than its floor.
  const normal = new THREE.Vector3(0, 1, 0);   // LDraw +Y is DOWN, i.e. a part's underside
  const studs = features.filter((f) => f.kind === KIND.STUD);
  if (studs.length) {
    const sum = new THREE.Vector3();
    studs.forEach((f) => sum.add(f.axis));
    if (sum.lengthSq() > 1e-6) {
      sum.normalize().negate();
      // Snapped to the nearest cardinal: the lattice below is axis-aligned, and a
      // near-cardinal normal that came out of averaging should not tilt it.
      const ax = Math.abs(sum.x), ay = Math.abs(sum.y), az = Math.abs(sum.z);
      if (ax >= ay && ax >= az) normal.set(Math.sign(sum.x) || 1, 0, 0);
      else if (ay >= az) normal.set(0, Math.sign(sum.y) || 1, 0);
      else normal.set(0, 0, Math.sign(sum.z) || 1);
    }
  }

  const comps = ['x', 'y', 'z'];
  const axisIndex = normal.x !== 0 ? 0 : (normal.y !== 0 ? 1 : 2);
  const aKey = comps[axisIndex];
  const uKey = comps[(axisIndex + 1) % 3];
  const vKey = comps[(axisIndex + 2) % 3];
  const min = localBox.min;
  const max = localBox.max;
  const plane = normal[aKey] > 0 ? max[aKey] : min[aKey];

  const uSpan = max[uKey] - min[uKey];
  const vSpan = max[vKey] - min[vKey];
  // The gate that keeps the lattice off organic geometry. A wheel, a minifig torso, a
  // curved windscreen has no stud grid, and inventing one would manufacture connections
  // that do not exist — worse than having none, because a fabricated join licenses placing
  // a part before whatever really holds it.
  const nearMultiple = (v, step) => Math.abs(v - Math.round(v / step) * step) <= LATTICE_TOLERANCE;
  // A whole number of studs across, in both in-plane directions. That is the whole test.
  //
  // It used to ALSO require the footprint centre to sit on the 10 LDU half-lattice, which
  // was simply wrong: where the centre falls depends on the stud PARITY. A 1x2 plate spans
  // 40 x 20 with studs at x = +/-10, z = 0, so its centre is on a 20 boundary in one
  // direction and a 10 offset in the other, and no single rule covers both. The consequence
  // was silent and large — plates, the most common parts in any model, were denied a socket
  // field and so could not be found joined to anything: 260 of the Vespa's 1057 parts had no
  // mating at all, and the lattice self-check read a perfect 0% only because it had almost
  // nothing left to check.
  //
  // What the span test cannot do is keep the lattice off a curved part that happens to be a
  // round number of studs wide. It does not need to: a socket point only ever becomes a JOIN
  // if a real stud is within 2 LDU of it and facing into it, so an unused point on a
  // windscreen costs nothing and invents nothing.
  if (!nearMultiple(uSpan, STUD_PITCH) || !nearMultiple(vSpan, STUD_PITCH)) return null;

  const points = [];
  for (let u = min[uKey] + STUD_PITCH / 2; u <= max[uKey] - STUD_PITCH / 2 + LATTICE_TOLERANCE; u += STUD_PITCH) {
    for (let v = min[vKey] + STUD_PITCH / 2; v <= max[vKey] - STUD_PITCH / 2 + LATTICE_TOLERANCE; v += STUD_PITCH) {
      const p = new THREE.Vector3();
      p[aKey] = plane;
      p[uKey] = u;
      p[vKey] = v;
      points.push(p);
    }
  }
  if (!points.length) return null;
  return { normal, plane, points, axisIndex };
}

// --- Public API ----------------------------------------------------------------------

/**
 * The connector profile for one library part, memoized by filename. Never rejects: a part
 * that cannot be resolved comes back with ok:false and no features, and the caller keeps
 * whatever fallback it already had for it.
 */
export function getConnectorProfile(fileName) {
  const key = normalizeRef(fileName || '');
  if (!key) return Promise.resolve({ fileName, features: [], sockets: null, ok: false, reason: 'no-name' });
  if (profileCache.has(key)) return profileCache.get(key);

  const promise = (async () => {
    const t0 = performance.now();
    // A submodel defined inside an .mpd is not a library part: its name resolves to
    // nothing and there is no .dat to expand.
    const text = await fetchDat(key);
    if (!text) {
      return { fileName: key, features: [], sockets: null, ok: false, reason: 'fetch-failed', ms: 0 };
    }
    const features = [];
    const budget = { nodes: 0, depthCapped: false };
    await expand(key, new THREE.Matrix4(), 0, features, budget);
    reinterpretShaftProfiles(features);
    dedupeFeatures(features);
    return {
      fileName: key,
      features,
      sockets: null,   // filled by the caller, which owns the part's local bounding box
      // A part that resolved and genuinely has no connectors is a real ANSWER, not a
      // failure — a tile has no studs, and that is the single most valuable thing the box
      // heuristic could never see. Conflating it with "we could not find out" throws that
      // away, so the two get different reasons and `ok` stays true here.
      ok: !budget.depthCapped,
      reason: budget.depthCapped ? 'depth-cap' : (features.length ? 'ok' : 'no-features'),
      ms: Math.round(performance.now() - t0),
    };
  })();
  profileCache.set(key, promise);
  return promise;
}

// LDrawLoader records the filename in userData; a printed-decal wrapper group has none of
// its own, so fall back to the node name and then to the first descendant that has one.
export function partFileName(part) {
  const direct = (part.userData && part.userData.fileName) || part.name;
  if (direct && /\.dat$/i.test(direct)) return normalizeRef(direct);
  let found = null;
  part.traverse((node) => {
    if (found) return;
    const candidate = (node.userData && node.userData.fileName) || node.name;
    if (candidate && /\.dat$/i.test(candidate)) found = normalizeRef(candidate);
  });
  return found;
}

/** The distinct library filenames behind a list of assembly-unit Object3Ds. */
export function primeFromParts(parts) {
  const names = new Set();
  parts.forEach((part) => {
    const name = partFileName(part);
    if (name) names.add(name);
  });
  return [...names];
}

/**
 * Warm the cache for a whole model. Concurrency is capped because an unbounded Promise.all
 * over a few hundred files saturates the browser's connection pool and starves the loader's
 * own part fetches, which are what put the model on screen in the first place.
 */
export async function ensureConnectorProfiles(fileNames, { concurrency = 8 } = {}) {
  const t0 = performance.now();
  const queue = [...fileNames];
  let loaded = 0;
  let failed = 0;
  let noFeatures = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, queue.length)) }, async () => {
    while (queue.length) {
      const profile = await getConnectorProfile(queue.shift());
      if (!profile.ok) failed++;
      else if (!profile.features.length) noFeatures++;
      else loaded++;
    }
  });
  await Promise.all(workers);
  stats.ms = Math.round(performance.now() - t0);
  return { loaded, failed, noFeatures, total: fileNames.length, fetched: stats.fetched, ms: stats.ms };
}

export function connectorStats() {
  return {
    ...stats,
    cachedProfiles: profileCache.size,
    cachedLeafKinds: leafKindCache.size,
    cachedFiles: textCache.size,
  };
}
