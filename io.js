// Pembaca berkas model: .ldr/.mpd/.dat/.l3b dibaca apa adanya, .io (proyek BrickLink Studio)
// dibongkar dulu.
//
// Sebuah .io adalah zip. Yang kita butuhkan hanya model.ldr di dalamnya (LDraw biasa; nomor
// warnanya sudah nomor LDraw, mis. 320 = Dark Red). model2.ldr TIDAK dipakai utuh: ia
// menanam definisi part versi Studio sendiri dan, kalau dimuat, menggantikan geometri pustaka
// dengan hasil yang kacau. Satu pengecualian: part yang TIDAK ADA di pustaka mana pun (salinan
// lokal maupun cermin CDN - mis. 5843, 7126, 77845, yang Studio punya tapi LDraw belum) diambil
// definisinya dari model2.ldr; tanpa itu part tersebut hilang dari model. Pengecualian kedua:
// part yang ADA di pustaka tapi titik asalnya berbeda dari versi Studio (lihat studioFrameParts).
//
// Tanpa pustaka zip: pembaca zip di bawah cuma mengerti apa yang dibutuhkan (direktori pusat,
// simpan/deflate), dan deflate dikerjakan DecompressionStream milik browser.
//
// Studio 2.x menyimpan .io sebagai zip terenkripsi ZipCrypto dengan satu password bawaan yang
// sama untuk SEMUA berkas (bukan password pembuatnya - Studio sendiri membukanya tanpa
// bertanya). Password itu dicoba; kalau gagal, pengguna diarahkan ke ekspor LDraw.

import { localLdrawManifestReady, resolveLocalLdrawPath } from './connectors.js';

const CDN_LDRAW = 'https://raw.githubusercontent.com/gkjohnson/ldraw-parts-library/master/complete/ldraw/';

const u16 = (v, o) => v.getUint16(o, true);
const u32 = (v, o) => v.getUint32(o, true);

