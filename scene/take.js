// Rekaman aksi (take): gerakan satu actor sepanjang waktu, dicatat 30x per detik saat pengguna menyetirnya.
// Saat merekam actor lain, trek yang sudah ada diputar ulang (rekam berlapis / overdub), seperti Rockstar Editor.
// Modul ini hanya berisi fungsi murni (tanpa three.js) supaya mudah diuji.

export const TAKE_HZ = 30;

export function newTrack() {
  return { t: [], x: [], y: [], z: [], r: [] };
}

const r1 = (v) => Math.round(v * 10) / 10;
const r3 = (v) => Math.round(v * 1000) / 1000;

export function pushSample(tr, t, x, y, z, yaw) {
  tr.t.push(r3(t)); tr.x.push(r1(x)); tr.y.push(r1(y)); tr.z.push(r1(z)); tr.r.push(r3(yaw));
}

export function trackEnd(tr) {
  return tr && tr.t.length ? tr.t[tr.t.length - 1] : 0;
}

const TWO_PI = Math.PI * 2;
const wrap = (a) => a - TWO_PI * Math.floor((a + Math.PI) / TWO_PI);

/** Pose pada waktu t (di luar rentang: ditahan di sampel pertama/terakhir). Mengisi out = {x,y,z,r}; false bila trek kosong. */
export function sampleTrack(tr, t, out) {
  const n = tr ? tr.t.length : 0;
  if (!n) return false;
  if (t <= tr.t[0] || n === 1) { out.x = tr.x[0]; out.y = tr.y[0]; out.z = tr.z[0]; out.r = tr.r[0]; return true; }
  if (t >= tr.t[n - 1]) { out.x = tr.x[n - 1]; out.y = tr.y[n - 1]; out.z = tr.z[n - 1]; out.r = tr.r[n - 1]; return true; }
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (tr.t[mid] <= t) lo = mid; else hi = mid;
  }
  const span = tr.t[hi] - tr.t[lo];
  const k = span > 1e-6 ? (t - tr.t[lo]) / span : 0;
  out.x = tr.x[lo] + (tr.x[hi] - tr.x[lo]) * k;
  out.y = tr.y[lo] + (tr.y[hi] - tr.y[lo]) * k;
  out.z = tr.z[lo] + (tr.z[hi] - tr.z[lo]) * k;
  out.r = tr.r[lo] + wrap(tr.r[hi] - tr.r[lo]) * k;
  return true;
}

export function trackFromJSON(j) {
  if (!j || !Array.isArray(j.t) || !j.t.length) return null;
  const n = j.t.length;
  const ok = ['x', 'y', 'z', 'r'].every((k) => Array.isArray(j[k]) && j[k].length === n);
  return ok ? { t: [...j.t], x: [...j.x], y: [...j.y], z: [...j.z], r: [...j.r] } : null;
}
