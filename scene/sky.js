// Langit berawan, matahari/bulan/bintang, dan hujan untuk halaman scene.
//
// Awan digambar oleh shader pada bola langit tambahan (derau fbm diproyeksikan ke lapisan datar, bergeser pelan menurut
// waktu), jadi ringan dan ikut terekam video. Matahari, bulan, dan bintang dibuat pada bola lain dengan pencampuran
// aditif; keduanya diredam oleh kerapatan awan di arah yang sama. Hujan = garis-garis pendek yang jatuh di dalam kotak
// di sekitar kamera (posisi dibungkus terhadap kamera, tanpa membangun ulang geometri).
import * as THREE from 'three';

const NOISE = `
float hash21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vnoise(vec2 p) {
  vec2 i = floor(p); vec2 f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x), mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x), f.y);
}
float fbm(vec2 p) { float s = 0.0; float a = 0.5; for (int i = 0; i < 4; i++) { s += a * vnoise(p); p = p * 2.03 + 7.1; a *= 0.5; } return s; }
float fbm3(vec2 p) { float s = 0.0; float a = 0.5; for (int i = 0; i < 3; i++) { s += a * vnoise(p); p = p * 2.03 + 7.1; a *= 0.5; } return s; }
float cloudDensity(vec3 d, float time, float cover) {
  float h = d.y;
  if (h <= 0.0) return 0.0;
  vec2 uv = d.xz / (h + 0.2) * 0.85 + vec2(time * 0.012, time * 0.004);
  float n = fbm(uv * 1.3) * 0.72 + fbm3(uv * 3.4 + 11.0) * 0.28;
  return smoothstep(1.0 - cover, 1.0 - cover + 0.13, n) * smoothstep(0.0, 0.16, h);
}
`;

const VERT = `
varying vec3 vDir;
void main() { vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
`;

const CLOUD_FRAG = `
varying vec3 vDir;
uniform float uTime; uniform float uCover; uniform float uDark; uniform vec3 uLit; uniform vec3 uShade; uniform vec3 uSunDir;
${NOISE}
void main() {
  vec3 d = normalize(vDir);
  float dens = cloudDensity(d, uTime, uCover);
  if (dens <= 0.002) discard;
  // sisi awan yang membelakangi matahari lebih gelap: bandingkan kerapatan sedikit ke arah matahari
  float dens2 = cloudDensity(normalize(d + uSunDir * 0.06), uTime, uCover);
  float shade = clamp(0.35 + (dens - dens2) * 2.2 + uDark * 0.7, 0.0, 1.0);
  vec3 c = mix(uLit, uShade, shade);
  gl_FragColor = vec4(c, dens);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const GLOW_FRAG = `
