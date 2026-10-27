// Operasi ala file explorer: pindah, salin, hapus - berkas maupun folder (rekursif).
// `FileSystemHandle.move()` (Chrome baru) memindah di disk secara langsung; browser yang
// belum punya itu jatuh ke salin-lalu-hapus.

async function exists(dirHandle, name) {
  try { await dirHandle.getFileHandle(name); return true; } catch { /* bukan berkas */ }
  try { await dirHandle.getDirectoryHandle(name); return true; } catch { /* bukan folder juga */ }
  return false;
}

/** Nama bebas tabrakan di `dirHandle`, dipakai saat Tempel supaya tidak menimpa diam-diam. */
export async function uniqueName(dirHandle, name) {
  if (!(await exists(dirHandle, name))) return name;
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let n = 2;
  let candidate;
  do { candidate = `${base} (${n})${ext}`; n += 1; } while (await exists(dirHandle, candidate));
  return candidate;
}

export async function copyFileTo(dirHandle, filename, destDirHandle, destName = filename) {
  const srcHandle = await dirHandle.getFileHandle(filename);
  const file = await srcHandle.getFile();
  const destHandle = await destDirHandle.getFileHandle(destName, { create: true });
  const w = await destHandle.createWritable();
  await w.write(await file.arrayBuffer());
  await w.close();
}

export async function copyDirTo(dirHandle, foldername, destDirHandle, destName = foldername) {
  const srcDir = await dirHandle.getDirectoryHandle(foldername);
  const newDir = await destDirHandle.getDirectoryHandle(destName, { create: true });
  for await (const [name, handle] of srcDir.entries()) {
    if (handle.kind === 'file') await copyFileTo(srcDir, name, newDir, name);
    else await copyDirTo(srcDir, name, newDir, name);
  }
}

export async function copyEntryTo(dirHandle, name, kind, destDirHandle, destName = name) {
  return kind === 'file' ? copyFileTo(dirHandle, name, destDirHandle, destName) : copyDirTo(dirHandle, name, destDirHandle, destName);
}

export async function moveEntryTo(dirHandle, name, kind, destDirHandle) {
  const handle = kind === 'file' ? await dirHandle.getFileHandle(name) : await dirHandle.getDirectoryHandle(name);
  if (typeof handle.move === 'function') {
    await handle.move(destDirHandle);
    return;
  }
  await copyEntryTo(dirHandle, name, kind, destDirHandle, name);
  await dirHandle.removeEntry(name, { recursive: kind === 'directory' });
}

export async function removeEntry(dirHandle, name, kind) {
  await dirHandle.removeEntry(name, { recursive: kind === 'directory' });
}
