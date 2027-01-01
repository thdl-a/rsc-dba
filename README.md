# Trade Hub (formerly Draft Board Analyzer)

**Unofficial.** A personal project by w.ntr. It is not run or endorsed by RSC.

Live draft board for RSC 3s management: Trade Board, Trade Check, Pick Finder, GM Picks, Picks by Tier and Total Picks.

- **Live site:** https://dba.rscna.workers.dev/ (sign in with Discord: limited to people with an RSC management role)
- **Live demo:** https://dba.rscna.workers.dev/demo, open to anyone, invented sample data, no sign-in

**Independent of Lineups & Tryouts.** This site has its own repo, Worker and Apps Script project. Deploying or changing it never touches Lineups, and the reverse. The two `worker.js` files started from the same code and have diverged, so a bug fix in one is not copied to the other: make it in each file and test it there. The one shared piece is the deploy script `.clasp-tool\deploy.ps1`; a change to it affects both sites' deploys.

## How it works

```
Browser ──► Cloudflare Worker (worker.js) ──key──► Google Apps Script (Code.gs) ──► Draft Board Analyzer sheet
            sign-in, 30 s cache, cron, /demo      reads the hidden data tabs, writes the Trade Board
```

- **`public/index.html`**: the whole app (one file). All views and Trade Check run in the browser. It loads data from `/api/data` and saves Trade Board changes to `/api/post`.
- **`worker.js`**: a Cloudflare Worker with static assets. It handles Discord sign-in, serves the page, proxies data to and from Apps Script and shares one copy of the data for 30 seconds (**Refresh** bypasses it). After that a visitor waits at most 4 seconds for a fresh copy; if Apps Script is slower they get the last copy (at most 10 minutes old; the page shows its time) and the fresh one follows. Every Apps Script call has a time limit (data 40 s, the maintenance check 5 s, the cron 25 s), so a slow Google never leaves the page hanging; saves have none, so a save is never reported as failed while it may still go through. A Cloudflare cron runs every minute (`triggers` in `wrangler.jsonc`): while someone is online it asks Apps Script to re-read the sheet (`?action=warm`); with nobody online it does nothing. It also serves `/demo`.
- **`Code.gs`**: the Apps Script data endpoint. It reads the sheet, caches the data and saves Trade Board posts. It is pasted into script.google.com and not served from here. The sheet ID is not in the code: it is the Script Property `SHEET_ID`.
- Sheet edits show up without any code change. Sheet edits made outside the site (for example a trade landing in Picks Data) show up within about 1 minute, at most about 2.5 minutes, while someone has the site open: the Worker's cron asks Apps Script every minute to re-read a copy older than 50 s. That is a web-app call, so it does not use the 90 min/day trigger allowance. With nobody online, the every-5-minutes `warmCache` trigger keeps the copy at most about 6 minutes old. **Refresh** reads the sheet at once; saves made on the site show right away. The page refreshes itself quietly every minute while in use (the Refresh button does not change; one failed try shows nothing, two in a row show the usual note), and stops after 30 minutes with no activity (scrolling, typing or clicking starts it again). A refresh never redraws the page under someone who is typing in a box, choosing in a dropdown or holding a click; it waits until they are done. Wide tables keep their scroll position. The page never steps back to an older copy of the posts (each copy carries `postsAt`, when its posts were read). "● N online" counts people whose page checked in during the last 5 minutes; an open page checks in every 2 minutes, also only while in use.

## How auth works

1. A visitor without a session gets a "Sign in with Discord" page.
2. **Sign in** goes to Discord OAuth with the scopes `identify guilds.members.read`. No bot is involved, and nothing is posted to Discord.
3. On the way back, the Worker reads the member's record in the RSC server (`GET /users/@me/guilds/{GUILD_ID}/member`).
   - Not a member (404): no access.
   - Member: access only with at least one role listed in `MGMT_ROLE_IDS`.
   The Discord token is revoked right after this check.
4. The Worker sets an HMAC-signed, `HttpOnly; Secure; SameSite=Lax` cookie holding the Discord id, the username, the member's Discord role ids and an expiry 1 day out (`sessionDays` in the `APP` block of `worker.js`; Lineups uses the same 1). Roles are read again at each sign-in, so a removed role stops working within 1 day; the re-login is silent for people who already approved the app. The session itself is not stored on the server, but other personal data is (see `/privacy`): usernames on posts, Notes, backups and maintenance mode, and Discord ids on the `Manual AGMs` and `AGM Check` tabs. Roles are checked again at the next sign-in, so a removed role takes effect within 3 days at most (Lineups: also 3 days).
5. Apps Script answers only when the Worker's shared key (`GAS_SECRET`) matches. A direct call to the `/exec` link without the key returns `{"error":"unauthorized"}`. The one public call is `?action=season`, which Lineups & Tryouts uses for its header.
6. Trade Board saves record the poster's Discord username in column H of the Trade Board tab. **Clear** and editing any GM's Notes need the Admin Discord role (`ADMIN_ROLE_ID` in `Code.gs`), checked on the server; Clear also asks for a second click. The old `ADMIN_PIN` script property is no longer used and can be deleted.

