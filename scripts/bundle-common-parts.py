#!/usr/bin/env python3
"""One-time (re-runnable) offline script. NOT part of the running app.

Bundles real LDraw part GEOMETRY (not just metadata — actual .dat mesh files) into this
repo, so every part our own built-in model library (models/*.mpd) actually uses can render
fully offline / without depending on the public gkjohnson CDN mirror the app fetches from
at runtime. Legally fine to redistribute: every LDraw part file is licensed
"Redistributable under CCAL version 2.0" (same license the app already relies on for
live-fetching geometry from that CDN today) — this is the same approach other LDraw tools
(LeoCAD, LDCad, BrickLink Studio) take by bundling the library locally instead of live
fetching.

Data source: the OFFICIAL LDraw.org distribution archive
(https://library.ldraw.org/library/updates/complete.zip, ~138MB, ~36,900 files) — a single
download from a different host than the gkjohnson CDN mirror the app fetches from at
runtime, so this doesn't compete with or get throttled by that mirror's rate limits. Once
downloaded, every part/primitive lookup below is a pure in-memory zip read, no further
network calls at all.

Usage:
    python scripts/bundle-common-parts.py

Requires only the Python 3 standard library (zipfile, re, os, json) — no pip installs,
consistent with this repo having zero build tooling anywhere else.

Re-run any time to refresh the bundle (e.g. after models/*.mpd gains new built-in sets, or
to pick up an updated official LDraw release) — it always downloads a fresh copy of the
archive rather than trusting a stale local one.
"""
import datetime
import json
import os
import re
import urllib.request
import zipfile

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODELS_DIR = os.path.join(REPO_ROOT, 'models')
OUTPUT_DIR = os.path.join(REPO_ROOT, 'ldraw-library')
CACHE_DIR = os.path.join(REPO_ROOT, 'scripts', '.catalog-cache')
ZIP_PATH = os.path.join(CACHE_DIR, 'complete.zip')
ZIP_URL = 'https://library.ldraw.org/library/updates/complete.zip'

# Kept in sync with AI_PART_WHITELIST in app.js — the AI generator's core structural parts
# must always be bundled regardless of whether a built-in model happens to use them.
AI_CORE_PART_IDS = [
    '3005.dat', '3004.dat', '3622.dat', '3010.dat', '3009.dat', '3008.dat', '3003.dat',
    '3002.dat', '3001.dat', '2456.dat', '3007.dat', '3062b.dat', '3941.dat', '3024.dat',
    '3023.dat', '3623.dat', '3710.dat', '3666.dat', '3022.dat', '3021.dat', '3020.dat',
    '3031.dat', '4073.dat', '3070b.dat', '3069b.dat', '3068b.dat', '3040.dat', '3039.dat',
    '3037.dat', '4589.dat', '3958.dat',
]

# Matches an LDraw type-1 (sub-file reference) line: "1 <color> x y z a..i <file>".
# Deliberately requires the filename to have no internal whitespace — this excludes
# internal `0 FILE` sub-model references within the same multi-part document (their
# human-readable names, e.g. "30034 - 30034-b.ldr", legitimately contain spaces), which
# aren't external library files and shouldn't be looked up in the zip at all.
PART_LINE_RE = re.compile(r'^1\s+\S+\s+[-\d.]+\s+[-\d.]+\s+[-\d.]+\s+(?:[-\d.]+\s+){9}(\S+)\s*$', re.IGNORECASE)


def log(msg):
    print(msg, flush=True)


def scan_builtin_models_for_part_ids():
    """Every model the app can open, not just the flat models/ directory.

    The original scan was `os.listdir(MODELS_DIR)`: top level only, and models/ only. That
    left the sample library out entirely, and it is where the large official sets live.
    Measured consequence, in the editor opening samples/10298-1 vespa.mpd: 62 parts had to
    come from the CDN one request at a time, roughly 30 seconds of waiting on a model whose
    every other part was already on disk. Anything the app can open is scanned now, so the
    local library covers it.

    Excluded: directories git already ignores (bulk downloads and render output), which are
    not part of the shipped library.
    """
    ids = set()
    scanned = 0
    roots = [MODELS_DIR, os.path.join(REPO_ROOT, 'samples')]
    skip = {'ldrawunf', 'result', '.catalog-cache'}
    for root in roots:
        if not os.path.isdir(root):
            continue
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if d.lower() not in skip]
            for f in filenames:
                path = os.path.join(dirpath, f)
                if f.lower().endswith('.io'):
                    # Proyek BrickLink Studio: zip (sering terenkripsi dengan password bawaan
                    # Studio) berisi model.ldr - dipindai juga, supaya .io di samples/ bisa
                    # dibuka tanpa part yang hilang.
                    text = read_studio_io(path)
                    if text is None:
                        continue
                    lines = text.splitlines()
                elif f.lower().endswith(('.mpd', '.ldr')):
                    with open(path, 'r', encoding='utf-8', errors='ignore') as fh:
                        lines = fh.read().splitlines()
                else:
                    continue
                scanned += 1
                for line in lines:
                    m = PART_LINE_RE.match(line.strip())
                    if m:
                        ids.add(normalize_ref(m.group(1).lower()))
    log(f'Scanned {scanned} models under models/ and samples/, found {len(ids)} distinct referenced part IDs.')
    return ids


