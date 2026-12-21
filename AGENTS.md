# AGENTS.md

Static Magic: The Gathering collection browser. Vanilla JS, no package.json, no
dependencies, no build step, no tests/lint/CI. `index.html` + `assets/` are the
entire frontend; `data/` holds generated card data.

## Data pipeline

- Source of truth is ManaBox CSV exports in the repo root: `commons.csv`,
  `uncommons.csv`, `rares.csv`. They are **gitignored** (`/*.csv`) — present on
  the author's machine, absent in a fresh clone. `scripts/build-cards.cjs` exits if any
  is missing, so data cannot be regenerated without them.
- Regenerate the site data with `node scripts/build-cards.cjs` (Node ≥ 18).
  It downloads Scryfall's `all_cards` bulk data (large download), cached in
  `scripts/.cache/` (gitignored, reused while < 24h old). `--refresh` forces a
  re-download.
- Outputs only `data/cards.js` (the merged JSON assigned to `window.CARDS`).
  Keep it committed — GitHub Pages serves `main` as-is — and never hand-edit
  it; regenerate. If a tool ever needs plain JSON, derive it with
  `sed 's/^window.CARDS = //; s/;$//' data/cards.js`.
- Merge semantics (non-obvious): rows are keyed by Scryfall ID + foil variant
  because ManaBox reuses one printing ID for normal and foil; duplicate rows
  sum quantities; the CSV "Purchase price" column is deliberately ignored in
  favor of Scryfall's current market price (`usd` / `usd_foil` / `usd_etched`).

## Frontend

- `index.html` loads data via `<script src="data/cards.js">`, not `fetch()`, so
  the page works when opened directly from disk (`file://`). Preserve that when
  changing data loading.
- Verify changes by opening `index.html` in a browser — there is no dev server
  or test suite.

## Publishing

- GitHub Pages serves the `main` branch as-is; pushing to `main` publishes.
  There is no CI workflow. The stale `gh-pages` branch is slated for deletion —
  do not deploy to it.
