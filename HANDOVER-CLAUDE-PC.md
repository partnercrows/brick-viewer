# HANDOVER — Pengembangan brick-viewer di PC (untuk Claude)

Dokumen ini ditulis Milo (asisten Kou) pada 2026-12-16 supaya pengembangan
brick-viewer bisa dilanjutkan di PC Kou yang punya GPU. Tujuan utama Kou:
**tampilan lebih real seperti video referensi yang pernah ia kirim**
(BrickLab reel: CGI bersih, background terang, lantai glossy memantulkan
model, warna brick akurat dan jenuh), plus seri destruksi ala
Brick Technology "Destroying Lego Bridges".

Konteks penting: semua pekerjaan di bawah dilakukan di VM tanpa GPU
(Three.js di Chrome headless = SwiftShader, render CPU ±1,5 core).
Itulah sebabnya banyak kompromi kualitas. Di PC dengan GPU, sebagian
besar kompromi itu bisa dicabut — lihat bagian 5.

---

## 1. Keadaan repo & aturan main

- Repo asli Kou: `github.com/partnercrows/brick-viewer`, live di
  lego.rewang.web.id. Aplikasi statis (index/scene/editor/explorer.html),
  Three.js 0.169 via CDN/importmap, tanpa build npm.
- Semua perubahan Milo ada di copy terpisah `brick-viewer-v2/`.
  **Repo asli tidak pernah diubah/dipush.** Changelog kanonis:
  `brick-video/CHANGELOG-V2.md` (289 baris, Fase 1–5 + roadmap).
- Cara menerapkan di PC: salin file yang berubah (`app.js`, `index.html`,
  `AUTOMATION.md`, `assets/bg-senja-*.webp`) dari v2, atau terapkan diff
  Fase 1. Semua perubahan opt-in (UI/parameter URL), perilaku default
  aplikasi tidak berubah.

## 2. Perubahan & fitur baru yang SUDAH dilakukan

### Fase 1 — Target durasi, otomasi URL, manifest lazy (2026-12-05)
- Preset target durasi (Mati/30/45/60 dtk) + tampilan faktor percepatan;
  bugfix penangkapan durasi native sekali saja.
- `models/manifest.json` dimuat lazy (tidak 404 di deployment tanpa folder models).
- Parameter URL otomasi `runUrlAutomation()` (dokumentasi di `AUTOMATION.md`):
  `?model=<url>`, `&style=<smooth|fast|cinematic|stepbystep|rain|rack|instant>`,
  `&aspect=` (alias `reels`→`9:16`), `&watermark=<teks>`, `&noclip=1`,
  `&target=<detik>`, `&bg=...` (lihat bagian 4), `&record=1`.
  Progres di `window.__automation`.

### Fase 2 — Mode cepat `&fast=1` (2026-12-05)
Opt-in; tanpa parameter, aplikasi = stok. Tuas: `aa` (antialias mati,
−46% waktu frame), `mat` (MeshPhysicalMaterial→klon MeshStandardMaterial,
−29%, warna/terang identik karena IBL tetap berlaku; **MeshPhongMaterial
DITOLAK** — bata jadi hampir hitam di three r169), `freeze` (part mendarat
`matrixAutoUpdate=false`), `jpeg` (capture JPEG, netral waktu, file kecil).
Hasil: **4,1× lebih cepat**, tanpa regresi visual selain hilangnya kilau
clearcoat halus + tepi lebih keras tanpa AA. Status di `window.__fast`.

### Fase 3 — Perbaikan mode Hujan: riset planner 149 → 0 (2026-12-05/06)
Riset & verifikasi selesai (checker aplikasi sendiri, tanpa mengubah
checker/toleransi/geometri): fallback mode Hujan City Lorry 6 dari
149/228 → **0/228 terverifikasi sesi segar**. Resep 7 butir siap
diimplementasikan ke kode (detail di CHANGELOG Fase 3):
1. Rain layout kembalikan orientasi rest (tanpa tumble).
2. Sumbu pendekatan vertikal [0,1,0].
3. Urutan jatuh bottom-up topologis (support + kolom), delay peringkat×0,3 dtk.
4. Stratifikasi ketinggian drop mengikuti urutan jatuh.
5. Override jalur per-part + aturan pembalikan pasangan joined.
6. Fallback crane-geser untuk pasangan joined terkunci (koridor bersih terukur).
7. Kaskade penundaan tetangga joined (graf support mengizinkan).
**Implementasi kode resep ini BELUM dilakukan** — lihat bagian 6.

