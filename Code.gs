/**
 * RSC Draft Board – public web app
 * Reads the Draft Board Analyzer sheet (hidden data tabs) and serves it to a
 * browser page. All views and Trade Check run in the visitor's browser, so no
 * visitor affects anyone else.
 *
 * Deploy: Deploy > New deployment > Web app
 *         Execute as: Me    Who has access: Anyone
 */

// ---- Settings -------------------------------------------------------------

// Draft Board Analyzer spreadsheet. Change only if you point the app at a new file.
const SHEET_ID = 'YOUR_SHEET_ID';

// Tab names in that spreadsheet (hidden data tabs).
const TAB_PICKS = 'Picks Data';     // A:H  Tier, Round, Pick #, Pick in round, Origin, Owner, Franchise, Keeper
const TAB_TIERS = 'Tier Settings';  // A:E  Tier, Teams, Rounds, # of Picks, Rank
const TAB_GMS   = 'Totals Calc';    // A #, B GM's Tier, C GM ... O Franchise

// Tier colors (match the Contracts "Tiers" tab). Unknown tiers show gray.
const TIER_COLORS = {
  'Legend':     '#cccccc',
  'Premier':    '#d600d6',
  'Master':     '#8e7cc3',
  'Elite':      '#6fa8dc',
  'Veteran':    '#33ffda',
  'Rival':      '#93c47d',
  'Challenger': '#ffd966',
  'Prospect':   '#f6b26b',
  'Contender':  '#e06666',
  'Amateur':    '#f3a9a9'
};

const FRESH_SECONDS  = 60;     // how long visitors share one read of the sheet
const BACKUP_SECONDS = 21000;  // ~6 h (cache max): last good copy, served if a read fails
const MIN_FORCE_AGE  = 15;     // Refresh button cannot re-read more often than this (seconds)
const CACHE_KEY      = 'dba_v1';
const CHUNK_SIZE     = 30000;  // cache values are limited to 100 KB each (room for non-ASCII names)

// ---- Web app entry --------------------------------------------------------