async function inflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** -> [{ name, flags, method, csize, offset }] dari direktori pusat zip. */
function listZip(buf) {
  const v = new DataView(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i -= 1) {
    if (u32(v, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('bukan berkas zip yang valid');
  const count = u16(v, eocd + 10);
  let p = u32(v, eocd + 16);
  const dec = new TextDecoder();
  const out = [];
  for (let n = 0; n < count; n += 1) {
    if (u32(v, p) !== 0x02014b50) throw new Error('direktori zip rusak');
    const nameLen = u16(v, p + 28);
    out.push({
      flags: u16(v, p + 8),
      modTime: u16(v, p + 12),
      crc: u32(v, p + 16),
      method: u16(v, p + 10),
      csize: u32(v, p + 20),
      offset: u32(v, p + 42),
      name: dec.decode(new Uint8Array(buf, p + 46, nameLen)),
    });
    p += 46 + nameLen + u16(v, p + 30) + u16(v, p + 32);
  }
  return out;
}

const STUDIO_IO_PASSWORD = 'soho0909';

// --- ZipCrypto (enkripsi zip "tradisional" PKWARE) ---
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32Byte = (crc, b) => (CRC_TABLE[(crc ^ b) & 0xff] ^ (crc >>> 8)) >>> 0;

function zipDecrypt(data, password, checkByte) {
  let k0 = 0x12345678; let k1 = 0x23456789; let k2 = 0x34567890;
  const update = (b) => {
    k0 = crc32Byte(k0, b);
    k1 = (Math.imul((k1 + (k0 & 0xff)) >>> 0, 134775813) + 1) >>> 0;
    k2 = crc32Byte(k2, k1 >>> 24);
  };
  for (let i = 0; i < password.length; i += 1) update(password.charCodeAt(i));
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i += 1) {
    const t = (k2 | 2) & 0xffff;
    const c = data[i] ^ ((Math.imul(t, t ^ 1) >>> 8) & 0xff);
    update(c);
    out[i] = c;
  }
  // 12 bait pertama adalah header enkripsi; bait terakhirnya harus cocok dengan byte tinggi
  // CRC (atau jam modifikasi bila bit 3 menyala) - begitulah password yang salah dikenali.
  if (out[11] !== checkByte) return null;
  return out.subarray(12);
}

async function readEntry(buf, e) {
  const v = new DataView(buf);
  if (u32(v, e.offset) !== 0x04034b50) throw new Error('entri zip rusak');
  const start = e.offset + 30 + u16(v, e.offset + 26) + u16(v, e.offset + 28);
  let raw = new Uint8Array(buf, start, e.csize);
  if (e.flags & 1) {
    const check = e.flags & 8 ? (e.modTime >>> 8) & 0xff : e.crc >>> 24;
    raw = zipDecrypt(raw, STUDIO_IO_PASSWORD, check);
    if (!raw) {
      throw new Error('berkas .io ini dikunci password khusus. Buka di BrickLink Studio lalu Export As > LDraw (.mpd).');
    }
  }
  if (e.method === 0) return raw;
  if (e.method === 8) return inflateRaw(raw);
  throw new Error(`metode kompresi zip ${e.method} tidak didukung`);
}

// --- Part Studio yang tidak ada di pustaka ---
const normName = (n) => String(n).trim().replace(/\\/g, '/').toLowerCase();
const cdnProbe = new Map();

/** Ada di salinan lokal atau cermin CDN? Gagal jaringan dianggap ada: lebih baik tidak menimpa. */
async function libraryHas(name) {
  await localLdrawManifestReady.catch(() => {});
  if (resolveLocalLdrawPath(`parts/${name}`)) return true;
  if (!cdnProbe.has(name)) {
    const paths = /^s\//.test(name) ? [`parts/${name}`]
      : /^(?:48|8)\//.test(name) ? [`p/${name}`]
        : [`parts/${name}`, `p/${name}`];
    cdnProbe.set(name, (async () => {
      try {
        for (const rel of paths) {
          const res = await fetch(CDN_LDRAW + rel, { method: 'HEAD' });
          if (res.ok) return true;
        }
        return false;
      } catch { return true; }
    })());
  }
  return cdnProbe.get(name);
}

/** Pecah teks MPD jadi { nama(normal) -> teks blok `0 FILE ... 0 NOFILE` }. */
function splitMpdBlocks(text) {
  const blocks = new Map();
  let name = null;
  let buf = [];
  const flush = () => { if (name && !blocks.has(name)) blocks.set(name, buf.join('\n')); };
  text.replace(/\r\n?/g, '\n').split('\n').forEach((line) => {
    const m = /^\s*0\s+FILE\s+(.+?)\s*$/i.exec(line);
    if (m) { flush(); name = normName(m[1]); buf = [line]; return; }
    if (name) buf.push(line);
  });
  flush();
  return blocks;
}

const refsOf = (blockText) => [...blockText.matchAll(/^\s*1(?:\s+\S+){13}\s+(.+?)\s*$/gm)].map((m) => normName(m[1]));

// --- Part yang titik asalnya berbeda di Studio ---
//
// Posisi part di model.ldr mengikuti part versi STUDIO. Untuk sebagian part, titik asal di Studio
// berbeda dari di LDraw (pelek 6014b: pusatnya 13,75 LDU lebih rendah), jadi memakai part pustaka
// membuat pelek tenggelam di dalam bannya. Pusat kotak pembatas kedua versi dibandingkan: versi
// pustaka dari data/partBounds.json (dibuat scripts/generate-part-bounds.mjs), versi Studio
// dihitung dari model2.ldr. Part yang pusatnya bergeser lebih dari ambang memakai definisi Studio.
const ORIGIN_SHIFT_LDU = 3;

let partBoundsPromise = null;
function loadPartBounds() {
  if (!partBoundsPromise) {
    partBoundsPromise = fetch('data/partBounds.json')
      .then((r) => (r.ok ? r.json() : {}))
      .catch(() => ({}));
  }
  return partBoundsPromise;
}

/** Semua titik segitiga/segiempat sebuah blok model2.ldr, setelah transformasi bersarang. */
function studioVertices(name, blocks, memo, depth = 0) {
  if (memo.has(name)) return memo.get(name);
  const text = blocks.get(name);
  if (text === undefined || depth > 14) return [];
  const out = [];
  text.split('\n').forEach((raw) => {
    const t = raw.trim().split(/\s+/);
    if (t[0] === '1' && t.length >= 15) {
      const m = t.slice(2, 14).map(Number);
      const child = studioVertices(normName(t.slice(14).join(' ')), blocks, memo, depth + 1);
      for (let i = 0; i < child.length; i += 3) {
        const x = child[i]; const y = child[i + 1]; const z = child[i + 2];
        out.push(
          m[3] * x + m[4] * y + m[5] * z + m[0],
          m[6] * x + m[7] * y + m[8] * z + m[1],
          m[9] * x + m[10] * y + m[11] * z + m[2],
        );
      }
    } else if (t[0] === '3' || t[0] === '4') {
      for (let i = 2; i < t.length; i += 1) out.push(Number(t[i]));
    }
  });
  memo.set(name, out);
  return out;
}

/** Nama part (di model) yang pusat geometrinya di Studio bergeser dari versi pustakanya. */
async function studioFrameParts(names, studio) {
  const bounds = await loadPartBounds();
  const memo = new Map();
  const shifted = new Set();
  names.forEach((n) => {
    const lib = bounds[n];
    if (!lib || !studio.has(n)) return;
    const v = studioVertices(n, studio, memo);
    if (v.length < 9) return;
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < v.length; i += 3) {
      for (let k = 0; k < 3; k += 1) {
        if (v[i + k] < lo[k]) lo[k] = v[i + k];
        if (v[i + k] > hi[k]) hi[k] = v[i + k];
      }
    }
    const shift = Math.max(...[0, 1, 2].map((k) => Math.abs((lo[k] + hi[k]) / 2 - (lib[k] + lib[k + 3]) / 2)));
    if (shift > ORIGIN_SHIFT_LDU) shifted.add(n);
  });
  return shifted;
}

// --- Kode warna di blok part Studio ---
//
// Di definisi part buatan Studio (model2.ldr), warna eksplisit memakai ID warna BRICKLINK, bukan
// kode LDraw: steering wheel hitam 3829c01 ditulis `1 11 ...` padahal di LDraw hitam = 0 (11 di
// LDraw adalah Light Turquoise, jadi rodanya tampil turquoise). Terukur pada 792 part yang ada di
// kedua sisi, di semua sampel: tiap pasangan cocok dengan tabel BrickLink (11->0 sebanyak 22
// kali, 3->14, 8->6, 1->15, 12->47) dan tidak ada yang berupa kode LDraw yang sama.
// Kode yang tidak ada di tabel dan juga tidak dikenal LDraw (mis. 91 di print kayu 63864pb049)
// jatuh ke magenta; itu diganti 16 (ikut warna pemakai).
const BRICKLINK_TO_LDRAW = {
  1: 15, 2: 19, 3: 14, 4: 25, 5: 4, 6: 2, 7: 1, 8: 6, 9: 7, 10: 8, 11: 0, 12: 47,
  14: 33, 15: 43, 17: 36, 18: 46, 20: 34, 34: 27, 36: 10, 38: 484, 42: 73, 49: 503,
  59: 320, 62: 9, 63: 272, 69: 28, 80: 288, 85: 72, 86: 71, 88: 70, 98: 57,
};

let colourCodesPromise = null;
function ldrawColourCodes() {
  if (!colourCodesPromise) {
    colourCodesPromise = fetch('ldraw-library/LDConfig.ldr')
      .then((r) => (r.ok ? r.text() : ''))
      .then((t) => new Set([...t.matchAll(/CODE\s+(\d+)/g)].map((m) => Number(m[1]))))
      .catch(() => new Set());
  }
  return colourCodesPromise;
}

const COLOUR_FIELD = /^(\s*[1-5]\s+)(-?\d+)(?=\s)/gm;
const DIRECT_COLOUR_MIN = 0x2000000; // 0x2RRGGBB: warna langsung, selalu sah

/**
 * Warna tambahan Studio berpola 100000 + N (mis. 100040 untuk kaca asap di 60's Police Van)
 * adalah warna N di LDraw (40 = Trans_Black) dengan nama lain. Kalau N tidak dikenal juga,
 * `fallback` dipakai: 16 di dalam part (ikut pemakai), warna nyata di tingkat model.
 */
function extendedStudioColour(n, known, fallback) {
  const base = n - 100000;
  return base > 0 && base < 100000 && known.has(base) ? base : fallback;
}

function mapStudioColours(block, known) {
  return block.replace(COLOUR_FIELD, (m, head, code) => {
    const n = Number(code);
    if (n === 16 || n === 24 || n >= DIRECT_COLOUR_MIN) return m;
    if (!known.size) return BRICKLINK_TO_LDRAW[n] !== undefined ? `${head}${BRICKLINK_TO_LDRAW[n]}` : m;
    if (n >= 100000) return `${head}${extendedStudioColour(n, known, 16)}`;
    if (BRICKLINK_TO_LDRAW[n] !== undefined) return `${head}${BRICKLINK_TO_LDRAW[n]}`;
    if (known.has(n)) return m;
    return `${head}16`;
  });
}

/**
 * Warna di model.ldr sendiri memakai kode LDraw, tapi Studio menambahkan kode 1000NN. Yang tetap
 * tidak dikenal diganti Light Bluish Gray (71) - lebih baik daripada magenta, dan dicatat.
 */
function normaliseModelColours(text, known) {
  if (!known.size) return text;
  const unknown = new Set();
  const out = text.replace(COLOUR_FIELD, (m, head, code) => {
    const n = Number(code);
    if (n === 16 || n === 24 || n >= DIRECT_COLOUR_MIN || n < 0 || known.has(n)) return m;
    const mapped = extendedStudioColour(n, known, 71);
    if (mapped === 71 && n !== 71) unknown.add(n);
    return `${head}${mapped}`;
  });
  if (unknown.size) console.warn('Kode warna tidak dikenal LDraw diganti abu-abu:', [...unknown]);
  return out;
}

/**
 * Part BrickLink-only dinamai `bl_<id>.dat` di model.ldr, tapi model2.ldr mendefinisikannya
 * tanpa awalan (`70682.dat`), atau tanpa akhiran varian (`bl_973pb5782c01_torso` -> `973pb5782`).
 * Urutan dari yang paling mirip.
 */
function aliasCandidates(name) {
  const ids = [];
  const bl = /^bl_(.+)\.dat$/.exec(name);
  if (bl) {
    const trimmed = bl[1].replace(/_[a-z]+$/, '').replace(/_\d+_\d+$/, '');
    const noC = trimmed.replace(/c\d+$/, '');
    const head = /^(\d+[a-z]?)/.exec(bl[1]);
    ids.push(bl[1], trimmed, noC, trimmed.replace(/c(?=pb)/, ''), head && head[1]);
  } else {
    const plain = /^(.+)\.dat$/.exec(name);
    if (plain) {
      ids.push(plain[1]);
      // Sub-rakitan `103435c01` didefinisikan Studio sebagai part dasarnya `103435`.
      const asm = /^(\d+[a-z]?)c\d+$/.exec(plain[1]);
      if (asm) ids.push(asm[1]);
    }
  }
  // Studio menulis cetakan sebagai `pb02`, LDraw sebagai `p02` (65834p02 <-> 65834pb02).
  const printed = ids.filter(Boolean).map((c) => c.replace(/(\d)p(\d+)$/, '$1pb$2'));
  const full = [...new Set([...ids, ...printed])].filter(Boolean).map((c) => `${c}.dat`);
  // Bentuk lain di model2.ldr: blok tanpa `.dat` (`0 FILE 7547`) dan blok berawalan `rename_`.
  const extra = [];
  full.forEach((f) => { extra.push(f.replace(/\.dat$/, ''), `rename_${f}`); });
  extra.push(`rename_${name}`, name.replace(/\.dat$/, ''));
  return [...new Set([...full, ...extra])].filter((c) => c !== name);
}

/** Blok model2.ldr untuk part yang dipakai model.ldr tapi tidak dikenal pustaka mana pun. */
async function missingPartBlocks(modelText, model2Text) {
  const defined = splitMpdBlocks(modelText);
  const studio = splitMpdBlocks(model2Text);
  const used = [...new Set(refsOf(modelText))].filter((n) => !defined.has(n));
  const force = await studioFrameParts(used, studio); // ada di pustaka, tapi titik asalnya beda
  if (force.size) console.warn('Part memakai definisi Studio (titik asal berbeda dari LDraw):', [...force]);
  const queue = [...used];
  const take = new Map();
  while (queue.length) {
    const batch = [...new Set(queue.splice(0)).values()].filter((n) => !take.has(n) && !defined.has(n));
    const has = await Promise.all(batch.map((n) => libraryHas(n)));
    for (let i = 0; i < batch.length; i += 1) {
      const n = batch[i];
      if (has[i] && !force.has(n)) continue;
      if (studio.has(n)) {
        take.set(n, studio.get(n));
        refsOf(studio.get(n)).forEach((r) => {
          if (!studio.has(r) && !r.startsWith('bl_')) return;
          // Subpart (`s/...`) sebuah part yang dipaksa ikut versi Studio: ia dirancang untuk
          // kerangka part itu, jadi versi pustakanya tidak boleh dipasangkan.
          if (force.has(n) && r.startsWith('s/')) force.add(r);
          queue.push(r);
        });
        continue;
      }
      // Tak ada definisi bernama persis ini: cari nama kembarannya, lalu buat berkas pengarah
      // bernama asli yang hanya memuat kembaran itu (warna 16 = ikut warna pemakai).
      for (const c of aliasCandidates(n)) {
        if (!studio.has(c) && !(await libraryHas(c))) continue;
        take.set(n, `0 FILE ${n}
1 16 0 0 0 1 0 0 0 1 0 0 0 1 ${c}
0 NOFILE`);
        if (studio.has(c)) queue.push(c);
        break;
      }
    }
  }
  // Studio menulis "warna mewarisi" sebagai -1; LDraw menyebutnya 16. Dibiarkan -1, setiap
  // segitiga part kustom jadi warna galat (merah jambu) alih-alih mengikuti warna pemakainya.
  // Begitu pula -2 (warna garis tepi) -> 24.
  const inherit = (b) => b.replace(/^(\s*[1-5]\s+)-([12])(?=\s)/gm, (_, a, c) => `${a}${c === '1' ? 16 : 24}`);
  const known = await ldrawColourCodes();
  return [...take.values()].map(inherit).map((b) => mapStudioColours(b, known));
}

/**
 * Pengganti untuk part yang tidak ada di pustaka, dari yang paling mirip: nama cetakan versi
 * lama (`21019bp05` -> `21019p05`), lalu part dasarnya (`21019`).
 */
function substituteCandidates(name) {
  const out = [];
  const legacy = /^(.+?)bp([a-z0-9]+)\.dat$/.exec(name);
  if (legacy) out.push(`${legacy[1]}p${legacy[2]}.dat`);
  // Huruf versi pada part polos (`30124b` -> `30124`): LDraw dan Studio tidak selalu punya versi yang sama.
  const versioned = /^(\d+)[a-z]\.dat$/.exec(name);
  if (versioned) out.push(`${versioned[1]}.dat`);
  const base = /^(\d+[a-z]?)(?:b?p[a-z0-9]+|pb\d+[a-z0-9]*|c\d+[a-z0-9]*|d[a-z0-9]{2,3})\.dat$/.exec(name);
  if (base) out.push(`${base[1]}.dat`, `${base[1].replace(/[a-z]$/, '')}.dat`);
  return [...new Set(out)].filter((c) => c !== name);
}

/**
 * Part yang dirujuk model tapi tidak ada di pustaka mana pun diganti varian/part dasar yang
 * ada. Katalog part tidak bisa dipercaya untuk ini: ia memakai penamaan LDraw yang lebih baru
 * dari cermin CDN (mis. `21019bp05` vs `21019p05` di CDN), jadi yang dicek adalah pustakanya.
 */
async function substituteUnavailableParts(text) {
  const defined = splitMpdBlocks(text);
  const names = [...new Set(refsOf(text))].filter((n) => !defined.has(n));
  const has = await Promise.all(names.map((n) => libraryHas(n)));
  const swap = new Map();
  for (let i = 0; i < names.length; i += 1) {
    if (has[i]) continue;
    for (const c of substituteCandidates(names[i])) {
      if (await libraryHas(c)) { swap.set(names[i], c); break; }
    }
  }
  if (!swap.size) return text;
  console.warn('Part tidak ada di pustaka, diganti:', [...swap].map(([a, b]) => `${a} -> ${b}`));
  return text.replace(/^(\s*1(?:\s+\S+){13}\s+)(.+?)(\s*)$/gm, (line, head, n, tail) => {
    const c = swap.get(normName(n));
    return c ? `${head}${c}${tail}` : line;
  });
}

/** Teks LDraw dari sebuah .io. */
export async function readStudioIo(file) {
  const buf = await file.arrayBuffer();
  const entries = listZip(buf);
  const base = (e) => e.name.split('/').pop().toLowerCase();
  const pick = entries.find((e) => base(e) === 'model.ldr')
    || entries.find((e) => /\.(ldr|mpd)$/.test(base(e)) && base(e) !== 'model2.ldr' && base(e) !== 'modelv2.ldr');
  if (!pick) throw new Error('tidak ada model.ldr di dalam berkas .io');
  const dec = new TextDecoder('utf-8');
  const text = normaliseModelColours(
    dec.decode(await readEntry(buf, pick)).replace(/^﻿/, ''),
    await ldrawColourCodes(),
  );
  const m2 = entries.find((e) => base(e) === 'model2.ldr');
  if (!m2 || pick === m2) return text;
  try {
    const extra = await missingPartBlocks(text, dec.decode(await readEntry(buf, m2)));
    return extra.length ? `${text.replace(/\s*$/, '')}\n${extra.join('\n')}\n` : text;
  } catch (err) {
    console.warn('model2.ldr tidak bisa dipakai untuk part yang hilang:', err);
    return text;
  }
}

/** Teks model dari berkas apa pun yang diterima aplikasi. */
export async function readModelText(file) {
  // Dikenali dari isinya ("PK\x03\x04"), bukan hanya ekstensi: .io yang namanya berubah
  // (mis. diunduh sebagai ".io.zip" atau tanpa ekstensi) tetap terbaca, dan teks LDraw
  // tidak pernah diawali tanda tangan zip.
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  const isZip = head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
  if (isZip || /\.io$/i.test(file.name)) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('browser ini belum bisa membuka .io. Pakai Chrome/Edge/Firefox terbaru, atau ekspor ke LDraw (.mpd) dari BrickLink Studio.');
    }
    return substituteUnavailableParts(await readStudioIo(file));
  }
  return substituteUnavailableParts(await file.text());
}
