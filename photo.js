// EIL Bricks — "Render foto": path tracing, hasilnya seperti render Studio/Blender.
//
// Viewport biasa menggambar dengan rasterizer: cepat, tapi pantulan, bayangan lembut, dan kaca
// hanya perkiraan. Di sini satu gambar dihitung dengan melacak jalur cahaya (three-gpu-pathtracer):
// tiap sampel menambah ketelitian dan gambar menjadi bersih setelah beberapa ratus sampel.
//
// Modul ini berdiri sendiri. Ia memakai WebGLRenderer MILIKNYA SENDIRI di kanvas terpisah, jadi
// viewport utama (composer, bayangan, ukuran buffer) tidak tersentuh dan tidak perlu dipulihkan.
// app.js hanya menyerahkan model, kamera, dan beberapa angka lewat startPhotoRender().

import * as THREE from 'three';

const PT_VERSION = '0.0.23'; // 0.0.24+ mensyaratkan three >= 0.180; app ini memakai 0.169.
const PT_URL = `https://cdn.jsdelivr.net/npm/three-gpu-pathtracer@${PT_VERSION}/build/index.module.js`;

let libPromise = null;
function loadPathTracerLib() {
  if (!libPromise) {
    libPromise = import(PT_URL).catch((err) => {
      libPromise = null; // boleh dicoba lagi setelah koneksi pulih
      throw new Error(`Library path tracer gagal dimuat (${err.message}). Perlu koneksi internet sekali; sesudahnya tersimpan di cache.`);
    });
  }
  return libPromise;
}

const LDRAW_BLACK_HEX = '1b2a34';
const PHOTO_BLACK = new THREE.Color('#0b1116');

// Cahaya studio: kotak lampu besar (area light) di atas, ditambah pengisi dan lampu belakang.
// Sumber ini dibuat sebagai peta lingkungan karena path tracer mengambil sampel penting dari
// peta tersebut — kotak terang kecil pun menghasilkan bayangan lembut tanpa noise berlebihan.
function makeStudioEnvironment(keyDir) {
  const tex = new THREE.DataTexture(
    new Float32Array(256 * 128 * 4), 256, 128, THREE.RGBAFormat, THREE.FloatType,
    THREE.EquirectangularReflectionMapping, THREE.RepeatWrapping, THREE.ClampToEdgeWrapping,
    THREE.LinearFilter, THREE.LinearFilter,
  );
  const boxes = [
    { dir: keyDir.clone().normalize(), radius: 0.42, power: 7.0, tint: [1.0, 0.97, 0.92] },
    { dir: new THREE.Vector3(-keyDir.x, 0.35, -keyDir.z * 0.2).normalize(), radius: 0.55, power: 1.6, tint: [0.88, 0.94, 1.0] },
    { dir: new THREE.Vector3(-0.3, 0.45, -1).normalize(), radius: 0.35, power: 2.4, tint: [1.0, 0.96, 0.9] },
  ];
  const dir = new THREE.Vector3();
  const polar = new THREE.Spherical(1, 0, 0);
  const radiance = (d) => {
    // langit studio: terang di atas, lebih redup di bawah (pantulan lantai)
    const up = THREE.MathUtils.clamp(d.y * 0.5 + 0.5, 0, 1);
    let v = 0.25 + 0.55 * up;
    let r = v; let g = v; let b = v;
    for (const bx of boxes) {
      const cos = d.dot(bx.dir);
      const edge = Math.cos(bx.radius);
      if (cos > edge) {
        // tepi agak lembut supaya pantulan di bodi mobil tidak bergerigi
        const f = THREE.MathUtils.smoothstep(cos, edge, edge + (1 - edge) * 0.25);
        r += bx.power * f * bx.tint[0]; g += bx.power * f * bx.tint[1]; b += bx.power * f * bx.tint[2];
      }
    }
    return [r, g, b];
  };
  const data = tex.image.data;
  for (let y = 0; y < 128; y += 1) {
    for (let x = 0; x < 256; x += 1) {
      // Konvensi equirect three.js: u = atan2(z, x) / 2pi + 0.5, baris 0 = bawah.
      const az = (x / 256 - 0.5) * 2 * Math.PI;
      const el = (y / 128 - 0.5) * Math.PI;
      dir.set(Math.cos(el) * Math.cos(az), Math.sin(el), Math.cos(el) * Math.sin(az));
      const [r, g, b] = radiance(dir);
      const i = (y * 256 + x) * 4;
      data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 1;
    }
  }
  tex.needsUpdate = true;

  // Iradians rata-rata yang diterima permukaan datar menghadap atas, dipakai untuk menyetel
  // albedo lantai supaya warna lantai persis sama dengan latar (tanpa garis cakrawala).
  let irr = 0;
  const steps = 48;
  for (let i = 0; i < steps; i += 1) {
    const phi = ((i + 0.5) / steps) * (Math.PI / 2);
    for (let j = 0; j < steps * 2; j += 1) {
      polar.phi = phi; polar.theta = ((j + 0.5) / (steps * 2)) * 2 * Math.PI;
      dir.setFromSpherical(polar);
      const [r, g, b] = radiance(dir);
      irr += ((r + g + b) / 3) * Math.cos(phi) * Math.sin(phi) * (Math.PI / 2 / steps) * (Math.PI / steps);
    }
  }
  return { texture: tex, floorIrradiance: irr / Math.PI };
}

