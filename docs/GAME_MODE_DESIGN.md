# Rancangan Mode Game "Kota Brick" (scene.html)

Status: **DISEPAKATI (rev. 10)**. Fase 1-8 SELESAI (scene.html, scene.js, scene/ldraw.js, vehicle.js, drive.js, collision.js, cameraRig.js, path.js, vehicleAudio.js, recorder.js, look.js); tinggal review akhir.
Tujuan: merakit kota dari beberapa file MPD di satu lembar kerja, menggerakkan kendaraannya (otomatis atau WASD), lalu merekamnya menjadi video pendek.

---

## 1. Ruang Lingkup

### Termasuk (v1)
- Halaman baru `scene.html` + `scene.js`, terpisah dari `index.html`/`app.js` dan `editor.html`/`editor.js`.
- Impor banyak MPD/LDR/IO ke satu scene; tiap file menjadi satu **actor**.
- Edit tata letak: pilih, pindah, putar, skala (opsional), ganti warna actor, duplikat, hapus.
- Edit brick di dalam actor (warna, posisi) memakai modul editor yang ada.
- Pengaturan per actor: titik pivot, arah depan, penanda roda, tipe suara.
- Mode **Edit** dan mode **Play**.
- Gerak otomatis (jalur waypoint) dan kontrol WASD per kendaraan.
- Kamera: TPS (seperti GTA), bumper/kokpit, bebas (orbit/fly), dan kamera tetap yang bisa disimpan.
- Collision "tidak bisa tembus" (blok sederhana, tanpa efek hancur, tanpa fisika).
- Suara kendaraan berbasis tipe (truk, mobil, motor, dll).
- Rekam video (WebM) dengan suara kendaraan ikut masuk.
- Simpan/muat scene (JSON).

### Tidak termasuk (v1)
- Fisika sungguhan (gravitasi dinamis, pantulan, kerusakan, efek tabrakan).
- Musik dan narasi (diedit di luar oleh pengguna).
- Multiplayer, AI lalu lintas, lampu lalu lintas.
- Timeline keyframe penuh (lihat §12, fase lanjutan).

---

## 2. Yang Sudah Ada dan Dipakai Ulang

| Kebutuhan | Sumber yang ada | Catatan |
|---|---|---|
| Parser/serializer MPD, grup, transform | `mpd.js` (`parseDocument`, `mergeDocumentAsGroup`, `composeRef`, `rotateRefsAbout`, `snapshotDocument`/`restoreDocument` untuk undo) | Dipakai langsung |
| Baca .mpd/.ldr/.io (Studio) | `io.js` (`readModelText`) | Dipakai langsung |
| Render LDraw | `LDrawLoader` dari three.js 0.169 (importmap di `index.html`) | Sama |
| Deteksi roda, roda berputar, roda depan berbelok, arah depan manual | `app.js` ~baris 10389–10760 (`collectDriveWheels`, `groupConcentricWheels`, `setDriveMode`, `stepDrive`) | **Harus diekstrak** ke modul bersama (§11) |
| Rekam video | `app.js` ~baris 7024–7140 (`MediaRecorder` + `canvas.captureStream()`) | Diekstrak/diadaptasi |
| Decal | `decals.js` | Dipakai bila ada |
| Katalog part | `data/partsCatalog.json`, `data/partBounds.json` | Dipakai oleh editor brick |

> Catatan: logika drive di `app.js` mengasumsikan **satu** model di scene. Di game kita perlu satu instance logika per actor. Karena itu logika tersebut perlu dipisahkan menjadi modul yang tidak bergantung pada variabel global `app.js`.

---

## 3. Konsep Inti

```
Scene
 ├─ Actor "Truk"      (grup brick + transform + behavior + audio)
 ├─ Actor "Mobil 1"
 ├─ Actor "Gedung A"  (static)
 └─ Camera rig
```

### Actor
Satu unit di scene. Isinya:

| Properti | Keterangan |
|---|---|
| `id`, `name` | Identitas |
| `source` | File MPD asal (disimpan di JSON scene, atau di-embed) |
| `transform` | posisi (x,y,z), yaw, skala; actor berada di tanah (y mengikuti dasar model) |
| `kind` | `static` (gedung/pohon/jalan) atau `vehicle` |
| `pivot` | titik tumpu rotasi (default: tengah alas model) |
| `forward` | arah depan: `+X`, `-X`, `+Z`, `-Z` (atau auto) |
| `wheels` | hasil deteksi + koreksi manual (daftar brick roda, sumbu putar, steer atau tidak) |
| `behavior` | `none` / `path` / `wasd` (lihat §6–7) |
| `audio` | tipe suara + parameter (§9) |
| `collider` | kotak pembatas (otomatis dari AABB, bisa diperkecil) |
| `bricks` | dokumen MPD hasil edit (warna/posisi brick) |

