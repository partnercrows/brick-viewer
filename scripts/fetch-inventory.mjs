// CLI: node scripts/fetch-inventory.mjs 40953  -> samples/40953-1-inventory.csv
// (Panel di editor bisa melakukan hal yang sama lewat server lokal; lihat inventory-lib.mjs.)
import { mkdirSync, writeFileSync } from 'node:fs';
import { buildInventoryCsv } from './inventory-lib.mjs';

try {
  const { setNum, csv, rows, total } = await buildInventoryCsv(process.argv[2]);
  mkdirSync('samples', { recursive: true });
  const file = `samples/${setNum}-inventory.csv`;
  writeFileSync(file, csv);
  console.log(`${file}: ${rows} baris, ${total} keping (tanpa spare)`);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
