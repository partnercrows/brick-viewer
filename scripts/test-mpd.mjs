// Gate untuk model dokumen LDraw (mpd.js).
//
// Yang dijaga di sini, urut dari yang paling penting:
//
// 1. BUKA-LALU-SIMPAN TANPA EDIT = BYTE-IDENTIK. Ini syarat kepercayaan: editor tidak
//    boleh mengubah berkas pengguna hanya karena dibuka. Kalau gate ini jebol, setiap
//    penyimpanan akan memformat ulang ribuan baris dan diff-nya tidak terbaca.
// 2. Jumlah referensi tipe-1 yang diurai sama dengan hitungan mentah dari teksnya.
// 3. Sub-berkas dan kandidat model utama dikenali (mpd multi-model).
// 4. Setelah satu baris diedit, HANYA baris itu yang berubah di keluaran.
//
//   node scripts/test-mpd.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseDocument, serializeDocument, refsOf, rootFileNames, findFile,
  translateRef, setRefColour, removeRefs, addRef, snapshotDocument, restoreDocument,
  mergeDocumentAsGroup, ungroupRef, groupRefs, composeRef, rotateRefsAbout,
} from '../mpd.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const TARGETS = [
  'samples/41590-1 ironman.mpd',
  'samples/70125 - Gorilla Legend Beast.mpd',
  'samples/3057_a_scrambler.ldr',
  'samples/In Progress/3223-1_Turtle.mpd',
  'samples/26082026/Repro/3057_i_dumptruck.ldr',
  'models/Edit/gerobak.mpd',
  'models/Edit/perahu.mpd',
];

let failures = 0;
const fail = (msg) => { failures++; console.log(`  FAIL  ${msg}`); };
const ok = (msg) => console.log(`  ok    ${msg}`);

// Hitungan mentah pembanding: baris yang dimulai dengan token "1" dan punya cukup kolom.
function countRawRefs(text) {
  return text.replace(/\r\n?/g, '\n').split('\n')
    .filter((l) => /^\s*1\s+/.test(l) && l.trim().split(/\s+/).length >= 15).length;
}

