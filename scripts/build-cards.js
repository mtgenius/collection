#!/usr/bin/env node
/**
 * build-cards.js — convert ManaBox CSV collection exports into web-ready JSON.
 *
 * Reads the collection CSVs in the repo root (commons.csv, uncommons.csv,
 * rares.csv), merges them, joins every row against Scryfall (source of truth
 * for card name, type line, rules text, images, rarity, etc.) and writes:
 *
 *   data/cards.js — the merged, enriched collection as JSON assigned to
 *                   `window.CARDS` so the page works when opened directly via
 *                   file:// (browsers block fetch() of local files on file://).
 *                   (plain JSON: sed 's/^window.CARDS = //; s/;$//' data/cards.js)
 *
 * No external dependencies (Node >= 18). Re-run whenever the CSVs change:
 *
 *   node scripts/build-cards.js            # reuses cached Scryfall bulk data if fresh
 *   node scripts/build-cards.js --refresh  # force re-download of Scryfall data
 */

'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const stream = require('stream');
const { StringDecoder } = require('string_decoder');

const ROOT = path.resolve(__dirname, '..');
const CSV_FILES = ['commons.csv', 'uncommons.csv', 'rares.csv'];
const CACHE_DIR = path.join(__dirname, '.cache');
const OUT_JS = path.join(ROOT, 'data', 'cards.js');
const BULK_TYPE = 'all_cards'; // every printing, keyed by printing id
const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000; // Scryfall bulk data updates ~daily
const CONDITIONS_RANK = ['poor', 'played', 'excellent', 'near_mint', 'mint'];

const FORCE_REFRESH = process.argv.slice(2).includes('--refresh');

// ---------------------------------------------------------------------------
// CSV parsing (RFC 4180: quoted fields, "" escapes, CRLF)
// ---------------------------------------------------------------------------
function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // strip BOM
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\r') { /* skip; \n ends the row */ }
    else if (ch === '\n') { row.push(field); field = ''; rows.push(row); row = []; }
    else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  const header = rows.shift().map(h => h.trim());
  return rows
    .filter(r => r.some(c => c.trim() !== ''))
    .map(r => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? '').trim()])));
}

// ---------------------------------------------------------------------------
// Merge collection rows by (Scryfall ID, Foil).
//
// Note: ManaBox reuses one Scryfall printing ID for the normal and the foil
// version of a card, so foil must be part of the key. Duplicates with an
// identical key (same printing bought twice) are combined: quantities sum
// and the best condition is kept.
//
// The CSVs' "Purchase price" column is deliberately ignored — the web UI
// displays Scryfall's current market price instead (see buildCards).
// ---------------------------------------------------------------------------
function mergeRows(rowsByFile) {
  const merged = new Map();
  for (const rows of rowsByFile) {
    for (const r of rows) {
      const id = r['Scryfall ID'];
      if (!id) { console.warn(`  ! skipping row with no Scryfall ID: ${r.Name}`); continue; }
      const key = `${id}|${r.Foil || 'normal'}`;
      const qty = parseInt(r.Quantity, 10) || 1;
      let m = merged.get(key);
      if (!m) {
        m = {
          scryfall_id: id,
          foil: r.Foil || 'normal',
          name: r.Name,
          set_code: r['Set code'],
          set_name: r['Set name'],
          collector_number: r['Collector number'],
          language: r.Language || 'en',
          condition: r.Condition || '',
          quantity: 0,
        };
        merged.set(key, m);
      } else {
        const rank = (c) => CONDITIONS_RANK.indexOf(c);
        if (rank(r.Condition) > rank(m.condition)) m.condition = r.Condition;
        if ((r.Language || 'en') !== m.language) console.warn(`  ! language mismatch for ${m.name}, keeping ${m.language}`);
      }
      m.quantity += qty;
    }
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Scryfall bulk data: download (cached) all_cards JSONL, keep only the cards
// whose printing ID is in the collection.
// ---------------------------------------------------------------------------
async function fetchBuffer(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'mtgenius-collection-builder/1.0 (personal card collection site)' } });
  if (!res.ok) throw new Error(`GET ${url} failed: ${res.status} ${res.statusText}`);
  return Buffer.from(await res.arrayBuffer());
}

