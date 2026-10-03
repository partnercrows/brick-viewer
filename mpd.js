// Model dokumen LDraw/MPD — sumber kebenaran untuk editor.
//
// Editor tidak boleh menganggap scene 3D sebagai kebenaran. Setiap operasi yang diminta
// (geser, hapus, ganti warna, undo, lalu simpan) sebenarnya adalah perubahan pada BARIS
// berkas LDraw, bukan pada objek Three.js. Kalau scene yang diedit, menyimpan berarti
// merekayasa-balik baris LDraw dari matriks objek — rapuh, dan setiap pembulatan menumpuk.
// Jadi: dokumen ini yang diedit, scene hanyalah tampilannya.
//
// Aturan kesetiaan yang dipegang di sini: baris yang TIDAK diubah pengguna ditulis ulang
// PERSIS seperti aslinya (disimpan di `raw`). Hanya baris yang benar-benar disentuh yang
// diformat ulang. Tanpa aturan ini, sekadar membuka lalu menyimpan berkas akan mengubah
// `1` menjadi `1.0` di ribuan baris — diff-nya tak terbaca dan pengguna kehilangan
// kepercayaan bahwa editor tidak merusak berkasnya.

// --- Format angka ---
// LDraw ditulis manusia dan dibaca banyak alat lain; notasi eksponen (1e-7) sah di
// JavaScript tapi tidak dijamin dibaca semua parser LDraw. Bilangan bulat dipertahankan
// bulat, sisanya dipangkas nol di ekor.
export function formatNumber(value) {
  if (!Number.isFinite(value)) return '0';
  // Presisi 6 desimal: cukup untuk matriks rotasi (LDraw sendiri jarang lebih dari 4-5),
  // jauh di bawah ambang di mana pembulatan bisa menggeser part secara terlihat.
  let s = value.toFixed(6);
  if (/\./.test(s)) s = s.replace(/0+$/, '').replace(/\.$/, '');
  if (s === '-0') s = '0';
  return s;
}

// --- Label (decal) ---
//
// Label teks/gambar yang menempel di sebuah part disimpan sebagai baris meta tepat SETELAH
// baris tipe-1 miliknya: `0 !EIL_DECAL {json}`. LDraw mengabaikan meta yang tidak dikenal, jadi
// berkasnya tetap terbuka di aplikasi lain (labelnya saja yang tidak tampil). Di dokumen,
// label menjadi `ref.decals` - bukan item tersendiri - supaya ikut pindah/dihapus/diduplikat
// bersama partnya tanpa operasi lain perlu tahu. Isi label sengaja DATAR (hanya angka,
// string, boolean) supaya `{ ...d }` sudah salinan yang lepas dari sumbernya.
export const DECAL_META = '!EIL_DECAL';

export function parseDecalRaw(trimmed) {
  const m = /^0\s+!EIL_DECAL\s+(\{.*\})\s*$/.exec(trimmed);
  if (!m) return null;
  try {
    const obj = JSON.parse(m[1]);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : null;
  } catch { return null; }
}

export function decalToRaw(decal) {
  return `0 ${DECAL_META} ${JSON.stringify(decal)}`;
}

const cloneDecals = (decals) => (decals && decals.length ? decals.map((d) => ({ ...d })) : undefined);

/**
 * Satu baris tipe-1 (referensi part atau submodel) yang sudah diurai.
 * Urutan angka LDraw: 1 <colour> x y z a b c d e f g h i <file>
 * dengan matriks 3x3 [a b c / d e f / g h i] dan translasi (x, y, z).
 */
function parseRefLine(raw, id) {
  // Nama berkas boleh mengandung spasi ("9469 - sidepanel.ldr"), jadi hanya 14 token
  // pertama yang dipecah; sisanya adalah nama berkas apa adanya.
  const parts = raw.trim().split(/\s+/);
  if (parts.length < 15) return null;
  const nums = parts.slice(1, 14).map(Number);
  if (nums.some((n) => !Number.isFinite(n))) return null;
  const [colour, x, y, z, a, b, c, d, e, f, g, h, i] = nums;
  const file = parts.slice(14).join(' ');
  return {
    kind: 'ref',
    id,
    colour,
    // Disimpan terpisah (bukan sebagai Matrix4) supaya modul ini tidak bergantung pada
    // Three.js — dokumen harus bisa diurai dan ditulis tanpa renderer, yang membuatnya
    // bisa diuji langsung di node.
    pos: { x, y, z },
    mat: [a, b, c, d, e, f, g, h, i],
    file,
    raw,
    dirty: false,
  };
}

