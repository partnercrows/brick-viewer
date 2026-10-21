// Tampilan scene (Fase 8): tema latar ala viewer, tanah, bayangan, dan AO opsional.
//
// Latar dibuat seperti viewer: bola langit yang tidak menulis kedalaman dengan warna per-titik
// (vertex color), supaya melewati pemetaan nada yang sama dengan model. Dua gaya:
// - "sky"  : langit bergradasi vertikal (atas -> cakrawala) di atas tanah berwarna, dengan kabut.
// - "cove" : "studio": tanah dan langit satu gradasi radial yang menyatu (tengah terang ->
//            pinggir gelap) seperti foto produk, bayangan jatuh ke lantai lewat shadow catcher.
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

export const SKY_RADIUS = 9000;
const COVE_FALLOFF = 1600;      // makin besar makin lebar cahaya di sekitar kota

export const THEMES = {
  siang: { label: 'Siang (kota)', mode: 'sky', a: '#5d93c9', b: '#cfe0ee', ground: '#8a8f98', light: 1, grid: true },
  senja: { label: 'Senja', mode: 'sky', a: '#1f2a6b', b: '#ff9f68', ground: '#5f5b66', light: 0.8, grid: false },
  malam: { label: 'Malam', mode: 'sky', a: '#03060f', b: '#1a2a4a', ground: '#262a33', light: 0.45, grid: false },
  studioUngu: { label: 'Studio ungu', mode: 'cove', a: '#efe3ff', b: '#4a2bb8', ground: '#8a8f98', light: 1, grid: false },
  studioAbu: { label: 'Studio abu', mode: 'cove', a: '#e1e3e7', b: '#6a6e75', ground: '#8a8f98', light: 1, grid: false },
  kustom: { label: 'Kustom', mode: 'sky', a: '#5d93c9', b: '#cfe0ee', ground: '#8a8f98', light: 1, grid: true },
};

export const defaultLook = () => ({ theme: 'siang', ...THEMES.siang, ao: false, shadows: true });