def read_extra_parts():
    """Part yang diminta lewat scripts/extra-parts.txt (mis. inventaris set yang sedang
    ditiru di editor), supaya tidak bergantung pada cermin CDN yang tertinggal versinya."""
    path = os.path.join(REPO_ROOT, 'scripts', 'extra-parts.txt')
    if not os.path.exists(path):
        return set()
    with open(path, 'r', encoding='utf-8') as fh:
        return {ln.strip().lower() for ln in fh if ln.strip() and not ln.lstrip().startswith('#')}


STUDIO_IO_PASSWORD = b'soho0909'


def read_studio_io(path):
    try:
        with zipfile.ZipFile(path) as zf:
            name = next((n for n in zf.namelist() if n.lower().endswith('model.ldr')), None)
            if not name:
                return None
            return zf.read(name, pwd=STUDIO_IO_PASSWORD).decode('utf-8-sig', errors='ignore')
    except Exception as exc:  # berkas rusak / password lain: dilewati, bukan menggagalkan bundel
        log(f'  lewati {os.path.basename(path)}: {exc}')
        return None


def download_zip_if_needed():
    if os.path.exists(ZIP_PATH) and os.path.getsize(ZIP_PATH) > 100_000_000:
        log(f'Using already-downloaded {ZIP_PATH} ({os.path.getsize(ZIP_PATH):,} bytes).')
        return
    os.makedirs(CACHE_DIR, exist_ok=True)
    log(f'Downloading {ZIP_URL} ...')
    urllib.request.urlretrieve(ZIP_URL, ZIP_PATH)
    log(f'Downloaded {os.path.getsize(ZIP_PATH):,} bytes.')


def build_zip_index(zf):
    """lookup key -> full path inside the zip, for every .dat/.ldr file under ldraw/parts/,
    ldraw/p/, ldraw/parts/s/. Most primitives/parts are referenced by bare filename, but
    LDraw's high-resolution primitive subfolders (p/48/, p/8/) are referenced with a
    backslash-separated relative path like "48\\1-12chrd.dat" — those get an additional
    "48/1-12chrd.dat"-style key (backslash normalized to forward slash) alongside the bare
    basename, matching however extract_subfile_refs() below normalizes such a reference."""
    # Priority for the BARE basename key (what a plain, unprefixed reference like
    # "stud4.dat" resolves to): parts/ > parts/s/ > p/ > p/48/ or p/8/. The same
    # basename can legitimately exist in several of these at once (e.g. both
    # "p/stud4.dat" and "p/8/stud4.dat" are real, different files) — a bare reference
    # always means the plain p/ one; the p/48//p/8/ variants are only ever reached
    # through an EXPLICIT "48/..."/"8/..." prefix in the reference, which gets its own
    # separate composite key below, never overwriting the bare-basename entry.
    FOLDER_PRIORITY = {'parts': 0, 'parts/s': 1, 'p': 2, 'p/48': 3, 'p/8': 3}
    index = {}
    index_priority = {}
    for name in zf.namelist():
        lower = name.lower()
        if not (lower.startswith('ldraw/parts/') or lower.startswith('ldraw/p/')):
            continue
        if not (lower.endswith('.dat') or lower.endswith('.ldr')):
            continue
        rel = lower[len('ldraw/'):]  # e.g. "parts/3001.dat", "p/48/1-12chrd.dat"
        basename = rel.rsplit('/', 1)[-1]
        folder = folder_for_zip_path(name)
        priority = FOLDER_PRIORITY.get(folder, 99)
        if basename not in index_priority or priority < index_priority[basename]:
            index[basename] = name
            index_priority[basename] = priority
        m = re.match(r'p/(48|8)/(.+)$', rel)
        if m:
            index[f'{m.group(1)}/{m.group(2)}'] = name
    return index