---

## 4. Mode Edit

Pengalaman diusahakan sama dengan editor sekarang.

- **Tambah actor**: tombol "Tambah model" memilih file MPD; juga drag-drop. Diletakkan di tengah pandangan kamera, jatuh ke tanah.
- **Seleksi**: klik actor. Gizmo pindah/putar/skala (translate default; snap grid opsional, mis. 1 stud / 20 LDU).
- **Edit brick**: klik dua kali actor atau tombol "Edit brick" untuk masuk ke mode editor dalam actor (warna, pindah, tambah/hapus brick). Keluar dengan Esc. Undo/redo memakai `snapshotDocument`.
- **Ganti warna**: satu warna untuk seluruh actor, atau per brick saat masuk edit brick.
- **Atur kendaraan** (panel "Setup Kendaraan", lihat §5).
- **Atur jalur** (lihat §6).
- **Atur kamera tetap** (lihat §8).
- **Lantai/kota**: tanah datar dengan grid; plat jalan dan trotoar cukup berupa actor `static` dari MPD biasa.
- **Simpan/muat scene** (§10).

---

## 5. Setup Kendaraan

Dilakukan sekali per actor, hasilnya disimpan di scene JSON.

1. **Arah depan**: tombol `Depan: Auto | +X | -X | +Z | -Z`. Preview berupa panah di atas actor. (Logika sudah ada: `driveForward` di app.js.) Bagian ini yang menentukan **belok kiri/kanan** dan **roda mana yang berbelok**.
2. **Roda**: deteksi otomatis (bulat dan konsentris). Hasilnya ditampilkan sebagai highlight; pengguna bisa:
   - menambah/mengurangi roda (klik brick),
   - menandai roda "depan/steer" atau "belakang".
3. **Pivot**: default titik tengah antara roda belakang (cara kerja mobil sungguhan), bisa digeser.
4. **Tipe suara** (§9) dan **skala kecepatan**.
5. **Tes cepat**: tombol "Coba jalan" menjalankan WASD sebentar di tempat.

Ukuran model sangat beragam (truk vs. mobil kecil). Kecepatan dinyatakan dalam **stud/detik** (1 stud = 20 LDU), dan nilai default dihitung dari panjang model.

---

## 6. Gerak Otomatis (Waypoint)

Pengguna menggambar jalur di tanah:

- Mode "Jalur": klik di tanah untuk menambah titik; seret titik untuk memindah; klik titik lalu Delete untuk hapus.
- Garis jalur ditampilkan saat mode Edit, disembunyikan saat Play/rekam (bisa diaktifkan).
- Parameter jalur per actor:
  - `speed` (stud/s), `loop` / `pingpong` / `once`,
  - `startDelay` (detik), supaya kendaraan tidak berangkat bersamaan,
  - `turnRadius` — belokan dihaluskan (lengkung Catmull-Rom atau busur) agar mobil berbelok wajar, bukan berputar di tempat,
  - `wait` per titik (berhenti di lampu/halte), opsional.
- Selama bergerak: yaw mengikuti arah jalur, **roda berputar sesuai jarak tempuh**, roda depan berbelok sesuai kelengkungan.
- Actor `static` juga bisa memiliki behavior sederhana: `spin` (mis. kincir) atau `bob`. Opsional, fase lanjutan.

---

## 7. Kontrol WASD (Mode Play)

- Satu actor kendaraan dipilih sebagai **Player**. Pergantian: klik actor, atau tombol `Tab` (berikutnya), `1–9` (urutan pilihan).
- Aktor lain yang punya jalur tetap berjalan otomatis; actor non-player tanpa jalur diam.
- Kontrol:

| Tombol | Aksi |
|---|---|
| `W` / `S` | maju / mundur (akselerasi halus, bukan langsung maksimal) |
| `A` / `D` | belok kiri / kanan (belok berlaku saat bergerak, sudut roda depan terlihat) |
| `Shift` | boost / ngebut |
| `Space` | rem (bukan lompat; lompat tidak diperlukan di kota) |
| `C` | ganti kamera |
| `R` | mulai/berhenti rekam |
| `Esc` | kembali ke Edit |