export function refToLine(ref) {
  const n = formatNumber;
  const [a, b, c, d, e, f, g, h, i] = ref.mat;
  return [
    '1', String(ref.colour),
    n(ref.pos.x), n(ref.pos.y), n(ref.pos.z),
    n(a), n(b), n(c), n(d), n(e), n(f), n(g), n(h), n(i),
    ref.file,
  ].join(' ');
}

/**
 * Mengurai teks .ldr/.mpd menjadi daftar sub-berkas, masing-masing berisi item berurutan.
 * Item bertipe 'ref' adalah referensi part/submodel yang bisa diedit; semua baris lain
 * (komentar, meta, STEP, primitif tipe 2-5) disimpan apa adanya sebagai 'raw' agar
 * urutan dan isinya tidak pernah hilang saat ditulis kembali.
 */
export function parseDocument(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const files = [];
  let current = null;
  let nextId = 1;

  const startFile = (name) => {
    current = { name, items: [] };
    files.push(current);
    return current;
  };

  lines.forEach((line) => {
    const trimmed = line.trim();
    const fileMatch = trimmed.match(/^0\s+FILE\s+(.+)$/i);
    if (fileMatch) {
      startFile(fileMatch[1].trim());
      current.items.push({ kind: 'raw', raw: line });
      return;
    }
    // Berkas .ldr tunggal tidak punya `0 FILE` sama sekali — buat wadah tanpa nama
    // supaya isinya tetap punya tempat.
    if (!current) startFile('');
    if (/^0\s+!EIL_DECAL\s/.test(trimmed)) {
      const prev = current.items[current.items.length - 1];
      const decal = parseDecalRaw(trimmed);
      if (prev && prev.kind === 'ref' && decal) {
        (prev.decals || (prev.decals = [])).push(decal);
        return;
      }
    }
    if (/^1\s/.test(trimmed)) {
      const ref = parseRefLine(trimmed, nextId);
      if (ref) {
        nextId += 1;
        current.items.push(ref);
        return;
      }
      // Baris tipe-1 yang rusak/tak terbaca tetap dipertahankan mentah daripada dibuang.
    }
    current.items.push({ kind: 'raw', raw: line });
  });

  const doc = { files, nextId };
  doc.mainName = files.length ? files[0].name : '';
  return doc;
}

export function serializeDocument(doc) {
  const out = [];
  doc.files.forEach((file) => {
    file.items.forEach((item) => {
      if (item.kind === 'ref') {
        // Inilah aturan kesetiaan: hanya baris yang benar-benar diubah yang diformat ulang.
        out.push(item.dirty || item.raw === undefined ? refToLine(item) : item.raw);
        if (item.decals) item.decals.forEach((d) => out.push(decalToRaw(d)));
      } else {
        out.push(item.raw);
      }
    });
  });
  return out.join('\n');
}

/** Semua referensi yang bisa diedit di satu sub-berkas, dalam urutan berkas. */
export function refsOf(file) {
  return file.items.filter((item) => item.kind === 'ref');
}

export function findFile(doc, name) {
  const target = String(name || '').toLowerCase();
  return doc.files.find((f) => f.name.toLowerCase() === target) || null;
}

/**
 * Nama sub-berkas yang TIDAK pernah dirujuk oleh baris tipe-1 mana pun — kandidat
 * "model utama". Sebuah .mpd bisa memuat beberapa model berdiri sendiri (set resmi LEGO
 * sering menyertakan minifig sebagai berkas terpisah), dan itulah yang membuat pemilih
 * model muncul saat membuka berkas seperti itu.
 */
export function rootFileNames(doc) {
  const referenced = new Set();
  doc.files.forEach((file) => {
    refsOf(file).forEach((ref) => referenced.add(ref.file.toLowerCase()));
  });
  return doc.files
    .map((f) => f.name)
    .filter((name) => name && !referenced.has(name.toLowerCase()));
}

