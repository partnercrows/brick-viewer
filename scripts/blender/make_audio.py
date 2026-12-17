"""Audio rakit: satu 'ctak ctak' tiap keping mendarat + Fairy Dust di akhir, dari anim.json hasil export-blender.

  python scripts/blender/make_audio.py <folder-ekspor> <audio-keluaran.wav> [--start 0 --end 40.3] [--no-fairy]
  ffmpeg -i video.mp4 -i audio.wav -c:v copy -c:a aac -b:a 192k -shortest final.mp4

Waktu pendaratan = frame pertama setelah matriks keping sampai pada pose akhirnya dan tidak bergerak lagi, jadi persis
sama dengan yang terlihat di video. --start/--end memotong (detik) untuk klip pendek.
Tanpa musik latar (pilihan pengguna). Hanya numpy + ffmpeg. Hasil sudah di-master (±-21 LUFS, TP -1.5).
"""
import json, os, subprocess, sys, wave
import numpy as np

SR = 48000
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))

def arg(name, default=None, flag=False):
    k = '--' + name
    if k in sys.argv:
        return True if flag else sys.argv[sys.argv.index(k) + 1]
    return False if flag else default

def load(path):
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-f', 'f32le', '-ac', '1', '-ar', str(SR), '-'],
                         capture_output=True, check=True).stdout
    return np.frombuffer(raw, dtype=np.float32)

pos = [a for a in sys.argv[1:] if not a.startswith('--')]
scene_dir, out_wav = pos[0], pos[1]
anim = json.load(open(os.path.join(scene_dir, 'anim.json')))
frames, fps = anim['frames'], anim['fps']
final = np.array(frames[-1]['m'])                      # (parts, 16)
moved = np.stack([np.abs(np.array(f['m']) - final).max(axis=1) for f in frames])   # (frames, parts)
eps = 0.05                                             # LDU: di bawah ini dianggap sudah di tempat
land = []
for p in range(moved.shape[1]):
    far = np.where(moved[:, p] > eps)[0]
    if len(far) == 0:
        continue                                       # keping yang tidak pernah bergerak: tidak ada bunyi
    land.append((far[-1] + 1) / fps)
land = np.array(sorted(land))

start = float(arg('start', 0)); end = float(arg('end', anim['duration']))
ctak = load(os.path.join(ROOT, 'audio', 'ctak ctak.mp3'))
ctak = ctak / max(1e-6, np.abs(ctak).max())
fairy = None if arg('no-fairy', flag=True) else load(os.path.join(ROOT, 'audio', 'Fairy Dust.mp3'))

n = int((end - start) * SR)
mix = np.zeros(n + SR * 3, dtype=np.float32)
rng = np.random.default_rng(7)                         # tetap: render ulang menghasilkan audio yang sama
for t in land:
    if t < start or t > end:
        continue
    i = int((t - start) * SR)
    g = 0.8 + 0.2 * rng.random()                       # variasi halus antar klik, bukan identik
    mix[i:i + len(ctak)] += ctak * g
if fairy is not None and len(land) and start <= land[-1] <= end:
    i = int((land[-1] - start) * SR) + int(0.15 * SR)  # sparkle sesaat setelah keping terakhir mendarat
    mix[i:i + len(fairy)] += fairy / max(1e-6, np.abs(fairy).max()) * 0.5
mix = mix[:n + (SR if fairy is not None else 0)]
peak = np.abs(mix).max()
if peak > 0:
    mix = mix / peak * 0.89                            # sekitar -1 dBFS
pcm = (np.clip(mix, -1, 1) * 32767).astype('<i2')
raw_wav = out_wav + '.raw.wav'
with wave.open(raw_wav, 'wb') as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR); w.writeframes(pcm.tobytes())
# Mastering: kompresor ringan + loudnorm + limiter true-peak. Klik pendek dan jarang secara fisik berhenti di sekitar
# -21 LUFS tanpa dihancurkan (soft-clip hanya +0.8 dB dengan distorsi), jadi targetnya bersih, bukan keras.
subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', raw_wav, '-af',
                'acompressor=threshold=-26dB:ratio=5:attack=1:release=60:makeup=6,loudnorm=I=-16:TP=-1.5:LRA=7,alimiter=limit=0.84:level=disabled',
                '-ar', str(SR), out_wav], check=True)
os.remove(raw_wav)
print('pendaratan: %d ctak antara %.2f-%.2f dtk -> %s' % (len([t for t in land if start <= t <= end]), start, end, out_wav))