for (const rel of TARGETS) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) { console.log(`\n(lewati, tidak ada) ${rel}`); continue; }
  const text = fs.readFileSync(abs, 'utf8');
  console.log(`\n${rel}`);

  const doc = parseDocument(text);

  // --- 1. round-trip byte-identik ---
  const out = serializeDocument(doc);
  const normalise = (s) => s.replace(/\r\n?/g, '\n');
  if (out === normalise(text)) {
    ok('buka-lalu-simpan byte-identik');
  } else {
    // Laporkan baris pertama yang berbeda supaya penyebabnya langsung terlihat.
    const a = normalise(text).split('\n');
    const b = out.split('\n');
    let i = 0;
    while (i < Math.max(a.length, b.length) && a[i] === b[i]) i++;
    fail(`round-trip beda di baris ${i + 1}:\n          asli : ${JSON.stringify(a[i])}\n          hasil: ${JSON.stringify(b[i])}`);
  }

  // --- 2. jumlah referensi ---
  const parsedRefs = doc.files.reduce((n, f) => n + refsOf(f).length, 0);
  const rawRefs = countRawRefs(text);
  if (parsedRefs === rawRefs) ok(`${parsedRefs} referensi tipe-1 terurai (cocok hitungan mentah)`);
  else fail(`referensi terurai ${parsedRefs} vs hitungan mentah ${rawRefs}`);

  // --- 3. struktur sub-berkas ---
  const roots = rootFileNames(doc);
  console.log(`        ${doc.files.length} sub-berkas, ${roots.length} kandidat model utama${roots.length ? `: ${roots.slice(0, 4).map((r) => JSON.stringify(r)).join(', ')}${roots.length > 4 ? ', ...' : ''}` : ''}`);
  if (doc.files.length > 1 && roots.length === 0) fail('mpd multi-berkas tapi tidak ada kandidat model utama (semua saling merujuk?)');

  // --- 4. edit satu baris, sisanya harus tetap utuh ---
  const mainFile = doc.files[0];
  const refs = refsOf(mainFile);
  if (!refs.length) { console.log('        (model utama tanpa referensi — lewati uji mutasi)'); continue; }

  const before = serializeDocument(doc).split('\n');
  const target = refs[Math.floor(refs.length / 2)];
  translateRef(target, 20, -8, 0);
  const after = serializeDocument(doc).split('\n');
  const changed = after.reduce((acc, line, idx) => (line === before[idx] ? acc : acc.concat(idx)), []);
  if (changed.length === 1) ok(`geser 1 part mengubah tepat 1 baris (baris ${changed[0] + 1})`);
  else fail(`geser 1 part mengubah ${changed.length} baris (harusnya 1)`);

  // posisi benar-benar tergeser, dan terbaca kembali setelah round-trip
  const reparsed = parseDocument(serializeDocument(doc));
  const reRef = refsOf(reparsed.files[0])[Math.floor(refs.length / 2)];
  const dx = reRef.pos.x - (target.pos.x);
  if (Math.abs(dx) < 1e-6 && Math.abs(reRef.pos.y - target.pos.y) < 1e-6) ok('posisi baru selamat melewati tulis-baca ulang');
  else fail(`posisi tidak konsisten setelah tulis-baca ulang: ${JSON.stringify(reRef.pos)} vs ${JSON.stringify(target.pos)}`);

  // --- 5. undo lewat snapshot ---
  const snap = snapshotDocument(doc);
  const colourBefore = target.colour;
  setRefColour(target, 4);
  const removedCount = removeRefs(doc, [refs[0].id]);
  const dup = addRef(doc, doc.files[0], refs[refs.length - 1]);
  const mutated = serializeDocument(doc);
  restoreDocument(doc, snap);
  const restored = serializeDocument(doc);
  if (restored === after.join('\n')) ok(`undo memulihkan dokumen (ganti warna + hapus ${removedCount} + duplikat id ${dup.id})`);
  else fail('undo tidak memulihkan dokumen ke keadaan sebelumnya');
  if (refsOf(doc.files[0])[Math.floor(refs.length / 2)].colour === colourBefore) ok('warna kembali setelah undo');
  else fail('warna tidak kembali setelah undo');
  if (mutated === restored) fail('mutasi tidak berpengaruh apa pun (uji tidak bermakna)');
}

// --- Uji kesetiaan format angka: baris baru harus sah dan terbaca ulang sama ---
console.log('\nformat angka baris baru');
{
  const doc = parseDocument('0 FILE t.ldr\n1 16 0 0 0 1 0 0 0 1 0 0 0 1 3001.dat\n0 NOFILE\n');
  const ref = refsOf(doc.files[0])[0];
  translateRef(ref, 1 / 3, -0.0000001, 12345.6789);
  const line = serializeDocument(doc).split('\n')[1];
  if (/e[+-]/i.test(line)) fail(`notasi eksponen muncul di keluaran: ${line}`);
  else ok('tidak ada notasi eksponen');
  const back = refsOf(parseDocument(serializeDocument(doc)).files[0])[0];
  if (Math.abs(back.pos.x - 1 / 3) < 1e-6 && Math.abs(back.pos.z - 12345.6789) < 1e-4) ok('nilai pecahan & besar terbaca ulang dalam toleransi');
  else fail(`nilai tidak terbaca ulang: ${JSON.stringify(back.pos)}`);
  console.log(`        contoh baris: ${line}`);
}

