---
name: project-scene-final-review-notes
description: Daftar catatan/PR-risiko dari tiap fase scene.html yang harus ditinjau bersama pengguna di review terakhir
metadata:
  node_type: memory
  type: project
  originSessionId: dab76a89-2562-42df-afcd-0a97d3f24e13
  modified: 2026-10-20T14:15:26.763Z
---

Pengguna minta catatan ini disimpan untuk **review terakhir** setelah semua fase selesai (diminta 2026-10-20). Tambahkan butir baru tiap fase; jangan hapus sebelum ditinjau. Konteks: [[project-game-mode-scene]].

**Belum diverifikasi / risiko**
- Semua kode scene (scene.html, scene.js, scene/*.js, sw.js) BELUM di-commit.
- Klik mouse memilih keping (Edit brick), gizmo drag, dan pintasan keyboard hanya diuji lewat pemanggilan fungsi/event sintetis, bukan input nyata.
- Deteksi roda hanya terbukti di VW Camper Van (10220). Moon Buggy (1180-1) dan Truck (10156-1) belum dicoba.
- Model bawaan "1788 Treasure Chest" gagal dimuat: merujuk 3334H.DAT yang tidak ada di library (404). Masalah model, bukan scene; scene hanya menampilkan pesan gagal.
- Decal/label (`!EIL_DECAL`) belum ditampilkan di scene.
- Ganti warna actor menimpa semua material termasuk kaca; warna per keping ada lewat Edit brick.
- Edit brick disimpan sebagai lapisan (`edits`, kunci nomor keping), TIDAK menulis ulang MPD; hasilnya tidak terbaca di editor/viewer lain.
- File scene meng-embed teks MPD (±1-2 MB untuk 2-3 model); model UCS besar akan besar.
- Menghapus actor tidak membuang geometri/material dari GPU (disimpan di graveyard untuk undo; belum ada dispose).
- Deteksi roda: setir dan roda cadangan disaring lewat aturan "dasar roda dekat tanah" (ambang radius*0,6); bisa salah di model lain, koreksi manual lewat Edit brick.
- Mengganti arah depan mengatur ulang pivot ke poros belakang (pivot kustom hilang).
- Skala dunia/kecepatan (1 stud = 1 meter visual?) masih keputusan terbuka.

**Fase 3 (mode Play, WASD, collision) - selesai 2026-10-20**
- Mode Play diuji lewat `stepPlay()` dengan tombol sintetis (set `keys`), BUKAN keyboard nyata; handler `playKey` belum dicoba dengan input asli.
- Keluar dari Play mengembalikan tata letak SEBELUM Play (posisi akhir kendaraan tidak disimpan). Putuskan: perlu tombol "simpan posisi akhir"?
- Kecepatan jelajah = 0,7 x panjang kendaraan per detik (Camper ±26 stud/s), dipilih dari perhitungan, belum dirasakan langsung; +/- mengubah pengali 0,25-3.
- Tabrakan: kotak OBB dari ukuran model awal (tidak ikut edit brick), pengecil tetap 0,92 (tidak bisa diatur di UI), model tinggi < 40 LDU otomatis tembus; kotak L (mis. Cafe Corner) kurang pas. Opsi per actor: Otomatis/Padat/Tembus. Kotak tabrakan bisa ditampilkan dengan B saat Play.
- Terbukti numerik: maju, belok kiri (+X saat depan +Z), rem, berhenti tepat di muka penghalang, restore setelah Play.
- Hanya kendaraan pemain yang bergerak; kendaraan lain diam sampai Fase 5 (jalur).
- Kamera Play hanya TPS pengejar sederhana + zoom roda mouse; ragam kamera di Fase 4. Matahari/bayangan ikut kendaraan.
- Batas dunia di +-1950 LDU (kotak tanah 4000).

**Fase 4 (kamera) - selesai 2026-10-20**, plus uji menyeluruh Fase 1-4 dengan input nyata (agent-browser: klik, drag, keydown/keyup, upload file).
- Mode kamera: TPS, bumper, kokpit, orbit, terbang bebas (WASD+QE, Shift x3, drag mouse, roda = kecepatan), dan kamera tetap yang disimpan di scene (tombol "+ Simpan sudut pandang", opsi "ikuti" kendaraan). Tombol C maju, Shift+C mundur. Transisi halus 0,7 dtk antar mode/kendaraan. Anti-tembus bangunan untuk TPS/orbit (potong garis ke kotak tabrakan). Mouse look + recenter otomatis di TPS.
- Bug yang ditemukan lewat uji dan sudah diperbaiki: anti-tembus kamera menempelkan kamera ke kendaraan (pos.copy(focus) menimpa arah lerp).
- LULUS dengan input nyata: upload file model, pilih model bawaan, klik pilih actor, gizmo drag (snap 20) + undo, pintasan G/R/S/Ctrl+D/Delete/Ctrl+Z/Ctrl+Y/Esc, jenis Kendaraan, arah depan, tes roda, Edit brick (klik keping, PageUp/Arrow geser, Delete sembunyi, tandai roda), Play (W/A/D/Space ditahan lewat keydown), Tab/1-9 ganti kendaraan, C ganti kamera, drag mouse look, B kotak tabrakan, Esc kembali, rasio 16:9/9:16 + bingkai, snap, panel properti (X/Putar/Skala/Nama/Tabrakan), muat scene dari file (edits, cameras, pivot, collide, aspect semua kembali), daftar kamera (simpan/lihat/hapus), pesan saat tak ada kendaraan.
- TIDAK bisa diuji / catatan alat: tombol Simpan (unduh blob) dibatalkan oleh agent-browser, jadi file scene uji dibuat lewat Node dengan format yang sama; roda mouse sungguhan lewat agent-browser tidak memicu event wheel (handler terbukti dengan WheelEvent sintetis); drag-drop file ke layar belum dicoba.
- Kokpit: kamera di dalam kabin menembus model (tampak langit-langit dan setir); belum ada pengaturan titik "mata" per kendaraan; sudut pandang bisa terasa aneh pada model tertentu.
- Arah depan "otomatis" memakai sumbu terpanjang AABB: salah untuk model yang tidak sejajar sumbu (LEGO Truck 10156-1 mendeteksi 6 roda dengan posisi aneh dan 4 berbelok) dan setengah kali salah ujung (Beetle 10252 dipilih +X tanpa jaminan itu hidungnya). Koreksi manual lewat pilihan Depan; perlu dipikirkan deteksi yang lebih baik.
- Moon Buggy (4 roda, 2 belok) dan Beetle (4 roda, 2 belok) terdeteksi wajar.
- Ctrl+Z diabaikan saat fokus masih di kolom input (disengaja: undo teks), jadi setelah mengetik di panel tekan Esc/klik viewport dulu.
- HUD Play tidak bisa disembunyikan (masih tampil saat rekam); perlu untuk Fase 7.

**Garis tepi (diminta 2026-10-20 setelah Fase 4)**
- Garis tepi hitam LDraw (LineSegments) sekarang MATI secara bawaan di scene, seperti viewer. Kotak centang "Garis tepi" di header menyalakannya; tersimpan di `settings.edges` file scene. Tidak perlu menunggu Fase 5.
- Diuji: 2.806 garis tersembunyi saat mati, nyala saat dicentang, duplikat mengikuti status. Belum dibandingkan berdampingan dengan viewer untuk kemiripan warna/bayangan.

**Permintaan pengguna: tampilan seperti viewer di scene (diminta 2026-10-20, saat Fase 5)**
- Pengguna menunjukkan tampilan viewer (latar gradasi ungu, lantai licin dengan bayangan lembut, plastik mengilap, bingkai/rekam "Reels 9:16") dan bertanya apakah bisa di mode scene. Jawab: bisa. Rencana: panel "Tampilan" di scene.html dengan tema latar (gradasi radial seperti viewer: studio ungu, siang, senja), warna tanah, kualitas (AO/GTAO, bayangan), dan tombol rekam 9:16/16:9 (itu Fase 7). Kode acuan: app.js (skySphere/ground gradient ~baris 565-1010, GTAOPass, tema warna). Belum dikerjakan; jadwalkan setelah Fase 5/6 atau sebagai Fase 8 (pemolesan) sesuai arahan pengguna.

**Laporan pengguna: "muat scene yang disimpan tidak muncul apa-apa" (2026-10-20)**
- File asli pengguna (Downloads/kota.scene.json: gotham taxi, Cafe Corner, LEGO Truck) dimuat normal di uji saya. Dugaan penyebab: kamera setelah muat ulang halaman menghadap tempat kosong (actor tersimpan di posisi lain) dan/atau satu model gagal sehingga seluruh scene kosong, ditambah indikator memuat yang kecil. Perbaikan: muat sebagian (model gagal dilaporkan, sisanya tetap muncul), kamera otomatis diarahkan ke semua actor (tombol "Lihat semua", tombol Home/A), progres "model n dari m". Belum terkonfirmasi apakah itu penyebab di komputer pengguna; minta pesan di footer atau console bila masih kosong.
- Panel properti panjang: tombol di bagian bawah (Jalur) perlu di-scroll; alat uji tidak men-scroll otomatis.

**Fase 5 (jalur waypoint, gerak otomatis) - selesai 2026-10-20**
- Gambar jalur (klik tanah, seret titik, Delete, undo), kecepatan, mode loop/bolak-balik/sekali, tunda mulai, radius belok. Titik awal = posisi kendaraan. Di Play, semua kendaraan berjalur bergerak sendiri; roda berputar dan berbelok sesuai kelengkungan; melambat di tikungan dan di ujung. Pemain yang berjalur mengikuti jalur sampai menyentuh kemudi; P melanjutkan jalur; V menampilkan jalur.
- Diuji dengan input nyata (klik tanah, seret, Delete, W/D ditahan, P, Esc) dan simulasi (mode sekali, bolak-balik, penghalang, simpan-muat).
- Catatan/risiko: (1) kendaraan berjalur yang terhalang menunggu 2,5 detik lalu MENEMBUS penghalang (mencegah macet permanen), jadi bisa terlihat menembus mobil lain; (2) melanjutkan jalur dengan P memindahkan kendaraan ke titik jalur terdekat (melompat); (3) bolak-balik berputar balik di tempat (putar 180 derajat 0,9 dtk), bukan mundur; (4) "tunggu per titik" (lampu/halte) belum ada; (5) tidak ada pratinjau jalur di mode Edit tanpa masuk Play; (6) kecepatan jalur dinyatakan stud/detik, bawaan 0,4 x panjang kendaraan; (7) jalur loop memulai dari titik kurva terdekat awal sehingga bisa bergeser sampai radius belok saat Play dimulai.

**Fase 6 (suara kendaraan) - selesai 2026-10-21**
- Pustaka suara di panel kiri (+ Unggah suara, dengarkan, hapus); tiap kendaraan punya panel Suara: jenis (truk/mobil/motor/bus/tanpa suara), slot Mesin/Idle/Klakson/Rem dari pustaka, volume, rentang pitch, tombol "Tes suara" (pitch naik-turun 4 dtk). Slot mesin kosong = mesin sintetis (osilator+filter); klakson/rem kosong = nada sintetis. Spasial (PannerNode, pendengar mengikuti kamera), maks 8 kendaraan terdekat bersuara. Pitch dan volume mengikuti kecepatan (pemain maupun kendaraan berjalur). Tombol H klakson, M bisu, rem keras memicu suara rem. Sampel di-embed ke file scene (`sounds`, base64). `audio.stream` (MediaStream) sudah disiapkan untuk perekam Fase 7.
- Diuji dengan input nyata: upload 2 WAV lewat input file, pilih slot lewat dropdown, Tes suara (ctx running, pitch 1,43 lalu 1,83), Play (suara per kendaraan terbentuk, pitch 0,8 saat diam lalu 1,69 saat W ditahan), H, M (master 0, HUD "suara mati"), Tab, Esc (semua suara dibuang), simpan-muat (sounds + audio per actor).
- TIDAK terverifikasi: bunyi sesungguhnya di speaker (browser uji tanpa output audio; hanya parameter graf Web Audio yang diperiksa). Perlu didengar pengguna: keseimbangan volume antar slot, kehalusan loop, kualitas mesin sintetis, jarak redam spasial (refDistance 350 LDU), apakah pitch cukup meyakinkan.
- Penyimpangan dari rancangan: salinan IndexedDB untuk pustaka suara TIDAK dibuat (sampel hanya hidup di memori halaman dan di file scene; muat ulang halaman tanpa memuat scene menghilangkannya). Folder `audio/vehicles/` bawaan juga tidak dibuat.
- Duplikat kendaraan menyalin pengaturan suara (memakai sampel yang sama).
- Pitch diatur dua angka (diam, ngebut); pratinjau tidak spasial.
- Batas: tidak ada kompresi/pemotongan sampel; peringatan ukuran hanya teks di bawah daftar (>20 MB).

**Fase 7 (rekam video + audio) - selesai 2026-10-21**
- Tombol "● Rekam" di header (R saat Play; di Edit R = putar, jadi di Edit hanya tombol) dan panel "Rekam video" (resolusi 720/1080, format otomatis/MP4/WebM, FPS 30/60, bitrate 8/12/20 Mbps, hitung mundur 3 dtk, sembunyikan grid, sembunyikan HUD). Rasio dari pilihan Rasio (16:9 long, 9:16 short, bebas): yang direkam hanya isi bingkai, dipotong dari kanvas renderer yang dirender lebih rapat (pixel ratio sampai 3) lalu diskalakan ke 1280x720/1920x1080 atau 720x1280/1080x1920. Suara kendaraan digabung dari `audio.stream`. Alat bantu 3D (gizmo, helper roda, jalur, kotak tabrakan, grid opsional) disembunyikan saat merekam; overlay DOM tidak ikut terekam. Frame diminta manual pada jam tetap (pola dari viewer). Berkas diunduh otomatis kota-TANGGAL-JAM.mp4/.webm.
- Diuji dengan input nyata: Play + R + W/A ditahan + R: 1080x1920 MP4 dengan suara, 225 frame/7,6 dtk (±30 fps), hitung mundur tampil; WebM VP9 1280x720 diputar balik di <video> dan satu frame diperiksa (gambar 16:9 bersih, tanpa gizmo/grid/overlay); audio hasil rekaman terdekode (2ch, ada sinyal); batal saat hitung mundur; rekam di mode Edit; bug balapan hitung mundur dibatalkan lalu dimulai lagi sudah dijaga lewat recSession.
- TIDAK terverifikasi: pemutaran video MP4 (browser uji tanpa decoder H.264, hanya WebM yang bisa diputar balik); kualitas dan kelancaran pada PC pengguna dengan model berat (render pixel ratio tinggi + encode); durasi/seek WebM (MediaRecorder tidak menulis durasi; editor video mungkin perlu remux ffmpeg); apakah pengguna lebih suka MP4 atau WebM; bunyi audio pada hasil rekam belum didengar manusia.
- Pengaturan rekam tidak disimpan di file scene (hanya rasio). Rekaman berlanjut walau keluar dari Play. Tidak ada pembatasan durasi; bitrate tinggi + lama = berkas besar di memori sebelum diunduh.

**Fase 8 (pemolesan + tampilan ala viewer) - selesai 2026-10-21; SIAP REVIEW AKHIR bersama pengguna**
- Panel "Tampilan": tema Siang (kota), Senja, Malam, Studio ungu, Studio abu, Kustom (gaya Langit+tanah atau Studio menyatu, warna atas/tengah, cakrawala/pinggir, tanah), grid, bayangan, "Kualitas tinggi (AO)" (GTAO, opsional). Tersimpan di `settings.look`. Studio ungu meniru latar viewer (gradasi radial menyatu dengan lantai, bayangan lembut lewat shadow catcher). Kode: scene/look.js.
- Bagian panel properti (Kendaraan, Jalur, Suara, Edit brick) bisa dilipat dan keadaannya diingat; tombol Bantuan (alur kerja + pintasan); penghitung fps di footer; Enter di Play = kembali ke Edit dengan posisi sekarang (Esc mengembalikan posisi; Enter membuat keadaan sebelum Play menjadi satu langkah undo); sw.js memuat semua modul scene.
- Kamera: near 10, far 12000 (sebelumnya 1 dan 30000) demi presisi kedalaman AO.
- Diuji: semua tema (screenshot Siang, Studio ungu, AO nyala), AO nyala di dua tema (pita bergerigi di cakrawala diredam lewat distanceFallOff/depthPhi), lipat/buka bagian panel dan ingatannya, Bantuan buka/tutup (Esc), Enter + Ctrl+Z, simpan-muat tema, rekam 9:16 WebM 720x1280 dengan tema Studio dari file scene asli pengguna.
- Risiko/belum: (1) AO membuat kaca/lampu tampak keruh (susu): viewer menurunkan opasitas bahan transparan saat premium, di scene BELUM; (2) AO berat: headless 14-17 fps vs 35 tanpa AO (tanpa GPU, jangan dianggap mewakili) - perlu dicoba di PC pengguna; (3) tema Malam hanya menggelapkan cahaya, tidak ada lampu kendaraan/jalan; (4) gradasi Studio memakai falloff tetap 1600 LDU, belum bisa diatur; (5) baris "Rekam video" di panel kiri sudah panjang, UI kiri perlu dirapikan bila bertambah; (6) peringatan lama tetap berlaku (lihat daftar di atas).

**DAFTAR UNTUK REVIEW AKHIR (ringkas, urut prioritas)**
1. Commit: seluruh kode scene BELUM di-commit (scene.html, scene.js, scene/*.js, docs/, perubahan sw.js). Tanyakan cara commit (satu atau per fase).
2. Uji manual oleh pengguna: bunyi sebenarnya (Fase 6), pemutaran MP4 dan kelancaran rekam di PC sendiri (Fase 7), tombol Simpan (unduh) dan drag-drop file, klik/drag dengan mouse dan roda mouse nyata.
3. Keputusan terbuka: skala dunia/kecepatan, posisi akhir setelah Play (sudah ada Enter), opsi `ghost run` (ditunda ke fase 2 produk), titik "mata" kokpit per kendaraan, deteksi arah depan otomatis (salah ujung / model tidak sejajar sumbu), tunggu per titik jalur, penyimpanan pustaka suara di IndexedDB.
4. Batasan diketahui: decal belum tampil; edit brick bukan penulisan ulang MPD; warna actor menimpa kaca; kotak tabrakan persegi panjang; kendaraan berjalur menembus penghalang setelah 2,5 dtk; memori GPU tidak dibebaskan saat actor dihapus.

**Laporan pengguna: kedip (flicker) di papan hotel Cafe Corner saat kamera berpindah (2026-10-21) - BELUM TERKONFIRMASI**
- Berkas uji: samples/game/kota.scene.json (Cafe Corner di a2). Papan = susunan plate putih dan plate MERAH BENING (3023/3024) pada x≈-464..-420, y 348-592, z -311..-291.
- Temuan pasti: ada banyak permukaan SEBIDANG yang saling tumpang tindih di model itu (bidang x=-472 dan x=-464, y=408/568): plate putih vs plate putih (tak terlihat), plate putih vs plate merah bening, dan plate buram biru (4274) vs putih di y=568. Itu sumber z-fighting yang sah.
- TIDAK berhasil mereproduksi kedip di browser uji (render perangkat lunak): di area papan, 0 piksel berkedip, baik dengan near 0,05, tanpa/dengan polygonOffset, tanpa/dengan depth logaritmik. Pengujian kedip awal sempat salah arah kamera karena OrbitControls.update() tetap membidik orbit.target walau enabled=false (sudah dikoreksi). Penyebab di GPU nyata belum diketahui; dugaan: z-fighting (presisi kedalaman GPU nyata beda dari perangkat lunak) atau alias/bayangan.
- Mitigasi yang SUDAH dipasang tetapi belum terbukti: (1) polygonOffset (-2, -8) pada bahan bening (scene/ldraw.js), (2) near 20 / far 10000 (sebelumnya 10/12000), (3) kotak centang "Presisi kedalaman tinggi (anti kedip; muat ulang)" di panel Tampilan = depth buffer logaritmik via localStorage `sceneLogDepth`, mematikan AO.
- Perlu dari pengguna: apakah masih berkedip setelah muat ulang (Ctrl+Shift+R); GPU/browser; apakah kedip saat orbit Edit atau saat pindah kamera Play (C); posisi kamera/screenshot saat kedip; apakah berkurang dengan "Presisi kedalaman tinggi" dan dengan Bayangan dimatikan.

**Kedip papan hotel: perbaikan akar masalah dipasang (2026-10-21), menunggu konfirmasi pengguna**
- Pengguna: "masih berkedip" setelah mitigasi pertama. Analisis geometri membuktikan ada 106 pasangan segitiga sebidang tumpang tindih di sekitar papan. scene/coplanar.js (BARU) mencarinya saat model dimuat (pengelompokan per bidang, hash spasial, SAT 2D) lalu menggeser segitiga "pecundang" 0,04 LDU ke dalam (bening menang atas buram); geometri bagian digandakan hanya untuk mesh yang disentuh. Dipanggil dari scene/ldraw.js (holder.userData.coplanar berisi statistik). Setelah perbaikan: 0 pasangan sebidang sejajar di area papan; tampilan tidak berubah.
- Biaya: Cafe Corner 905 ribu segitiga, 3.133 tumpang tindih, 2.734 segitiga digeser di 108 mesh, ±3,9 dtk tambahan saat memuat (taxi 0,4 dtk, truk 0,3 dtk).
- Belum bisa dibuktikan secara visual (render perangkat lunak tidak berkedip sejak awal); bukti hanya geometri. Pemuatan scene lama otomatis memakai perbaikan ini (dilakukan saat parse), tetapi halaman harus dimuat ulang.
- Risiko: untuk vertex yang digeser, bisa muncul celah sangat tipis (0,04 LDU) di tepi segitiga; edit brick yang menggeser keping bisa membuat permukaan sebidang baru yang tidak diperbaiki; kedip dari sumber lain (bayangan, urutan bening) belum diteliti.
- **TERKONFIRMASI pengguna (2026-10-21): kedip papan hotel sudah hilang ("sudah sesuai")** setelah scene/coplanar.js. Mitigasi cadangan (polygonOffset bening, near 20/far 10000, opsi "Presisi kedalaman tinggi") tetap ada; opsi presisi kedalaman bisa dipertimbangkan dibuang di review akhir bila tak diperlukan.

**Dua laporan pengguna lagi (2026-10-21) - sudah diperbaiki**
- "Play tidak ada action": scene kota.scene.json hanya berisi actor statis; Play hanya menulis pesan kecil di footer. Sekarang muncul pesan di tengah layar dengan tombol "Jadikan <actor> kendaraan dan Play" (fungsi setActorKind dan toast). Juga: fokus tombol dilepas saat Play dan keyup Spasi dicegah supaya rem tidak menekan tombol Play lagi. Diuji: klik Play, klik tombol aksi, W ditahan (taxi bergerak), Spasi tidak keluar dari Play.
- "Bayangan hitam" berbentuk kubah di langit: bola langit (radius 9000) terpotong far plane (10000 dari mitigasi kedip) saat kamera >1000 dari pusat. Far dinaikkan ke 22000 (near tetap 20). Diuji dengan kamera 4500 dari pusat: kubah hilang. Efek samping: presisi kedalaman sedikit lebih rendah daripada far 10000 (tak terlihat; kedip sudah ditangani coplanar.js).

**Laporan pengguna: gerak WASD "patah-patah" (2026-10-21) - penyebab BELUM terkonfirmasi, tiga perbaikan dipasang**
- Tidak bisa direproduksi/diukur di browser uji (render perangkat lunak); stepPlay hanya 0,03 ms per frame, jadi bukan beban JS. Perbaikan yang masuk akal: (1) pemotongan anti-tembus kamera dihaluskan (cepat mendekat, perlahan menjauh) karena sebelumnya kamera melompat tiap melewati sudut bangunan; (2) titik bidik matahari/bayangan dibulatkan ke kisi texel supaya tepi bayangan tak "berenang" saat mobil bergerak; (3) teks HUD ditulis maks 4x/detik, bukan tiap frame; (4) saat Play luas peta bayangan dipersempit (1600 -> 1100) mengikuti kendaraan. Di browser uji fps Play 64.
- Perlu angka dari pengguna: fps di footer saat menyetir (footer menampilkan fps), GPU/browser, dan apakah patah terasa pada gerak mobil, kamera, atau bayangan.
- Pertanyaan pengguna (roda depan/belok & kamera membelakangi): dijawab lewat panel Kendaraan > Depan (kotak oranye = roda depan, panah kuning = arah depan) dan Edit brick > Roda. Pertimbangkan: deteksi arah depan otomatis dan petunjuk visual yang lebih jelas bila pengguna sering salah.

**Performa Play: 16 fps saat ada objek (laporan pengguna 2026-10-21) - perbaikan besar dipasang**
- Penyebab (terukur): Cafe Corner + taxi + truk = 2.654 mesh kecil -> ribuan draw call tiap frame (utama + bayangan). Perbaikan: scene/merge.js menggabungkan mesh per bahan saat masuk Play (2.654 mesh -> 42 draw call; persiapan ±0,7 dtk) dan mengembalikannya saat keluar; roda kendaraan tidak digabung. Tambahan: bayangan diperbarui tiap 2 frame, luas bayangan 1100 saat Play, kerapatan piksel dibatasi 1,5 saat Play.
- Terukur di browser uji (render perangkat lunak): p50 per frame 38 ms -> 12 ms, draw call 42. Belum diukur di GPU pengguna; minta fps baru dari footer.
- Batasan: mode Edit TIDAK digabung (Edit/orbit di scene besar tetap bisa berat); pesan "persiapan Play" ±1 dtk pada scene besar; geometri sementara menggandakan memori selama Play; enterPlay() sekarang async (uji harus await). Bahan bening digabung jadi satu mesh per bahan (urutan gambar internal tetap, bukan lagi per keping).
- Temuan terkait: auto-deteksi arah depan salah pada taxi (kamera melihat dari depan); pengguna perlu memilih Depan -X. Pertimbangkan heuristik yang lebih baik.

**Suara kendaraan bawaan (diminta 2026-10-21) - dipasang**
- scripts/gen-vehicle-sounds.mjs menghasilkan 11 WAV (±1,2 MB) di audio/vehicles: mesin dan idle untuk truk/bus diesel, mobil, motor; klakson truk (udara), bus, mobil, motor; rem berdecit. DISINTESIS sendiri (kereta denyut pembakaran + resonator knalpot + ketukan solar + desis intake), bukan unduhan, karena lisensi rekaman tidak bisa dipastikan. Jenis suara kendaraan memakai bawaan sesuai jenis bila slot dibiarkan "Bawaan (sesuai jenis)"; slot juga bisa memilih suara bawaan lain, unggahan sendiri, atau sintetis osilator/tanpa idle. Perbaikan terkait: cache buffer tidak lagi menyimpan kegagalan.
- Terverifikasi secara objektif: loop sambung tanpa klik, tidak clipping, puncak spektrum sesuai (klakson truk 311/371 Hz, mobil 172 Hz = 2x denyut), kecerahan berurutan truk < mobil < motor; keempat jenis memuat mesin+idle di browser. TIDAK bisa dinilai dengan telinga: seberapa MIRIP dengan kendaraan asli. Parameter ada di tabel ENGINES pada skrip untuk disetel; pengguna perlu mendengar dan memberi tahu mana yang kurang (mis. truk terlalu bergetar, motor terlalu tajam).
- Opsi lain bila sintesis kurang mirip: pengguna mengunggah rekaman CC0/berlisensi jelas (mis. dari Freesound) lewat Pustaka suara.

**Usulan antarmuka ala game simulator (diminta 2026-10-21) - docs/GAME_UI_DESIGN.md, MENUNGGU persetujuan**
- Tiga mode Bangun/Jalan/Sutradara, HUD speedometer + kartu kendaraan + menu jeda, navigasi WASD/zoom ke kursor, toolbar mengambang, wizard "Atur kendaraan" (klik depan mobil), katalog bergambar, pengaturan terpadu, gamepad. Tahap U1-U7. Pertanyaan keputusan ada di bagian 6 dokumen. Jangan implementasi sebelum pengguna memilih prioritas.

**Perbandingan suara buatan vs rekaman pengguna (audio/car-horn.mp3, car-passing.mp3, truck-horn.mp3, truck-passing.mp3) - 2026-10-21**
- Terukur: klakson mobil pengguna = 404+490 Hz dengan harmonik ke-2 (803 Hz) terkuat, serangan ±80 md, bunyi ±0,56 dtk; buatan pertama saya 415+523 Hz, serangan 15 md, lebih tajam. Klakson truk pengguna = dasar 219 Hz dengan harmonik atas 1,3-2,2 kHz kuat (pusat spektrum 2,97 kHz); buatan pertama 311+371 Hz dan jauh lebih gelap. Mesin truk pengguna kaya bas (energi 31-125 Hz) dan merata; buatan pertama kurang bas 10-17 dB dan "hidung" di 500 Hz-2 kHz. Mobil lewat pengguna didominasi 63-125 Hz.
- Tindakan: (1) rekaman pengguna dijadikan bawaan jenis: klakson mobil, klakson truk/bus, dan loop mesin truk/bus (scripts/make-truck-loop.mjs memotong 9-15 dtk stabil dari truck-passing.mp3 + crossfade 1 dtk jadi audio/vehicles/truck_engine_real.wav, seam mulus, level stabil +-0,5 dB); (2) sintetis disetel ke profil pita rekaman (eqToward): mesin truk dari -27/-15 menjadi -20/-8 dB di pita bas, klakson buatan disetel ke nada 404/490 dan 219 Hz; (3) mesin dan idle mobil/motor tetap buatan (rekaman mobil hanya lewat 3,4 dtk, tidak bisa di-loop).
- Belum dilakukan: efek "kendaraan lewat" (car-passing/truck-passing berisi Doppler) yang dipicu saat kendaraan lain melintas dekat kamera; idle truk nyata; mesin mobil nyata (butuh rekaman idle/cruise yang bisa di-loop). Ditawarkan ke pengguna.
- File rekaman pengguna (audio/*.mp3) dan audio/vehicles/ BELUM di-commit.

**Efek "kendaraan lewat", mesin mobil nyata, kamera samping/atas (2026-10-21)**
- scripts/make-loops.mjs (menggantikan make-truck-loop.mjs) menurunkan dari rekaman pengguna: truck_engine_real.wav, car_idle_real.wav (car-idle.mp3 bagian stabil 3,2-8,9 dtk), truck_pass.wav (puncak 4,0 dtk), car_pass.wav (puncak 1,45 dtk). Mesin mobil bawaan sekarang = loop rekaman idle mobil yang dipercepat (pitch 0,9-2,3), tanpa slot idle terpisah. Mesin dan idle motor tetap sintetis.
- "Kendaraan lewat": updatePassBy() memperkirakan saat terdekat tiap kendaraan terhadap kamera (gerak relatif); bila akan lewat < 700 LDU dan melaju, memutar rekaman lewat dengan offset agar puncaknya pas saat terdekat, volume menurut jarak, pan menurut sisi, mesin kendaraan itu direndahkan sementara, jeda 6 dtk. Diuji: satu pemicu saat truk berjalur melintas depan kamera tetap (offset, gain, pan masuk akal). Belum didengar manusia; efek paling terasa dengan kamera tetap/bebas (pada kamera pengejar gerak relatifnya ~0 sehingga tidak terpicu, memang disengaja).
- Kamera Play baru: "Samping" (tayangan balap, kamera di kiri kendaraan) dan "Dari atas" (tampak atas, depan kendaraan di atas layar). Urutan C: TPS, Samping, Atas, Bumper, Kokpit, Orbit, Bebas, kamera tetap. Orbit juga bisa diseret ke atas/samping.
- Penilaian senior atas docs/GAME_UI_DESIGN.md ditambahkan (bagian 7): sederhanakan jadi dua mode (Bangun/Main), tunda katalog bergambar/peta mini/gamepad, naikkan wizard arah depan; rencana R1-R6; desain visual (warna/ikon) disarankan ke desainer UI/UX setelah R1-R3, dengan brief.

**Rekam patah-patah (laporan pengguna, 12 fps saat merekam 2498x1080) + artifact desain UI (2026-10-21)**
- Terukur (browser uji): fps layar saat merekam turun dari 97 ke 33 pada jendela 1913x912 "Bebas" (video 2460x1080). Perbaikan: "Bebas" saat merekam dipetakan ke bingkai baku 16:9 (jendela lebar) atau 9:16 (jendela tegak) sehingga video maks 1920x1080; kerapatan piksel dibuat pas untuk bingkai (maks 2x) dan HANYA area bingkai yang diarsir (scissor, tidak dipakai bersama AO); bayangan 20x/detik saat merekam; bingkai tetap terlihat dengan area luar digelapkan; setelah merekam tampil peringatan bila frame tertangkap < 85% target (saran: 720p, FPS 30, matikan AO/Bayangan, kecilkan jendela). Hasil uji: fps layar saat merekam 40 (dari 33), video 1920x1080 29,7 fps. Di PC pengguna masih perlu diukur; encoder (MP4/H.264 vs WebM/VP9), resolusi, dan GPU menentukan.
- Artifact desain "Kota Brick - Rancangan UI Game" (https://claude.ai/artifact/Q8Y48orTDNTXek23uPGERA, privat): 7 layar (Sambutan, Bangun, Atur kendaraan, Main, Menu jeda, Rekam 9:16, Sistem visual) berdasar rencana R1-R6 (dua mode). Berkas sumber di scratchpad ui/project. Catatan teknis: alat Artifact menolak `files` untuk berkas .dc.html di scratchpad (aturan izin baca) sehingga tiap berkas dikirim satu per satu lewat file_path; entri bernama Bangun.dc.html, bukan Main.dc.html. Kontras merah rekam diperbaiki (#E5392D putih 4,2:1 gagal AA, diganti #C92A20 5,5:1).
- docs/UI_DESIGNER_BRIEF.md = brief siap kirim ke desainer UI/UX.
- Belum dikerjakan: implementasi R1-R6 di scene.html; menunggu pengguna menyetujui arah (dua mode), gaya visual, dan siapa yang mendesain.

**R1 antarmuka (disetujui pengguna 2026-10-21: dua mode, pakai artifact dulu, desainer belakangan) - SELESAI**
- scene.html dirombak mengikuti artifact: bar atas tipis (merek, tab Bangun|Main, ikon Simpan/Muat/Bantuan/Pengaturan), jalur alat Bangun (+ Model, Pindah/Putar/Skala, Snap, Lihat semua, Duplikat, Hapus, Bingkai), bar petunjuk tombol di bawah dunia 3D yang berganti menurut mode (kunci bergaya keycap), tombol Rekam merah di bar petunjuk hanya saat Main, HUD kartu kendaraan di kiri atas, layar sambutan (3 langkah + "Mulai dengan kota contoh" memuat Cafe Corner + Camper Van sebagai kendaraan + truk dari models/, "Scene kosong", "Buka file scene...", opsi tampil saat mulai disimpan di localStorage kotaBrickWelcome). Pengaturan (Tampilan, Rekam video, Pustaka suara, Kamera) dipindah ke tombol garis tiga (panel kiri bagian settings). Palet dan huruf mengikuti artifact (Rubik via Google Fonts, perlu internet; fallback system-ui). Istilah Play/Edit diganti Main/Bangun di UI.
- Diuji dengan input nyata: sambutan tampil, kota contoh dimuat (3 actor, Camper Van = kendaraan), tab Main (hint bar + tombol Rekam muncul, toolstrip hilang), W ditahan, tombol Rekam (video 1920x1080), Esc kembali ke tab Bangun, tombol pengaturan membuka panel.
- BELUM (R2-R6): speedometer/kartu kendaraan/ikon kamera/menu jeda, wizard arah depan, navigasi Bangun ala game + toolbar mengambang, preset kualitas, ghost run. Pengaturan terselip di balik ikon garis tiga (kamera tetap dan pustaka suara jadi sedikit tersembunyi). Aturan fungsional kontras sudah dipakai; gaya visual final menunggu desainer (UI_DESIGNER_BRIEF.md).
- Risiko: bar petunjuk memotong item pada jendela sempit (daftar Bangun dipendekkan jadi 8 item); font butuh internet; scene contoh mengunduh 3 model (±15-40 dtk).

**R2 HUD Main - SELESAI 2026-10-21**
- Speedometer busur 270 derajat dengan angka km/jam (konversi tampilan = LDU/dtk x 0,09; skala busur menyesuaikan kecepatan jelajah kendaraan) dan lencana Gas/Rem/Ngebut/Mundur/Otomatis, di atas panel gelap semi-transparan. Kartu kendaraan bawah-kiri (nomor 1-9, nama, status Kamu menyetir/Jalur otomatis/Diam; klik untuk berpindah). Pemilih kamera ikon di kanan atas (TPS, Samping, Atas, Bumper, Kokpit, Orbit, Bebas, dan kamera tetap bernomor) + label. Kartu aktif kiri-atas dengan chip status. Semua HUD (kecuali bar petunjuk + tombol Rekam) disembunyikan saat merekam bila opsi "Sembunyikan HUD di layar" aktif.
- Esc di Main sekarang membuka MENU JEDA (simulasi dibekukan, audio di-suspend): Lanjutkan, Kembali ke Bangun, Kembali dan simpan posisi, Ulang dari awal (restore snapshot, jalur dimulai lagi), tombol cepat Suara/Bayangan/Kualitas tinggi, waktu main. Saat merekam, Esc menghentikan rekaman lebih dulu. Enter tetap = kembali ke Bangun dengan posisi sekarang (diabaikan saat jeda).
- Diuji dengan klik/tombol nyata: ikon kamera (Samping), kartu kendaraan (ganti ke truk), tombol 1, Esc buka/tutup jeda, Ulang dari awal (tetap di Main, tanpa gizmo), Kembali ke Bangun, W ditahan (kecepatan dan lencana). Catatan uji: Camper maju pada sumbu Z (bukan X).
- Perbaikan sepanjang jalan: kartu aktif memakai gaya tombol .on (latar kuning, teks tak terbaca) -> gaya khusus; speedometer tanpa panel tidak terbaca di langit terang -> diberi panel.
- Belum: toolbar mengambang (R4), wizard arah depan (R3), pengaturan terpadu dengan preset kualitas (R5). Kecepatan km/jam hanya tampilan (skala 1 stud = skala belum diputuskan).

**R3 Wizard "Atur kendaraan" - SELESAI 2026-10-21**
- Tiga langkah dengan banner dan kartu bawah: (1) Arah depan: klik hidung mobil (hover menampilkan titik kuning + tip "Klik: ini DEPAN mobil"); sumbu = sumbu terpanjang mobil, tanda dari sisi yang diklik (klik di sisi samping dekat ujung tetap dihitung ujung itu; bentuk hampir persegi memakai offset ternormalisasi); panah kuning dan roda depan otomatis mengikuti, pivot ke poros belakang. (2) Roda: label Depan/Belakang di atas tiap roda; klik roda mengganti Depan -> Belakang -> Bukan roda; pelek dan ban seporos berganti bersama; klik badan di dekat roda dihitung roda itu; "Deteksi ulang roda". (3) Tes jalan: mobil maju sendiri 3,2 dtk dengan roda depan berbelok lalu kembali ke posisi awal, kamera mengejar dari belakang; Balik arah, Ulangi tes, Sudah benar. Esc menutup, Enter = Lanjut. Satu Ctrl+Z membatalkan seluruh perubahan wizard.
- Titik masuk: tombol "Atur kendaraan" + ringkasan di bagian Kendaraan; wizard terbuka otomatis saat Jenis diganti jadi Kendaraan lewat panel. Wizard ditutup saat memilih actor lain, masuk Main, atau undo/restore.
- Diuji dengan klik nyata: hover/tip, klik belakang -> -Z, klik depan -> +Z, Enter ke langkah 2 (4 label), klik roda berputar siklus (total roda tetap 8 setelah perbaikan), langkah 3 mobil bergerak (z 78 -> 490, yaw berubah, roda berputar), Balik arah, Sudah benar, Esc, Ctrl+Z mengembalikan roda/arah.
- Temuan saat uji dan sudah diperbaiki: klik di sisi belakang awalnya dihitung sumbu samping (+X); klik pada badan dekat roda menambah keping bukan roda; menjadikan keping "roda" hanya menambah satu keping (kini pelek+ban seporos).
- Catatan: setelah Balik arah pivot pindah ke poros belakang yang baru dan posisi root bergeser agar tampilan tetap (wajar). Belum diuji pada model lain selain Camper Van (LEGO Truck dengan deteksi roda aneh dan model tak sejajar sumbu belum dicoba di wizard). Kendaraan dari "kota contoh" tidak membuka wizard otomatis.

**R4 Navigasi Bangun + toolbar mengambang - SELESAI 2026-10-21**
- WASD geser kamera (kecepatan ~ jarak kamera, Shift x2.5, peredaman halus), Q/E putar mengelilingi titik bidik, zoomToCursor aktif. Pintasan alat: 1/2/3 (G/R tetap); S dan A tidak lagi alat / lihat-semua (Home saja).
- `#floatbar` di atas kotak actor terpilih (Pindah/Putar/Skala/Duplikat/Warna/Atur/Hapus); Atur hanya untuk kendaraan; tersembunyi di Main/wizard/brick/path. Alat dipindah dari toolstrip.
- Teruji dengan tombol nyata (1/2/3, D, E, Home, dup, hapus, Atur). Belum diuji: pemilih warna asli lewat tombol Warna (dialog native), tampilan di layar kecil, toolbar menutupi model di belakang (posisi di atas AABB).

**R5 Preset kualitas grafis - SELESAI 2026-10-21**
- Segmen Rendah/Sedang/Tinggi (bayangan, AO, batas pixel ratio 1/2/2) di atas panel Pengaturan + tombol "Kualitas" di menu jeda; disimpan di localStorage `sceneQuality` (bukan di file scene); ubah saklar manual -> label Kustom.
- Teruji klik nyata di Bangun. Belum diuji: tombol di menu jeda saat Main, efek nyata ke FPS di PC pengguna. Bukan "pengaturan terpadu" penuh: panel kiri masih memuat Tampilan/Rekam/Suara/Kamera (tidak jadi laci baru).

**R6 Rekam jalur dengan menyetir - SELESAI 2026-10-21**
- Main: J mulai/berhenti rekam (poros belakang dicuplik tiap 80 LDU, chip HUD merah). Dipasang saat kembali ke Bangun (Esc/Enter): kendaraan dikembalikan ke titik awal rekaman, jalur menimpa yang lama, mode otomatis 'loop' bila akhir <300 LDU dari awal dan >=4 titik, selain itu 'once'; satu langkah undo. Ganti kendaraan/Ulang dari awal membatalkan rekaman.
- Teruji tombol nyata: setir ~6 dtk, 38 titik, terpasang, Main berikutnya jalan otomatis. Risiko: kecepatan jalur memakai default kendaraan (bukan kecepatan saat merekam); titik tidak disederhanakan; toast "tekan Esc..." tetap tampil setelah keluar; tidak ada tombol J di layar (hanya keyboard dan bar petunjuk).
- Semua rencana R1-R6 selesai; berikutnya review akhir bersama pengguna.

**Perbaikan fps Bangun (laporan 16 fps saat WASD) - 2026-10-21**
- Penyebab: Bangun tidak menggabung mesh (Cafe+van+truk = ~4000 mesh, 1,7 juta segitiga) dan peta bayangan dihitung ulang tiap frame.
- Perbaikan: (1) bayangan di Bangun hanya dihitung ulang bila transform actor berubah / tiap 0,5 dtk / saat gizmo diseret; (2) "LOD Bangun": actor tidak terpilih digabung per bahan saat idle 0,7 dtk (satu actor per frame), dibuka lagi saat dipilih, undo/restore, muat scene, Play (`lod*` di scene.js). Mesh terlihat 3996 -> 89; fps uji headless 10 -> ~24.
- Belum diverifikasi: fps di PC pengguna; klik canvas nyata pada actor yang tergabung (logika raycast terverifikasi lewat console, klik mouse nyata belum); jeda kecil saat penggabungan; perubahan lewat panel pada actor tak terpilih tidak ada (aman).

**Sensitivitas kamera - 2026-10-21**
- 3 penggeser (Gerak WASD, Mouse, Zoom roda; default 70%, 20-200%) di panel Pengaturan + penggeser Mouse di menu jeda; disimpan localStorage `sceneSens`. Bangun: orbit.rotateSpeed/panSpeed/zoomSpeed + kecepatan WASD/QE; Main: `rig.sens/zoomMul/moveMul` (kamera terbang).
- Main: seretan mouse dan zoom roda dihaluskan di CameraRig (sisa seretan diterapkan eksponensial tiap frame). Teruji lewat event sintetis; rasa halus di tangan pengguna belum diverifikasi. Kecepatan kendaraan sendiri tidak ikut slider.

**Layar tunggu saat memuat - 2026-10-21**
- `#busy` jadi lapisan layar penuh (klik, keyboard, roda diblokir) dengan putaran dan "Please wait..." + keterangan proses; dipakai semua `setBusy` (kota contoh, tambah model, muat scene, persiapan Play). Teruji: lapisan menutup titik mana pun, hilang otomatis. Belum: tombol batal; bila proses macet layar tidak bisa ditutup (tidak ada batas waktu).

**Prioritas tinggi H3-H5 + pengukur GPU - dikerjakan 2026-10-21**
- Panel performa (F3 atau kotak centang di Pengaturan): fps, CPU ms, GPU ms (EXT_disjoint_timer_query_webgl2; terbukti jalan di browser uji, bisa n/a di Firefox/Safari), draw call, segitiga, kerapatan piksel, dan vonis "berat di CPU/GPU". Kualitas "Otomatis": kerapatan piksel turun cepat/naik pelan menurut waktu frame (sasaran ~55 fps, 50-100%), dikunci saat merekam. Teruji: turun ke 67% lalu naik ke 77% di browser uji.
- H3: kecepatan jalur rekaman = rata-rata kecepatan saat bergerak x1,15 (stud/dtk). Belum diuji angka nyata berbanding kecepatan setir.
- H4: arah depan otomatis memakai poros panjang pusat roda yang menapak (>=3 roda) dan tanda ke arah kaca depan (windscreen dari katalog); sebelumnya sumbu terpanjang kotak dan selalu positif. Teruji: Truk 10156 sekarang 6 roda, 2 berbelok, panah ke kabin (sebelumnya 4 berbelok); Camper tetap +Z. Batas: model tak sejajar sumbu tetap tidak didukung (hanya 4 arah); tanpa kaca depan tanda positif.
- H5: setelah 20 dtk layar tunggu menampilkan tombol "Terlalu lama? Tutup layar ini" (tidak membatalkan proses, hanya membuka kunci).
- H1/H2 (uji di PC pengguna, tombol Simpan) tetap menunggu pengguna.

**Prioritas sedang M1-M6, M8 - dikerjakan 2026-10-21 (M7 menunggu pengguna)**
- M1: pustaka suara dicerminkan ke IndexedDB `kotaBrickSounds` (dipulihkan saat halaman dibuka; muat scene mengganti isinya). Teruji: unggah, muat ulang, suara masih ada.
- M2: kendaraan berjalur sekarang menunggu 6 dtk (bukan 2,5) sebelum menembus; bisa diatur per jalur ("Sabar (dtk)", 0 = langsung tembus). Belum ada penghindaran lateral.
- M3: warna seluruh objek tidak menimpa bahan bening (teruji: 42 kaca tetap, 1410 buram berwarna); warna per keping tetap menang.
- M4: lintasan AO menyembunyikan mesh bening sementara (scene/look.js), gambar akhir tetap menampilkan kaca. Teruji hanya "tanpa error" dengan AO nyala; hasil visual (kaca tak lagi berkabut) belum dibandingkan secara berdampingan.
- M5: tombol "Rekam jalur / Hentikan jalur" di bar Main; toast ditutup saat keluar dari Main.
- M6: actor terhapus: hanya 6 terakhir disimpan untuk undo, sisanya dilepas dari GPU (geometri/bahan yang dipakai actor lain tidak disentuh). Undo ke actor yang sudah dilepas diabaikan. Teruji 9x duplikat+hapus tanpa error; penggunaan memori GPU tidak diukur.
- M8: titik mata kokpit per kendaraan (Mata maju %, Mata tinggi %) di panel Kendaraan, tersimpan di scene, ikut undo/duplikat. Belum dicoba visual dengan kamera Kokpit pada model nyata; kamera masih bisa menembus kabin (near 20).

**Skala dunia + sebagian prioritas rendah - 2026-10-21**
- Skala dunia diputuskan "ala game": speedometer menampilkan kecepatan jelajah per jenis (mobil 60, truk 50, bus 45, motor 70 km/jam), bukan konversi fisik. Kecepatan gerak tidak berubah. Dicatat di docs/GAME_MODE_DESIGN.md.
- L3: titik jalur punya "Tunggu di titik" (detik; elemen ke-3 titik), kendaraan melambat, berhenti, menunggu, lanjut; titik bertunggu berwarna oranye. Teruji: van berhenti ±4 dtk di titik lalu lanjut. Belum: penghitung mundur visual, tunggu di mode bolak-balik belum diuji.
- L7: panel Pengaturan dilipat per bagian (ingat keadaan). L5: CSS layar sempit (<=1100px dan <=760px) ditambahkan tetapi belum dicoba di jendela/ponsel nyata. L9: GAME_MODE_DESIGN.md diperbarui. Panel performa dipindah ke kanan atas agar tak menimpa bar petunjuk.
- Tersisa (besar): L1 decal, L2 Edit brick menulis MPD, L4 kotak tabrakan non-persegi, L6 lampu kendaraan/jalan untuk tema Malam.

**L6 lampu depan kendaraan - 2026-10-21**
- Saat tema gelap (look.light <= 0,5, yaitu Malam) tiga kendaraan terdekat dari kamera menyalakan dua SpotLight depan + sprite cahaya (kolam 3 entri, dilepas dari scene di tema terang). Teruji tampilan atas dan samping: dua kolam cahaya di depan van dan titik cahaya di lampu. Belum: lampu jalan/bangunan, lampu rem, lampu pada kendaraan >3, dampak FPS pada scene besar (GPU uji 8 ms); posisi lampu = ujung depan kotak model (bukan lampu asli model); Senja (0,8) tidak menyalakan lampu.

**L1 label (decal) tampil di scene - 2026-10-21**
- Baris `0 !EIL_DECAL {json}` di MPD/LDR (label teks dan gambar dari editor) sekarang dipetakan ke part saat model dimuat (scene/ldraw.js, logika sama dengan viewer), dipasang setelah coplanar. Dilewati oleh penggabungan LOD/Play (merge.js) dan pewarnaan actor (repaint). Teruji dengan MPD buatan sendiri: label "HOTEL" tampil di sisi bata, bertahan setelah LOD, simpan-muat scene, dan Play (tanpa error).
- Batas: belum ada model bawaan yang berisi label untuk dicoba; label hanya tampil, tidak bisa diedit di scene (edit lewat editor); file .io (Studio) tidak membawa label ini; decal bawaan LDraw/Studio berupa tekstur cetak pada part (bukan !EIL_DECAL) tidak ditangani.

**L4 kotak tabrakan sesuai denah - 2026-10-21**
- scene/collision.js: `ensureHull` (dihitung di enterPlay sebelum keping digabung) membuat jejak denah dari AABB keping setinggi >= 40 LDU di grid 20 LDU, digabung jadi persegi panjang (maks 60; resolusi dikasarkan bila lebih); bila jejak mengisi >88% kotak pembatas, tetap satu kotak. `obbsOf` dipakai untuk tabrakan kendaraan (resolve), penahan jalur (path.js), kamera anti-tembus (clipSegment), dan tampilan debug (B). Kendaraan tetap satu kotak. Di-reset saat applyEdits.
- Teruji: Cafe Corner 21 kotak (66% kotak pembatas), denah L cocok dengan grid keping; benda kecil di sudut kosong bebas, di dalam bangunan didorong ke tepi terdekat. Truk statis 10 kotak (miring -30 derajat, tangga). Belum diuji: menyetir sungguhan menyusuri dinding/sudut dalam (tersangkut di sambungan antar-kotak? celah sambungan 6 LDU), biaya hitung pada model sangat besar, model dengan keping sangat tinggi tipis (tiang) jadi kotak kecil.

**L2 Edit brick ditulis kembali ke MPD - 2026-10-21**
- scene/exportMpd.js `bakeEdits`: tombol "Unduh MPD hasil edit" di panel properti (muncul bila ada edit). Menulis geseran (selisih posisi keping terhadap posisi dasar), warna per keping (warna langsung 0x2RRGGBB), dan menghapus keping yang disembunyikan; pemetaan baris-ke-node seperti label. Submodel yang dipakai berkali-kali disalin menjadi berkas khusus instans (`nama_editN.ldr`) supaya instans lain tidak ikut berubah. Teruji dengan MPD dua instans submodel: posisi, warna, hapus, dan salinan benar.
- Tidak ikut: warna actor keseluruhan, tanda roda/depan, jalur, suara (khusus scene); rotasi keping tidak ada di Edit brick. Belum diuji: membuka hasil unduhan di editor/viewer sungguhan, model besar (Cafe Corner) dan alur unduh di browser nyata (agent-browser membatalkan unduhan).
- Tambahan penting: `node --check` pada berkas modul bisa meloloskan kesalahan; periksa modul dengan salinan .mjs. Penulisan lewat heredoc bisa menghilangkan backslash di regex (periksa hasilnya).

**Batasan yang dikerjakan (2026-10-21)**
- Menghindar: kendaraan berjalur yang terhalang >0,8 dtk menggeser ke samping selebar dirinya bila ruang kosong, lalu kembali ke jalur saat bebas (path.js stepDetour). Teruji: van menunggu 1,5 dtk di depan truk, menyamping 395 LDU, lewat, kembali ke jalur. Bila kedua sisi penuh tetap menunggu lalu menembus sesuai "Sabar".
- Lampu belakang merah (selalu di tema gelap) dan lampu rem lebih besar/terang saat Spasi/mundur atau kendaraan berjalur berhenti/terhalang.
- Layar sempit: diuji di 390x844. Perbaikan: topbar ringkas (merek jadi ikon), toolstrip dapat digulir, bar petunjuk diringkas, panel samping menumpuk (maks 20vh), Main memenuhi layar (baris #app dikunci), HUD ringkas. Bug lama: di Main baris grid #app bergeser (footer membesar) - kini dikunci per baris. Belum: kontrol sentuh (WASD butuh keyboard), uji di ponsel asli.
- TIDAK dikerjakan, alasan: (1) arah depan model miring di luar sumbu: roda dikenali dengan sumbu dunia x/y/z sehingga model miring butuh rotasi model (bukan sekadar sudut depan); deteksi H4 (poros roda + kaca depan) sudah memperbaiki kasus sejajar sumbu. Solusi bila ada: putar model di editor. (2) decal LDraw/Studio: model .io contoh (hatchback) berisi ImageResource/*.png tetapi model.ldr tidak merujuknya (gambar milik buku instruksi), jadi tidak ada format dekal Studio yang bisa dipetakan dan diuji. (3) lampu jalan: tidak ada penanda andal part lampu jalan di model; hanya lampu kendaraan.

**Actor Orang (minifig) + lompat - 2026-10-21**
- scene/person.js: jenis "Orang" (internal: kind 'vehicle' + `motion:'person'`, dipilih lewat Jenis > Orang atau Model bawaan > Orang (minifig) yang menambah minifig standar LDraw). Rangka dikenali dari nama part (kaki 3816/3817, lengan 3818/3819, tangan 3820); diputar di pinggul/bahu mengelilingi sumbu tegak lurus arah depan; ayunan mengikuti jarak tempuh; pose lengan naik/kaki menekuk saat di udara. Kontrol: W/S maju-mundur, A/D berputar, Shift lari, Spasi lompat (edge-trigger). Tinggi lompat 1,1x tinggi badan, kecepatan jalan 1,9x / lari 3,6x tinggi per detik; benda yang puncaknya < tinggi langkah (30% tinggi badan) tidak menghalangi dan dapat diinjak (mendarat di atasnya). Jalur/titik tunggu/menghindar dipakai ulang (animasi dari kecepatan pelari). Speedometer: Jalan/Lari/Lompat, angka x6 km/jam. Disimpan/dimuat/undo/duplikat membawa `motion`.
- Teruji: 2 kaki, 2 lengan, 2 tangan terdeteksi; berjalan dengan tombol W (ayunan terlihat), lompat (puncak ±108 LDU, 0,75 dtk, lengan terangkat), jalur otomatis (fase animasi naik), simpan-muat, keluar Play (pose dikembalikan).
- Belum: suara langkah, kaki menekuk lutut, kamera ikut tinggi lompatan, minifig yang bagian badannya tergabung dalam submodel yang diputar, orang dengan part tidak standar (mis. kaki 970c00), mendarat di atap benda tinggi, tabrakan antar orang. Arah depan bawaan +Z (benar untuk minifig LDraw); model lain pilih lewat "Depan". Wizard Atur kendaraan tidak berlaku untuk orang.

**Orang: jubah, naik kendaraan (F), lompat gaya GTA, rekam - 2026-10-22**
- Jubah: part jubah dikenali dari katalog (cape/cloak) atau 4524/522. Jubah dilenturkan lewat pergeseran titik (makin ke bawah makin besar putaran di leher; mengembang ke belakang menurut kecepatan + kibasan), geometri disalin per actor dan dikembalikan saat Play selesai. Ayunan lengan ke belakang dibatasi 0,1 rad dan kaki 0,28 rad bila ada jubah (ke depan penuh) agar tidak menembus. Opsi "Orang berjubah" (4524) untuk uji. Model .io pengguna (Loft-my minifigure): di browser uji komponen bl_* (torso, kepala, rambut) dan 103435c01/bl_5501 tidak termuat; legs 73200b-f1 diurai io.js menjadi 3815b/3816c/3817c sehingga kaki dan lengan terdeteksi. Jubah sebenarnya di model itu belum teruji (tidak termuat di uji saya).
- Lompat gaya GTA: sudah ada dan teruji numerik: kotak 76 LDU (orang 100) bisa dilompati dan diinjak lalu turun di sisi lain; kotak 148 LDU menghalangi (tidak tembus).
- Naik/turun kendaraan: F di dekat kendaraan (jangkauan max(70, 0,9 x tinggi badan) dari tepi kotak) -> orang duduk di kursi kiri depan dengan pose duduk (terlihat lewat kaca), pemain berpindah ke kendaraan; F lagi -> turun di sisi pengemudi/penumpang/belakang yang bebas. Orang duduk tidak ikut tabrakan dan jalurnya dilewati; dikecilkan bila lebih tinggi dari setengah kabin. HUD: chip "F: masuk <nama>" / "F: turun". Teruji: masuk, mengemudi (59 km/jam), posisi orang di dalam kotak van. Belum: turun (tombol F kedua) belum diuji visual, tidak ada animasi berjalan ke pintu, kursi tetap kiri depan (tidak per model), kendaraan yang sudah ditumpangi tidak bisa dimasuki orang lain.
- Laporan "rekam orang berjalan patah-patah": tidak bisa direproduksi (rekam 1920x1080 di scene kota: 29,9 fps). Penyebab yang diperbaiki: lentur jubah mengalokasikan objek per titik tiap frame (bisa puluhan ribu titik) -> kini skalar tanpa alokasi. Bila masih patah: minta tangkapan layar F3 saat merekam (CPU/GPU ms) dan ukuran jendela.

**Jubah part Studio (Loft-my minifigure- classic.io) - 2026-10-22**
- Penyebab "masih tembus": jubah di model itu adalah `103435c01.dat` (part Studio/BrickLink bertipe "Model", bukan part LDraw), jadi tidak masuk daftar keping dan tidak dikenali katalog. Kini `findLooseCape` (scene/person.js) mengenalinya dari bentuk: anak langsung model, pusat di belakang badan, naik dari dada sampai di bawah pinggang (tinggi >= 1,2x torso), sejajar badan; nama torso/kepala/rambut/anggota badan dan deskripsi senjata/sayap/ransel dikecualikan (pedang 21459 sempat terpilih). Teruji dengan file pengguna: jubah terdeteksi, mengembang ke belakang saat berjalan, lengan hanya berayun ke depan, kaki 2 + lengan 2 + tangan 2 terdeteksi.
- Batas: jubah diam (pose berdiri) bisa saja sudah bersinggungan dengan lengan karena bentuknya statis dari model; yang dicegah hanya tembusan saat bergerak. Heuristik bisa keliru pada jubah yang tidak menutupi dada-ke-pinggang atau bila ada part lain yang mirip.