### Fase 4 — Background gambar (2026-12-13) — lihat bagian 4

### Fase 5 — Mesin gerak animasi pendek: drive + destruksi (2026-12-13)
Format baru: tanpa rakitan, model diimpor jadi, klip 10–20 dtk.
Driver eksternal (bukan perubahan app.js), poser frame-by-frame
deterministik jam virtual yang sama dengan video rakit:
- Identifikasi roda: pasangan ban+hub sepusat dari nama file LDraw
  (mis. 11209.dat + 11208.dat), as = sumbu X model, depan = z terbesar.
- Putaran roda = jarak tempuh / radius; kemudi dari kelengkungan lintasan.
- Bodi: yaw arah lintasan, pitch dari ketinggian tanah as depan/belakang,
  roll + bounce suspensi + jolt tabrakan.
- Properti in-scene (ramp/prosotan, dinding balok BoxGeometry+stud),
  destruksi diskrip deterministik + PBD push-out OBB antar-balok/truk/meja,
  diverifikasi SAT semua frame (penetrasi maks 0,12 LDU di v3).
- Prosotan playground mulus (profil smootherstep, clearance bemper
  minimum terukur 4,5 LDU) menggantikan ramp bertangga yang memotong bemper.
- Perbaikan flicker "kelip-kelip": rail kontinu satu ribbon vertex-colour
  (segmen diskret tumpang tindih 6 LDU = z-fighting), dinding balok
  bercelah + stud dipendekkan, runout diangkat +1,2 LDU dari bidang meja.
- Tier kualitas klip pendek: capture native 1080×1350, antialias ON,
  clearcoat, premium GTAO tiap frame, shadow 2048 → ±10,0 dtk/frame di CPU.

### Pipeline produksi di luar aplikasi (driver eksternal, terbukti)
- **Staging antrian kiri–kanan + swipe-in** (menggantikan ring keliling):
  part belum terpasang antre rapi kiri/kanan model, batch berikutnya
  swipe masuk mulus sebelum batch habis, tanpa pop-in, tanpa berserakan.
- **Terbang balon berkelompok**: grup 2–4 part berangkat benar-benar
  paralel, melayang lembut tidak terasa cepat, tidak satu-satu.
- **Planner + gate otoritatif**: posisi antrian × jalur × timing paralel
  diselesaikan bersama dari awal (retrofit ke rencana terkunci terbukti
  gagal); audit segar timeline render persis, BVH segitiga dua arah,
  checker tidak pernah dilonggarkan; residual graze dinamai apa adanya.
- **Aturan arah insersi**: jalur menghormati arah pasang fisik part
  (ban meluncur sepanjang as roda dari sisi yang benar).
- **Suara**: Marimba Naik (nada pentatonik naik mengikuti progres rakit,
  part terakhir nada tertinggi) + Fairy Dust sparkle di awal showcase,
  tanpa musik latar; loudnorm dua-pass −14 LUFS/TP −1.
  Alternatif ASMR terdesain per momen (whoosh terbang + pop brick asli
  mendarat + mesin/klakson di showcase) sudah dibuat untuk Granny Mobile,
  menunggu pilihan Kou.
- **Format master 4:5 (1080×1350)** satu file untuk FB/IG feed/Shorts/
  TikTok (9:16 gagal validasi feed IG 4:5–16:9); framing disusun asli 4:5,
  model di tengah dan besar ±70–80% lebar frame, antrian + watermark utuh.
- Watermark "EilBricks" Poetsen One ukuran 0,4 (minimum; default terlalu
  besar), varian gelap untuk background terang.

### Video yang sudah jadi (semua master 4:5, belum di-upload)
Rain, Cinematic (2 versi audio), Drag Minibike, City Box Truck,
Frog Cherry (debut Senja Ilustrasi + Marimba), Granny Mobile
(background referensi BrickLab), klip Turunan Tabrak Balok 15 dtk.

## 3. Spesifikasi yang dikunci Kou (jangan dilanggar)

- Durasi rakit ≤60 dtk; build ±45 dtk tidak dikompres ke ±35 dtk.
- Gerakan mulus, bukan patah-patah: render deterministik frame-by-frame;
  ffmpeg hanya merakit frame + audio, tidak mempercepat video jadi.