def folder_for_zip_path(zip_path):
    lower = zip_path.lower()
    if '/parts/s/' in lower:
        return 'parts/s'
    if '/parts/' in lower:
        return 'parts'
    if '/p/48/' in lower:
        return 'p/48'
    if '/p/8/' in lower:
        return 'p/8'
    if '/p/' in lower:
        return 'p'
    return None


def normalize_ref(raw):
    """A type-1 subfile reference can point at a subpart with an explicit "s/" prefix
    (e.g. "s/3003s01.dat") instead of relying on the loader to infer it from the
    "...s##.dat" naming pattern — strip that prefix since the zip index keys subparts by
    their bare basename (folder='parts/s' already encodes where they actually live).
    High-resolution primitive refs use a real subfolder instead ("48\\..."/"8\\...", already
    backslash-normalized to "48/..."/"8/..." by the caller) and must NOT have this stripped."""
    ref = raw.replace('\\', '/')
    if ref.startswith('s/'):
        ref = ref[len('s/'):]
    return ref


def extract_subfile_refs(text):
    refs = set()
    for line in text.splitlines():
        m = PART_LINE_RE.match(line.strip())
        if m:
            refs.add(normalize_ref(m.group(1).lower()))
    return refs


def main():
    download_zip_if_needed()
    seed_ids = scan_builtin_models_for_part_ids()
    seed_ids.update(id.lower() for id in AI_CORE_PART_IDS)
    seed_ids.update(read_extra_parts())
    log(f'Total seed part IDs to resolve (built-in models + AI core set): {len(seed_ids)}')

    with zipfile.ZipFile(ZIP_PATH) as zf:
        index = build_zip_index(zf)
        log(f'Indexed {len(index)} candidate part/primitive files inside the archive.')

        visited = set()
        queue = list(seed_ids)
        visited.update(seed_ids)
        bundled = []  # (filename, folder)
        missing = []

        while queue:
            filename = queue.pop()
            zip_path = index.get(filename)
            if not zip_path:
                missing.append(filename)
                continue
            folder = folder_for_zip_path(zip_path)
            if not folder:
                missing.append(filename)
                continue

            data = zf.read(zip_path)
            # `filename` may itself be "48/1-12chrd.dat" for a p/48/ primitive — folder
            # already encodes that subfolder ("p/48"), so only the trailing basename goes
            # into the output path, or it'd double-nest as p/48/48/1-12chrd.dat.
            basename = filename.rsplit('/', 1)[-1]
            out_path = os.path.join(OUTPUT_DIR, folder, basename)
            os.makedirs(os.path.dirname(out_path), exist_ok=True)
            with open(out_path, 'wb') as out_fh:
                out_fh.write(data)
            bundled.append((basename, folder))

            try:
                text = data.decode('utf-8', errors='ignore')
            except Exception:
                text = ''
            for dep in extract_subfile_refs(text):
                if dep not in visited:
                    visited.add(dep)
                    queue.append(dep)

        # LDConfig.ldr (color palette) — small, universally needed, always bundle.
        ldconfig_path = next((n for n in zf.namelist() if n.lower() == 'ldraw/ldconfig.ldr'), None)
        if ldconfig_path:
            with open(os.path.join(OUTPUT_DIR, 'LDConfig.ldr'), 'wb') as fh:
                fh.write(zf.read(ldconfig_path))
        else:
            log('WARNING: LDConfig.ldr not found in archive.')

    manifest_files = [f'{folder}/{filename}' for filename, folder in bundled]
    if ldconfig_path:
        manifest_files.append('LDConfig.ldr')
    manifest_files.sort()
    with open(os.path.join(OUTPUT_DIR, 'manifest.json'), 'w', encoding='utf-8') as fh:
        json.dump({
            'generatedAt': datetime.datetime.now(datetime.timezone.utc).isoformat(),
            'count': len(manifest_files),
            'files': manifest_files,
        }, fh)

    if missing:
        with open(os.path.join(CACHE_DIR, 'bundle-missing.json'), 'w', encoding='utf-8') as fh:
            json.dump(sorted(missing), fh, indent=2)

    log('--- Summary ---')
    log(f'Bundled files: {len(bundled)}')
    log(f'Missing/unresolved: {len(missing)} (see scripts/.catalog-cache/bundle-missing.json)')
    log(f'Output: {OUTPUT_DIR}')


if __name__ == '__main__':
    main()
