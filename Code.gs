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
 *   POST ?key=GAS_SECRET             Trade Board save / who may post (JSON body, see savePost_, resolveWho_)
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
const BLOCK_FIRST_ROW = 4;          // first posting row on the Trade Board tab (rows 1-3 are headings)
const BLOCK_MAX_ROWS = 1000;        // posting rows (the tab grows to fit, see blockRange_)
const MAX_PASTE = 200;              // most entries in one paste
const TAB_ROLES = 'Franchise Roles'; // Franchise | Role ID  (Discord role of each franchise; made by setupTabs)
const TAB_NOTES = 'Trade Notes';     // GM | Notes | Updated by | Updated at  (made automatically)
const NOTES_MAX = 300;             // characters per GM
const AGM_ROLE_ID = '400098106307248129';  // Discord role "Assistant GM" (not a secret)
// Contracts sheet (the link in Import!B2): tabs used to link a Discord account to a GM
const TAB_MMS = 'MMS', TAB_CONTRACTS = 'Contracts', TAB_FRANCHISES = 'Franchises';
const ADMIN_ROLE_ID = '400096325678530580';  // Discord role "Admin" (not a secret): may post for any GM
const TEST_TAG = 'TEST';            // Test rows are marked with this at the start of "Posted by"
const BLOCK_TYPES = ['LTF', 'LTA', 'LTU', 'LTD']; // trade for / away / up / down
const BLOCK_BY_COL = 8;             // column H: Discord username of whoever posted the row (0 = don't record)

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

const FRESH_SECONDS  = 420;    // how long visitors share one read of the sheet (outlives the 5-minute trigger)
const WARM_AGE       = 240;    // warmCache trigger rebuilds once the cached copy is this old (seconds): every run, unless a Refresh just rebuilt it
const BACKUP_SECONDS = 21000;  // ~6 h (cache max): last good copy, served if a read fails
const MIN_FORCE_AGE  = 15;     // Refresh button cannot re-read more often than this (seconds)
const CRON_WARM_AGE  = 50;     // ?action=warm (the Worker's cron, every minute while someone is online) re-reads a copy older than this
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
    else if (p.action === 'warm') out = JSON.stringify(warmNow_());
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
  if (body.action === 'who') return json_(JSON.stringify({ who: resolveWho_(body.discordId, body.roles) }));
  if (['maint', 'adminstate', 'maintset', 'backupnow', 'restore', 'prunerun', 'sheetsset'].indexOf(body.action) >= 0) {
    try { return json_(maintAction_(body)); }
    catch (x) {
      const adm = Array.isArray(body.roles) && body.roles.map(String).indexOf(ADMIN_ROLE_ID) >= 0;   // detail only for Admins
      return json_(JSON.stringify({ postError: 'Could not read or write the sheet right now' + (adm ? ' (' + String(x && x.message || x).slice(0, 200) + ')' : '') + '.' }));
    }
  }
  if (['agmlist', 'agmadd', 'agmdel'].indexOf(body.action) >= 0) {
    try { return json_(agmAction_(body)); }
    catch (x) { return json_(JSON.stringify({ postError: 'Could not read or write the sheet right now.' })); }
  }
  if (body.action === 'mentions') {
    try { return json_(JSON.stringify({ mentions: mentionsFor_(body.ids) })); }
    catch (x) { return json_(JSON.stringify({ postError: 'Could not read the contracts sheet right now.' })); }
  }
  return json_(savePost_(body));
}
// Discord mentions for the Trade Check summary: {action:'mentions', ids:[RSC ID, ...]} -> {mentions:{rscId: discordId}}.
// The Discord ids stay on the server (contracts sheet, MMS tab) and only go to the page when someone copies a
// summary; they are never part of the cached board data.
function mentionsFor_(ids) {
  const want = {};
  (Array.isArray(ids) ? ids : []).slice(0, 60).forEach(function (x) { const k = String(x || '').trim(); if (k) want[k] = true; });
  const out = {};
  const ss = contractsBook_();
  const s = ss.getSheetByName(TAB_MMS);
  if (!s) throw new Error('The contracts sheet has no "' + TAB_MMS + '" tab.');
  if (s.getLastRow() >= 2) s.getRange(2, 1, s.getLastRow() - 1, 3).getDisplayValues().forEach(function (r) {
    const k = String(r[0]).trim(), d = String(r[2]).trim();
    if (want[k] && /^\d{15,25}$/.test(d)) out[k] = d;
  });
  return out;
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
 * Trade Board writes. Body (the Worker adds discordId, roles and postedBy; never the browser):
 *   {action:'agmlist'|'agmadd'|'agmdel', agmId, franchise}   Admin only: the Manual AGMs list (see agmAction_)
 *   {action:'who'}                          who the signed-in person may post for (see resolveWho_)
 *   {action:'add'|'del', gm, type:'LTF'|'LTA'|'LTU'|'LTD', tier, round, pick, toRound, toPick}
 *     adds or removes ONE row, so a GM and their helpers never overwrite each other.
 *     pick / toPick = overall pick # ('' = any); toRound '' = same round (LTU / LTD only).
 *   {action:'paste', gm, entries:[{type,tier,round,pick,toRound,toPick}], notesAdd}
 *     REPLACES all of that GM's rows with the entries (checked again here) in one write, and
 *     appends notesAdd to that GM's Notes. No entries = Notes only, the rows are left alone.
 *   The Admin role may add / del / paste / edit Notes for ANY GM (demo period); pick ownership is still checked for that GM.
 *   {action:'notes', gm, text}              replaces the GM's Notes (the Admin role may edit any GM's)
 *   {action:'clear', gm ('' = all GMs)}     Admin role only. Removes the rows and the Notes.
 * add / del / paste / notes only work for the GM that resolveWho_ finds for that Discord account.
 * Returns fresh data (same JSON as getData) or {postError: '...'}.
 */
