// Static file server for local use.
//
// The app has no build step, but it cannot be opened as a file:// URL either — it is an ES
// module and it fetches the LDraw library and the parts catalogue, both of which the browser
// blocks from a file origin. So it needs to be served, and this is the smallest thing that
// does it with no dependencies.
//
//   node scripts/serve.mjs            -> http://localhost:8080
//   node scripts/serve.mjs 3000       -> a different port
import http from 'node:http';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildInventoryCsv } from './inventory-lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.argv[2] || process.env.PORT || 8080);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.mp4': 'video/mp4',
  // LDraw sources and the bundled parts library are plain text.
  '.mpd': 'text/plain; charset=utf-8', '.ldr': 'text/plain; charset=utf-8',
  '.dat': 'text/plain; charset=utf-8', '.l3b': 'text/plain; charset=utf-8',
};

http.createServer(async (req, res) => {
  // Panel "Tiru dari Petunjuk": /api/inventory?set=40953 -> CSV inventaris Rebrickable.
  if (req.url.startsWith('/api/inventory')) {
    try {
      const set = new URL(req.url, 'http://x').searchParams.get('set');
      const { setNum, csv } = await buildInventoryCsv(set);
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'X-Set-Num': setNum, 'X-Inventory': '1' });
      res.end(csv);
    } catch (e) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Inventory': '1' });
      res.end(e.message);
    }
    return;
  }
  const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
  const file = path.join(ROOT, rel);
  // Serving the repo to localhost, so a path that escapes it is a mistake rather than an
  // attack — but it is still not something to hand out.
  if (!file.startsWith(ROOT)) { res.writeHead(403).end('outside the project'); return; }
  try {
    const body = await fsp.readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      // The whole point of running this is to see edits, so nothing is cached.
      'Cache-Control': 'no-store',
    });
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`not found: ${rel}`);
  }
}).listen(PORT, () => {
  console.log(`Brick Viewer: http://localhost:${PORT}`);
  console.log(`serving ${ROOT}`);
});
