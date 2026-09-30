# Membuat 6 efek suara "pop" baru (pop4-pop9), disintesis sendiri (bukan rekaman orang lain
# yang statusnya belum tentu jelas untuk dipakai ulang) - lewat kombinasi ledakan noise
# tersaring (transien "klik") + nada sinus rendah yang melengkung turun ("tubuh" pop), dengan
# ekor peluruhan lebih lembut dan sedikit kehangatan (soft-clip halus, low-pass ringan) supaya
# terasa lebih ASMR: bulat dan memuaskan, bukan tajam/berisik seperti klik sintetis bawaan.
import tempfile
import numpy as np
import subprocess, os

SR = 44100

def env_exp(n, tau_samples):
    return np.exp(-np.arange(n) / max(tau_samples, 1))

def noise_burst(dur, center_freq, q, sr=SR, seed=0):
    rng = np.random.default_rng(seed)
    n = int(sr * dur)
    x = rng.uniform(-1, 1, n)
    # bandpass sederhana lewat dua one-pole (murah, cukup untuk transien pendek begini)
    w0 = 2 * np.pi * center_freq / sr
    bw = w0 / max(q, 0.3)
    b, a = [bw], [1, -(1 - bw)]
    lo = np.zeros(n)
    prev = 0.0
    for i in range(n):
        prev = a[1] * -prev + b[0] * x[i] if False else prev
    # one-pole lowpass lalu highpass berurutan (band-limit murah tapi efektif untuk noise pendek)
    def lowpass(sig, cutoff):
        alpha = np.clip(2 * np.pi * cutoff / sr, 0, 1)
        out = np.zeros_like(sig)
        acc = 0.0
        for i, v in enumerate(sig):
            acc += alpha * (v - acc)
            out[i] = acc
        return out
    def highpass(sig, cutoff):
        return sig - lowpass(sig, cutoff)
    band = lowpass(x, center_freq * 1.6)
    band = highpass(band, center_freq * 0.5)
    return band

def sine_thock(dur, f0, f1, sr=SR):
    n = int(sr * dur)
    t = np.arange(n) / sr
    freq = f0 * (f1 / f0) ** (t / max(dur, 1e-6))
    phase = 2 * np.pi * np.cumsum(freq) / sr
    return np.sin(phase)

def soft_clip(x, amount=0.6):
    return np.tanh(x * (1 + amount)) / np.tanh(1 + amount)

def make_pop(noise_dur, noise_freq, noise_q, noise_gain, noise_tau,
             thock_dur, f0, f1, thock_gain, thock_tau,
             tail_gain=0.0, tail_delay=0.018, warmth=0.35, seed=0):
    total = max(noise_dur, thock_dur) + tail_delay + 0.05
    n_total = int(SR * total)
    out = np.zeros(n_total)

    nb = noise_burst(noise_dur, noise_freq, noise_q, seed=seed)
    nb *= env_exp(len(nb), SR * noise_tau) * noise_gain
    out[:len(nb)] += nb

    th = sine_thock(thock_dur, f0, f1)
    th *= env_exp(len(th), SR * thock_tau) * thock_gain
    out[:len(th)] += th

    if tail_gain > 0:
        d = int(SR * tail_delay)
        tail = np.zeros(n_total)
        tail[d:d+len(th)] += th * tail_gain
        out += tail

    out = soft_clip(out, warmth)
    # fade out ekor kecil biar tidak klik di ujung berkas
    fade = min(400, len(out))
    out[-fade:] *= np.linspace(1, 0, fade)
    peak = np.max(np.abs(out)) or 1
    out = out / peak * 0.9
    return out.astype(np.float32)

RECIPES = {
    # dur_noise, f_noise, Q, g_noise, tau_noise, dur_thock, f0, f1, g_thock, tau_thock, tail_gain, tail_delay, warmth
    'pop4': dict(noise_dur=0.05, noise_freq=1000, noise_q=1.4, noise_gain=0.35, noise_tau=0.012,
                 thock_dur=0.09, f0=180, f1=70, thock_gain=0.55, thock_tau=0.022,
                 tail_gain=0.0, warmth=0.3),   # "poof" lembut, rendah, airy
    'pop5': dict(noise_dur=0.035, noise_freq=1400, noise_q=1.1, noise_gain=0.3, noise_tau=0.008,
                 thock_dur=0.13, f0=140, f1=55, thock_gain=0.75, thock_tau=0.032,
                 tail_gain=0.0, warmth=0.45),  # "thonk" dalam & bulat
    'pop6': dict(noise_dur=0.03, noise_freq=2200, noise_q=1.6, noise_gain=0.4, noise_tau=0.007,
                 thock_dur=0.05, f0=260, f1=140, thock_gain=0.4, thock_tau=0.014,
                 tail_gain=0.0, warmth=0.25),  # "tok" ringan & cepat, mirip klik lidah ASMR
    'pop7': dict(noise_dur=0.045, noise_freq=900, noise_q=1.2, noise_gain=0.28, noise_tau=0.014,
                 thock_dur=0.16, f0=200, f1=60, thock_gain=0.6, thock_tau=0.045,
                 tail_gain=0.0, warmth=0.4),   # "bloop" - nada melengkung turun lebih panjang
    'pop8': dict(noise_dur=0.04, noise_freq=1600, noise_q=1.3, noise_gain=0.35, noise_tau=0.009,
                 thock_dur=0.08, f0=220, f1=90, thock_gain=0.5, thock_tau=0.02,
                 tail_gain=0.22, tail_delay=0.02, warmth=0.35),  # snap-click + gema kecil
    'pop9': dict(noise_dur=0.05, noise_freq=750, noise_q=1.0, noise_gain=0.3, noise_tau=0.016,
                 thock_dur=0.11, f0=160, f1=65, thock_gain=0.65, thock_tau=0.028,
                 tail_gain=0.0, warmth=0.55),  # "puk" hangat, paling lembut/paling ASMR
}

out_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'audio')
os.makedirs(out_dir, exist_ok=True)
for name, params in RECIPES.items():
    seed = abs(hash(name)) % 1000
    samples = make_pop(seed=seed, **params)
    raw_full = os.path.join(tempfile.gettempdir(), f'_{name}.f32')
    samples.tofile(raw_full)
    mp3_path = os.path.join(out_dir, f'{name}.mp3')
    subprocess.run([
        'ffmpeg', '-y', '-f', 'f32le', '-ar', str(SR), '-ac', '1', '-i', raw_full,
        '-codec:a', 'libmp3lame', '-q:a', '4', mp3_path,
    ], check=True, capture_output=True)
    os.remove(raw_full)
    size = os.path.getsize(mp3_path)
    print(f'{name}.mp3 -> {size} bytes, dur~{len(samples)/SR:.3f}s')
