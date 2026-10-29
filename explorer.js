// Brick Explorer: file explorer untuk folder model LDraw/Studio (.ldr/.mpd/.io, opsional
// .glb) lewat File System Access API - lihat thumbnail, jumlah lots/keping, tandai status
// pengerjaan (disimpan sebagai .brickstatus.json di folder itu sendiri), dan interaksi ala
// file explorer biasa: multi-select, klik kanan, salin/potong/tempel/hapus/pindahkan.
import { readModelText } from './io.js';
import { countParts } from './explorer/parts.js';
import { renderLdrawThumbnail, renderGlbThumbnail } from './explorer/thumb.js';
import { saveRootHandle, loadRootHandle, getThumb, putThumb } from './explorer/fsdb.js';
import { readStatusManifest, setFileStatus } from './explorer/status.js';
import { moveEntryTo, copyEntryTo, removeEntry, uniqueName } from './explorer/moves.js';
import { scanTree } from './explorer/scan.js';
import { STUDIO_EXT, GLB_EXT, ICONS, extOf, isModelFile } from './explorer/exts.js';

const $ = (id) => document.getElementById(id);

function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}
function fmtDate(ts) {
  return new Date(ts).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
}

let toastT = null;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.style.display = 'block';
  clearTimeout(toastT);
  toastT = setTimeout(() => { el.style.display = 'none'; }, 3500);
}

// Thumbnail dibuat satu per satu lewat antrean (lihat explorer/thumb.js) supaya tidak
// membebani GPU sekaligus - tapi tanpa penanda apa pun, kotak yang belum kebagian giliran
// cuma diam gelap, tidak terbedakan dari macet. Dihitung global supaya kelihatan progres
// keseluruhan, bukan cuma per-baris.
let thumbPending = 0;
function updateThumbQueueUI() {
  $('thumbQueueStatus').style.display = thumbPending > 0 ? 'flex' : 'none';
  $('thumbQueueText').textContent = `Memuat ${thumbPending} thumbnail...`;
}

// --- navigasi --------------------------------------------------------------------------
let pathStack = []; // [{ name, handle }], [0] = folder akar
let manifest = {};  // status folder yang sedang dibuka (nama berkas -> {status, updatedAt})
let entries = [];   // entri folder yang sedang ditampilkan (tak difilter pencarian)
let visible = [];   // entries setelah filter pencarian, urutan sama dengan baris di layar
const pathKey = () => pathStack.map((p) => p.name).join('/');
const currentDir = () => pathStack[pathStack.length - 1].handle;

// --- seleksi (multi-select ala file explorer) -------------------------------------------
let selectedNames = new Set();
let anchorIndex = null;
let dragAnchor = null;
let dragging = false;
document.addEventListener('mouseup', () => { dragging = false; dragAnchor = null; });

function indexOfName(name) { return visible.findIndex((e) => e.name === name); }
function selectRange(a, b) {
  const [lo, hi] = a <= b ? [a, b] : [b, a];
  selectedNames = new Set(visible.slice(lo, hi + 1).map((e) => e.name));
}
function selectedEntries() { return visible.filter((e) => selectedNames.has(e.name)); }

// --- clipboard (salin/potong/tempel) -----------------------------------------------------
let clipboard = null; // { mode:'copy'|'cut', dirHandle, items:[{name,kind}] }

// --- tab "Ringkasan status": pindai seluruh pohon folder sekali, bukan tiap ganti folder ---
let summaryData = [];
let summaryFilter = 'all';

async function pickRoot() {
  try {
    const handle = await window.showDirectoryPicker({ id: 'brickExplorerRoot' });
    await saveRootHandle(handle);
    pathStack = [{ name: handle.name, handle }];
    summaryData = [];
    await openCurrent();
  } catch (err) {
    if (err && err.name !== 'AbortError') toast(`Gagal membuka folder: ${err.message || err}`);
  }
}

async function tryRestoreRoot() {
  const handle = await loadRootHandle().catch(() => null);
  if (!handle) return;
  const perm = await handle.queryPermission({ mode: 'readwrite' }).catch(() => 'denied');
  if (perm === 'granted') {
    pathStack = [{ name: handle.name, handle }];
    await openCurrent();
  } else {
    $('grantBtn').style.display = '';
    $('grantBtn').onclick = async () => {
      const got = await handle.requestPermission({ mode: 'readwrite' }).catch(() => 'denied');
      if (got === 'granted') { $('grantBtn').style.display = 'none'; pathStack = [{ name: handle.name, handle }]; await openCurrent(); }
      else toast('Izin tidak diberikan.');
    };
  }
}

