#!/usr/bin/env python3
"""Mengunduh part yang HANYA ada di pustaka *unofficial* LDraw (mis. 5807, 7796 di set
40953) beserta subpart dan primitif yang belum ada di ldraw-library/, lalu menambahkannya ke
manifest.json. Arsip complete.zip resmi tidak memuat part unofficial, jadi
bundle-common-parts.py tidak bisa mengambilnya.

Pemakaian: python scripts/fetch-unofficial-parts.py 5807.dat 7796.dat
Jalankan SETELAH bundle-common-parts.py (skrip itu menulis ulang manifest dari nol).
"""
import json
import os
import re
import sys
import urllib.request

ROOT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'ldraw-library')
BS = chr(92)
REF = re.compile(r'^1\s+\S+\s+(?:\S+\s+){12}(\S+)\s*$')


def have(base):
    return any(os.path.exists(os.path.join(ROOT, d, base)) for d in ('parts', 'parts/s', 'p'))


def get(url):
    try:
        return urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'}), timeout=30).read()
    except Exception:
        return None


def main(seeds):
    added, missing = [], []
    queue, seen = list(seeds), set(seeds)
    while queue:
        name = queue.pop()
        base = name.split('/')[-1]
        prefix = name.split('/')[0] if '/' in name else ''
        if prefix in ('48', '8'):
            cands = [(f'p/{prefix}', f'p/{name}')]
        elif prefix == 's':
            cands = [('parts/s', f'parts/s/{base}')]
        else:
            cands = [('parts', f'parts/{base}'), ('p', f'p/{base}')]
        data = None
        for folder, path in cands:
            local = os.path.join(ROOT, folder, base)
            if os.path.exists(local) and name not in seeds:
                data = open(local, 'rb').read()
                # Sudah ada di disk tapi manifest baru saja ditulis ulang: catat lagi.
                added.append(f'{folder}/{base}')
                break
            for lib in ('official', 'unofficial'):
                data = get(f'https://library.ldraw.org/library/{lib}/{path}')
                if data:
                    break
            if data:
                os.makedirs(os.path.dirname(local), exist_ok=True)
                open(local, 'wb').write(data)
                added.append(f'{folder}/{base}')
                break
        if not data:
            missing.append(name)
            continue
        for line in data.decode('utf-8', 'ignore').splitlines():
            m = REF.match(line.strip())
            if m:
                dep = m.group(1).lower().replace(BS, '/')
                if dep not in seen:
                    seen.add(dep)
                    queue.append(dep)
    path = os.path.join(ROOT, 'manifest.json')
    manifest = json.load(open(path, encoding='utf-8'))
    files = set(manifest['files']) | set(added)
    manifest['files'] = sorted(files)
    manifest['count'] = len(files)
    json.dump(manifest, open(path, 'w', encoding='utf-8'))
    print(f'ditambahkan {len(added)} berkas; tidak ditemukan: {missing}')


if __name__ == '__main__':
    main([a.lower() for a in sys.argv[1:]])
