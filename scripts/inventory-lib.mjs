// Inventaris satu set dari data unduhan publik Rebrickable (tanpa login). Dipakai oleh
// scripts/fetch-inventory.mjs (CLI) dan scripts/serve.mjs (endpoint /api/inventory, yang
// dipanggil panel "Tiru dari Petunjuk" — browser tidak bisa mengambil CDN Rebrickable
// langsung karena tidak ada header CORS-nya).
import { gunzipSync } from 'node:zlib';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = 'https://cdn.rebrickable.com/media/downloads/';
const cache = join(tmpdir(), 'rebrickable-dl');

async function table(name) {
  mkdirSync(cache, { recursive: true });
  const local = join(cache, `${name}.csv.gz`);
  if (!existsSync(local)) {
    const res = await fetch(`${BASE}${name}.csv.gz`);
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    writeFileSync(local, Buffer.from(await res.arrayBuffer()));
  }
  return gunzipSync(readFileSync(local)).toString('utf8').split(/\r?\n/).filter(Boolean);
}
// part/warna/jumlah tidak pernah berisi koma, jadi memecah biasa cukup.
const cols = (line) => line.split(',');

export const normaliseSetNum = (s) => {
  const t = String(s || '').trim();
  return /^\d+[a-z]?(-\d+)?$/i.test(t) ? (/-\d+$/.test(t) ? t : `${t}-1`) : null;
};

/** -> { setNum, csv, rows, total } ; melempar Error dengan pesan yang bisa dibaca orang. */
export async function buildInventoryCsv(input) {
  const setNum = normaliseSetNum(input);
  if (!setNum) throw new Error('Nomor set tidak valid (contoh: 40953 atau 40953-1).');
  const inv = await table('inventories');
  const head = cols(inv[0]);
  const iId = head.indexOf('id'); const iSet = head.indexOf('set_num');
  const ids = new Set(inv.slice(1).map(cols).filter((r) => r[iSet] === setNum).map((r) => r[iId]));
  if (!ids.size) throw new Error(`Set ${setNum} tidak ada di data Rebrickable (set baru bisa terlambat masuk).`);
  const parts = await table('inventory_parts');
  const h = cols(parts[0]);
  const [pInv, pNum, pCol, pQty, pSpare] = ['inventory_id', 'part_num', 'color_id', 'quantity', 'is_spare'].map((k) => h.indexOf(k));
  const out = ['Part,Color,Quantity,Is Spare'];
  let total = 0;
  for (const line of parts.slice(1)) {
    const r = cols(line);
    if (!ids.has(r[pInv])) continue;
    const spare = /^t/i.test(r[pSpare]);
    if (!spare) total += Number(r[pQty]);
    out.push(`${r[pNum]},${r[pCol]},${r[pQty]},${spare ? 'True' : 'False'}`);
  }
  return { setNum, csv: out.join('\n') + '\n', rows: out.length - 1, total };
}