function savePost_(b) {
  const fail = function (msg) { return JSON.stringify({ postError: msg }); };
  const action = b.action;
  const gm = String(b.gm || '').trim();
  if (['add', 'del', 'clear', 'paste', 'notes'].indexOf(action) < 0) return fail('Unknown action.');
  if (maintState_().on) return fail(MAINT_MSG);

  // Who may do this: the Admin role may do everything for any GM (demo period, Clear included); everyone else
  // posts for the GM (or Assistant GM) of that GM only. The Discord id and roles come from the Worker.
  const who = resolveWho_(b.discordId, b.roles);
  if (action === 'clear') {
    if (!who.admin) return fail('Clearing the Trade Board is for Admins only.');
  } else if (!who.admin) {
    if (!who.canPost) return fail(who.why);
    if (gm !== who.gm) return fail('You can only post for ' + who.gm + '.');
  }
  if (action === 'paste') return pasteTrades_(b, gm, fail);
  if (action === 'notes') return saveNotes_(b, gm, fail);

  if (action !== 'clear') {
    if (!gm) return fail('GM, tier and round are required.');
    if (BLOCK_TYPES.indexOf(String(b.type || '')) < 0) return fail('Unknown type.');
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return fail('Busy, try again in a moment.');
  try {
    const ss = SpreadsheetApp.openById(sheetId_());
    const bSh = blockSheet_(ss);
    if (!bSh) return fail('Trade Board tab not found (it can be named "Trade Board" or "Trade Block").');
    const rng = blockRange_(bSh, true);
    const rows = rng.getDisplayValues();
    const width = rng.getNumColumns();
    const rowAt = function (i) { return bSh.getRange(rng.getRow() + i, rng.getColumn(), 1, width); };

    if (action === 'clear') {
      takeBackup_(ss, 'Before Clear (' + (gm || 'everyone') + ')', String(b.postedBy || '').slice(0, 100));
      rows.forEach(function (r, i) { if (r[0].trim() && (!gm || r[0].trim() === gm)) rowAt(i).clearContent(); });
      clearNotes_(ss, gm);   // Clear removes the Notes too
    } else {
      let chk = null;
      if (action === 'add') {
        chk = checkEntry_(readPickContext_(ss), gm, b);
        if (chk.error) return fail(chk.error);
      }
      // Removing never re-checks ownership: a pick that was traded away must still be removable.
      const raw = [gm, b.type, String(b.tier || '').trim(), Number(b.round), toOpt_(b.pick), toOpt_(b.toRound), toOpt_(b.toPick)];
      const want = (action === 'add' ? chk.row : raw).map(String);
      const same = function (r) {
        return r.every(function (c, j) { return j > 6 || String(c).trim() === want[j]; });
      };
      if (action === 'del') {
        rows.forEach(function (r, i) { if (same(r)) rowAt(i).clearContent(); });
      } else if (!rows.some(function (r) { return same(r); })) {
        const free = rows.findIndex(function (r) { return !r.join('').trim(); });
        if (free < 0) return fail('Trade Board is full (' + rows.length + ' rows).');
        const row = chk.row.slice();
        while (row.length < width) row.push('');
        if (BLOCK_BY_COL) row[BLOCK_BY_COL - 1] = cellText_(b.postedBy);
        rowAt(free).setValues([row]);
      }
    }
    SpreadsheetApp.flush();
    refreshBoard_(ss);
  } finally {
    lock.releaseLock();
  }
  return getData(false);
}

function toOpt_(v) { return (v === '' || v == null) ? '' : Number(v); }
// A name (Discord username) going into a sheet cell: never starts a formula. Sheets drops the leading ' itself.
function cellText_(v, max) { const s = String(v == null ? '' : v).slice(0, max || 100); return /^[=+\-@]/.test(s) ? "'" + s : s; }

// ---- Trade Board rows ------------------------------------------------------

// The posting rows A4:H1003 (BLOCK_MAX_ROWS rows). grow = add rows / the Posted by column when the
// tab is smaller; reads never change the sheet and just see what is there.
function blockRange_(sh, grow) {
  const needRows = BLOCK_FIRST_ROW - 1 + BLOCK_MAX_ROWS;
  const needCols = Math.max(7, BLOCK_BY_COL);
  if (grow) {
    if (sh.getMaxRows() < needRows) sh.insertRowsAfter(sh.getMaxRows(), needRows - sh.getMaxRows());
    if (sh.getMaxColumns() < needCols) sh.insertColumnsAfter(sh.getMaxColumns(), needCols - sh.getMaxColumns());
  }
  const rows = Math.max(1, Math.min(BLOCK_MAX_ROWS, sh.getMaxRows() - BLOCK_FIRST_ROW + 1));
  return sh.getRange(BLOCK_FIRST_ROW, 1, rows, Math.min(needCols, sh.getMaxColumns()));
}

// Picks Data and Tier Settings, read once per save and used to check every entry.
function readPickContext_(ss) {
  const pSh = ss.getSheetByName(TAB_PICKS);
  return {
    picks: pSh.getRange(2, 1, Math.max(pSh.getLastRow(), 2) - 1, 8).getDisplayValues(),
    tiers: ss.getSheetByName(TAB_TIERS).getRange('A2:C21').getDisplayValues()
  };
}

// One entry {type, tier, round, pick, toRound, toPick} for GM gm. Returns {row} or {error}.
function checkEntry_(ctx, gm, e) {
  const type = String(e.type || '');
  const tier = String(e.tier || '').trim();
  const round = Number(e.round);
  const pick = toOpt_(e.pick);
  let toRound = toOpt_(e.toRound);
  const toPick = toOpt_(e.toPick);
  if (BLOCK_TYPES.indexOf(type) < 0) return { error: 'Unknown type.' };
  if (!gm || !tier || !round) return { error: 'GM, tier and round are required.' };
  if ([pick, toRound, toPick].some(function (v) { return v !== '' && !(v >= 1); })) return { error: 'Invalid number.' };
  if (!ctx.picks.some(function (r) { return r[5].trim() === gm; })) return { error: 'Unknown GM: ' + gm };
  const t = ctx.tiers.filter(function (r) { return r[0].trim() === tier; })[0];
  if (!t) return { error: 'Unknown tier: ' + tier };
  const rounds = Number(t[2]);
  if (!(round <= rounds) || (toRound !== '' && !(toRound <= rounds))) return { error: tier + ' has ' + rounds + ' rounds.' };
  if ((type === 'LTF' || type === 'LTA') && (toRound !== '' || toPick !== '')) return { error: 'Only LTU and LTD can have a destination.' };
  // Types that give a pick (LTA, LTU, LTD): the GM must own a tradable pick there.
  if (type !== 'LTF' && !ctx.picks.some(function (r) {
    return r[0].trim() === tier && Number(r[1]) === round && r[5].trim() === gm && !r[7].trim() &&
      (pick === '' || Number(r[2]) === pick);
  })) return { error: gm + ' does not own a tradable ' + tier + ' round ' + round + (pick === '' ? '' : ' (' + pick + ')') + ' pick.' };
  if (type === 'LTU' && toRound !== '' && toRound > round) return { error: 'Trading up goes to the same or an earlier round.' };
  if (type === 'LTD' && toRound !== '' && toRound < round) return { error: 'Trading down goes to the same or a later round.' };
  if (toRound === round && toPick === '') toRound = '';   // "same round" is stored as blank
  return { row: [gm, type, tier, round, pick, toRound, toPick] };
}

// Paste: replace the GM's rows with the checked entries, in one write. Nothing is written if any entry is wrong.
function pasteTrades_(b, gm, fail) {
  const entries = Array.isArray(b.entries) ? b.entries : [];
  const notesAdd = String(b.notesAdd || '').trim();
  if (entries.length > MAX_PASTE) return fail('Too many lines (the most is ' + MAX_PASTE + ').');
  if (!entries.length && !notesAdd) return fail('Nothing to post.');
  const by = String(b.postedBy || '').slice(0, 100);

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return fail('Busy, try again in a moment.');
  try {
    const ss = SpreadsheetApp.openById(sheetId_());
    const bSh = blockSheet_(ss);
    if (!bSh) return fail('Trade Board tab not found (it can be named "Trade Board" or "Trade Block").');
    const ctx = readPickContext_(ss);
    const rows = [], seen = {};
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i] && typeof entries[i] === 'object' ? entries[i] : {};
      const chk = checkEntry_(ctx, gm, e);
      if (chk.error) return fail('Entry ' + (i + 1) + ': ' + chk.error);
      const key = chk.row.join('|');
      if (!seen[key]) { seen[key] = 1; rows.push(chk.row); }
    }
    let newNotes = null;
    if (notesAdd) {
      const old = readNotes_(ss)[gm] || '';
      newNotes = old ? old + '\n' + notesAdd : notesAdd;
      if (newNotes.length > NOTES_MAX) return fail('Your Notes would be over ' + NOTES_MAX + ' characters. Shorten your Notes first.');
    }
    if (rows.length) {
      const rng = blockRange_(bSh, true);
      const vals = rng.getValues();   // raw values, so numbers stay numbers
      const width = rng.getNumColumns();
      // Keeps everyone else's rows; this GM's rows are replaced by the pasted entries.
      const others = vals.filter(function (r) { const g = String(r[0]).trim(); return g && g !== gm; });
      if (others.length + rows.length > vals.length) {
        return fail('Trade Board is full (' + vals.length + ' rows; others use ' + others.length + '). Remove some entries first.');
      }
      const out = others.concat(rows.map(function (r) {
        const x = r.slice();
        while (x.length < width) x.push('');
        if (BLOCK_BY_COL) x[BLOCK_BY_COL - 1] = cellText_(by);
        return x;
      }));
      while (out.length < vals.length) out.push(new Array(width).fill(''));
      rng.setValues(out);
    }
    if (newNotes !== null) setNotes_(ss, gm, newNotes, by);
    SpreadsheetApp.flush();
    refreshBoard_(ss);
  } finally {
    lock.releaseLock();
  }
  return getData(false);
}

// ---- Notes (one box per GM, tab "Trade Notes": GM | Notes | Updated by | Updated at) ----

function readNotes_(ss) {
  const sh = ss.getSheetByName(TAB_NOTES);
  const out = {};
  if (!sh || sh.getLastRow() < 2) return out;
  sh.getRange(2, 1, sh.getLastRow() - 1, 2).getDisplayValues().forEach(function (r) {
    const g = r[0].trim();
    if (g && r[1].trim()) out[g] = r[1];
  });
  return out;
}

// Empties the Notes of one GM (gm = '' for everyone), keeping the header row.
function clearNotes_(ss, gm) {
  const sh = ss.getSheetByName(TAB_NOTES);
  if (!sh || sh.getLastRow() < 2) return;
  const n = sh.getLastRow() - 1;
  const names = sh.getRange(2, 1, n, 1).getDisplayValues();
  names.forEach(function (r, i) {
    if (r[0].trim() && (!gm || r[0].trim() === gm)) sh.getRange(i + 2, 1, 1, 4).clearContent();
  });
}

function setNotes_(ss, gm, text, by) {
  let sh = ss.getSheetByName(TAB_NOTES);
  if (!sh) {
    sh = ss.insertSheet(TAB_NOTES);
    sh.getRange(1, 1, 1, 4).setValues([['GM', 'Notes', 'Updated by', 'Updated at']]);
    sh.setFrozenRows(1);
  }
  const last = Math.max(sh.getLastRow(), 1);
  const names = last > 1 ? sh.getRange(2, 1, last - 1, 1).getDisplayValues() : [];
  let row = 0;
  names.forEach(function (r, i) { if (!row && r[0].trim() === gm) row = i + 2; });
  if (!row) row = last + 1;
  // Plain-text cells, so a note that starts with "=" is stored as text and never runs as a formula.
  sh.getRange(row, 1, 1, 3).setNumberFormat('@');
  sh.getRange(row, 1, 1, 4).setValues([[gm, text, by, new Date()]]);
}

function saveNotes_(b, gm, fail) {
  const text = String(b.text == null ? '' : b.text).trim();
  if (!gm) return fail('Choose a GM.');
  if (text.length > NOTES_MAX) return fail('Notes can be up to ' + NOTES_MAX + ' characters (yours is ' + text.length + ').');
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return fail('Busy, try again in a moment.');
  try {
    const ss = SpreadsheetApp.openById(sheetId_());
    // GM names from the cached data (no need to read the whole Picks Data tab for a Notes save)
    let names = [];
    try { names = (JSON.parse(getData(false)).gms || []).map(function (g) { return g[0]; }); } catch (e) { /* checked below */ }
    if (names.indexOf(gm) < 0) return fail('Unknown GM: ' + gm);
    setNotes_(ss, gm, text, String(b.postedBy || '').slice(0, 100));
    SpreadsheetApp.flush();
    refreshBoard_(ss);
  } finally {
    lock.releaseLock();
  }
  return getData(false);
}