- Urutan rakit bottom-up seperti manusia; tidak ada part menembus part
  terpasang; arah insersi fisik dihormati.
- Showcase zoom-in mulus, model utuh dalam frame di hold terdekat.
- Background harus sekeluarga gaya dengan brick (brick kartun di depan
  foto real = terlihat seperti stiker; Kou menolaknya eksplisit).
- Model duduk di permukaan (bayangan kontak), tidak melayang.
- Setelah aksi utama selesai tidak ada putar-putar yang tidak perlu.

## 4. TIGA OPSI BACKGROUND (yang pernah dikirim ke Kou)

Kou meminta suasana baru "yang orang tidak mau skip", dibuatkan 3 gambar
alternatif vertikal, lalu berkembang jadi perbandingan 3 still framing sama:

### Opsi 1 — Senja Bokeh (foto) — DIPILIH DULU, LALU DITOLAK
Gambar AI: meja kayu hangat, cahaya jendela senja keemasan dari kiri,
lampu kota blur (bokeh) teal, permukaan meja separuh bawah.
Terpasang di v2: dropdown Pattern → "Senja Bokeh (gambar)" / `&bg=senja-bokeh`,
aset `assets/bg-senja-bokeh.webp`.
**Penolakan Kou setelah melihat still:** "agak aneh ya tidak terlihat real,
lego kita lebih terlihat seperti gambar kartun, tidak masuk ke background
real". Varian penyelamatan "Senja Foto + penyatuan" (grade hangat + grain
+ vignette + refleksi meja palsu + bayangan diperdalam) juga dibuat dan
dinilai tetap terbaca mismatch; biayanya ±1,96 dtk/frame pasca-proses +
pass mask tambahan. **Di PC dengan GPU, opsi foto ini layak dicoba lagi**
kalau render brick-nya naik kelas realistis (lihat bagian 5).

### Opsi 2 — Senja Ilustrasi — DIPILIH KOU, STANDAR SEKARANG
Redraw gaya film animasi dari komposisi yang sama (meja kayu ilustrasi,
jendela senja kiri, bokeh kota teal). Terpasang: `&bg=senja-ilustrasi`,
aset `assets/bg-senja-ilustrasi.webp`. Paling menyatu dengan brick
bergaya kartun, biaya per frame nol. Dipakai Frog Cherry + klip tabrak balok.

### Opsi 3 — Ungu Studio (gradasi) — STANDAR LAMA, CADANGAN
Gradasi studio tengah `#a894f7` → pinggir `#3a1794` (fallback Ungu Cerah
`#f8f0ff`/`#8a5cf0`). Dipakai 4 video pertama. Varian warna yang pernah
dibandingkan dalam still: Teal Gelap (`#17b8c4`/`#053b4d`, penantang
terkuat), Magenta Gelap (`#e548b0`/`#4a0e3a`, paling menghentikan jempol
tapi dominan), Oranye Senja (`#ffb347`/`#8a2b06`, watermark lemah).
Abu polos ditolak Kou sebagai membosankan.

### Mesin background gambar (Fase 4, berlaku Opsi 1 & 2)
- Quad layar-penuh clip space (ShaderMaterial, `toneMapped:false`),
  digambar pertama tanpa menulis kedalaman. Bidang 3D ditolak (pecah
  saat orbit/zoom showcase).
- UV mengikuti kamera tiap frame (`syncImageBackdrop()` dari
  `renderScene()`): titik kontak lantai di bawah target kamera
  diproyeksikan ke layar, offset UV vertikal dipilih agar titik itu
  jatuh di permukaan meja gambar (`deskV=0,40`) → model duduk di meja.
  Zoom menskala jendela UV faktor parsial 0,55 (paralaks kedalaman);
  orbit menggeser UV horizontal wrap cermin. Kompromi: sudut kamera
  ekstrem, horizon bergeser sedikit; serat kayu tidak bergeser perspektif.
- Shadow catcher tetap menggambar bayangan kontak di atas meja gambar
  (material lantai/langit disembunyikan, mesh tetap visible agar
  premium/GTAO hidup); opacity catcher 0,35→0,45 di mode ini.
- Pencahayaan dihangatkan mengikuti gambar: key keemasan `0xffd7a8`
  kiri-depan-atas (`activeLightDir`), fill dingin kebiruan, rim hangat.
