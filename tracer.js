// EIL Bricks — Panel "Tiru dari Petunjuk".
//
// PDF petunjuk LEGO hanya gambar 2D per langkah, tidak ada data 3D di dalamnya, jadi
// tidak ada konversi otomatis yang jujur. Yang bisa dilakukan editor adalah memangkas
// pekerjaan manualnya: halaman petunjuk tampil di sebelah viewport, dan daftar part dari
// Rebrickable (CSV) menjadi checklist — kolom "terpasang" dihitung dari dokumen yang
// sedang diedit, jadi terlihat langsung part apa yang masih kurang. Menekan satu baris
// menambahkan part itu dengan warna yang benar.
//
// Berdiri sendiri: editor.js hanya menyerahkan `api` kecil (lihat initTracer), sehingga
// modul ini tidak menyentuh state editor selain lewat pintu itu.

const PDFJS_VERSION = '4.10.38';
const PDFJS_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.min.mjs`;
const PDFJS_WORKER = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.worker.min.mjs`;

let pdfjsPromise = null;
function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import(PDFJS_URL).then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
      return lib;
    });
  }
  return pdfjsPromise;
}

/** CSV sederhana yang mengenal tanda kutip; cukup untuk ekspor Rebrickable. */
export function parseCsv(text) {
  const rows = [];
  let row = []; let cell = ''; let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i += 1; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell); cell = '';
      if (row.some((v) => v !== '')) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((v) => v !== '')) rows.push(row);
  return rows;
}

/**
 * Inventaris Rebrickable -> [{ file, colour, need }]. Nomor part Rebrickable umumnya sama
 * dengan nama berkas LDraw (3023 -> 3023.dat), dan nomor warnanya sengaja diselaraskan
 * dengan LDraw untuk warna-warna umum. Baris "spare" dilewati: itu cadangan di kotak,
 * bukan bagian model.
 */
export function parseInventory(text) {
  const rows = parseCsv(text);
  if (rows.length < 2) return [];
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const iPart = head.indexOf('part');
  const iColor = head.indexOf('color');
  const iQty = head.indexOf('quantity');
  const iSpare = head.indexOf('is spare');
  if (iPart < 0 || iColor < 0 || iQty < 0) return [];
  const merged = new Map();
  rows.slice(1).forEach((r) => {
    if (iSpare >= 0 && /^t/i.test((r[iSpare] || '').trim())) return;
    const part = (r[iPart] || '').trim();
    const colour = parseInt(r[iColor], 10);
    const need = parseInt(r[iQty], 10);
    if (!part || !Number.isFinite(colour) || !Number.isFinite(need)) return;
    // 9999 = "warna apa saja" (lembar stiker dsb.): bukan warna LDraw dan bukan keping yang dirakit.
    if (colour === 9999) return;
    const file = `${part.toLowerCase()}.dat`;
    const key = `${file}|${colour}`;
    const hit = merged.get(key);
    if (hit) hit.need += need;
    else merged.set(key, { file, colour, need });
  });
  return [...merged.values()];
}

/**
 * api = {
 *   addPart(file, colour): Promise   — menambah satu part ke dokumen aktif
 *   placedCounts(): Map<"file|colour", number>
 *   catalogHas(file): Promise<boolean>
 *   setStatus(text)
 * }
 */