// Material raster -> material fisik untuk path tracer.
function convertMaterial(src, ctx) {
  const color = src.color ? src.color.clone() : new THREE.Color(0xcccccc);
  if (color.getHexString() === LDRAW_BLACK_HEX) color.copy(PHOTO_BLACK);
  const metal = src.metalness || 0;
  const m = new THREE.MeshPhysicalMaterial({ color, metalness: metal });

  const baseOpacity = src.userData && src.userData.baseOpacity !== undefined ? src.userData.baseOpacity : src.opacity;
  if (src.transparent && baseOpacity < 0.97) {
    // Plastik bening: kaca sungguhan (transmisi + pembiasan) menggantikan blending alpha.
    m.transmission = 1;
    m.ior = 1.5;
    m.roughness = 0.04;
    m.metalness = 0;
    m.side = THREE.DoubleSide;
    m.thickness = ctx.glassThickness;
    // Warna bening ringan tanpa membuat kaca hitam: warna dicampur ke putih sesuai opasitas.
    m.color.lerp(new THREE.Color(1, 1, 1), 1 - Math.max(0.15, baseOpacity) * 0.9);
    return m;
  }
  if (metal > 0.3) {
    m.roughness = Math.max(0.12, src.roughness ?? 0.3);
    return m;
  }
  // ABS: dasar semi-mengilap + lapisan pernis tipis yang tajam.
  m.roughness = 0.32;
  m.clearcoat = 0.6;
  m.clearcoatRoughness = 0.06;
  return m;
}

function convertDecalMaterial(src) {
  return new THREE.MeshStandardMaterial({
    map: src.map || null,
    color: src.color ? src.color.clone() : new THREE.Color(0xffffff),
    roughness: 0.45,
    metalness: 0,
    alphaTest: 0.5,
    side: THREE.DoubleSide,
  });
}

// Watermark di viewport sengaja TIDAK terkena cahaya (MeshBasicMaterial, toneMapped:false) -
// selalu sama terangnya apa pun temanya. Path tracer tidak punya "unlit": albedo dibuat hitam
// (tanpa kontribusi cahaya langsung/tak langsung) dan tekstur yang sama dipakai lewat emissive
// supaya tampil terang rata, lepas dari pencahayaan studio - alfa transparan tetap dari `map`.
function convertWatermarkMaterial(src) {
  return new THREE.MeshStandardMaterial({
    map: src.map || null,
    emissiveMap: src.map || null,
    emissive: new THREE.Color(1, 1, 1),
    color: new THREE.Color(0, 0, 0),
    transparent: true,
    depthWrite: false,
    roughness: 1,
    metalness: 0,
    side: THREE.DoubleSide,
  });
}

