// Small, hand-verified library of prompt -> reasoning -> JSON-plan examples for common
// object categories, used as real conversation history (prior user/model turns) rather
// than static instruction text, so the model learns the reasoning->JSON pattern instead of
// just being told rules. Every stage2Plan below has been checked by hand against the
// stacking/footprint math (see ai-geometry.js) to be non-overlapping and non-floating —
// a broken example would actively teach the model bad patterns, which is worse than none.
//
// Deliberately uses only generic, near-universal part ids that are always present (they're
// part of the core AI_PART_WHITELIST in app.js, unioned into every candidate set), so these
// examples stay valid regardless of which specific catalog parts get retrieved for the real
// request.

export const AI_FEW_SHOT_EXAMPLES = [
  {
    id: 'table',
    keywords: ['meja', 'table', 'desk'],
    userPrompt: 'buatkan meja coklat sederhana',
    stage1Reasoning:
      'Meja sederhana = 1 permukaan datar (top) + 4 kaki tegak di tiap sudut. ' +
      'Top: Plate 4x4 (3031.dat), footprint 80x80 LDU. Kaki: tiap kaki = 2 Brick 2x2 (3003.dat) ' +
      'ditumpuk (tinggi 24+24=48 LDU), diletakkan di 4 sudut agar footprint kaki (40x40) berada ' +
      'tepat di bawah tepi top. Pengguna menyebut "coklat" -> semua part pakai kode warna 6. ' +
      'Total part: 8 (4 kaki x 2 brick) + 1 top = 9.',
    stage2Plan: {
      modelName: 'Meja Coklat Sederhana',
      parts: [
        { partId: '3003.dat', color: '6', position: { x: 20, y: 0, z: 20 }, rotation: 'IDENTITY' },
        { partId: '3003.dat', color: '6', position: { x: 20, y: -24, z: 20 }, rotation: 'IDENTITY' },
        { partId: '3003.dat', color: '6', position: { x: -20, y: 0, z: 20 }, rotation: 'IDENTITY' },
        { partId: '3003.dat', color: '6', position: { x: -20, y: -24, z: 20 }, rotation: 'IDENTITY' },
        { partId: '3003.dat', color: '6', position: { x: 20, y: 0, z: -20 }, rotation: 'IDENTITY' },
        { partId: '3003.dat', color: '6', position: { x: 20, y: -24, z: -20 }, rotation: 'IDENTITY' },
        { partId: '3003.dat', color: '6', position: { x: -20, y: 0, z: -20 }, rotation: 'IDENTITY' },
        { partId: '3003.dat', color: '6', position: { x: -20, y: -24, z: -20 }, rotation: 'IDENTITY' },
        { partId: '3031.dat', color: '6', position: { x: 0, y: -48, z: 0 }, rotation: 'IDENTITY' },
      ],
    },
  },
  {
    id: 'chair',
    keywords: ['kursi', 'chair'],
    userPrompt: 'buatkan kursi sederhana',
    stage1Reasoning:
      'Kursi sederhana = 4 kaki pendek + dudukan datar + sandaran tegak. Kaki: Brick 1x1 (3005.dat, ' +
      'tinggi 24) di 4 sudut kecil. Dudukan: Plate 2x2 (3022.dat) tepat di atas kaki (y=-24). ' +
      'Sandaran: 2 Brick 2x2 (3003.dat) ditumpuk di tepi belakang dudukan (y=-32 dan y=-56). ' +
      'Pengguna tidak menyebut warna -> pilih satu warna default, merah (kode 4), untuk semua part. ' +
      'Total part: 4 kaki + 1 dudukan + 2 sandaran = 7.',
    stage2Plan: {
      modelName: 'Kursi Sederhana',
      parts: [
        { partId: '3005.dat', color: '4', position: { x: 10, y: 0, z: 10 }, rotation: 'IDENTITY' },
        { partId: '3005.dat', color: '4', position: { x: -10, y: 0, z: 10 }, rotation: 'IDENTITY' },
        { partId: '3005.dat', color: '4', position: { x: 10, y: 0, z: -10 }, rotation: 'IDENTITY' },
        { partId: '3005.dat', color: '4', position: { x: -10, y: 0, z: -10 }, rotation: 'IDENTITY' },
        { partId: '3022.dat', color: '4', position: { x: 0, y: -24, z: 0 }, rotation: 'IDENTITY' },
        { partId: '3003.dat', color: '4', position: { x: 0, y: -32, z: -10 }, rotation: 'IDENTITY' },
        { partId: '3003.dat', color: '4', position: { x: 0, y: -56, z: -10 }, rotation: 'IDENTITY' },
      ],
    },
  },
  {
    id: 'car',
    keywords: ['mobil', 'car'],
    userPrompt: 'buatkan mobil sederhana',
    stage1Reasoning:
      'Mobil sederhana = 4 roda + bodi. Roda: Brick Round 2x2 (3941.dat, tinggi 24) sebagai ' +
      'pengganti roda asli, di 4 sudut bawah bodi. Bodi: 2 Brick 2x4 (3001.dat) ditumpuk, duduk ' +
      'tepat di atas roda (y=-24 dan y=-48). Konvensi mobil: bodi dan roda beda warna meski ' +
      'pengguna tidak menyebut warna -> bodi merah (kode 4), roda hitam (kode 0). ' +
      'Total part: 4 roda + 2 bodi = 6.',
    stage2Plan: {
      modelName: 'Mobil Sederhana',
      parts: [
        { partId: '3941.dat', color: '0', position: { x: 20, y: 0, z: 20 }, rotation: 'IDENTITY' },
        { partId: '3941.dat', color: '0', position: { x: -20, y: 0, z: 20 }, rotation: 'IDENTITY' },
        { partId: '3941.dat', color: '0', position: { x: 20, y: 0, z: -20 }, rotation: 'IDENTITY' },
        { partId: '3941.dat', color: '0', position: { x: -20, y: 0, z: -20 }, rotation: 'IDENTITY' },
        { partId: '3001.dat', color: '4', position: { x: 0, y: -24, z: 0 }, rotation: 'IDENTITY' },
        { partId: '3001.dat', color: '4', position: { x: 0, y: -48, z: 0 }, rotation: 'IDENTITY' },
      ],
    },
  },
  {
    id: 'house',
    keywords: ['rumah', 'house'],
    userPrompt: 'buatkan rumah sederhana',
    stage1Reasoning:
      'Rumah sederhana = dinding + atap miring. Dinding: 2 Brick 2x4 (3001.dat) ditumpuk (tinggi ' +
      '24+24=48). Atap: Slope 45 4x2 (3037.dat, footprint sama dengan dinding: 40x80) tepat di atas ' +
      'dinding (y=-48). Konvensi rumah: dinding dan atap beda warna meski pengguna tidak menyebut ' +
      'warna -> dinding putih (kode 15), atap merah (kode 4). Total part: 2 dinding + 1 atap = 3.',
    stage2Plan: {
      modelName: 'Rumah Sederhana',
      parts: [
        { partId: '3001.dat', color: '15', position: { x: 0, y: 0, z: 0 }, rotation: 'IDENTITY' },
        { partId: '3001.dat', color: '15', position: { x: 0, y: -24, z: 0 }, rotation: 'IDENTITY' },
        { partId: '3037.dat', color: '4', position: { x: 0, y: -48, z: 0 }, rotation: 'IDENTITY' },
      ],
    },
  },
  {
    id: 'generic',
    fallback: true,
    keywords: [],
    userPrompt: 'buatkan model sederhana',
    stage1Reasoning:
      'Objek tidak dikenali sebagai kategori spesifik -> buat susunan generik kecil: 1 alas datar ' +
      '(Plate 4x4, 3031.dat) + 2 Brick 2x2 (3003.dat) ditumpuk di atasnya (y=-8 dan y=-32). ' +
      'Tidak ada warna disebut -> pilih satu warna netral, abu-abu terang (kode 7), untuk semua part.',
    stage2Plan: {
      modelName: 'Model Sederhana',
      parts: [
        { partId: '3031.dat', color: '7', position: { x: 0, y: 0, z: 0 }, rotation: 'IDENTITY' },
        { partId: '3003.dat', color: '7', position: { x: 0, y: -8, z: 0 }, rotation: 'IDENTITY' },
        { partId: '3003.dat', color: '7', position: { x: 0, y: -32, z: 0 }, rotation: 'IDENTITY' },
      ],
    },
  },
];

export function selectFewShotExample(promptText) {
  const lower = promptText.toLowerCase();
  return (
    AI_FEW_SHOT_EXAMPLES.find((ex) => !ex.fallback && ex.keywords.some((k) => lower.includes(k))) ||
    AI_FEW_SHOT_EXAMPLES.find((ex) => ex.fallback)
  );
}
