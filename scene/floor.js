// Bahan lantai prosedural (aspal, rumput, tanah, pasir, keramik, kayu, batu, beton) dan penanda jalan raya.
// Semua tekstur digambar lewat kode di kanvas 512 x 512 dan dibuat bisa diulang tanpa sambungan, jadi tidak ada berkas
// gambar atau lisensi. Dibuat saat pertama dipilih lalu disimpan.
import * as THREE from 'three';

export const FLOORS = {
  plain: { label: 'Polos (warna)' },
  asphalt: { label: 'Aspal', tile: 900, roughness: 0.95 },
  grass: { label: 'Rumput', tile: 700, roughness: 1 },
  dirt: { label: 'Tanah', tile: 700, roughness: 1 },
  sand: { label: 'Pasir', tile: 800, roughness: 1 },
  tile: { label: 'Lantai keramik', tile: 640, roughness: 0.35 },
  wood: { label: 'Kayu (parket)', tile: 640, roughness: 0.55 },
  stone: { label: 'Batu-batu (paving)', tile: 560, roughness: 0.9 },
  road: { label: 'Jalan raya (lurus)', tile: 900, roughness: 0.95, base: 'concrete', roadAxes: 1 },
  crossroad: { label: 'Jalan raya (perempatan)', tile: 900, roughness: 0.95, base: 'concrete', roadAxes: 2 },
};
FLOORS.concrete = { label: 'Beton', tile: 640, roughness: 0.9 };

const SIZE = 512;
const cache = new Map();

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Derau nilai yang bisa diulang (kisi membungkus), diinterpolasi halus.
function tileNoise(cells, seed) {
  const r = rng(seed);
  const g = new Float32Array(cells * cells);
  for (let i = 0; i < g.length; i += 1) g[i] = r();
  const sm = (t) => t * t * (3 - 2 * t);
  return (u, v) => { // u, v dalam [0,1)
    const x = u * cells;
    const y = v * cells;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = sm(x - x0);
    const fy = sm(y - y0);
    const at = (i, j) => g[((j % cells + cells) % cells) * cells + ((i % cells + cells) % cells)];
    const a = at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx;
    const b = at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx;
    return a * (1 - fy) + b * fy;
  };
}
function fbm(baseCells, octaves, seed) {
  const layers = Array.from({ length: octaves }, (_, i) => tileNoise(baseCells * 2 ** i, seed + i * 17));
  return (u, v) => {
    let s = 0; let amp = 0.5; let tot = 0;
    for (let i = 0; i < octaves; i += 1) { s += layers[i](u, v) * amp; tot += amp; amp *= 0.5; }
    return s / tot;
  };
}

const hex = (c) => [(c >> 16) & 255, (c >> 8) & 255, c & 255];
const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