// --- Bevel (sudut membulat) -----------------------------------------------------------
// Model LDraw bersudut tajam, sedangkan brick asli punya tepi yang sedikit membulat yang
// menangkap cahaya sebagai garis kilau tipis. Path tracer tidak punya "bevel node", dan
// membulatkan geometri ribuan part tidak realistis, jadi normal permukaan dibelokkan di dekat
// tepi keras (seperti bevel shader di Blender): geometrinya tidak berubah, hanya arah normal
// untuk pantulan dan pencahayaan, sehingga tepinya tampak membulat.
//
// Tiap segitiga menyimpan, di atribut `tangent` per-vertex (tidak dipakai path tracer karena
// tidak ada normal map): xyz = normal wajah TETANGGA di sisi yang berlawanan dengan vertex itu,
// w = tinggi segitiga dari vertex itu (jarak ke sisi tersebut). Nol bila sisinya bukan tepi keras.
const BEVEL_MIN_ANGLE_COS = Math.cos(THREE.MathUtils.degToRad(35)); // lebih landai = bukan tepi keras
const BEVEL_MAX_FOLD_COS = -0.5; // lipatan lebih tajam dari ini dilewati

const bevelCache = new Map();

function buildBevelGeometry(src, scale) {
  const g = src.index ? src.toNonIndexed() : src.clone();
  if (!g.attributes.normal) g.computeVertexNormals();
  const pos = g.attributes.position;
  const nor = g.attributes.normal;
  const vc = pos.count;
  const tc = Math.floor(vc / 3);

  // las vertex yang posisinya sama supaya tepi bersama dikenali
  const ids = new Uint32Array(vc);
  const weld = new Map();
  for (let i = 0; i < vc; i += 1) {
    const key = `${Math.round(pos.getX(i) * 50)},${Math.round(pos.getY(i) * 50)},${Math.round(pos.getZ(i) * 50)}`;
    let id = weld.get(key);
    if (id === undefined) { id = weld.size; weld.set(key, id); }
    ids[i] = id;
  }

  const fn = new Float32Array(tc * 3);
  const area = new Float32Array(tc);
  const a = new THREE.Vector3(); const b = new THREE.Vector3(); const c = new THREE.Vector3();
  const e1 = new THREE.Vector3(); const e2 = new THREE.Vector3(); const n = new THREE.Vector3();
  for (let t = 0; t < tc; t += 1) {
    a.fromBufferAttribute(pos, t * 3); b.fromBufferAttribute(pos, t * 3 + 1); c.fromBufferAttribute(pos, t * 3 + 2);
    e1.subVectors(b, a); e2.subVectors(c, a);
    n.crossVectors(e1, e2);
    area[t] = n.length() * 0.5;
    // arah luar diambil dari normal atribut (winding LDraw tidak selalu konsisten)
    const ax = nor.getX(t * 3) + nor.getX(t * 3 + 1) + nor.getX(t * 3 + 2);
    const ay = nor.getY(t * 3) + nor.getY(t * 3 + 1) + nor.getY(t * 3 + 2);
    const az = nor.getZ(t * 3) + nor.getZ(t * 3 + 1) + nor.getZ(t * 3 + 2);
    const len = Math.hypot(ax, ay, az);
    if (len > 1e-6) { fn[t * 3] = ax / len; fn[t * 3 + 1] = ay / len; fn[t * 3 + 2] = az / len; }
    else if (area[t] > 0) { n.normalize(); fn[t * 3] = n.x; fn[t * 3 + 1] = n.y; fn[t * 3 + 2] = n.z; }
  }

  // sisi e segitiga t = sisi di seberang vertex e. Hanya sisi yang dipakai TEPAT dua segitiga
  // yang dianggap tepi; sisi yang dipakai tiga segitiga atau lebih (tumpang tindih) dilewati.
  const nb = new Int32Array(tc * 3).fill(-1);
  const edges = new Map(); // kunci sisi -> daftar slot (t*3+e)
  for (let t = 0; t < tc; t += 1) {
    for (let e = 0; e < 3; e += 1) {
      const va = ids[t * 3 + (e + 1) % 3]; const vb = ids[t * 3 + (e + 2) % 3];
      const key = va < vb ? va * vc + vb : vb * vc + va;
      const list = edges.get(key);
      if (list) list.push(t * 3 + e); else edges.set(key, [t * 3 + e]);
    }
  }
  edges.forEach((list) => {
    if (list.length !== 2) return;
    nb[list[0]] = Math.floor(list[1] / 3);
    nb[list[1]] = Math.floor(list[0] / 3);
  });

  const tan = new Float32Array(vc * 4);
  let hard = 0;
  for (let t = 0; t < tc; t += 1) {
    if (area[t] <= 0) continue;
    for (let e = 0; e < 3; e += 1) {
      const u = nb[t * 3 + e];
      if (u < 0) continue;
      const d = fn[t * 3] * fn[u * 3] + fn[t * 3 + 1] * fn[u * 3 + 1] + fn[t * 3 + 2] * fn[u * 3 + 2];
      if (d > BEVEL_MIN_ANGLE_COS || d < BEVEL_MAX_FOLD_COS) continue;
      a.fromBufferAttribute(pos, t * 3 + (e + 1) % 3); b.fromBufferAttribute(pos, t * 3 + (e + 2) % 3);
      const edgeLen = a.distanceTo(b);
      if (edgeLen < 1e-6) continue;
      const h = ((2 * area[t]) / edgeLen) * scale;
      const i4 = (t * 3 + e) * 4;
      tan[i4] = fn[u * 3]; tan[i4 + 1] = fn[u * 3 + 1]; tan[i4 + 2] = fn[u * 3 + 2]; tan[i4 + 3] = h;
      hard += 1;
    }
  }
  g.setAttribute('tangent', new THREE.BufferAttribute(tan, 4));
  return { geometry: g, hard };
}

