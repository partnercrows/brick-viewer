// Service worker EIL Bricks: aplikasi bisa dibuka lagi tanpa internet dan dipasang sebagai PWA.
//
// Dua strategi, karena dua jenis berkas:
// - Kode & halaman aplikasi (html/js/css/manifest): NETWORK-FIRST. Versi terbaru selalu
//   dipakai kalau ada sinyal - kalau tidak, versi yang terakhir tersimpan. Cache-first di sini
//   adalah resep "aplikasi tidak pernah ter-update" yang klasik.
// - Geometri part LDraw, three.js dari CDN, audio, model bawaan: CACHE-FIRST. Isinya tidak
//   pernah berubah untuk URL yang sama, dan jumlahnya ribuan - mengambil ulang tiap kali boros
//   kuota HP. Hanya yang pernah dipakai yang tersimpan (tidak mengunduh 78 MB di muka).
const VERSION = 'v7';
const SHELL = `eil-shell-${VERSION}`;
const ASSETS = `eil-assets-${VERSION}`;
const SHELL_FILES = [
  './', './index.html', './editor.html', './app.js', './editor.js', './io.js', './mpd.js', './decals.js', './photo.js',
  './connectors.js', './tracer.js', './ai-color-intent.js', './ai-fewshot.js', './ai-geometry.js', './scene.html', './scene.js', './scene/ldraw.js', './scene/vehicle.js', './scene/drive.js', './scene/collision.js', './scene/cameraRig.js', './scene/path.js', './scene/vehicleAudio.js', './scene/recorder.js', './scene/look.js', './scene/obstacles.js', './scene/hazardSound.js', './scene/rainbow.js', './scene/npc.js', './scene/world.js', './scene/carnival.js', './scene/person.js', './scene/spin.js', './scene/palette.js', './scene/take.js',
  './explorer.html', './explorer.js', './explorer/parts.js', './explorer/thumb.js', './explorer/fsdb.js', './explorer/status.js', './explorer/moves.js', './explorer/exts.js', './explorer/scan.js',
  './ui-bricks.css', './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL && k !== ASSETS).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

const isShell = (url) => url.origin === self.location.origin
  && (/\.(html|js|css|webmanifest)$/.test(url.pathname) || url.pathname.endsWith('/'))
  && !url.pathname.includes('/ldraw-library/');

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.pathname.startsWith('/api/')) return; // server lokal, selalu langsung

  if (isShell(url)) {
    e.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) { const copy = res.clone(); caches.open(SHELL).then((c) => c.put(req, copy)); }
          return res;
        })
        .catch(() => caches.match(req, { ignoreSearch: true })),
    );
    return;
  }

  e.respondWith(
    caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      // Hanya jawaban sukses yang disimpan: 404 dari tebakan jalur LDrawLoader tidak boleh
      // "terkunci" di cache dan menutupi berkas yang nanti benar-benar ada.
      if (res.ok) {
        const copy = res.clone();
        caches.open(ASSETS).then((c) => c.put(req, copy));
      }
      return res;
    })),
  );
});