async function getBulkFile() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const metaPath = path.join(CACHE_DIR, `${BULK_TYPE}-meta.json`);
  const gzPath = path.join(CACHE_DIR, `${BULK_TYPE}.jsonl.gz`);
  let meta = null;
  try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch { /* no cache yet */ }
  if (!FORCE_REFRESH && meta && fs.existsSync(gzPath) && Date.now() - meta.downloadedAt < CACHE_MAX_AGE_MS) {
    console.log(`Using cached Scryfall ${BULK_TYPE} data (updated ${meta.updated_at})`);
    return gzPath;
  }
  console.log(`Fetching Scryfall bulk-data/${BULK_TYPE} ...`);
  const info = JSON.parse((await fetchBuffer(`https://api.scryfall.com/bulk-data/${BULK_TYPE}`)).toString('utf8'));
  const uri = info.jsonl_download_uri || info.download_uri;
  const gzUri = uri.endsWith('.gz') ? uri : (info.jsonl_download_uri ? uri : uri + '.gz');
  console.log(`Downloading ${gzUri} ...`);
  const buf = await fetchBuffer(gzUri);
  fs.writeFileSync(gzPath, buf);
  fs.writeFileSync(metaPath, JSON.stringify({ ...info, downloadedAt: Date.now() }));
  console.log(`Cached ${(buf.length / 1e6).toFixed(1)} MB in ${path.relative(ROOT, gzPath)}`);
  return gzPath;
}