- Driver dapat mengunci referensi paralaks: `window.__imageBackdrop
  .setReference()`, kesiapan tekstur `.ready`.

### Referensi tambahan: background BrickLab (Granny Mobile, 2026-12-14)
Kou mengirim reel + screenshot: gradasi lavender-putih sangat terang
(centre `#e6e1f2`, edge `#d0c9e2`), lantai glass glossy reflect 0,58
dengan refleksi model lembut + bayangan kontak, exposure 0,84, model
besar. Inilah arah "lebih real" yang Kou mau dikejar di PC.

## 5. Poin untuk Claude di PC: membuat tampilan lebih real

Urutan dampak terbesar (semua terhalang CPU di VM, terbuka di PC GPU):

1. **Cabut kompromi render**: capture native (1080×1350 atau supersample
   1,5–2× lalu downscale), antialias ON selalu, clearcoat
   MeshPhysicalMaterial di semua part, premium GTAO + shadow 2048+,
   tanpa mode `fast`. Di CPU ini 10 dtk/frame; di GPU harusnya real-time.
2. **Material plastik ABS**: roughness rendah bervariasi halus, clearcoat
   tipis, env map studio HDRI sungguhan untuk pantulan; jaga warna tetap
   akurat ke palet LDraw (ACES cenderung menaikkan lightness/menurunkan
   saturasi — verifikasi dengan swatch seperti `qa/colour-accuracy.py`
   di workspace Granny Mobile).
3. **Lantai reflektif sungguhan**: reflector planar / SSR ringan untuk
   pantulan model di lantai glossy (referensi BrickLab), bukan cermin
   palsu blur. Hati-hati z-fighting: beri jarak tegas antar permukaan
   koplanar (pelajaran flicker rail/stud di Fase 5).
4. **Depth of field halus** di showcase + **motion blur temporal**
   (subframe blend) di segmen cepat (turunan/tabrak) — di CPU ditolak
   karena +37% capture; di GPU murah.
5. **Background foto dicoba lagi** (Senja Bokeh Opsi 1) setelah brick
   naik kelas: samakan arah/intensitas/temperatur cahaya dengan foto,
   DOF background, grain + grade penyatu, refleksi model di meja.
   Uji dengan still perbandingan framing sama sebelum render penuh —
   Kou memutuskan dari still, bukan dari janji.
6. **Jalur render alternatif bila Three.js mentok**: Blender Eevee
   (GPU) untuk material/cahaya lebih kaya, atau Unity HDRP; Cycles
   path tracing hanya untuk still showcase (menit/frame tidak masuk
   akal untuk 450–1.700 frame). Di VM CPU ketiganya tidak lebih cepat;
   di PC GPU Eevee/Unity layak diuji satu klip pembanding.
7. **Fisika destruksi sungguhan** (rapier/cannon-es) menggantikan
   destruksi diskrip untuk mode jembatan runtuh berikutnya — tetap
   deterministik dengan seed tetap + langkah waktu tetap supaya
   frame-by-frame bisa diulang persis.
8. **Implementasikan resep Hujan Fase 3** ke kode (7 butir di atas)
   dan variasi mode Instant Snap / Koleksi Rak per video (roadmap Kou).

## 6. Yang BELUM bisa dilakukan / belum selesai

- Render real-time / kualitas Maximum semua frame (CPU SwiftShader;
  klip pendek premium 75 menit, video rakit Hybrid ±2–4 jam).
- Implementasi kode resep perbaikan Hujan (riset selesai, kode belum).
- Mode jembatan runtuh (seri destruksi berikutnya, menunggu penilaian
  Kou atas klip tabrak balok v3).
- Destruksi fisika sungguhan (sekarang diskrip + PBD push-out).
- Background foto yang menyatu (ditolak Kou di kualitas render sekarang).
- DOF + motion blur temporal (ditolak di CPU karena biaya capture).
- Upload terjadwal FB/IG/TikTok via Tebar (baru YouTube terhubung;
  akun lain belum dihubungkan Kou).
- Keputusan GPU cloud menggantung: Modal $30/bln kredit tapi GPU wajib
  metode pembayaran terdaftar (tanpa hard cap); alternatif Kaggle uji
  tanpa kartu; atau tetap CPU. Paket uji: `brick-video/modal-gpu-test-pack.md`.
