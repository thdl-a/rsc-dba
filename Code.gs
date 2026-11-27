/**
 * RSC Draft Board – data endpoint for https://dba.rscna.workers.dev
 * Reads the Draft Board Analyzer sheet (hidden data tabs) and returns JSON to the
 * Cloudflare Worker, which handles Discord sign-in and serves the page. All views and
 * Trade Check run in the visitor's browser. The one write is the Trade Board: GMs post
 * LTF / LTA / LTU / LTD entries, saved to the Trade Board tab (see savePost_).
 *
 * URLs (append to the /exec URL):
 *   ?action=season                   public: {season} only (used by Lineups & Tryouts)
 *   ?action=data&key=GAS_SECRET      all data (add &force=1 for the Refresh button)
 *   POST ?key=GAS_SECRET             Trade Board save (JSON body, see savePost_)
 *   anything else without the key    {error:'unauthorized'}
 *
 * Deploy: Deploy > New deployment > Web app
 *         Execute as: Me    Who has access: Anyone
 * Worker key: Project Settings > Script Properties > GAS_SECRET (same value as the
 *             Worker's GAS_SECRET secret; never put it in this file).
 */

// ---- Settings -------------------------------------------------------------

// Draft Board Analyzer spreadsheet: Project Settings > Script Properties > SHEET_ID
// (the ID is the part of the sheet's link between /d/ and /edit). It is not kept in this
// file, so the real ID never goes to GitHub and this file can be pasted as is.
function sheetId_() {
  const id = PropertiesService.getScriptProperties().getProperty('SHEET_ID');
  if (!id) throw new Error('Script Property SHEET_ID is not set (Project Settings > Script Properties).');
  return id.trim();
}

// Tab names in that spreadsheet (hidden data tabs).
const TAB_PICKS = 'Picks Data';     // A:H  Tier, Round, Pick #, Pick in round, Origin, Owner, Franchise, Keeper
const TAB_TIERS = 'Tier Settings';  // A:E  Tier, Teams, Rounds, # of Picks, Rank
const TAB_GMS   = 'Totals Calc';    // A #, B GM's Tier, C GM ... O Franchise
const TAB_IMPORT = 'Import';        // B3 (optional) overrides the season label shown in the page header
const TAB_BLOCK  = 'Trade Board';   // postings: GM, Type, Tier, Round, Pick #, To round, To pick (a tab still named 'Trade Block' also works)
const BLOCK_RANGE = 'A4:G303';      // posting rows on the Trade Board tab
const BLOCK_TYPES = ['LTF', 'LTA', 'LTU', 'LTD']; // trade for / away / up / down
const BLOCK_BY_COL = 8;             // column H: Discord username of whoever posted the row (0 = don't record)
// Admin PIN for Clear: Apps Script > Project Settings > Script Properties > ADMIN_PIN (never in this file).
const PIN_MAX_TRIES = 5, PIN_LOCK_SECONDS = 600;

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

const FRESH_SECONDS  = 180;    // how long visitors share one read of the sheet
const WARM_AGE       = 110;    // warmCache trigger rebuilds once the cached copy is this old (seconds)
const BACKUP_SECONDS = 21000;  // ~6 h (cache max): last good copy, served if a read fails
const MIN_FORCE_AGE  = 15;     // Refresh button cannot re-read more often than this (seconds)
const CACHE_KEY      = 'dba_v1';
const CHUNK_SIZE     = 30000;  // cache values are limited to 100 KB each (room for non-ASCII names)

// ---- Web app entry --------------------------------------------------------
// The old page served at the /exec link is retired: the site lives on the Worker.

function doGet(e) {
  const p = (e && e.parameter) || {};
  let out;
  try {
    if (p.action === 'season') out = JSON.stringify({ season: getSeason_() });   // public
    else if (!authorized_(p.key)) out = JSON.stringify({ error: 'unauthorized' });
    else if (p.action === 'data') out = getData(p.force === '1');
    else out = JSON.stringify({ ok: true, msg: 'RSC Draft Board data endpoint' });
  } catch (err) {
    out = JSON.stringify({ error: 'server', message: String(err && err.message || err) });
  }
  return json_(out);
}

function blockSheet_(ss) { return ss.getSheetByName(TAB_BLOCK) || ss.getSheetByName('Trade Block'); }

// Trade Board saves arrive here from the Worker (POST ?key=..., JSON body).
function doPost(e) {
  const p = (e && e.parameter) || {};
  if (!authorized_(p.key)) return json_(JSON.stringify({ error: 'unauthorized' }));
  let body = {};
  try { body = JSON.parse(e.postData.contents); } catch (x) {}
  return json_(savePost_(body));
}

function json_(text) {
  return ContentService.createTextOutput(text).setMimeType(ContentService.MimeType.JSON);
}

