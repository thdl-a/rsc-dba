// Every inline <script> in public/index.html must at least compile.
// A syntax error stops the whole page script (the page then hangs on "Loading...").
//   node --test test/
// The same file runs in both repos.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const scripts = [...HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);

test('index.html has inline scripts', () => {
  assert.ok(scripts.length >= 2);
});

scripts.forEach((src, i) => {
  test('inline script #' + (i + 1) + ' compiles', () => {
    assert.doesNotThrow(() => new vm.Script(src, { filename: 'index.html#script' + (i + 1) }));
  });
});

// Trade Board add form: trading up goes to the same or an earlier round, trading down to the same or a later one.
// (Only the Trade Hub has these helpers; the check is skipped where they do not exist.)
const dirSrc = HTML.match(/function toRoundOk[\s\S]*?\r?\n}\r?\n/);
test('add form direction rules (LTU up / LTD down)', { skip: !dirSrc }, () => {
  const ctx = { D: { own: { 'Me|Master|2': [29, 40] } } };
  vm.runInNewContext(dirSrc[0].replace(/^/, '') + '\nthis.r=toRoundOk;this.p=toPickOk;', ctx);
  const { r, p } = ctx;
  assert.equal(r('LTU', 2, 1), true);
  assert.equal(r('LTU', 2, 2), true);
  assert.equal(r('LTU', 2, 3), false);
  assert.equal(r('LTD', 2, 3), true);
  assert.equal(r('LTD', 2, 1), false);
  assert.equal(r('LTU', '', 5), true);
  // same round, a specific pick: LTU needs a lower number, LTD a higher one
  assert.equal(p('LTU', 2, 29, '', 20, 'Me', 'Master'), true);
  assert.equal(p('LTU', 2, 29, '', 35, 'Me', 'Master'), false);
  assert.equal(p('LTD', 2, 29, '', 35, 'Me', 'Master'), true);
  assert.equal(p('LTD', 2, 29, '', 20, 'Me', 'Master'), false);
  // any pick: LTU may go below the worst pick owned, LTD above the best
  assert.equal(p('LTU', 2, '', '', 35, 'Me', 'Master'), true);
  assert.equal(p('LTU', 2, '', '', 45, 'Me', 'Master'), false);
  assert.equal(p('LTD', 2, '', '', 30, 'Me', 'Master'), true);
  assert.equal(p('LTD', 2, '', '', 10, 'Me', 'Master'), false);
  // a different round: any pick is fine
  assert.equal(p('LTU', 2, 29, 1, 60, 'Me', 'Master'), true);
});

// The demo has a way back to the sign-in page (an item in the account menu).
test('demo mode: the account menu has an "Exit demo and sign in" link to /', { skip: !/function shareLink\(\)|demoLoad/.test(HTML) }, () => {
  assert.match(HTML, /if \(DEMO\) \$\('signout'\)\.innerHTML = '<a class="exitdemo" href="\/">Exit demo and sign in<\/a>'/);
});