function renderCrumbs() {
  const el = $('crumbs');
  el.innerHTML = '';
  pathStack.forEach((seg, i) => {
    if (i > 0) { const sep = document.createElement('span'); sep.className = 'sep'; sep.textContent = '/'; el.appendChild(sep); }
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = seg.name || '(akar)';
    b.addEventListener('click', () => { pathStack = pathStack.slice(0, i + 1); openCurrent(); });
    el.appendChild(b);
  });
}

async function openCurrent() {
  renderCrumbs();
  selectedNames = new Set();
  anchorIndex = null;
  const dir = currentDir();
  manifest = await readStatusManifest(dir);
  entries = [];
  for await (const handle of dir.values()) {
    if (handle.name === '.brickstatus.json') continue;
    entries.push({ name: handle.name, handle, kind: handle.kind });
  }
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name, 'id', { numeric: true, sensitivity: 'base' });
  });
  // Ukuran/tanggal diubah butuh getFile() - cukup murah (metadata saja, tidak membaca isi).
  await Promise.all(entries.filter((e) => e.kind === 'file').map(async (e) => {
    try { const f = await e.handle.getFile(); e.size = f.size; e.lastModified = f.lastModified; e.fileObj = f; } catch { /* terkunci/terhapus */ }
  }));
  $('empty').style.display = 'none';
  $('list').style.display = '';
  drawRows();
}

function statusOf(name) {
  const s = manifest[name];
  return s ? s.status : 'none';
}

const io = ('IntersectionObserver' in window) ? new IntersectionObserver((list) => {
  list.forEach((e) => { if (e.isIntersecting) { e.target.__load?.(); io.unobserve(e.target); } });
}, { rootMargin: '200px' }) : null;

function drawRows() {
  const q = $('search').value.trim().toLowerCase();
  visible = entries.filter((e) => !q || e.name.toLowerCase().includes(q));
  const tbody = $('rows');
  tbody.innerHTML = '';
  visible.forEach((e, idx) => tbody.appendChild(buildRow(e, idx)));
  renderDetailPanel();
}

