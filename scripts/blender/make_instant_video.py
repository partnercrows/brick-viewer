"""Rakit video Instant Snap dari instant.json (hasil render_assembly.py --instant): hard cut + orbit showcase + audio.

  python scripts/blender/make_instant_video.py <folder-png> <keluaran.mp4>

Tiap still ditahan 0.7-0.9 dtk (hard cut, tanpa transisi), lalu frame orbit 24 fps. Audio: satu 'ctak ctak' tepat di tiap
potongan + Fairy Dust di awal orbit, tanpa musik. Hanya ffmpeg + numpy.
"""
import json, os, subprocess, sys, wave
import numpy as np

SR = 48000
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
png_dir, out_mp4 = sys.argv[1], sys.argv[2]
m = json.load(open(os.path.join(png_dir, 'instant.json')))
fps = m['fps']

# --- daftar konkat ffmpeg + waktu potongan -----------------------------------------------------------------
lines, cut_times, t = [], [], 0.0
for s in m['snaps']:
    cut_times.append(t)
    lines += ["file '%s'" % s['file'].replace('\\', '/'), 'duration %.3f' % s['hold']]
    t += s['hold']
orbit_start = t
for f in m['orbit']:
    lines += ["file '%s'" % f.replace('\\', '/'), 'duration %.5f' % (1.0 / fps)]
    t += 1.0 / fps
if m['orbit']:
    lines.append("file '%s'" % m['orbit'][-1].replace('\\', '/'))   # ffmpeg concat: baris terakhir tanpa duration
else:
    lines.append("file '%s'" % m['snaps'][-1]['file'].replace('\\', '/'))
total = t
lst = os.path.join(png_dir, 'concat.txt')
open(lst, 'w', encoding='utf-8').write('\n'.join(lines) + '\n')

# --- audio ---------------------------------------------------------------------------------------------------
def load(path):
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-f', 'f32le', '-ac', '1', '-ar', str(SR), '-'],
                         capture_output=True, check=True).stdout
    a = np.frombuffer(raw, dtype=np.float32)
    return a / max(1e-6, np.abs(a).max())
ctak = load(os.path.join(ROOT, 'audio', 'ctak ctak.mp3'))
fairy = load(os.path.join(ROOT, 'audio', 'Fairy Dust.mp3'))
mix = np.zeros(int((total + 3) * SR), dtype=np.float32)
rng = np.random.default_rng(7)
for ct in cut_times:
    i = int(ct * SR); g = 0.85 + 0.15 * rng.random()
    mix[i:i + len(ctak)] += ctak * g
if m['orbit']:
    i = int(orbit_start * SR); mix[i:i + len(fairy)] += fairy * 0.5
mix = mix[:int(total * SR)]
mix = mix / max(1e-6, np.abs(mix).max()) * 0.89
raw_wav = os.path.join(png_dir, 'audio.raw.wav'); wav = os.path.join(png_dir, 'audio.wav')
with wave.open(raw_wav, 'wb') as w:
    w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR)
    w.writeframes((np.clip(mix, -1, 1) * 32767).astype('<i2').tobytes())
subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', raw_wav, '-af',
                'acompressor=threshold=-26dB:ratio=5:attack=1:release=60:makeup=6,loudnorm=I=-16:TP=-1.5:LRA=7,alimiter=limit=0.84:level=disabled',
                '-ar', str(SR), wav], check=True)

# --- video ---------------------------------------------------------------------------------------------------
subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', lst, '-i', wav,
                '-vf', 'fps=%d,format=yuv420p' % fps, '-c:v', 'libx264', '-crf', '14', '-c:a', 'aac', '-b:a', '192k',
                '-shortest', out_mp4], check=True)
print('selesai: %d potongan + %d frame orbit, %.1f dtk -> %s' % (len(m['snaps']), len(m['orbit']), total, out_mp4))