- Model gerak: **kinematik sederhana** — kecepatan dan yaw dihitung langsung, gerak mobil memakai model sepeda (kecepatan memengaruhi radius belok), tidak ada simulasi fisika. Tanah selalu rata di v1 (y konstan).
- Jika player memiliki jalur, WASD menggantikan jalur selama dipegang (jalur otomatis berhenti untuk actor tersebut; tombol `P` melanjutkan jalur).

---

## 8. Kamera

Ini poin utama untuk gaya video seperti GTA.

### 8.1 Mode kamera

| Mode | Perilaku |
|---|---|
| **TPS (default saat mengemudi)** | Kamera mengejar kendaraan dari belakang-atas. Kendaraan terlihat penuh. |
| **Dekat/Bumper** | Kamera rendah di depan atau di kap; kendaraan sebagian terlihat. |
| **Kokpit** | Kamera di titik pengemudi (offset dari pivot), kendaraan tidak digambar atau hanya bagian dalam. Butuh titik "mata" (di-set manual atau default di tengah, sepertiga ke depan). |
| **Orbit bebas** | Seperti viewer sekarang; mengorbit pada actor yang dipilih atau titik bebas. |
| **Kamera tetap (CCTV)** | Posisi dan arah tersimpan di scene; bisa melacak actor tertentu (`lookAt`). Beberapa kamera, pindah dengan angka. |
| **Fly** | Terbang bebas WASD+mouse untuk meninjau kota. |

### 8.2 Perilaku TPS (rinci)
- Posisi target: `offset = (0, tinggi, -jarak)` di ruang lokal kendaraan, diputar mengikuti yaw.
- **Smoothing**: posisi dengan lerp berbasis damping (frame-rate independent), yaw dengan slerp yang sedikit tertinggal agar terasa dinamis saat belok.
- **FOV dinamis**: naik sedikit saat kecepatan tinggi.
- **Mouse look**: tahan klik kanan / mouse bergerak (pointer lock opsional) memutar kamera mengelilingi mobil; lepas lalu kamera kembali ke belakang mobil setelah jeda singkat.
- **Roda scroll** mengubah jarak.
- **Anti tembus**: kamera tidak boleh masuk ke dalam bangunan. Pada v1 cukup raycast dari kendaraan ke posisi kamera dan majukan kamera ke titik kena terdekat; jika tidak sempat, kamera naik sedikit.
- Parameter jarak/tinggi default diturunkan dari ukuran kendaraan, bisa diatur per actor.

### 8.3 Aturan umum
- Saat pindah player, kamera berpindah dengan transisi halus (0,4–0,8 detik), bukan melompat — terutama penting untuk video.
- Saat merekam, kamera aktif adalah kamera yang direkam.

---

## 9. Suara Kendaraan

Audio musik/narasi dilakukan di luar. Di dalam game hanya suara kendaraan.

- Memakai **Web Audio API** (`AudioContext`).
- **Aset suara di-upload per actor lewat UI, tidak perlu menaruh file di folder.** Di panel "Suara" tiap kendaraan ada slot:

| Slot | Fungsi | Wajib |
|---|---|---|
| Idle | Mesin menyala, diam | Tidak (jika kosong, memakai Mesin pada gas minimum) |
| Mesin (loop) | Loop utama; pitch dan volume mengikuti kecepatan | **Ya** |
| Klakson | Dipicu tombol `H` | Tidak |
| Rem | Decit pendek saat rem keras | Tidak |

  Tiap slot: tombol **Upload** (atau drag-drop file mp3/wav/ogg), tombol **Putar** untuk uji dengar, **Hapus**, dan pengatur volume + rentang pitch.