function buildRow(e, idx) {
  const tr = document.createElement('tr');
  tr.dataset.name = e.name;
  if (selectedNames.has(e.name)) tr.classList.add('sel');
  if (clipboard && clipboard.mode === 'cut' && clipboard.dirHandle === currentDir() && clipboard.items.some((i) => i.name === e.name)) tr.classList.add('cutting');
  const ext = e.kind === 'directory' ? 'folder' : extOf(e.name);
  const model = e.kind === 'file' && isModelFile(ext);

  const tdThumb = document.createElement('td');
  if (model) {
    const img = document.createElement('img');
    img.className = 'thumb';
    img.alt = '';
    tdThumb.appendChild(img);
  } else {
    const box = document.createElement('div');
    box.className = `thumb ${e.kind === 'directory' ? 'folder' : 'generic'}`;
    box.textContent = ICONS[ext] || ICONS.generic;
    tdThumb.appendChild(box);
  }
  tr.appendChild(tdThumb);

  const tdName = document.createElement('td');
  const wrap = document.createElement('div'); wrap.className = 'nameCell';
  const nameText = document.createElement('span'); nameText.className = 'nameText'; nameText.textContent = e.name;
  wrap.appendChild(nameText);
  if (e.kind === 'file') {
    const st = statusOf(e.name);
    if (st !== 'none') { const pill = document.createElement('span'); pill.className = `pill ${st}`; pill.textContent = st === 'done' ? 'Selesai' : 'Proses'; wrap.appendChild(pill); }
  }
  tdName.appendChild(wrap);
  tr.appendChild(tdName);

  const tdType = document.createElement('td'); tdType.className = 'dim';
  tdType.textContent = e.kind === 'directory' ? 'Folder' : (ext || '-');
  tr.appendChild(tdType);

  const tdLots = document.createElement('td'); tdLots.className = 'dim'; tdLots.textContent = model && ext !== GLB_EXT ? '...' : '-';
  tr.appendChild(tdLots);

  const tdSize = document.createElement('td'); tdSize.className = 'dim';
  tdSize.textContent = e.kind === 'file' && e.size != null ? fmtSize(e.size) : '-';
  tr.appendChild(tdSize);

  const tdMod = document.createElement('td'); tdMod.className = 'dim';
  tdMod.textContent = e.kind === 'file' && e.lastModified ? fmtDate(e.lastModified) : '-';
  tr.appendChild(tdMod);

  // --- seleksi: klik biasa langsung pilih satu (dan menandai awal drag-seret), klik+Ctrl/Shift
  // ditangani di event 'click' supaya tidak dobel dengan mousedown.
  tr.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0 || ev.shiftKey || ev.ctrlKey || ev.metaKey) return;
    dragging = true; dragAnchor = idx;
    selectedNames = new Set([e.name]); anchorIndex = idx;
    refreshSelectionClasses(); renderDetailPanel();
  });
  tr.addEventListener('mouseenter', () => {
    if (!dragging || dragAnchor === null) return;
    selectRange(dragAnchor, idx);
    refreshSelectionClasses(); renderDetailPanel();
  });
  tr.addEventListener('click', (ev) => {
    if (ev.shiftKey && anchorIndex !== null) { selectRange(anchorIndex, idx); }
    else if (ev.ctrlKey || ev.metaKey) {
      if (selectedNames.has(e.name)) selectedNames.delete(e.name); else selectedNames.add(e.name);
      anchorIndex = idx;
    } else return; // sudah ditangani mousedown
    refreshSelectionClasses(); renderDetailPanel();
  });
  tr.addEventListener('dblclick', () => { if (e.kind === 'directory') enterFolder(e); });
  tr.addEventListener('contextmenu', (ev) => {
    ev.preventDefault();
    if (!selectedNames.has(e.name)) { selectedNames = new Set([e.name]); anchorIndex = idx; refreshSelectionClasses(); renderDetailPanel(); }
    openContextMenu(ev.clientX, ev.clientY);
  });

  // seret berkas/folder ke baris folder lain untuk memindahkan cepat
  if (e.kind === 'file') {
    tr.draggable = true;
    tr.addEventListener('dragstart', (ev) => { ev.dataTransfer.setData('text/plain', e.name); });
  }
  if (e.kind === 'directory') {
    tr.addEventListener('dragover', (ev) => { ev.preventDefault(); tr.classList.add('dragover'); });
    tr.addEventListener('dragleave', () => tr.classList.remove('dragover'));
    tr.addEventListener('drop', async (ev) => {
      ev.preventDefault(); tr.classList.remove('dragover');
      const name = ev.dataTransfer.getData('text/plain');
      if (!name || name === e.name) return;
      try {
        await moveEntryTo(currentDir(), name, 'file', e.handle);
        toast(`Dipindahkan ke ${e.name}.`);
        openCurrent();
      } catch (err) { toast(`Gagal memindahkan: ${err.message || err}`); }
    });
  }

  if (model) {
    const img = tdThumb.querySelector('img');
    if (e.dataUrl) img.src = e.dataUrl;
    if (e.parts || ext === GLB_EXT) tdLots.textContent = e.parts ? `${e.parts.lots} lots · ${e.parts.pieces} keping` : '-';
    const key = `${pathKey()}/${e.name}|${e.size}|${e.lastModified}`;
    const load = async () => {
      thumbPending += 1; updateThumbQueueUI();
      try {
        const cached = await getThumb(key);
        let dataUrl = cached?.dataUrl;
        let parts = cached?.parts;
        if (!dataUrl || (ext !== GLB_EXT && !parts)) {
          const generated = await generateThumbAndParts(e, ext);
          dataUrl = generated.dataUrl;
          parts = generated.parts;
          putThumb(key, { dataUrl, parts }).catch(() => {});
        }
        if (img && dataUrl) img.src = dataUrl;
        tdLots.textContent = parts ? `${parts.lots} lots · ${parts.pieces} keping` : '-';
        e.parts = parts; e.dataUrl = dataUrl;
        if (selectedNames.has(e.name)) renderDetailPanel();
      } catch (err) {
        tdLots.textContent = 'gagal';
        img?.classList.add('thumbError');
        console.warn('Gagal memuat', e.name, err);
      } finally {
        img?.classList.remove('loading');
        thumbPending -= 1; updateThumbQueueUI();
      }
    };
    const alreadyLoaded = e.dataUrl && (e.parts || ext === GLB_EXT);
    if (!alreadyLoaded) {
      img.classList.add('loading');
      if (io) { tr.__load = load; io.observe(tr); } else load();
    }
  }

  return tr;
}