- Pilihan audio Granny Mobile (SFX terdesain vs Marimba Naik) dan
  pilihan audio Cinematic (ctak vs ctak+musik) menunggu Kou.

## 7. Angka acuan render (CPU SwiftShader, untuk pembanding di PC)

| Tier | Resolusi capture | dtk/frame | Catatan |
|---|---|---|---|
| fast=1 build | 720×1280, AA off, Standard | ±0,55–1,5 | profil produksi rakit |
| Medium build | 720×900–1280, VSM 1024, env+ACES | ±1,5–9,4 | tergantung beban VM |
| Maximum showcase | native, GTAO premium | ±4,6–12,0 | showcase saja |
| Klip pendek premium v3 | native 1080×1350, AA on, clearcoat, GTAO | ±10,0 | 450 frame ≈ 75 menit |

Target di PC GPU: semua tier di atas real-time (≥30 fps) sehingga
capture frame-by-frame tinggal soal encode.

## 8. File yang perlu disalin ke PC

- `brick-viewer-v2/` utuh (app.js, index.html, AUTOMATION.md,
  assets/bg-senja-bokeh.webp, assets/bg-senja-ilustrasi.webp)
- `brick-video/CHANGELOG-V2.md` (dokumen ini merangkumnya, aslinya lebih detail)
- `brick-video/bg-senja/` (still perbandingan A/B/C + script)
- `brick-video/ramp-crash-sample/` (mesin gerak + destruksi + QA)
- `brick-video/granny-mobile/` (background BrickLab + colour-accuracy.py)
- `brick-video/sound-alternatives/` (spesifikasi Marimba Naik + demo SFX)
- Model `.io` dari Kou (City_Lorry_6, drag_minibike, City_Box_Truck,
  Frog_Cherry, Granny_Mobile)

---

## 9. Update 2026-12-17 — gaya Instant Snap & Hujan, jalur Blender

### Referensi baru dari Kou
- Reel Brick Blueprint (truk derek, ±10,9 dtk, 9:16): ternyata video
  generatif AI meniru CGI (geometri morphing, stud rusak) — tekniknya
  montase potongan bidikan, tiap potongan angle kamera berbeda, bagian
  model muncul sebagai bongkahan. Kou suka format potongannya.
- Reel Allnew Brickleaks (Lightning McQueen 77255): CGI sungguhan bersih
  background putih, part melayang masuk berurutan — kemungkinan Blender
  (dugaan dari ciri visual). Kou mau gaya Hujan seperti ini: urutan
  bawah ke atas, lebih dari 1 pcs dirakit sekaligus (grup paralel).

### Sample Instant Snap Easy Chair — SELESAI 2026-12-17
- Model Easy_Chair (24 part, kursi merah) → 12 potongan snap bottom-up,
  hard cut, tahan 0,7–0,9 dtk, TANPA animasi terbang.
- Tiap potongan angle kamera berbeda (azimuth −62°…+58°, elevasi
  16–36°, ada close-up); showcase akhir orbit mulus 2,5 dtk.
- Background studio terang resep BrickLab (lavender-putih, lantai
  glossy reflect 0,58), render native-premium semua still
  (1080×1350, AA on, clearcoat, GTAO, shadow 2048), ±8 dtk/still.
- Suara pilihan Kou: ctak-ctak stok aplikasi tiap potongan + Fairy
  Dust showcase, tanpa musik. Loudness terukur −17,36 LUFS (klik
  jarang tidak bisa mencapai −14 tanpa menghancurkan klik).
- File: `brick-video/easy-chair-4x5.mp4` (11,43 dtk, 4:5),
  produksi di `brick-video/easy-chair/`. Belum di-upload.
- Pelajaran: watermark lantai keluar frame saat orbit showcase
  mendekat; potongan pertama (kaki saja) terasa kosong di atas frame.
- Keuntungan format: belasan still saja → kualitas foto maksimum
  terjangkau di CPU, jalan keluar dari keterbatasan GPU.

### Antrean berikutnya
1. Pisang (Banana_1_1) gaya Hujan: bawah→atas, grup 2–4 part jatuh
   paralel tegak tanpa tumble, resep Fase 3, studio terang,
   ctak-ctak + Fairy Dust, master 4:5.