// ---- Who may post for which GM -------------------------------------------------

function norm_(s) { return String(s == null ? '' : s).toLowerCase().replace(/\s+/g, ' ').trim(); }

// ---- Manual Assistant GMs (Admin tab) -------------------------------------------------------------
// For an AGM who has no Assistant GM / franchise Discord role yet. An Admin lists the person's Discord ID and
// picks a franchise; that person can then post for that franchise's GM. At most AGMS_PER_FRANCHISE per franchise.
// Stored on the "Manual AGMs" tab: Discord ID | Franchise | Added by | Added at.
const TAB_AGMS = 'Manual AGMs';
const AGMS_PER_FRANCHISE = 2;

function readManualAgms_(ss) {
  const sh = ss.getSheetByName(TAB_AGMS);
  if (!sh || sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, 4).getDisplayValues()
    .map(function (r) { return { id: String(r[0]).trim(), franchise: String(r[1]).trim(), by: String(r[2]).trim(), at: String(r[3]).trim() }; })
    .filter(function (x) { return x.id && x.franchise; });
}

// {action:'agmlist'} | {action:'agmadd', agmId, franchise} | {action:'agmdel', agmId}. Admin role only.
// (b.discordId / b.roles are the signed-in person, added by the Worker; agmId is the person being listed.)
function agmAction_(b) {
  const fail = function (msg) { return JSON.stringify({ postError: msg }); };
  if (!resolveWho_(b.discordId, b.roles).admin) return fail('Managing Assistant GMs is for Admins only.');
  const ss = SpreadsheetApp.openById(sheetId_());
  const reply = function () { return JSON.stringify({ agms: readManualAgms_(ss) }); };
  if (b.action === 'agmlist') return reply();

  const id = String(b.agmId || '').trim();
  if (!/^\d{17,19}$/.test(id)) return fail('A Discord ID is 17 to 19 digits (turn on Developer Mode in Discord, right-click the person, Copy User ID).');
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return fail('Busy, try again in a moment.');
  try {
    let sh = ss.getSheetByName(TAB_AGMS);
    const rows = readManualAgms_(ss);
    if (b.action === 'agmdel') {
      if (!rows.some(function (x) { return x.id === id; })) return fail('That Discord ID is not on the list.');
      const keep = rows.filter(function (x) { return x.id !== id; });
      sh.getRange(2, 1, Math.max(sh.getLastRow() - 1, 1), 4).clearContent();
      keep.forEach(function (x, i) {
        sh.getRange(i + 2, 1).setNumberFormat('@');
        sh.getRange(i + 2, 1, 1, 4).setValues([[x.id, x.franchise, x.by, x.at]]);
      });
      return reply();
    }
    if (b.action !== 'agmadd') return fail('Unknown action.');
    let gms;
    try { gms = JSON.parse(getData(false)).gms || []; } catch (e) { return fail('The draft board data could not be read right now. Try again in a minute.'); }
    const fr = gms.map(function (g) { return String(g[3] || '').trim(); }).filter(function (f) { return norm_(f) === norm_(b.franchise) && f; })[0];
    if (!fr) return fail('Choose a franchise from the list.');
    const have = rows.filter(function (x) { return x.id === id; })[0];
    if (have) return fail('That Discord ID is already listed (' + have.franchise + '). Remove it first to change the franchise.');
    if (rows.filter(function (x) { return norm_(x.franchise) === norm_(fr); }).length >= AGMS_PER_FRANCHISE) {
      return fail(fr + ' already has ' + AGMS_PER_FRANCHISE + ' Assistant GMs listed. Remove one first.');
    }
    if (!sh) {
      sh = ss.insertSheet(TAB_AGMS);
      sh.getRange(1, 1, 1, 4).setValues([['Discord ID', 'Franchise', 'Added by', 'Added at']]);
    }
    const at = new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    const row = sh.getLastRow() + 1;
    sh.getRange(row, 1).setNumberFormat('@');            // keep the 18-digit id as text
    sh.getRange(row, 1, 1, 4).setValues([[id, fr, cellText_(b.postedBy), at]]);
    SpreadsheetApp.flush();
    return reply();
  } finally {
    lock.releaseLock();
  }
}

/**
 * {canPost, gm, franchise, how:'gm'|'agm', why}. gm is the name used on the Draft Board.
 *   GM:  Discord ID -> RSC ID (contracts sheet, MMS tab) -> player name (Contracts tab, else MMS)
 *        -> franchise (Franchises tab, GM column) -> that franchise's GM on the Draft Board.
 *   AGM: has the Assistant GM role AND a franchise role listed on the "Franchise Roles" tab.
 * Admins can post for any GM (gm '*'). Everyone else (Transactions ...) can view but not post.
 * The Discord id and roles come from the Worker, which gets them from Discord at sign-in.
 */
function resolveWho_(id, roles) {
  const out = resolveWhoBase_(id, roles);
  // Demo period: the Admin role can post for any GM (gm '*' = any, same as the demo site).
  if (out.admin) { out.canPost = true; out.gm = '*'; out.how = 'admin'; out.why = ''; }
  return out;
}
function resolveWhoBase_(id, roles) {
  id = String(id || '').trim();
  roles = Array.isArray(roles) ? roles.map(String) : [];
  const out = { canPost: false, gm: '', franchise: '', how: '', why: '', admin: roles.indexOf(ADMIN_ROLE_ID) >= 0 };
  if (!id) { out.why = 'Could not tell who you are. Sign in again.'; return out; }
  let gms;
  try { gms = JSON.parse(getData(false)).gms || []; }
  catch (e) { out.why = 'The draft board data could not be read right now. Try again in a minute.'; return out; }
  const gmOf = function (franchise) {
    const g = gms.filter(function (x) { return norm_(x[3]) === norm_(franchise); })[0];
    return g ? g[0] : '';
  };
  const win = function (gm, franchise, how) { out.canPost = true; out.gm = gm; out.franchise = franchise; out.how = how; out.why = ''; return out; };

  const link = linkFromContracts_(id);
  if (link.franchise) {
    let gm = gmOf(link.franchise);
    if (!gm) { const g = gms.filter(function (x) { return norm_(x[0]) === norm_(link.name); })[0]; gm = g ? g[0] : ''; }
    if (gm) return win(gm, link.franchise, 'gm');
    out.why = 'Your franchise "' + link.franchise + '" was not found on the Draft Board.';
  }
  try {   // listed by an Admin on the Manual AGMs tab: Assistant GM of that franchise, no Discord role needed
    const m = readManualAgms_(SpreadsheetApp.openById(sheetId_())).filter(function (x) { return x.id === id; })[0];
    if (m) {
      const gm = gmOf(m.franchise);
      if (gm) return win(gm, m.franchise, 'agm');
      out.why = 'Your franchise "' + m.franchise + '" was not found on the Draft Board. Ask an Admin to check the Manual AGMs list.';
    }
  } catch (e) { /* tab missing or unreadable: the role path below still works */ }
  if (roles.indexOf(AGM_ROLE_ID) >= 0) {
    let hits = [];
    try {
      hits = readFranchiseRoles_(SpreadsheetApp.openById(sheetId_())).filter(function (r) { return roles.indexOf(r[1]) >= 0; });
    } catch (e) { /* tab missing: reported below */ }
    if (hits.length === 1) {
      let gm = gmOf(hits[0][0]), franchise = hits[0][0];
      if (!gm && hits[0][2]) {   // franchise renamed: the backup GM name on the roles tab still finds it
        const g = gms.filter(function (x) { return norm_(x[0]) === norm_(hits[0][2]); })[0];
        if (g) { gm = g[0]; franchise = g[3] || franchise; }
      }
      if (gm) {
        const mode = agmCheckMode_();
        if (mode !== 'off') {
          const chk = agmContractsCheck_(id, franchise);
          if (!chk.ok) {
            if (mode === 'enforce') { out.why = chk.text; return out; }
            if (chk.why !== 'sheet') noteAgmMismatch_(id, franchise, chk);   // report mode: nobody is blocked
          }
        }
        return win(gm, franchise, 'agm');
      }
      out.why = 'Your franchise role is for "' + hits[0][0] + '", which has no GM on the Draft Board. Ask an Admin to check the Franchise Roles tab.';
    } else if (hits.length > 1) {
      out.why = 'You have more than one franchise role (' + hits.map(function (r) { return r[0]; }).join(', ') + '), so we cannot tell which GM you assist.';
    } else {
      out.why = 'You have the Assistant GM role but no franchise role was found. Ask an Admin to check the Franchise Roles tab.';
    }
    return out;
  }
  if (!out.why) {
    out.why = link.why === 'sheet'
      ? 'We could not read the contracts sheet right now, so we could not confirm you are a GM. Try again in a minute.'
      : 'You can view the Trade Board. Only GMs and Assistant GMs can post.';
  }
  return out;
}

