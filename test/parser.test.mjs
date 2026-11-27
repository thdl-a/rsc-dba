// Tests for the paste parser in public/index.html (the block between BEGIN PARSER and END PARSER).
//   node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const block = HTML.slice(HTML.indexOf('// BEGIN PARSER'), HTML.indexOf('// END PARSER'));
assert.ok(block.includes('function parseTrades'), 'parser block not found');
const parseTrades = new Function(block + '\nreturn parseTrades;')();

const TIERS = ['Legend', 'Premier', 'Master', 'Elite', 'Veteran', 'Rival', 'Challenger', 'Prospect', 'Contender', 'Amateur'];
const parse = (t) => parseTrades(t, TIERS).rows;
const entries = (t) => parse(t).filter((r) => r.kind === 'entry').map((r) => r.e);

test('heading sets the type for the lines under it', () => {
  const e = entries('LTF:\nRival 2nd\nChallenger 3rd\n\nLTA:\nMaster 3rd (68)');
  assert.deepEqual(e, [
    { type: 'LTF', tier: 'Rival', round: 2, pick: '', toRound: '', toPick: '' },
    { type: 'LTF', tier: 'Challenger', round: 3, pick: '', toRound: '', toPick: '' },
    { type: 'LTA', tier: 'Master', round: 3, pick: 68, toRound: '', toPick: '' }
  ]);
});

test('headings: LTTU, Lttd, LTF without a colon, any case', () => {
  for (const h of ['LTTU:', 'LTTU', 'Lttu', 'lttu :', 'LTU:']) {
    const r = parse(h + '\nMaster 2nd (29)');
    assert.equal(r.length, 1, h);
    assert.equal(r[0].e.type, 'LTU', h);
  }
  assert.equal(parse('LTTD\nElite 1st (9)')[0].e.type, 'LTD');
  assert.equal(parse('Lttf\nElite 1st')[0].e.type, 'LTF');
  assert.equal(parse('LTTA:\nElite 1st (3)')[0].e.type, 'LTA');
});

test('round written as 2nd, 2nd Round, 2, any case; tier any case', () => {
  for (const l of ['Master 2nd (29)', 'master 2nd round (29)', 'MASTER 2 (29)', 'Master 2nd Round(29)']) {
    const e = entries('LTU:\n' + l);
    assert.deepEqual(e, [{ type: 'LTU', tier: 'Master', round: 2, pick: 29, toRound: '', toPick: '' }], l);
  }
});

test('arrows: -> --> → and a destination round, with or without a pick', () => {
  for (const l of ['Rival 2nd (30) -> 1st', 'Rival 2nd (30) --> 1st', 'Rival 2nd (30)->1st', 'Rival 2nd (30) → 1st', 'Rival 2nd (30) -> Rival 1st']) {
    assert.deepEqual(entries('LTU:\n' + l), [{ type: 'LTU', tier: 'Rival', round: 2, pick: 30, toRound: 1, toPick: '' }], l);
  }
  assert.deepEqual(entries('LTD:\nMaster 3rd (51) -> 4th (80)'), [{ type: 'LTD', tier: 'Master', round: 3, pick: 51, toRound: 4, toPick: 80 }]);
});

test('an arrow under LTF or LTA is an error; so is a different tier', () => {
  assert.equal(parse('LTF:\nRival 2nd -> 1st')[0].kind, 'error');
  assert.equal(parse('LTA:\nRival 2nd (30) -> 1st')[0].kind, 'error');
  const r = parse('LTU:\nRival 2nd (30) -> Master 1st');
  assert.equal(r[0].kind, 'error');
  assert.match(r[0].msg, /one tier/);
});

test('a trade line with no heading above it is an error; blank and separator lines are skipped', () => {
  const r = parse('Rival 2nd\n\n-\n---\nLTF:\nRival 3rd');
  assert.equal(r[0].kind, 'error');
  assert.match(r[0].msg, /heading/);
  assert.equal(r.length, 2);
  assert.equal(r[1].kind, 'entry');
});

test('lines it cannot read are reported (not guessed) with their line number', () => {
  const r = parse('LTF:\nRival 2nd\nFutures\nAnything Rival\nBronze 3rd');
  assert.deepEqual(r.map((x) => x.kind), ['entry', 'unread', 'unread', 'unread']);
  assert.deepEqual(r.slice(1).map((x) => [x.n, x.raw]), [[3, 'Futures'], [4, 'Anything Rival'], [5, 'Bronze 3rd']]);
});

test('Windows line endings and extra spaces', () => {
  const e = entries('LTF:\r\n  Rival   2nd  \r\nLTA:\r\nMaster 3rd ( 68 )\r\n');
  assert.equal(e.length, 1);                                     // "( 68 )" with spaces inside is not the format
  assert.equal(e[0].tier, 'Rival');
});

test('empty input and no tier list', () => {
  assert.deepEqual(parse(''), []);
  assert.deepEqual(parseTrades('LTF:\nRival 2nd', []).rows.map((r) => r.kind), ['unread']);
});

// The real lines GMs paste (trade_board_formats.txt): after Phase 1 every line is either read or
// reported, never guessed. Phase 2 reads more of these; this pins what Phase 1 does with them.
test('real-world samples: the plain "Tier Round (pick)" lines are read', () => {
  const sample = [
    'LTTD:', 'Premier 1st (14)', 'Premier 2nd (22)', 'Master 2nd Round (35)', 'Rival 1st (15)', 'Challenger 3rd (54)',
    '', 'LTTU:', 'Veteran 1st (6)', 'Elite 1st (12)', '', 'LTTA:', 'Master 3rd (68)', 'Rival 4th (85)', '', 'LTTF:', 'Rival 2nd'
  ].join('\n');
  const r = parse(sample);
  assert.ok(r.every((x) => x.kind === 'entry'), JSON.stringify(r.filter((x) => x.kind !== 'entry')));
  assert.equal(r.length, 10);
});

test('tier short forms: Prem, Vet, Chally, Ammy, Tendy, Prosp read as the full tier (any case)', () => {
  const e = entries('LTF:\nPrem 2nd\nvet 3rd\nCHALLY 1st\nAmmy 2nd (14)\nTendy 4th\nProsp 5th\nLegend 1st');
  assert.deepEqual(e.map((x) => x.tier), ['Premier', 'Veteran', 'Challenger', 'Amateur', 'Contender', 'Prospect', 'Legend']);
  const m = entries('LTD:\nChally 2nd (50) -> Challenger 3rd');
  assert.equal(m.length, 1); assert.equal(m[0].tier, 'Challenger');
  const x = parse('LTD:\nPrem 2nd -> Vet 3rd');
  assert.equal(x[0].kind, 'error');                       // still one tier only
  assert.equal(parseTrades('LTF:\nChally 1st', ['Rival']).rows[0].kind, 'unread');   // alias only when the tier exists
});