- **Satu suara dipakai banyak kendaraan**: ada **Pustaka Suara** di scene. File di-upload sekali ke pustaka (mis. "Mesin truk diesel"), lalu actor memilihnya dari dropdown. Jadi 3 truk cukup satu upload.
- Penyimpanan: file suara ikut **di-embed ke dalam file scene** (base64) sehingga satu file `.scene.json` mandiri. Salinan kerja juga disimpan di IndexedDB browser agar upload tidak hilang saat halaman dimuat ulang. Ukuran file suara ditampilkan; peringatan jika total lebih dari ±20 MB.
- Opsional (bukan keharusan): folder `audio/vehicles/` dibaca sebagai pustaka bawaan untuk pengguna yang lebih suka menaruh file langsung.
- Jika slot Mesin kosong, kendaraan memakai suara sintetis (osilator) sebagai placeholder sehingga fitur tetap bisa diuji sebelum sampel tersedia.
- Tipe awal (`truck`, `car`, `motorcycle`, `bus`, `none`) hanya menjadi **preset parameter** (rentang pitch, respons gas), bukan lagi penentu file suara.
- Parameter dinamis per frame:
  - `playbackRate` (pitch) naik sesuai kecepatan (rentang tipe, mis. truk 0,7–1,3),
  - `gain` naik sesuai gas; idle saat diam,
  - klakson (`H`), rem (suara decit pendek saat rem keras), opsional.
- **Spasial**: `PannerNode` mengikuti posisi actor; `AudioListener` mengikuti kamera. Dengan begitu kendaraan lain yang lewat terdengar mendekat dan menjauh. Redaman jarak diatur agar tidak sunyi total di kota luas.
- Hanya beberapa actor terdekat yang bersuara (batas mis. 8 suara) untuk menjaga performa.
- **Rekaman**: keluaran audio dihubungkan ke `MediaStreamDestination`, digabung dengan `captureStream()` canvas. Hasil video mengandung suara kendaraan; musik/narasi kemudian ditambah di luar.
- Perhatian browser: audio baru boleh mulai setelah ada interaksi pengguna (tombol Play cukup).

---

## 10. Format Scene (JSON)

Scene disimpan sebagai file `.scene.json` (bukan satu MPD raksasa).

```jsonc
{
  "version": 1,
  "name": "Kota Contoh",
  "ground": { "size": 4000 },
  "sources": { "s1": "0 FILE ... (teks MPD)" },
  "actors": [
    {
      "id": "a1",
      "name": "Truk",
      "kind": "vehicle",
      "source": "s1",   // kunci ke objek "sources" di akar; actor duplikat berbagi satu sumber
      "transform": { "x": 0, "z": 0, "yaw": 90, "scale": 1 },
      "pivot": { "x": -13.8, "z": -216.9 },   // koordinat model; pusat alas = 0,0
      "vehicle": { "forward": "auto", "cfg": [{ "idx": 12, "steer": true }, { "idx": 13, "steer": false }] },
      "edits": { "5": { "color": "#00aa00", "dy": 20 }, "7": { "hidden": true } },
      "behavior": {
        "type": "path",
        "speed": 20, "mode": "loop", "startDelay": 0,
        "points": [[0,0],[400,0],[400,300]]
      },
      "audio": { "preset": "truck", "engine": "snd1", "horn": "snd2", "volume": 1, "pitch": [0.7, 1.3] },
      "collider": { "w": 80, "l": 160, "h": 70 }
    }
  ],
  "cameras": [
    { "name": "Perempatan", "pos": [200,120,200], "target": "a1", "fov": 50 }
  ],
  "player": "a1",
  "sounds": { "snd1": { "name": "Mesin truk diesel", "mime": "audio/mpeg", "data": "<base64>" } },
  "settings": { "snap": 20, "showPaths": true, "aspect": "16:9" }
}
```

Keputusan yang perlu dipastikan: **embed vs referensi**. Referensi (path) membuat file kecil tetapi putus bila file dipindah; embed membuat file besar tetapi mandiri. Usulan: default **embed**, dengan opsi "referensi" untuk model dari folder `models/`.

---

### Catatan implementasi Fase 2
- **Nomor keping** (`idx`): urutan penelusuran tetap atas node bertipe `Part`/`Unofficial_Part` hasil LDrawLoader. Stabil setelah clone dan muat ulang, jadi edit brick disimpan sebagai lapisan di atas MPD asli (`edits`), bukan menulis ulang teks MPD.
- Edit keping: warna, geser (dx/dy/dz, ruang model), sembunyi. Roda ditandai per keping (`vehicle.cfg`).
- Deteksi roda otomatis: katalog part kategori `wheel`, bulat (roundness ≤ 0,15), dasarnya dekat tanah (menyaring roda cadangan dan setir), pelek+ban seporos digabung. Poros dibaca dari bentuk; arah putar disesuaikan supaya roda menggelinding searah depan.
- Pivot bawaan: tengah poros belakang. Mengganti arah depan mengatur ulang pivot.

