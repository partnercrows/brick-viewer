// Data offline (bisa dijalankan ulang): kotak pembatas geometri setiap part di pustaka lokal
// ldraw-library/, ke data/partBounds.json.
//
//   node scripts/generate-part-bounds.mjs          -> hanya part di pustaka lokal
//   node scripts/generate-part-bounds.mjs --cdn    -> juga part yang hanya ada di cermin CDN
//
// Mode --cdn mengunduh dulu berkas yang belum ada lokal ke scripts/.bounds-cache/ (bisa
// dihentikan dan dilanjutkan; yang sudah terunduh tidak diambil lagi), lalu menghitung dari
// gabungan salinan lokal dan cache itu. Berkasnya tidak ikut di-commit.
//
// Dipakai io.js untuk mendeteksi part yang titik asalnya (origin) di BrickLink Studio berbeda
// dari di LDraw. Posisi part di model.ldr sebuah .io mengikuti part versi Studio; kalau titik
// asal part LDraw berbeda (mis. pelek 6014b: pusatnya 13,75 LDU lebih rendah di Studio),
// memakai part pustaka membuat pelek tidak pas di bannya. Kotak pembatas versi LDraw dihitung
// di sini sekali, kotak versi Studio dihitung saat membuka .io, lalu pusat keduanya dibandingkan.
//
// Format: { "6014b.dat": [minX, minY, minZ, maxX, maxY, maxZ], ... } dalam LDU, satu desimal.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIB = path.join(ROOT, 'ldraw-library');
const CACHE = path.join(ROOT, 'scripts', '.bounds-cache');
const USE_CDN = process.argv.includes('--cdn');
const CDN = 'https://raw.githubusercontent.com/gkjohnson/ldraw-parts-library/master/complete/ldraw/';
const TREE_URL = 'https://api.github.com/repos/gkjohnson/ldraw-parts-library/git/trees/master?recursive=1';
const manifest = JSON.parse(fs.readFileSync(path.join(LIB, 'manifest.json'), 'utf8'));
const files = new Set(manifest.files);
const cdnFiles = new Set();

async function downloadCdn() {
  const tree = await (await fetch(TREE_URL, { headers: { 'User-Agent': 'brick-bounds' } })).json();
  const wanted = tree.tree
    .map((x) => x.path.replace('complete/ldraw/', ''))
    .filter((rel) => /^(parts|p)[/].+[.]dat$/.test(rel) && !/^parts[/](textures|models)[/]/.test(rel));
  wanted.forEach((rel) => cdnFiles.add(rel));
  const todo = wanted.filter((rel) => !files.has(rel) && !fs.existsSync(path.join(CACHE, rel)));
  console.log(`CDN: ${wanted.length} berkas, ${todo.length} perlu diunduh`);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < todo.length) {
      const rel = todo[next];
      next += 1;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          const res = await fetch(CDN + rel);
          if (res.ok) {
            const dest = path.join(CACHE, rel);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.writeFileSync(dest, await res.text());
          }
          break;
        } catch { /* coba lagi */ }
      }
      done += 1;
      if (done % 1000 === 0) console.log(`  unduh ${done}/${todo.length}`);
    }
  };
  await Promise.all(Array.from({ length: 24 }, worker));
}
if (USE_CDN) await downloadCdn();

const exists = (rel) => files.has(rel) || cdnFiles.has(rel);
const readRel = (rel) => fs.readFileSync(files.has(rel) ? path.join(LIB, rel) : path.join(CACHE, rel), 'utf8');
const BACKSLASH = String.fromCharCode(92);

const normalise = (n) => n.trim().split(BACKSLASH).join('/').toLowerCase().replace(/^(parts\/|p\/)+/, ''); // `s/` dipertahankan: subpart bukan part dengan nama yang sama

/** Jalur berkas di pustaka lokal untuk sebuah nama rujukan, atau null. */
function locate(name) {
  const tries = /^s\//.test(name) ? [`parts/${name}`]
    : /^(48|8)\//.test(name) ? [`p/${name}`]
      : [`parts/${name}`, `p/${name}`, `parts/s/${name}`];
  return tries.find((t) => exists(t)) || null;
}

