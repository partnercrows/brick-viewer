// One-time (re-runnable) offline data-generation script. NOT part of the running app.
//
// Crawls the public LDraw parts library mirror (the same CDN the app already uses at
// runtime for geometry, PARTS_LIBRARY_PATH in app.js) to build a large, verified catalog
// of real part filenames + descriptions + coarse dimensions, for the AI model generator's
// part-retrieval step. Run with: node scripts/generate-parts-catalog.mjs
//
// Resumable: successful per-part results are checkpointed to scripts/.catalog-cache/
// as they complete, so killing/restarting the script picks up where it left off instead
// of re-fetching everything.
//
// Usage: node scripts/generate-parts-catalog.mjs [--concurrency=16] [--limit=N]
// Env: GITHUB_TOKEN (optional — raises the GitHub API rate limit for the one tree call)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CACHE_DIR = path.join(__dirname, '.catalog-cache');
const RAW_NDJSON_PATH = path.join(CACHE_DIR, 'parts-raw.ndjson');
const FAILED_JSON_PATH = path.join(CACHE_DIR, 'failed.json');
const OUTPUT_PATH = path.join(REPO_ROOT, 'data', 'partsCatalog.json');

const PARTS_LIBRARY_PATH = 'https://raw.githubusercontent.com/gkjohnson/ldraw-parts-library/master/complete/ldraw/';
const TREE_API_URL = 'https://api.github.com/repos/gkjohnson/ldraw-parts-library/git/trees/master?recursive=1';

const args = process.argv.slice(2);
const CONCURRENCY = Number((args.find((a) => a.startsWith('--concurrency=')) || '').split('=')[1]) || 16;
const LIMIT = Number((args.find((a) => a.startsWith('--limit=')) || '').split('=')[1]) || Infinity;

function log(...msg) {
  console.log(new Date().toISOString().slice(11, 19), ...msg);
}