function refreshSelectionClasses() {
  document.querySelectorAll('#rows tr').forEach((tr) => tr.classList.toggle('sel', selectedNames.has(tr.dataset.name)));
}

async function generateThumbAndParts(e, ext) {
  if (ext === GLB_EXT) {
    const buf = await e.fileObj.arrayBuffer();
    return { dataUrl: await renderGlbThumbnail(buf), parts: null };
  }
  const text = ext === STUDIO_EXT ? await readModelText(e.fileObj) : await e.fileObj.text();
  const [dataUrl, parts] = await Promise.all([renderLdrawThumbnail(text), Promise.resolve(countParts(text))]);
  return { dataUrl, parts };
}

async function enterFolder(e) {
  pathStack.push({ name: e.name, handle: e.handle });
  await openCurrent();
}

// --- panel kanan: kosong / satu berkas / banyak item (atau satu folder) -----------------
function renderDetailPanel() {
  const sel = selectedEntries();
  $('detailEmpty').style.display = sel.length ? 'none' : '';
  $('detail').style.display = sel.length === 1 && sel[0].kind === 'file' ? '' : 'none';
  $('bulk').style.display = sel.length >= 1 && !(sel.length === 1 && sel[0].kind === 'file') ? '' : 'none';
  if (sel.length === 1 && sel[0].kind === 'file') fillSingleDetail(sel[0]);
  else if (sel.length >= 1) fillBulkDetail(sel);
}

function fillSingleDetail(e) {
  $('detailThumb').src = e.dataUrl || '';
  $('detailName').textContent = e.name;
  $('detailPath').textContent = `${pathKey()}/${e.name}`;
  $('detailExt').textContent = extOf(e.name) || '-';
  $('detailSize').textContent = e.size != null ? fmtSize(e.size) : '-';
  $('detailMod').textContent = e.lastModified ? fmtDate(e.lastModified) : '-';
  $('detailLots').textContent = e.parts ? String(e.parts.lots) : (isModelFile(extOf(e.name)) ? '...' : '-');
  $('detailPieces').textContent = e.parts ? String(e.parts.pieces) : (isModelFile(extOf(e.name)) ? '...' : '-');
  const st = statusOf(e.name);
  ['none', 'progress', 'done'].forEach((s) => $(`st${s[0].toUpperCase()}${s.slice(1)}`).classList.toggle('on', s === st));
}

function fillBulkDetail(sel) {
  const folders = sel.filter((e) => e.kind === 'directory');
  const files = sel.filter((e) => e.kind === 'file');
  $('bulkTitle').textContent = sel.length === 1
    ? `Folder: ${sel[0].name}`
    : `${sel.length} item dipilih (${folders.length} folder, ${files.length} berkas)`;
  $('bulkOpenWrap').style.display = sel.length === 1 && sel[0].kind === 'directory' ? '' : 'none';
  $('bulkStatusRow').style.display = files.length ? '' : 'none';
  if (files.length) {
    const sts = new Set(files.map((f) => statusOf(f.name)));
    const common = sts.size === 1 ? [...sts][0] : null;
    ['none', 'progress', 'done'].forEach((s) => $(`bst${s[0].toUpperCase()}${s.slice(1)}`).classList.toggle('on', s === common));
  }
}

$('bulkOpenBtn').addEventListener('click', () => {
  const sel = selectedEntries();
  if (sel.length === 1 && sel[0].kind === 'directory') enterFolder(sel[0]);
});