// Dulu satu traverse() murni sinkron: untuk model ribuan keping ini bisa memblokir thread
// utama berdetik-detik TANPA sempat menggambar ulang apa pun - layar terlihat beku total (bukan
// cuma progress bar diam), "Hentikan" pun tidak responsif, dan pada model besar bisa memicu
// peringatan "Page Unresponsive" browser. Sekarang async: jeda ke browser tiap ~80ms kerja
// supaya UI tetap hidup, tombol Hentikan tetap responsif, dan ada progres nyata ("N/M bagian")
// alih-alih layar kosong yang terlihat macet.
async function applyBevel(root, onProgress, isCancelled) {
  let hardEdges = 0;
  const scaleVec = new THREE.Vector3();
  const meshes = [];
  root.traverse((n) => { if (n.isMesh && !n.userData.isDecal && n.geometry) meshes.push(n); });
  let lastYield = performance.now();
  for (let i = 0; i < meshes.length; i += 1) {
    const n = meshes[i];
    scaleVec.setFromMatrixScale(n.matrixWorld);
    const s = (scaleVec.x + scaleVec.y + scaleVec.z) / 3;
    const key = `${n.geometry.uuid}|${s.toFixed(3)}`;
    let entry = bevelCache.get(key);
    if (!entry) { entry = buildBevelGeometry(n.geometry, s); bevelCache.set(key, entry); }
    n.geometry = entry.geometry;
    hardEdges += entry.hard;
    if (performance.now() - lastYield > 80) {
      onProgress?.(i + 1, meshes.length);
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
      if (isCancelled?.()) return hardEdges;
      lastYield = performance.now();
    }
  }
  onProgress?.(meshes.length, meshes.length);
  return hardEdges;
}

// Menyisipkan pembelokan normal ke shader path tracer, tepat setelah normal mulus diambil.
const NORMAL_FETCH = /vec3 normal = normalize\( textureSampleBarycoord\(\s*attributesArray,\s*ATTR_NORMAL,\s*surfaceHit\.barycoord,\s*surfaceHit\.faceIndices\.xyz\s*\)\.xyz \);/;
function patchShaderForBevel(material, width) {
  const src = material.fragmentShader;
  if (!NORMAL_FETCH.test(src)) {
    console.warn('photo: titik sisip bevel tidak ditemukan di shader; bevel dilewati');
    return false;
  }
  const w = width.toFixed(5);
  const edge = (i, comp) => `
			if ( bt${i}.w > 0.0 ) {
				float bw = min( ${w}, 0.45 * bt${i}.w );
				float k = clamp( 1.0 - bbc.${comp} * bt${i}.w / bw, 0.0, 1.0 );
				bn = normalize( mix( bn, normalize( normal + normalize( bt${i}.xyz ) ), k ) );
			}`;
  const block = `
		{
			// bevel: dekat tepi keras, normal dibelokkan ke arah rata-rata dua wajah
			uvec3 bfi = surfaceHit.faceIndices.xyz;
			vec3 bbc = surfaceHit.barycoord;
			vec4 bt0 = texelFetch1D( attributesArray, ATTR_TANGENT, bfi.x );
			vec4 bt1 = texelFetch1D( attributesArray, ATTR_TANGENT, bfi.y );
			vec4 bt2 = texelFetch1D( attributesArray, ATTR_TANGENT, bfi.z );
			vec3 bn = normal;${edge(0, 'x')}${edge(1, 'y')}${edge(2, 'z')}
			normal = bn;
		}`;
  material.fragmentShader = src.replace(NORMAL_FETCH, (m) => m + block);
  material.needsUpdate = true;
  return true;
}

