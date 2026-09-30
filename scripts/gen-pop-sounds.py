# Efek suara "pop" bawaan (pop4-pop9), disintesis sendiri lewat model fisik sederhana -
# bukan rekaman diunduh dari internet, karena lisensi pakai-ulangnya tidak bisa dipastikan
# dalam sesi ini. Dua keluarga suara, sesuai yang diminta:
#   - Klik keyboard mekanis (transien tinggi pendek, nyaris tanpa dengung badan)
#   - Ketukan kayu: balok kayu diadu ("stak"/clack, badan beresonansi INHARMONIK - itu yang
#     membuat kayu terdengar seperti kayu, bukan lonceng) dan kayu diletakkan (fundamental
#     lebih rendah, serangan lebih lembut, nyaris tanpa dengung)
# Model fisiknya: ledakan noise tersaring pendek (kontak/serangan) + beberapa nada sinus yang
# meluruh sendiri-sendiri pada rasio TIDAK harmonik terhadap fundamental (mode getar balok
# kayu nyata memang tidak berbanding bilangan bulat rapi seperti dawai/lonceng).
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
    # one-pole lowpass lalu highpass berurutan - band-limit murah, cukup untuk transien pendek.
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

def soft_clip(x, amount=0.6):
    return np.tanh(x * (1 + amount)) / np.tanh(1 + amount)

def make_knock(fundamental, partial_ratios, partial_decays, partial_gains,
               noise_dur, noise_freq, noise_q, noise_gain, noise_tau,
               warmth=0.3, seed=0):
    """Serangan (noise tersaring) + badan (sinus yang meluruh pada rasio tak-harmonik
    terhadap fundamental) - satu fungsi untuk klik keyboard maupun ketukan kayu, dibedakan
    murni lewat parameter (fundamental rendah + rasio lebih rapat = kayu; fundamental tinggi
    + badan nyaris nol = keyboard)."""
    body_dur = max(partial_decays) * 6 if partial_decays else 0.01
    n = int(SR * body_dur)
    t = np.arange(n) / SR
    body = np.zeros(n)
    for ratio, tau, gain in zip(partial_ratios, partial_decays, partial_gains):
        body += np.sin(2 * np.pi * fundamental * ratio * t) * env_exp(n, SR * tau) * gain

    nb = noise_burst(noise_dur, noise_freq, noise_q, seed=seed)
    nb *= env_exp(len(nb), SR * noise_tau) * noise_gain

    n_total = max(n, len(nb)) + 200
    out = np.zeros(n_total)
    out[:n] += body
    out[:len(nb)] += nb

    out = soft_clip(out, warmth)
    fade = min(400, len(out))
    out[-fade:] *= np.linspace(1, 0, fade)
    peak = np.max(np.abs(out)) or 1
    out = out / peak * 0.9
    return out.astype(np.float32)

RECIPES = {
    # --- Klik keyboard mekanis ---
    'pop4': dict(  # tactile click: tajam, pendek, nyaris tanpa dengung badan
        fundamental=1900, partial_ratios=[1.0], partial_decays=[0.006], partial_gains=[0.35],
        noise_dur=0.012, noise_freq=3400, noise_q=1.8, noise_gain=0.6, noise_tau=0.005,
        warmth=0.2,
    ),
    'pop5': dict(  # "thock" switch: lebih dalam & teredam, gaya keyboard ASMR yang populer
        fundamental=560, partial_ratios=[1.0, 1.8], partial_decays=[0.02, 0.012], partial_gains=[0.55, 0.25],
        noise_dur=0.02, noise_freq=1300, noise_q=1.3, noise_gain=0.4, noise_tau=0.008,
        warmth=0.4,
    ),
    # --- Balok kayu diadu ("stak"/clack) - badan tak-harmonik, cukup ber-dengung ---
    'pop6': dict(  # cerah/lebih ringan
        fundamental=1250, partial_ratios=[1.0, 2.3, 3.7], partial_decays=[0.05, 0.03, 0.018],
        partial_gains=[0.5, 0.3, 0.15],
        noise_dur=0.01, noise_freq=2600, noise_q=1.4, noise_gain=0.35, noise_tau=0.006,
        warmth=0.3,
    ),
    'pop7': dict(  # lebih rendah & hangat
        fundamental=850, partial_ratios=[1.0, 2.4, 3.9], partial_decays=[0.065, 0.04, 0.022],
        partial_gains=[0.55, 0.3, 0.15],
        noise_dur=0.012, noise_freq=1900, noise_q=1.3, noise_gain=0.32, noise_tau=0.007,
        warmth=0.4,
    ),
    # --- Kayu diletakkan di permukaan - fundamental rendah, serangan lembut, dengung singkat ---
    'pop8': dict(  # lembut
        fundamental=300, partial_ratios=[1.0, 2.1], partial_decays=[0.06, 0.03], partial_gains=[0.6, 0.2],
        noise_dur=0.018, noise_freq=700, noise_q=1.0, noise_gain=0.22, noise_tau=0.012,
        warmth=0.45,
    ),
    'pop9': dict(  # padat/lebih berat
        fundamental=220, partial_ratios=[1.0, 2.0], partial_decays=[0.08, 0.04], partial_gains=[0.65, 0.2],
        noise_dur=0.022, noise_freq=550, noise_q=1.0, noise_gain=0.25, noise_tau=0.014,
        warmth=0.5,
    ),
}

out_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'audio')
os.makedirs(out_dir, exist_ok=True)
for name, params in RECIPES.items():
    seed = abs(hash(name)) % 1000
    samples = make_knock(seed=seed, **params)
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
