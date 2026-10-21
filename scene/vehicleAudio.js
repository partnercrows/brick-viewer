// Suara kendaraan (docs/GAME_MODE_DESIGN.md §9): Web Audio, satu "suara" per kendaraan.
//
// Sampel diunggah pengguna dan disimpan di pustaka scene (id -> { name, mime, data base64 }).
// Tiap kendaraan memilih sampel untuk slot mesin (loop, pitch mengikuti kecepatan), idle,
// klakson, dan rem. Slot mesin yang kosong dibunyikan oleh mesin sintetis sederhana (osilator
// + filter) supaya fitur ini bisa dicoba sebelum ada sampel. Suara bersifat spasial: pendengar
// mengikuti kamera. Keluaran juga dibagi ke `stream` (MediaStream) untuk perekam video.
import * as THREE from 'three';

// Suara bawaan (audio/vehicles, dibuat oleh scripts/gen-vehicle-sounds.mjs). Id diawali "builtin:".
export const BUILTIN = {
  'builtin:truck_engine': { name: 'Truk/bus diesel - mesin', url: 'audio/vehicles/truck_engine.wav' },
  'builtin:truck_idle': { name: 'Truk/bus diesel - idle', url: 'audio/vehicles/truck_idle.wav' },
  'builtin:truck_horn': { name: 'Truk - klakson udara', url: 'audio/vehicles/truck_horn.wav' },
  'builtin:bus_horn': { name: 'Bus - klakson', url: 'audio/vehicles/bus_horn.wav' },
  'builtin:car_engine': { name: 'Mobil - mesin', url: 'audio/vehicles/car_engine.wav' },
  'builtin:car_idle': { name: 'Mobil - idle', url: 'audio/vehicles/car_idle.wav' },
  'builtin:car_horn': { name: 'Mobil - klakson', url: 'audio/vehicles/car_horn.wav' },
  'builtin:motorcycle_engine': { name: 'Motor - mesin', url: 'audio/vehicles/motorcycle_engine.wav' },
  'builtin:motorcycle_idle': { name: 'Motor - idle', url: 'audio/vehicles/motorcycle_idle.wav' },
  'builtin:motorcycle_horn': { name: 'Motor - klakson', url: 'audio/vehicles/motorcycle_horn.wav' },
  'builtin:boat_engine': { name: 'Perahu - mesin', url: 'audio/vehicles/boat_engine.wav' },
  'builtin:boat_idle': { name: 'Perahu - idle', url: 'audio/vehicles/boat_idle.wav' },
  'builtin:boat_horn': { name: 'Perahu - peluit', url: 'audio/vehicles/boat_horn.wav' },
  'builtin:plane_engine': { name: 'Pesawat - mesin baling-baling', url: 'audio/vehicles/plane_engine.wav' },
  'builtin:plane_idle': { name: 'Pesawat - idle', url: 'audio/vehicles/plane_idle.wav' },
  'builtin:brake': { name: 'Rem berdecit', url: 'audio/vehicles/brake.wav' },
  // Rekaman milik pengguna (audio/*.mp3) dan loop yang diturunkan darinya (scripts/make-loops.mjs).
  'builtin:rec_truck_engine': { name: 'Truk - mesin (rekamanmu)', url: 'audio/vehicles/truck_engine_real.wav' },
  'builtin:rec_truck_horn': { name: 'Truk - klakson (rekamanmu)', url: 'audio/truck-horn.mp3' },
  'builtin:rec_car_horn': { name: 'Mobil - klakson (rekamanmu)', url: 'audio/car-horn.mp3' },
  'builtin:rec_car_idle': { name: 'Mobil - mesin (rekamanmu)', url: 'audio/vehicles/car_idle_real.wav' },
  'builtin:pass_car': { name: 'Mobil lewat (rekamanmu)', url: 'audio/vehicles/car_pass.wav', effect: true },
  'builtin:pass_truck': { name: 'Truk lewat (rekamanmu)', url: 'audio/vehicles/truck_pass.wav', effect: true },
};

