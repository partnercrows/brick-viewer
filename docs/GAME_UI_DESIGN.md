# Rancangan Antarmuka "Terasa Game" untuk Kota Brick (scene.html)

Status: **USULAN, menunggu persetujuan**. Belum ada kode yang diubah.
Latar belakang: antarmuka sekarang berbentuk *alat studio* (toolbar penuh tombol, panel properti, kotak
centang, istilah teknis seperti LDU/pivot/AO). Pengguna ingin interaksi dan navigasi yang lebih seperti
**game simulator** dan ramah pengguna. Dokumen ini merancangnya; implementasi dikerjakan per tahap
setelah disetujui, sama seperti rancangan sebelumnya.

---

## 1. Masalah yang dirasakan sekarang

| Gejala | Penyebab di UI sekarang |
|---|---|
| Terasa seperti editor/studio | Semua fitur ada di satu header + dua panel samping; tidak ada "mode" yang jelas |
| Sulit tahu harus mulai dari mana | Layar kosong dengan daftar teks; bantuan tersembunyi di tombol kecil |
| Play "tidak berbuat apa-apa" | Play tanpa kendaraan hanya menulis pesan kecil (sudah ditambal dengan toast) |
| Mengatur arah depan membingungkan | Dropdown "+X/-X/+Z/-Z" tanpa petunjuk visual yang bisa diklik |
| Navigasi kamera Edit bergaya 3D editor | Orbit dengan klik kiri; tidak ada WASD, tidak ada zoom ke kursor |
| HUD Play berupa teks | Kecepatan hanya angka; tidak ada speedometer, peta mini, atau pemilih kendaraan |
| Esc langsung keluar dari Play | Tidak ada menu jeda seperti di game |
| Banyak istilah teknis | LDU, pivot, snap, AO, depth, "Presisi kedalaman" |

## 2. Prinsip

1. **Tiga mode besar** dengan tampilan sendiri-sendiri: **Bangun**, **Jalan**, **Sutradara** (rekam). Pengguna
   selalu tahu sedang berada di mana.
2. **Objek di dunia dulu, panel belakangan.** Aksi utama (pindah, putar, duplikat, hapus) muncul sebagai
   toolbar mengambang di dekat objek terpilih, bukan di toolbar atas.
3. **Petunjuk tombol selalu terlihat** seperti game (bar kecil di bawah), bukan di dalam dialog.
4. **Wizard untuk hal rumit** (arah depan, roda, jalur): langkah bertahap dengan petunjuk visual.
5. **Bahasa sehari-hari:** "Depan mobil", "Roda yang berbelok", "Kualitas grafis: Rendah/Sedang/Tinggi".
6. **Nyaman dengan keyboard, mouse, dan gamepad.**

## 3. Struktur tampilan

```
┌────────────────────────────────────────────────────────────────────────┐
│ [≡]  Kota Brick      ( BANGUN | JALAN | SUTRADARA )        [?] [⚙] [💾] │  <- bar atas tipis, satu baris
├──────────┬───────────────────────────────────────────────┬─────────────┤
│ KATALOG  │                                               │  OBJEK      │
│ ┌──┐┌──┐ │                                               │  Taxi       │
│ │  ││  │ │            DUNIA 3D                           │  [Kendaraan]│
│ └──┘└──┘ │          ┌──────────────┐ <- toolbar          │  Warna ●●●●  │
│ Mobil    │          │⇄ ⟳ ⧉ 🗑  🎨  │    mengambang       │  Suara ▸    │
│ Gedung   │          └──────────────┘    di atas objek    │  Jalur ▸    │
│ Pohon    │                                               │             │
├──────────┴───────────────────────────────────────────────┴─────────────┤
│ [WASD] geser kamera  [Q/E] putar  [Roda] zoom  [Klik] pilih  [G] grid  │  <- bar petunjuk tombol
└────────────────────────────────────────────────────────────────────────┘
```

### 3.1 Mode BANGUN (menyusun kota)
- **Katalog model** di kiri: kisi gambar kecil (thumbnail) dengan kategori (Mobil, Gedung, Jalan, Dekorasi,
  Model saya). **Seret dari katalog ke dunia** untuk menaruh; model muncul menempel kursor dan menempel ke
  tanah dengan grid. Tombol "Tambah dari berkas" untuk .mpd/.ldr/.io milik sendiri.
