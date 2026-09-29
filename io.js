// Pembaca berkas model: .ldr/.mpd/.dat/.l3b dibaca apa adanya, .io (proyek BrickLink Studio)
// dibongkar dulu.
//
// Sebuah .io adalah zip. Yang kita butuhkan hanya model.ldr di dalamnya (LDraw biasa; nomor
// warnanya sudah nomor LDraw, mis. 320 = Dark Red). model2.ldr TIDAK dipakai: ia menanam
// definisi part versi Studio sendiri dan, kalau dimuat, menggantikan geometri pustaka dengan
// hasil yang kacau.
//
// Tanpa dependensi: pembaca zip di bawah cuma mengerti apa yang dibutuhkan (direktori pusat,
// simpan/deflate), dan deflate dikerjakan DecompressionStream milik browser. Berkas .io yang
// dikunci password dilaporkan dengan pesan jelas, bukan dicoba ditebak.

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
      method: u16(v, p + 10),
      csize: u32(v, p + 20),
      offset: u32(v, p + 42),
      name: dec.decode(new Uint8Array(buf, p + 46, nameLen)),
    });
    p += 46 + nameLen + u16(v, p + 30) + u16(v, p + 32);
  }
  return out;
}

async function readEntry(buf, e) {
  if (e.flags & 1) {
    throw new Error('berkas .io ini dikunci password. Buka di BrickLink Studio lalu Export As > LDraw (.mpd).');
  }
  const v = new DataView(buf);
  if (u32(v, e.offset) !== 0x04034b50) throw new Error('entri zip rusak');
  const start = e.offset + 30 + u16(v, e.offset + 26) + u16(v, e.offset + 28);
  const raw = new Uint8Array(buf, start, e.csize);
  if (e.method === 0) return raw;
  if (e.method === 8) return inflateRaw(raw);
  throw new Error(`metode kompresi zip ${e.method} tidak didukung`);
}

/** Teks LDraw dari sebuah .io. */
export async function readStudioIo(file) {
  const buf = await file.arrayBuffer();
  const entries = listZip(buf);
  const base = (e) => e.name.split('/').pop().toLowerCase();
  const pick = entries.find((e) => base(e) === 'model.ldr')
    || entries.find((e) => /\.(ldr|mpd)$/.test(base(e)) && base(e) !== 'model2.ldr' && base(e) !== 'modelv2.ldr');
  if (!pick) throw new Error('tidak ada model.ldr di dalam berkas .io');
  const bytes = await readEntry(buf, pick);
  return new TextDecoder('utf-8').decode(bytes).replace(/^﻿/, '');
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
    return readStudioIo(file);
  }
  return file.text();
}