function paintPixels(fn) {
  const canvas = document.createElement('canvas');
  canvas.width = SIZE; canvas.height = SIZE;
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(SIZE, SIZE);
  for (let y = 0; y < SIZE; y += 1) {
    for (let x = 0; x < SIZE; x += 1) {
      const c = fn(x / SIZE, y / SIZE, x, y);
      const i = (y * SIZE + x) * 4;
      img.data[i] = c[0]; img.data[i + 1] = c[1]; img.data[i + 2] = c[2]; img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return { canvas, ctx };
}

// Menggambar bentuk dengan salinan di tepi supaya tetap bisa diulang.
function wrapped(ctx, x, y, r, draw) {
  [-SIZE, 0, SIZE].forEach((dx) => [-SIZE, 0, SIZE].forEach((dy) => {
    if (x + dx < -r || x + dx > SIZE + r || y + dy < -r || y + dy > SIZE + r) return;
    draw(x + dx, y + dy);
  }));
}

const makers = {
  asphalt() {
    const n = fbm(6, 4, 3);
    const r = rng(7);
    const base = paintPixels((u, v) => {
      const t = 0.2 + 0.08 * n(u, v) + (r() - 0.5) * 0.045;
      const k = t * 255;
      return [k, k * 1.01, k * 1.05];
    });
    const rr = rng(8);
    for (let i = 0; i < 1400; i += 1) {
      const x = rr() * SIZE; const y = rr() * SIZE; const s = 0.6 + rr() * 1.4;
      base.ctx.fillStyle = `rgba(${150 + rr() * 60},${150 + rr() * 60},${150 + rr() * 60},${0.2 + rr() * 0.35})`;
      wrapped(base.ctx, x, y, 3, (px, py) => base.ctx.fillRect(px, py, s, s));
    }
    return base.canvas;
  },
  concrete() {
    const n = fbm(5, 4, 21);
    const r = rng(22);
    const base = paintPixels((u, v) => {
      const t = 0.6 + 0.08 * n(u, v) + (r() - 0.5) * 0.03;
      const k = t * 255;
      return [k, k, k * 0.98];
    });
    base.ctx.strokeStyle = 'rgba(70,70,68,0.55)';
    base.ctx.lineWidth = 2;
    [0, 256].forEach((p) => { base.ctx.beginPath(); base.ctx.moveTo(p, 0); base.ctx.lineTo(p, SIZE); base.ctx.moveTo(0, p); base.ctx.lineTo(SIZE, p); base.ctx.stroke(); });
    return base.canvas;
  },
  grass() {
    const n = fbm(5, 4, 31);
    const a = hex(0x2f6a22); const b = hex(0x5b9a36);
    const base = paintPixels((u, v) => mix(a, b, Math.pow(n(u, v), 1.2)));
    const r = rng(32);
    for (let i = 0; i < 5200; i += 1) {
      const x = r() * SIZE; const y = r() * SIZE; const len = 4 + r() * 8; const ang = -Math.PI / 2 + (r() - 0.5) * 0.9;
      const g = 90 + r() * 90;
      base.ctx.strokeStyle = `rgba(${g * 0.45},${g},${g * 0.3},${0.25 + r() * 0.4})`;
      base.ctx.lineWidth = 1 + r();
      wrapped(base.ctx, x, y, len, (px, py) => { base.ctx.beginPath(); base.ctx.moveTo(px, py); base.ctx.lineTo(px + Math.cos(ang) * len, py + Math.sin(ang) * len); base.ctx.stroke(); });
    }
    return base.canvas;
  },
  dirt() {
    const n = fbm(5, 5, 41);
    const a = hex(0x4e3722); const b = hex(0x8a6a45);
    const base = paintPixels((u, v) => mix(a, b, n(u, v)));
    const r = rng(42);
    for (let i = 0; i < 700; i += 1) {
      const x = r() * SIZE; const y = r() * SIZE; const s = 1 + r() * 3.2; const l = 70 + r() * 110;
      base.ctx.fillStyle = `rgba(${l},${l * 0.82},${l * 0.6},${0.35 + r() * 0.4})`;
      wrapped(base.ctx, x, y, s, (px, py) => { base.ctx.beginPath(); base.ctx.ellipse(px, py, s, s * 0.75, r() * 3, 0, Math.PI * 2); base.ctx.fill(); });
    }
    return base.canvas;
  },
  sand() {
    const n = fbm(4, 5, 51);
    const w = fbm(3, 3, 52);
    const a = hex(0xc9b27c); const b = hex(0xe7d6a4);
    const r = rng(53);
    const base = paintPixels((u, v) => {
      const ripple = 0.5 + 0.5 * Math.sin((v + 0.08 * w(u, v)) * Math.PI * 2 * 14);
      return mix(a, b, 0.65 * n(u, v) + 0.2 * ripple + (r() - 0.5) * 0.08);
    });
    return base.canvas;
  },
  tile() {
    const n = fbm(8, 3, 61);
    const r = rng(62);
    const base = paintPixels(() => [236, 232, 224]);
    const cells = 4; const cs = SIZE / cells;
    for (let j = 0; j < cells; j += 1) for (let i = 0; i < cells; i += 1) {
      const t = 0.9 + r() * 0.1;
      base.ctx.fillStyle = `rgb(${236 * t},${232 * t},${224 * t})`;
      base.ctx.fillRect(i * cs + 2, j * cs + 2, cs - 4, cs - 4);
      const g = base.ctx.createLinearGradient(i * cs, j * cs, (i + 1) * cs, (j + 1) * cs);
      g.addColorStop(0, 'rgba(255,255,255,0.18)'); g.addColorStop(1, 'rgba(0,0,0,0.06)');
      base.ctx.fillStyle = g;
      base.ctx.fillRect(i * cs + 2, j * cs + 2, cs - 4, cs - 4);
    }
    base.ctx.strokeStyle = 'rgb(170,165,155)';
    base.ctx.lineWidth = 4;
    for (let k = 0; k <= cells; k += 1) { base.ctx.beginPath(); base.ctx.moveTo(k * cs, 0); base.ctx.lineTo(k * cs, SIZE); base.ctx.moveTo(0, k * cs); base.ctx.lineTo(SIZE, k * cs); base.ctx.stroke(); }
    void n;
    return base.canvas;
  },
  wood() {
    const r = rng(71);
    const grain = fbm(3, 4, 72);
    const base = paintPixels(() => [120, 80, 45]);
    const rows = 8; const rh = SIZE / rows;
    for (let j = 0; j < rows; j += 1) {
      const off = (j % 2) * (SIZE / 2);
      [0, 1].forEach((seg) => {
        const x0 = off + seg * (SIZE / 2);
        const tone = 0.78 + r() * 0.4;
        const col = [150 * tone, 98 * tone, 56 * tone];
        const w = SIZE / 2;
        [-SIZE, 0].forEach((sh) => {
          base.ctx.fillStyle = `rgb(${col[0]},${col[1]},${col[2]})`;
          base.ctx.fillRect(x0 + sh + 1.5, j * rh + 1.5, w - 3, rh - 3);
        });
        // urat kayu: garis tipis memanjang
        for (let k = 0; k < 9; k += 1) {
          const yy = j * rh + 4 + r() * (rh - 8);
          base.ctx.strokeStyle = `rgba(60,35,15,${0.12 + r() * 0.18})`;
          base.ctx.lineWidth = 1;
          [-SIZE, 0].forEach((sh) => {
            base.ctx.beginPath();
            for (let s = 0; s <= 12; s += 1) {
              const px = x0 + sh + (s / 12) * w;
              const py = yy + (grain(((px % SIZE) + SIZE) % SIZE / SIZE, yy / SIZE) - 0.5) * 6;
              if (s === 0) base.ctx.moveTo(px, py); else base.ctx.lineTo(px, py);
            }
            base.ctx.stroke();
          });
        }
      });
    }
    return base.canvas;
  },
  stone() {
    const r = rng(81);
    const n = fbm(10, 3, 82);
    const base = paintPixels(() => [58, 56, 52]);
    const cells = 7; const cs = SIZE / cells;
    for (let j = 0; j < cells; j += 1) for (let i = 0; i < cells; i += 1) {
      const cx = (i + 0.5) * cs + (r() - 0.5) * cs * 0.18;
      const cy = (j + 0.5) * cs + (r() - 0.5) * cs * 0.18;
      const hw = cs * (0.38 + r() * 0.07); const hh = cs * (0.36 + r() * 0.08);
      const t = 0.62 + r() * 0.5;
      const col = [128 * t, 124 * t, 116 * t];
      base.ctx.fillStyle = `rgb(${col[0]},${col[1]},${col[2]})`;
      const rad = cs * 0.14;
      wrapped(base.ctx, cx, cy, hw, (px, py) => {
        base.ctx.beginPath();
        base.ctx.roundRect(px - hw, py - hh, hw * 2, hh * 2, rad);
        base.ctx.fill();
      });
      const lg = base.ctx.createRadialGradient(cx - hw * 0.3, cy - hh * 0.4, 1, cx, cy, hw * 1.2);
      lg.addColorStop(0, 'rgba(255,255,255,0.14)'); lg.addColorStop(1, 'rgba(0,0,0,0.12)');
      wrapped(base.ctx, cx, cy, hw, (px, py) => { base.ctx.fillStyle = lg; base.ctx.save(); base.ctx.translate(px - cx, py - cy); base.ctx.beginPath(); base.ctx.roundRect(cx - hw, cy - hh, hw * 2, hh * 2, rad); base.ctx.fill(); base.ctx.restore(); });
    }
    void n;
    return base.canvas;
  },
};

/** Tekstur lantai (di-cache); null bila 'plain'. */
export function floorTexture(kind) {
  if (!makers[kind]) return null;
  if (cache.has(kind)) return cache.get(kind);
  const tex = new THREE.CanvasTexture(makers[kind]());
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  cache.set(kind, tex);
  return tex;
}

/** Penanda jalan raya: aspal dengan garis tepi putih dan garis tengah putus-putus; lebar satu periode = 256 px. */
export function roadTexture() {
  if (cache.has('roadstrip')) return cache.get('roadstrip');
  const w = 256; const h = 512;
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  const n = fbm(6, 4, 91);
  const img = ctx.createImageData(w, h);
  const r = rng(92);
  for (let y = 0; y < h; y += 1) for (let x = 0; x < w; x += 1) {
    const t = 0.2 + 0.07 * n(x / w, y / h) + (r() - 0.5) * 0.04;
    const k = t * 255;
    const i = (y * w + x) * 4;
    img.data[i] = k; img.data[i + 1] = k * 1.01; img.data[i + 2] = k * 1.05; img.data[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  ctx.fillStyle = 'rgb(232,232,226)';
  ctx.fillRect(10, 0, 7, h);              // garis tepi kiri
  ctx.fillRect(w - 17, 0, 7, h);          // garis tepi kanan
  for (let y = 0; y < h; y += 128) ctx.fillRect(w / 2 - 4, y + 18, 8, 64);   // garis tengah putus-putus
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  cache.set('roadstrip', tex);
  return tex;
}