**What it collects.** `/privacy` (open to everyone, linked as "Privacy Notice" in every footer) says what is collected, where it goes and how long it is kept. The text is `privacyPage()` in `worker.js`: update it in the same commit as any change to what is collected, stored or shared.

**Security headers.** Every response gets `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin` and `X-Frame-Options: DENY`. Pages also get a strict `Content-Security-Policy`: scripts run only if they carry a nonce that is new for every response (the Worker stamps it on each `<script>`), and the page may connect, load images and submit forms only to this site; no other site may frame it. It is a second lock behind the page's own escaping. Keep new page code inside `<script>` tags: inline `onclick="..."` handlers, `javascript:` links and outside URLs are blocked (a test in `test/worker.test.mjs` checks this). Because the nonce changes, pages are never served from a cached copy without asking: the demo and other public pages are `no-cache`, and the signed-in page stays `private, no-store` because it shows the username.

**Where secrets live:** `DISCORD_CLIENT_SECRET`, `SESSION_SECRET` and `GAS_SECRET` are Cloudflare Worker secrets. `GAS_SECRET` is also an Apps Script Script Properties. None of them are in this repo. The non-secret settings are in `wrangler.jsonc`.

| Name | Where |
|---|---|
| `DISCORD_CLIENT_ID`, `GUILD_ID`, `MGMT_ROLE_IDS`, `GAS_URL` | `wrangler.jsonc` vars |
| `DISCORD_CLIENT_SECRET`, `SESSION_SECRET`, `GAS_SECRET` | Worker secrets (`wrangler secret put NAME`) |
| `DEV_IDS` | Worker secret (optional): Discord ids of the site's developer(s). They always get in, even outside the server, and hold the Admin role (and the Tier Maker roles in Lineups). The id comes from Discord's own sign-in answer, so it cannot be claimed. Kept as a secret so it is not in the public repo. |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET` | Cloudflare Turnstile (Managed) on the sign-in page. The site key is a public var in `wrangler.jsonc`; the secret is a Worker secret (`wrangler secret put TURNSTILE_SECRET`). The widget has to list this site's hostname. If either is missing, the check is off and sign-in works as before. If Cloudflare cannot be reached, sign-in is refused until it can. |
| `GAS_SECRET`, `SHEET_ID` | Apps Script > Project Settings > Script Properties |
| Franchise roles, GM notes | the **Franchise Roles** and **Trade Notes** tabs in the DBA sheet |

## Trade Board: who can post, paste, Notes

**Who can post.** Everyone with a Management role can view the Trade Board and Trade Check. Only these people can add, remove or paste trades, and only for one GM:
- **A GM**, for their own franchise. The site finds them from their Discord account through the contracts sheet (the link in `Import!B2`): Discord ID, RSC ID (`MMS` tab), player name (`Contracts` tab), franchise (`Franchises` tab, GM column), then that franchise's GM on the Draft Board. The match is by franchise, not name, because a GM's name can differ between the two sheets.
- **An Assistant GM**, for their franchise's GM. They need the Assistant GM Discord role (`AGM_ROLE_ID` in `Code.gs`) and exactly one franchise role listed on the **Franchise Roles** tab (Franchise, Role ID, and a backup GM name that `setupTabs` fills in).
- Transactions and other staff can view only. People with the Admin role (`ADMIN_ROLE_ID` in `Code.gs`) can add, paste, remove and edit Notes for **any** GM on the Trade Board (demo period, before the site goes live); pick ownership is still checked for the GM they choose. The old Test mode (rounds 7 to 12, TEST rows) is gone.
The Worker adds the Discord id and roles to every save, so the browser cannot claim to be someone else, and Apps Script checks it again on every write.

**Paste trades.** The **Paste trades** button opens a box with the format and an example. One heading line per type (`LTF`, `LTA`, `LTU`, `LTD`, also `LTTF` and any case), then one pick per line (tiers in full or as Prem, Vet, Chally, Ammy, Tendy, Prosp): `Tier Round [(pick)] [-> [Tier] Round [(pick)]]`, for example `Master 2nd (29)` or `Rival 2nd (30) -> 1st`. The parser also reads the other ways GMs write lists (checked against a real sample in `test/fixtures/trade_board_formats.txt`): the heading at the start of a line (`LTTU: Rival 2nd (54)`), the round first (`1st Round Rival (18)`, `3rd rd Prem`), `rd` / `round` / `Round 2`, several picks or rounds (`Veteran 1st (6, 7)`, `Rival 1st or 2nd`), the pick in the round as an ordinal (`Elite 1st (3rd)`, `(3rd pick in rd)`, looked up in the draft), `into the 3rd` as a move, and copied markdown escapes. Remarks in brackets (`(might be a keeper)`) and trailing `*` are left out and shown. Vague lines (`All Picks`, `Anything Rival`, `6ths in Master, ...`) are never guessed. **Preview** shows how each line was read:
- Pasting **replaces** all of that GM's current entries in one write. Other GMs' entries are not touched.
- A line that is not a trade (like `Futures`) is listed as not understood. The GM can tick **Move to my Notes** to keep it there and post the rest.
- A wrong trade line (a pick the GM does not own, a round the tier does not have, a move in the wrong direction) blocks the whole paste with its line number. Nothing is written until every line is right.
- Up to 200 entries per paste. The tab holds 1000 entries and grows by itself.

**Notes.** One box per GM, up to 300 characters (so the board stays readable), for anything that is not a trade line. The GM and their Assistant GMs edit their own. Everyone sees it on the board under the GM's name. People with the Admin Discord role can edit any GM's Notes on the **Admin** tab (under Trade Board tools); this is checked on the server. Notes are stored on the **Trade Notes** tab.

**Setup (once, after pasting `Code.gs`).** Run `setupTabs` in the Apps Script editor. It creates **Franchise Roles** (the 28 franchise roles as of S27), **Trade Notes**, and grows the Trade Board tab to 1000 rows with a **Posted by** column. It never overwrites. Then run `testRead`: it reports the roles tab, the contracts sheet, and any franchise that is missing a role (for example after a rename). The tab can still be called "Trade Block".

## Stale posts are removed automatically

A post is the GM's own statement of what they want, so when a pick changes hands (the draft layout updates) the old owner's post for it is removed, about every 15 minutes (from the every-5-minutes `warmCache` trigger, no extra setup). LTA / LTU / LTD go when the GM no longer owns a tradable (non-keeper) pick in that tier and round (and that pick number if the post names one). LTF goes only when it names a pick number the GM now owns; a round-only LTF stays. The new owner does not inherit the post. Never touched: Admin test rows, posts for a tier or GM the picks do not know, Notes. Safeguards: Picks Data is read twice 5 s apart and both reads must match; it skips when the sheet shows errors or is loading, when there are under 90% of the last good run's picks (`PRUNE_PICKS` Script Property), or when it would remove more than half the posts (and more than 10). Run `previewPrune` in the Apps Script editor to see what would go without deleting anything.

Until the cleanup runs, those posts are already hidden from the site: every read of the sheet leaves out exactly the posts the cleanup would remove (same rule, same safeguards; when a safeguard trips, everything shows as before). Only the cleanup changes the sheet. The Admin tab shows how many posts are hidden right now.

## Assistant GMs are checked against the contracts sheet

A role-based Assistant GM (Assistant GM role + a franchise role on the `Franchise Roles` tab) must also be on that franchise in the contracts sheet: their Discord ID maps (MMS tab) to an RSC ID that has a row on the Contracts tab for the same franchise. A franchise role left over after someone moved or left then stops working. GMs are already resolved from the contracts sheet, and AGMs who are not signed yet are added by an Admin on the Admin tab (Manual AGMs), which is not checked against the contracts.

Script Property `AGM_CHECK` sets the mode: `report` (the default: nobody is blocked; each mismatch is listed on the `AGM Check` tab with the Discord ID, the role franchise and what the contracts sheet says), `enforce` (mismatches cannot post and see why), or `off`. Roll out by leaving it on `report` for a few days, deal with the listed people (sign them, add them as Manual AGMs, or have staff fix their roles), then set `enforce`. Apps Script cannot list who holds a Discord role, which is why the list fills as people use the site.

## Admin tab, maintenance mode and backups

The **Admin** tab (Admin role only) holds three things, plus the Trade Board tools (Clear, edit anyone's Notes).

- **Assistant GMs added manually:** a Discord ID plus a franchise (at most 2 per franchise). That person can post and edit Notes for the franchise's GM without the Discord roles. Stored on the `Manual AGMs` sheet tab; only the Admin role can change it (checked in Apps Script).
- **Maintenance mode:** a checkbox with a confirmation. While on, everyone except Admins gets a "back soon" page (the Worker asks Apps Script for the flag, remembered 10 s; if it cannot be read within 5 s the site stays up, and it is not asked again for a minute) and Apps Script refuses every Trade Board save. Nothing is deleted. Switching it **off** first removes posts for picks that were traded away meanwhile (see above), then opens the site. If the cleanup's safety stop trips, the Admin tab says so and offers "Run anyway".
- **Backups:** hidden `Backup <date time>` tabs holding the Trade Board posts, Notes and manual AGMs. The newest 5 are kept. One is taken when maintenance goes on, before Clear, before every restore, and on demand. **Restore** only works while maintenance is on, takes an undo backup first, and runs the cleanup right after.
- **Maintenance owners:** Script Property `MAINT_OWNERS` (Discord ids, comma separated) limits who can switch maintenance on or off and restore a backup. Empty = every Admin. Other Admins can still see the site during maintenance, take backups and run the cleanup.
- The flag is the Script Property `MAINT`. If the site is ever stuck in maintenance and the Admin tab is not reachable, delete that property in Apps Script (Project Settings > Script Properties).
- Only the DBA turns this on (`maintenance: true` in the `APP` block of `worker.js`); Lineups has it off.

## Trade Check: players

Each side has **+ Add player**: type a name from that GM's own roster (names only; Rostered players on the contracts sheet, tab `Contracts`: A RSC ID, B Player, C Franchise, D Team, G Status, J Tier) and pick the destination team (one of the other GM's teams). The summary line is `<@discord id> to Team`: when a player is picked, the page asks the server (Apps Script action `mentions`) for that one player's Discord id from the `MMS` tab, matched by RSC ID. The field keeps showing the name. If a player has no Discord link the name is used and a note says so. Discord ids are never in the cached board data.

## Look

The page uses the same look as Lineups (tokens and rules in `DESIGN.md` one folder up). Inter is served from `public/fonts/`; the two font files are the only files under `/fonts/` that the Worker serves before sign-in (the sign-in page needs them). The theme is chosen from the account menu (Dark by default, Light, Auto) and kept in `localStorage` key `rscTheme`.

## Demo mode

`/demo` serves the same page. The page sees `/demo` in its path and switches to demo mode:
- It loads `public/demo-data.json` instead of `/api/data` and makes no Apps Script calls.
- Trade Board changes, pasted trades and Notes are saved in the browser only (localStorage). You can post for any GM.
- The header shows "Demo – sample data".

The demo data is invented: fake GMs and franchises, all 10 tiers with 8 to 32 teams, and a seeded Trade Board. It is generated by `node scripts/make-demo-data.mjs` and has the same shape as `getData()` in `Code.gs`.

## Updating

**Starting a new season?** Follow [`NEW-SEASON.md`](NEW-SEASON.md): it covers the DBA and Lineups.

| Task | What to do |
|---|---|
| Page or Worker change | Edit `public/index.html` or `worker.js` and push to `main`. Workers Builds deploys in about a minute. |
| `Code.gs` change | Paste into Apps Script, then **Deploy > Manage deployments > Edit > New version**. The `/exec` URL stays the same. |
| Who gets in | Edit `MGMT_ROLE_IDS` (comma-separated role ids) in `wrangler.jsonc` and push. |
| New season | The DBA sheet stays the same. Use the **Season sheets** section of the Admin tab (or edit the cells) to point `Import!B1` at the new draft layout file (its name carries the "S##"), or type the label in `Import!B3`, and `Import!B2` at the new contracts sheet (it links GMs to Discord). Franchise renames: edit the names on the Franchise Roles tab. See `NEW-SEASON.md`. |
| Rotate a secret | `npx wrangler secret put NAME`. For `GAS_SECRET`, also update the Script Property. Changing `SESSION_SECRET` signs everyone out. |
| Demo data | Edit `scripts/make-demo-data.mjs`, run it and commit `public/demo-data.json`. |
| Tests | `node --test test/` (Worker sign-in, access rules and proxy with Discord and Apps Script mocked; `Code.gs` against a fake sheet; the paste parser). |

## Files

- `public/index.html`: the web app; `public/rsc-logo.png`: the logo; `public/demo-data.json`: demo data
- `worker.js`, `wrangler.jsonc`: the Cloudflare Worker and its config
- `Code.gs`: the Apps Script data endpoint
- `scripts/make-demo-data.mjs`: demo data generator
- `test/worker.test.mjs`: Worker tests; `test/gas.test.mjs`: `Code.gs` tests against a fake sheet; `test/parser.test.mjs`: the paste parser
- `CHANGELOG.txt`: what changed
