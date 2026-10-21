# Brief untuk Desainer UI/UX: Kota Brick

Dokumen ini bisa langsung diberikan ke desainer. Rancangan awal (titik mulai, bukan hasil akhir) ada di artifact
**"Kota Brick - Rancangan UI Game"** (7 layar: Sambutan, Bangun, Atur kendaraan, Main, Menu jeda, Rekam 9:16, Sistem visual).
Rancangan interaksinya ada di `docs/GAME_UI_DESIGN.md` (bagian 7: rencana ringkas R1-R6).

## 1. Produk dalam satu paragraf
Kota Brick adalah aplikasi web untuk menyusun kota dari model LEGO (.mpd/.ldr/.io), menyetir kendaraannya dengan
keyboard atau membuatnya berjalan sendiri lewat jalur, lalu **merekam video pendek (9:16) atau panjang (16:9)** dengan
suara kendaraan. Penggunanya pembuat konten LEGO, bukan insinyur. Rasanya harus seperti *game simulator yang santai*,
bukan alat studio 3D.

## 2. Masalah yang diselesaikan desain
- Layar pertama kosong dan tidak memberi tahu langkah berikutnya.
- Antarmuka sekarang berupa toolbar penuh tombol dan panel istilah teknis (LDU, pivot, AO).
- Mengatur arah depan mobil membingungkan; salah arah membuat kamera dan roda berbelok keliru.
- Saat menyetir hanya ada teks, tanpa speedometer, pemilih kendaraan, atau menu jeda.

## 3. Struktur yang sudah diputuskan (jangan diubah tanpa diskusi)
- **Dua mode:** *Bangun* dan *Main*. Merekam adalah aksi di dalam Main, bukan mode ketiga.
- Toolbar objek **mengambang dekat objek terpilih**; panel kanan hanya muncul untuk objek terpilih.
- HUD Main berada di **tepi layar**, bukan di tengah, dan **hilang otomatis saat merekam**.
- **Wizard "Atur kendaraan"**: klik hidung mobil, klik roda, tes jalan.
- Menu jeda di Esc: Lanjutkan, Kembali ke Bangun, Kembali dan simpan posisi, Ulang, Pengaturan.

## 4. Batasan yang harus dipatuhi
1. **UI menumpuk di atas dunia 3D** yang latarnya berubah: langit siang, senja, malam, atau studio ungu. Panel perlu
   semi-transparan dengan kontras terjamin; teks tidak boleh langsung di atas dunia.
2. Harus berfungsi di **16:9** (layar penuh) dan terlihat baik saat bingkai **9:16** aktif.
3. Kontras teks minimal **4,5:1**; status tidak hanya dibedakan lewat warna; target klik minimal **44 px**.
4. Implementasi **HTML/CSS biasa tanpa framework**; ikon sebagai **SVG**.
5. Bahasa antarmuka **Bahasa Indonesia**, kalimat pendek dan sehari-hari (hindari istilah teknis).
6. Sebagian besar waktu pengguna melihat dunia 3D: antarmuka sebaiknya "mundur" ke tepi dan tidak berisik.

## 5. Yang diminta dari desainer
| Hasil | Keterangan |
|---|---|
| Arah visual | Pilih nuansa: *mainan LEGO yang cerah* atau *simulator yang tenang*. Beri 2 opsi singkat dan satu rekomendasi |
| Token | Palet (permukaan, teks, aksen, sukses, bahaya, rekam, terpilih), skala huruf, radius, jarak, bayangan |
| Komponen | Tombol (utama, sekunder, bahaya, ikon), chip/status, keycap petunjuk tombol, panel dan bagian yang bisa dilipat, kartu kendaraan, kontrol bingkai, slider dan pilihan |
| Ikon | ±30 ikon konsisten (daftar awal ada di artifact, layar "Sistem visual") |
| Layar | Sambutan, Bangun, Atur kendaraan (3 langkah), Main, Menu jeda, Rekam 9:16, Pengaturan; mode terang jika dianggap perlu |
| Motion | Aturan singkat: transisi mode, munculnya toolbar mengambang, hitung mundur rekam (durasi dan easing) |

## 6. Palet awal (usulan saya, boleh diganti)
Grafit `#14161A`, permukaan `#1D2026`, teks `#ECEFF4`, teks redup `#A8B0BD`, aksen kuning `#FFC83D` (aksi utama),
hijau `#3DD68C` (Mainkan/sukses), biru `#4C9AFF` (terpilih), merah `#C92A20` (rekam/bahaya). Huruf: Rubik untuk antarmuka,
Chakra Petch untuk angka kecepatan dan timer.

## 7. Bahan pendukung
- Artifact rancangan awal (7 layar), dibuat sebagai titik mulai diskusi.
- Aplikasi saat ini bisa dicoba di `scene.html` (jalankan `node scripts/serve.mjs`, buka `http://localhost:8080/scene.html`).
- Alur uji yang disarankan: "taruh satu mobil, setir, rekam 10 detik" dengan 3-5 orang non-teknis.

## 8. Cara kerja sama
Tahap 1 desainer menyerahkan token dan 3 layar utama (Bangun, Main, Menu jeda) untuk ditinjau; setelah disetujui,
sisanya. Perubahan struktur interaksi dibahas dulu dengan pengembang agar tidak mengubah alur kerja yang sudah diuji.