async function pickCardsFromBulk(gzPath, wantedIds) {
  const found = new Map();
  const idRe = /"id":"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/;
  const input = fs.createReadStream(gzPath);
  const gunzip = zlib.createGunzip();
  input.pipe(gunzip);
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let scanned = 0;
  outer:
  for await (const chunk of gunzip) {
    pending += decoder.write(chunk);
    let nl;
    while ((nl = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      if (!line) continue;
      scanned++;
      const m = idRe.exec(line); // first "id" in each card line is the printing id
      if (m && wantedIds.has(m[1])) {
        const card = JSON.parse(line);
        if (wantedIds.has(card.id)) found.set(card.id, card);
        if (found.size === wantedIds.size) break outer;
      }
    }
  }
  gunzip.destroy();
  console.log(`Scanned ${scanned.toLocaleString()} bulk card records, matched ${found.size}/${wantedIds.size} collection IDs`);
  return found;
}

// Fallback for any ID missing from the bulk file (e.g. brand-new printing).
async function fetchMissingCards(ids) {
  const found = new Map();
  for (const id of ids) {
    try {
      const res = await fetch(`https://api.scryfall.com/cards/${id}`, {
        headers: { 'User-Agent': 'mtgenius-collection-builder/1.0 (personal card collection site)' },
      });
      if (res.ok) found.set(id, await res.json());
      else console.warn(`  ! Scryfall ${res.status} for printing id ${id}`);
    } catch (e) {
      console.warn(`  ! fetch failed for printing id ${id}: ${e.message}`);
    }
    await new Promise(r => setTimeout(r, 120)); // stay under Scryfall rate limits
  }
  return found;
}

// ---------------------------------------------------------------------------
// Join + shape the final records (only fields the web UI needs)
// ---------------------------------------------------------------------------
// Double-faced cards (transform, modal, split) have null top-level
// oracle_text/image_uris — those live on card_faces instead.
function faceValues(s, key, joiner = ' // ') {
  if (!s.card_faces) return undefined;
  const parts = s.card_faces.map(f => (key === 'image_uris'
    ? (f.image_uris && (f.image_uris.small || f.image_uris.normal))
    : f[key])).filter(Boolean);
  return parts.length ? parts.join(joiner) : undefined;
}

// Scryfall's current market price, choosing the USD figure that matches the
// foil variant owned (usd / usd_foil / usd_etched). null = no price listed.
function scryfallPrice(s, foil) {
  const p = s.prices || {};
  const raw = (foil === 'etched' ? p.usd_etched : foil === 'foil' ? p.usd_foil : p.usd) ?? p.usd;
  const num = raw == null || raw === '' ? null : parseFloat(raw);
  return num == null || Number.isNaN(num) ? null : Math.round(num * 100) / 100;
}

function buildCards(merged, scryfall) {
  const cards = [];
  const missing = [];
  for (const entry of merged.values()) {
    const s = scryfall.get(entry.scryfall_id);
    if (!s) { missing.push(entry); continue; }
    const images = s.image_uris && (s.image_uris.small || s.image_uris.normal);
    cards.push({
      id: s.id,
      name: s.name,
      names: s.names,                       // split / merged card faces, if any
      type_line: s.type_line,
      oracle_text: s.oracle_text || faceValues(s, 'oracle_text') || '',
      flavor_text: s.flavor_text || faceValues(s, 'flavor_text') || '',
      mana_cost: s.mana_cost ?? '',
      cmc: s.cmc ?? 0,
      colors: s.colors ?? [],
      color_identity: s.color_identity ?? [],
      rarity: s.rarity,                     // Scryfall's rarity (source of truth)
      set_code: s.set,
      set_name: s.set_name,
      collector_number: s.collector_number,
      image: images || faceValues(s, 'image_uris', '\n') || null,
      scryfall_url: s.scryfall_uri,
      // collection-only fields (from the CSVs)
      foil: entry.foil,
      language: entry.language,
      condition: entry.condition,
      quantity: entry.quantity,
      // current Scryfall market price (USD) — the CSV's purchase price is ignored
      price: scryfallPrice(s, entry.foil),
    });
  }
  cards.sort((a, b) =>
    a.name.localeCompare(b.name) ||
    a.set_code.localeCompare(b.set_code) ||
    String(a.collector_number).localeCompare(String(b.collector_number)));
  return { cards, missing };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
(async () => {
  const rowsByFile = CSV_FILES.map(f => {
    const p = path.join(ROOT, f);
    if (!fs.existsSync(p)) { console.error(`Missing input CSV: ${f}`); process.exit(1); }
    const rows = parseCsv(fs.readFileSync(p, 'utf8'));
    console.log(`${f}: ${rows.length} rows`);
    return rows;
  });

  const merged = mergeRows(rowsByFile);
  console.log(`Merged to ${merged.size} unique printings (summed quantities across duplicate rows)`);

  const wantedIds = new Set([...merged.values()].map(m => m.scryfall_id));
  const scryfall = await pickCardsFromBulk(await getBulkFile(), wantedIds);

  const stillMissing = [...wantedIds].filter(id => !scryfall.has(id));
  if (stillMissing.length) {
    console.log(`Looking up ${stillMissing.length} ID(s) missing from bulk data via Scryfall API...`);
    for (const [id, card] of await fetchMissingCards(stillMissing)) scryfall.set(id, card);
  }

  const { cards, missing } = buildCards(merged, scryfall);
  if (missing.length) {
    console.warn(`WARNING: ${missing.length} row(s) could not be resolved on Scryfall and were dropped:`);
    for (const m of missing) console.warn(`  - ${m.name} [${m.set_code} ${m.collector_number}] id=${m.scryfall_id}`);
  }

  fs.mkdirSync(path.dirname(OUT_JS), { recursive: true });
  const body = '[\n' + cards.map(c => JSON.stringify(c)).join(',\n') + '\n]';
  fs.writeFileSync(OUT_JS,
    `// Generated by scripts/build-cards.js — do not edit.\n` +
    `// Regenerate with: node scripts/build-cards.js\n` +
    `window.CARDS = ${body};\n`);
  const totalCopies = cards.reduce((n, c) => n + c.quantity, 0);
  console.log(`Wrote ${cards.length} cards (${totalCopies} copies) -> ${path.relative(ROOT, OUT_JS)}`);
})().catch(e => { console.error(e); process.exit(1); });