// --- Gabung dokumen + lepas grup (Fase 4) ---
//
// Yang dijaga: (a) nama sub-berkas yang bertabrakan diganti, bukan menimpa model yang sudah
// ada; (b) melepas grup TIDAK menggeser apa pun — posisi akhir tiap keping harus sama persis
// dengan posisi efektifnya sewaktu masih di dalam grup.
console.log('\ngabung dokumen sebagai grup');
{
  const targetText = [
    '0 FILE mobil.ldr',
    '1 4 0 0 0 1 0 0 0 1 0 0 0 1 3001.dat',
    '0 NOFILE',
  ].join('\n');
  // Sumber sengaja memakai nama sub-berkas yang SAMA dengan yang sudah ada di target,
  // dan submodelnya diputar+digeser supaya komposisi matriks benar-benar teruji.
  const sourceText = [
    '0 FILE mobil.ldr',
    '1 16 100 0 0 0 0 -1 0 1 0 1 0 0 bagian.ldr',
    '0 NOFILE',
    '0 FILE bagian.ldr',
    '1 14 10 -24 0 1 0 0 0 1 0 0 0 1 3005.dat',
    '1 15 0 0 30 1 0 0 0 1 0 0 0 1 3004.dat',
    '0 NOFILE',
  ].join('\n');

  const target = parseDocument(targetText);
  const source = parseDocument(sourceText);
  const before = refsOf(target.files[0]).length;
  const groupRef = mergeDocumentAsGroup(target, source, target.files[0], { groupName: 'trailer.ldr' });

  if (groupRef) ok(`grup masuk sebagai 1 baris referensi ke "${groupRef.file}"`);
  else fail('mergeDocumentAsGroup mengembalikan null');
  if (refsOf(target.files[0]).length === before + 1) ok('model utama bertambah tepat 1 baris');
  else fail(`model utama bertambah ${refsOf(target.files[0]).length - before} baris`);

  // Nama sub-berkas sumber "mobil.ldr" bentrok dengan model target -> harus diganti.
  const names = target.files.map((f) => f.name);
  if (names.filter((n) => n.toLowerCase() === 'mobil.ldr').length === 1) ok('nama bentrok diganti, model asli tidak tertimpa');
  else fail(`ada ${names.filter((n) => n.toLowerCase() === 'mobil.ldr').length} sub-berkas bernama mobil.ldr: ${JSON.stringify(names)}`);
  console.log(`        sub-berkas sekarang: ${JSON.stringify(names)}`);

  // Model asli target harus masih utuh.
  const stillThere = refsOf(target.files[0]).some((r) => r.file === '3001.dat' && r.colour === 4);
  if (stillThere) ok('baris model asli tetap utuh setelah digabung');
  else fail('baris model asli hilang setelah digabung');

  // Hasil gabungan harus bisa ditulis lalu dibaca ulang tanpa kehilangan apa pun.
  const reparsed = parseDocument(serializeDocument(target));
  if (reparsed.files.length === target.files.length) ok(`tulis-baca ulang mempertahankan ${target.files.length} sub-berkas`);
  else fail(`tulis-baca ulang: ${reparsed.files.length} vs ${target.files.length} sub-berkas`);

  // --- lepas grup: posisi efektif tidak boleh bergeser ---
  // Posisi efektif tiap anak SEBELUM dilepas, dihitung lewat komposisi.
  const subBefore = findFile(target, groupRef.file);
  const expected = refsOf(subBefore).map((child) => composeRef(groupRef, child));

  const newIds = ungroupRef(target, groupRef);
  if (newIds && newIds.length === expected.length) ok(`lepas grup menghasilkan ${newIds.length} baris tersendiri`);
  else fail(`lepas grup menghasilkan ${newIds ? newIds.length : 0} baris, harusnya ${expected.length}`);

  const after = refsOf(target.files[0]).filter((r) => newIds.includes(r.id));
  let drift = 0;
  after.forEach((ref, i) => {
    const e = expected[i];
    drift = Math.max(drift,
      Math.abs(ref.pos.x - e.pos.x), Math.abs(ref.pos.y - e.pos.y), Math.abs(ref.pos.z - e.pos.z),
      ...ref.mat.map((v, k) => Math.abs(v - e.mat[k])));
  });
  if (drift < 1e-9) ok(`posisi & orientasi tidak bergeser setelah dilepas (selisih maks ${drift})`);
  else fail(`posisi bergeser setelah dilepas, selisih maks ${drift}`);

  // Invarian warna saat dilepas: yang harus dijaga bukan "tidak ada lagi kode 16", melainkan
  // WARNA EFEKTIF tiap keping tidak berubah. Kode 16 berarti "ikut induk", jadi kalau induk
  // grupnya sendiri juga 16 (seperti yang dihasilkan merge, supaya warna asli tiap part
  // dipertahankan), anak berkode 16 memang harus TETAP 16 — mewarisi dari tingkat yang sama
  // seperti sebelumnya. Pemadatan baru wajib ketika grupnya punya warna nyata.
  const effective = (childColour, parentColour) => (childColour === 16 ? parentColour : childColour);
  const beforeEffective = refsOf(subBefore).map((c) => effective(c.colour, groupRef.colour));
  const afterEffective = after.map((r) => r.colour);
  if (JSON.stringify(beforeEffective) === JSON.stringify(afterEffective)) {
    ok(`warna efektif tidak berubah saat dilepas (${JSON.stringify(afterEffective)})`);
  } else {
    fail(`warna efektif berubah: ${JSON.stringify(beforeEffective)} -> ${JSON.stringify(afterEffective)}`);
  }
}