- **Toolbar mengambang** di atas objek terpilih: Pindah, Putar, Skala, Duplikat, Hapus, Warna, "Jadikan
  kendaraan". Pintasan tetap ada (G/R/S/Ctrl+D/Delete), tapi tidak wajib dihafal.
- **Kamera ala game pembangun kota:** WASD/panah menggeser, Q/E memutar, roda mouse zoom ke arah kursor,
  klik tengah atau klik kanan + seret untuk orbit, Spasi/F fokus objek, Home lihat semua. Tepi layar scroll
  opsional.
- **Peta mini** kecil di pojok (tampak atas): titik untuk kendaraan, kamera, dan jalur; klik untuk loncat.
- **Panel Objek** di kanan hanya tampil bila ada yang dipilih, berisi bagian yang bisa dilipat dengan bahasa
  sederhana. Angka teknis (koordinat, pivot) dipindah ke "Lanjutan".
- **Kondisi kosong yang ramah:** layar sambutan dengan tombol "Mulai dengan kota contoh" dan "Tambah model
  pertama", bukan daftar kosong.

### 3.2 Wizard "Atur kendaraan" (menggantikan dropdown Depan dan kotak roda)
1. **Klik bagian depan mobil** di layar (mobil menyala, ada panah besar mengikuti kursor). Arah Depan
   ditentukan dari klik itu. Tidak ada lagi +X/-X.
2. Roda terdeteksi tampil sebagai lingkaran berwarna dengan label "Depan"/"Belakang". Klik roda untuk
   mengganti: Depan (belok) / Belakang / Bukan roda.
3. **Tes**: mobil bergerak maju-mundur sendiri beberapa detik di tempat, roda berputar dan berbelok,
   kamera mengikuti dari belakang agar terlihat jelas apakah sudah benar. Tombol "Sudah benar" / "Balik arah".
4. Selesai: tersimpan, dan panel menampilkan ringkasan ("Depan: kiri-atas, 4 roda, 2 berbelok").

### 3.3 Mode JALAN (bermain)
Satu layar penuh, tanpa panel. Tampilan:
```
┌──────────────────────────────────────────────────────────────┐
│ ▣ Peta mini                              Taxi ▾  [📷 TPS ▾]  │
│                                                              │
│                  (dunia 3D, kamera mengejar)                 │
│                                                              │
│  [1][2][3] kendaraan                         ╭─────╮          │
│  (kartu kecil bergambar)                     │ 42  │ km/jam   │
│                                              ╰─────╯ speedo  │
│ [W A S D] jalan  [Spasi] rem  [Shift] ngebut  [H] klakson  [C] kamera  [Esc] jeda │
└──────────────────────────────────────────────────────────────┘
```
- **Speedometer** bergaya game (busur dan angka), indikator rem/ngebut, ikon suara.
- **Pemilih kendaraan** di bawah-kiri: kartu bergambar; angka 1-9 atau klik. Kendaraan berjalur diberi ikon.
- **Pemilih kamera** (TPS, Bumper, Kokpit, Orbit, Bebas, kamera tetap) sebagai ikon di pojok; C tetap berfungsi.
- **Menu jeda (Esc)** seperti game: *Lanjut*, *Kembali ke Bangun*, *Kembali & simpan posisi*, *Pengaturan*.
  Bukan langsung keluar.
- **Petunjuk tombol** tipis di bawah; bisa disembunyikan; hilang otomatis setelah beberapa detik gerak.
- **Mouse look** dengan klik kanan tahan (opsional pointer lock), kamera kembali ke belakang mobil otomatis.
- **Gamepad:** stik kiri setir, pemicu gas/rem, tombol ganti kamera/kendaraan.

### 3.4 Mode SUTRADARA (rekam video)
- Bingkai 9:16 atau 16:9 selalu tampil dengan **garis aturan sepertiga** dan penanda area aman.
- Tombol **Rekam** besar, penghitung waktu, hitung mundur. HUD game disembunyikan otomatis.
- **Kamera tetap** dikelola sebagai "adegan": daftar kartu, simpan sudut pandang saat ini, urutan putar.
- (Fase lanjutan) **Rekam gerakan**: menyetir sendiri sambil merekam jalur, lalu jalur itu dipakai
  kendaraan lain (ghost run). Ini juga cara paling natural membuat jalur: *"setir saja, jalurnya terekam"*.

### 3.5 Pengaturan (laci satu tempat)
- Kualitas grafis: **Rendah / Sedang / Tinggi** (mengatur bayangan, AO, kerapatan piksel, jarak pandang).
  Opsi lanjutan tetap ada di bawahnya, termasuk "Presisi kedalaman".