// Efek "kendaraan lewat" (Doppler sudah ada di rekaman). `peak` = detik di dalam rekaman saat kendaraan
// paling dekat; efek dimulai sehingga puncaknya jatuh tepat saat kendaraan terdekat dengan kamera.
export const PASSBY = {
  car: { id: 'builtin:pass_car', peak: 1.45, gain: 0.85 },
  truck: { id: 'builtin:pass_truck', peak: 4.0, gain: 0.9 },
};
export const passKind = (preset) => (preset === 'truck' || preset === 'bus' ? 'truck' : (preset === 'car' || preset === 'motorcycle' ? 'car' : null));

// `sounds` = sampel bawaan jenis ini bila slot dibiarkan "Bawaan". Rentang pitch menyesuaikan putaran
// mesin tempat sampel direkam (diam -> ngebut).
export const PRESETS = {
  truck: { label: 'Truk', pitch: [0.6, 1.3], freq: [38, 95], cut: [300, 1100], gain: 0.9,
    sounds: { engine: 'builtin:rec_truck_engine', idle: 'builtin:truck_idle', horn: 'builtin:rec_truck_horn', brake: 'builtin:brake' } },
  // Mesin mobil = loop rekamanmu (idle) yang dipercepat naik; tanpa slot idle terpisah karena timbrenya sudah sama.
  car: { label: 'Mobil', pitch: [0.9, 2.3], freq: [60, 190], cut: [500, 2400], gain: 0.8,
    sounds: { engine: 'builtin:rec_car_idle', idle: null, horn: 'builtin:rec_car_horn', brake: 'builtin:brake' } },
  motorcycle: { label: 'Motor', pitch: [0.75, 1.9], freq: [80, 330], cut: [700, 3200], gain: 0.8,
    sounds: { engine: 'builtin:motorcycle_engine', idle: 'builtin:motorcycle_idle', horn: 'builtin:motorcycle_horn', brake: 'builtin:brake' } },
  bus: { label: 'Bus', pitch: [0.62, 1.35], freq: [42, 110], cut: [320, 1300], gain: 0.9,
    sounds: { engine: 'builtin:rec_truck_engine', idle: 'builtin:truck_idle', horn: 'builtin:rec_truck_horn', brake: 'builtin:brake' } },
  boat: { label: 'Perahu', pitch: [0.7, 1.6], freq: [50, 140], cut: [600, 2400], gain: 0.85,
    sounds: { engine: 'builtin:boat_engine', idle: 'builtin:boat_idle', horn: 'builtin:boat_horn', brake: null } },
  plane: { label: 'Pesawat', pitch: [0.55, 1.7], freq: [45, 160], cut: [700, 3600], gain: 0.85,
    sounds: { engine: 'builtin:plane_engine', idle: 'builtin:plane_idle', horn: null, brake: null } },
  none: null,
};

/**
 * Sampel yang berlaku untuk sebuah slot: pilihan pengguna (id pustaka atau bawaan), atau sampel bawaan
 * jenisnya bila kosong. 'synth' dan 'none' berarti tanpa sampel (nada sintetis / tidak ada).
 */
export function effectiveSlot(cfg, slot) {
  const v = cfg[slot];
  if (v === 'synth' || v === 'none') return null;
  if (v) return v;
  const p = PRESETS[cfg.preset];
  return p && p.sounds ? p.sounds[slot] || null : null;
}
export const SLOTS = [['engine', 'Mesin (loop)'], ['idle', 'Idle (loop)'], ['horn', 'Klakson'], ['brake', 'Rem']];
export const DEFAULT_AUDIO = () => ({
  preset: 'car', engine: null, idle: null, horn: null, brake: null, volume: 1, pitch: null,
});