async function buildPhotoScene({ model, groundY, modelMaxDim, background, transparent, keyDir, bevel, watermarkMesh, onBevelProgress, isCancelled }) {
  const scene = new THREE.Scene();
  model.updateMatrixWorld(true);

  const clone = model.clone(true);
  clone.matrixAutoUpdate = false;
  clone.matrix.copy(model.matrixWorld);
  clone.matrixWorld.copy(model.matrixWorld);

  const drop = [];
  clone.traverse((n) => {
    if (n.isLine || n.isPoints || n.isSprite || n.visible === false) drop.push(n);
  });
  drop.forEach((n) => n.parent && n.parent.remove(n));

  const ctx = { glassThickness: modelMaxDim * 0.004 };
  const cache = new Map();
  const conv = (m, decal) => {
    if (!m) return m;
    const key = m;
    if (!cache.has(key)) cache.set(key, decal ? convertDecalMaterial(m) : convertMaterial(m, ctx));
    return cache.get(key);
  };
  clone.traverse((n) => {
    if (!n.isMesh) return;
    const decal = !!n.userData.isDecal;
    n.material = Array.isArray(n.material) ? n.material.map((m) => conv(m, decal)) : conv(n.material, decal);
    n.castShadow = true;
    n.receiveShadow = true;
  });
  scene.add(clone);

  const env = makeStudioEnvironment(keyDir);
  scene.environment = env.texture;

  const target = new THREE.Color(background);
  if (transparent) {
    scene.background = null;
  } else {
    // Lantai: albedo disetel agar cahaya yang dipantulkannya sama dengan warna latar.
    const albedo = new THREE.Color(
      Math.min(0.95, target.r / env.floorIrradiance),
      Math.min(0.95, target.g / env.floorIrradiance),
      Math.min(0.95, target.b / env.floorIrradiance),
    );
    // 80x/2000 minimal (nilai lama) cukup untuk bidikan dekat, tapi bidikan yang kameranya
    // ditarik jauh ke belakang (ala foto produk/galeri - lihat perbaikan serupa di viewport
    // utama untuk "garis lantai") bisa melihat sampai lewat tepi lantai ini; di baliknya
    // kosong dan terbaca sebagai pita gelap di bagian atas bingkai. Dilebarkan jauh supaya
    // tepinya praktis tidak pernah masuk bingkai pada rasio zoom yang wajar.
    const size = Math.max(modelMaxDim * 400, 8000);
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(size, size),
      new THREE.MeshPhysicalMaterial({ color: albedo, roughness: 1, metalness: 0, ior: 1.0, specularIntensity: 0, specularColor: new THREE.Color(0, 0, 0) }),
    );
    floor.rotation.x = -Math.PI / 2;
    // groundY dari viewport sengaja diturunkan 1% dari dimensi model (cegah z-fighting bayangan
    // raster). Di path tracer tidak ada masalah itu, dan celah tersebut membuat ban tampak
    // melayang dengan bayangan terpisah. Lantai dipasang tepat di dasar model sebenarnya.
    const bottom = new THREE.Box3().setFromObject(clone).min.y;
    floor.position.y = Number.isFinite(bottom) ? bottom - modelMaxDim * 0.0003 : groundY;
    floor.receiveShadow = true;
    scene.add(floor);
    scene.background = target;
  }

  // Watermark hidup di `scene` viewport, bukan di `model` - clone(true) di atas tidak
  // membawanya serta. Posisi/rotasi/skala sudah dalam ruang scene yang sama (bukan anak
  // `model`), jadi cukup clone lalu tempel apa adanya, materialnya saja yang diganti supaya
  // tetap "tidak kena cahaya" di path tracer.
  if (watermarkMesh) {
    const wmClone = watermarkMesh.clone();
    wmClone.material = convertWatermarkMaterial(watermarkMesh.material);
    scene.add(wmClone);
  }
  scene.updateMatrixWorld(true);
  const bevelEdges = bevel ? await applyBevel(clone, onBevelProgress, isCancelled) : 0;
  return { scene, bevelEdges };
}