// Kasus kedua: grup yang punya warna NYATA — di sini kode 16 di anak wajib dipadatkan,
// karena setelah dilepas tidak ada lagi induk berwarna itu untuk diwarisi.
{
  const target = parseDocument('0 FILE utama.ldr\n0 NOFILE\n');
  const source = parseDocument([
    '0 FILE bagian.ldr',
    '1 16 0 0 0 1 0 0 0 1 0 0 0 1 3005.dat',
    '1 14 0 -24 0 1 0 0 0 1 0 0 0 1 3004.dat',
    '0 NOFILE',
  ].join('\n'));
  const groupRef = mergeDocumentAsGroup(target, source, target.files[0], { groupName: 'blok.ldr' });
  setRefColour(groupRef, 2); // grup diberi warna hijau
  const ids = ungroupRef(target, groupRef);
  const after = refsOf(target.files[0]).filter((r) => ids.includes(r.id));
  if (after[0].colour === 2) ok('anak berkode 16 dipadatkan ke warna grup (2) saat dilepas');
  else fail(`anak berkode 16 menjadi ${after[0].colour}, harusnya 2`);
  if (after[1].colour === 14) ok('anak berwarna nyata (14) tidak diubah');
  else fail(`anak berwarna 14 berubah menjadi ${after[1].colour}`);

  // Referensi grupnya sendiri harus lenyap dari model utama.
  if (!refsOf(target.files[0]).some((r) => r.id === groupRef.id)) ok('baris grup diganti, bukan ditambah');
  else fail('baris grup masih ada setelah dilepas');
}