export class Look {
  constructor({ scene, renderer, camera, sun, hemi, grid }) {
    Object.assign(this, { scene, renderer, camera, sun, hemi, grid });
    this.look = defaultLook();

    this.skyMat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, depthWrite: false, fog: false, toneMapped: true });
    this.sky = new THREE.Mesh(new THREE.SphereGeometry(SKY_RADIUS, 40, 24), this.skyMat);
    this.sky.renderOrder = -1000;
    this.sky.frustumCulled = false;
    scene.add(this.sky);

    const geo = new THREE.PlaneGeometry(SKY_RADIUS * 2, SKY_RADIUS * 2, 96, 96);
    this.skyGroundMat = new THREE.MeshStandardMaterial({ color: 0x8a8f98, roughness: 1, metalness: 0 });
    this.coveGroundMat = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: true });
    this.ground = new THREE.Mesh(geo, this.skyGroundMat);
    this.ground.rotation.x = -Math.PI / 2;
    this.ground.receiveShadow = true;
    scene.add(this.ground);
    // Tanah studio tidak terkena cahaya, jadi bayangan ditangkap lapisan transparan tipis.
    this.catcher = new THREE.Mesh(
      new THREE.PlaneGeometry(SKY_RADIUS * 2, SKY_RADIUS * 2),
      new THREE.ShadowMaterial({ opacity: 0.35, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 }),
    );
    this.catcher.receiveShadow = true;
    this.ground.add(this.catcher);
    this.composer = null;
    this.size = new THREE.Vector2();
    this.baseExposure = renderer.toneMappingExposure;
  }

  paintSky(look) {
    const a = new THREE.Color(look.a);
    const b = new THREE.Color(look.b);
    const c = new THREE.Color();
    const paint = (geometry, radial) => {
      const pos = geometry.attributes.position;
      let col = geometry.getAttribute('color');
      if (!col || col.count !== pos.count) { col = new THREE.BufferAttribute(new Float32Array(pos.count * 3), 3); geometry.setAttribute('color', col); }
      for (let i = 0; i < pos.count; i += 1) {
        let t;
        if (radial) {
          const r = radial(pos, i);
          t = r / (r + COVE_FALLOFF);
          c.copy(a).lerp(b, t);          // a = tengah (terang), b = pinggir (gelap)
        } else {
          t = THREE.MathUtils.clamp(pos.getY(i) / SKY_RADIUS, 0, 1);
          c.copy(b).lerp(a, Math.pow(t, 0.55));   // b = cakrawala, a = puncak langit
        }
        col.setXYZ(i, c.r, c.g, c.b);
      }
      col.needsUpdate = true;
    };
    if (look.mode === 'cove') {
      paint(this.sky.geometry, (p, i) => Math.hypot(p.getX(i), p.getZ(i)));
      paint(this.ground.geometry, (p, i) => Math.hypot(p.getX(i), p.getY(i)));
    } else {
      paint(this.sky.geometry, null);
    }
  }

  /** Menerapkan tampilan; mengembalikan objek look yang dipakai. */
  apply(look) {
    this.look = { ...defaultLook(), ...look };
    const l = this.look;
    this.paintSky(l);
    const cove = l.mode === 'cove';
    this.ground.material = cove ? this.coveGroundMat : this.skyGroundMat;
    this.skyGroundMat.color.set(l.ground);
    this.catcher.visible = cove;
    this.ground.receiveShadow = !cove;
    this.scene.fog = cove ? null : new THREE.Fog(new THREE.Color(l.b), 3500, 9000);
    this.scene.background = null;
    this.grid.visible = !!l.grid;
    this.sun.intensity = 1.1 * l.light;
    this.hemi.intensity = 0.35 * l.light;
    this.renderer.toneMappingExposure = this.baseExposure * (0.6 + 0.4 * l.light);
    this.setShadows(l.shadows !== false);
    return this.look;
  }

  setShadows(on) {
    if (this.renderer.shadowMap.enabled === on) return;
    this.renderer.shadowMap.enabled = on;
    this.sun.castShadow = on;
    this.scene.traverse((o) => {
      if (!o.material) return;
      (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => { m.needsUpdate = true; });
    });
  }

  ensureComposer() {
    if (this.composer) return;
    const { renderer, scene, camera } = this;
    renderer.getDrawingBufferSize(this.size);
    this.composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(this.size.x, this.size.y, {
      type: THREE.HalfFloatType, samples: 4,
    }));
    this.composer.setPixelRatio(1);
    this.composer.addPass(new RenderPass(scene, camera));
    const gtao = new GTAOPass(scene, camera, this.size.x, this.size.y);
    gtao.output = GTAOPass.OUTPUT.Default;
    // AO dihitung di setengah resolusi: bayangannya lembut sehingga selisihnya nyaris tak terlihat.
    const fullSetSize = gtao.setSize.bind(gtao);
    gtao.setSize = (w, h) => fullSetSize(Math.max(1, Math.round(w * 0.5)), Math.max(1, Math.round(h * 0.5)));
    gtao.setSize(this.size.x, this.size.y);
    gtao.blendIntensity = 1.25;
    // Satuan LDU: jari-jari AO sekitar satu brick tinggi.
    // distanceFallOff kecil dan depthPhi/normalPhi besar meredam pita bergerigi di cakrawala,
    // tempat kedalaman melonjak dari tanah jauh ke langit.
    gtao.updateGtaoMaterial({ radius: 26, distanceExponent: 1, thickness: 10, scale: 2, samples: 8, distanceFallOff: 0.2 });
    gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 60, normalPhi: 6, radius: 8, rings: 2, samples: 12 });
    // AO membaca kedalaman/normal seluruh scene; kaca ikut membuat gelap sehingga tampak berkabut. Selama lintasan itu
    // saja, mesh bening disembunyikan (gambar akhirnya tetap menampilkan kaca).
    const aoRender = gtao.render.bind(gtao);
    const isGlass = (o) => {
      if (!o.isMesh || !o.visible) return false;
      const m = Array.isArray(o.material) ? o.material[0] : o.material;
      return m && m.transparent && m.opacity < 1 && (m.isMeshStandardMaterial || m.isMeshPhongMaterial || m.isMeshLambertMaterial);
    };
    gtao.render = (...args) => {
      const hidden = [];
      this.scene.traverse((o) => { if (isGlass(o)) { o.visible = false; hidden.push(o); } });
      try { aoRender(...args); } finally { hidden.forEach((o) => { o.visible = true; }); }
    };
    this.composer.addPass(gtao);
    this.composer.addPass(new OutputPass());
    this.gtao = gtao;
  }

  /** Menggambar satu frame: lewat composer (AO) bila dinyalakan, selain itu langsung. */
  render() {
    const { renderer, scene, camera } = this;
    if (!this.look.ao) { renderer.render(scene, camera); return; }
    try {
      this.ensureComposer();
      renderer.getDrawingBufferSize(this.size);
      if (this.composer.renderTarget1.width !== this.size.x || this.composer.renderTarget1.height !== this.size.y) {
        this.composer.setSize(this.size.x, this.size.y);
      }
      this.composer.render();
    } catch (err) {
      console.warn('AO dimatikan karena gagal:', err);
      this.look.ao = false;
      this.aoFailed = true;
      renderer.render(scene, camera);
    }
  }
}