- Suara: volume utama, mesin, klakson, bisu.
- Kontrol: daftar tombol (dapat diganti), sensitivitas mouse, dukungan gamepad.
- Tampilan latar (tema langit/studio) dipindah ke sini.

### 3.6 Onboarding dan bantuan
- Sambutan pertama: 3 kartu ("Susun kota", "Setir atau buat jalur", "Rekam videomu") dengan tombol langsung ke
  aksinya.
- **Tip kontekstual** muncul sekali di tempatnya ("Klik kendaraan lalu tekan Jalan").
- Tombol **?** membuka daftar pintasan per mode, dan tombol "Ulangi panduan".

## 4. Peta interaksi (ringkas)

| Aksi | Bangun | Jalan | Sutradara |
|---|---|---|---|
| Gerak kamera | WASD/panah, Q/E, roda zoom, klik kanan orbit | Kamera mengejar; seret = lihat | Sama dengan Jalan |
| Pilih objek | Klik, toolbar mengambang | Tab / 1-9 / klik kartu | - |
| Menaruh objek | Seret dari katalog | - | - |
| Kendaraan | Wizard Atur kendaraan | WASD, gamepad | Menyetir untuk merekam |
| Jeda | - | Esc (menu jeda) | Esc |
| Rekam | - | R | Tombol Rekam besar |

## 5. Rencana tahapan (usulan)

| Tahap | Isi | Hasil |
|---|---|---|
| **U1** | Kerangka tiga mode (Bangun/Jalan/Sutradara), bar atas baru, bar petunjuk tombol, kondisi kosong + sambutan | Pengguna paham alur |
| **U2** | HUD Jalan ala game: speedometer, kartu kendaraan, ikon kamera, menu jeda | Terasa game saat menyetir |
| **U3** | Navigasi Bangun ala game: WASD, zoom ke kursor, toolbar mengambang, peta mini | Menyusun kota nyaman |
| **U4** | Wizard Atur kendaraan (klik depan, klik roda, tes) | Tidak ada lagi salah arah depan |
| **U5** | Katalog bergambar + seret ke dunia (butuh thumbnail model) | Menambah objek cepat |
| **U6** | Pengaturan terpadu (preset kualitas), gamepad | Nyaman di berbagai komputer |
| **U7** | Mode Sutradara penuh, rekam jalur dengan menyetir (ghost run) | Pembuatan video lebih mudah |

Setiap tahap tidak mengubah format file scene (tetap kompatibel) dan diakhiri uji dengan input nyata.

## 6. Yang perlu diputuskan

1. **Urutan prioritas.** Saran saya U1 lalu U2 (perubahan paling terasa), lalu U4 (menghilangkan masalah arah depan).
2. **Satuan tampilan.** Ganti LDU dengan "stud" atau "meter" di seluruh UI? Saran: stud untuk membangun,
   km/jam di speedometer (1 stud = skala yang disepakati).
3. **Thumbnail katalog (U5).** Dibuat otomatis dengan merender tiap model sekali (butuh beberapa detik per
   model dan disimpan), atau cukup nama tanpa gambar dulu?
4. **Gamepad** masuk sekarang (U6) atau nanti?
5. **Gaya visual UI.** Tetap gelap-netral seperti sekarang, atau bertema lebih "mainan" (warna cerah, tombol
   bulat besar seperti game anak/simulator kota)?
6. Apakah "Bangun / Jalan / Sutradara" nama yang cocok, atau ada istilah lain yang lebih natural?

---

## 7. Evaluasi sebagai pengembang game senior (ditambahkan setelah ditinjau ulang)

**Arah sudah benar, tetapi cakupannya terlalu besar dan perlu disederhanakan.**

Yang sudah bagus dan dipertahankan: pemisahan mode, toolbar dekat objek, HUD game saat menyetir, menu jeda di Esc,
petunjuk tombol yang selalu terlihat, wizard untuk pengaturan arah depan, dan layar sambutan yang ramah.

Yang saya kurangi atau tunda, dengan alasan:

