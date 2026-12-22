# AGENTS.md

Static Magic: The Gathering collection browser. The frontend is vanilla JS with no build step and no runtime
dependencies: `index.html` + `assets/` is the entire app, including the generated card data in `assets/cards.js`. The
npm package exists only for the dev toolchain (ESLint + Prettier + TypeScript config files).

## Commands

- `npm install` then `npm test` — but `test` is the lint gate (`eslint --cache --cache-strategy content --quiet .`), not
  a test suite. There are no unit tests and no CI; verify frontend changes by opening `index.html` in a browser (it must
  work over `file://`; there is no dev server).
- Format/fix with `npx eslint --fix .`. Prettier runs only through eslint-plugin-prettier; config is
  `prettier.config.ts` (single quotes, proseWrap always). Also matches `.editorconfig` (2-space, LF, 120 cols).
- `npx tsc --noEmit` typechecks the `.ts` config files (eslint.config.ts, prettier.config.ts) against the strict
  tsconfig; app code is plain JS.
- Node: `.nvmrc` is `lts/*`; `scripts/build-cards.cjs` needs Node ≥ 18 (global fetch). `package.json` is
  `"type": "module"`, so new Node scripts must be `.cjs` (or ESM).

## Lint is strict — write to it

ESLint turns on `js.configs.all` plus security, sonarjs, stylistic and prettier rules. Gotchas an agent will hit:

- `noInlineConfig: true` — `eslint-disable` comments are ignored AND flagged as errors. Fix the code; never suppress.
- Every literal is a named UPPER_SNAKE constant with a comment above it (e.g. `const MULTIPLE_COPIES = 2;`) — match that
  style in `assets/app.js`.
- Caps: 120 lines / 25 statements per function; no nested ternaries; function declarations (arrow consts allowed);
  comments must start capitalized.
- `no-console` applies to browser JS — `console` is exempted only in `scripts/*.cjs`.
- ESLint ignores `assets/cards.js`, root `*.csv`, and `scripts/.cache/`.

## Data pipeline

- Source of truth is ManaBox CSV exports in the repo root: `commons.csv`, `uncommons.csv`, `rares.csv`. They are
  **gitignored** (`/*.csv`) — present on the author's machine, absent in a fresh clone. `scripts/build-cards.cjs` exits
  if any is missing, so data cannot be regenerated without them.
- Regenerate the site data with `node scripts/build-cards.cjs` (Node ≥ 18). It downloads Scryfall's `all_cards` bulk
  data (large download), cached in `scripts/.cache/` (gitignored, reused while < 24h old). `--refresh` forces a
  re-download.
- Outputs only `assets/cards.js` (the merged JSON assigned to `window.CARDS`). Keep it committed — GitHub Pages serves
  `main` as-is — and never hand-edit it; regenerate. If a tool ever needs plain JSON, derive it with
  `sed 's/^window.CARDS = //; s/;$//' assets/cards.js`.
- Merge semantics (non-obvious): rows are keyed by Scryfall ID + foil variant because ManaBox reuses one printing ID for
  normal and foil; duplicate rows sum quantities; the CSV "Purchase price" column is deliberately ignored in favor of
  Scryfall's current market price (`usd` / `usd_foil` / `usd_etched`).

## Frontend

- `index.html` declares all DOM ids. `assets/app.js` is a classic browser script (not a module): top-level constants and
  pure helpers first, then one IIFE that wires up the DOM, reads `window.CARDS`, and caches elements in `els`.
- Keep data loading as `<script src="assets/cards.js">` followed by `assets/app.js`, not `fetch()` or `type="module"`,
  so the page works from disk (`file://`). Preserve that when changing data loading.
- Search runs against `card._hay` and the type filter against `card._types`; both are computed at runtime in `app.js`,
  not stored in `cards.js`. ESLint allows the dangling underscore only for those two fields.

## Publishing

- GitHub Pages serves the `main` branch as-is; pushing to `main` publishes. There is no CI workflow. The stale
  `gh-pages` branch is slated for deletion — do not deploy to it.