/**
 * Mulai render foto. Mengembalikan kontroler; render berjalan sendiri sampai `samples` tercapai.
 *
 * opts: model, camera, groundY, modelMaxDim, keyDir (Vector3), background (hex/Color),
 *       transparent, width, height, samples, bounces, exposure, onProgress({samples,total,phase}).
 */
export async function startPhotoRender(opts) {
  const {
    model, camera, groundY, modelMaxDim, keyDir, background = 0x96989b, transparent = false,
    width, height, samples = 256, bounces = 5, exposure = 0.85, bevel = true, watermarkMesh = null, onProgress = () => {},
  } = opts;

  onProgress({ samples: 0, total: samples, phase: 'Memuat path tracer...' });
  const lib = await loadPathTracerLib();

  const canvas = document.createElement('canvas');
  const renderer = new THREE.WebGLRenderer({
    canvas, antialias: false, alpha: true, preserveDrawingBuffer: true, powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(1);
  renderer.setSize(width, height, false);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = exposure;
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  let cancelled = false;
  let finished = false;
  let raf = 0;
  let tracer = null;

  const cleanup = () => {
    cancelAnimationFrame(raf);
    try { if (tracer && tracer._pathTracer) tracer._pathTracer.dispose(); } catch (e) { /* sudah bersih */ }
    try { renderer.dispose(); renderer.forceContextLoss(); } catch (e) { /* konteks sudah hilang */ }
  };

  const controller = {
    canvas,
    get samples() { return tracer ? tracer.samples : 0; },
    get finished() { return finished; },
    cancel() { cancelled = true; },
    dispose() { cancelled = true; cleanup(); },
    toBlob() {
      return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    },
    done: null,
  };

  controller.done = (async () => {
    onProgress({ samples: 0, total: samples, phase: 'Membangun adegan...' });
    // beri browser satu frame untuk menampilkan pesan sebelum build BVH yang memblokir thread
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    if (cancelled) { cleanup(); return false; }

    const { scene, bevelEdges } = await buildPhotoScene({
      model, groundY, modelMaxDim, background, transparent, keyDir, bevel, watermarkMesh,
      isCancelled: () => cancelled,
      onBevelProgress: (done, total) => onProgress({ samples: 0, total: samples, phase: `Menyiapkan tepi membulat... ${done}/${total} bagian` }),
    });
    if (cancelled) { cleanup(); return false; }
    const cam = new THREE.PerspectiveCamera(camera.fov, width / height, camera.near, camera.far);
    cam.position.copy(camera.position);
    cam.quaternion.copy(camera.quaternion);
    cam.updateMatrixWorld(true);

    tracer = new lib.WebGLPathTracer(renderer);
    tracer.bounces = bounces;
    tracer.transmissiveBounces = 4;
    tracer.filterGlossyFactor = 0.5;
    tracer.multipleImportanceSampling = true;
    tracer.tiles.set(2, 2);
    tracer.renderDelay = 0;
    tracer.minSamples = 0;
    tracer.fadeDuration = 0;
    tracer.rasterizeScene = false;
    tracer.dynamicLowRes = false;
    tracer.textureSize.set(1024, 1024);
    if (bevelEdges > 0) {
      patchShaderForBevel(tracer._pathTracer.material, THREE.MathUtils.clamp(modelMaxDim * 0.0035, 0.4, 3));
    }
    tracer.setScene(scene, cam);

    onProgress({ samples: 0, total: samples, phase: 'Merender...' });
    await new Promise((resolve) => {
      const step = () => {
        if (cancelled) { resolve(); return; }
        tracer.renderSample();
        const done = Math.floor(tracer.samples);
        onProgress({ samples: done, total: samples, phase: 'Merender...' });
        if (tracer.samples >= samples) { finished = true; resolve(); return; }
        raf = requestAnimationFrame(step);
      };
      step();
    });
    // Tampilan terakhir harus sudah tergambar di kanvas sebelum disimpan.
    return finished;
  })();

  return controller;
}