| Usulan awal | Penilaian | Keputusan |
|---|---|---|
| Tiga mode (Bangun / Jalan / Sutradara) | **Rekam bukan mode, melainkan aksi.** Mode ketiga menambah satu konsep yang harus dipelajari tanpa nilai baru | **Dua mode:** Bangun dan Main. Rekam = tombol besar + pilihan bingkai di Main (garis sepertiga muncul saat bingkai aktif) |
| Katalog bergambar + seret ke dunia | Butuh thumbnail otomatis, pekerjaan terbesar, manfaat kecil karena model bawaan hanya ±100 | **Tunda.** Cukup pencarian + daftar bernama; seret-lepas berkas tetap ada |
| Peta mini | Berguna hanya di kota besar; menambah render dan layout | **Tunda** sampai ada kota yang benar-benar besar |
| Gamepad | Pembuat video umumnya memakai keyboard | **Tunda** |
| Pointer lock, scroll tepi layar, rebind tombol | Fitur "terasa pro" tetapi jarang dipakai | **Tunda** |
| Mode Sutradara penuh dan timeline | Belum ada kebutuhan nyata | **Tunda**; rekam jalur dengan menyetir (ghost run) tetap prioritas karena ia jalan paling natural membuat jalur |

Yang justru perlu **dinaikkan** karena paling sering membuat pengguna tersandung (terbukti dari pemakaian nyata):
1. **Wizard arah depan** (klik hidung mobil): salah arah depan menyebabkan kamera dari depan dan roda belok salah.
2. **Play tanpa kendaraan / tanpa petunjuk:** layar harus selalu menjelaskan langkah berikutnya.
3. **Menyederhanakan panel kanan:** tampilkan hanya yang relevan untuk objek terpilih; sembunyikan istilah teknis.

### Rencana ringkas (v2) menggantikan tahap U1-U7 di atas
| Tahap | Isi |
|---|---|
| **R1 (SELESAI 2026-10-21)** | Dua mode (Bangun/Main), bar atas tipis, bar petunjuk tombol, layar sambutan + "Mulai dengan kota contoh" |
| **R2 (SELESAI 2026-10-21)** | HUD Main: speedometer sederhana, kartu kendaraan, ikon kamera, menu jeda (Esc), tombol Rekam besar |
| **R3 (SELESAI 2026-10-21)** | Wizard "Atur kendaraan" (klik depan, klik roda, tes jalan) |
| **R4** (SELESAI) | Navigasi Bangun ala game (WASD, Q/E, zoom ke kursor) + toolbar mengambang |
| **R5** (SELESAI) | Preset kualitas grafis (Rendah/Sedang/Tinggi) di panel Pengaturan dan menu jeda |
| **R6** (SELESAI) | Rekam jalur dengan menyetir (tombol J di Main) |

### Soal warna dan tampilan visual: perlu desainer UI/UX
Struktur interaksi (urutan layar, apa yang ada di mana, kapan muncul) bisa saya putuskan dengan tegas. **Identitas visual**
(palet warna, gaya tombol, tipografi, set ikon, nuansa "mainan LEGO" vs "simulator serius") adalah keahlian desainer UI,
dan hasilnya jauh lebih baik bila dikerjakan orang yang melakukannya sehari-hari. Saran saya:

1. Selesaikan **R1-R3 lebih dulu** dengan gaya netral. Desainer butuh tata letak yang sudah stabil.
2. Lalu minta **satu putaran desain visual** dari desainer UI/UX. Bahan brief untuk desainer:
   - Konteks: antarmuka *menumpuk di atas dunia 3D* (latar berubah-ubah: langit terang, malam, studio ungu), jadi panel perlu
     semi-transparan dengan kontras terjamin; HUD harus hilang otomatis saat merekam.
   - Wajib bekerja di layar 16:9 dan di bingkai 9:16.
   - Hasil yang diminta: token warna (aksen, bahaya, sukses, permukaan), skala tipografi, ukuran tombol (nyaman dengan
     mouse dan layar sentuh), set ikon (±30), tiga layar contoh (Bangun, Main, Menu jeda), mode terang/gelap bila perlu.
   - Batasan teknis: HTML/CSS biasa (tanpa framework), ikon sebagai SVG.
3. Sementara itu, saya akan memegang aturan **fungsional** (bukan selera): kontras teks minimal 4,5:1, status (terpilih,
   aktif, bahaya) tidak hanya dibedakan warna tetapi juga bentuk/ikon, dan tidak ada panel hitam pekat di atas dunia 3D.

### Validasi sebelum membangun lebih jauh
Uji cepat dengan 3-5 orang non-teknis (cukup 15 menit masing-masing): "taruh satu mobil, setir, rekam 10 detik". Catat di mana
mereka berhenti atau bertanya. Hasilnya menentukan urutan R1-R6 lebih baik daripada tebakan.