/** Apakah `name` menunjuk sub-berkas di dalam dokumen ini (bukan part dari library)? */
export function isSubfileRef(doc, name) {
  return !!findFile(doc, name);
}

// --- Mutasi ---
//
// Semua mutasi lewat sini, bukan dengan menyentuh field ref langsung, supaya penandaan
// `dirty` tidak bisa terlupa — satu baris yang diubah tanpa ditandai akan ditulis ulang
// dari `raw` lamanya, artinya perubahan pengguna hilang tanpa jejak saat menyimpan.
export function setRefPosition(ref, x, y, z) {
  ref.pos = { x, y, z };
  ref.dirty = true;
}

export function translateRef(ref, dx, dy, dz) {
  setRefPosition(ref, ref.pos.x + dx, ref.pos.y + dy, ref.pos.z + dz);
}

export function setRefColour(ref, colour) {
  ref.colour = colour;
  ref.dirty = true;
}

export function setRefFile(ref, file) {
  ref.file = file;
  ref.dirty = true;
}

export function setRefMatrix(ref, mat9) {
  ref.mat = Array.from(mat9);
  ref.dirty = true;
}

export const setRefDecals = (ref, decals) => { ref.decals = decals && decals.length ? decals : undefined; };

export function removeRefs(doc, ids) {
  const kill = new Set(ids);
  let removed = 0;
  doc.files.forEach((file) => {
    const before = file.items.length;
    file.items = file.items.filter((item) => !(item.kind === 'ref' && kill.has(item.id)));
    removed += before - file.items.length;
  });
  return removed;
}

/**
 * Menyisipkan salinan referensi ke sebuah sub-berkas, dengan id baru. Dipakai Duplikat dan
 * Tempel (termasuk tempel antar-lembar-kerja di Fase 3), jadi klon harus benar-benar lepas
 * dari sumbernya — `pos` dan `mat` disalin, bukan dibagi.
 */
export function addRef(doc, file, ref) {
  const clone = {
    kind: 'ref',
    id: doc.nextId++,
    colour: ref.colour,
    pos: { ...ref.pos },
    mat: Array.from(ref.mat),
    file: ref.file,
    dirty: true, // baris baru: tidak punya `raw` asli untuk ditulis ulang
    decals: cloneDecals(ref.decals),
  };
  // Disisipkan sebelum baris penutup `0 NOFILE` kalau ada, supaya struktur .mpd tetap sah.
  const closeIdx = file.items.findIndex((item) => item.kind === 'raw' && /^\s*0\s+NOFILE\b/i.test(item.raw));
  if (closeIdx >= 0) file.items.splice(closeIdx, 0, clone);
  else file.items.push(clone);
  return clone;
}

// --- Matriks ---
//
// Baris tipe-1 menyimpan rotasi/skala sebagai 3x3 baris-mayor [a b c / d e f / g h i] dan
// translasi terpisah. Semua operasi grup di bawah butuh dua hal yang sama: menggabungkan
// transform induk dengan anak, dan memutar sekumpulan referensi terhadap satu titik.
export function multiply3x3(A, B) {
  const out = new Array(9);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      out[r * 3 + c] = A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c];
    }
  }
  return out;
}

export function apply3x3(M, v) {
  return {
    x: M[0] * v.x + M[1] * v.y + M[2] * v.z,
    y: M[3] * v.x + M[4] * v.y + M[5] * v.z,
    z: M[6] * v.x + M[7] * v.y + M[8] * v.z,
  };
}

/**
 * Transform anak yang berada di dalam sebuah submodel, dinyatakan dalam ruang induknya.
 * Inilah rumus yang membuat "lepaskan grup" menghasilkan posisi yang sama persis dengan
 * yang terlihat sebelum dilepas.
 */
export function composeRef(parent, child) {
  const mat = multiply3x3(parent.mat, child.mat);
  const rotated = apply3x3(parent.mat, child.pos);
  return {
    mat,
    pos: { x: rotated.x + parent.pos.x, y: rotated.y + parent.pos.y, z: rotated.z + parent.pos.z },
  };
}