// --- status Belum/Proses/Selesai ---------------------------------------------------------
async function applyStatus(status, names) {
  const dir = currentDir();
  for (const name of names) { manifest = await setFileStatus(dir, name, status, manifest); } // eslint-disable-line no-await-in-loop
  drawRows();
}
$('stNone').addEventListener('click', () => applyStatus('none', [selectedEntries()[0]?.name].filter(Boolean)));
$('stProgress').addEventListener('click', () => applyStatus('progress', [selectedEntries()[0]?.name].filter(Boolean)));
$('stDone').addEventListener('click', () => applyStatus('done', [selectedEntries()[0]?.name].filter(Boolean)));
$('bstNone').addEventListener('click', () => applyStatus('none', selectedEntries().filter((e) => e.kind === 'file').map((e) => e.name)));
$('bstProgress').addEventListener('click', () => applyStatus('progress', selectedEntries().filter((e) => e.kind === 'file').map((e) => e.name)));
$('bstDone').addEventListener('click', () => applyStatus('done', selectedEntries().filter((e) => e.kind === 'file').map((e) => e.name)));

// --- pindah / salin / potong / tempel / hapus -------------------------------------------
async function moveSelectionTo(destHandle) {
  const sel = selectedEntries();
  if (!sel.length) return;
  const dir = currentDir();
  let ok = 0;
  for (const e of sel) { // eslint-disable-line no-await-in-loop
    try { await moveEntryTo(dir, e.name, e.kind, destHandle); ok += 1; } catch (err) { toast(`Gagal memindahkan ${e.name}: ${err.message || err}`); }
  }
  if (ok) toast(`${ok} item dipindahkan.`);
  openCurrent();
}
async function doMoveDialog() {
  try {
    const dest = await window.showDirectoryPicker({ id: 'brickExplorerMoveDest' });
    await moveSelectionTo(dest);
  } catch (err) { if (err && err.name !== 'AbortError') toast(`Gagal memindahkan: ${err.message || err}`); }
}
$('moveBtn').addEventListener('click', doMoveDialog);
$('bulkMoveBtn').addEventListener('click', doMoveDialog);

function copySelection(mode) {
  const sel = selectedEntries();
  if (!sel.length) return;
  clipboard = { mode, dirHandle: currentDir(), items: sel.map((e) => ({ name: e.name, kind: e.kind })) };
  toast(mode === 'cut' ? `${sel.length} item dipotong - Ctrl+V di folder tujuan.` : `${sel.length} item disalin - Ctrl+V di folder tujuan.`);
  drawRows();
}
async function pasteClipboard() {
  if (!clipboard || !clipboard.items.length) return;
  const dest = currentDir();
  let ok = 0;
  for (const item of clipboard.items) { // eslint-disable-line no-await-in-loop
    try {
      if (clipboard.mode === 'cut') {
        await moveEntryTo(clipboard.dirHandle, item.name, item.kind, dest);
      } else {
        // uniqueName mengembalikan nama asli apa adanya kalau belum ada yang bentrok di
        // tujuan - jadi aman dipakai selalu, baik tempel ke folder sama (duplikat) maupun beda.
        const name = await uniqueName(dest, item.name);
        await copyEntryTo(clipboard.dirHandle, item.name, item.kind, dest, name);
      }
      ok += 1;
    } catch (err) { toast(`Gagal menempel ${item.name}: ${err.message || err}`); }
  }
  if (clipboard.mode === 'cut') clipboard = null;
  if (ok) toast(`${ok} item ditempel.`);
  openCurrent();
}
async function deleteSelection() {
  const sel = selectedEntries();
  if (!sel.length) return;
  const label = sel.length === 1 ? sel[0].name : `${sel.length} item`;
  if (!window.confirm(`Hapus ${label} secara permanen? Tindakan ini tidak bisa dibatalkan.`)) return;
  const dir = currentDir();
  let ok = 0;
  for (const e of sel) { // eslint-disable-line no-await-in-loop
    try { await removeEntry(dir, e.name, e.kind); ok += 1; } catch (err) { toast(`Gagal menghapus ${e.name}: ${err.message || err}`); }
  }
  if (ok) toast(`${ok} item dihapus.`);
  openCurrent();
}
$('copyBtn').addEventListener('click', () => copySelection('copy'));
$('cutBtn').addEventListener('click', () => copySelection('cut'));
$('delBtn').addEventListener('click', deleteSelection);
$('bulkCopyBtn').addEventListener('click', () => copySelection('copy'));
$('bulkCutBtn').addEventListener('click', () => copySelection('cut'));
$('bulkDelBtn').addEventListener('click', deleteSelection);