// groupRefs() adalah kebalikan dari ungroupRef(): mengambil beberapa keping yang sudah
// berdiri sendiri di satu berkas dan membungkusnya jadi satu submodel baru. Yang dijaga:
// (a) posisi/orientasi/warna tiap anak TIDAK disentuh sama sekali; (b) berkas induk
// berkurang tepat selisih baris yang dijadikan grup dikurangi satu (n keping -> 1 baris
// grup); (c) group lalu ungroup harus kembali byte-identik secara posisi (bolak-balik aman).
console.log('\njadikan grup dari seleksi');
{
  const doc = parseDocument([
    '0 FILE utama.ldr',
    '1 4 0 0 0 1 0 0 0 1 0 0 0 1 3001.dat',
    '1 14 20 0 0 0 0 -1 0 1 0 1 0 0 3005.dat',
    '1 2 0 0 30 1 0 0 0 1 0 0 0 1 3004.dat',
    '0 NOFILE',
  ].join('\n'));
  const file = doc.files[0];
  const refs = refsOf(file);
  const before = refs.map((r) => ({ file: r.file, colour: r.colour, pos: { ...r.pos }, mat: [...r.mat] }));
  const toGroup = [refs[0], refs[2]]; // sengaja tidak berurutan: baris tengah (refs[1]) ditinggal

  const groupRef = groupRefs(doc, toGroup, { groupName: 'grup-tes.ldr' });
  if (groupRef) ok(`2 piece dibungkus jadi 1 baris referensi ke "${groupRef.file}"`);
  else fail('groupRefs mengembalikan null');

  if (refsOf(file).length === 2) ok('berkas induk berkurang jadi 2 baris (1 sisa + 1 grup)');
  else fail(`berkas induk punya ${refsOf(file).length} baris, harusnya 2`);

  const untouched = refsOf(file).find((r) => r.id !== groupRef.id);
  if (untouched && untouched.file === '3005.dat' && untouched.colour === 14) {
    ok('piece yang tidak ikut dikelompokkan tetap di berkas induk, tidak berubah');
  } else {
    fail(`piece yang tersisa tidak sesuai: ${JSON.stringify(untouched)}`);
  }

  const sub = findFile(doc, groupRef.file);
  const inside = refsOf(sub);
  let drift = 0;
  inside.forEach((child, i) => {
    const e = before[i === 0 ? 0 : 2];
    drift = Math.max(drift,
      Math.abs(child.pos.x - e.pos.x), Math.abs(child.pos.y - e.pos.y), Math.abs(child.pos.z - e.pos.z),
      ...child.mat.map((v, k) => Math.abs(v - e.mat[k])), child.colour === e.colour ? 0 : 1);
  });
  if (drift < 1e-9) ok('posisi, orientasi, dan warna anak persis sama di dalam grup baru');
  else fail(`sesuatu berubah saat dikelompokkan, selisih maks ${drift}`);

  const reparsed = parseDocument(serializeDocument(doc));
  if (reparsed.files.length === doc.files.length) ok(`tulis-baca ulang mempertahankan ${doc.files.length} sub-berkas`);
  else fail(`tulis-baca ulang: ${reparsed.files.length} vs ${doc.files.length} sub-berkas`);

  // Bolak-balik: lepas lagi grup yang baru dibuat, harus kembali ke posisi semula persis.
  const ids = ungroupRef(doc, groupRef);
  const restored = refsOf(file).filter((r) => ids.includes(r.id));
  let roundtripDrift = 0;
  restored.forEach((r, i) => {
    const e = before[i === 0 ? 0 : 2];
    roundtripDrift = Math.max(roundtripDrift,
      Math.abs(r.pos.x - e.pos.x), Math.abs(r.pos.y - e.pos.y), Math.abs(r.pos.z - e.pos.z));
  });
  if (roundtripDrift < 1e-9) ok('Jadikan Grup lalu Lepaskan Grup kembali ke posisi semula (bolak-balik aman)');
  else fail(`posisi bergeser setelah bolak-balik grup, selisih maks ${roundtripDrift}`);

  // Satu keping saja bukan "grup" — groupRefs harus menolaknya, bukan membuat grup isi 1.
  const single = groupRefs(doc, [refsOf(file)[0]]);
  if (single === null) ok('groupRefs menolak seleksi satu keping (bukan grup)');
  else fail('groupRefs seharusnya menolak seleksi satu keping');
}

console.log('\nputar terhadap titik pusat');
{
  const doc = parseDocument([
    '0 FILE t.ldr',
    '1 4 0 0 0 1 0 0 0 1 0 0 0 1 3001.dat',
    '1 4 40 0 0 1 0 0 0 1 0 0 0 1 3001.dat',
    '0 NOFILE',
  ].join('\n'));
  const refs = refsOf(doc.files[0]);
  // Putar 90 derajat terhadap sumbu Y, pusat di titik tengah keduanya (20, 0, 0).
  const R = [0, 0, 1, 0, 1, 0, -1, 0, 0];
  rotateRefsAbout(refs, R, { x: 20, y: 0, z: 0 });
  const p0 = refs[0].pos; const p1 = refs[1].pos;
  const dist = Math.hypot(p1.x - p0.x, p1.y - p0.y, p1.z - p0.z);
  if (Math.abs(dist - 40) < 1e-9) ok(`jarak antar keping tetap 40 LDU setelah diputar (${dist})`);
  else fail(`jarak berubah setelah diputar: ${dist}`);
  const centreAfter = { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2, z: (p0.z + p1.z) / 2 };
  if (Math.abs(centreAfter.x - 20) < 1e-9 && Math.abs(centreAfter.z) < 1e-9) ok('titik pusat tidak ikut bergeser');
  else fail(`titik pusat bergeser: ${JSON.stringify(centreAfter)}`);
  console.log(`        posisi: ${JSON.stringify(p0)} & ${JSON.stringify(p1)}`);
}

console.log(`\n${failures === 0 ? 'SEMUA GATE LULUS' : `${failures} GATE GAGAL`}`);
process.exit(failures === 0 ? 0 : 1);