/** Putar sekumpulan referensi terhadap satu titik pusat bersama (ruang LDraw). */
export function rotateRefsAbout(refs, rotation3x3, centre) {
  refs.forEach((ref) => {
    const rel = { x: ref.pos.x - centre.x, y: ref.pos.y - centre.y, z: ref.pos.z - centre.z };
    const moved = apply3x3(rotation3x3, rel);
    ref.pos = { x: moved.x + centre.x, y: moved.y + centre.y, z: moved.z + centre.z };
    ref.mat = multiply3x3(rotation3x3, ref.mat);
    ref.dirty = true;
  });
}

// --- Menggabungkan dokumen ---

function uniqueFileName(doc, wanted) {
  if (!findFile(doc, wanted)) return wanted;
  // Sisipkan penanda SEBELUM ekstensi, supaya namanya tetap terbaca sebagai .ldr/.dat oleh
  // alat lain: "sidepanel.ldr" -> "sidepanel~2.ldr".
  const m = String(wanted).match(/^(.*?)(\.[^.]*)?$/);
  const base = m[1];
  const ext = m[2] || '';
  let n = 2;
  while (findFile(doc, `${base}~${n}${ext}`)) n += 1;
  return `${base}~${n}${ext}`;
}

/**
 * Sisipkan seluruh isi `source` ke `target` sebagai SATU submodel, lalu tambahkan satu
 * baris referensi ke submodel itu di `intoFile`. Hasilnya: modelnya masuk sebagai satu
 * keping yang bisa digeser/diputar utuh — yang persis dibutuhkan "impor sebagai grup
 * sementara" — dan struktur .mpd-nya tetap sah untuk alat LDraw lain.
 *
 * Nama sub-berkas yang bertabrakan DIGANTI, bukan ditimpa: dua berkas berbeda kerap memakai
 * nama submodel generik yang sama ("main.ldr", "s\\3001s01.dat"), dan menimpanya akan
 * diam-diam mengubah bentuk model yang sudah ada di lembar kerja.
 */
export function mergeDocumentAsGroup(target, source, intoFile, { groupName } = {}) {
  const sourceMain = source.files[0];
  if (!sourceMain) return null;

  // Petakan nama lama -> nama baru lebih dulu, supaya referensi antar sub-berkas di dalam
  // sumber bisa ditulis ulang secara konsisten.
  const rename = new Map();
  const desiredMain = groupName || sourceMain.name || 'impor.ldr';
  rename.set((sourceMain.name || '').toLowerCase(), uniqueFileName(target, desiredMain));
  source.files.slice(1).forEach((file) => {
    if (!file.name) return;
    rename.set(file.name.toLowerCase(), uniqueFileName(target, file.name));
  });

  const remap = (name) => rename.get(String(name).toLowerCase()) || name;

  source.files.forEach((file) => {
    const newName = remap(file.name);
    const copied = {
      name: newName,
      items: file.items.map((item) => {
        if (item.kind !== 'ref') {
          // Baris `0 FILE ...` harus ikut memakai nama barunya, kalau tidak dokumen hasil
          // gabungan memuat dua sub-berkas dengan nama sama dan pembacanya bingung.
          if (/^\s*0\s+FILE\s+/i.test(item.raw)) return { kind: 'raw', raw: `0 FILE ${newName}` };
          return { ...item };
        }
        const mapped = remap(item.file);
        return {
          kind: 'ref',
          id: target.nextId++,
          colour: item.colour,
          pos: { ...item.pos },
          mat: Array.from(item.mat),
          file: mapped,
          raw: mapped === item.file ? item.raw : undefined,
          dirty: mapped !== item.file,
          decals: cloneDecals(item.decals),
        };
      }),
    };
    // Sub-berkas tanpa `0 FILE` (berkas .ldr tunggal) perlu barisnya ditambahkan, kalau
    // tidak isinya akan menyatu dengan model sebelumnya saat ditulis.
    if (!copied.items.some((i) => i.kind === 'raw' && /^\s*0\s+FILE\s+/i.test(i.raw))) {
      copied.items.unshift({ kind: 'raw', raw: `0 FILE ${newName}` });
    }
    target.files.push(copied);
  });

  return addRef(target, intoFile, {
    colour: 16, // 16 = ikut warna induk, jadi warna asli tiap part di dalamnya dipertahankan
    pos: { x: 0, y: 0, z: 0 },
    mat: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    file: remap(sourceMain.name),
  });
}

