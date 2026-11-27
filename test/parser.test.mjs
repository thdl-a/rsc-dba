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
  assert.equal(e.length, 2);
  assert.equal(e[0].tier, 'Rival');
  assert.equal(e[1].pick, 68);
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

// ---- Phase 2: the other ways GMs write their lists --------------------------------------------
// A small fake draft: Elite round 1 picks 1-12 are pick-in-round 1-12, and so on.
const pickAt = (t, r, n) => (n >= 1 && n <= 12 ? (r - 1) * 12 + n : 0);
const parse2 = (t) => parseTrades(t, TIERS, { pickAt }).rows;
const one = (t) => { const r = parse2(t); assert.equal(r.length, 1, JSON.stringify(r)); assert.equal(r[0].kind, 'entry', JSON.stringify(r)); return r[0].e; };

test('the heading can start the line, and it carries on to the lines under it', () => {
  assert.deepEqual(one('LTTU prosp 1st (10)'), { type: 'LTU', tier: 'Prospect', round: 1, pick: 10, toRound: '', toPick: '' });
  assert.deepEqual(one('LTTD: Elite 1st (11)'), { type: 'LTD', tier: 'Elite', round: 1, pick: 11, toRound: '', toPick: '' });
  const r = parse2('LTTF: Rival 4th\nMaster 3rd');
  assert.deepEqual(r.map((x) => x.e.type + ' ' + x.e.tier), ['LTF Rival', 'LTF Master']);
});

test('the round can come first, with round / rd, and Round 2 / Rd 2', () => {
  for (const l of ['1st Round Rival (18)', '1st rd Rival (18)', 'Rival 1st rd (18)', 'Rival Round 1 (18)', 'rival rd 1 (18)', 'Rival 1st round (18)']) {
    assert.deepEqual(one('LTU:\n' + l), { type: 'LTU', tier: 'Rival', round: 1, pick: 18, toRound: '', toPick: '' }, l);
  }
});

test('several picks or rounds on one line give one entry each', () => {
  assert.deepEqual(parse2('LTU:\nVeteran 1st (6, 7)').map((x) => x.e.pick), [6, 7]);
  assert.deepEqual(parse2('LTU:\nVeteran 1st (6 & 7)').map((x) => x.e.pick), [6, 7]);
  assert.deepEqual(parse2('LTF:\nRival 1st or 2nd').map((x) => x.e.round), [1, 2]);
  assert.deepEqual(parse2('LTF:\nRival 1st, 2nd and 3rd').map((x) => x.e.round), [1, 2, 3]);
  const r = parse2('LTA:\nRival 1st or 2nd (14)');
  assert.equal(r[0].kind, 'error'); assert.match(r[0].msg, /one round/);
});

test('an ordinal in brackets is the pick in the round, turned into the overall pick', () => {
  assert.equal(one('LTD:\nElite 1st (3rd)').pick, 3);
  assert.equal(one('LTU:\nVeteran 2nd (12th)').pick, 24);
  assert.deepEqual(one('Lttd\n3rd rd prem (3rd pick in rd)'), { type: 'LTD', tier: 'Premier', round: 3, pick: 27, toRound: '', toPick: '' });
  const r = parse2('LTD:\nElite 1st (20th)');
  assert.equal(r[0].kind, 'error'); assert.match(r[0].msg, /Elite round 1 has no 20th pick/);
  assert.equal(parseTrades('LTD:\nElite 1st (3rd)', TIERS).rows[0].kind, 'error');   // no draft to look it up in
});

test('moves: "into the 3rd", -> with a tier, -> 3rd (2nd) as the pick to move into', () => {
  assert.deepEqual(one('LTD:\nChally 2nd (49) into the 3rd'), { type: 'LTD', tier: 'Challenger', round: 2, pick: 49, toRound: 3, toPick: '' });
  assert.deepEqual(one('LTU:\nMaster 3rd (51) -> Master 2nd'), { type: 'LTU', tier: 'Master', round: 3, pick: 51, toRound: 2, toPick: '' });
  assert.deepEqual(one('LTU:\nRival 3rd (30) -> 2nd (2nd)'), { type: 'LTU', tier: 'Rival', round: 3, pick: 30, toRound: 2, toPick: 14 });
  assert.deepEqual(one('LTU:\nRival 2nd -> 1st Round Rival'), { type: 'LTU', tier: 'Rival', round: 2, pick: '', toRound: 1, toPick: '' });
  assert.equal(parse2('LTF:\nRival 2nd into the 1st')[0].kind, 'error');
});

test('remarks in brackets and trailing * are left out and reported, not read as picks', () => {
  const r = parse2('LTU:\nProspect 1st (16) (might be a keeper)');
  assert.equal(r[0].kind, 'entry'); assert.equal(r[0].e.pick, 16); assert.deepEqual(r[0].ignored, ['(might be a keeper)']);
  const s2 = parse2('LTD:\nChallenger 2nd (46) -> 3rd**');
  assert.equal(s2[0].e.toRound, 3); assert.deepEqual(s2[0].ignored, ['**']);
  const t = parse2('LTF:\nRival 2nd (any)');
  assert.equal(t[0].e.pick, ''); assert.deepEqual(t[0].ignored, ['(any)']);
});

test('text copied with markdown escapes still reads (--\\> and \\-)', () => {
  assert.equal(one('LTD:\nElite 4th --\\> 5th').toRound, 5);
  assert.equal(parse2('LTD:\n\\-\nElite 4th').length, 1);
});

test('vague lines are never guessed: they stay "not understood" for Notes', () => {
  for (const l of ['Legend: All Picks', 'Anything Rival', 'Anywhere you want', 'Any other open picks', '6ths in Master, Veteran, Rival', 'Rival 2nd and Master 3rd', 'Futures']) {
    assert.deepEqual(parse2('LTA:\n' + l).map((x) => x.kind), ['unread'], l);
  }
});

test('your trade_board_formats.txt: every line is read except the vague ones', () => {
  const txt = readFileSync(new URL('./fixtures/trade_board_formats.txt', import.meta.url), 'utf8');
  const r = parse2(txt);
  const bad = r.filter((x) => x.kind === 'error');
  assert.deepEqual(bad, [], JSON.stringify(bad));
  const unread = r.filter((x) => x.kind === 'unread').map((x) => x.raw);
  assert.deepEqual(unread, ['Anything Rival', 'Futures', 'Legend: All Picks', 'Premier: All Picks', 'Anywhere you want', 'Futures',
    'Any other open picks', 'Any other keepers', '6ths in Master, Veteran, Rival, Prospect, Contender']);
  const es = r.filter((x) => x.kind === 'entry');
  assert.ok(es.length >= 130, 'entries: ' + es.length);
  // spot checks
  const find = (n) => es.filter((x) => x.n === n).map((x) => x.e);
  const lines = txt.split(/\r?\n/);
  const at = (s) => lines.findIndex((l) => l.trim() === s) + 1;
  assert.deepEqual(find(at('Veteran 1st (6, 7)')).map((e) => e.pick), [6, 7]);
  assert.deepEqual(find(at('Elite 1st (3rd)'))[0], { type: 'LTD', tier: 'Elite', round: 1, pick: 3, toRound: '', toPick: '' });
  assert.deepEqual(find(at('Rival 1st or 2nd')).map((e) => e.type + e.round), ['LTF1', 'LTF2']);
  assert.equal(find(at('LTTF prem 3rd'))[0].type, 'LTF');
});
