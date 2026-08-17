// Deterministic parsing of color words the user actually typed, so a mentioned color is
// forced rather than left to chance — the model doesn't have to "notice" it in the prompt.

const COLOR_SYNONYMS = {
  hitam: '0', black: '0',
  biru: '1', blue: '1',
  hijau: '2', green: '2',
  merah: '4', red: '4',
  coklat: '6', cokelat: '6', brown: '6',
  abu: '7', 'abu-abu': '7', grey: '7', gray: '7',
  kuning: '14', yellow: '14',
  putih: '15', white: '15',
  oranye: '25', orange: '25',
  lime: '27',
};

export function parseColorIntent(promptText) {
  const lower = promptText.toLowerCase();
  const mentioned = [];
  for (const [word, code] of Object.entries(COLOR_SYNONYMS)) {
    const re = new RegExp(`\\b${word.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}\\b`, 'i');
    if (re.test(lower)) mentioned.push({ word, code });
  }
  return { mentioned, primaryColor: mentioned[0] ? mentioned[0].code : null };
}

export function describeColorDirective(colorIntent) {
  if (colorIntent.primaryColor) {
    return `Pengguna menyebutkan warna eksplisit (kode ${colorIntent.primaryColor}) — WAJIB gunakan kode warna ini untuk seluruh bagian utama objek, kecuali objek jenis ini secara konvensi punya sub-bagian fungsional berbeda warna (contoh: mobil = bodi + roda hitam; rumah = dinding + atap beda warna) — dalam hal itu gunakan kode ${colorIntent.primaryColor} untuk bagian utama dan pilih warna default yang wajar untuk sub-bagian lainnya.`;
  }
  return 'Pengguna TIDAK menyebutkan warna. Pilih SATU warna utama yang masuk akal untuk seluruh objek (jangan warna acak per-part), kecuali objek jenis ini secara konvensi punya sub-bagian fungsional berbeda warna (mobil: bodi + roda hitam; rumah: dinding + atap) — dalam hal itu boleh dua warna terbatas pada sub-bagian tersebut.';
}
