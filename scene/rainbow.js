// Asap pelangi untuk roket kendaraan: kolam partikel titik bergradasi lembut, warnanya berputar mengikuti waktu
// sehingga jejak di belakang kendaraan berpita pelangi. Partikel tinggal di dunia (tidak ikut kendaraan).
import * as THREE from 'three';

const MAX = 900;
const LIFE = 1.9;

const VERT = `
  attribute float size;
  attribute float alpha;
  attribute vec3 tint;
  uniform float uScale;
  varying float vAlpha;
  varying vec3 vTint;
  #include <common>
  #include <logdepthbuf_pars_vertex>
  void main() {
    vAlpha = alpha; vTint = tint;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = max(1.0, size * uScale / max(-mv.z, 1.0));
    gl_Position = projectionMatrix * mv;
    #include <logdepthbuf_vertex>
  }`;
const FRAG = `
  varying float vAlpha;
  varying vec3 vTint;
  #include <logdepthbuf_pars_fragment>
  void main() {
    #include <logdepthbuf_fragment>
    float d = length(gl_PointCoord - vec2(0.5));
    float a = smoothstep(0.5, 0.12, d) * vAlpha;
    if (a < 0.01) discard;
    gl_FragColor = vec4(vTint, a);
  }`;

export class RainbowSmoke {
  constructor(scene) {
    this.pos = new Float32Array(MAX * 3);
    this.tint = new Float32Array(MAX * 3);
    this.size = new Float32Array(MAX);
    this.alpha = new Float32Array(MAX);
    this.vel = new Float32Array(MAX * 3);
    this.age = new Float32Array(MAX).fill(LIFE);
    this.base = new Float32Array(MAX);
    this.next = 0;
    this.time = 0;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('tint', new THREE.BufferAttribute(this.tint, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('size', new THREE.BufferAttribute(this.size, 1).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('alpha', new THREE.BufferAttribute(this.alpha, 1).setUsage(THREE.DynamicDrawUsage));
    this.mat = new THREE.ShaderMaterial({
      vertexShader: VERT, fragmentShader: FRAG, transparent: true, depthWrite: false, uniforms: { uScale: { value: 600 } },
    });
    this.points = new THREE.Points(g, this.mat);
    this.points.frustumCulled = false;
    this.points.renderOrder = 15;
    this.points.visible = false;
    scene.add(this.points);
    this.live = 0;
  }

  /** Memancarkan n partikel dari titik `at` ke arah `back` (satuan, menjauhi kendaraan) dengan kecepatan dasar `speed`. */
  emit(at, back, n, speed, spread, mode = 'rainbow', color = null, lift = 60) {
    const c = new THREE.Color();
    for (let k = 0; k < n; k += 1) {
      const i = this.next;
      this.next = (this.next + 1) % MAX;
      if (mode === 'fire') {
        const r = Math.random();
        if (r < 0.3) c.setRGB(1, 0.85, 0.25); else if (r < 0.7) c.setRGB(1, 0.45, 0.08); else if (r < 0.85) c.setRGB(0.9, 0.15, 0.05); else c.setRGB(0.2, 0.18, 0.17);
      } else if (mode === 'smoke') c.setRGB(0.2 + Math.random() * 0.1, 0.19, 0.18);
      else if (mode === 'foam') c.setRGB(0.8 + Math.random() * 0.2, 0.93, 1);
      else if (mode === 'color' && color) c.copy(color).offsetHSL(0, 0, (Math.random() - 0.5) * 0.18);
      else c.setHSL((this.time * 1.3 + k * 0.11) % 1, 1, 0.55);   // pelangi: berputar mengikuti waktu
      const j = i * 3;
      this.pos[j] = at.x + (Math.random() - 0.5) * spread;
      this.pos[j + 1] = at.y + (Math.random() - 0.5) * spread * 0.6;
      this.pos[j + 2] = at.z + (Math.random() - 0.5) * spread;
      this.tint[j] = c.r; this.tint[j + 1] = c.g; this.tint[j + 2] = c.b;
      const v = speed * (0.5 + Math.random() * 0.6);
      this.vel[j] = back.x * v + (Math.random() - 0.5) * spread * 1.5;
      this.vel[j + 1] = 20 + Math.random() * lift;
      this.vel[j + 2] = back.z * v + (Math.random() - 0.5) * spread * 1.5;
      this.base[i] = spread * (1.1 + Math.random() * 0.8);
      this.age[i] = 0;
    }
    this.points.visible = true;
  }

  update(dt, camera, renderer) {
    this.time += dt;
    let live = 0;
    for (let i = 0; i < MAX; i += 1) {
      if (this.age[i] >= LIFE) { this.alpha[i] = 0; continue; }
      live += 1;
      this.age[i] += dt;
      const t = this.age[i] / LIFE;
      const j = i * 3;
      this.pos[j] += this.vel[j] * dt; this.pos[j + 1] += this.vel[j + 1] * dt; this.pos[j + 2] += this.vel[j + 2] * dt;
      const damp = Math.exp(-1.6 * dt);
      this.vel[j] *= damp; this.vel[j + 2] *= damp; this.vel[j + 1] = this.vel[j + 1] * damp + 12 * dt;
      this.size[i] = this.base[i] * (1 + t * 2.2);
      this.alpha[i] = (t < 0.08 ? t / 0.08 : 1 - (t - 0.08) / 0.92) * 0.85;
    }
    this.live = live;
    if (!live) { this.points.visible = false; return; }
    const g = this.points.geometry;
    ['position', 'tint', 'size', 'alpha'].forEach((n) => { g.attributes[n].needsUpdate = true; });
    const h = renderer.domElement.height;
    this.mat.uniforms.uScale.value = h / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
  }

  clear() {
    this.age.fill(LIFE);
    this.alpha.fill(0);
    this.live = 0;
    this.points.visible = false;
  }
}
