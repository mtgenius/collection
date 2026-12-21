#!/usr/bin/env node
/**
 * Build-cards.cjs — convert ManaBox CSV collection exports into web-ready JSON.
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
 *   node scripts/build-cards.cjs            # reuses cached Scryfall bulk data if fresh
 *   node scripts/build-cards.cjs --refresh  # force re-download of Scryfall data
 */

'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { StringDecoder } = require('string_decoder');

// Scryfall's bulk file holds every printing, keyed by printing id.
const BULK_TYPE = 'all_cards';
const CACHE_DIR = path.join(__dirname, '.cache');
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;
// Scryfall refreshes its bulk data about once a day.
const CACHE_MAX_AGE_MS = HOURS_PER_DAY * MINUTES_PER_HOUR * SECONDS_PER_MINUTE * MS_PER_SECOND;
const CONDITIONS_RANK = ['poor', 'played', 'excellent', 'near_mint', 'mint'];
const CSV_FILES = ['commons.csv', 'uncommons.csv', 'rares.csv'];
// Our own flags start after node's: node scripts/build-cards.cjs --refresh
const FIRST_ARG = 2;
const FORCE_REFRESH = process.argv.slice(FIRST_ARG).includes('--refresh');
const ROOT = path.resolve(__dirname, '..');
const OUT_JS = path.join(ROOT, 'data', 'cards.js');

// One User-Agent for every Scryfall request.
const USER_AGENT = 'mtgenius-collection-builder/1.0 (personal card collection site)';
const BULK_URL = `https://api.scryfall.com/bulk-data/${BULK_TYPE}`;
const GZ_SUFFIX = '.gz';
const DEFAULT_LANGUAGE = 'en';
// ManaBox rows without a foil setting are ordinary printings.
const NORMAL_FOIL = 'normal';
// A row without a usable Quantity is one copy.
const SINGLE_COPY = 1;

// CSV delimiters and markers used by the RFC 4180 parser.
const CSV_QUOTE = '"';
// One character position, used when stepping through text.
const CHAR_STEP = 1;
const CSV_ESCAPED_QUOTE = '""';
const CSV_FIELD_SEP = ',';
const CSV_LINE_FEED = '\n';
const CSV_CARRIAGE_RETURN = '\r';
const UTF8_BOM = 0xfeff;
const DEC_RADIX = 10;
const ROUNDING_FACTOR = 100;
const MEGABYTE = 1e6;
const SIZE_DECIMALS = 1;
// Scryfall asks clients to space requests out a little.
const SCRYFALL_DELAY_MS = 120;
const FACE_JOINER = ' // ';
const IMAGE_JOINER = '\n';
const FACE_IMAGE_KEY = 'image_uris';
// Index positions, named so callers read intent instead of literals.
const NOT_FOUND = -1;
const FIRST_INDEX = 0;
// Each non-empty bulk-data line adds one printing to the scan count.
const RECORD_STEP = 1;
// Node's exit code for a failed run.
const EXIT_ERROR = 1;

// ---------------------------------------------------------------------------
// CSV parsing (RFC 4180: quoted fields, "" escapes, CRLF)
// ---------------------------------------------------------------------------
// Reads the quoted field that opens at `start` (index of the opening quote).
// Returns [field text, index just after the closing quote].
function readQuotedField(text, start) {
  let field = '';
  let pos = start + CHAR_STEP;
  while (pos < text.length) {
    if (text[pos] !== CSV_QUOTE) {
      field += text[pos];
      pos += CHAR_STEP;
    } else if (text[pos + CHAR_STEP] === CSV_QUOTE) {
      // A doubled quote is one literal quote.
      field += CSV_QUOTE;
      pos += CSV_ESCAPED_QUOTE.length;
    } else {
      // Closed: the field ends just after the closing quote.
      return [field, pos + CHAR_STEP];
    }
  }
  // Unterminated quote: the field runs to the end of input.
  return [field, pos];
}

function trimText(text) {
  return (text ?? '').trim();
}

// One row object per CSV row: header name -> trimmed cell value.
function rowObjects(rows) {
  const header = rows.shift().map((title) => trimText(title));
  const filled = rows.filter((cells) => cells.some((cell) => trimText(cell) !== ''));
  return filled.map((cells) => Object.fromEntries(header.map((title, index) => [title, trimText(cells[index])])));
}

