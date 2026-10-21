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
import { FLOORS, floorTexture, roadTexture } from './floor.js';
import { SkyLayers, Rain, WEATHER } from './sky.js';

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

export const defaultLook = () => ({ theme: 'siang', ...THEMES.siang, ao: false, shadows: true, floor: 'plain', floorScale: 1, weather: 'clear' });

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
    // Lantai bertekstur, penanda jalan, awan/matahari, dan hujan.
    this.roadGroup = new THREE.Group();
    this.roadGroup.visible = false;
    scene.add(this.roadGroup);
    this.layers = new SkyLayers(scene, SKY_RADIUS);
    this.rain = new Rain(scene);
    this.rainDensity = 0.6;     // diatur dari preset kualitas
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
    this.scene.background = null;
    this.grid.visible = !!l.grid;
    // Cuaca hanya untuk gaya "Langit + tanah"; di studio tidak ada langit.
    const w = cove ? WEATHER.clear : (WEATHER[l.weather] || WEATHER.clear);
    this.applyFloor(l, cove, w);
    this.applyWeather(l, cove, w);
    this.sun.intensity = 1.1 * l.light * w.light;
    this.hemi.intensity = 0.35 * l.light * (1 + 0.25 * w.desat);
    this.renderer.toneMappingExposure = this.baseExposure * (0.6 + 0.4 * l.light);
    this.setShadows(l.shadows !== false);
    return this.look;
  }

  /** Lantai: tekstur prosedural (dan penanda jalan raya) atau warna polos. */
  applyFloor(l, cove, w) {
    const kind = FLOORS[l.floor] ? l.floor : 'plain';
    const def = FLOORS[kind];
    const useMap = !cove && kind !== 'plain';
    const baseKind = useMap ? (def.base || kind) : null;
    const tex = useMap ? floorTexture(baseKind) : null;
    const mat = this.skyGroundMat;
    const wet = w.rain ? 1 : 0;
    if (tex) {
      const tile = (FLOORS[baseKind].tile || 700) * (l.floorScale || 1);
      tex.repeat.set((SKY_RADIUS * 2) / tile, (SKY_RADIUS * 2) / tile);
      mat.map = tex;
      mat.color.setScalar(1 - 0.28 * wet);
      mat.roughness = Math.max(0.2, (FLOORS[baseKind].roughness ?? 1) - 0.4 * wet);
    } else {
      mat.map = null;
      mat.color.set(l.ground);
      if (wet) mat.color.multiplyScalar(0.72);
      mat.roughness = 1 - 0.4 * wet;
    }
    mat.needsUpdate = true;
    this.buildRoad(useMap && def.roadAxes ? def.roadAxes : 0, wet);
  }

  buildRoad(axes, wet) {
    const key = `${axes}`;
    if (this.roadKey !== key) {
      this.roadKey = key;
      while (this.roadGroup.children.length) {
        const c = this.roadGroup.children.pop();
        c.geometry.dispose();
        if (c.material.map && c.material.map !== roadTexture()) c.material.map.dispose();
        c.material.dispose();
      }
      if (axes) {
        const W = 960;
        const half = SKY_RADIUS;
        const mk = (len, rotY, cx, cz, tex) => {
          const t = tex.clone();
          t.needsUpdate = true;
          t.wrapS = THREE.ClampToEdgeWrapping;
          t.wrapT = THREE.RepeatWrapping;
          t.repeat.set(1, len / 1920);
          const m = new THREE.Mesh(new THREE.PlaneGeometry(W, len), new THREE.MeshStandardMaterial({
            map: t, roughness: 0.92, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
          }));
          m.rotation.set(-Math.PI / 2, 0, rotY, 'YXZ');
          m.position.set(cx, 0.4, cz);
          m.receiveShadow = true;
          this.roadGroup.add(m);
        };
        const road = roadTexture();
        if (axes === 1) {
          mk(half * 2, 0, 0, 0, road);
        } else {
          const arm = half - W / 2;
          mk(arm, 0, 0, -(W / 2 + arm / 2), road);      // utara
          mk(arm, 0, 0, W / 2 + arm / 2, road);         // selatan
          mk(arm, Math.PI / 2, -(W / 2 + arm / 2), 0, road);   // barat
          mk(arm, Math.PI / 2, W / 2 + arm / 2, 0, road);      // timur
          const center = floorTexture('asphalt').clone();
          center.needsUpdate = true;
          center.repeat.set(W / 900, W / 900);
          const c = new THREE.Mesh(new THREE.PlaneGeometry(W, W), new THREE.MeshStandardMaterial({
            map: center, roughness: 0.92, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
          }));
          c.rotation.x = -Math.PI / 2;
          c.position.set(0, 0.4, 0);
          c.receiveShadow = true;
          this.roadGroup.add(c);
        }
      }
    }
    this.roadGroup.visible = axes > 0;
    this.roadGroup.children.forEach((m) => { m.material.color.setScalar(1 - 0.25 * wet); m.material.roughness = 0.92 - 0.4 * wet; });
  }

  /** Awan, matahari/bulan/bintang, kabut, warna langit, dan hujan menurut cuaca. */
  applyWeather(l, cove, w) {
    this.layers.visible = !cove;
    this.rain.visible = !cove && w.rain > 0;
    this.rain.setDensity(w.rain ? this.rainDensity : 0);
    if (cove) { this.scene.fog = null; return; }
    const night = THREE.MathUtils.clamp((0.7 - l.light) / 0.35, 0, 1);      // malam = 1
    // Langit memudar ke abu-abu saat mendung/hujan; kecerahan abu mengikuti terang tema.
    const grayTop = new THREE.Color('#6a7079').multiplyScalar(0.3 + 0.7 * l.light);
    const grayHor = new THREE.Color('#a2a8b0').multiplyScalar(0.3 + 0.7 * l.light);
    const top = new THREE.Color(l.a).lerp(grayTop, w.desat);
    const hor = new THREE.Color(l.b).lerp(grayHor, w.desat);
    this.paintSky({ ...l, a: `#${top.getHexString()}`, b: `#${hor.getHexString()}`, mode: 'sky' });
    const fogNear = 3500 * w.fog;
    const fogFar = 9000 * w.fog;
    this.scene.fog = new THREE.Fog(hor.clone(), fogNear, fogFar);
    const bright = 0.3 + 0.7 * l.light;
    const lit = new THREE.Color(1, 1, 1).lerp(hor.clone().multiplyScalar(1.4), l.theme === 'senja' ? 0.45 : 0.12).multiplyScalar(bright * (1 - 0.35 * w.desat));
    const shade = lit.clone().multiplyScalar(0.62 - 0.22 * w.dark).lerp(new THREE.Color(0.36, 0.4, 0.48).multiplyScalar(bright), 0.35);
    this.layers.configure({
      cover: night > 0.5 ? Math.min(w.cover, 0.5) : w.cover, dark: w.dark, lit, shade,
      sunVis: night > 0.5 ? 0 : w.sunVis, night: night * (1 - 0.8 * w.desat),
    });
  }

  /** Dipanggil tiap frame: gerak awan, hujan, dan arah matahari. */
  tick(dt) {
    const sunDir = new THREE.Vector3().subVectors(this.sun.position, this.sun.target.position).normalize();
    this.layers.update(dt, sunDir, this.camera.position);
    this.sky.position.set(this.camera.position.x, 0, this.camera.position.z);
    this.rain.update(dt, this.camera.position);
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