function doGet(e) {
  if (e && e.parameter && e.parameter.action === 'data') {
    return ContentService.createTextOutput(getData(e.parameter.force === '1'))
      .setMimeType(ContentService.MimeType.JSON);
  }
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('RSC Draft Board Analyzer')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/**
 * Called from the page. Returns the data as a JSON string.
 * force = true is the Refresh button: re-reads the sheet unless the cached copy
 * is younger than MIN_FORCE_AGE seconds.
 */
function getData(force) {
  const cache = CacheService.getScriptCache();
  const now = Date.now();

  const usable = function (json) {
    if (!json) return false;
    if (!force) return true;
    try { return (now - JSON.parse(json).builtAt) / 1000 < MIN_FORCE_AGE; } catch (e) { return false; }
  };

  let json = readCache_(cache, CACHE_KEY);
  if (usable(json)) return json;

  const lock = LockService.getScriptLock();
  const locked = lock.tryLock(15000);
  try {
    // Another visitor may have refreshed while we waited for the lock.
    json = readCache_(cache, CACHE_KEY);
    if (usable(json)) return json;

    json = JSON.stringify(build_());
    writeCache_(cache, CACHE_KEY, json, FRESH_SECONDS);
    writeCache_(cache, CACHE_KEY + '_bak', json, BACKUP_SECONDS, 'b');
    return json;
  } catch (err) {
    const bak = readCache_(cache, CACHE_KEY + '_bak');
    if (bak) {
      const data = JSON.parse(bak);
      data.stale = true;
      data.error = String(err && err.message || err);
      return JSON.stringify(data);
    }
    throw err;
  } finally {
    if (locked) lock.releaseLock();
  }
}

// ---- Read the sheet -------------------------------------------------------

function build_() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const tab = function (name) {
    const sh = ss.getSheetByName(name);
    if (!sh) throw new Error('Tab "' + name + '" not found');
    return sh;
  };

  // Picks
  const pSh = tab(TAB_PICKS);
  const head = String(pSh.getRange('A1').getDisplayValue());
  if (head.charAt(0) === '#' || head === 'Loading...' || head === '') {
    throw new Error('Picks Data is not loaded (A1 = "' + head + '")');
  }
  const last = Math.max(pSh.getLastRow(), 2);
  const raw = pSh.getRange(2, 1, last - 1, 8).getDisplayValues();
  let errorCells = 0;
  const picks = [];
  raw.forEach(function (r) {
    r.forEach(function (c) { if (isErr_(c)) errorCells++; });
    const tier = r[0].trim();
    if (!tier) return;
    picks.push([
      tier,
      num_(r[1]),        // round
      num_(r[2]),        // pick #
      num_(r[3]),        // pick in round
      r[4].trim(),       // original owner
      r[5].trim(),       // current owner
      r[6].trim(),       // franchise
      r[7].trim()        // keeper player ('' = not a keeper)
    ]);
  });

  // Tier settings (highest tier first)
  const tRaw = tab(TAB_TIERS).getRange('A2:E21').getDisplayValues();
  const tiers = [];
  tRaw.forEach(function (r) {
    const name = r[0].trim();
    if (!name) return;
    tiers.push([name, num_(r[1]), num_(r[2]), num_(r[3]), num_(r[4])]);
  });

  // GM info: rank, GM's Tier, franchise (rule lives in the sheet)
  const gSh = tab(TAB_GMS);
  const gLast = Math.max(gSh.getLastRow(), 2);
  const gRaw = gSh.getRange(2, 1, gLast - 1, 15).getDisplayValues();
  const gms = [];
  gRaw.forEach(function (r) {
    const gm = r[2].trim();
    if (!gm) return;
    gms.push([gm, num_(r[0]), r[1].trim(), r[14].trim()]);
  });

  return {
    v: 1,
    builtAt: Date.now(),
    tiers: tiers,
    gms: gms,
    picks: picks,
    colors: TIER_COLORS,
    errorCells: errorCells
  };
}

function num_(s) {
  const t = String(s).trim();
  if (t === '') return '';
  const n = Number(t);
  return isNaN(n) ? t : n;
}

function isErr_(s) {
  return /^#(REF!|N\/A|VALUE!|ERROR!|NAME\?|DIV\/0!|NUM!|NULL!)/.test(String(s));
}

// ---- Cache helpers (chunked, values over 100 KB are split) ----------------

// Each write uses a new id, and the pointer key is written last, so a reader
// never mixes chunks from two different reads.
function readCache_(cache, key) {
  const ptr = cache.get(key + '_ptr');          // "id:chunkCount"
  if (!ptr) return null;
  const bits = ptr.split(':');
  const keys = [];
  for (let i = 0; i < Number(bits[1]); i++) keys.push(key + '_' + bits[0] + '_' + i);
  const parts = cache.getAll(keys);
  let out = '';
  for (let i = 0; i < keys.length; i++) {
    if (parts[keys[i]] == null) return null;
    out += parts[keys[i]];
  }
  return out;
}

function writeCache_(cache, key, json, seconds, fixedId) {
  const id = fixedId || Utilities.getUuid().slice(0, 8);
  const obj = {};
  let n = 0;
  for (let i = 0; i < json.length; i += CHUNK_SIZE) {
    obj[key + '_' + id + '_' + n] = json.substring(i, i + CHUNK_SIZE);
    n++;
  }
  cache.putAll(obj, Math.min(seconds + 60, 21600)); // chunks outlive the pointer
  cache.put(key + '_ptr', id + ':' + n, seconds);
}

// ---- Run once from the editor to authorize and check the read -------------

function testRead() {
  const d = build_();
  Logger.log('Tiers: %s, GMs: %s, Picks: %s, Error cells: %s',
    d.tiers.length, d.gms.length, d.picks.length, d.errorCells);
  Logger.log('JSON size: %s KB', Math.round(JSON.stringify(d).length / 1024));
}
