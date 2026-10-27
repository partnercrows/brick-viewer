// Ekstensi yang dikenali sebagai "model" (dipakai explorer.js dan scan.js) - satu tempat
// supaya daftar formatnya tidak dobel.
export const MODEL_EXTS = new Set(['ldr', 'mpd', 'dat']);
export const STUDIO_EXT = 'io';
export const GLB_EXT = 'glb';
export const ICONS = { folder: '📁', ldr: '🧱', mpd: '🧱', dat: '🧱', io: '🧩', glb: '🟦', generic: '📄' };

export function extOf(name) {
  const m = /\.([^.]+)$/.exec(name);
  return m ? m[1].toLowerCase() : '';
}
export const isModelFile = (ext) => MODEL_EXTS.has(ext) || ext === STUDIO_EXT || ext === GLB_EXT;