// --- menu klik-kanan ----------------------------------------------------------------------
function openContextMenu(x, y) {
  const sel = selectedEntries();
  const menu = $('ctxMenu');
  const item = (label, fn, disabled = false, danger = false) => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = label; b.disabled = disabled;
    if (danger) b.className = 'danger';
    b.addEventListener('click', () => { closeContextMenu(); fn(); });
    return b;
  };
  menu.innerHTML = '';
  if (sel.length === 1 && sel[0].kind === 'directory') menu.appendChild(item('Buka folder', () => enterFolder(sel[0])));
  menu.appendChild(item('Pilih semua (Ctrl+A)', selectAll));
  menu.appendChild(document.createElement('hr'));
  menu.appendChild(item('Salin (Ctrl+C)', () => copySelection('copy'), !sel.length));
  menu.appendChild(item('Potong (Ctrl+X)', () => copySelection('cut'), !sel.length));
  menu.appendChild(item('Tempel (Ctrl+V)', pasteClipboard, !clipboard || !clipboard.items.length));
  menu.appendChild(document.createElement('hr'));
  menu.appendChild(item('Pindahkan ke folder lain...', doMoveDialog, !sel.length));
  menu.appendChild(item('Hapus (Del)', deleteSelection, !sel.length, true));
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  menu.style.display = 'block';
}
function closeContextMenu() { $('ctxMenu').style.display = 'none'; }
document.addEventListener('click', (ev) => { if (!$('ctxMenu').contains(ev.target)) closeContextMenu(); });
window.addEventListener('blur', closeContextMenu);
$('listWrap').addEventListener('contextmenu', (ev) => {
  if (ev.target.closest('tr')) return; // ditangani handler baris
  ev.preventDefault();
  openContextMenu(ev.clientX, ev.clientY);
});
$('listWrap').addEventListener('click', (ev) => {
  if (ev.target.closest('tr')) return;
  selectedNames = new Set(); anchorIndex = null;
  refreshSelectionClasses(); renderDetailPanel();
});

function selectAll() {
  selectedNames = new Set(visible.map((e) => e.name));
  refreshSelectionClasses(); renderDetailPanel();
}

// --- pintasan papan ketik ------------------------------------------------------------------
document.addEventListener('keydown', (ev) => {
  if (document.activeElement === $('search')) return;
  if (ev.key === 'Escape') { closeContextMenu(); return; }
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'a') { ev.preventDefault(); selectAll(); return; }
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'c') { copySelection('copy'); return; }
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'x') { copySelection('cut'); return; }
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'v') { pasteClipboard(); return; }
  if (ev.key === 'Delete') { deleteSelection(); return; }
  if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
    if (!visible.length) return;
    ev.preventDefault();
    const dir = ev.key === 'ArrowDown' ? 1 : -1;
    const lastSel = anchorIndex !== null ? anchorIndex : (selectedNames.size ? indexOfName([...selectedNames].pop()) : -1);
    const next = Math.min(visible.length - 1, Math.max(0, (lastSel < 0 ? (dir > 0 ? 0 : visible.length - 1) : lastSel + dir)));
    if (ev.shiftKey && anchorIndex !== null) { selectRange(anchorIndex, next); }
    else { selectedNames = new Set([visible[next].name]); anchorIndex = next; }
    refreshSelectionClasses(); renderDetailPanel();
    document.querySelector(`#rows tr[data-name="${CSS.escape(visible[next].name)}"]`)?.scrollIntoView({ block: 'nearest' });
    return;
  }
  if (ev.key === 'Enter') {
    const e = selectedEntries()[0];
    if (e && e.kind === 'directory') { ev.preventDefault(); enterFolder(e); }
  }
});

// --- tab Jelajah / Ringkasan status -------------------------------------------------------
function setView(view) {
  $('tabBrowse').classList.toggle('on', view === 'browse');
  $('tabSummary').classList.toggle('on', view === 'summary');
  document.querySelector('main').style.display = view === 'browse' ? 'grid' : 'none';
  $('summaryView').style.display = view === 'summary' ? 'flex' : 'none';
}
$('tabBrowse').addEventListener('click', () => setView('browse'));
$('tabSummary').addEventListener('click', () => setView('summary'));

