#!/usr/bin/env python3
"""One-time (re-runnable) offline script. NOT part of the running app.

Reads the official LDraw archive that scripts/bundle-common-parts.py already downloaded
(scripts/.catalog-cache/complete.zip) and writes a flat list of every top-level part with
its human-readable description, for scripts/expand-parts-catalog.mjs to fold into
data/partsCatalog.json.

Split in two because Node has no zip reader in its standard library and this repo has no
dependencies anywhere; Python's zipfile does it with no install. The classification rules
deliberately live on the Node side, in generate-parts-catalog.mjs, so there is exactly one
definition of what counts as a brick.

Usage: python scripts/dump-zip-parts.py
"""

import json
import os
import re
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
ZIP_PATH = os.path.join(HERE, '.catalog-cache', 'complete.zip')
OUT_PATH = os.path.join(HERE, '.catalog-cache', 'zip-parts.json')

# Only ldraw/parts/<name>.dat - three segments. Deeper paths are subparts (parts/s/...),
# which are pieces OF a part rather than parts you can place, and offering them in a part
# browser would be offering half a brick.
TOP_LEVEL = re.compile(r'^ldraw/parts/[^/]+\.dat$', re.IGNORECASE)

# Entries the library keeps for file compatibility but that are not placeable parts:
# "~" marks obsolete/internal, and a moved part is a stub pointing at its replacement.
SKIP_DESC = re.compile(r'^\s*(~|=|_)|^\s*Moved to\b', re.IGNORECASE)


def main():
    if not os.path.exists(ZIP_PATH):
        raise SystemExit(f'Missing {ZIP_PATH}. Run scripts/bundle-common-parts.py first.')

    rows = []
    skipped = 0
    with zipfile.ZipFile(ZIP_PATH) as zf:
        for name in zf.namelist():
            if not TOP_LEVEL.match(name):
                continue
            with zf.open(name) as fh:
                first = fh.readline().decode('utf-8', errors='ignore')
            desc = first.lstrip()
            if desc.startswith('0'):
                desc = desc[1:]
            desc = desc.strip()
            if not desc or SKIP_DESC.match(desc):
                skipped += 1
                continue
            rows.append({'id': os.path.basename(name), 'desc': desc})

    rows.sort(key=lambda r: r['id'].lower())
    with open(OUT_PATH, 'w', encoding='utf-8') as fh:
        json.dump(rows, fh)
    print(f'{len(rows)} placeable parts written to {OUT_PATH} ({skipped} obsolete/moved skipped).')


if __name__ == '__main__':
    main()
