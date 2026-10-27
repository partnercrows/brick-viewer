// Hitung "lots" (kombinasi part+warna unik, istilah ala BrickLink) dan total keping dari
// teks LDraw/MPD, dengan menjelajah submodel secara rekursif lewat dokumen yang sudah ada
// (mpd.js) - tidak menulis parser baru.
import { parseDocument, refsOf, findFile } from '../mpd.js';

/**
 * @param {string} text teks LDraw/MPD mentah (atau hasil io.js readModelText untuk .io)
 * @returns {{ lots: number, pieces: number }}
 */
export function countParts(text) {
  const doc = parseDocument(text);
  const root = doc.files[0];
  const tally = new Map(); // `file|warna` -> jumlah keping
  if (!root) return { lots: 0, pieces: 0 };

  const visit = (file, depth, chain) => {
    if (depth > 20) return; // jaga-jaga model rusak/berputar
    refsOf(file).forEach((ref) => {
      const sub = findFile(doc, ref.file);
      if (sub) {
        if (chain.has(sub)) return; // referensi melingkar, lewati
        visit(sub, depth + 1, new Set(chain).add(sub));
        return;
      }
      // Warna 16/24 (ikut induk/garis tepi) tidak diselesaikan ke warna asli di sini,
      // jadi part yang sama lewat warna "ikut induk" dihitung sebagai satu lot tersendiri -
      // perkiraan, bukan hitungan BrickLink yang presisi.
      const key = `${ref.file.toLowerCase()}|${ref.colour}`;
      tally.set(key, (tally.get(key) || 0) + 1);
    });
  };
  visit(root, 0, new Set([root]));

  let pieces = 0;
  tally.forEach((n) => { pieces += n; });
  return { lots: tally.size, pieces };
}