const MAX_VOICES = 8;          // hanya kendaraan terdekat yang bersuara
const REF_DISTANCE = 350;      // LDU; di bawah ini volume penuh
const smooth = (t) => { const x = THREE.MathUtils.clamp(t, 0, 1); return x * x * (3 - 2 * x); };

export function base64ToArrayBuffer(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

export class VehicleAudio {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.stream = null;          // MediaStream untuk perekam
    this.muted = false;
    this.lib = new Map();
    this.buffers = new Map();    // id -> Promise<AudioBuffer>
    this.builtinBuffers = new Map();
    this.duck = new Map();        // id kendaraan -> waktu konteks sampai kapan mesinnya direndahkan (efek lewat)
    this.voices = new Map();     // id actor -> voice
    this.ready = false;
    this.previewNodes = null;
  }

  /** Harus dipanggil dari gestur pengguna (klik Play) supaya browser mengizinkan suara. */
  async start() {
    if (!this.ctx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctx();
      this.master = this.ctx.createGain();
      this.master.connect(this.ctx.destination);
      const dest = this.ctx.createMediaStreamDestination();
      this.master.connect(dest);
      this.stream = dest.stream;
    }
    if (this.ctx.state === 'suspended') await this.ctx.resume();
  }

  setLibrary(lib) { this.lib = lib; this.buffers.clear(); }

  buffer(id) {
    if (!this.ctx) return Promise.resolve(null);       // konteks belum dibuat: jangan simpan kegagalan di cache
    if (id && BUILTIN[id]) {
      if (!this.builtinBuffers.has(id)) {
        this.builtinBuffers.set(id, fetch(BUILTIN[id].url)
          .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.arrayBuffer(); })
          .then((ab) => this.ctx.decodeAudioData(ab))
          .catch((err) => {
            console.warn(`Suara bawaan ${id} gagal dimuat`, err);
            this.builtinBuffers.delete(id);            // coba lagi lain kali, bukan gagal selamanya
            return null;
          }));
      }
      return this.builtinBuffers.get(id);
    }
    if (!id || !this.lib.has(id)) return Promise.resolve(null);
    if (!this.buffers.has(id)) {
      const s = this.lib.get(id);
      this.buffers.set(id, this.ctx.decodeAudioData(base64ToArrayBuffer(s.data)).catch((err) => {
        console.warn(`Suara "${s.name}" gagal didekode`, err);
        return null;
      }));
    }
    return this.buffers.get(id);
  }

  /** Mendekode semua sampel yang dipakai; selama belum selesai, suara belum dibunyikan. */
  async prepare(audioConfigs) {
    this.ready = false;
    const ids = new Set();
    audioConfigs.forEach((c) => {
      SLOTS.forEach(([k]) => { const id = effectiveSlot(c, k); if (id) ids.add(id); });
      const pk = passKind(c.preset);
      if (pk) ids.add(PASSBY[pk].id);
    });
    await Promise.all([...ids].map((id) => this.buffer(id)));
    this.ready = true;
  }

  async buildVoice(cfg) {
    const ctx = this.ctx;
    const preset = PRESETS[cfg.preset];
    const out = ctx.createGain();
    const panner = ctx.createPanner();
    panner.panningModel = 'equalpower';
    panner.distanceModel = 'inverse';
    panner.refDistance = REF_DISTANCE;
    panner.rolloffFactor = 1.1;
    panner.maxDistance = 9000;
    out.connect(panner);
    panner.connect(this.master);
    const voice = { cfg, preset, out, panner, key: this.keyOf(cfg), loops: [], synth: null, oneShots: 0 };

    const loop = async (slot) => {
      const buf = await this.buffer(effectiveSlot(cfg, slot));
      if (!buf) return null;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.loop = true;
      const gain = ctx.createGain();
      gain.gain.value = 0;
      src.connect(gain);
      gain.connect(out);
      src.start();
      voice.loops.push(src);
      return { src, gain };
    };
    voice.engine = await loop('engine');
    voice.idle = await loop('idle');
    if (!voice.engine && preset) voice.synth = this.buildSynth(out);
    return voice;
  }

  buildSynth(dest) {
    const ctx = this.ctx;
    const o1 = ctx.createOscillator(); o1.type = 'sawtooth';
    const o2 = ctx.createOscillator(); o2.type = 'square';
    const g2 = ctx.createGain(); g2.gain.value = 0.5;
    const filter = ctx.createBiquadFilter(); filter.type = 'lowpass'; filter.Q.value = 2;
    const gain = ctx.createGain(); gain.gain.value = 0;
    o1.connect(filter); o2.connect(g2); g2.connect(filter);
    filter.connect(gain); gain.connect(dest);
    o1.start(); o2.start();
    return { o1, o2, filter, gain };
  }

  keyOf(cfg) { return JSON.stringify([cfg.preset, effectiveSlot(cfg, 'engine'), effectiveSlot(cfg, 'idle')]); }

  disposeVoice(v) {
    v.loops.forEach((s) => { try { s.stop(); } catch { /* sudah berhenti */ } });
    if (v.synth) { try { v.synth.o1.stop(); v.synth.o2.stop(); } catch { /* sudah berhenti */ } }
    try { v.out.disconnect(); v.panner.disconnect(); } catch { /* sudah lepas */ }
  }

  /** Menerapkan parameter mesin pada satu suara (dipakai Play dan pratinjau). */
  applyEngine(v, speedFrac, throttle, active) {
    const { ctx } = this;
    const now = ctx.currentTime;
    const cfg = v.cfg;
    const preset = v.preset;
    const pitch = cfg.pitch || preset.pitch;
    const f = THREE.MathUtils.clamp(speedFrac / 1.2, 0, 1);
    // Saat efek "lewat" berbunyi, mesin kendaraan itu direndahkan supaya tidak ganda.
    const ducked = (this.duck.get(v.vid) || 0) > now ? 0.3 : 1;
    const level = (active ? 1 : 0) * cfg.volume * preset.gain * 0.6 * ducked;
    v.out.gain.setTargetAtTime(level, now, 0.1);

    if (v.engine) {
      const rate = pitch[0] + (pitch[1] - pitch[0]) * f;
      v.engine.src.playbackRate.setTargetAtTime(rate, now, 0.08);
      // Dengan idle: idle meredup saat melaju dan mesin membesar. Tanpa idle: mesin selalu menyala.
      const g = v.idle ? smooth(f * 2) * (0.55 + 0.45 * throttle) : 0.35 + 0.65 * (0.4 * f + 0.6 * throttle * f);
      v.engine.gain.gain.setTargetAtTime(g, now, 0.1);
    }
    if (v.idle) {
      v.idle.src.playbackRate.setTargetAtTime(pitch[0] + (pitch[1] - pitch[0]) * f * 0.25, now, 0.1);
      v.idle.gain.gain.setTargetAtTime(1 - smooth(f * 3), now, 0.12);
    }
    if (v.synth) {
      const [f0, f1] = preset.freq;
      const [c0, c1] = preset.cut;
      const freq = f0 + (f1 - f0) * f;
      v.synth.o1.frequency.setTargetAtTime(freq, now, 0.08);
      v.synth.o2.frequency.setTargetAtTime(freq * 0.5, now, 0.08);
      v.synth.filter.frequency.setTargetAtTime(c0 + (c1 - c0) * (0.3 * f + 0.7 * throttle * f + 0.15), now, 0.1);
      v.synth.gain.gain.setTargetAtTime(0.1 + 0.2 * throttle + 0.08 * f, now, 0.1);
    }
  }

  /**
   * Satu frame. `items` = [{ id, x, y, z, cfg, speedFrac, throttle }]. Pendengar mengikuti kamera.
   */
  update(camera, items) {
    if (!this.ready || !this.ctx) return;
    const { ctx } = this;
    this.master.gain.setTargetAtTime(this.muted ? 0 : 1, ctx.currentTime, 0.05);

    const l = ctx.listener;
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion);
    if (l.positionX) {
      l.positionX.value = camera.position.x; l.positionY.value = camera.position.y; l.positionZ.value = camera.position.z;
      l.forwardX.value = fwd.x; l.forwardY.value = fwd.y; l.forwardZ.value = fwd.z;
      l.upX.value = up.x; l.upY.value = up.y; l.upZ.value = up.z;
    } else {
      l.setPosition(camera.position.x, camera.position.y, camera.position.z);
      l.setOrientation(fwd.x, fwd.y, fwd.z, up.x, up.y, up.z);
    }

    const near = new Set(items
      .filter((it) => PRESETS[it.cfg.preset])
      .map((it) => ({ it, d: camera.position.distanceTo(new THREE.Vector3(it.x, it.y, it.z)) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, MAX_VOICES)
      .map((o) => o.it.id));

    const alive = new Set();
    items.forEach((it) => {
      if (!PRESETS[it.cfg.preset]) return;
      alive.add(it.id);
      let v = this.voices.get(it.id);
      const key = this.keyOf(it.cfg);
      if (v && v.key !== key) { this.disposeVoice(v); this.voices.delete(it.id); v = null; }
      if (!v) {
        if (this.building && this.building.has(it.id)) return;
        (this.building = this.building || new Set()).add(it.id);
        this.buildVoice(it.cfg).then((nv) => {
          nv.vid = it.id;
          this.building.delete(it.id);
          if (this.voices.has(it.id)) this.disposeVoice(this.voices.get(it.id));
          this.voices.set(it.id, nv);
        });
        return;
      }
      v.cfg = it.cfg;
      v.preset = PRESETS[it.cfg.preset];
      const p = v.panner;
      if (p.positionX) { p.positionX.value = it.x; p.positionY.value = it.y; p.positionZ.value = it.z; } else p.setPosition(it.x, it.y, it.z);
      this.applyEngine(v, it.speedFrac, it.throttle, near.has(it.id));
    });
    this.voices.forEach((v, id) => { if (!alive.has(id)) { this.disposeVoice(v); this.voices.delete(id); } });
  }

  /** Klakson atau rem: sampel sekali putar, atau nada sintetis bila slotnya kosong. */
  async oneShot(id, slot) {
    const v = this.voices.get(id);
    if (!v || !this.ctx) return;
    const { ctx } = this;
    const now = ctx.currentTime;
    const buf = await this.buffer(effectiveSlot(v.cfg, slot));
    const g = ctx.createGain();
    g.connect(v.panner);
    if (buf) {
      const src = ctx.createBufferSource();
      src.buffer = buf;
      g.gain.value = v.cfg.volume;
      src.connect(g);
      src.start();
      src.onended = () => g.disconnect();
      return;
    }
    if (slot === 'horn') {
      [440, 554].forEach((hz) => {
        const o = ctx.createOscillator(); o.type = 'square'; o.frequency.value = hz;
        const og = ctx.createGain(); og.gain.value = 0.07;
        o.connect(og); og.connect(g); o.start(now); o.stop(now + 0.5);
      });
    } else {
      const o = ctx.createOscillator(); o.type = 'sawtooth';
      o.frequency.setValueAtTime(1800, now); o.frequency.exponentialRampToValueAtTime(700, now + 0.5);
      const og = ctx.createGain(); og.gain.setValueAtTime(0.03, now); og.gain.exponentialRampToValueAtTime(0.0001, now + 0.5);
      o.connect(og); og.connect(g); o.start(now); o.stop(now + 0.55);
    }
    g.gain.value = v.cfg.volume;
    setTimeout(() => g.disconnect(), 700);
  }

  /**
   * Efek kendaraan lewat. `offset` (detik) = mulai di tengah rekaman supaya puncaknya pas saat terdekat;
   * `gain` mengikuti jarak terdekat; `pan` -1..1 = sisi lewatnya relatif terhadap kamera.
   */
  async passBy(vehicleId, preset, { offset = 0, gain = 1, pan = 0 } = {}) {
    const kind = passKind(preset);
    if (!kind || !this.ctx || !this.ready) return false;
    const buf = await this.buffer(PASSBY[kind].id);
    if (!buf) return false;
    const { ctx } = this;
    const start = Math.min(Math.max(0, offset), buf.duration - 0.1);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const g = ctx.createGain();
    g.gain.value = PASSBY[kind].gain * gain;
    const p = ctx.createStereoPanner();
    p.pan.value = pan;
    src.connect(g); g.connect(p); p.connect(this.master);
    src.start(0, start);
    src.onended = () => { try { g.disconnect(); p.disconnect(); } catch { /* sudah lepas */ } };
    this.duck.set(vehicleId, ctx.currentTime + (buf.duration - start));
    return true;
  }

  /** Pratinjau di mode Edit: tanpa spasial, kecepatan naik-turun 0..1.2 setiap 4 detik. */
  async preview(cfg) {
    this.stopPreview();
    await this.start();
    if (!PRESETS[cfg.preset]) return false;
    await this.prepare([cfg]);
    const v = await this.buildVoice(cfg);
    v.out.disconnect();
    v.panner.disconnect();
    v.out.connect(this.master);
    const t0 = performance.now();
    const timer = setInterval(() => {
      const t = ((performance.now() - t0) / 4000) % 1;
      const f = (0.5 - 0.5 * Math.cos(t * Math.PI * 2)) * 1.2;
      this.applyEngine(v, f, f > 0.1 ? 0.8 : 0, true);
    }, 50);
    this.previewNodes = { v, timer };
    return true;
  }

  stopPreview() {
    if (!this.previewNodes) return;
    clearInterval(this.previewNodes.timer);
    this.disposeVoice(this.previewNodes.v);
    this.previewNodes = null;
  }

  /** Mematikan semua suara kendaraan (keluar dari Play). */
  /** Suara hujan: derau putih yang disaring (desis lebat) di atas suara kendaraan; level 0 = mati. */
  setRain(level) {
    const ctx = this.ctx;
    if (!ctx || !this.master) return;
    if (!this.rainNode) {
      const len = Math.floor(ctx.sampleRate * 3);
      const buf = ctx.createBuffer(1, len, ctx.sampleRate);
      const d = buf.getChannelData(0);
      let lp = 0;
      for (let i = 0; i < len; i += 1) { const w = Math.random() * 2 - 1; lp += (w - lp) * 0.55; d[i] = lp; }
      // sambungan loop mulus: 200 sampel terakhir dicampur ke awal
      for (let i = 0; i < 200; i += 1) { const t = i / 200; d[i] = d[i] * t + d[len - 200 + i] * (1 - t); }
      const src = ctx.createBufferSource();
      src.buffer = buf; src.loop = true;
      const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 650;
      const lpf = ctx.createBiquadFilter(); lpf.type = 'lowpass'; lpf.frequency.value = 8200;
      const g = ctx.createGain(); g.gain.value = 0;
      src.connect(hp).connect(lpf).connect(g).connect(this.master);
      src.start();
      this.rainNode = { src, g };
    }
    this.rainNode.g.gain.setTargetAtTime(level * 0.3, ctx.currentTime, 0.6);
  }

  silence() {
    if (this.rainNode) this.rainNode.g.gain.setTargetAtTime(0, this.ctx.currentTime, 0.1);
    this.voices.forEach((v) => this.disposeVoice(v));
    this.voices.clear();
    this.building = null;
    this.ready = false;
  }
}