// ---- Assistant GM role vs the contracts sheet ------------------------------------------------------
// A role-based AGM (Assistant GM role + franchise role) is checked against the contracts sheet: the Discord ID must
// map (MMS) to an RSC ID that has a Contracts row on that same franchise. A leftover franchise role after someone
// moved or left then no longer grants access. AGMs who are not signed yet are added on the Admin tab (Manual AGMs).
// Script Property AGM_CHECK: 'report' (default: nobody is blocked; mismatches are listed on the "AGM Check" tab),
// 'enforce' (mismatches cannot post), 'off'.
const TAB_AGMCHK = 'AGM Check';
function agmCheckMode_() {
  const v = String(PropertiesService.getScriptProperties().getProperty('AGM_CHECK') || '').trim().toLowerCase();
  return v === 'enforce' ? 'enforce' : (v === 'off' ? 'off' : 'report');
}

// Franchises the contracts sheet has this Discord ID on: {found:[...], inMms:bool} or {why:'sheet'}. Cached 10 minutes.
function contractsFranchisesOf_(id) {
  const cache = CacheService.getScriptCache(), key = 'agmc_' + id;
  const hit = cache.get(key);
  if (hit) { try { return JSON.parse(hit); } catch (e) { /* re-read */ } }
  let out;
  try {
    const ss = contractsBook_();
    const rows = function (name, cols) {
      const s = ss.getSheetByName(name);
      if (!s) throw new Error('The contracts sheet has no "' + name + '" tab.');
      return s.getLastRow() < 2 ? [] : s.getRange(2, 1, s.getLastRow() - 1, cols).getDisplayValues();
    };
    const rsc = {};
    rows(TAB_MMS, 3).forEach(function (r) { if (String(r[2]).trim() === id) rsc[String(r[0]).trim()] = true; });
    const found = [];
    if (Object.keys(rsc).length) rows(TAB_CONTRACTS, 3).forEach(function (r) {
      const f = String(r[2]).trim();
      if (rsc[String(r[0]).trim()] && f && found.indexOf(f) < 0) found.push(f);
    });
    out = { found: found, inMms: Object.keys(rsc).length > 0 };
  } catch (e) { return { why: 'sheet' }; }
  cache.put(key, JSON.stringify(out), 600);
  return out;
}

// {ok} or {ok:false, why, text, found}. why: 'sheet' (could not read), 'not-in-contracts', 'no-contract', 'other-franchise'.
function agmContractsCheck_(id, franchise) {
  const c = contractsFranchisesOf_(id);
  if (c.why) return { ok: false, why: 'sheet', text: 'We could not read the contracts sheet right now to confirm your franchise. Try again in a minute.', found: [] };
  if (c.found.some(function (f) { return norm_(f) === norm_(franchise); })) return { ok: true };
  if (!c.inMms) return { ok: false, why: 'not-in-contracts', found: [], text: 'Your Discord ID was not found in the contracts sheet, so your Assistant GM role could not be confirmed. If you were just added, ask an Admin to add you on the Admin tab (Manual AGMs).' };
  if (!c.found.length) return { ok: false, why: 'no-contract', found: [], text: 'The contracts sheet has no contract for you on ' + franchise + ', so your Assistant GM role could not be confirmed. If you were just added, ask an Admin to add you on the Admin tab (Manual AGMs).' };
  return { ok: false, why: 'other-franchise', found: c.found, text: 'The contracts sheet has you on ' + c.found.join(', ') + ', not ' + franchise + '. If that is wrong, ask an Admin.' };
}

// Report mode: remember each mismatch once per 6 hours on the "AGM Check" tab (Discord ID | role franchise | contracts
// franchise(s) | why | first seen | last seen). Never throws, never blocks.
function noteAgmMismatch_(id, franchise, chk) {
  try {
    const cache = CacheService.getScriptCache(), key = 'agmr_' + id + '_' + norm_(franchise);
    if (cache.get(key)) return;
    cache.put(key, '1', 21600);
    const lock = LockService.getScriptLock();
    if (!lock.tryLock(3000)) return;
    try {
      const ss = SpreadsheetApp.openById(sheetId_());
      let sh = ss.getSheetByName(TAB_AGMCHK);
      if (!sh) {
        sh = ss.insertSheet(TAB_AGMCHK);
        sh.getRange(1, 1, 1, 6).setValues([['Discord ID', 'Franchise (Discord role)', 'Contracts sheet says', 'Why', 'First seen', 'Last seen']]);
        sh.setFrozenRows(1);
      }
      const now = utcStamp_(), last = sh.getLastRow();
      const rows = last > 1 ? sh.getRange(2, 1, last - 1, 6).getDisplayValues() : [];
      let at = 0;
      rows.forEach(function (r, i) { if (!at && r[0].trim() === id && norm_(r[1]) === norm_(franchise)) at = i + 2; });
      if (at) { sh.getRange(at, 3, 1, 2).setValues([[chk.found.join(', ') || '(none)', chk.why]]); sh.getRange(at, 6).setValue(now); return; }
      const row = last + 1;
      if (sh.getMaxRows() < row) sh.insertRowsAfter(sh.getMaxRows(), row - sh.getMaxRows());
      sh.getRange(row, 1).setNumberFormat('@');
      sh.getRange(row, 1, 1, 6).setValues([[id, franchise, chk.found.join(', ') || '(none)', chk.why, now, now]]);
    } finally {
      lock.releaseLock();
    }
  } catch (e) { /* a report problem must never affect anyone's access */ }
}

// Rows of the Franchise Roles tab: [franchise, role id, backup GM name or ''].
function readFranchiseRoles_(ss) {
  const sh = ss.getSheetByName(TAB_ROLES);
  if (!sh || sh.getLastRow() < 2) return [];
  return sh.getRange(2, 1, sh.getLastRow() - 1, Math.min(3, sh.getMaxColumns())).getDisplayValues()
    .map(function (r) { return [r[0].trim(), r[1].trim(), String(r[2] || '').trim()]; })
    .filter(function (r) { return r[0] && r[1]; });
}

// The contracts sheet is the link in Import!B2 (changes every season; no Script Property needed).
function contractsBook_() {
  const iSh = SpreadsheetApp.openById(sheetId_()).getSheetByName(TAB_IMPORT);
  const link = iSh ? String(iSh.getRange('B2').getDisplayValue()).trim() : '';
  if (!link) throw new Error('Import!B2 (the contracts sheet link) is empty.');
  return /^https?:/i.test(link) ? SpreadsheetApp.openByUrl(link) : SpreadsheetApp.openById(link);
}

// Discord ID -> {franchise, name} when that account is a GM, else {why}. Cached 10 minutes
// (2 minutes when not a GM, so a fix in the sheet shows up soon; errors are not cached).
function linkFromContracts_(id) {
  const cache = CacheService.getScriptCache(), key = 'who_' + id;
  const hit = cache.get(key);
  if (hit) { try { return JSON.parse(hit); } catch (e) { /* re-read */ } }
  let out;
  try { out = readLinkFromContracts_(id); }
  catch (e) { return { why: 'sheet', detail: String(e && e.message || e) }; }
  cache.put(key, JSON.stringify(out), out.franchise ? 600 : 120);
  return out;
}

function readLinkFromContracts_(id) {
  const ss = contractsBook_();
  const rows = function (name, cols) {
    const s = ss.getSheetByName(name);
    if (!s) throw new Error('The contracts sheet has no "' + name + '" tab.');
    return s.getLastRow() < 2 ? [] : s.getRange(2, 1, s.getLastRow() - 1, cols).getDisplayValues();
  };
  const mms = rows(TAB_MMS, 3).filter(function (r) { return String(r[2]).trim() === id; });
  if (!mms.length) return { why: 'no-rsc-id' };
  const names = {};
  rows(TAB_CONTRACTS, 2).forEach(function (r) { names[String(r[0]).trim()] = String(r[1]).trim(); });
  const fr = rows(TAB_FRANCHISES, 2).map(function (r) { return [String(r[0]).trim(), norm_(r[1])]; });
  for (let i = 0; i < mms.length; i++) {
    const cands = [names[String(mms[i][0]).trim()], String(mms[i][1]).trim()].filter(Boolean);
    for (let j = 0; j < cands.length; j++) {
      const f = fr.filter(function (x) { return x[1] === norm_(cands[j]); })[0];
      if (f && f[0]) return { franchise: f[0], name: cands[j] };
    }
  }
  return { why: 'not-a-gm' };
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
 * Runs every 5 minutes from a trigger. Rebuilds the cached data when it is
 * WARM_AGE seconds old or missing, so visitors almost never wait for a sheet read.
 * Every 5 minutes (not every minute) keeps the daily trigger runtime well under the
 * 90 min/day of a free Google account: a rebuild takes ~5-7 s (measured Nov 28, 2026).
 */
function warmCache() {
  try { maybePrune_(); } catch (err) { console.warn('Trade Board cleanup: ' + (err && err.message || err)); }   // stale posts, at most every 15 minutes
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

// Called by the Worker's cron every minute, but only while someone has the Trade Hub open (it asks the "who's online"
// list first). Re-reads the sheet when the cached copy is older than CRON_WARM_AGE, so a trade that lands in
// Picks Data reaches the site within about a minute. This is a web app call, not a trigger, so it does not use the
// 90 min/day trigger allowance; the 5-minute warmCache trigger stays as the fallback (and runs the cleanup).
// Never throws: the answer is a small status object, never the data itself.
function warmNow_() {
  const cache = CacheService.getScriptCache();
  const age = function () {
    const json = readCache_(cache, CACHE_KEY);
    if (!json) return -1;
    try { return Math.max(0, Math.round((Date.now() - JSON.parse(json).builtAt) / 1000)); } catch (e) { return -1; }
  };
  let a = age();
  if (a >= 0 && a < CRON_WARM_AGE) return { ok: true, rebuilt: false, age: a };
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return { ok: true, rebuilt: false, busy: true };   // a save or another read is running: next minute
  try {
    a = age();   // someone may have re-read it while we waited
    if (a >= 0 && a < CRON_WARM_AGE) return { ok: true, rebuilt: false, age: a };
    const fresh = JSON.stringify(build_());
    writeCache_(cache, CACHE_KEY, fresh, FRESH_SECONDS);
    writeCache_(cache, CACHE_KEY + '_bak', fresh, BACKUP_SECONDS, 'b');
    return { ok: true, rebuilt: true };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err).slice(0, 200) };   // visitors keep getting the last good copy
  } finally {
    lock.releaseLock();
  }
}