2. Foto pembanding Blender vs aplikasi (model sama): Blender ada di
   VM tapi CPU-only (Cycles menit/foto, Eevee software berat);
   Instant Snap belasan still membuat jalur Blender Cycles
   terjangkau untuk format potongan. Logika rakit tetap dari
   aplikasi/planner kita, Blender hanya kamera/render.
   Sebelumnya cek skills.sh untuk skill Blender/LEGO (saran Kou).
3. SFX tambahan bila dibutuhkan: cari di Pixabay (aturan Kou),
   jangan sintetis.

---

## 10. Update 2026-12-20 — masalah yang sedang dihadapi

Dikerjakan di PC Kou (GPU NVIDIA lewat OptiX; README Blender menyebut GTX 1650 4 GB — model GPU tidak diverifikasi di sesi ini).
Semua angka di bawah diukur pada SATU model (City Lorry 6 atau truk 10156) dan bisa berbeda pada model lain.

### 10.0 Hasil yang diinginkan Kou dan estimasi waktunya (untuk agen berikutnya)

- **Yang diinginkan:** video rakit City Lorry 6 dengan tampilan Blender seperti `out/lorry-final/sample-purple-f560.png`: lantai ungu studio glossy yang memantulkan model, blur latar (DOF),
  model besar dan rapat di frame, lampu oranye bening berkilau (kaca: transmisi), tepi brick membulat. Bukan tampilan viewer web, dan bukan EEVEE.
- **Waktu render besar, dan Kou tidak bisa menunggu 5–6 jam di sesi interaktif.** Jalankan di latar/semalam atau di mesin GPU yang lebih kuat (belum diukur), dan jangan menyalakan dua proses Blender sekaligus.
- **Estimasi** = detik per frame hasil ukur (Cycles, `--palette purple --dof --frame final --margin 0.7`, 8 sampel, `--transbounces 4 --bounces 6`) dikali jumlah frame. Belum ada render penuh yang dijalankan.

| Resolusi | detik/frame (diukur) | `lorry-fast` 440 frame (18,3 dtk) | `lorry-final` 1004 frame (42 dtk) |
|---|---|---|---|
| 720x900 | ±5,4 | ±40 menit | ±1,5 jam |
| 900x1125 | ±8,5 | ±62 menit | ±2,4 jam |
| 1080x1350 | ±11 | ±81 menit | ±3,1 jam |

  Tambahkan margin ±25% untuk lonjakan yang pernah terlihat (satu frame 25 detik, frame pertama 105 detik). Pada sampel lebih tinggi lebih lama: README Blender menyebut ±20 detik per frame di 1080x1350 pada 16 sampel
  (kira-kira 5,6 jam untuk 1004 frame), dan sampel 48 (kualitas still referensi) belum diukur per frame.
- **Perintah (jalur `--out` HARUS absolut):**
  1. `node scripts/export-blender.mjs "City Lorry 6.io" out/lorry-fast --fps 24 --layout queue --style smooth --batch 8 --speed 1.5` (±2,5 menit; `out/lorry-fast` sudah ada di PC ini)
  2. `& "C:\Program Files\Blender Foundation\Blender 4.2\blender.exe" -b -P scripts/blender/render_assembly.py -- --scene out/lorry-fast --out C:/2026/AI/brick/out/lorry-fast/png --res 720x900 --samples 8 --transbounces 4 --bounces 6 --palette purple --dof --frame final --margin 0.7`
  3. `ffmpeg -framerate 24 -i out/lorry-fast/png/frame_%05d.png -c:v libx264 -pix_fmt yuv420p -crf 14 lorry-fast.mp4` (±1 menit; suara lewat `scripts/blender/make_audio.py`, belum dijalankan untuk `lorry-fast`)

### 10.1 Tembus antar keping — keadaan terukur

- **Alat ukur sempat salah (tiga bug, sudah diperbaiki).** (a) Mode turntable memutar model saat audit sehingga kotak keping yang bergerak dan kotak penghalang berada di bingkai berbeda
  (`__debugPoseAt` sekarang memanggil `resetTurntable()`); (b) `landTimeAbs` dihitung sebelum jeda kamera menggeser jadwal, jadi keping yang masih terbang dianggap sudah mendarat;
  (c) callback `bvhcast` dipanggil untuk setiap pasangan segitiga di daun yang kotaknya beririsan, bukan hanya yang berpotongan, sehingga pasangan "razor-edge" terbaca dalam
  (sampai 999.640 LDU). Sekarang hanya pasangan yang berpotongan sungguhan yang dihitung (`?rawTriPairs=1` mengembalikan metrik lama). **Angka audit sebelum perbaikan ini tidak sebanding.**
