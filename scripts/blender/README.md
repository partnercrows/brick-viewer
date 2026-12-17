# Render rakitan dengan Blender (tampilan foto/CGI)

Aplikasi tetap menjadi otak rakitan; Blender hanya merender.

1. Pasang Blender 3.6+ atau 4.x (gratis, blender.org). Cycles memakai GPU NVIDIA lewat OptiX/CUDA bila ada.
2. Ekspor dari aplikasi (model harus berada di dalam folder repo):
   `node scripts/export-blender.mjs "City Lorry 6.io" out/lorry --fps 30`
   Menghasilkan `out/lorry/scene.glb` + `anim.json` (pose tiap keping per frame, sama persis dengan viewer).
3. Satu frame uji dulu (cepat):
   `blender -b -P scripts/blender/render_assembly.py -- --scene out/lorry --out out/lorry-png --still 60 --samples 48`
4. Semua frame, lalu video:
   `blender -b -P scripts/blender/render_assembly.py -- --scene out/lorry --out out/lorry-png`
   `ffmpeg -framerate 30 -i out/lorry-png/frame_%05d.png -c:v libx264 -pix_fmt yuv420p -crf 14 lorry.mp4`

Frame yang sudah ada dilewati, jadi render yang terputus bisa dilanjutkan. Opsi lain (`--res`, `--margin`, `--dof`, `--azimuth`,
`--elevation`, `--engine`) ada di komentar awal `render_assembly.py`.

## Kecepatan (GTX 1650 4 GB, OptiX, model uji 7 keping, 16 sampel + denoise)

| Resolusi | Detik/frame |
|---|---|
| 540x675 | ±6 |
| 1080x1350 | ±20 |

Klip 15 dtk @30 fps = 450 frame: ±45 menit (540x675) atau ±2,5 jam (1080x1350). Instant Snap (belasan still) hanya hitungan menit.
Penting: jalankan SATU proses Blender pada satu waktu. Dua render bersamaan berebut GPU dan membuat keduanya 5-10x lebih lambat.
Pengungkit kecepatan: `--samples`, `--res`, `--nocatcher` (-40%), `--transbounces 4`, fps lebih rendah saat ekspor (`--fps 24`).
Model besar (ratusan keping) menambah waktu sinkronisasi per frame; ukur dengan satu `--still` dulu.

## Audio dan video akhir

Suara: satu "ctak ctak" (audio/ctak ctak.mp3) tiap keping mendarat + Fairy Dust di akhir, tanpa musik latar.
```
python scripts/blender/make_audio.py out/lorry out/lorry-audio.wav
ffmpeg -framerate 24 -i out/lorry-png/frame_%05d.png -i out/lorry-audio.wav -c:v libx264 -pix_fmt yuv420p -crf 14 -c:a aac -b:a 192k -shortest lorry.mp4
```
Level audio akhir ±-21 LUFS: klik pendek dan jarang tidak bisa lebih keras tanpa dihancurkan.
Watermark sengaja tidak ada di jalur ini (ditimpa manual belakangan).
