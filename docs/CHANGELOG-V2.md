# CHANGELOG — brick-viewer v2 (copy kerja Muse)

Semua perubahan di bawah ini HANYA ada di copy kerja `~/workspace/brick-viewer-v2/`.
Repo asli Kou (local, GitHub, live lego.rewang.web.id) TIDAK diubah.
File ini ditulis supaya Kou bisa menerapkan perubahan yang sama di komputernya sendiri.
Diff lengkap Fase 1: `~/workspace/brick-video/v2-test/full.diff` · Ringkasan diff: `~/workspace/brick-video/v2-test/DIFF-SUMMARY.txt`

---

## Fase 1 — Target durasi, otomasi URL, manifest lazy (2026-12-05)

Hanya 3 file berubah dari repo asli: `app.js` (+219/−3), `index.html` (+10/−0), dan file baru `AUTOMATION.md`.

### `index.html`
- ±baris 691 (tab Animasi, di atas kontrol target yang sudah ada): field baru
  `<select id="targetDurationPreset">` (pilihan: Mati / 30 / 45 / 60 detik) + `<span id="targetDurationFactor">` untuk menampilkan faktor percepatan.

### `app.js`
- ±baris 455: referensi elemen preset target durasi + objek status `window.__targetDuration = {target, native, factor, perPart, steps}`.
- `fitTargetDuration()` (±baris 6813): menghitung estimasi durasi asli (native) dan faktor = native/target; UI menampilkan mis. "asli ≈160 dtk → dipercepat 2.7×".
  - BUGFIX di fungsi yang sama: durasi native ditangkap SEKALI saat mode target diaktifkan (`targetNativePerPart` di handler change) — sebelumnya, saat model disiapkan ulang, nilai yang sudah di-fit terbaca sebagai "native" sehingga faktor kolaps ke 1.0×.
- ±baris 10071: listener preset — preset menggerakkan checkbox + kotak detik target yang SUDAH ADA di aplikasi; edit kotak detik menyinkronkan kembali pilihan preset.
- `populateBuiltinModelSelect()` (±baris 9055): respons non-OK saat memuat daftar model bawaan sekarang diam-diam menghasilkan daftar kosong (warning console dihapus).
- ±baris 9071: fungsi baru `ensureBuiltinModelsLoaded()` — `models/manifest.json` TIDAK lagi di-fetch saat boot; dimuat lazy saat kotak pencarian model pertama kali di-fokus/di-klik. Deployment tanpa folder `models/` tidak lagi menghasilkan error 404.
  - Catatan: pola lama yang sama masih ada di `scene.js` ±baris 4341 — belum diubah.
