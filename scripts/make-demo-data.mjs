// Generates public/demo-data.json: invented sample data for the /demo page.
// Nothing here comes from the real sheet. The output has exactly the shape
// that build_() in Code.gs returns, so the page runs on it unchanged.
//
//   node scripts/make-demo-data.mjs
//
// Seeded, so the output is the same every run unless this file changes.

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const OUT = fileURLToPath(new URL('../public/demo-data.json', import.meta.url));

// ---- seeded random --------------------------------------------------------
let seed = 99;
function rand() { // mulberry32
  seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = (a) => a[Math.floor(rand() * a.length)];
const chance = (p) => rand() < p;
function shuffle(a) { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

// ---- invented names -------------------------------------------------------
const A = ['Quiet', 'Turbo', 'Lucky', 'Frosty', 'Mellow', 'Rapid', 'Sneaky', 'Cosmic', 'Salty', 'Fuzzy', 'Brave', 'Lazy',
  'Neon', 'Rusty', 'Sunny', 'Crispy', 'Hollow', 'Mighty', 'Tiny', 'Wild', 'Silent', 'Golden', 'Stormy', 'Clumsy',
  'Jolly', 'Velvet', 'Pixel', 'Spicy', 'Gentle', 'Rogue', 'Dizzy', 'Polar', 'Shadow', 'Static', 'Copper', 'Minty'];
const B = ['Falcon', 'Noodle', 'Otter', 'Comet', 'Pretzel', 'Badger', 'Walrus', 'Rocket', 'Pickle', 'Lynx', 'Muffin', 'Gecko',
  'Panda', 'Waffle', 'Raven', 'Biscuit', 'Moose', 'Tornado', 'Cactus', 'Puffin', 'Mango', 'Viper', 'Llama', 'Kettle',
  'Hornet', 'Dumpling', 'Yeti', 'Parrot', 'Turnip', 'Bison', 'Squid', 'Wombat', 'Pepper', 'Heron', 'Tofu', 'Koala'];
const used = new Set();
function tag() {
  for (;;) {
    const n = pick(A) + pick(B) + (chance(0.25) ? String(Math.floor(rand() * 90) + 10) : '');
    if (!used.has(n)) { used.add(n); return n; }
  }
}
const PLACES = ['Harbor', 'Summit', 'Prairie', 'Canyon', 'Glacier', 'Delta', 'Timber', 'Lagoon', 'Mesa', 'Riverside', 'Ember',
  'Northwind', 'Basalt', 'Driftwood', 'Ironwood', 'Willow', 'Granite', 'Coral', 'Thunder', 'Meadow', 'Cobalt', 'Juniper',
  'Highland', 'Saltmarsh', 'Pinecrest', 'Redrock', 'Bayside', 'Silverlake', 'Duskfall', 'Starlight', 'Foxglove', 'Oakridge'];
const MASCOTS = ['Hawks', 'Rams', 'Owls', 'Sharks', 'Wolves', 'Bears', 'Cranes', 'Lions', 'Foxes', 'Stags', 'Vipers', 'Herons',
  'Bulls', 'Eagles', 'Moose', 'Otters', 'Badgers', 'Lynx', 'Ravens', 'Bison', 'Pumas', 'Gators', 'Kites', 'Mustangs',
  'Orcas', 'Jays', 'Cobras', 'Hornets', 'Yaks', 'Geckos', 'Comets', 'Pilots'];

// ---- league layout --------------------------------------------------------
// Same tier names and colors as the real league (Code.gs TIER_COLORS).
const COLORS = {
  'Legend': '#cccccc', 'Premier': '#d600d6', 'Master': '#8e7cc3', 'Elite': '#6fa8dc', 'Veteran': '#33ffda',
  'Rival': '#93c47d', 'Challenger': '#ffd966', 'Prospect': '#f6b26b', 'Contender': '#e06666', 'Amateur': '#f3a9a9'
};
// [tier, teams, rounds]; highest tier first, mixed team sizes 8 to 32
const LAYOUT = [
  ['Legend', 8, 4], ['Premier', 12, 4], ['Master', 16, 5], ['Elite', 20, 5], ['Veteran', 24, 5],
  ['Rival', 28, 6], ['Challenger', 32, 6], ['Prospect', 30, 6], ['Contender', 22, 5], ['Amateur', 14, 4]
];
const FRANCHISES = 32;

const franchises = shuffle(PLACES).slice(0, FRANCHISES).map((p, i) => ({ fr: p + ' ' + MASCOTS[i], gm: tag() }));

// Totals Calc rows: [GM, #, GM's Tier, Franchise]
const tierNames = LAYOUT.map((t) => t[0]);
const gms = franchises.map((f, i) => [f.gm, i + 1, chance(0.15) ? 'Not Playing' : pick(tierNames), f.fr]);

// Tier Settings rows: [Tier, Teams, Rounds, # of Picks, Rank] (rank: higher = higher tier)
const tiers = LAYOUT.map(([name, teams, rounds], i) => [name, teams, rounds, teams * rounds, LAYOUT.length - i]);

// Picks Data rows: [Tier, Round, Pick #, Pick in round, Origin, Owner, Franchise, Keeper]
const byGm = Object.fromEntries(franchises.map((f) => [f.gm, f]));
const picks = [];
LAYOUT.forEach(([name, teams, rounds]) => {
  const order = shuffle(franchises).slice(0, teams); // draft order inside the tier
  for (let r = 1; r <= rounds; r++) {
    order.forEach((f, i) => {
      const keeper = r <= 2 && chance(0.12) ? tag() : '';
      let owner = f.gm;
      if (!keeper && chance(0.18)) owner = pick(order.filter((o) => o !== f)).gm; // traded pick
      picks.push([name, r, (r - 1) * teams + i + 1, i + 1, f.gm, owner, byGm[owner].fr, keeper]);
    });
  }
});

// ---- Trade Board: [GM, Type, Tier, Round, Pick #, To round, To pick] ('' = any / same round)
const tradable = picks.filter((p) => !p[7]);
const posts = [];
const seen = new Set();
const add = (row) => { const k = row.join('|'); if (!seen.has(k)) { seen.add(k); posts.push(row); } };
const ownedBy = (gm) => tradable.filter((p) => p[5] === gm);
const posters = shuffle(franchises).slice(0, 14).map((f) => f.gm);
posters.forEach((gm, i) => {
  const mine = ownedBy(gm);
  if (!mine.length) return;
  const p = pick(mine), rounds = LAYOUT.find((t) => t[0] === p[0])[2];
  add([gm, 'LTA', p[0], p[1], chance(0.5) ? p[2] : '', '', '']);
  if (i % 2 === 0 && p[1] > 1) add([gm, 'LTU', p[0], p[1], '', chance(0.5) ? p[1] - 1 : '', '']);
  if (i % 3 === 0 && p[1] < rounds) add([gm, 'LTD', p[0], p[1], p[2], p[1] + 1, '']);
  const want = pick(tradable.filter((q) => q[5] !== gm));
  add([gm, 'LTF', want[0], want[1], chance(0.4) ? want[2] : '', '', '']);
});
// a few deliberate two-way matches so "Who matches" has something to show
for (let i = 0; i + 1 < posters.length && i < 6; i += 2) {
  const a = posters[i], b = posters[i + 1];
  const pa = pick(ownedBy(a)), pb = pick(ownedBy(b));
  if (!pa || !pb) continue;
  add([a, 'LTA', pa[0], pa[1], pa[2], '', '']);
  add([b, 'LTF', pa[0], pa[1], pa[2], '', '']);
  add([b, 'LTA', pb[0], pb[1], '', '', '']);
  add([a, 'LTF', pb[0], pb[1], '', '', '']);
}

// Rostered players for Trade Check: [player, GM, team, tier, RSC ID]. Each franchise has teams in three tiers.
const players = [];
franchises.forEach((f, i) => {
  const start = Math.floor(rand() * (tierNames.length - 2));
  for (let k = 0; k < 3; k++) {
    const tier = tierNames[start + k], team = f.fr.split(' ')[1] + ' ' + tier;
    for (let j = 0; j < 3; j++) {
      const name = i === 0 && k === 0 && j === 0 ? '@Demo | Rook \u{1F3C6}' : tag();
      players.push([name, f.gm, team, tier, 'DEMO' + String(players.length + 1).padStart(4, '0')]);
    }
  }
});

// Free agents: no GM, no team
for (let k = 0; k < 6; k++) players.push([tag(), '', '', pick(tierNames), 'DEMO' + String(players.length + 1).padStart(4, '0')]);

const data = {
  v: 1,
  builtAt: Date.UTC(2026, 10, 26, 18, 0, 0), // the page shows the load time in demo mode
  season: 'S99 (Demo)',
  tiers,
  gms,
  picks,
  colors: COLORS,
  errorCells: 0,
  posts,
  players,
  // Notes per GM (anything that is not a trade line)
  notes: {
    [gms[0][0]]: 'Open to player trades too.\nFlexible on rounds for a Challenger 1st.',
    [gms[3][0]]: 'Looking for futures. Will move a 2nd for a 1st plus a player.'
  }
};

writeFileSync(OUT, JSON.stringify(data));
console.log(`Wrote ${OUT}: ${tiers.length} tiers, ${gms.length} GMs, ${picks.length} picks, ${posts.length} Trade Board posts`);