// Splits CSV text into rows of raw fields, honoring quotes and CRLF.
function splitRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let pos = 0;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === CSV_QUOTE) {
      // Quoted field: readQuotedField consumes through the closing quote.
      const [quoted, afterQuote] = readQuotedField(text, pos);
      field += quoted;
      pos = afterQuote;
    } else {
      pos += CHAR_STEP;
      if (ch === CSV_FIELD_SEP) {
        row.push(field);
        field = '';
      } else if (ch === CSV_LINE_FEED) {
        row.push(field);
        field = '';
        rows.push(row);
        row = [];
      } else if (ch !== CSV_CARRIAGE_RETURN) {
        // \r is skipped; \n ends the row
        field += ch;
      }
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

// One ManaBox export -> row objects keyed by header name.
function parseCsv(input) {
  let text = input;
  // A UTF-8 BOM would otherwise end up in the first header name.
  if (input.charCodeAt(FIRST_INDEX) === UTF8_BOM) {
    text = input.slice(CHAR_STEP);
  }
  return rowObjects(splitRows(text));
}

// ---------------------------------------------------------------------------
// Merge collection rows by (Scryfall ID, Foil).
//
// Note: ManaBox reuses one Scryfall printing ID for the normal and the foil
// Version of a card, so foil must be part of the key. Duplicates with an
// Identical key (same printing bought twice) are combined: quantities sum
// And the best condition is kept.
//
// The CSVs' "Purchase price" column is deliberately ignored — the web UI
// Displays Scryfall's current market price instead (see buildCards).
// ---------------------------------------------------------------------------
// One merged collection entry; quantity starts at 0 and is summed by mergeRows.
function newEntry(row, id) {
  return {
    collector_number: row['Collector number'],
    condition: row.Condition || '',
    foil: row.Foil || NORMAL_FOIL,
    language: row.Language || DEFAULT_LANGUAGE,
    name: row.Name,
    quantity: 0,
    scryfall_id: id,
    set_code: row['Set code'],
    set_name: row['Set name'],
  };
}

// Merge a (duplicate) row into an entry: keep the best condition.
function mergeIntoEntry(entry, row) {
  const rank = (condition) => CONDITIONS_RANK.indexOf(condition);
  if (rank(row.Condition) > rank(entry.condition)) {
    entry.condition = row.Condition;
  }
  if ((row.Language || DEFAULT_LANGUAGE) !== entry.language) {
    console.warn(`  ! language mismatch for ${entry.name}, keeping ${entry.language}`);
  }
}

function mergeRows(rowsByFile) {
  const merged = new Map();
  for (const rows of rowsByFile) {
    for (const row of rows) {
      const id = row['Scryfall ID'];
      if (id) {
        const key = `${id}|${row.Foil || NORMAL_FOIL}`;
        const entry = merged.get(key) || newEntry(row, id);
        merged.set(key, entry);
        mergeIntoEntry(entry, row);
        entry.quantity += parseInt(row.Quantity, DEC_RADIX) || SINGLE_COPY;
      } else {
        console.warn(`  ! skipping row with no Scryfall ID: ${row.Name}`);
      }
    }
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Scryfall bulk data: download (cached) all_cards JSONL, keep only the cards
// Whose printing ID is in the collection.
// ---------------------------------------------------------------------------
async function fetchBuffer(url) {
  const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } });
  if (!res.ok) {
    throw new Error(`GET ${url} failed: ${res.status} ${res.statusText}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

// Download bulk-data info + the gzipped JSONL file into the cache dir.
async function downloadBulkFile() {
  const info = JSON.parse((await fetchBuffer(BULK_URL)).toString('utf8'));
  const uri = info.jsonl_download_uri || info.download_uri;
  let gzUri = uri;
  if (!gzUri.endsWith(GZ_SUFFIX)) {
    if (info.jsonl_download_uri) {
      gzUri = uri;
    } else {
      gzUri = `${uri}${GZ_SUFFIX}`;
    }
  }
  const gzPath = path.join(CACHE_DIR, `${BULK_TYPE}.jsonl.gz`);
  console.log(`Downloading ${gzUri} ...`);
  const buf = await fetchBuffer(gzUri);
  fs.writeFileSync(gzPath, buf);
  const metaPath = path.join(CACHE_DIR, `${BULK_TYPE}-meta.json`);
  fs.writeFileSync(metaPath, JSON.stringify({ ...info, downloadedAt: Date.now() }));
  const sizeMb = (buf.length / MEGABYTE).toFixed(SIZE_DECIMALS);
  console.log(`Cached ${sizeMb} MB in ${path.relative(ROOT, gzPath)}`);
  return gzPath;
}

function getBulkFile() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const metaPath = path.join(CACHE_DIR, `${BULK_TYPE}-meta.json`);
  const gzPath = path.join(CACHE_DIR, `${BULK_TYPE}.jsonl${GZ_SUFFIX}`);
  let meta = null;
  try {
    meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  } catch {
    /* No cache yet */
  }
  if (!FORCE_REFRESH && meta && fs.existsSync(gzPath) && Date.now() - meta.downloadedAt < CACHE_MAX_AGE_MS) {
    console.log(`Using cached Scryfall ${BULK_TYPE} data (updated ${meta.updated_at})`);
    return gzPath;
  }
  return downloadBulkFile();
}

// Splits text at its first newline: [line, rest], or [null, text] when none.
function splitFirstLine(text) {
  const nl = text.indexOf(CSV_LINE_FEED);
  if (nl === NOT_FOUND) {
    return [null, text];
  }
  return [text.slice(FIRST_INDEX, nl), text.slice(nl + CHAR_STEP)];
}

// Yield complete decoded text lines from a gzipped stream.
async function* readLines(gunzip) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  for await (const chunk of gunzip) {
    pending += decoder.write(chunk);
    let [line, rest] = splitFirstLine(pending);
    while (line !== null) {
      yield line;
      [line, rest] = splitFirstLine(rest);
    }
    pending = rest;
  }
  pending += decoder.end();
  if (pending) {
    yield pending;
  }
}

async function pickCardsFromBulk(gzPath, wantedIds) {
  // First "id" in each card line is the printing id
  const idRe = /"id":"(?<id>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/u;
  const found = new Map();
  const input = fs.createReadStream(gzPath);
  const gunzip = zlib.createGunzip();
  input.pipe(gunzip);
  let scanned = 0;
  for await (const line of readLines(gunzip)) {
    if (line) {
      scanned += RECORD_STEP;
      const match = idRe.exec(line);
      if (match && wantedIds.has(match.groups.id)) {
        const card = JSON.parse(line);
        if (wantedIds.has(card.id)) {
          found.set(card.id, card);
        }
        if (found.size === wantedIds.size) {
          break;
        }
      }
    }
  }
  gunzip.destroy();
  console.log(
    `Scanned ${scanned.toLocaleString()} bulk card records, matched ${found.size}/${wantedIds.size} collection IDs`,
  );
  return found;
}

// Fallback for any ID missing from the bulk file (e.g. brand-new printing).
async function fetchOneMissingCard(id) {
  try {
    const res = await fetch(`https://api.scryfall.com/cards/${id}`, { headers: { 'User-Agent': USER_AGENT } });
    if (res.ok) {
      return res.json();
    }
    console.warn(`  ! Scryfall ${res.status} for printing id ${id}`);
  } catch (error) {
    console.warn(`  ! fetch failed for printing id ${id}: ${error.message}`);
  }
  return null;
}

async function fetchMissingCards(ids) {
  const found = new Map();
  for (const id of ids) {
    const card = await fetchOneMissingCard(id);
    if (card) {
      found.set(id, card);
    }
    // Stay under Scryfall rate limits
    await new Promise((resolve) => {
      setTimeout(resolve, SCRYFALL_DELAY_MS);
    });
  }
  return found;
}

// ---------------------------------------------------------------------------
// Join + shape the final records (only fields the web UI needs)
// ---------------------------------------------------------------------------
// The UI shows Scryfall's grid-size images: the ~215x300 webp sized for
// card grids. Scryfall's API offers no grid/webp entry in image_uris, so
// the CDN's "small" (or fallback "normal") jpg URL is rewritten in place.
const SMALL_IMAGE_PATH = /\/(?:small|normal)\//u;
const JPG_EXTENSION = /\.jpg(?=\?|$)/u;
function gridImage(url) {
  return url.replace(SMALL_IMAGE_PATH, '/grid/').replace(JPG_EXTENSION, '.webp');
}

// Double-faced cards (transform, modal, split) have null top-level
// oracle_text/image_uris — those live on card_faces instead.
function cardFaceValue(card, key, joiner = FACE_JOINER) {
  if (!card.card_faces) {
    return null;
  }
  const parts = card.card_faces
    .map((face) => {
      if (key !== FACE_IMAGE_KEY) {
        return face[key];
      }
      const faceImage = face.image_uris && (face.image_uris.small || face.image_uris.normal);
      return faceImage && gridImage(faceImage);
    })
    .filter(Boolean);
  if (parts.length) {
    return parts.join(joiner);
  }
  return null;
}

// The image the UI shows: the printing's own, else the faces' joined.
function cardImage(card) {
  const singleFace = card.image_uris && (card.image_uris.small || card.image_uris.normal);
  if (singleFace) {
    return gridImage(singleFace);
  }
  return cardFaceValue(card, FACE_IMAGE_KEY, IMAGE_JOINER);
}

// Scryfall's current market price, choosing the USD figure that matches the
// Foil variant owned (usd / usd_foil / usd_etched). null = no price listed.
function scryfallPrice(card, foil) {
  const prices = card.prices || {};
  let raw = prices.usd;
  if (foil === 'etched') {
    raw = prices.usd_etched ?? prices.usd;
  } else if (foil === 'foil') {
    raw = prices.usd_foil ?? prices.usd;
  }
  // Undefined prices fall through to the NaN check below
  if (raw === null || raw === '') {
    return null;
  }
  const num = parseFloat(raw);
  if (Number.isNaN(num)) {
    return null;
  }
  return Math.round(num * ROUNDING_FACTOR) / ROUNDING_FACTOR;
}

// One output record: Scryfall fields first, then collection-only fields.
function cardRecord(card, entry) {
  return {
    cmc: card.cmc ?? FIRST_INDEX,
    collector_number: card.collector_number,
    color_identity: card.color_identity ?? [],
    colors: card.colors ?? [],
    condition: entry.condition,
    flavor_text: card.flavor_text || cardFaceValue(card, 'flavor_text') || '',
    foil: entry.foil,
    id: card.id,
    image: cardImage(card),
    language: entry.language,
    mana_cost: card.mana_cost ?? '',
    name: card.name,
    // Split / merged card faces, if any
    names: card.names,
    oracle_text: card.oracle_text || cardFaceValue(card, 'oracle_text') || '',
    // Current Scryfall market price (USD); the CSV's purchase price is ignored
    price: scryfallPrice(card, entry.foil),
    quantity: entry.quantity,
    // Scryfall's rarity (source of truth)
    rarity: card.rarity,
    scryfall_url: card.scryfall_uri,
    set_code: card.set,
    set_name: card.set_name,
    type_line: card.type_line,
  };
}

function compareCards(left, right) {
  return (
    left.name.localeCompare(right.name) ||
    left.set_code.localeCompare(right.set_code) ||
    String(left.collector_number).localeCompare(String(right.collector_number))
  );
}

function buildCards(merged, scryfall) {
  const cards = [];
  const missing = [];
  for (const entry of merged.values()) {
    const card = scryfall.get(entry.scryfall_id);
    if (card) {
      cards.push(cardRecord(card, entry));
    } else {
      missing.push(entry);
    }
  }
  cards.sort(compareCards);
  return { cards, missing };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
function readCollectionRows() {
  return CSV_FILES.map((file) => {
    const csvPath = path.join(ROOT, file);
    if (!fs.existsSync(csvPath)) {
      console.error(`Missing input CSV: ${file}`);
      process.exit(EXIT_ERROR);
    }
    const rows = parseCsv(fs.readFileSync(csvPath, 'utf8'));
    console.log(`${file}: ${rows.length} rows`);
    return rows;
  });
}

function writeDataFile(cards) {
  fs.mkdirSync(path.dirname(OUT_JS), { recursive: true });
  const body = `[\n${cards.map((card) => JSON.stringify(card)).join(',\n')}\n]`;
  fs.writeFileSync(
    OUT_JS,
    `// Generated by scripts/build-cards.cjs — do not edit.\n` +
      `// Regenerate with: node scripts/build-cards.cjs\n` +
      `window.CARDS = ${body};\n`,
  );
}

function reportUnresolved(missing) {
  if (!missing.length) {
    return;
  }
  console.warn(`WARNING: ${missing.length} row(s) could not be resolved on Scryfall and were dropped:`);
  for (const entry of missing) {
    console.warn(`  - ${entry.name} [${entry.set_code} ${entry.collector_number}] id=${entry.scryfall_id}`);
  }
}

// Total copies held: quantities were summed across duplicate rows when merging.
function copyCount(cards) {
  let total = 0;
  for (const card of cards) {
    total += card.quantity;
  }
  return total;
}

async function main() {
  const merged = mergeRows(readCollectionRows());
  console.log(`Merged to ${merged.size} unique printings (summed quantities across duplicate rows)`);

  const wantedIds = new Set([...merged.values()].map((entry) => entry.scryfall_id));
  const scryfall = await pickCardsFromBulk(await getBulkFile(), wantedIds);
  const stillMissing = [...wantedIds].filter((id) => !scryfall.has(id));
  if (stillMissing.length) {
    console.log(`Looking up ${stillMissing.length} ID(s) missing from bulk data via Scryfall API...`);
    for (const [id, card] of await fetchMissingCards(stillMissing)) {
      scryfall.set(id, card);
    }
  }

  const { cards, missing } = buildCards(merged, scryfall);
  reportUnresolved(missing);
  writeDataFile(cards);

  console.log(`Wrote ${cards.length} cards (${copyCount(cards)} copies) -> ${path.relative(ROOT, OUT_JS)}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(EXIT_ERROR);
});
