// Pindai seluruh folder (rekursif) untuk tab "Ringkasan status": hanya metadata + status,
// tidak ada thumbnail/hitung part supaya tetap cepat untuk folder besar.
import { readStatusManifest, MANIFEST_NAME } from './status.js';
import { extOf, isModelFile } from './exts.js';

/**
 * @param {FileSystemDirectoryHandle} rootHandle
 * @param {{ onProgress?: (foldersScanned:number) => void, maxDepth?: number }} [opts]
 * @returns {Promise<Array<{ name, ext, status, size, lastModified, dirHandle, chain }>>}
 */
export async function scanTree(rootHandle, opts = {}) {
  const { onProgress, maxDepth = 16 } = opts;
  const results = [];
  let foldersScanned = 0;

  async function walk(dirHandle, chain, depth) {
    if (depth > maxDepth) return;
    const manifest = await readStatusManifest(dirHandle);
    const subdirs = [];
    for await (const handle of dirHandle.values()) {
      if (handle.name === MANIFEST_NAME) continue;
      if (handle.kind === 'directory') { subdirs.push(handle); continue; }
      const ext = extOf(handle.name);
      if (!isModelFile(ext)) continue;
      let size = null;
      let lastModified = null;
      try { const f = await handle.getFile(); size = f.size; lastModified = f.lastModified; } catch { /* terkunci/terhapus */ }
      results.push({
        name: handle.name,
        ext,
        status: manifest[handle.name]?.status || 'none',
        size,
        lastModified,
        dirHandle,
        chain,
      });
    }
    foldersScanned += 1;
    onProgress?.(foldersScanned);
    for (const sub of subdirs) {
      await walk(sub, [...chain, { name: sub.name, handle: sub }], depth + 1); // eslint-disable-line no-await-in-loop
    }
  }

  await walk(rootHandle, [{ name: rootHandle.name, handle: rootHandle }], 0);
  return results;
}
