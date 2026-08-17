`partsCatalog.json` is a derived, filtered index of LDraw part filenames + short descriptions, used by the AI model generator (tab "AI") to know what real, existing parts it may choose from.

Source: [LDraw Parts Library](https://github.com/gkjohnson/ldraw-parts-library) (the same mirror `app.js` already fetches part geometry from at runtime), itself mirroring official [LDraw.org](https://www.ldraw.org/) files. Every part file is licensed `Redistributable under CCAL version 2.0` — this catalog redistributes only filenames + each file's first-line description text (no geometry), which the CCAL license permits.

Each entry: `{ id, desc, category, studsX, studsZ, heightLDU, dimsConfident, heightConfident }`. `category`/dimensions are best-effort, derived from the description text via keyword/regex heuristics, not real geometry parsing — `dimsConfident`/`heightConfident` flag how much to trust them. Entries with `heightLDU: null` (wheels, technic, curved/irregular parts) aren't offered to the AI in v1, since the generator's stacking math needs concrete numbers for every part it's given.

Regenerate with: `node scripts/generate-parts-catalog.mjs` (resumable — safe to re-run or interrupt; see comments in that script for details).