/**
 * Ganti satu referensi submodel dengan isinya, sebagai baris-baris tersendiri di berkas yang
 * sama. Transform submodel dikomposisikan ke tiap anak, jadi posisi yang terlihat tidak
 * bergeser sedikit pun — hanya statusnya yang berubah dari "satu grup" menjadi "keping
 * masing-masing". Mengembalikan id baris baru supaya pemanggil bisa langsung memilihnya.
 */
export function ungroupRef(doc, ref) {
  const sub = findFile(doc, ref.file);
  if (!sub) return null;
  const owner = doc.files.find((f) => f.items.includes(ref));
  if (!owner) return null;
  const index = owner.items.indexOf(ref);
  const children = refsOf(sub);
  if (!children.length) return null;

  const created = children.map((child) => {
    const { mat, pos } = composeRef(ref, child);
    return {
      kind: 'ref',
      id: doc.nextId++,
      // Anak berwarna 16 mewarisi warna referensi grupnya; setelah dilepas tidak ada lagi
      // induk yang bisa diwarisi, jadi warnanya harus dipadatkan sekarang.
      colour: child.colour === 16 ? ref.colour : child.colour,
      pos,
      mat,
      file: child.file,
      dirty: true,
      decals: cloneDecals(child.decals),
    };
  });
  owner.items.splice(index, 1, ...created);
  return created.map((c) => c.id);
}

/**
 * Kebalikan dari ungroupRef(): bungkus beberapa referensi yang sama-sama berada langsung di
 * satu berkas menjadi satu submodel baru, lalu tambahkan satu referensi ke situ menggantikan
 * posisi baris pertamanya. Pembungkusnya sendiri memakai transform identitas dan anak-anaknya
 * pindah apa adanya (pos/mat/warna tidak disentuh), jadi tampilannya persis sama sebelum dan
 * sesudah dikelompokkan — sama seperti ungroupRef menjamin tidak ada pergeseran saat dilepas.
 */
export function groupRefs(doc, refs, { groupName } = {}) {
  if (refs.length < 2) return null;
  const owner = doc.files.find((f) => f.items.includes(refs[0]));
  if (!owner || !refs.every((r) => owner.items.includes(r))) return null;

  const index = owner.items.indexOf(refs[0]);
  const name = uniqueFileName(doc, groupName || 'Grup.ldr');
  const moved = new Set(refs);
  owner.items = owner.items.filter((item) => !moved.has(item));

  doc.files.push({
    name,
    items: [{ kind: 'raw', raw: `0 FILE ${name}` }, ...refs, { kind: 'raw', raw: '0 NOFILE' }],
  });

  const groupRef = {
    kind: 'ref',
    id: doc.nextId++,
    colour: 16, // ikut warna induk - tiap keping di dalamnya sudah punya warna sendiri
    pos: { x: 0, y: 0, z: 0 },
    mat: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    file: name,
    dirty: true,
  };
  owner.items.splice(index, 0, groupRef);
  return groupRef;
}

/** Salinan dalam untuk snapshot undo/redo — cukup dangkal per item, dalam pada pos/mat. */
export function snapshotDocument(doc) {
  return {
    nextId: doc.nextId,
    mainName: doc.mainName,
    files: doc.files.map((file) => ({
      name: file.name,
      items: file.items.map((item) => (
        item.kind === 'ref'
          ? { ...item, pos: { ...item.pos }, mat: Array.from(item.mat), decals: cloneDecals(item.decals) }
          : { ...item }
      )),
    })),
  };
}

export function restoreDocument(doc, snapshot) {
  doc.nextId = snapshot.nextId;
  doc.mainName = snapshot.mainName;
  doc.files = snapshot.files.map((file) => ({
    name: file.name,
    items: file.items.map((item) => (
      item.kind === 'ref'
        ? { ...item, pos: { ...item.pos }, mat: Array.from(item.mat), decals: cloneDecals(item.decals) }
        : { ...item }
    )),
  }));
  return doc;
}
