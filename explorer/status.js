// Status "Selesai/Proses" disimpan sebagai berkas manifest kecil DI DALAM folder itu sendiri
// (bukan di browser) supaya ikut terbawa kalau folder dipindah/dibagi, dan bisa ikut di-commit.
export const MANIFEST_NAME = '.brickstatus.json';

export async function readStatusManifest(dirHandle) {
  try {
    const fh = await dirHandle.getFileHandle(MANIFEST_NAME);
    const data = JSON.parse(await (await fh.getFile()).text());
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

export async function writeStatusManifest(dirHandle, data) {
  const fh = await dirHandle.getFileHandle(MANIFEST_NAME, { create: true });
  const w = await fh.createWritable();
  await w.write(JSON.stringify(data, null, 2));
  await w.close();
}

/** status: 'done' | 'progress' | 'none' (hapus entri) */
export async function setFileStatus(dirHandle, filename, status, manifest) {
  const data = { ...manifest };
  if (status === 'none') delete data[filename];
  else data[filename] = { status, updatedAt: new Date().toISOString() };
  await writeStatusManifest(dirHandle, data);
  return data;
}