- **Default aplikasi sekarang:** `Urutan bebas tembus` dan `Jamin tanpa tembus` MATI (keduanya lambat; Kou tidak mau menunggu). Yang selalu aktif adalah urutan "ringan": tiap keping dipasang
  sesudah keping yang menyentuhnya, lampu/klip sesudah keping terdekatnya, dan semua tetap tersambung ke tanah (0,13 detik untuk 112 keping).
- **City Lorry 6 (228 keping), layout antrean:** default 315 kejadian menembus pada 33 keping (maks 64 LDU). Perencana penuh dengan batas dinaikkan (`--disasmMax 400`): 121 kejadian pada 13 keping,
  tetapi audit 267 detik berbanding 94 detik. Dengan `Jamin tanpa tembus`: 135 dari 228 keping (59%) muncul di tempat dan masih ada 25 kejadian. Batas perencana `DISASM_MAX_PARTS = 200`
  membuat model 228 keping tidak mendapat perencana secara default.
- **Mode Hujan, City Lorry 6:** default 723 kejadian; dengan `Jamin tanpa tembus` 105 dari 228 fallback dan 0 kejadian. Sudah dipasang: orientasi rest, sumbu pendekatan vertikal, keping tersembunyi
  bukan penghalang, dan `rainFallOrder` (urutan jatuh bawah ke atas). **Dampak `rainFallOrder` belum terukur** (audit Hujan tidak selesai). Langkah 4–5 resep Muse belum dipasang.
- Alat uji: `node scripts/audit.mjs --models lorry6 --layouts queue --disasm 0 --noClip 0` (butuh `City Lorry 6.io` di root repo; berkas itu tidak ada di git).

### 10.2 Render Blender — kecepatan

- Waktu per frame (Cycles, `--palette purple --dof --frame final --margin 0.7`, 8 sampel, `--transbounces 4 --bounces 6`): 720x900 ±5,4 detik, 900x1125 ±8,5 detik, 1080x1350 ±11 detik.
  Sebagian besar waktu adalah bagian tetap per frame (kemungkinan denoise), jadi menurunkan sampel hampir tidak menolong; resolusi berpengaruh.
- `lorry-final` (1004 frame, 42 detik) ±1,5 jam di 720x900. `out/lorry-fast` (ekspor `--fps 24 --layout queue --style smooth --batch 8 --speed 1.5`): 440 frame, 18,3 detik, ±40 menit di 720x900. **Belum dirender.**
- EEVEE 0,6 detik per frame tetapi tampilan tidak layak (kaca kabin cokelat pekat, tanpa pantulan lantai glossy, tanpa blur latar): ditolak. Data persisten Cycles tidak membantu.
- **Perangkap:** `--out` relatif membuat Blender menulis ke `C:\out\...` (akar drive C:). Selalu pakai jalur absolut.
- Tampilan yang disetujui Kou: `out/lorry-final/sample-purple-f560.png` (frame 560, `--samples 48`; `out/` diabaikan git, jadi hanya ada di PC). Tampilan viewer web (`Preset Ungu Glossy`) ditolak ("belum real");
  jalur video untuk tampilan itu adalah Blender.

### 10.3 Belum dikerjakan / menunggu keputusan

- Render `out/lorry-fast` + encode MP4 + audio (`make_audio.py`).
- `export-blender.mjs` tidak meneruskan `disasm`/`noClip` (default sekarang mati), jadi ekspor bisa lebih banyak menembus; usulan opsi `--clean`. `make-video.mjs` belum meneruskan `--frame` dan `--margin`.
- Muse Fase 3 langkah 3–5 dan keputusan "tembok part 6" (opsi A/B/C/D di `docs/CHANGELOG-V2.md`) menunggu Kou.
- Folder `models/` dihapus dari repo oleh Kou (commit `48d2c4f`, 5 Des). Model uji lama (Norton, Mailman, Harley, truk 3661, EP9) tidak ada lagi di disk; hanya `City Lorry 6.io` di root repo (tidak di git).
- Skill Blender pihak ketiga (EL4CTEO/blender-skills, digitalsamba/claude-code-video-toolkit) belum dipasang atau dibaca; tidak ada yang terlihat menjanjikan percepatan untuk kasus ini.
