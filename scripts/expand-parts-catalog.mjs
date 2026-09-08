// One-time (re-runnable) offline script. NOT part of the running app.
//
// Grows data/partsCatalog.json to cover the whole official LDraw parts library, using the
// complete.zip that scripts/bundle-common-parts.py already downloads. No network at all.
//
// Why this exists: the catalog was built by crawling a CDN mirror and reached 6,267 parts.
// The official archive holds ~24,600 top-level parts, so the editor's part browser was
// offering roughly a quarter of what LeoCAD does, with no way for the user to tell what was
// missing.
//
// ADDITIVE on purpose. Existing entries are kept exactly as they are - their stud dimensions
// came out of the earlier crawl and have been in use; regenerating them from scratch would
// churn data that is already correct for no gain. Only parts the catalog does not have yet
// are appended.
//
// Category and dimension rules are IMPORTED from generate-parts-catalog.mjs rather than
// copied, so there is one definition of what counts as a brick.
//
// Usage:  python scripts/dump-zip-parts.py   (writes the intermediate)
//         node scripts/expand-parts-catalog.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyCategory, extractDims } from './generate-parts-catalog.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CATALOG = path.join(ROOT, 'data', 'partsCatalog.json');
const DUMP = path.join(__dirname, '.catalog-cache', 'zip-parts.json');

if (!fs.existsSync(DUMP)) {
  console.error(`Intermediate missing: ${DUMP}\nRun: python scripts/dump-zip-parts.py`);
  process.exit(1);
}

const catalog = JSON.parse(fs.readFileSync(CATALOG, 'utf8'));
const dumped = JSON.parse(fs.readFileSync(DUMP, 'utf8'));
const have = new Set(catalog.parts.map((p) => p.id.toLowerCase()));

let added = 0;
const perCategory = new Map();
for (const { id, desc } of dumped) {
  if (have.has(id.toLowerCase())) continue;
  const category = classifyCategory(desc);
  const dims = extractDims(desc, category);
  catalog.parts.push({ id, desc, category, ...dims });
  have.add(id.toLowerCase());
  perCategory.set(category, (perCategory.get(category) || 0) + 1);
  added += 1;
}

catalog.parts.sort((a, b) => a.id.localeCompare(b.id));
catalog.totalCatalogEntries = catalog.parts.length;
catalog.expandedAt = new Date().toISOString();
catalog.expandedFrom = 'library.ldraw.org complete.zip';
fs.writeFileSync(CATALOG, JSON.stringify(catalog));

console.log(`Catalog: ${catalog.parts.length - added} -> ${catalog.parts.length} entries (+${added}).`);
[...perCategory.entries()].sort((a, b) => b[1] - a[1])
  .forEach(([c, n]) => console.log(`  +${String(n).padStart(6)}  ${c}`));
console.log(`Written: ${CATALOG} (${(fs.statSync(CATALOG).size / 1024 / 1024).toFixed(1)} MB)`);