export function initTracer(api) {
  const panel = document.getElementById('tracerPanel');
  if (!panel) return { open() {}, close() {}, toggle() {} };
  const $ = (id) => document.getElementById(id);
  const pageCanvas = $('tracerCanvas');
  const pageInfo = $('tracerPageInfo');
  const listEl = $('tracerList');
  const noteEl = $('tracerNote');
  const hideDoneEl = $('tracerHideDone');

  let pdf = null; let pageNo = 1; let renderToken = 0;
  let inventory = []; let missing = new Set(); let pollTimer = 0;

  async function renderPage() {
    if (!pdf) return;
    const token = ++renderToken;
    const page = await pdf.getPage(pageNo);
    if (token !== renderToken) return;
    // Lebar mengikuti panel; 2x untuk layar rapat piksel supaya part kecil tetap terbaca.
    const base = page.getViewport({ scale: 1 });
    const cssW = pageCanvas.parentElement.clientWidth || 360;
    const scale = (cssW / base.width) * Math.min(window.devicePixelRatio || 1, 2);
    const vp = page.getViewport({ scale });
    pageCanvas.width = Math.round(vp.width);
    pageCanvas.height = Math.round(vp.height);
    pageCanvas.style.width = '100%';
    await page.render({ canvasContext: pageCanvas.getContext('2d'), viewport: vp }).promise;
    pageInfo.textContent = `${pageNo} / ${pdf.numPages}`;
  }

  function gotoPage(n) {
    if (!pdf) return;
    pageNo = Math.min(pdf.numPages, Math.max(1, n));
    renderPage().catch((e) => api.setStatus(`Halaman gagal dirender: ${e.message}`));
  }

  function refreshList() {
    listEl.innerHTML = '';
    if (!inventory.length) {
      noteEl.textContent = 'Belum ada inventaris. Unduh CSV dari halaman set di Rebrickable (Export Parts → CSV), lalu buka di sini.';
      return;
    }
    const placed = api.placedCounts();
    let needTotal = 0; let doneTotal = 0;
    const rows = inventory.map((it) => {
      const have = placed.get(`${it.file}|${it.colour}`) || 0;
      needTotal += it.need; doneTotal += Math.min(have, it.need);
      return { ...it, have };
    });
    noteEl.textContent = `${doneTotal} / ${needTotal} keping terpasang`
      + (missing.size ? ` · ${missing.size} nomor part tidak dikenal katalog (ditandai !)` : '');
    rows
      .filter((r) => !(hideDoneEl.checked && r.have >= r.need))
      .sort((a, b) => (a.have >= a.need) - (b.have >= b.need) || a.file.localeCompare(b.file, undefined, { numeric: true }))
      .forEach((r) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'tracerRow' + (r.have >= r.need ? ' done' : '') + (missing.has(r.file) ? ' bad' : '');
        btn.title = missing.has(r.file)
          ? `${r.file} tidak ada di katalog — nomor Rebrickable bisa berbeda dari LDraw`
          : `Tambah ${r.file} warna ${r.colour}`;
        btn.innerHTML = '<span class="tracerCount"></span><span class="tracerName"></span><span class="tracerColour"></span>';
        btn.children[0].textContent = `${r.have}/${r.need}`;
        btn.children[1].textContent = (missing.has(r.file) ? '! ' : '') + r.file;
        btn.children[2].textContent = `w${r.colour}`;
        btn.addEventListener('click', () => {
          api.addPart(r.file, r.colour).then(refreshList);
        });
        listEl.appendChild(btn);
      });
  }

  $('tracerPdfBtn').addEventListener('click', () => $('tracerPdfInput').click());
  $('tracerPdfInput').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try {
      api.setStatus('Membuka PDF petunjuk…');
      const lib = await loadPdfJs();
      pdf = await lib.getDocument({ data: new Uint8Array(await f.arrayBuffer()) }).promise;
      // Halaman pertama adalah sampul; langkah pertama biasanya beberapa halaman kemudian,
      // jadi tampilkan halaman pertama dan biarkan pengguna menelusuri.
      pageNo = 1;
      await renderPage();
      api.setStatus(`${f.name}: ${pdf.numPages} halaman.`);
    } catch (err) {
      api.setStatus(`PDF gagal dibuka: ${err.message}`);
    }
  });
  $('tracerPrev').addEventListener('click', () => gotoPage(pageNo - 1));
  $('tracerNext').addEventListener('click', () => gotoPage(pageNo + 1));

  $('tracerCsvBtn').addEventListener('click', () => $('tracerCsvInput').click());
  async function useInventory(text, label) {
    inventory = parseInventory(text);
    if (!inventory.length) {
      api.setStatus('CSV tidak dikenali — butuh kolom Part, Color, Quantity.');
      refreshList();
      return;
    }
    missing = new Set();
    const files = [...new Set(inventory.map((i) => i.file))];
    await Promise.all(files.map((file) => api.catalogHas(file).then((ok) => { if (!ok) missing.add(file); })));
    refreshList();
    api.setStatus(`${label}: ${inventory.length} baris part.`);
  }
  $('tracerCsvInput').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (f) await useInventory(await f.text(), f.name);
  });
  // Browser tidak bisa mengambil data Rebrickable langsung (tanpa header CORS), jadi
  // permintaan lewat server lokal (scripts/serve.mjs). Kalau editor dibuka dari server
  // lain, endpoint-nya tidak ada dan pengguna diarahkan ke "Buka CSV…".
  async function fetchBySetNumber() {
    const set = $('tracerSetNum').value.trim();
    if (!set) { api.setStatus('Ketik nomor set dulu, mis. 40953.'); return; }
    api.setStatus(`Mengambil inventaris ${set} dari Rebrickable…`);
    try {
      const res = await fetch(`/api/inventory?set=${encodeURIComponent(set)}`);
      const text = await res.text();
      // Hanya serve.mjs yang menambahkan X-Inventory; tanpa itu yang menjawab server lain
      // (mis. python -m http.server) dan isi 404-nya tidak berguna bagi pengguna.
      if (!res.headers.get('X-Inventory')) throw new Error('editor ini tidak dibuka lewat server proyek. Tutup server yang sekarang, jalankan "node scripts/serve.mjs" lalu buka http://localhost:8080/editor.html — atau pakai "Buka CSV…"');
      if (!res.ok) throw new Error(text);
      await useInventory(text, `Set ${res.headers.get('X-Set-Num') || set}`);
    } catch (err) {
      api.setStatus(`Gagal mengambil inventaris: ${err.message}`);
    }
  }
  $('tracerFetchBtn').addEventListener('click', fetchBySetNumber);
  $('tracerSetNum').addEventListener('keydown', (e) => { if (e.key === 'Enter') fetchBySetNumber(); });
  hideDoneEl.addEventListener('change', refreshList);
  $('tracerClose').addEventListener('click', () => close());

  function open() {
    panel.hidden = false;
    refreshList();
    // Jumlah "terpasang" berubah dari banyak jalan (gizmo, hapus, undo); polling ringan
    // lebih murah daripada memasang kait di tiap jalan itu.
    clearInterval(pollTimer);
    pollTimer = setInterval(() => { if (inventory.length) refreshList(); }, 1500);
    if (pdf) renderPage();
  }
  function close() {
    panel.hidden = true;
    clearInterval(pollTimer);
  }
  return { open, close, toggle: () => (panel.hidden ? open() : close()) };
}