/** Run once from the editor: creates the every-5-minutes warmCache trigger (replaces any old one). */
function setupWarmTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'warmCache') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('warmCache').timeBased().everyMinutes(5).create();
  warmCache();
}

// ---- Remove stale Trade Board posts ---------------------------------------------------------------
// A post is the GM's own statement of what they want. When a pick is traded away (the draft layout
// updates), the old owner's post for it is removed here; the new owner gets no post and posts their own.
//   LTA / LTU / LTD: removed when the GM no longer owns a tradable (non-keeper) pick in that tier and round
//                    (and that pick number, if the post names one), the same rule a save uses.
//   LTF:             removed only when it names a pick number and the GM now owns that pick. Round-only LTF stays.
// Never touched: Admin test rows, posts for an unknown tier or a GM who owns no picks (rename or glitch),
// and the Notes. Runs from warmCache at most every PRUNE_EVERY.
const PRUNE_EVERY = 14 * 60 * 1000;    // ms between runs (14, so the 5-minute trigger runs it every 15 minutes)
const PRUNE_GAP_MS = 5000;             // the Picks Data is read twice this far apart; both reads must match
const PRUNE_MIN_SHARE = 0.9;           // abort when there are fewer picks than this share of the last good run
const PRUNE_MAX_SHARE = 0.5, PRUNE_MAX_FREE = 10;   // abort when more than this share (and more than 10) of the posts would go

function maybePrune_() {
  const props = PropertiesService.getScriptProperties();
  const last = Number(props.getProperty('LAST_PRUNE')) || 0;
  if (Date.now() - last < PRUNE_EVERY) return null;
  props.setProperty('LAST_PRUNE', String(Date.now()));   // set first: a failing run is not retried on every trigger run
  return pruneBoard_(false);
}

/** Run from the editor: logs which Trade Board posts WOULD be removed. Deletes nothing. */
function previewPrune() { return pruneBoard_(true); }

// Picks Data rows (trimmed) or null when the sheet is loading, shows errors, or is empty.
function readPicksForPrune_(ss) {
  const sh = ss.getSheetByName(TAB_PICKS);
  if (!sh) return null;
  const head = String(sh.getRange('A1').getDisplayValue());
  if (head.charAt(0) === '#' || head === 'Loading...' || head === '') return null;
  const raw = sh.getRange(2, 1, Math.max(sh.getLastRow(), 2) - 1, 8).getDisplayValues();
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i];
    for (let j = 0; j < r.length; j++) if (isErr_(r[j])) return null;
    if (!String(r[0]).trim()) continue;
    out.push(r.map(function (c) { return String(c).trim(); }));
  }
  return out.length ? out : null;
}

// Indexes of the stale posts among rows (display values of the posting rows), plus how many real posts there are.
function stalePosts_(picks, rows) {
  const stale = [];
  let real = 0;
  rows.forEach(function (r, i) {
    const gm = String(r[0]).trim(), type = String(r[1]).trim(), tier = String(r[2]).trim();
    if (!gm || BLOCK_TYPES.indexOf(type) < 0) return;
    if (BLOCK_BY_COL && String(r[BLOCK_BY_COL - 1] || '').trim().indexOf(TEST_TAG) === 0) return;   // Admin test rows
    real++;
    const round = Number(r[3]), pick = String(r[4]).trim() === '' ? '' : Number(r[4]);
    if (!(round >= 1) || (pick !== '' && !(pick >= 1))) return;
    if (!picks.some(function (p) { return p[0] === tier; }) || !picks.some(function (p) { return p[5] === gm; })) return;   // unknown: leave it
    let gone;
    if (type === 'LTF') {
      gone = pick !== '' && picks.some(function (p) { return p[0] === tier && Number(p[2]) === pick && p[5] === gm; });
    } else {
      gone = !picks.some(function (p) {
        return p[0] === tier && Number(p[1]) === round && p[5] === gm && !p[7] && (pick === '' || Number(p[2]) === pick);
      });
    }
    if (gone) stale.push(i);
  });
  return { stale: stale, real: real };
}

function pruneLabel_(r) {
  return r[0] + ' ' + r[1] + ' ' + r[2] + ' round ' + r[3] + (String(r[4]).trim() === '' ? '' : ' (' + r[4] + ')') +
    (String(r[5]).trim() === '' ? '' : ' -> round ' + r[5]) + (String(r[6]).trim() === '' ? '' : ' (' + r[6] + ')');
}

function pruneBoard_(dry, force) {
  const tag = dry ? 'Trade Board cleanup (preview, nothing deleted): ' : 'Trade Board cleanup: ';
  const stop = function (why) { Logger.log(tag + 'skipped, ' + why + '.'); return { removed: [], aborted: why }; };
  const ss = SpreadsheetApp.openById(sheetId_());
  const bSh = blockSheet_(ss);
  if (!bSh) return stop('no Trade Board tab');
  const a = readPicksForPrune_(ss);
  if (!a) return stop('Picks Data is not readable right now (loading, errors or empty)');
  Utilities.sleep(PRUNE_GAP_MS);
  const b = readPicksForPrune_(ss);
  if (!b || JSON.stringify(a) !== JSON.stringify(b)) return stop('Picks Data changed between two reads');
  const props = PropertiesService.getScriptProperties();
  const prev = Number(props.getProperty('PRUNE_PICKS')) || 0;
  if (prev && a.length < prev * PRUNE_MIN_SHARE) return stop('only ' + a.length + ' picks, the last good run had ' + prev);

  const check = function (rows) {
    const res = stalePosts_(a, rows);
    if (!force && res.stale.length > PRUNE_MAX_FREE && res.stale.length > res.real * PRUNE_MAX_SHARE) {
      return { why: res.stale.length + ' of ' + res.real + ' posts would be removed, which looks like a sheet problem' };
    }
    return res;
  };
  if (dry) {
    const rng = blockRange_(bSh, false), rows = rng.getDisplayValues(), res = check(rows);
    if (res.why) return stop(res.why);
    Logger.log(tag + (res.stale.length ? res.stale.length + ' stale post(s): ' + res.stale.map(function (i) { return pruneLabel_(rows[i]); }).join('; ') : 'no stale posts') + '.');
    return { removed: res.stale.map(function (i) { return pruneLabel_(rows[i]); }), aborted: '' };
  }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return stop('the sheet is busy');
  try {
    const rng = blockRange_(bSh, false), rows = rng.getDisplayValues(), res = check(rows);   // re-read under the lock
    if (res.why) return stop(res.why);
    const width = rng.getNumColumns();
    const removed = res.stale.map(function (i) {
      bSh.getRange(rng.getRow() + i, rng.getColumn(), 1, width).clearContent();
      return pruneLabel_(rows[i]);
    });
    props.setProperty('PRUNE_PICKS', String(a.length));
    if (removed.length) {
      SpreadsheetApp.flush();
      refreshBoard_(ss);
    }
    Logger.log(tag + (removed.length ? 'removed ' + removed.length + ' stale post(s): ' + removed.join('; ') : 'no stale posts') + '.');
    return { removed: removed, aborted: '' };
  } finally {
    lock.releaseLock();
  }
}

// ---- Maintenance mode and backups (Admin tab) -----------------------------------------------------
// Maintenance: Script Property MAINT = {by, at} while on. The Worker reads it ({action:'maint'}) and shows
// everyone except Admins a "back soon" page; Trade Board saves are refused here as a second lock. Nothing is deleted.
// Backups: hidden tabs "Backup <date time>" (BACKUPS_KEEP newest are kept) holding the Trade Board posts, the
// Notes and the Manual AGMs. One is taken when maintenance goes on, before Clear, before every restore, and on demand.
// Tab layout (all text): row 1 = meta | reason | by | at | posts | notes | agms; then one row per item:
// post | A..H of the Trade Board row, note | GM | text | by | at, agm | Discord ID | franchise | by | at.
const BACKUP_PREFIX = 'Backup ';
const BACKUPS_KEEP = 5;
const BACKUP_COLS = 9;
const MAINT_MSG = 'The site is in maintenance. Saves are paused until it is back.';