async function scanForSummary() {
  if (!pathStack.length) { toast('Pilih folder dulu.'); return; }
  const root = pathStack[0].handle;
  $('scanBtn').disabled = true;
  $('scanBtn').textContent = 'Memindai...';
  try {
    summaryData = await scanTree(root);
    renderSummary();
  } catch (err) {
    toast(`Gagal memindai: ${err.message || err}`);
  } finally {
    $('scanBtn').disabled = false;
    $('scanBtn').textContent = 'Pindai ulang';
  }
}
$('scanBtn').addEventListener('click', scanForSummary);

function renderSummary() {
  const counts = { all: summaryData.length, none: 0, progress: 0, done: 0 };
  summaryData.forEach((e) => { counts[e.status] = (counts[e.status] || 0) + 1; });
  $('cntAll').textContent = counts.all;
  $('cntNone').textContent = counts.none;
  $('cntProgress').textContent = counts.progress;
  $('cntDone').textContent = counts.done;
  $('summaryEmpty').style.display = summaryData.length ? 'none' : '';
  $('summaryTable').style.display = summaryData.length ? '' : 'none';

  const q = $('search').value.trim().toLowerCase();
  const tbody = $('summaryRows');
  tbody.innerHTML = '';
  summaryData
    .filter((e) => summaryFilter === 'all' || e.status === summaryFilter)
    .filter((e) => {
      if (!q) return true;
      const folderPath = e.chain.map((c) => c.name).join('/').toLowerCase();
      return e.name.toLowerCase().includes(q) || folderPath.includes(q);
    })
    .forEach((e) => tbody.appendChild(buildSummaryRow(e)));
}

function buildSummaryRow(e) {
  const tr = document.createElement('tr');

  const tdStatus = document.createElement('td');
  const pillBtn = document.createElement('button');
  pillBtn.type = 'button';
  pillBtn.className = `statusPill ${e.status}`;
  pillBtn.textContent = e.status === 'done' ? 'Selesai' : (e.status === 'progress' ? 'Proses' : 'Belum');
  pillBtn.title = 'Klik untuk ganti status';
  pillBtn.addEventListener('click', async () => {
    const next = e.status === 'none' ? 'progress' : (e.status === 'progress' ? 'done' : 'none');
    const m = await readStatusManifest(e.dirHandle);
    await setFileStatus(e.dirHandle, e.name, next, m);
    e.status = next;
    renderSummary();
  });
  tdStatus.appendChild(pillBtn);
  tr.appendChild(tdStatus);

  const tdName = document.createElement('td'); tdName.textContent = e.name;
  tr.appendChild(tdName);

  const tdFolder = document.createElement('td'); tdFolder.className = 'dim';
  tdFolder.textContent = e.chain.map((c) => c.name).join('/');
  tr.appendChild(tdFolder);

  const tdSize = document.createElement('td'); tdSize.className = 'dim';
  tdSize.textContent = e.size != null ? fmtSize(e.size) : '-';
  tr.appendChild(tdSize);

  const tdMod = document.createElement('td'); tdMod.className = 'dim';
  tdMod.textContent = e.lastModified ? fmtDate(e.lastModified) : '-';
  tr.appendChild(tdMod);

  const tdOpen = document.createElement('td');
  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.textContent = 'Buka';
  openBtn.addEventListener('click', async () => {
    pathStack = e.chain;
    await openCurrent();
    setView('browse');
    selectedNames = new Set([e.name]);
    anchorIndex = indexOfName(e.name);
    refreshSelectionClasses();
    renderDetailPanel();
  });
  tdOpen.appendChild(openBtn);
  tr.appendChild(tdOpen);

  return tr;
}

document.querySelectorAll('.chip-filter').forEach((btn) => {
  btn.addEventListener('click', () => {
    summaryFilter = btn.dataset.filter;
    document.querySelectorAll('.chip-filter').forEach((b) => b.classList.toggle('on', b === btn));
    renderSummary();
  });
});

$('pickBtn').addEventListener('click', pickRoot);
$('refreshBtn').addEventListener('click', () => openCurrent());
$('search').addEventListener('input', () => {
  if ($('tabSummary').classList.contains('on')) renderSummary(); else drawRows();
});

if (!window.showDirectoryPicker) {
  $('empty').textContent = 'Browser ini belum mendukung File System Access API. Pakai Chrome atau Edge terbaru.';
  $('pickBtn').disabled = true;
} else {
  tryRestoreRoot();
}