// The Worker sends the shared key (Script Property GAS_SECRET). No property set = nobody gets in.
function authorized_(key) {
  const want = PropertiesService.getScriptProperties().getProperty('GAS_SECRET');
  return !!want && !!key && sameText_(String(key), want);
}

function sameText_(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// Season label only (public). Uses the cached data when there is some; otherwise reads it.
function getSeason_() {
  const cache = CacheService.getScriptCache();
  const json = readCache_(cache, CACHE_KEY);   // fresh copy only: the backup copy can be hours old
  if (json) { try { return String(JSON.parse(json).season || ''); } catch (e) {} }
  const hit = cache.get('dba_season');
  if (hit !== null) return hit;
  const season = readSeason_(SpreadsheetApp.openById(sheetId_()));
  cache.put('dba_season', season, 600);
  return season;
}

/**
 * Trade Board save. Body:
 *   {action:'add'|'del', gm, type:'LTF'|'LTA'|'LTU'|'LTD', tier, round, pick, toRound, toPick, postedBy}
 *     adds or removes ONE row, so a GM and their helpers never overwrite each other.
 *     postedBy = Discord username added by the Worker; saved in column BLOCK_BY_COL.
 *     pick / toPick = overall pick # ('' = any); toRound '' = same round (LTU / LTD only).
 *   {action:'clear', gm ('' = all GMs), pin}   admin only, needs the ADMIN_PIN script property.
 * Returns fresh data (same JSON as getData) or {postError: '...'}.
 */
function savePost_(b) {
  const fail = function (msg) { return JSON.stringify({ postError: msg }); };
  const opt = function (v) { return (v === '' || v == null) ? '' : Number(v); };
  const action = b.action;
  const gm = String(b.gm || '').trim();
  if (action !== 'add' && action !== 'del' && action !== 'clear') return fail('Unknown action.');

  if (action === 'clear') {
    const cache = CacheService.getScriptCache();
    const tries = Number(cache.get('pin_fail') || 0);
    if (tries >= PIN_MAX_TRIES) return fail('Too many wrong PINs. Try again in 10 minutes.');
    const pin = PropertiesService.getScriptProperties().getProperty('ADMIN_PIN');
    if (!pin) return fail('Admin PIN is not set up (Script Properties > ADMIN_PIN).');
    if (String(b.pin || '') !== String(pin)) {
      cache.put('pin_fail', String(tries + 1), PIN_LOCK_SECONDS);
      return fail('Wrong PIN.');
    }
    cache.remove('pin_fail');
  }

  const type = String(b.type || '');
  const tier = String(b.tier || '').trim();
  const round = Number(b.round);
  const pick = opt(b.pick), toRound = opt(b.toRound), toPick = opt(b.toPick);
  if (action !== 'clear') {
    if (BLOCK_TYPES.indexOf(type) < 0) return fail('Unknown type.');
    if (!gm || !tier || !round) return fail('GM, tier and round are required.');
    if ([pick, toRound, toPick].some(function (v) { return v !== '' && !(v >= 1); })) return fail('Invalid number.');
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return fail('Busy, try again in a moment.');
  try {
    const ss = SpreadsheetApp.openById(sheetId_());
    const bSh = blockSheet_(ss);
    if (!bSh) return fail('Trade Board tab not found.');
    const rng = bSh.getRange(BLOCK_RANGE);
    const rows = rng.getDisplayValues();
    const width = Math.max(7, BLOCK_BY_COL);   // clearing a row also clears its Posted by cell
    const rowAt = function (i) { return bSh.getRange(rng.getRow() + i, rng.getColumn(), 1, width); };

    if (action === 'clear') {
      rows.forEach(function (r, i) { if (r[0].trim() && (!gm || r[0].trim() === gm)) rowAt(i).clearContent(); });
    } else {
      const want = [gm, type, tier, round, pick, toRound, toPick].map(String);
      const same = function (r) {
        return r.every(function (c, j) { return j > 6 || String(c).trim() === want[j]; });
      };
      if (action === 'del') {
        rows.forEach(function (r, i) { if (same(r.slice(0, 7))) rowAt(i).clearContent(); });
      } else {
        const pSh = ss.getSheetByName(TAB_PICKS);
        const p = pSh.getRange(2, 1, Math.max(pSh.getLastRow(), 2) - 1, 8).getDisplayValues();
        if (!p.some(function (r) { return r[5].trim() === gm; })) return fail('Unknown GM: ' + gm);
        const t = ss.getSheetByName(TAB_TIERS).getRange('A2:C21').getDisplayValues()
          .filter(function (r) { return r[0].trim() === tier; })[0];
        if (!t) return fail('Unknown tier: ' + tier);
        const rounds = Number(t[2]);
        if (!(round <= rounds) || (toRound !== '' && !(toRound <= rounds))) return fail(tier + ' has ' + rounds + ' rounds.');
        // Types that give a pick (LTA, LTU, LTD): the GM must own a tradable pick there.
        if (type !== 'LTF' && !p.some(function (r) {
          return r[0].trim() === tier && Number(r[1]) === round && r[5].trim() === gm && !r[7].trim() &&
            (pick === '' || Number(r[2]) === pick);
        })) return fail(gm + ' does not own a tradable ' + tier + ' round ' + round + (pick === '' ? '' : ' (' + pick + ')') + ' pick.');
        if (!rows.some(function (r) { return same(r.slice(0, 7)); })) {
          const free = rows.findIndex(function (r) { return !r.join('').trim(); });
          if (free < 0) return fail('Trade Board is full (300 rows).');
          const row = [gm, type, tier, round, pick, toRound, toPick];
          while (row.length < width) row.push('');
          if (BLOCK_BY_COL) row[BLOCK_BY_COL - 1] = String(b.postedBy || '').slice(0, 100);
          rowAt(free).setValues([row]);
        }
      }
    }
    SpreadsheetApp.flush();
    CacheService.getScriptCache().remove(CACHE_KEY + '_ptr'); // next read rebuilds with the change
  } finally {
    lock.releaseLock();
  }
  return getData(false);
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

// ---- Keep the cache warm (time-driven trigger) ---------------------------

/**
 * Runs every minute from a trigger. Rebuilds the cached data only when it is
 * WARM_AGE seconds old or missing, so visitors almost never wait for a sheet read.
 */
function warmCache() {
  const cache = CacheService.getScriptCache();
  const json = readCache_(cache, CACHE_KEY);
  if (json) {
    try { if ((Date.now() - JSON.parse(json).builtAt) / 1000 < WARM_AGE) return; } catch (e) {}
  }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return; // a visitor or save is already rebuilding
  try {
    const fresh = JSON.stringify(build_());
    writeCache_(cache, CACHE_KEY, fresh, FRESH_SECONDS);
    writeCache_(cache, CACHE_KEY + '_bak', fresh, BACKUP_SECONDS, 'b');
  } catch (err) {
    console.warn('warmCache: ' + (err && err.message || err)); // visitors fall back to the backup copy
  } finally {
    lock.releaseLock();
  }
}

/** Run once from the editor: creates the every-minute warmCache trigger (replaces any old one). */
function setupWarmTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'warmCache') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('warmCache').timeBased().everyMinutes(1).create();
  warmCache();
}

// ---- Read the sheet -------------------------------------------------------

function build_() {
  const ss = SpreadsheetApp.openById(sheetId_());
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

  const season = readSeason_(ss);

  // Trade Board postings: [GM, type, tier, round, pick, toRound, toPick] ('' = any / same)
  const posts = [];
  try {
    const bSh = blockSheet_(ss);
    if (bSh) bSh.getRange(BLOCK_RANGE).getDisplayValues().forEach(function (r) {
      const g = r[0].trim(), ty = r[1].trim(), t = r[2].trim(), rd = num_(r[3]);
      if (g && BLOCK_TYPES.indexOf(ty) >= 0 && t && rd !== '') posts.push([g, ty, t, rd, num_(r[4]), num_(r[5]), num_(r[6])]);
    });
  } catch (e) { /* optional; never break the data read */ }

  return {
    v: 1,
    builtAt: Date.now(),
    season: season,
    tiers: tiers,
    gms: gms,
    picks: picks,
    colors: TIER_COLORS,
    errorCells: errorCells,
    posts: posts
  };
}

// Season label: Import!B3 if filled (manual override), otherwise the "S##" found
// in the draft layout file's name (the file linked in Import!B1).
function readSeason_(ss) {
  let season = '';
  try {
    const iSh = ss.getSheetByName(TAB_IMPORT);
    if (iSh) season = String(iSh.getRange('B3').getDisplayValue()).trim();
    if (!season && iSh) {
      const link = String(iSh.getRange('B1').getDisplayValue()).trim();
      const m = SpreadsheetApp.openByUrl(link).getName().match(/\bS\d+\b/i);
      if (m) season = m[0].toUpperCase();
    }
  } catch (e) { /* season is optional; never break the data read */ }
  return season;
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
  Logger.log('Season: %s', d.season || '(none)');
  Logger.log('Sheet: %s', SpreadsheetApp.openById(sheetId_()).getName());
  Logger.log('Worker key set: %s', PropertiesService.getScriptProperties().getProperty('GAS_SECRET') ? 'yes' : 'NO (add GAS_SECRET in Script Properties)');
}