async function fetchWithRetry(url, options = {}, { retries = 3, timeoutMs = 10000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      clearTimeout(timer);
      if (res.status === 429) {
        await sleep(2000 + attempt * 1500);
        continue;
      }
      if (!res.ok && res.status !== 206) {
        throw new Error(`HTTP ${res.status}`);
      }
      return res;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      await sleep(500 * Math.pow(3, attempt) + Math.random() * 300);
    }
  }
  throw lastErr;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runConcurrentPool(items, workerFn, concurrency) {
  let index = 0;
  let done = 0;
  const total = items.length;
  async function worker() {
    while (index < items.length) {
      const i = index++;
      await workerFn(items[i], i);
      done++;
      if (done % 500 === 0 || done === total) log(`  ...${done}/${total}`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

// --- Stage 0: fetch the full repo tree (one API call) ---
async function fetchPartFilenames() {
  log('Fetching repo tree from GitHub API...');
  const headers = { 'User-Agent': 'brick-viewer-catalog-generator', Accept: 'application/vnd.github+json' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetchWithRetry(TREE_API_URL, { headers });
  const data = await res.json();
  if (data.truncated) log('WARNING: GitHub API reported the tree as truncated — results may be incomplete.');
  const partRe = /^complete\/ldraw\/parts\/([^/]+\.dat)$/i;
  const filenames = [];
  for (const entry of data.tree) {
    if (entry.type !== 'blob') continue;
    const m = entry.path.match(partRe);
    if (m) filenames.push(m[1]);
  }
  log(`Found ${filenames.length} raw part files under complete/ldraw/parts/.`);
  return filenames;
}

// --- Stage 1/2: fetch each part's first line (description), with resume support ---
function loadCheckpoint() {
  const map = new Map();
  if (fs.existsSync(RAW_NDJSON_PATH)) {
    const lines = fs.readFileSync(RAW_NDJSON_PATH, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const { filename, description } = JSON.parse(line);
        map.set(filename, description);
      } catch {
        // skip corrupt line (e.g. from a killed mid-write)
      }
    }
  }
  return map;
}

async function fetchDescription(filename) {
  const url = PARTS_LIBRARY_PATH + 'parts/' + filename;
  const res = await fetchWithRetry(url, { headers: { Range: 'bytes=0-255' } });
  const text = await res.text();
  const firstLine = text.split(/\r?\n/)[0] || '';
  // LDraw header line is "0 <Description>" — strip the leading "0" token only.
  const description = firstLine.replace(/^0\s*/, '').trim();
  return description;
}

async function buildRawCatalog(filenames) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const done = loadCheckpoint();
  const remaining = filenames.filter((f) => !done.has(f));
  log(`${done.size} already cached, ${remaining.length} remaining to fetch.`);

  const ndjsonStream = fs.createWriteStream(RAW_NDJSON_PATH, { flags: 'a' });
  const failed = [];

  await runConcurrentPool(remaining, async (filename) => {
    try {
      const description = await fetchDescription(filename);
      done.set(filename, description);
      ndjsonStream.write(JSON.stringify({ filename, description }) + '\n');
    } catch (err) {
      failed.push({ filename, error: String(err && err.message || err) });
    }
  }, CONCURRENCY);

  await new Promise((resolve) => ndjsonStream.end(resolve));
  if (failed.length) {
    fs.writeFileSync(FAILED_JSON_PATH, JSON.stringify(failed, null, 2));
    log(`${failed.length} files failed after retries — see ${FAILED_JSON_PATH}`);
  }
  return done;
}

// --- Stage 3: content filtering ---
const EXCLUDE_REASONS = { obsolete: 0, alias: 0, physColor: 0, pattern: 0, minifig: 0, sticker: 0 };

function shouldExclude(filename, description) {
  if (filename.startsWith('~') || description.startsWith('~')) { EXCLUDE_REASONS.obsolete++; return true; }
  if (description.startsWith('=')) { EXCLUDE_REASONS.alias++; return true; }
  if (filename.startsWith('_')) { EXCLUDE_REASONS.physColor++; return true; }
  if (/pattern|print/i.test(description)) { EXCLUDE_REASONS.pattern++; return true; }
  if (/^minifig/i.test(description)) { EXCLUDE_REASONS.minifig++; return true; }
  if (/sticker/i.test(description)) { EXCLUDE_REASONS.sticker++; return true; }
  return false;
}

// --- Stage 4: category classification ---
const CATEGORY_RULES = [
  ['wheel', /\bwheel\b|\btyre\b|\btire\b/i],
  ['window', /\bwindow\b/i],
  ['door', /\bdoor\b/i],
  ['arch', /\barch\b/i],
  ['technic', /\btechnic\b|\baxle\b|\bpin hole\b/i],
  ['slope', /\bslope\b|\bwedge\b/i],
  ['tile', /^tile\b/i],
  ['plate', /^plate\b/i],
  ['brick', /^brick\b/i],
];

export function classifyCategory(description) {
  for (const [category, re] of CATEGORY_RULES) {
    if (re.test(description)) return category;
  }
  return 'other';
}

// --- Stage 5/6: dimension + height extraction ---
const HEIGHT_BY_CATEGORY = { brick: 24, plate: 8, tile: 8, slope: 24 };

export function extractDims(description, category) {
  const m3 = description.match(/(\d+)\s*x\s*(\d+)\s*x\s*(\d+)\b/i);
  const m2 = description.match(/(\d+)\s*x\s*(\d+)\b/i);
  let studsX = null;
  let studsZ = null;
  let dimsConfident = false;
  let heightLDU = HEIGHT_BY_CATEGORY[category] ?? null;
  let heightConfident = category === 'brick' || category === 'plate' || category === 'tile';

  if (m3) {
    studsX = Number(m3[1]);
    studsZ = Number(m3[2]);
    dimsConfident = true;
    if (heightLDU != null) {
      heightLDU = Number(m3[3]) * 24;
      heightConfident = false; // 3-number override isn't a fully reliable convention
    }
  } else if (m2) {
    studsX = Number(m2[1]);
    studsZ = Number(m2[2]);
    dimsConfident = true;
  }

  return { studsX, studsZ, heightLDU, dimsConfident, heightConfident };
}

async function main() {
  const allFilenames = (await fetchPartFilenames()).slice(0, LIMIT === Infinity ? undefined : LIMIT);
  const rawMap = await buildRawCatalog(allFilenames);

  log('Filtering + classifying...');
  const parts = [];
  for (const [filename, descriptionRaw] of rawMap) {
    const description = descriptionRaw.replace(/\s+/g, ' ').trim();
    if (!description) continue;
    if (shouldExclude(filename, description)) continue;
    const category = classifyCategory(description);
    const dims = extractDims(description, category);
    parts.push({
      id: filename,
      desc: description,
      category,
      studsX: dims.studsX,
      studsZ: dims.studsZ,
      heightLDU: dims.heightLDU,
      dimsConfident: dims.dimsConfident,
      heightConfident: dims.heightConfident,
    });
  }

  parts.sort((a, b) => a.id.localeCompare(b.id));

  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  const output = {
    generatedAt: new Date().toISOString(),
    sourceRepo: 'gkjohnson/ldraw-parts-library',
    totalRawParts: allFilenames.length,
    totalCatalogEntries: parts.length,
    parts,
  };
  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(output));

  log('--- Summary ---');
  log(`Raw part files:     ${allFilenames.length}`);
  log(`Final catalog:      ${parts.length}`);
  log('Excluded by reason:', EXCLUDE_REASONS);
  const byCategory = {};
  for (const p of parts) byCategory[p.category] = (byCategory[p.category] || 0) + 1;
  log('By category:', byCategory);
  log(`Written to: ${OUTPUT_PATH}`);
}

// Hanya dijalankan kalau berkas ini yang dipanggil langsung. Sejak classifyCategory dan
// extractDims diekspor, skrip lain mengimpornya sebagai satu-satunya sumber aturan kategori
// - tanpa penjaga ini, mengimpornya akan ikut menjalankan crawl jaringan sepanjang itu.
const invokedDirectly = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  main().catch((err) => {
    console.error('FATAL:', err);
    process.exitCode = 1;
  });
}
