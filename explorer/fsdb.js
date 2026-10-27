// Penyimpanan kecil di IndexedDB: folder akar terakhir (FileSystemDirectoryHandle bisa
// disimpan langsung, Chrome mendukungnya) dan cache thumbnail supaya tidak dirender ulang
// tiap buka halaman.
const DB_NAME = 'brickExplorer';
const DB_VER = 1;
let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('handles')) db.createObjectStore('handles');
      if (!db.objectStoreNames.contains('thumbs')) db.createObjectStore('thumbs');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function store(name, mode) {
  const db = await openDb();
  return db.transaction(name, mode).objectStore(name);
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveRootHandle(handle) {
  return wrap((await store('handles', 'readwrite')).put(handle, 'root'));
}
export async function loadRootHandle() {
  return (await wrap((await store('handles', 'readonly')).get('root'))) || null;
}

export async function getThumb(key) {
  return (await wrap((await store('thumbs', 'readonly')).get(key))) || null;
}
export async function putThumb(key, value) {
  return wrap((await store('thumbs', 'readwrite')).put(value, key));
}