function maintState_() {
  const v = PropertiesService.getScriptProperties().getProperty('MAINT');
  if (!v) return { on: false, by: '', at: '' };
  try { const o = JSON.parse(v); return { on: true, by: String(o.by || ''), at: String(o.at || '') }; }
  catch (e) { return { on: true, by: '', at: '' }; }
}
function utcStamp_() { return new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC'; }

function backupSheets_(ss) {
  return ss.getSheets().filter(function (s) { return s.getName().indexOf(BACKUP_PREFIX) === 0; })
    .sort(function (a, b) { return a.getName() < b.getName() ? 1 : -1; });   // newest first
}
function readBackupMeta_(sh) {
  if (sh.getLastRow() < 1) return null;
  const m = sh.getRange(1, 1, 1, BACKUP_COLS).getDisplayValues()[0];
  if (m[0] !== 'meta') return null;
  return { name: sh.getName(), reason: m[1], by: m[2], at: m[3], posts: Number(m[4]) || 0, notes: Number(m[5]) || 0, agms: Number(m[6]) || 0 };
}
function listBackups_(ss) {
  return backupSheets_(ss).map(readBackupMeta_).filter(function (x) { return x; });
}

// Takes a snapshot and drops the oldest beyond BACKUPS_KEEP (never the tab named in protect). Returns its meta.
function takeBackup_(ss, reason, by, protect) {
  const bSh = blockSheet_(ss);
  const posts = bSh ? blockRange_(bSh, false).getDisplayValues().filter(function (r) { return r.join('').trim(); }) : [];
  const nSh = ss.getSheetByName(TAB_NOTES);
  const notes = nSh && nSh.getLastRow() >= 2 ? nSh.getRange(2, 1, nSh.getLastRow() - 1, 4).getDisplayValues().filter(function (r) { return r[0].trim(); }) : [];
  const agms = readManualAgms_(ss);
  const at = utcStamp_();
  const rows = [['meta', reason, by, at, posts.length, notes.length, agms.length, '', '']];
  const pad = function (tag, cells) { const r = [tag].concat(cells.map(String)); while (r.length < BACKUP_COLS) r.push(''); return r.slice(0, BACKUP_COLS); };
  posts.forEach(function (r) { rows.push(pad('post', r.slice(0, BACKUP_COLS - 1))); });
  notes.forEach(function (r) { rows.push(pad('note', r)); });
  agms.forEach(function (x) { rows.push(pad('agm', [x.id, x.franchise, x.by, x.at])); });

  let name = BACKUP_PREFIX + new Date().toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '.');
  const newest = backupSheets_(ss)[0];                  // a new name always sorts after the newest one, even in the same second
  if (newest && name <= newest.getName()) name = newest.getName() + '+';
  while (ss.getSheetByName(name)) name += '+';
  const sh = ss.insertSheet(name);
  if (sh.getMaxRows() < rows.length) sh.insertRowsAfter(sh.getMaxRows(), rows.length - sh.getMaxRows());
  if (sh.getMaxColumns() < BACKUP_COLS) sh.insertColumnsAfter(sh.getMaxColumns(), BACKUP_COLS - sh.getMaxColumns());
  sh.getRange(1, 1, rows.length, BACKUP_COLS).setNumberFormat('@');     // text only: ids keep every digit, "=..." stays text
  sh.getRange(1, 1, rows.length, BACKUP_COLS).setValues(rows);
  if (sh.hideSheet) sh.hideSheet();
  SpreadsheetApp.flush();
  const all = backupSheets_(ss);
  const maintKeep = all.map(readBackupMeta_).filter(function (m) { return m && m.reason === 'Maintenance switched on'; })[0];
  all.slice(BACKUPS_KEEP).forEach(function (old) {
    const n = old.getName();
    if (n !== protect && n !== name && !(maintKeep && n === maintKeep.name)) ss.deleteSheet(old);
  });
  return readBackupMeta_(sh);
}

// Puts a snapshot back: replaces the Trade Board posts, the Notes and the Manual AGMs. Caller holds the lock.
function restoreBackup_(ss, name, by) {
  if (String(name).indexOf(BACKUP_PREFIX) !== 0) return { error: 'Choose a backup from the list.' };
  const sh = ss.getSheetByName(name);
  const meta = sh && readBackupMeta_(sh);
  if (!meta) return { error: 'That backup was not found.' };
  const all = sh.getRange(1, 1, Math.max(sh.getLastRow(), 1), BACKUP_COLS).getDisplayValues();
  const part = function (tag) { return all.filter(function (r) { return r[0] === tag; }).map(function (r) { return r.slice(1); }); };
  const posts = part('post'), notes = part('note'), agms = part('agm');
  if (posts.length !== meta.posts || notes.length !== meta.notes || agms.length !== meta.agms) {
    return { error: 'That backup looks damaged (the counts do not match its contents). Nothing was changed.' };
  }
  const bSh = blockSheet_(ss);
  if (!bSh) return { error: 'Trade Board tab not found.' };
  if (posts.length > BLOCK_MAX_ROWS) return { error: 'That backup has more posts than the Trade Board can hold.' };

  takeBackup_(ss, 'Before restoring ' + name.slice(BACKUP_PREFIX.length), by, name);   // undo point; the chosen backup is kept

  const rng = blockRange_(bSh, true), width = rng.getNumColumns();
  rng.clearContent();
  if (posts.length) {
    const vals = posts.map(function (r) {
      const o = r.slice(0, width);
      while (o.length < width) o.push('');
      for (let j = 3; j <= 6 && j < width; j++) o[j] = toOpt_(o[j]);     // round, pick, to round, to pick are numbers
      [0, 1, 2, 7].forEach(function (j) { if (j < width) o[j] = cellText_(o[j]); });
      return o;
    });
    bSh.getRange(rng.getRow(), rng.getColumn(), vals.length, width).setValues(vals);
  }

  let nSh = ss.getSheetByName(TAB_NOTES);
  if (!nSh) {
    nSh = ss.insertSheet(TAB_NOTES);
    nSh.getRange(1, 1, 1, 4).setValues([['GM', 'Notes', 'Updated by', 'Updated at']]);
    nSh.setFrozenRows(1);
  }
  if (nSh.getLastRow() >= 2) nSh.getRange(2, 1, nSh.getLastRow() - 1, 4).clearContent();
  if (notes.length) {
    if (nSh.getMaxRows() < notes.length + 1) nSh.insertRowsAfter(nSh.getMaxRows(), notes.length + 1 - nSh.getMaxRows());
    nSh.getRange(2, 1, notes.length, 3).setNumberFormat('@');
    nSh.getRange(2, 1, notes.length, 4).setValues(notes);
  }

  let aSh = ss.getSheetByName(TAB_AGMS);
  if (!aSh && agms.length) {
    aSh = ss.insertSheet(TAB_AGMS);
    aSh.getRange(1, 1, 1, 4).setValues([['Discord ID', 'Franchise', 'Added by', 'Added at']]);
  }
  if (aSh) {
    if (aSh.getLastRow() >= 2) aSh.getRange(2, 1, aSh.getLastRow() - 1, 4).clearContent();
    if (agms.length) {
      if (aSh.getMaxRows() < agms.length + 1) aSh.insertRowsAfter(aSh.getMaxRows(), agms.length + 1 - aSh.getMaxRows());
      aSh.getRange(2, 1, agms.length, 1).setNumberFormat('@');
      aSh.getRange(2, 1, agms.length, 4).setValues(agms.map(function (r) { return [r[0], cellText_(r[1]), cellText_(r[2]), r[3]]; }));
    }
  }
  SpreadsheetApp.flush();
  refreshBoard_(ss);
  return { ok: true, meta: meta };
}

// Cleanup run used by "Maintenance off", "Restore" and "Run cleanup now". Never throws.
function pruneNow_(force) {
  try { return pruneBoard_(false, force === true); }
  catch (e) { return { removed: [], aborted: 'the cleanup failed (' + String(e && e.message || e) + ')' }; }
}