## 11. Arsitektur Kode

```
scene.html              Halaman + UI
scene.js                Orkestrasi: state scene, loop, mode Edit/Play
scene/
  actor.js              Model actor, muat MPD → Object3D, transform, bounding box
  editMode.js           Seleksi, gizmo, snap, undo/redo
  brickEdit.js          Adaptor ke modul edit brick (editor.js) dalam satu actor
  vehicle.js            Setup kendaraan: arah depan, roda, pivot (DIEKSTRAK dari app.js)
  drive.js              Kontrol WASD kinematik (DIEKSTRAK + digeneralisasi dari app.js)
  path.js               Waypoint, kurva, interpolasi, roda berputar mengikuti jarak
  cameraRig.js          TPS, bumper, kokpit, orbit, fixed, fly + transisi
  collision.js          Collider kotak, blok tembus (§13)
  vehicleAudio.js       Web Audio per kendaraan
  recorder.js           MediaRecorder: video + audio
  sceneIO.js            Simpan/muat JSON
```

Modul bersama dengan viewer/editor yang ada (`mpd.js`, `io.js`, `decals.js`) tetap tidak diubah sebanyak mungkin.

### Ekstraksi dari app.js
`app.js` ~11 ribu baris dan bergantung pada banyak variabel global. Aturan:
- **Jangan** mengimpor `app.js` dari `scene.js`.
- Salin logika yang diperlukan ke modul baru lalu refactor menjadi fungsi murni yang menerima objek model/actor sebagai argumen. Viewer lama tidak diubah di tahap awal (risiko regresi rendah); bila nanti stabil, viewer bisa dialihkan memakai modul baru.

### Loop
- `requestAnimationFrame`, `dt` dibatasi (maks 1/20 detik) agar stabil bila tab melambat.
- Urutan per frame: input → behavior (path/WASD) → collision → transform actor → roda → audio → kamera → render.
- Render memakai renderer three.js yang sama gayanya dengan viewer (cahaya, bayangan, tone mapping); GTAO bisa dimatikan di mode Play agar FPS terjaga (opsi kualitas).

### Performa
- Setiap actor dimuat satu kali; gandakan dengan `clone` yang berbagi geometri (instancing untuk duplikat).
- Actor `static` dapat digabung menjadi mesh per material (merge) untuk mengurangi draw call, kecuali sedang diedit.
- Bayangan: hanya cahaya terarah dengan shadow camera mengikuti player.
- Target: 60 FPS dengan ~10 kendaraan dan beberapa puluh bangunan di PC biasa; ukuran model UCS besar (ribuan brick) perlu diwaspadai — sediakan tombol "Sederhanakan" (merge) per actor.

---

## 12. Rekam Video

- Tombol Rec / `R`. Memakai `canvas.captureStream(fps)` + `MediaRecorder`, codec dipilih otomatis (VP9/VP8 WebM; MP4 bila didukung).
- Audio: stream dari Web Audio (§9) digabung ke stream video.
- Rasio video dipilih per proyek: **16:9 untuk video panjang (long), 9:16 untuk short**. Pilihan disimpan di scene (`settings.aspect`) dan viewport menampilkan bingkai batas sesuai rasio, sehingga komposisi kamera sama persis dengan hasil rekaman. Opsi: resolusi (1080p/720p; 1080×1920 untuk 9:16), fps (30/60), bitrate. Untuk 9:16, pratinjau diberi bingkai batas.
- Sembunyikan UI saat merekam (opsional) dan tampilkan indikator kecil di luar area rekam.
- Unduh otomatis saat berhenti.
- **Rekaman terjadwal**: "Mulai rekam setelah hitung mundur 3 detik".
- Kualitas penting: `preserveDrawingBuffer` sudah dipakai di viewer untuk alasan serupa.

### Fase lanjutan: Timeline
Bukan v1, tetapi dirancang agar tidak terhalang:
- Aksi dengan waktu (kendaraan X mulai pada t=2s, kamera berpindah pada t=5s).
- Rekam "ghost run": gerakan WASD yang dimainkan bisa direkam sebagai jalur, lalu diputar ulang sebagai gerak otomatis. Ini jauh lebih natural untuk membuat adegan mengemudi.

---

