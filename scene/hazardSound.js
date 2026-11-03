// Suara sintetis untuk rintangan bergerak (kapak, gerigi, penggiling) dan saat kendaraan hancur.
// Memakai AudioContext dan simpul master milik VehicleAudio supaya ikut bisu dan ikut terekam.
export class HazardSound {
  constructor(audio) { this.audio = audio; this.noise = null; }

  get ok() { return !!(this.audio.ctx && this.audio.master && this.audio.ctx.state === 'running'); }

  noiseBuf() {
    if (!this.noise) {
      const ctx = this.audio.ctx;
      const b = ctx.createBuffer(1, ctx.sampleRate * 1.5, ctx.sampleRate);
      const d = b.getChannelData(0);
      for (let i = 0; i < d.length; i += 1) d[i] = Math.random() * 2 - 1;
      this.noise = b;
    }
    return this.noise;
  }

  // Letupan derau melalui filter; frekuensi menyapu dari f0 ke f1.
  burst({ dur = 0.3, f0 = 800, f1 = 800, q = 1, type = 'bandpass', gain = 0.5, attack = 0.01, delay = 0 }) {
    const ctx = this.audio.ctx;
    const t = ctx.currentTime + delay;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuf();
    src.loop = true;
    const f = ctx.createBiquadFilter();
    f.type = type; f.Q.value = q;
    f.frequency.setValueAtTime(f0, t);
    f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f); f.connect(g); g.connect(this.audio.master);
    src.start(t, Math.random()); src.stop(t + dur + 0.05);
  }

  // Nada logam (denting) dari beberapa sinus tidak harmonis.
  clang({ base = 520, gain = 0.3, dur = 0.7, delay = 0 }) {
    const ctx = this.audio.ctx;
    const t = ctx.currentTime + delay;
    [1, 1.62, 2.76, 4.1].forEach((r, i) => {
      const o = ctx.createOscillator();
      o.type = 'sine'; o.frequency.value = base * r;
      const g = ctx.createGain();
      g.gain.setValueAtTime(gain / (i + 1), t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur / (1 + i * 0.4));
      o.connect(g); g.connect(this.audio.master);
      o.start(t); o.stop(t + dur + 0.05);
    });
  }

  whoosh(g = 1) { this.burst({ dur: 0.45, f0: 400, f1: 2400, q: 0.8, gain: 0.5 * g, attack: 0.18 }); }
  axeHit(g = 1) { this.whoosh(g); this.clang({ base: 330 + Math.random() * 60, gain: 0.18 * g, dur: 0.5, delay: 0.12 }); }
  saw(g = 1) {
    this.burst({ dur: 0.12, f0: 3500 + Math.random() * 1500, f1: 1800, q: 4, gain: 0.35 * g, attack: 0.004 });
    this.clang({ base: 900 + Math.random() * 400, gain: 0.05 * g, dur: 0.15 });
  }
  grind(g = 1) {
    this.burst({ dur: 0.22, f0: 260, f1: 110, q: 1.2, type: 'lowpass', gain: 0.6 * g, attack: 0.02 });
    this.burst({ dur: 0.14, f0: 1400, f1: 500, q: 2, gain: 0.25 * g, attack: 0.005, delay: 0.05 });
  }
  rocket(g = 1) {
    this.burst({ dur: 2.6, f0: 200, f1: 1600, q: 0.6, type: 'lowpass', gain: 0.8 * g, attack: 0.25 });
    this.burst({ dur: 2.6, f0: 900, f1: 3000, q: 0.9, gain: 0.35 * g, attack: 0.4 });
  }
  splash(g = 1) {
    this.burst({ dur: 0.7, f0: 1200, f1: 3500, q: 0.7, gain: 0.5 * g, attack: 0.05 });
    this.burst({ dur: 0.5, f0: 600, f1: 300, q: 0.8, type: 'lowpass', gain: 0.3 * g, attack: 0.02 });
  }
  sizzle(g = 1) {
    for (let i = 0; i < 6; i += 1) this.burst({ dur: 0.12, f0: 4000 + Math.random() * 2000, f1: 2500, q: 3, gain: 0.2 * g, attack: 0.004, delay: i * 0.09 });
    this.burst({ dur: 0.9, f0: 200, f1: 80, q: 1, type: 'lowpass', gain: 0.5 * g, attack: 0.02 });
  }
  ding(g = 1) {
    this.clang({ base: 880, gain: 0.25 * g, dur: 0.8 });
    this.clang({ base: 1318, gain: 0.15 * g, dur: 0.6, delay: 0.1 });
  }
  whistle(g = 1) { this.burst({ dur: 1.3, f0: 3000, f1: 500, q: 6, gain: 0.35 * g, attack: 0.5 }); }
  boom(g = 1) {
    this.burst({ dur: 1.2, f0: 160, f1: 35, q: 0.8, type: 'lowpass', gain: 1.2 * g, attack: 0.01 });
    this.burst({ dur: 0.8, f0: 1500, f1: 200, q: 0.7, gain: 0.7 * g, attack: 0.01 });
  }
  crash(g = 1) {
    this.burst({ dur: 0.9, f0: 1800, f1: 200, q: 0.7, gain: 0.9 * g, attack: 0.01 });
    this.burst({ dur: 0.6, f0: 300, f1: 60, q: 0.8, type: 'lowpass', gain: 1 * g, attack: 0.01 });
    [0, 0.07, 0.15, 0.28, 0.4].forEach((d, i) => this.clang({ base: 260 + i * 130 + Math.random() * 80, gain: 0.2 * g, dur: 0.4, delay: d }));
  }
}