// {action:'maint'} (any caller with the key) | 'adminstate' | 'maintset' {on} | 'backupnow' | 'restore' {name} | 'prunerun' {force}
// | 'sheetsset' {layout?, contracts?}: Admin; sets Import!B1 (draft layout file) / Import!B2 (contracts sheet) from a link or ID
function maintAction_(b) {
  const fail = function (msg) { return JSON.stringify({ postError: msg }); };
  if (b.action === 'maint') { const m = maintState_(); return JSON.stringify({ maintenance: m.on, by: m.by, at: m.at }); }
  if (!resolveWho_(b.discordId, b.roles).admin) return fail('This is for Admins only.');
  const ss = SpreadsheetApp.openById(sheetId_());
  const by = String(b.postedBy || '').slice(0, 100);
  // Switching maintenance on or off, and restoring, are limited to the people in Script Property MAINT_OWNERS
  // (Discord ids, comma separated). Empty = every Admin. Other Admins can still see the site and take backups.
  const owners = String(PropertiesService.getScriptProperties().getProperty('MAINT_OWNERS') || '').split(/[\s,]+/).filter(Boolean);
  const isOwner = !owners.length || owners.indexOf(String(b.discordId || '').trim()) >= 0;
  const state = function (extra) {
    const m = maintState_();
    return JSON.stringify(Object.assign({ maint: { on: m.on, by: m.by, at: m.at }, maintOwner: isOwner, backups: listBackups_(ss), sheets: readImportLinks_(ss) }, extra || {}));
  };
  if ((b.action === 'maintset' || b.action === 'restore') && !isOwner) return fail('Only the maintenance owner can switch maintenance mode or restore a backup.');
  if (b.action === 'adminstate') return state();
  if (b.action === 'sheetsset') {
    const r = setImportLinks_(ss, b, by);
    return r.error ? fail(r.error) : state({ sheetsMsg: r.msg });
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return fail('Busy, try again in a moment.');
  let prune = null;
  try {
    if (b.action === 'maintset') {
      const props = PropertiesService.getScriptProperties();
      if (b.on === true) {
        if (!maintState_().on) {
          props.setProperty('MAINT', JSON.stringify({ by: by, at: utcStamp_() }));      // flag first: no save can slip in after the backup
          try { takeBackup_(ss, 'Maintenance switched on', by); }
          catch (e) {   // no backup, no maintenance: put the site back and say why
            props.deleteProperty('MAINT');
            return fail('Maintenance was NOT switched on because the backup failed: ' + String(e && e.message || e));
          }
        }
        return state();
      }
      if (b.on !== false) return fail('Unknown request.');
    } else if (b.action === 'backupnow') {
      takeBackup_(ss, 'Manual backup', by);
      return state();
    } else if (b.action === 'restore') {
      if (!maintState_().on) return fail('Switch maintenance mode on first. A restore replaces the live Trade Board.');
      const r = restoreBackup_(ss, String(b.name || ''), by);
      if (r.error) return fail(r.error);
    } else if (b.action === 'prunerun') {
      if (b.force === true) takeBackup_(ss, 'Before cleanup (run anyway)', by);   // it skips the safety stop: keep an undo point
    } else {
      return fail('Unknown action.');
    }
  } finally {
    lock.releaseLock();
  }
  // Outside the lock (the cleanup takes it itself): drop posts for picks the GM no longer owns, so the board
  // is current before anyone can post again.
  if (b.action === 'restore' || b.action === 'prunerun' || (b.action === 'maintset' && b.on === false)) {
    prune = pruneNow_(b.action === 'prunerun' && b.force === true);
  }
  if (b.action === 'maintset') PropertiesService.getScriptProperties().deleteProperty('MAINT');
  return state({ prune: prune });
}

// ---- Season sheets (Admin tab): the draft layout file (Import!B1) and the contracts sheet (Import!B2) ----
// The Admin tab edits those two cells, so nothing is kept in this file or in Script Properties. SHEET_ID (this
// spreadsheet) is not touched. A new draft layout file must be allowed once in the sheet (IMPORTRANGE asks).
function readImportLinks_(ss) {
  const iSh = ss.getSheetByName(TAB_IMPORT);
  if (!iSh) return { layout: '', contracts: '' };
  return { layout: String(iSh.getRange('B1').getDisplayValue()).trim(), contracts: String(iSh.getRange('B2').getDisplayValue()).trim() };
}
function sheetIdFrom_(v) {
  const s = String(v || '').trim();
  const m = s.match(/\/d\/([A-Za-z0-9_-]{20,})/);
  if (m) return m[1];
  return /^[A-Za-z0-9_-]{20,}$/.test(s) ? s : '';
}
// b.layout / b.contracts: a link or ID; omitted or '' = leave as is. Checks the script can open the sheet first.
function setImportLinks_(ss, b, by) {
  const iSh = ss.getSheetByName(TAB_IMPORT);
  if (!iSh) return { error: 'The "' + TAB_IMPORT + '" tab was not found in the Draft Board sheet.' };
  const todo = [['layout', 'B1', 'draft layout file'], ['contracts', 'B2', 'contracts sheet']].filter(function (x) { return String(b[x[0]] || '').trim(); });
  if (!todo.length) return { error: 'Enter a link or ID for at least one sheet.' };
  const found = [];
  for (let i = 0; i < todo.length; i++) {
    const id = sheetIdFrom_(b[todo[i][0]]);
    if (!id) return { error: 'The ' + todo[i][2] + ' is not a Google Sheets link or ID.' };
    let name;
    try { name = SpreadsheetApp.openById(id).getName(); }
    catch (e) { return { error: 'Cannot open the ' + todo[i][2] + '. Share it with the Google account that runs this script, then try again.' }; }
    found.push({ cell: todo[i][1], key: todo[i][0], url: 'https://docs.google.com/spreadsheets/d/' + id + '/edit', name: name, label: todo[i][2] });
  }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return { error: 'Busy, try again in a moment.' };
  try {
    found.forEach(function (f) { iSh.getRange(f.cell).setValue(f.url); });
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  const cache = CacheService.getScriptCache();
  cache.remove('dba_season');
  cache.remove(CACHE_KEY);   // the next read rebuilds from the new files
  return { msg: 'Saved: ' + found.map(function (f) { return f.label + ' = ' + f.name; }).join('; ') + '. If the Draft Board tabs show #REF!, open the sheet and click Allow access on the import.' };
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

  // Players with their team: [player, GM, team, tier, RSC ID] (player trades in Trade Check)
  let players = [], playersError = '';
  try { players = readPlayers_(gms); } catch (e) { playersError = String(e && e.message || e).slice(0, 200); }   // optional; never break the data read
  if (!playersError && !players.length) playersError = 'No rostered players matched a Draft Board GM.';

  // Trade Board postings: [GM, type, tier, round, pick, toRound, toPick] ('' = any / same).
  // Posts for picks the GM no longer owns are left out at once (see readBoard_); the cleanup removes them later.
  const board = readBoard_(ss, { picks: picks, errorCells: errorCells });

  // Notes per GM (tab "Trade Notes")
  let notes = {};
  try { notes = readNotes_(ss); } catch (e) { /* optional */ }

  return {
    v: 1,
    builtAt: Date.now(),
    season: season,
    tiers: tiers,
    gms: gms,
    picks: picks,
    colors: TIER_COLORS,
    errorCells: errorCells,
    posts: board.posts,
    hiddenPosts: board.hidden,
    postsAt: board.at,
    notes: notes,
    players: players,
    playersError: playersError
  };
}

// Rostered players from the contracts sheet (the link in Import!B2): [player, GM, team, tier, RSC ID].
// Contracts columns: A RSC ID, B Player, C Franchise, D Team, G Status, J Tier. The GM is found through the
// Franchises tab (franchise -> GM name), else by the franchise name on the Draft Board.
const PLAYER_STATUSES = ['Rostered'];
function readPlayers_(gms) {
  const ss = contractsBook_();
  const rows = function (name, cols) {
    const s = ss.getSheetByName(name);
    if (!s) throw new Error('The contracts sheet has no "' + name + '" tab.');
    return s.getLastRow() < 2 ? [] : s.getRange(2, 1, s.getLastRow() - 1, cols).getDisplayValues();
  };
  const byFr = function (f) { return gms.filter(function (x) { return norm_(x[3]) === norm_(f); })[0]; };
  const gmOfFranchise = {};
  rows(TAB_FRANCHISES, 2).forEach(function (r) {
    const g = byFr(r[0]) || gms.filter(function (x) { return norm_(x[0]) === norm_(r[1]); })[0];
    if (norm_(r[0]) && g) gmOfFranchise[norm_(r[0])] = g[0];
  });
  const out = [];
  rows(TAB_CONTRACTS, 10).forEach(function (r) {
    const name = String(r[1]).trim(), status = String(r[6]).trim();
    if (!name || PLAYER_STATUSES.indexOf(status) < 0) return;
    const g = byFr(r[2]);
    const gm = gmOfFranchise[norm_(r[2])] || (g ? g[0] : '');
    if (!gm) return;                                            // not on a Draft Board GM's franchise
    out.push([name, gm, String(r[3]).trim(), String(r[9]).trim(), String(r[0]).trim()]);
  });
  return out;
}

// The Trade Board postings as [gm, type, tier, round, pick, toRound, toPick] rows.
function readPosts_(ss) { return readBoard_(ss).posts; }

// {posts, hidden, at}. With pick data ({picks, errorCells}, as in the cached data) the posts the cleanup would remove
// are left out (hidden = how many): a traded pick's post disappears from the site as soon as Picks Data shows the
// trade, instead of at the next cleanup. Nothing is deleted here, and nothing is hidden when the picks look wrong
// (see hideStale_). at = when the posts were read: every new copy of the data has a later one, so the page can
// ignore an older copy that reaches it late.
function readBoard_(ss, pickData) {
  const posts = [];
  let hidden = 0;
  try {
    const bSh = blockSheet_(ss);
    if (bSh) {
      const rows = blockRange_(bSh, false).getDisplayValues();
      const skip = pickData ? hideStale_(pickData, rows) : {};
      rows.forEach(function (r, i) {
        const g = r[0].trim(), ty = r[1].trim(), t = r[2].trim(), rd = num_(r[3]);
        if (!(g && BLOCK_TYPES.indexOf(ty) >= 0 && t && rd !== '')) return;
        if (skip[i]) { hidden++; return; }
        posts.push([g, ty, t, rd, num_(r[4]), num_(r[5]), num_(r[6])]);
      });
    }
  } catch (e) { /* optional; never break the data read */ }
  return { posts: posts, hidden: hidden, at: Date.now() };
}

// Row indexes (of the posting rows) to hide: exactly what the cleanup would remove (stalePosts_), under the same
// safety stops. Hides nothing when Picks Data has error cells, has far fewer picks than the last good cleanup, or when
// more than half of the posts (and more than 10) would go: then everything shows, as before.
function hideStale_(pickData, rows) {
  const out = {};
  try {
    const picks = pickData.picks;
    if (!Array.isArray(picks) || !picks.length || pickData.errorCells) return out;
    const prev = Number(PropertiesService.getScriptProperties().getProperty('PRUNE_PICKS')) || 0;
    if (prev && picks.length < prev * PRUNE_MIN_SHARE) return out;
    const res = stalePosts_(picks, rows);
    if (res.stale.length > PRUNE_MAX_FREE && res.stale.length > res.real * PRUNE_MAX_SHARE) return out;
    res.stale.forEach(function (i) { out[i] = true; });
  } catch (e) { /* when in doubt, show everything */ }
  return out;
}

// After a Trade Board save: put the fresh postings and Notes into the cached data instead of
// rebuilding everything (the picks, tiers and totals did not change). Falls back to a normal rebuild
// on the next read when nothing is cached. builtAt is kept, so the picks still refresh on schedule.
function refreshBoard_(ss) {
  const cache = CacheService.getScriptCache();
  try {
    const json = readCache_(cache, CACHE_KEY);
    if (json) {
      const d = JSON.parse(json);
      const board = readBoard_(ss, { picks: d.picks, errorCells: d.errorCells });
      d.posts = board.posts;
      d.hiddenPosts = board.hidden;
      d.postsAt = board.at;
      d.notes = {};
      try { d.notes = readNotes_(ss); } catch (e) { /* optional */ }
      const out = JSON.stringify(d);
      writeCache_(cache, CACHE_KEY, out, FRESH_SECONDS);
      writeCache_(cache, CACHE_KEY + '_bak', out, BACKUP_SECONDS, 'b');
      return;
    }
  } catch (e) { /* fall through to a rebuild */ }
  cache.remove(CACHE_KEY + '_ptr');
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
  checkSetup_(d);
}

// Trade Board setup checks, called by testRead. Each line says what to fix.
function checkSetup_(d) {
  const ss = SpreadsheetApp.openById(sheetId_());
  const bSh = blockSheet_(ss);
  Logger.log('Trade Board tab: %s', bSh ? bSh.getName() + ' (' + bSh.getMaxRows() + ' rows, ' + bSh.getMaxColumns() + ' columns; grows to ' + (BLOCK_FIRST_ROW - 1 + BLOCK_MAX_ROWS) + ' x ' + BLOCK_BY_COL + ' on the first save or by setupTabs)' : 'NOT FOUND');
  Logger.log('Trade Notes tab: %s', ss.getSheetByName(TAB_NOTES) ? 'yes' : 'not yet (made automatically, or by setupTabs)');
  const roles = readFranchiseRoles_(ss);
  Logger.log('Franchise Roles tab: %s rows', roles.length || 'MISSING OR EMPTY (run setupTabs once)');
  const frs = {}; d.gms.forEach(function (g) { if (g[3]) frs[norm_(g[3])] = g[3]; });
  const have = {}; roles.forEach(function (r) { have[norm_(r[0])] = 1; });
  const noRole = Object.keys(frs).filter(function (k) { return !have[k]; }).map(function (k) { return frs[k]; });
  const noGm = roles.filter(function (r) { return !frs[norm_(r[0])]; }).map(function (r) { return r[0]; });
  Logger.log('Franchises on the Draft Board with no role row: %s', noRole.length ? noRole.join(', ') : 'none');
  Logger.log('Franchise Roles rows not on the Draft Board (renamed?): %s', noGm.length ? noGm.join(', ') : 'none');
  const gmNames = {}; d.gms.forEach(function (g) { gmNames[norm_(g[0])] = 1; });
  const viaBackup = roles.filter(function (r) { return !frs[norm_(r[0])] && r[2] && gmNames[norm_(r[2])]; }).map(function (r) { return r[0]; });
  if (viaBackup.length) Logger.log('  These still work through the backup GM name; update their franchise name on the tab: %s', viaBackup.join(', '));
  try {
    const cs = contractsBook_();
    const mms = cs.getSheetByName(TAB_MMS);
    Logger.log('Contracts sheet: %s (MMS rows: %s)', cs.getName(), mms ? mms.getLastRow() - 1 : 'NO MMS TAB');
    if (mms && mms.getLastRow() > 1) {
      const ids = mms.getRange(2, 3, mms.getLastRow() - 1, 1).getDisplayValues().map(function (r) { return String(r[0]).trim(); }).filter(Boolean);
      const good = ids.filter(function (v) { return /^\d{17,19}$/.test(v); }).length;
      Logger.log('MMS Discord IDs that look right (17-19 digits): %s of %s%s', good, ids.length, good < ids.length ? '  <-- some are damaged (scientific notation?); those people cannot be linked' : '');
    }
    const fr = cs.getSheetByName(TAB_FRANCHISES);
    if (fr && fr.getLastRow() > 1) {
      const miss = fr.getRange(2, 1, fr.getLastRow() - 1, 1).getDisplayValues().map(function (r) { return r[0].trim(); })
        .filter(function (f) { return f && !frs[norm_(f)]; });
      Logger.log('Contracts Franchises not found on the Draft Board: %s', miss.length ? miss.join(', ') : 'none');
    }
  } catch (e) {
    Logger.log('Contracts sheet NOT readable (GMs cannot be linked until it is): %s', e && e.message || e);
  }
  try {
    const pl = readPlayers_(d.gms);
    Logger.log('Players for Trade Check: %s rostered players on %s GMs%s', pl.length, Object.keys(pl.reduce(function (a, r) { a[r[1]] = 1; return a; }, {})).length, d.playersError ? '  (cached data says: ' + d.playersError + ')' : '');
  } catch (e) {
    Logger.log('Players for Trade Check could NOT be read: %s', e && e.message || e);
  }
}

/**
 * Run ONCE from the editor (safe to run again, it never overwrites). Makes the "Franchise Roles"
 * tab (the 28 franchise roles as of S27) and "Trade Notes", and grows the Trade Board tab to
 * 1000 rows with a Posted by column. After a franchise is renamed, edit its name on Franchise
 * Roles (the Role ID stays).
 */
function setupTabs() {
  const ss = SpreadsheetApp.openById(sheetId_());
  // ONE-TIME STARTING VALUES (S27), used only if the Franchise Roles tab does not exist yet.
  // After that the TAB is the source of truth: edit franchise names there, not here.
  const gmBy = {};
  try { JSON.parse(getData(false)).gms.forEach(function (g) { if (g[3]) gmBy[norm_(g[3])] = g[0]; }); } catch (e) { /* GM column stays empty */ }
  const seed = [
    ['Art Club', '400098109432266752'], ['Buggin Out', '400098135382163468'], ['D20', '445712622055325702'],
    ['Dwarf Haven', '445712465347739648'], ['Fifty-Fifty Pizzeria', '400098132660060160'], ['Inconveniences', '479839341422837788'],
    ['Mach Velocity', '790833809947623435'], ['Minty Fresh', '408448246386524172'], ['Mythical', '528047617427636244'],
    ['Pawverse', '567355681514979358'], ['Remove Before Flight', '611421288329773056'], ['Safari', '831005877351219211'],
    ['Shark Attack', '567358073426018329'], ['Shell Corp', '611215186799624196'], ['The Bear Den', '528459015009599498'],
    ['The Casino', '400098157071040522'], ['The Cosmos', '408447111403929600'], ['The Elements', '408447950038237204'],
    ['The Jungle', '400098134677782528'], ["The King's Court", '408445772242354196'], ['The Quad Dynasty', '567353173660926016'],
    ['The Rising', '400098107246903307'], ['The Romp', '611787904468910090'], ['The Shadows', '400098110073733121'],
    ['The Shrine', '832096237171245116'], ['The Sovereign', '408447121469997057'], ['Tyrants of the Sea', '526970418406359060'],
    ['Venom Lab', '408448253408051211']
  ].map(function (x) { return [x[0], x[1], gmBy[norm_(x[0])] || '']; });
  let r = ss.getSheetByName(TAB_ROLES);
  if (!r) {
    r = ss.insertSheet(TAB_ROLES);
    r.getRange(1, 1, 1, 3).setValues([['Franchise', 'Role ID', 'GM (backup if the franchise is renamed)']]);
    r.getRange(2, 2, seed.length, 1).setNumberFormat('@');   // keep the 18-digit ids as text
    r.getRange(2, 1, seed.length, 3).setValues(seed);
    r.setFrozenRows(1);
    r.setColumnWidth(1, 220); r.setColumnWidth(2, 190); r.setColumnWidth(3, 260);
    Logger.log('Made %s with %s franchises.', TAB_ROLES, seed.length);
  } else Logger.log('%s already exists, left as is.', TAB_ROLES);
  if (!ss.getSheetByName(TAB_NOTES)) {
    const n = ss.insertSheet(TAB_NOTES);
    n.getRange(1, 1, 1, 4).setValues([['GM', 'Notes', 'Updated by', 'Updated at']]);
    n.setFrozenRows(1);
    Logger.log('Made %s.', TAB_NOTES);
  }
  const b = blockSheet_(ss);
  if (b) {
    blockRange_(b, true);
    if (BLOCK_BY_COL && !String(b.getRange(3, BLOCK_BY_COL).getDisplayValue()).trim()) b.getRange(3, BLOCK_BY_COL).setValue('Posted by');
    Logger.log('Trade Board tab is now %s rows x %s columns.', b.getMaxRows(), b.getMaxColumns());
  }
}