## 13. Collision ("tidak bisa tembus")

Sesuai keputusan: **tanpa efek tabrakan, tanpa hancur — hanya tidak tembus.**

- Setiap actor memiliki collider berupa **kotak berorientasi (OBB)** di bidang tanah (2D: lebar × panjang, ikut yaw). Tinggi diabaikan di v1.
- Tipe:
  - `solid` (gedung, pohon, kendaraan): tidak bisa ditembus,
  - `ghost` (jalan, rambu rendah, dekorasi): tembus.
- Saat actor bergerak (WASD atau jalur):
  1. hitung posisi baru,
  2. uji tumpang tindih OBB dengan actor `solid` lain,
  3. jika tumpang tindih, **geser menyusuri tepi** (sliding): komponen gerak yang menembus dibuang, komponen sejajar tepi dipertahankan; kecepatan dikurangi/dihentikan pada komponen yang menabrak.
- Kendaraan berjalur yang menabrak apa pun berhenti sampai jalan terbuka (atau opsi `ghost-while-pathing` agar jalur tidak macet).
- Collider default diambil dari AABB model; bisa disesuaikan kecil/besar di panel. Collider tidak akurat untuk bentuk L atau jembatan — pada v1 diterima; fase lanjut: beberapa kotak per actor.
- Optimasi: grid uniform spasial agar uji hanya terhadap tetangga.

---

## 14. Antarmuka (sketsa)

```
┌──────────────────────────────────────────────────────────────┐
│ [Edit] [Play]   [+Model] [Jalur] [Kamera]   [Simpan][Muat]   │
├───────────┬──────────────────────────────────────┬───────────┤
│ Actors    │                                      │ Properti  │
│  ▸ Truk   │              Viewport                │  Transform│
│  ▸ Mobil1 │                                      │  Kendaraan│
│  ▸ Gedung │                                      │  Jalur    │
│           │                                      │  Suara    │
│           │                                      │  Warna    │
├───────────┴──────────────────────────────────────┴───────────┤
│ Kamera: [TPS ▾]   Player: [Truk ▾]   ● Rec  [1080p ▾][30fps▾] │
└──────────────────────────────────────────────────────────────┘
```

Mode Play: panel menyusut ke HUD minimal (kecepatan, nama kamera, indikator rec, bantuan tombol yang bisa disembunyikan).

---

## 15. Risiko dan Pertanyaan Terbuka

| Isu | Risiko | Mitigasi / Keputusan yang dibutuhkan |
|---|---|---|
| Ekstraksi logika drive dari `app.js` yang besar | Sedang | Salin dulu ke modul baru, jangan menyentuh viewer |
| Deteksi roda gagal di model tertentu | Sedang | Panel koreksi manual (§5) |
| Performa banyak model UCS besar | Tinggi | Instancing, merge static, tombol sederhanakan, kualitas rendah saat Play |
| Collider kotak kurang akurat | Rendah | Diterima di v1 |
| Audio dibatasi autoplay browser | Rendah | Mulai setelah klik Play |
| Sumber aset suara (lisensi) | Rendah | Pengguna menyediakan sampel lewat upload; placeholder sintetis bila kosong |
| Ukuran file scene bila embed | Rendah | Opsi referensi path |
| Format rekaman WebM tidak langsung dibuka editor tertentu | Rendah | Beri catatan konversi (ffmpeg) atau MP4 bila didukung |

### Keputusan yang sudah disepakati
1. **Rasio video**: 16:9 untuk video panjang, 9:16 untuk short; dipilih per proyek.
2. **Aset suara**: di-upload lewat UI per actor (dengan pustaka suara bersama); tidak wajib memakai folder. Suara sintetis sebagai placeholder.
3. **Ghost run**: masuk **fase 2** (setelah v1).
4. **Kendaraan non-roda** (pesawat, perahu): **tidak ditangani**.
5. **Collision**: hanya tidak tembus, tanpa efek tabrakan/hancur.
6. **Musik dan narasi**: di luar aplikasi.
7. **Halaman baru** (`scene.html`), terpisah dari viewer dan editor.

### Masih terbuka (bisa diputuskan saat fase terkait)
- Satuan kecepatan & skala dunia: 1 stud = 1 "meter" visual cukup, atau kota perlu diperkecil? (diputuskan saat Fase 3)
- Embed vs path untuk MPD di file scene (usulan: embed; Fase 1).