// Berkas yang dipakai ulang (primitif dan subpart) diurai sekali. Batas bounding box dihitung
// dengan menurunkan matriks, bukan menyimpan semua titik: part besar bisa berisi jutaan titik.
const parsedCache = new Map();
function parse(rel) {
  const cacheable = rel.startsWith('p/') || rel.startsWith('parts/s/');
  if (cacheable && parsedCache.has(rel)) return parsedCache.get(rel);
  const ops = [];
  for (const raw of readRel(rel).split('\n')) {
    const t = raw.trim().split(/\s+/);
    if (t[0] === '1' && t.length >= 15) {
      ops.push({ ref: normalise(t.slice(14).join(' ')), m: t.slice(2, 14).map(Number) });
    } else if (t[0] === '3' || t[0] === '4') {
      const v = t.slice(2).map(Number);
      if (v.length >= 9) ops.push({ v });
    }
  }
  if (cacheable) parsedCache.set(rel, ops);
  return ops;
}

const MAX_VISITS = 3_000_000;

/** M = affine 3x4 [a b c x; d e f y; g h i z] baris-mayor, 12 angka. */
function walk(name, M, acc, depth) {
  if (depth > 14 || acc.visits > MAX_VISITS) return;
  const rel = locate(name);
  if (!rel) return;
  for (const op of parse(rel)) {
    acc.visits += 1;
    if (acc.visits > MAX_VISITS) return;
    if (op.ref !== undefined) {
      const m = op.m; // x y z a b c d e f g h i
      const L = [m[3], m[4], m[5], m[0], m[6], m[7], m[8], m[1], m[9], m[10], m[11], m[2]];
      const C = [
        M[0] * L[0] + M[1] * L[4] + M[2] * L[8], M[0] * L[1] + M[1] * L[5] + M[2] * L[9], M[0] * L[2] + M[1] * L[6] + M[2] * L[10],
        M[0] * L[3] + M[1] * L[7] + M[2] * L[11] + M[3],
        M[4] * L[0] + M[5] * L[4] + M[6] * L[8], M[4] * L[1] + M[5] * L[5] + M[6] * L[9], M[4] * L[2] + M[5] * L[6] + M[6] * L[10],
        M[4] * L[3] + M[5] * L[7] + M[6] * L[11] + M[7],
        M[8] * L[0] + M[9] * L[4] + M[10] * L[8], M[8] * L[1] + M[9] * L[5] + M[10] * L[9], M[8] * L[2] + M[9] * L[6] + M[10] * L[10],
        M[8] * L[3] + M[9] * L[7] + M[10] * L[11] + M[11],
      ];
      walk(op.ref, C, acc, depth + 1);
    } else {
      for (let i = 0; i + 2 < op.v.length; i += 3) {
        const x = op.v[i]; const y = op.v[i + 1]; const z = op.v[i + 2];
        const p = [
          M[0] * x + M[1] * y + M[2] * z + M[3],
          M[4] * x + M[5] * y + M[6] * z + M[7],
          M[8] * x + M[9] * y + M[10] * z + M[11],
        ];
        for (let k = 0; k < 3; k += 1) {
          if (p[k] < acc.lo[k]) acc.lo[k] = p[k];
          if (p[k] > acc.hi[k]) acc.hi[k] = p[k];
        }
        acc.points += 1;
      }
    }
  }
}

const bounds = {};
const parts = [...(USE_CDN ? new Set([...files, ...cdnFiles]) : files)].filter((f) => /^parts[/][^/]+[.]dat$/.test(f));
let done = 0;
let skipped = 0;
for (const rel of parts) {
  const id = rel.slice('parts/'.length);
  const acc = { lo: [Infinity, Infinity, Infinity], hi: [-Infinity, -Infinity, -Infinity], visits: 0, points: 0 };
  walk(id, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], acc, 0);
  done += 1;
  if (acc.visits > MAX_VISITS) skipped += 1;
  else if (acc.points >= 3) bounds[id] = [...acc.lo, ...acc.hi].map((n) => Math.round(n * 10) / 10);
  if (done % 500 === 0) console.log(`${done}/${parts.length}`);
}
if (skipped) console.log(`${skipped} part dilewati (terlalu besar)`);
fs.writeFileSync(path.join(ROOT, 'data', 'partBounds.json'), JSON.stringify(bounds));
console.log(`partBounds.json: ${Object.keys(bounds).length} part dari ${parts.length}`);
