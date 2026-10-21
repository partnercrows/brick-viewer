// Menulis hasil "Edit brick" (geser, sembunyi, warna per keping) kembali ke teks MPD/LDR asli, supaya terbaca di editor
// dan viewer lain. Pemetaan baris-ke-node sama dengan label (ldraw.js): anak sebuah model dibuat satu per baris tipe-1
// dengan urutan yang sama. Keping di dalam submodel yang dipakai berkali-kali hanya diubah pada instans yang diedit:
// submodel itu disalin dulu menjadi berkas baru khusus instans tersebut.
import {
  parseDocument, serializeDocument, refsOf, setRefFile, setRefColour, translateRef, removeRefs,
} from '../mpd.js';

const norm = (n) => String(n).replace(/[\\]/g, '/').toLowerCase();

const directColour = (hex) => 0x2000000 + (parseInt(String(hex).replace('#', ''), 16) & 0xffffff);

function cloneFile(doc, file, newName) {
  const items = file.items.map((it) => {
    if (it.kind !== 'ref') {
      if (/^\s*0\s+FILE\s/i.test(it.raw)) return { kind: 'raw', raw: `0 FILE ${newName}` };
      return { ...it };
    }
    const id = doc.nextId;
    doc.nextId += 1;
    return { ...it, id, pos: { ...it.pos }, mat: [...it.mat], decals: it.decals ? it.decals.map((d) => ({ ...d })) : undefined };
  });
  const copy = { name: newName, items };
  doc.files.push(copy);
  return copy;
}

/**
 * @param {string} text sumber MPD/LDR actor
 * @param {{model:object, parts:object[], partBase:object[], edits:Object}} actor
 * @returns {{text:string, changed:number, hidden:number, copies:number}}
 */
export function bakeEdits(text, actor) {
  const doc = parseDocument(text);
  const byName = new Map(doc.files.map((f) => [norm(f.name), f]));
  const usage = new Map();
  const countUse = (file, delta) => refsOf(file).forEach((r) => usage.set(norm(r.file), (usage.get(norm(r.file)) || 0) + delta));
  doc.files.forEach((f) => countUse(f, 1));

  const partIdx = new Map(actor.parts.map((p, i) => [p, i]));
  const editedIdx = new Set(Object.keys(actor.edits).map(Number));
  const subtreeEdited = (node) => {
    let any = false;
    node.traverse((n) => { if (!any && partIdx.has(n) && editedIdx.has(partIdx.get(n))) any = true; });
    return any;
  };

  const kill = [];
  const stat = { changed: 0, hidden: 0, copies: 0 };
  let copyN = 1;
  const walk = (node, file, depth) => {
    if (depth > 8) return;
    const kids = node.children.filter((c) => c.userData && c.userData.fileName !== undefined);
    let from = 0;
    refsOf(file).forEach((ref) => {
      const want = norm(ref.file);
      let k = -1;
      for (let i = from; i < kids.length; i += 1) {
        if (norm(kids[i].userData.fileName) === want) { k = i; break; }
      }
      if (k < 0) return;
      const kid = kids[k];
      from = k + 1;
      const idx = partIdx.has(kid) ? partIdx.get(kid) : -1;
      if (idx >= 0) {
        const e = actor.edits[idx];
        if (!e) return;
        if (e.hidden) { kill.push(ref.id); stat.hidden += 1; return; }
        const d = kid.position.clone().sub(actor.partBase[idx]);
        if (d.lengthSq() > 1e-6) { translateRef(ref, d.x, d.y, d.z); stat.changed += 1; }
        if (e.color) { setRefColour(ref, directColour(e.color)); stat.changed += 1; }
        return;
      }
      let sub = byName.get(want);
      if (!sub || !subtreeEdited(kid)) return;
      if ((usage.get(want) || 0) > 1) {
        const name = `${sub.name.replace(/\.(ldr|mpd)$/i, '')}_edit${copyN}.ldr`;
        copyN += 1;
        usage.set(want, usage.get(want) - 1);
        sub = cloneFile(doc, sub, name);
        byName.set(norm(name), sub);
        countUse(sub, 1);
        usage.set(norm(name), 1);
        setRefFile(ref, name);
        stat.copies += 1;
      }
      walk(kid, sub, depth + 1);
    });
  };
  const root = actor.model.children.find((c) => c.userData && c.userData.fileName !== undefined) || actor.model.children[0];
  if (root) walk(root, doc.files[0], 0);
  if (kill.length) removeRefs(doc, kill);
  return { text: serializeDocument(doc), ...stat };
}