---

## 16. Rencana Tahapan

| Fase | Isi | Hasil yang bisa dicoba |
|---|---|---|
| **0** | Persetujuan rancangan ini | selesai |
| **1 (SELESAI)** | `scene.html` kosong, muat banyak MPD sebagai actor, pilih/pindah/putar, ganti warna, grid, simpan/muat JSON | Menyusun kota |
| **2 (SELESAI)** | Edit brick dalam actor; setup kendaraan (arah depan, roda, pivot, tes roda) | Kendaraan siap jalan |
| **3 (SELESAI)** | Mode Play, WASD per kendaraan, roda berputar/berbelok, collision | Menyetir di kota |
| **4 (SELESAI)** | Kamera: TPS, bumper, kokpit, orbit, fixed, fly, anti tembus | Terasa seperti game |
| **5 (SELESAI)** | Jalur waypoint & gerak otomatis | Kota hidup |
| **6 (SELESAI)** | Suara kendaraan, spasial, upload + pustaka suara | Ada suara |
| **7 (SELESAI)** | Rekam video + audio, preset 9:16 / 16:9 | Short video jadi |
| **8 (SELESAI)** | Pemolesan: performa, UI, bantuan, tutorial; **tampilan ala viewer** (tema latar gradasi, tanah, bayangan/AO, bingkai 9:16) | Siap pakai |
| **Lanjut** | Timeline keyframe, ghost run, collider multi-kotak, behavior statis | — |

Setiap fase ditutup dengan pengujian manual di browser dan satu commit tersendiri.

---

## 17. Kriteria Selesai (v1)

- Dapat menggabungkan ≥ 5 model MPD berbeda di satu scene dan menyimpannya.
- Setiap kendaraan dapat disetel arah depannya dan rodanya berputar benar (maju dan mundur), roda depan berbelok saat belok.
- Satu kendaraan dapat dikendalikan WASD dengan kamera TPS yang halus; kendaraan tidak menembus bangunan.
- Minimal dua kendaraan lain bergerak otomatis lewat jalur secara bersamaan.
- Tiap kendaraan bersuara sesuai tipe, terdengar spasial.
- Rasio 16:9 dan 9:16 dapat dipilih dan hasil rekaman sesuai bingkai viewport.
- Video 30 detik berisi gambar dan suara kendaraan dapat direkam dan diunduh.

---

## Perubahan setelah fase 8 (2026-10-21)

Rancangan di atas berhenti di fase 8. Hal-hal berikut ditambahkan sesudahnya; rinciannya ada di `docs/GAME_UI_DESIGN.md` (rencana R1-R6) dan `docs/CATATAN_REVIEW_AKHIR.md` (hasil uji dan risiko).

- **Antarmuka dua mode** (Bangun/Main), HUD speedometer, menu jeda, wizard "Atur kendaraan", toolbar mengambang, navigasi WASD/Q/E dengan zoom ke kursor (R1-R4).
- **Kualitas grafis**: preset Rendah/Sedang/Tinggi/Otomatis, panel performa (F3) dengan waktu CPU/GPU (R5 dan lanjutan).
- **Rekam jalur dengan menyetir** (tombol "Rekam jalur" / J di Main), dipasang saat kembali ke Bangun (R6). Jalur punya waktu tunggu per titik, kesabaran saat terhalang, dan kecepatan dari rata-rata setiran.
- **Performa Bangun**: bayangan dihitung hanya bila ada perubahan dan actor yang tidak dipilih digabung per bahan (LOD Bangun).
- **Sensitivitas kamera** (WASD, mouse, zoom) dengan seretan mouse yang dihaluskan; layar tunggu "Please wait..." yang memblokir seluruh halaman saat memuat.
- **Pustaka suara** disimpan di IndexedDB; titik mata kokpit per kendaraan.
- **Keputusan skala dunia (diputuskan 2026-10-21, ikut kebiasaan game)**: tidak ada konversi fisik 1 stud = n meter. Kecepatan jelajah kendaraan (0,7 x panjangnya per detik) ditampilkan sebagai kecepatan jelajah umum jenisnya: mobil 60, truk 50, bus 45, motor 70 km/jam; gas penuh/ngebut otomatis menunjukkan angka lebih tinggi. Dengan begitu model kecil dan besar sama-sama terbaca wajar. Kecepatan gerak sebenarnya tidak berubah.