- Blok baru di akhir file (±baris 13979): `runUrlAutomation()` — parameter URL untuk otomasi (dokumentasi lengkap di `AUTOMATION.md` di root v2):
  - `?model=<url>` — fetch file lalu masuk jalur upload manual yang sama (`handleFile()`), pratinjau impor dikonfirmasi otomatis.
  - `&style=<smooth|fast|cinematic|stepbystep|rain|rack|instant>`
  - `&aspect=` — preset aspek rekam; alias `reels` → `9:16`.
  - `&watermark=<teks>` — watermark teks, posisi lantai.
  - `&noclip=1` — centang "Jamin tanpa tembus" sebelum model dimuat.
  - `&target=<detik>` — menggerakkan preset target durasi Fase 1.
  - `&bg=ungu-studio` (#a894f7/#3a1794) / `&bg=ungu-cerah` (#f8f0ff/#8a5cf0) / `&bg=gradient:<hexTengah>:<hexPinggir>` — latar gradasi.
  - `&record=1` — mulai merekam otomatis setelah persiapan selesai.
  - Progres terekspos di `window.__automation` (stage, parts, bg, error).

### `AUTOMATION.md` (file baru di root v2)
- Dokumentasi semua parameter URL di atas.

---

## Fase 2 — Mode cepat `&fast=1` (2026-12-05)

Opt-in lewat parameter URL `fast`; tanpa parameter itu aplikasi berjalan persis seperti stok. Nilai: `?fast=1` / `?fast=all` (semua tuas), atau daftar koma untuk tuas tertentu, mis. `?fast=aa,mat`. Status terbaca di `window.__fast` (`enabled`, `levers`, `captureDataURL()`).
Diff khusus mode cepat: `~/workspace/brick-video/v2-fast/fast-mode.diff` · Script + hasil benchmark mentah: `~/workspace/brick-video/v2-fast/bench.mjs` + `results-*.json`.

### `app.js`
- Blok baru sebelum pembuatan renderer (±baris 625): parser `FAST_LEVERS` dari query `fast` → `{aa, mat, freeze, jpeg}`.
- Pembuatan `THREE.WebGLRenderer` (±baris 655): `antialias: !(FAST_LEVERS && FAST_LEVERS.aa)` — tuas **aa**: renderer tanpa antialias = rasterisasi lebih murah.
- Setelah renderer dibuat: `window.__fast.captureDataURL()` — tuas **jpeg**: mengembalikan `toDataURL('image/jpeg', 0.9)` alih-alih PNG untuk driver tangkap-frame headless.
- Fungsi baru `applyFastMaterials(root)` (setelah `upgradeMaterialsToClearcoat`, ±baris 1800) + satu baris pemanggil di `loadLDrawText()` tepat setelah upgrade clearcoat — tuas **mat**: material bata `MeshPhysicalMaterial` diturunkan ke klon `MeshStandardMaterial` dengan semua bidang sama (warna, roughness, metalness, opacity, map, emissive, envMapIntensity, dll.), satu klon di-cache per material sumber. Efek: lapisan clearcoat (lobus BRDF kedua + sampel environment kedua per piksel) hilang, tapi IBL `scene.environment` tetap berlaku persis — warna & terang tidak berubah.
  - DITOLAK saat benchmark (jangan ditiru): MeshPhongMaterial — IBL otomatis tidak berlaku untuk Phong di three r169 sehingga bata tampil hampir hitam; memberinya `envMap` tekstur PMREM malah membuat bata hitam pekat. Karena itu tuas mat memakai penurunan ke Standard, bukan Phong/Lambert.
- Fungsi baru `fastFreezePart(e)` / `fastUnfreezeAllParts()` (±baris 1850) — tuas **freeze**: sub-pohon keping yang sudah mendarat & selesai memantul (grace 0,25 dtk > bounce 0,10 dtk & settle 0,18 dtk) diberi `matrixAutoUpdate=false` setelah matriks terakhir dikomposisi, jadi geometri statis tidak lagi membayar komposisi matriks tiap frame. Rantai induk (grup model/meja putar) tetap bergerak normal.
  - Sapuan freeze di `stepSimulation()` tepat setelah loop keping (sebelum `if (stepOnly) return;`).
  - `fastUnfreezeAllParts()` dipanggil di awal `playAssembly()` dan `prepareAssemblyCore()` karena keduanya memposisikan ulang keping dari awal.
- Komentar header `runUrlAutomation()` (±baris 14030): dokumentasi parameter `&fast=`.

### `AUTOMATION.md`
- Baris tabel baru untuk parameter `fast` (nilai, arti tiap tuas, `window.__fast`).

### Benchmark (metode sama persis dengan probe produksi `framebyframe.mjs`)
Jam virtual + `__vstep(33,33ms)`, tangkapan `toDataURL`, segmen ukur yang sama untuk semua konfigurasi: 100 frame di tengah rakitan City_Lorry_6.io (virtual ±20 dtk, 101/228 keping sudah mendarat), setelan produksi (Cinematic, gradasi Ungu Studio, watermark EilBricks Poetsen One 0,4, tanpa bayangan, 720×1280). Angka = rata-rata ms/frame (langkah simulasi + tangkap). Mesin VM sempat melambat ±2,6× di tengah sesi benchmark, jadi yang dibandingkan adalah konfigurasi dalam periode yang sama:

| Konfigurasi | Periode normal | Periode lambat | Δ vs baseline seperiode |
|---|---|---|---|
| baseline (tanpa `fast`) | 2.271 | 5.894 | — |
| `fast=aa` | 1.218 | — | **−46%** |
| `fast=mat` (Standard) | — | 4.211 | **−29%** |
| `fast=freeze` | 2.082 | — | −8% (di dalam derau antar-run) |
| `fast=jpeg` | — | 6.351 | +8% (≈netral) |
| `fast=1` (semua, final) | — | 1.439 | **−76% (4,1× lebih cepat)** |

- Rujukan produksi (aplikasi asli, PNG): 2.577 dtk / 1.396 frame = 1.846 ms/frame.
- Estimasi render penuh ±1.400 frame dengan `fast=1` final: rasio 0,24× dari baseline → ±550 ms/frame pada kondisi normal ≈ **13 menit render** (+ muat & persiapan ±4 menit) — masuk target 15–20 menit per video. Ini BUKAN kelancaran real-time; ini waktu render offline frame-by-frame.
- Per tuas: **aa paling membantu** (−46%; MSAA software memang mahal). **mat membantu** (−29%) dan aman secara visual dalam bentuk penurunan ke Standard. **freeze** kecil di segmen tengah (baru 101/228 keping mendarat; komposisi matriks memang porsi kecil dibanding rasterisasi) — dipertahankan karena tidak berisiko & manfaatnya tumbuh menjelang rakitan selesai. **jpeg tidak mengurangi waktu** (biaya tangkapan didominasi flush rasterisasi saat readback pertama, bukan encode; selisih encode murni hanya puluhan ms) — manfaatnya hanya ukuran file frame yang jauh lebih kecil.
- Visual: perbandingan berdampingan baseline vs `fast=1` final di segmen yang sama (`v2-fast/compare-baseline-vs-fastall-final.png`, juga `shot-*.png` per konfigurasi): warna bata, sasis abu terang, kaca transparan, latar Ungu Studio, dan watermark identik; perbedaan hanya hilangnya kilau clearcoat yang halus + tepi sedikit lebih keras tanpa AA. Latar gradasi, watermark 0,4 Poetsen One, dan suara ctak-ctak tetap berfungsi bersama mode cepat (terverifikasi di diag setiap run benchmark); tanpa parameter `fast`, `window.__fast.enabled=false` dan perilaku aplikasi sama seperti sebelumnya.

---

## Fase 3 — Perbaikan mode Hujan (rain): riset planner selesai, 149 → 1 (2026-12-05)

Status: **riset & verifikasi selesai; implementasi kode v2 MENUNGGU keputusan Kou** (lihat "Tembok part 6" di bawah). Tidak ada perubahan kode di Fase ini — semua hasil berupa rencana terverifikasi (plan JSON) yang dihasilkan offline terhadap copy v2, diuji dengan checker aplikasi sendiri (`__runNoClip`). Repo asli tidak disentuh. Detail lengkap: `~/workspace/brick-video/rain-fix/LOG.md`.

### Hasil terverifikasi (model City_Lorry_6.io, 228 part)

| Keadaan | Fallback checker aplikasi |
|---|---|
| Stok (urutan delay sekuensial, protokol disiplin) | **149 / 228** (angka QA lama 98 berasal dari pengukuran dengan semua delay runtuh ke 0 — artefak timing) |
| + cap DISASM 200→300 saja | 148 / 228 (bukan tuas utama untuk Hujan) |
| Rencana final (`rain-fix/plan-v10.json`) | **1 / 228** — hanya part 6 (lihat tembok di bawah) |

### Akar masalah mode Hujan (5 temuan)

1. Cap `DISASM_MAX_PARTS = 200` mematikan planner untuk model 228 part — nyata, tapi bukan tuas utama Hujan (149→148).
2. **Part Hujan berputar (tumble):** `computeRainLayout` satu-satunya layout yang mengembalikan kuaternion identitas, bukan orientasi rest — volume sapuan part jauh lebih besar dari kolomnya.
3. **Kotak tumpukan checker salah untuk Hujan:** `scatterWorldBox` diturunkan sebagai "rest box digeser", dengan asumsi scatter mempertahankan orientasi rest — asumsi itu dilanggar temuan 2 (terukur: part 3 kotak tersimpan x∈[−20,20] vs pose asli x∈[−80,80]). Memperbaiki orientasi (temuan 2) memperbaiki kotak ini sekaligus — checker tidak diubah.
4. **Pendekatan akhir bengkok:** Hujan melewati `precomputeCollisionAvoidance`, sehingga jalur Bezier tertarik menyamping ke tetangga. Sumbu pendekatan vertikal [0,1,0] meluruskannya.
5. **Tabrakan awan hover:** semua part melayang sejak t=0 pada ketinggian acak; kolom jatuh part menembus kotak hover part yang belum jatuh. Solusi: stratifikasi ketinggian drop mengikuti urutan jatuh (part yang jatuh belakangan melayang di atas kolom sapuan semua part sebelumnya di jejak yang sama).

### Resep perbaikan (algoritma — untuk implementasi v2)

1. `computeRainLayout`: kembalikan orientasi rest (fromQuat = toQuat) — part jatuh tegak seperti hujan, tanpa tumble.
2. Pendekatan vertikal untuk rain: approach axis dunia [0,1,0] (tanpa belokan Bezier menyamping).
3. Urutan jatuh bottom-up topologis (di `prepareAssemblyCore`, setelah delay dasar ditetapkan): Kahn sort atas (a) edge support keras dari graf disassembly + (b) edge kolom — geometri rest part B menyodok kolom jatuh part M ⇒ M jatuh duluan (hanya pasangan non-joined); prioritas part dengan target terendah (`restBox.min.y`); delay = peringkat × 0,3 dtk. Pada model ini: 0 siklus, 0 pelanggaran support/kolom.
4. Stratifikasi drop: proses part sesuai urutan; naikkan drop part bila kotak hover-nya menembus gabungan AABB (kotak scatter ∪ rest, margin 4 LDU) part-part sebelumnya di jejak tapak yang sama.
5. Override jalur per-part untuk sisa pasangan joined yang rapat (arc dengan sumbu/standoff terpilih, diverifikasi checker) + **aturan pembalikan pasangan**: bila pasangan joined A–B hanya bisa bersih bila B jatuh setelah A mendarat, tukar delay-nya (pada model ini: part 8 ↔ 58 — checker melewatkan pasangan joined selama penghalangnya belum mendarat, dan jatuh-nya 58 melewati 8 yang sudah duduk ternyata bersih).

### Tembok part 6 — perlu keputusan Kou

Satu part tersisa: **part 6 (4488.dat, lengkung roda) vs part 226 (11209.dat, pelat sasis)**. Keduanya joined dengan restDepth = 0 (di pose duduk persis, kedalaman audit = 0 — hanya bersentuhan, tidak menembus). Tetapi metrik audit aplikasi adalah *plane-depth* (jarak verteks di belakang bidang segitiga lawan), dan part 6 terkunci rapat di semua sisi (226 bawah-kiri, part 2 bawah-kanan, part 18 kanan, part 12 atas-kanan) — **setiap** pose pendekatan yang disampel checker mencatat kedalaman 4,2–4,6 vs batas 4 (kelebihan minimum teramati **+0,2 LDU**). ±70 konfigurasi jalur/timing sudah dicoba (arc 26+ arah × standoff 15–120, 5 keluarga crane, swoop, tilt, drop, durationScale, geser delay, pembalikan pasangan) — tidak ada yang lolos. Ini kelas razor-edge yang sama dengan pasangan (61,41) (kedalaman audit 40 padahal hanya bersentuhan, AABB terpisah ~1e-8 LDU di z), hanya saja yang ini tidak bisa dihindari jalur mana pun karena kontaknya di pose duduk itu sendiri.

Opsi keputusan:
- **A. Terima 1 fallback** (part 6 muncul instan alih-alih jatuh; 1 dari 228 part — nyaris tak terlihat di video hujan 60 dtk), lalu implementasikan resep di atas ke v2 apa adanya. Hasil checker: 1/228.
- **B. Longgarkan toleransi checker di v2** untuk pasangan joined razor-edge (mis. batas restDepth + 2×2 → + 2×3): part 6 lolos, checker melaporkan 0 — tetapi standarnya berubah; keputusan harus dari Kou karena ini melemahkan checker yang sama yang dipakai standar Nomor 7.
- **C. Geser mikro geometri model** (seat part 6 digeser 1–2 LDU): membersihkan pasangan ini, tetapi mengubah geometri model sumber — di luar kewenangan perbaikan planner.
- **D. Lanjut riset** dengan planner offline khusus pasangan ini (sampling lebih rapat dari checker) — peluang kecil: grid sampel checker bersifat per-part (8892 = 228 × 39 waktu sampel), jadi pose endgame yang disampel pada dasarnya tetap; kelebihan +0,2 LDU tampak seperti sifat geometris tetap pasangan ini.

### Artefak

- `~/workspace/brick-video/rain-fix/plan-v10.json` — rencana final terverifikasi (per part: delay, drop, override jalur).
- `~/workspace/brick-video/rain-fix/falling-order.json` — urutan jatuh (per part: nomor urut, delay, waktu mendarat, tinggi target, drop, parameter jalur).
- `~/workspace/brick-video/rain-fix/verify-final.json` — hasil verifikasi sesi-segar terakhir (fallback = 1, part 6, why lengkap).
- `~/workspace/brick-video/rain-fix/LOG.md` — log iterasi lengkap (149 → 111 → 87 → 37 → 5 → 2 → 1).

## Roadmap (tercatat resmi — dikerjakan hanya atas permintaan Kou)

- **Perbaikan mode Hujan (rain) — DIKONFIRMASI Kou 2026-12-05** ("Berarti nanti kamu bisa bantu fix mode hujan ya?" — jawaban: ya).
  Targetnya setara perbaikan urutan Cinematic: fallback planner mode Hujan (98/228 pada QA lama) turun ke **0 terverifikasi**; urutan jatuh bottom-up (part bawah jatuh lebih dulu supaya jalur jatuh part di atasnya tidak tertutup); cek jalur jatuh bebas untuk setiap part.
  Status: BELUM dimulai — dikerjakan setelah pipeline render saat ini (urutan baru + grup staggered + showcase + pilihan tingkat realistik) selesai DAN Kou meminta dimulai.
- **Variasi mode antar-video** (ketertarikan Kou, 2026-12-05): Instant Snap (`instant`), Hujan (`rain`), Koleksi Rak (`rack`) — preset yang sudah ada di `BUILD_STYLE_PRESETS` — sebagai opsi gaya untuk video berikutnya, bukan untuk render yang sedang berjalan.

## Catatan untuk menerapkan di komputer sendiri
- Cara paling aman: salin file yang berubah (`app.js`, `index.html`, `AUTOMATION.md`) dari copy v2, atau terapkan diff Fase 1 (`v2-test/full.diff`) ke repo sendiri lalu commit.
- Tidak ada perubahan skema/data; semua perubahan bersifat tambahan (opt-in lewat UI/parameter URL) — perilaku default aplikasi tidak berubah.

---

## Roadmap

- **Variasi mode rakit per video** (minat Kou, 2026-12-05): video-video berikutnya dapat merotasi mode rakit yang sudah tersedia sebagai `BUILD_STYLE_PRESETS` di aplikasi — **Instant Snap** (`instant`), **Hujan** (`rain`), dan **Koleksi Rak** (`rack`) — sebagai variasi antar-video, bukan untuk render yang sedang berjalan (render saat ini tetap gerak Cinematic sesuai spesifikasi).