varying vec3 vDir;
uniform float uTime; uniform float uCover; uniform float uSunVis; uniform float uNight; uniform vec3 uSunDir; uniform vec3 uMoonDir;
${NOISE}
void main() {
  vec3 d = normalize(vDir);
  if (uSunVis + uNight <= 0.001 || d.y < -0.02) discard;
  float sd = max(dot(d, uSunDir), 0.0);
  vec3 col = vec3(1.0, 0.92, 0.75) * (smoothstep(0.99935, 0.99975, sd) * 7.0 + pow(sd, 380.0) * 0.8 + pow(sd, 48.0) * 0.16) * uSunVis;
  float md = max(dot(d, uMoonDir), 0.0);
  col += vec3(0.86, 0.9, 1.0) * (smoothstep(0.9993, 0.9997, md) * 1.6 + pow(md, 260.0) * 0.18) * uNight;
  vec3 sp = d * 80.0;
  vec3 sc = floor(sp);
  vec3 sf = fract(sp) - 0.5;
  float r = hash21(sc.xy + sc.z * 17.3);
  vec3 off = (vec3(hash21(sc.xy + 3.1), hash21(sc.yz + 7.7), hash21(sc.zx + 1.9)) - 0.5) * 0.6;
  float star = step(0.97, r) * smoothstep(0.1, 0.0, length(sf - off)) * (0.6 + 0.4 * sin(uTime * 2.0 + r * 80.0)) * smoothstep(0.02, 0.25, d.y);
  col += vec3(0.85, 0.9, 1.0) * star * 1.9 * uNight;
  if (dot(col, vec3(1.0)) < 0.002) discard;
  float dens = cloudDensity(d, uTime, uCover);
  gl_FragColor = vec4(col * (1.0 - dens * 0.92), 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export const WEATHER = {
  clear: { label: 'Cerah', cover: 0.3, dark: 0, desat: 0, sunVis: 1, light: 1, fog: 1, rain: 0 },
  partly: { label: 'Berawan', cover: 0.58, dark: 0.12, desat: 0.12, sunVis: 0.85, light: 0.92, fog: 0.95, rain: 0 },
  overcast: { label: 'Mendung', cover: 0.9, dark: 0.7, desat: 0.65, sunVis: 0, light: 0.62, fog: 0.6, rain: 0 },
  rain: { label: 'Hujan', cover: 0.98, dark: 0.92, desat: 0.8, sunVis: 0, light: 0.5, fog: 0.42, rain: 1 },
};

export class SkyLayers {
  constructor(scene, radius) {
    const geo = new THREE.SphereGeometry(radius * 0.99, 48, 28);
    this.cloudMat = new THREE.ShaderMaterial({
      vertexShader: VERT, fragmentShader: CLOUD_FRAG, transparent: true, depthWrite: false, side: THREE.BackSide, fog: false,
      uniforms: {
        uTime: { value: 0 }, uCover: { value: 0.3 }, uDark: { value: 0 },
        uLit: { value: new THREE.Color(1, 1, 1) }, uShade: { value: new THREE.Color(0.6, 0.65, 0.72) }, uSunDir: { value: new THREE.Vector3(0.5, 0.7, 0.3) },
      },
    });
    this.glowMat = new THREE.ShaderMaterial({
      vertexShader: VERT, fragmentShader: GLOW_FRAG, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.BackSide, fog: false,
      uniforms: {
        uTime: { value: 0 }, uCover: { value: 0.3 }, uSunVis: { value: 1 }, uNight: { value: 0 },
        uSunDir: { value: new THREE.Vector3(0.5, 0.7, 0.3) }, uMoonDir: { value: new THREE.Vector3(-0.35, 0.6, -0.55).normalize() },
      },
    });
    this.glow = new THREE.Mesh(geo, this.glowMat);
    this.clouds = new THREE.Mesh(geo, this.cloudMat);
    this.glow.renderOrder = -999;
    this.clouds.renderOrder = -998;
    [this.glow, this.clouds].forEach((m) => { m.frustumCulled = false; scene.add(m); });
    this.time = 0;
  }

  set visible(v) { this.glow.visible = v; this.clouds.visible = v; }

  configure({ cover, dark, lit, shade, sunVis, night }) {
    this.cloudMat.uniforms.uCover.value = cover;
    this.cloudMat.uniforms.uDark.value = dark;
    this.cloudMat.uniforms.uLit.value.copy(lit);
    this.cloudMat.uniforms.uShade.value.copy(shade);
    this.glowMat.uniforms.uCover.value = cover;
    this.glowMat.uniforms.uSunVis.value = sunVis;
    this.glowMat.uniforms.uNight.value = night;
  }

  update(dt, sunDir, cameraPos) {
    this.time += dt;
    [this.cloudMat, this.glowMat].forEach((m) => { m.uniforms.uTime.value = this.time; m.uniforms.uSunDir.value.copy(sunDir); });
    // Langit mengikuti kamera (jarak tak berhingga), jadi pesawat yang terbang jauh tidak keluar dari bola langit.
    this.glow.position.set(cameraPos.x, 0, cameraPos.z);
    this.clouds.position.copy(this.glow.position);
  }
}

const BOX = 2600;
const RAIN_H = 1700;

const RAIN_VERT = `
attribute float aEnd;
uniform float uTime; uniform vec3 uCam; uniform float uBox; uniform float uH; uniform float uSpeed; uniform float uWind; uniform float uLen;
varying float vEnd;
void main() {
  float fall = mod(position.y - uTime * uSpeed, uH);
  float x = uCam.x + mod(position.x + uTime * uWind - uCam.x, uBox) - uBox * 0.5;
  float z = uCam.z + mod(position.z - uCam.z, uBox) - uBox * 0.5;
  float y = max(uCam.y - 700.0 + fall, 0.0);
  vEnd = aEnd;
  vec3 p = vec3(x + aEnd * uWind * 0.03, y + aEnd * uLen, z);
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
}
`;
const RAIN_FRAG = `
varying float vEnd;
uniform vec3 uColor; uniform float uOpacity;
void main() {
  gl_FragColor = vec4(uColor, uOpacity * (1.0 - 0.55 * vEnd));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// Hujan dihitung seluruhnya di GPU (posisi tiap butir dari waktu dan posisi kamera di vertex shader), jadi tidak ada
// pekerjaan CPU per frame berapa pun jumlah butirnya.
export class Rain {
  constructor(scene, max = 5200) {
    this.max = max;
    this.geo = new THREE.BufferGeometry();
    const pos = new Float32Array(max * 6);
    const end = new Float32Array(max * 2);
    let a = 12345;
    const r = () => { a = (a * 1664525 + 1013904223) >>> 0; return a / 4294967296; };
    for (let i = 0; i < max; i += 1) {
      const x = r() * BOX; const y = r() * RAIN_H; const z = r() * BOX;
      pos.set([x, y, z, x, y, z], i * 6);
      end[i * 2 + 1] = 1;
    }
    this.geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this.geo.setAttribute('aEnd', new THREE.BufferAttribute(end, 1));
    this.mat = new THREE.ShaderMaterial({
      vertexShader: RAIN_VERT, fragmentShader: RAIN_FRAG, transparent: true, depthWrite: false, fog: false,
      uniforms: {
        uTime: { value: 0 }, uCam: { value: new THREE.Vector3() }, uBox: { value: BOX }, uH: { value: RAIN_H },
        uSpeed: { value: 1500 }, uWind: { value: 160 }, uLen: { value: 46 }, uColor: { value: new THREE.Color(0xc4d4e4) }, uOpacity: { value: 0.42 },
      },
    });
    this.lines = new THREE.LineSegments(this.geo, this.mat);
    this.lines.frustumCulled = false;
    this.lines.renderOrder = 900;
    this.lines.visible = false;
    scene.add(this.lines);
    this.count = 0;
  }

  set visible(v) { this.lines.visible = v; }

  setDensity(d) {
    this.count = Math.floor(this.max * THREE.MathUtils.clamp(d, 0, 1));
    this.geo.setDrawRange(0, this.count * 2);
  }

  update(dt, cam) {
    if (!this.lines.visible || !this.count) return;
    this.mat.uniforms.uTime.value += dt;
    this.mat.uniforms.uCam.value.copy(cam);
  }
}
